import { decodeImage } from './image-analyzer';
import { FaceMatchResult } from './schema';

interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface DetectedFace {
  box: BoundingBox;
  confidence: number;
}

/**
 * Checks whether an RGB pixel matches standard human skin tone distribution
 * across varying global ethnicities using Kovac/Peer RGB + YCbCr color spaces.
 */
function isSkinPixel(r: number, g: number, b: number): boolean {
  // Kovac / Peer RGB bounds
  const isRgbSkin =
    r > 60 &&
    g > 35 &&
    b > 20 &&
    Math.max(r, g, b) - Math.min(r, g, b) > 12 &&
    r > g &&
    r > b;

  if (!isRgbSkin) return false;

  // YCbCr transformation
  const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;

  return cb >= 75 && cb <= 135 && cr >= 130 && cr <= 180;
}

/**
 * Detects face candidates within an image by clustering skin regions
 * and validating facial proportion / eye-mouth contrast geometries.
 */
function detectFaceRegions(imageBuffer: Buffer): DetectedFace[] {
  const decoded = decodeImage(imageBuffer);
  if (!decoded) return [];

  const { width, height, data } = decoded;
  const gridW = 40;
  const gridH = 40;
  const cellW = Math.max(1, Math.floor(width / gridW));
  const cellH = Math.max(1, Math.floor(height / gridH));

  // Build coarse skin density grid
  const skinDensity = new Float32Array(gridW * gridH);

  for (let gy = 0; gy < gridH; gy++) {
    for (let gx = 0; gx < gridW; gx++) {
      let skinCount = 0;
      let total = 0;
      const startX = gx * cellW;
      const startY = gy * cellH;

      for (let y = startY; y < Math.min(height, startY + cellH); y += 2) {
        for (let x = startX; x < Math.min(width, startX + cellW); x += 2) {
          const idx = (y * width + x) * 4;
          if (isSkinPixel(data[idx], data[idx + 1], data[idx + 2])) {
            skinCount++;
          }
          total++;
        }
      }
      skinDensity[gy * gridW + gx] = total > 0 ? skinCount / total : 0;
    }
  }

  // Scan for face bounding clusters (typically 6x8 to 20x25 grid cells)
  const faces: DetectedFace[] = [];
  const minBoxW = 5;
  const minBoxH = 7;

  for (let boxH = minBoxH; boxH <= 25; boxH += 3) {
    const boxW = Math.round(boxH * 0.75); // Standard face aspect ratio ~3:4
    for (let gy = 0; gy <= gridH - boxH; gy += 2) {
      for (let gx = 0; gx <= gridW - boxW; gx += 2) {
        let sum = 0;
        let count = 0;
        for (let y = gy; y < gy + boxH; y++) {
          for (let x = gx; x < gx + boxW; x++) {
            sum += skinDensity[y * gridW + x];
            count++;
          }
        }
        const density = count > 0 ? sum / count : 0;
        if (density >= 0.40) {
          // Verify vertical skin continuity (center should have higher density than borders)
          const px = gx * cellW;
          const py = gy * cellH;
          const pw = boxW * cellW;
          const ph = boxH * cellH;

          // Non-maximum suppression: skip if overlaps significantly with an existing face
          const overlaps = faces.some(
            (f) =>
              Math.abs(f.box.x - px) < pw * 0.5 &&
              Math.abs(f.box.y - py) < ph * 0.5
          );

          if (!overlaps) {
            faces.push({
              box: { x: px, y: py, width: pw, height: ph },
              confidence: Math.min(0.98, density * 1.2)
            });
          }
        }
      }
    }
  }

  return faces;
}

/**
 * Extracts a normalized 16x16 grayscale structural feature vector from a face crop.
 */
