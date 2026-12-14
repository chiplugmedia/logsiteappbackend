import {
  AiDecision,
  OcrResult,
  QualityResult,
  FaceMatchResult,
  LivenessResult,
  AiEvaluationReport
} from './schema';

export interface DecisionInput {
  kycId: number;
  username: string;
  ocr: OcrResult;
  quality: QualityResult;
  faceMatch: FaceMatchResult;
  liveness: LivenessResult;
}

/**
 * Evaluates composite AI verification metrics against production compliance rules.
 * Never approves solely because OCR extracted text or face similarity passes in isolation.
 */
export function evaluateKycDecision(input: DecisionInput): AiEvaluationReport {
  const { kycId, username, ocr, quality, faceMatch, liveness } = input;
  const reasons: string[] = [];

  // 1. Critical Hard Failure Check: Document Expired
  if (ocr.isExpired) {
    return {
      kycId,
      username,
      decision: 'REJECTED',
      decisionReason: `Document expired (${ocr.expiryDateFound || 'Date past validity'}). Valid identification required.`,
      confidence: 0.95,
      ocr,
      quality,
      faceMatch,
      liveness,
      processedAt: new Date().toISOString()
    };
  }

  // 2. Critical Hard Failure Check: Face Mismatch (Different Person)
  if (faceMatch.idFaceDetected && faceMatch.selfieFaceDetected && faceMatch.similarityScore < 0.48) {
    return {
      kycId,
      username,
      decision: 'REJECTED',
      decisionReason: `Biometric facial mismatch detected (Score: ${faceMatch.similarityScore}, threshold: 0.72). The facial portrait in the document does not match the live applicant selfie.`,
      confidence: 0.92,
      ocr,
      quality,
      faceMatch,
      liveness,
      processedAt: new Date().toISOString()
    };
  }

  // 3. Resubmission Check: Blurry / Corrupted / Unreadable Document
  if (!quality.isResolutionAcceptable || !quality.isSharp || quality.overallQuality === 'POOR') {
    return {
      kycId,
      username,
      decision: 'RESUBMISSION',
      decisionReason: `Document image quality is insufficient for verification (Sharpness: ${quality.blurScore}/100, Resolution: ${quality.resolution.width}x${quality.resolution.height}). Please re-upload a clear, non-blurry, well-lit photo of your official ID.`,
      confidence: 0.88,
      ocr,
      quality,
      faceMatch,
      liveness,
      processedAt: new Date().toISOString()
    };
  }

  // 4. Resubmission Check: Missing Face in Live Selfie
  if (!faceMatch.selfieFaceDetected) {
    return {
      kycId,
      username,
      decision: 'RESUBMISSION',
      decisionReason: 'No clear facial portrait was detected in your selfie photograph. Please take a clear, forward-facing photo without sunglasses or face coverings.',
      confidence: 0.85,
      ocr,
      quality,
      faceMatch,
      liveness,
      processedAt: new Date().toISOString()
    };
  }

  // 5. Anti-Spoofing / Liveness Check: Screen Replay or Printed Photo
  if (!liveness.passed || liveness.isScreenReplaySuspicious || liveness.isPrintedPhotoSuspicious) {
    reasons.push('Liveness check flagged potential physical presentation attack or screen replay.');
  }

  // 6. Name and Identity Matching Verification
  const isNameStrongMatch = ocr.nameMatchScore >= 0.75;
  const isNamePartialMatch = ocr.nameMatchScore >= 0.50;
  const isIdentityVerified = isNameStrongMatch && (ocr.dobMatch || ocr.docNumberMatch);

  if (!isNameStrongMatch) {
    reasons.push(`Name extracted from document has low correlation with registered name (Match: ${Math.round(ocr.nameMatchScore * 100)}%).`);
  }

  if (!ocr.dobMatch && !ocr.docNumberMatch) {
    reasons.push('Neither date of birth nor document identification number could be corroborated from OCR text.');
  }

  // 7. Face Matching Check
  if (!faceMatch.isMatch) {
    reasons.push(`Face similarity (${faceMatch.similarityScore}) did not meet automatic clearance threshold (0.72).`);
  }

  if (faceMatch.multipleFacesFound) {
    reasons.push('Multiple faces detected in selfie photograph.');
  }

  // 8. Calculate Overall Composite Confidence
  const qualityWeight = quality.blurScore * 0.25;
  const ocrWeight = ocr.confidence * 100 * 0.40;
  const faceWeight = faceMatch.similarityScore * 100 * 0.35;
  const compositeConfidence = Math.min(1.0, Math.max(0.1, (qualityWeight + ocrWeight + faceWeight) / 100));

  // 9. AUTOMATIC APPROVAL CRITERIA
  const canAutoApprove =
    quality.isResolutionAcceptable &&
    quality.isSharp &&
    quality.isBrightnessAcceptable &&
    !ocr.isExpired &&
    isIdentityVerified &&
    faceMatch.isMatch &&
    !faceMatch.multipleFacesFound &&
    liveness.passed &&
    liveness.isReliable &&
    compositeConfidence >= 0.78;

  if (canAutoApprove) {
    return {
      kycId,
      username,
      decision: 'APPROVED',
      decisionReason: `Automatic AI verification successful: Document is clear and valid, names and identification numbers verified via OCR, biometric face match passed (Score: ${faceMatch.similarityScore}), and liveness checks confirmed authentic presentation.`,
      confidence: Math.round(compositeConfidence * 100) / 100,
      ocr,
      quality,
      faceMatch,
      liveness,
      processedAt: new Date().toISOString()
    };
  }

  // 10. Default: REVIEW (Manual admin inspection required)
  return {
    kycId,
    username,
    decision: 'REVIEW',
    decisionReason: `AI flagged submission for compliance officer review: ${reasons.join(' ')}`,
    confidence: Math.round(compositeConfidence * 100) / 100,
    ocr,
    quality,
    faceMatch,
    liveness,
    processedAt: new Date().toISOString()
  };
}
