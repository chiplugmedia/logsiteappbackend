import { withTransaction, queryRow } from '@/lib/db';
import { sendMail } from '@/lib/email';
import { AiEvaluationReport } from './schema';

/**
 * Executes automatic approval in the existing database schema, exactly matching
 * the database operations performed by manual admin approval.
 */
export async function executeAiApproval(report: AiEvaluationReport): Promise<boolean> {
  const { kycId, username, decision, decisionReason, confidence, ocr, quality, faceMatch, liveness } = report;

  // Fetch applicant user email & details
  const user = await queryRow<any>(
    'SELECT email, firstname FROM users WHERE username = ? LIMIT 1',
    [username]
  );

  const ocrJson = JSON.stringify(ocr);
  const qualityJson = JSON.stringify(quality);
  const faceJson = JSON.stringify(faceMatch);
  const livenessJson = JSON.stringify(liveness);

  if (decision === 'APPROVED') {
    await withTransaction(async (conn) => {
      // 1. Update kyc_verifications table to 'approved'
      await conn.execute(
        `UPDATE kyc_verifications SET
          status = 'approved',
          approved_at = NOW(),
          ai_status = 'completed',
          ai_decision = 'APPROVED',
          ai_decision_reason = ?,
          ai_confidence = ?,
          ocr_data = ?,
          quality_data = ?,
          face_match_data = ?,
          liveness_data = ?,
          processed_by = 'AI_AUTO_APPROVED',
          ai_processed_at = NOW()
        WHERE id = ?`,
        [decisionReason, confidence, ocrJson, qualityJson, faceJson, livenessJson, kycId]
      );

      // 2. Update users table verified status to 2 (Approved Tier-3 KYC)
      await conn.execute('UPDATE users SET verified = 2 WHERE username = ?', [username]);
    });

    // 3. Send automated approval email notification (same as admin review)
    if (user?.email) {
      sendMail({
        to: user.email,
        recipientName: user.firstname || username,
        subject: 'KYC Verification Status: Approved (AI Verified)',
        type: 'accountVerify',
        data: {
          status: 'Approved',
          message: 'Congratulations! Your identity documents and live selfie have been automatically verified by our AI compliance system. Full account privileges and high-volume limits are now unlocked.'
        }
      }).catch((emailErr) => {
        console.warn('[AI-KYC Email Error]:', emailErr);
      });
    }

    return true;
  }

  if (decision === 'REJECTED') {
    await withTransaction(async (conn) => {
      await conn.execute(
        `UPDATE kyc_verifications SET
          status = 'rejected',
          rejectionreason = ?,
          reject_at = NOW(),
          ai_status = 'completed',
          ai_decision = 'REJECTED',
          ai_decision_reason = ?,
          ai_confidence = ?,
          ocr_data = ?,
          quality_data = ?,
          face_match_data = ?,
          liveness_data = ?,
          processed_by = 'AI',
          ai_processed_at = NOW()
        WHERE id = ?`,
        [decisionReason, decisionReason, confidence, ocrJson, qualityJson, faceJson, livenessJson, kycId]
      );

      await conn.execute('UPDATE users SET verified = 3 WHERE username = ?', [username]);
    });

    if (user?.email) {
      sendMail({
        to: user.email,
        recipientName: user.firstname || username,
        subject: 'KYC Verification Status: Action Required',
        type: 'accountVerify',
        data: {
          status: 'Rejected',
          message: `Your KYC submission could not be verified automatically. Reason: ${decisionReason}`
        }
      }).catch(() => {});
    }

    return false;
  }

  if (decision === 'RESUBMISSION') {
    await withTransaction(async (conn) => {
      await conn.execute(
        `UPDATE kyc_verifications SET
          status = 'rejected',
          rejectionreason = ?,
          reject_at = NOW(),
          ai_status = 'completed',
          ai_decision = 'RESUBMISSION',
          ai_decision_reason = ?,
          ai_confidence = ?,
          ocr_data = ?,
          quality_data = ?,
          face_match_data = ?,
          liveness_data = ?,
          processed_by = 'AI',
          ai_processed_at = NOW()
        WHERE id = ?`,
        [decisionReason, decisionReason, confidence, ocrJson, qualityJson, faceJson, livenessJson, kycId]
      );

      await conn.execute('UPDATE users SET verified = 3 WHERE username = ?', [username]);
    });

    return false;
  }

  // REVIEW (AI is uncertain or manual review is required)
  // Leaves kyc_verifications in 'pending' status and users.verified in 1 ('Under Review')
  await withTransaction(async (conn) => {
    await conn.execute(
      `UPDATE kyc_verifications SET
        status = 'pending',
        ai_status = 'completed',
        ai_decision = 'REVIEW',
        ai_decision_reason = ?,
        ai_confidence = ?,
        ocr_data = ?,
        quality_data = ?,
        face_match_data = ?,
        liveness_data = ?,
        processed_by = 'AI',
        ai_processed_at = NOW()
      WHERE id = ?`,
      [decisionReason, confidence, ocrJson, qualityJson, faceJson, livenessJson, kycId]
    );

    await conn.execute('UPDATE users SET verified = 1 WHERE username = ?', [username]);
  });

  return false;
}