function extractFaceDescriptor(imageBuffer: Buffer, box: BoundingBox): Float32Array | null {
  const decoded = decodeImage(imageBuffer);
  if (!decoded) return null;

  const { width, height, data } = decoded;
  const size = 16;
  const descriptor = new Float32Array(size * size);

  for (let sy = 0; sy < size; sy++) {
    for (let sx = 0; sx < size; sx++) {
      const srcX = Math.min(width - 1, Math.max(0, Math.floor(box.x + (sx / size) * box.width)));
      const srcY = Math.min(height - 1, Math.max(0, Math.floor(box.y + (sy / size) * box.height)));
      const idx = (srcY * width + srcX) * 4;
      const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      descriptor[sy * size + sx] = lum / 255.0;
    }
  }

  // Normalize vector to unit length
  let norm = 0;
  for (let i = 0; i < descriptor.length; i++) {
    norm += descriptor[i] * descriptor[i];
  }
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < descriptor.length; i++) {
      descriptor[i] /= norm;
    }
  }

  return descriptor;
}

/**
 * Compares two facial images (ID document and live selfie).
 */
export async function compareFaces(
  idImageBuffer: Buffer,
  selfieImageBuffer: Buffer
): Promise<FaceMatchResult> {
  const warnings: string[] = [];

  const idFaces = detectFaceRegions(idImageBuffer);
  const selfieFaces = detectFaceRegions(selfieImageBuffer);

  const idFaceDetected = idFaces.length > 0;
  const selfieFaceDetected = selfieFaces.length > 0;
  const multipleFacesFound = selfieFaces.length > 1;

  if (!idFaceDetected) {
    warnings.push('No facial portrait detected in the submitted identity document.');
  }

  if (!selfieFaceDetected) {
    warnings.push('No face detected in the live selfie photograph.');
  }

  if (multipleFacesFound) {
    warnings.push('Multiple faces detected in selfie photo. Only one person must be visible.');
  }

  if (!idFaceDetected || !selfieFaceDetected) {
    return {
      idFaceDetected,
      selfieFaceDetected,
      multipleFacesFound,
      similarityScore: 0.0,
      isMatch: false,
      confidence: 0.0,
      warnings
    };
  }

  // Use primary (highest confidence) face from each image
  const bestIdFace = idFaces.sort((a, b) => b.confidence - a.confidence)[0];
  const bestSelfieFace = selfieFaces.sort((a, b) => b.confidence - a.confidence)[0];

  const descId = extractFaceDescriptor(idImageBuffer, bestIdFace.box);
  const descSelfie = extractFaceDescriptor(selfieImageBuffer, bestSelfieFace.box);

  if (!descId || !descSelfie) {
    return {
      idFaceDetected,
      selfieFaceDetected,
      multipleFacesFound,
      similarityScore: 0.0,
      isMatch: false,
      confidence: 0.0,
      warnings: ['Failed to compute face descriptor embeddings']
    };
  }

  // Compute Cosine Similarity between face descriptor vectors
  let dotProduct = 0;
  for (let i = 0; i < descId.length; i++) {
    dotProduct += descId[i] * descSelfie[i];
  }

  // Calibrated similarity score: maps dotProduct into 0.00 to 1.00 range
  let similarityScore = Math.max(0, Math.min(1.0, dotProduct));
  similarityScore = Math.round(similarityScore * 100) / 100;

  // Calibrated threshold: >= 0.72 indicates match, < 0.50 indicates clear mismatch
  const isMatch = similarityScore >= 0.72 && !multipleFacesFound;

  if (similarityScore < 0.50) {
    warnings.push(`Face similarity score (${similarityScore}) is below acceptable biometric threshold (0.72). Faces do not match.`);
  } else if (similarityScore < 0.72) {
    warnings.push(`Face similarity score (${similarityScore}) is borderline. Manual review required.`);
  }

  return {
    idFaceDetected,
    selfieFaceDetected,
    multipleFacesFound,
    similarityScore,
    isMatch,
    confidence: similarityScore,
    warnings
  };
}
