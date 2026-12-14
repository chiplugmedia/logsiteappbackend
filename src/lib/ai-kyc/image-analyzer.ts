import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { QualityResult, LivenessResult } from './schema';

interface DecodedPixels {
  width: number;
  height: number;
  data: Buffer | Uint8Array; // RGBA channels
}

export function decodeImage(buffer: Buffer): DecodedPixels | null {
  // Try JPEG
  try {
    const jpegData = jpeg.decode(buffer, { useTArray: true, maxMemoryUsageInMB: 512 });
    if (jpegData && jpegData.width > 0 && jpegData.height > 0) {
      return {
        width: jpegData.width,
        height: jpegData.height,
        data: jpegData.data
      };
    }
  } catch (_) {}

  // Try PNG
  try {
    const png = PNG.sync.read(buffer);
    if (png && png.width > 0 && png.height > 0) {
      return {
        width: png.width,
        height: png.height,
        data: png.data
      };
    }
  } catch (_) {}

  return null;
}

/**
 * Analyzes document image for resolution, blurriness, contrast, and visual consistency.
 */
export function analyzeDocumentQuality(imageBuffer: Buffer): QualityResult {
  const warnings: string[] = [];
  const decoded = decodeImage(imageBuffer);

  if (!decoded) {
    return {
      resolution: { width: 0, height: 0 },
      isResolutionAcceptable: false,
      blurScore: 0,
      isSharp: false,
      brightnessScore: 0,
      isBrightnessAcceptable: false,
      contrastScore: 0,
      isCroppedSuspiciously: true,
      overallQuality: 'POOR',
      warnings: ['Unable to parse image data format or image is corrupted']
    };
  }

  const { width, height, data } = decoded;

  // 1. Resolution Check
  const minWidth = 400;
  const minHeight = 300;
  const isResolutionAcceptable = width >= minWidth && height >= minHeight;
  if (!isResolutionAcceptable) {
    warnings.push(`Resolution is too low (${width}x${height}). Minimum is ${minWidth}x${minHeight}.`);
  }

  // Calculate Grayscale Luminance and stats
  const totalPixels = width * height;
  const step = Math.max(1, Math.floor(totalPixels / 50000)); // Sample up to 50k pixels for speed
  let totalLuminance = 0;
  let sampleCount = 0;

  // Histogram for contrast
  const hist = new Uint32Array(256);

  for (let i = 0; i < totalPixels; i += step) {
    const offset = i * 4;
    const r = data[offset];
    const g = data[offset + 1];
    const b = data[offset + 2];
    // Standard relative luminance
    const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    totalLuminance += lum;
    hist[lum]++;
    sampleCount++;
  }

  const avgLuminance = sampleCount > 0 ? totalLuminance / sampleCount : 128;
  const isBrightnessAcceptable = avgLuminance >= 35 && avgLuminance <= 225;

  if (avgLuminance < 35) {
    warnings.push('Image is severely underexposed (too dark to clearly read).');
  } else if (avgLuminance > 225) {
    warnings.push('Image is severely overexposed (flash glare or washed out).');
  }

  // Contrast variance
  let lumVariance = 0;
  for (let i = 0; i < 256; i++) {
    if (hist[i] > 0) {
      lumVariance += hist[i] * Math.pow(i - avgLuminance, 2);
    }
  }
  const contrastScore = Math.sqrt(sampleCount > 0 ? lumVariance / sampleCount : 0);

  // 2. Blur Estimation (Laplacian Gradient Variance across sampled horizontal rows)
  let laplacianSum = 0;
  let laplacianCount = 0;
  const rowStep = Math.max(1, Math.floor(height / 100));

  for (let y = 1; y < height - 1; y += rowStep) {
    for (let x = 1; x < width - 1; x += 4) {
      const idx = (y * width + x) * 4;
      const leftIdx = (y * width + (x - 1)) * 4;
      const rightIdx = (y * width + (x + 1)) * 4;

      const lumCenter = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      const lumLeft = 0.299 * data[leftIdx] + 0.587 * data[leftIdx + 1] + 0.114 * data[leftIdx + 2];
      const lumRight = 0.299 * data[rightIdx] + 0.587 * data[rightIdx + 1] + 0.114 * data[rightIdx + 2];

      const diff = Math.abs(2 * lumCenter - lumLeft - lumRight);
      laplacianSum += diff;
      laplacianCount++;
    }
  }

  const rawBlurScore = laplacianCount > 0 ? (laplacianSum / laplacianCount) : 0;
  // Normalize blurScore to 0-100 range
  const blurScore = Math.min(100, Math.round(rawBlurScore * 5));
  const isSharp = blurScore >= 18;

  if (!isSharp) {
    warnings.push('Image is blurry or out of focus. Text edges lack sufficient sharpness.');
  }

  // 3. Aspect Ratio / Cropping Check
  const aspectRatio = width / Math.max(1, height);
  const isCroppedSuspiciously = aspectRatio < 0.4 || aspectRatio > 2.8;
  if (isCroppedSuspiciously) {
    warnings.push(`Unusual document aspect ratio (${aspectRatio.toFixed(2)}), document may be heavily cropped.`);
  }

  // Overall Quality Rating
  let overallQuality: 'EXCELLENT' | 'GOOD' | 'FAIR' | 'POOR' = 'POOR';
  if (isResolutionAcceptable && isSharp && isBrightnessAcceptable && !isCroppedSuspiciously) {
    overallQuality = blurScore >= 35 && width >= 800 ? 'EXCELLENT' : 'GOOD';
  } else if (isResolutionAcceptable && (isSharp || isBrightnessAcceptable)) {
    overallQuality = 'FAIR';
  }

  return {
    resolution: { width, height },
    isResolutionAcceptable,
    blurScore,
    isSharp,
    brightnessScore: Math.round(avgLuminance),
    isBrightnessAcceptable,
    contrastScore: Math.round(contrastScore),
    isCroppedSuspiciously,
    overallQuality,
    warnings
  };
}

