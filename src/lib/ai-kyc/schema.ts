import { execute, query } from '@/lib/db';

export type AiDecision = 'APPROVED' | 'PENDING' | 'REVIEW' | 'REJECTED' | 'RESUBMISSION';
export type AiStatus = 'unprocessed' | 'processing' | 'completed' | 'failed';
export type ProcessedBy = 'MANUAL' | 'AI' | 'AI_AUTO_APPROVED' | 'ADMIN_OVERRIDE';

export interface OcrResult {
  rawText: string;
  extractedName?: string;
  nameMatchScore: number;
  extractedDob?: string;
  dobMatch: boolean;
  extractedDocNumber?: string;
  docNumberMatch: boolean;
  extractedDocType?: string;
  docTypeMatch: boolean;
  isExpired: boolean;
  expiryDateFound?: string;
  confidence: number;
  warnings: string[];
}

export interface QualityResult {
  resolution: { width: number; height: number };
  isResolutionAcceptable: boolean;
  blurScore: number; // 0 to 100 (higher = sharper)
  isSharp: boolean;
  brightnessScore: number; // 0 to 255
  isBrightnessAcceptable: boolean;
  contrastScore: number;
  isCroppedSuspiciously: boolean;
  overallQuality: 'EXCELLENT' | 'GOOD' | 'FAIR' | 'POOR';
  warnings: string[];
}

export interface FaceMatchResult {
  idFaceDetected: boolean;
  selfieFaceDetected: boolean;
  multipleFacesFound: boolean;
  similarityScore: number; // 0.00 to 1.00
  isMatch: boolean;
  confidence: number;
  warnings: string[];
}

export interface LivenessResult {
  passed: boolean;
  livenessScore: number; // 0.00 to 1.00
  isScreenReplaySuspicious: boolean;
  isPrintedPhotoSuspicious: boolean;
  isReliable: boolean;
  warnings: string[];
}

export interface AiEvaluationReport {
  kycId: number;
  username: string;
  decision: AiDecision;
  decisionReason: string;
  confidence: number;
  ocr: OcrResult;
  quality: QualityResult;
  faceMatch: FaceMatchResult;
  liveness: LivenessResult;
  processedAt: string;
}

let columnsInitialized = false;

/**
 * Ensures AI metadata columns exist in kyc_verifications table without breaking existing tables.
 */
export async function ensureAiKycColumns(): Promise<void> {
  if (columnsInitialized) return;
  try {
    const existingCols = await query<any>(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS 
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'kyc_verifications'`
    );
    const colNames = new Set(existingCols.map((c: any) => c.COLUMN_NAME.toLowerCase()));

    const colsToAdd: { name: string; sql: string }[] = [
      { name: 'ai_status', sql: "ADD COLUMN ai_status VARCHAR(50) DEFAULT 'unprocessed'" },
      { name: 'ai_decision', sql: 'ADD COLUMN ai_decision VARCHAR(50) DEFAULT NULL' },
      { name: 'ai_decision_reason', sql: 'ADD COLUMN ai_decision_reason TEXT DEFAULT NULL' },
      { name: 'ai_confidence', sql: 'ADD COLUMN ai_confidence FLOAT DEFAULT 0' },
      { name: 'ocr_data', sql: 'ADD COLUMN ocr_data LONGTEXT DEFAULT NULL' },
      { name: 'quality_data', sql: 'ADD COLUMN quality_data LONGTEXT DEFAULT NULL' },
      { name: 'face_match_data', sql: 'ADD COLUMN face_match_data LONGTEXT DEFAULT NULL' },
      { name: 'liveness_data', sql: 'ADD COLUMN liveness_data LONGTEXT DEFAULT NULL' },
      { name: 'processed_by', sql: "ADD COLUMN processed_by VARCHAR(50) DEFAULT 'MANUAL'" },
      { name: 'ai_processed_at', sql: 'ADD COLUMN ai_processed_at DATETIME DEFAULT NULL' }
    ];

    for (const col of colsToAdd) {
      if (!colNames.has(col.name)) {
        try {
          await execute(`ALTER TABLE kyc_verifications ${col.sql}`);
        } catch (alterErr) {
          console.warn(`[AI-KYC Migration] Note on column ${col.name}:`, alterErr);
        }
      }
    }

    columnsInitialized = true;
  } catch (err) {
    console.warn('[AI-KYC] Failed to verify/migrate AI columns (will proceed safely):', err);
  }
}
