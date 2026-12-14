import fs from 'fs';
import path from 'path';
import { queryRow, execute } from '@/lib/db';
import { ensureAiKycColumns, AiEvaluationReport } from './schema';
export { ensureAiKycColumns };
export type { AiEvaluationReport };
import { analyzeDocumentQuality, analyzeSelfieLiveness } from './image-analyzer';
import { runDocumentOcr, ExpectedDetails } from './ocr-engine';
import { compareFaces } from './face-matcher';
import { evaluateKycDecision } from './decision-engine';
import { executeAiApproval } from './approval-bridge';

// In-memory lock to prevent race conditions or duplicate AI execution on the same KYC ID
const activeProcessing = new Set<number>();

/**
 * Resolves physical file path on disk across candidate directory structures.
 */
function resolveFilePath(folder: 'kyc' | 'profilephotos', filename: string): string | null {
  if (!filename) return null;
  const cleanName = path.basename(filename);

  const candidates = [
    path.join(process.cwd(), 'public', 'dashboard', 'assets', 'img', folder, cleanName),
    path.join(process.cwd(), '..', 'dashboard', 'assets', 'img', folder, cleanName),
    path.join(process.cwd(), '..', 'public_html', 'dashboard', 'assets', 'img', folder, cleanName),
    path.join(process.cwd(), '..', '..', 'public_html', 'dashboard', 'assets', 'img', folder, cleanName)
  ];

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return p;
    }
  }

  return null;
}

/**
 * Main AI Verification Entry Point.
 * Automatically runs OCR, image quality, face comparison, and liveness checks on the submission,
 * and if all configured requirements pass, executes auto-approval.
 */
export async function processAiKycVerification(
  kycRecordId: number,
  options: { force?: boolean } = {}
): Promise<AiEvaluationReport | null> {
  if (activeProcessing.has(kycRecordId)) {
    console.log(`[AI-KYC] Record #${kycRecordId} is currently being processed. Skipping duplicate call.`);
    return null;
  }

  activeProcessing.add(kycRecordId);

  try {
    // 1. Ensure table schema has AI columns
    await ensureAiKycColumns();

    // 2. Fetch KYC record from database
    const kyc = await queryRow<any>(
      'SELECT * FROM kyc_verifications WHERE id = ? LIMIT 1',
      [kycRecordId]
    );

    if (!kyc) {
      console.warn(`[AI-KYC] KYC record #${kycRecordId} not found.`);
      return null;
    }

    // Skip if already approved or already completed unless forced
    if (!options.force && (kyc.status === 'approved' || kyc.ai_status === 'completed')) {
      console.log(`[AI-KYC] Record #${kycRecordId} already completed. Status: ${kyc.status}.`);
      return null;
    }

    // Mark status as 'processing'
    await execute("UPDATE kyc_verifications SET ai_status = 'processing' WHERE id = ?", [kycRecordId]);

    const docFile = kyc.doc_file_path || kyc.doc_file || '';
    const selfieFile = kyc.selfie_file_path || kyc.selfie_photo || '';

    const docPath = resolveFilePath('kyc', docFile);
    const selfiePath = resolveFilePath('profilephotos', selfieFile);

    if (!docPath || !fs.existsSync(docPath)) {
      const report: AiEvaluationReport = {
        kycId: kycRecordId,
        username: kyc.username,
        decision: 'RESUBMISSION',
        decisionReason: 'Document file could not be located on disk for AI inspection.',
        confidence: 0,
        ocr: {
          rawText: '',
          nameMatchScore: 0,
          dobMatch: false,
          docNumberMatch: false,
          docTypeMatch: false,
          isExpired: false,
          confidence: 0,
          warnings: ['Document file missing']
        },
        quality: {
          resolution: { width: 0, height: 0 },
          isResolutionAcceptable: false,
          blurScore: 0,
          isSharp: false,
          brightnessScore: 0,
          isBrightnessAcceptable: false,
          contrastScore: 0,
          isCroppedSuspiciously: true,
          overallQuality: 'POOR',
          warnings: ['Missing document file']
        },
        faceMatch: {
          idFaceDetected: false,
          selfieFaceDetected: false,
          multipleFacesFound: false,
          similarityScore: 0,
          isMatch: false,
          confidence: 0,
          warnings: ['No document to detect face']
        },
        liveness: {
          passed: false,
          livenessScore: 0,
          isScreenReplaySuspicious: false,
          isPrintedPhotoSuspicious: false,
          isReliable: false,
          warnings: ['No file']
        },
        processedAt: new Date().toISOString()
      };

      await executeAiApproval(report);
      return report;
    }

    const docBuffer = fs.readFileSync(docPath);
    const selfieBuffer = selfiePath && fs.existsSync(selfiePath) ? fs.readFileSync(selfiePath) : null;

    // 3. Step 4: Document Image Quality Analysis
    const quality = analyzeDocumentQuality(docBuffer);

    // 4. Step 6: Selfie Liveness & Anti-Spoofing Analysis
    const liveness = selfieBuffer
      ? analyzeSelfieLiveness(selfieBuffer)
      : {
          passed: false,
          livenessScore: 0,
          isScreenReplaySuspicious: false,
          isPrintedPhotoSuspicious: false,
          isReliable: false,
          warnings: ['No selfie provided for liveness examination']
        };

    // 5. Step 3: Document OCR Extraction and Normalization
    const expectedDetails: ExpectedDetails = {
      firstname: kyc.firstname || '',
      lastname: kyc.lastname || '',
      dob: kyc.dob ? String(kyc.dob).slice(0, 10) : '',
      nin: kyc.nin || '',
      documentType: kyc.document_type || ''
    };
    const ocr = await runDocumentOcr(docBuffer, expectedDetails);

    // 6. Step 5: Face Matching (ID photo vs live selfie)
    const faceMatch = selfieBuffer
      ? await compareFaces(docBuffer, selfieBuffer)
      : {
          idFaceDetected: false,
          selfieFaceDetected: false,
          multipleFacesFound: false,
          similarityScore: 0,
          isMatch: false,
          confidence: 0,
          warnings: ['Selfie photo missing for biometric matching']
        };

    // 7. Step 7: Decision Engine Evaluation
    const report = evaluateKycDecision({
      kycId: kycRecordId,
      username: kyc.username,
      ocr,
      quality,
      faceMatch,
      liveness
    });

    // 8. Step 8: Connect to Existing Approval Function
    await executeAiApproval(report);

    console.log(
      `[AI-KYC] Completed Record #${kycRecordId} for user "${kyc.username}". Decision: ${report.decision} (Confidence: ${report.confidence})`
    );

    return report;
  } catch (error: any) {
    console.error(`[AI-KYC] Fatal processing error on record #${kycRecordId}:`, error);
    try {
      await execute(
        "UPDATE kyc_verifications SET ai_status = 'failed', ai_decision_reason = ? WHERE id = ?",
        [error.message || 'AI processing failure', kycRecordId]
      );
    } catch (_) {}
    return null;
  } finally {
    activeProcessing.delete(kycRecordId);
  }
}