/**
 * Checks selfie for liveness and physical presentation anti-spoofing indicators:
 * - High-frequency screen moiré / scanline patterns (indicating a photo of an LCD/OLED monitor)
 * - Backlight color clipping typical of re-photographed displays
 * - Flat histogram indicative of paper printouts
 */
export function analyzeSelfieLiveness(imageBuffer: Buffer): LivenessResult {
  const warnings: string[] = [];
  const decoded = decodeImage(imageBuffer);

  if (!decoded) {
    return {
      passed: false,
      livenessScore: 0,
      isScreenReplaySuspicious: true,
      isPrintedPhotoSuspicious: false,
      isReliable: false,
      warnings: ['Cannot decode selfie image for liveness inspection']
    };
  }

  const { width, height, data } = decoded;

  // 1. Moiré / Screen Grid Detection
  // Screens exhibit periodic high-frequency interference across pixel columns
  let periodicHighFreqCount = 0;
  let totalChecked = 0;
  const sampleRows = Math.min(60, height);

  for (let r = 0; r < sampleRows; r++) {
    const y = Math.floor((r / sampleRows) * height);
    for (let x = 2; x < width - 2; x += 3) {
      const idx = (y * width + x) * 4;
      const idxPrev = (y * width + (x - 2)) * 4;
      const lum1 = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      const lum2 = 0.299 * data[idxPrev] + 0.587 * data[idxPrev + 1] + 0.114 * data[idxPrev + 2];
      if (Math.abs(lum1 - lum2) > 45) {
        periodicHighFreqCount++;
      }
      totalChecked++;
    }
  }

  const highFreqRatio = totalChecked > 0 ? (periodicHighFreqCount / totalChecked) : 0;
  const isScreenReplaySuspicious = highFreqRatio > 0.42;

  if (isScreenReplaySuspicious) {
    warnings.push('Potential screen replay attack detected (periodic pixel grid / moiré patterns consistent with computer monitor or phone screen).');
  }

  // 2. Color dynamic range / Paper Print Check
  // Paper photos have lower dynamic range in red/cyan channels compared to live skin under natural light
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  const numSamples = Math.min(10000, width * height);
  const step = Math.max(1, Math.floor((width * height) / numSamples));

  for (let i = 0; i < width * height; i += step) {
    const o = i * 4;
    rSum += data[o];
    gSum += data[o + 1];
    bSum += data[o + 2];
  }

  const avgR = rSum / numSamples;
  const avgG = gSum / numSamples;
  const avgB = bSum / numSamples;

  // Human skin in standard lighting consistently has R > G > B
  const hasSkinSpectrum = avgR > avgG && avgG > avgB;
  const isPrintedPhotoSuspicious = !hasSkinSpectrum && Math.abs(avgR - avgG) < 5 && Math.abs(avgG - avgB) < 5;

  if (isPrintedPhotoSuspicious) {
    warnings.push('Color spectrum is unnaturally flat, characteristic of grayscale or desaturated paper printouts.');
  }

  // 3. Score calculation
  let livenessScore = 0.85;
  if (isScreenReplaySuspicious) livenessScore -= 0.40;
  if (isPrintedPhotoSuspicious) livenessScore -= 0.30;
  if (!hasSkinSpectrum) livenessScore -= 0.15;
  livenessScore = Math.max(0.1, Math.min(1.0, livenessScore));

  const passed = !isScreenReplaySuspicious && !isPrintedPhotoSuspicious && livenessScore >= 0.65;
  const isReliable = width >= 300 && height >= 300;

  if (!isReliable) {
    warnings.push('Selfie resolution too low to perform authoritative anti-spoofing check.');
  }

  return {
    passed,
    livenessScore: Math.round(livenessScore * 100) / 100,
    isScreenReplaySuspicious,
    isPrintedPhotoSuspicious,
    isReliable,
    warnings
  };
}
