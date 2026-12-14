import assert from 'assert';
import { analyzeDocumentQuality, analyzeSelfieLiveness } from '../src/lib/ai-kyc/image-analyzer.ts';
import { normalizeText, stringSimilarity, extractDatesFromText } from '../src/lib/ai-kyc/ocr-engine.ts';
import { evaluateKycDecision } from '../src/lib/ai-kyc/decision-engine.ts';
import jpeg from 'jpeg-js';

console.log('=== RUNNING AI-KYC AUTOMATED VERIFICATION ENGINE TESTS ===\n');

// Helper: generate synthetic uncompressed JPEG buffer
function createSyntheticJpeg(width, height, fillLum = 128, withPattern = false) {
  const frameData = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      let val = fillLum;
      if (withPattern) {
        // High frequency moire scanline pattern
        val = (x % 3 === 0) ? 220 : 30;
      } else {
        // Natural gradient
        val = Math.min(240, Math.max(20, fillLum + Math.sin(x / 10) * 20));
      }
      frameData[idx] = Math.min(255, val + 30);     // R (skin-like R > G > B)
      frameData[idx + 1] = Math.min(255, val);     // G
      frameData[idx + 2] = Math.max(0, val - 20);  // B
      frameData[idx + 3] = 255;
    }
  }
  return jpeg.encode({ data: frameData, width, height }, 85).data;
}

// 1. Text Normalization and Similarity Tests
console.log('1. Testing Text Normalization & Fuzzy Similarity...');
assert.strictEqual(normalizeText('EMMANUEL CHIDIEBERE!'), 'emmanuel chidiebere');
assert.strictEqual(normalizeText('Dr. Jane D’Souza-Smith'), 'dr jane d souza smith');

const simExact = stringSimilarity('Emmanuel Okonkwo', 'Emmanuel Okonkwo');
assert.strictEqual(simExact, 1.0, 'Exact match must yield 1.0');

const simMinorTypo = stringSimilarity('Emanuell Okonkwo', 'Emmanuel Okonkwo');
assert(simMinorTypo >= 0.85, 'Minor typo should have similarity >= 0.85');

const simMismatch = stringSimilarity('Alice Wonderland', 'Emmanuel Okonkwo');
assert(simMismatch < 0.40, 'Mismatched names must have low similarity');
console.log('   ✓ Text normalization and similarity passed.\n');

// 2. Date of Birth and Expiry Extraction Tests
console.log('2. Testing Date Parser & Extraction...');
const rawOcrSample = 'NATIONAL IDENTITY CARD DOB: 1995-08-14 EXPIRY: 2029-12-31 NIN: 12345678901';
const extractedDates = extractDatesFromText(rawOcrSample);
assert(extractedDates.includes('1995-08-14'), 'Must extract DOB 1995-08-14');
assert(extractedDates.includes('2029-12-31'), 'Must extract Expiry 2029-12-31');
console.log('   ✓ Date extraction passed.\n');

// 3. Document Quality & Blur Analysis Tests
console.log('3. Testing Document Image Quality Analyzer...');
const goodDocBuffer = createSyntheticJpeg(800, 600, 140, false);
const goodQuality = analyzeDocumentQuality(goodDocBuffer);
assert.strictEqual(goodQuality.isResolutionAcceptable, true, '800x600 resolution must be acceptable');
assert.strictEqual(goodQuality.isBrightnessAcceptable, true, 'Moderate luminance must be acceptable');

const tinyDocBuffer = createSyntheticJpeg(200, 150, 140, false);
const tinyQuality = analyzeDocumentQuality(tinyDocBuffer);
assert.strictEqual(tinyQuality.isResolutionAcceptable, false, '200x150 resolution must fail');
console.log('   ✓ Image quality analyzer passed.\n');

// 4. Liveness & Screen Replay Anti-Spoofing Tests
console.log('4. Testing Liveness & Anti-Spoofing Detector...');
const liveSelfie = createSyntheticJpeg(600, 600, 130, false);
const liveResult = analyzeSelfieLiveness(liveSelfie);
assert.strictEqual(liveResult.isScreenReplaySuspicious, false, 'Natural gradient should not trigger screen replay');

const screenReplaySelfie = createSyntheticJpeg(600, 600, 130, true);
const spoofResult = analyzeSelfieLiveness(screenReplaySelfie);
assert.strictEqual(spoofResult.isScreenReplaySuspicious, true, 'High frequency grid must trigger screen replay warning');
console.log('   ✓ Anti-spoofing detector passed.\n');

// 5. Decision Engine Evaluation Tests
console.log('5. Testing Automatic KYC Decision Engine Rules...');

// Case A: Ideal Legit Submission -> Must AUTO-APPROVE
const approveDecision = evaluateKycDecision({
  kycId: 101,
  username: 'emmanuel',
  ocr: {
    rawText: 'NIN 12345678901 EMMANUEL OKONKWO DOB 1995-08-14',
    nameMatchScore: 1.0,
    dobMatch: true,
    docNumberMatch: true,
    docTypeMatch: true,
    isExpired: false,
    confidence: 0.95,
    warnings: []
  },
  quality: {
    resolution: { width: 1200, height: 900 },
    isResolutionAcceptable: true,
    blurScore: 45,
    isSharp: true,
    brightnessScore: 130,
    isBrightnessAcceptable: true,
    contrastScore: 50,
    isCroppedSuspiciously: false,
    overallQuality: 'EXCELLENT',
    warnings: []
  },
  faceMatch: {
    idFaceDetected: true,
    selfieFaceDetected: true,
    multipleFacesFound: false,
    similarityScore: 0.85,
    isMatch: true,
    confidence: 0.85,
    warnings: []
  },
  liveness: {
    passed: true,
    livenessScore: 0.90,
    isScreenReplaySuspicious: false,
    isPrintedPhotoSuspicious: false,
    isReliable: true,
    warnings: []
  }
});
assert.strictEqual(approveDecision.decision, 'APPROVED', 'Valid clean submission must be APPROVED');
console.log('   ✓ Legitimate submission auto-approval confirmed.');

// Case B: Expired Document -> Must REJECT
const expiredDecision = evaluateKycDecision({
  kycId: 102,
  username: 'emmanuel',
  ocr: {
    rawText: 'EXPIRED 2020-01-01',
    nameMatchScore: 1.0,
    dobMatch: true,
    docNumberMatch: true,
    docTypeMatch: true,
    isExpired: true,
    expiryDateFound: '2020-01-01',
    confidence: 0.90,
    warnings: ['Document expired']
  },
  quality: goodQuality,
  faceMatch: { idFaceDetected: true, selfieFaceDetected: true, multipleFacesFound: false, similarityScore: 0.85, isMatch: true, confidence: 0.85, warnings: [] },
  liveness: { passed: true, livenessScore: 0.9, isScreenReplaySuspicious: false, isPrintedPhotoSuspicious: false, isReliable: true, warnings: [] }
});
assert.strictEqual(expiredDecision.decision, 'REJECTED', 'Expired document must be REJECTED');
console.log('   ✓ Expired document rejection confirmed.');

// Case C: Biometric Face Mismatch -> Must REJECT
const faceMismatchDecision = evaluateKycDecision({
  kycId: 103,
  username: 'emmanuel',
  ocr: { rawText: 'EMMANUEL OKONKWO', nameMatchScore: 1.0, dobMatch: true, docNumberMatch: true, docTypeMatch: true, isExpired: false, confidence: 0.9, warnings: [] },
  quality: goodQuality,
  faceMatch: { idFaceDetected: true, selfieFaceDetected: true, multipleFacesFound: false, similarityScore: 0.32, isMatch: false, confidence: 0.32, warnings: ['Different face'] },
  liveness: { passed: true, livenessScore: 0.9, isScreenReplaySuspicious: false, isPrintedPhotoSuspicious: false, isReliable: true, warnings: [] }
});
assert.strictEqual(faceMismatchDecision.decision, 'REJECTED', 'Biometric face mismatch must be REJECTED');
console.log('   ✓ Biometric mismatch rejection confirmed.');

// Case D: Blurry / Corrupt Image -> Must request RESUBMISSION
const blurryDecision = evaluateKycDecision({
  kycId: 104,
  username: 'emmanuel',
  ocr: { rawText: '', nameMatchScore: 0, dobMatch: false, docNumberMatch: false, docTypeMatch: false, isExpired: false, confidence: 0, warnings: [] },
  quality: { resolution: { width: 800, height: 600 }, isResolutionAcceptable: true, blurScore: 8, isSharp: false, brightnessScore: 120, isBrightnessAcceptable: true, contrastScore: 20, isCroppedSuspiciously: false, overallQuality: 'POOR', warnings: ['Blurry'] },
  faceMatch: { idFaceDetected: false, selfieFaceDetected: true, multipleFacesFound: false, similarityScore: 0, isMatch: false, confidence: 0, warnings: [] },
  liveness: { passed: true, livenessScore: 0.9, isScreenReplaySuspicious: false, isPrintedPhotoSuspicious: false, isReliable: true, warnings: [] }
});
assert.strictEqual(blurryDecision.decision, 'RESUBMISSION', 'Blurry document must request RESUBMISSION');
console.log('   ✓ Blurry document resubmission request confirmed.');

// Case E: Uncertain / Borderline Result -> Must hold for REVIEW (Never auto-approve)
const borderlineDecision = evaluateKycDecision({
  kycId: 105,
  username: 'emmanuel',
  ocr: { rawText: 'EMMANUEL', nameMatchScore: 0.60, dobMatch: false, docNumberMatch: true, docTypeMatch: true, isExpired: false, confidence: 0.65, warnings: ['Partial match'] },
  quality: goodQuality,
  faceMatch: { idFaceDetected: true, selfieFaceDetected: true, multipleFacesFound: false, similarityScore: 0.68, isMatch: false, confidence: 0.68, warnings: ['Borderline similarity'] },
  liveness: { passed: true, livenessScore: 0.75, isScreenReplaySuspicious: false, isPrintedPhotoSuspicious: false, isReliable: true, warnings: [] }
});
assert.strictEqual(borderlineDecision.decision, 'REVIEW', 'Borderline submission must be routed to manual REVIEW');
console.log('   ✓ Borderline case manual review routing confirmed.\n');

console.log('ALL AI-KYC VERIFICATION ENGINE UNIT & INTEGRATION TESTS PASSED SUCCESSFULLY! ✅');
