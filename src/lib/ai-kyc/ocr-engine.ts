import { createWorker } from 'tesseract.js';
import { OcrResult } from './schema';

/**
 * Normalizes strings by removing non-alphanumeric noise, accents, and multiple spaces.
 */
export function normalizeText(str: string): string {
  if (!str) return '';
  return str
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Computes Levenshtein distance between two strings.
 */
function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const row = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) row[j] = j;

  for (let i = 1; i <= m; i++) {
    let prev = i - 1;
    row[0] = i;
    for (let j = 1; j <= n; j++) {
      const cur = row[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + cost);
      prev = cur;
    }
  }

  return row[n];
}

/**
 * Calculates string similarity score between 0.00 and 1.00.
 */
export function stringSimilarity(s1: string, s2: string): number {
  const a = normalizeText(s1);
  const b = normalizeText(s2);
  if (!a && !b) return 1.0;
  if (!a || !b) return 0.0;
  if (a === b) return 1.0;
  if (a.includes(b) || b.includes(a)) return 0.95;

  const maxLen = Math.max(a.length, b.length);
  const dist = levenshtein(a, b);
  return Math.max(0, 1 - dist / maxLen);
}

/**
 * Parses and extracts dates from text in various global and Nigerian document formats:
 * YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY, DD Month YYYY
 */
export function extractDatesFromText(text: string): string[] {
  const dates: string[] = [];
  const regexes = [
    /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/g, // YYYY-MM-DD
    /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/g, // DD-MM-YYYY or MM-DD-YYYY
    /\b(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{4})\b/gi
  ];

  const monthMap: Record<string, string> = {
    jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
    jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12'
  };

  // YYYY-MM-DD
  let match;
  while ((match = regexes[0].exec(text)) !== null) {
    const y = match[1];
    const m = match[2].padStart(2, '0');
    const d = match[3].padStart(2, '0');
    dates.push(`${y}-${m}-${d}`);
  }

  // DD-MM-YYYY
  while ((match = regexes[1].exec(text)) !== null) {
    const p1 = match[1].padStart(2, '0');
    const p2 = match[2].padStart(2, '0');
    const y = match[3];
    // Push both interpretations if ambiguous
    dates.push(`${y}-${p2}-${p1}`);
    dates.push(`${y}-${p1}-${p2}`);
  }

  // DD Month YYYY
  while ((match = regexes[2].exec(text)) !== null) {
    const d = match[1].padStart(2, '0');
    const m = monthMap[match[2].toLowerCase().slice(0, 3)] || '01';
    const y = match[3];
    dates.push(`${y}-${m}-${d}`);
  }

  return Array.from(new Set(dates));
}

export interface ExpectedDetails {
  firstname: string;
  lastname: string;
  dob: string; // YYYY-MM-DD
  nin: string;
  documentType: string;
}

/**
 * Runs OCR on document buffer using Tesseract.js (open-source local inference).
 */
export async function runDocumentOcr(
  imageBuffer: Buffer,
  expected: ExpectedDetails
): Promise<OcrResult> {
  const warnings: string[] = [];

  let rawText = '';
  let ocrConfidence = 0;

  let worker;
  try {
    worker = await createWorker('eng');
    const ret = await worker.recognize(imageBuffer);
    rawText = ret.data.text || '';
    ocrConfidence = (ret.data.confidence || 0) / 100;
  } catch (err: any) {
    warnings.push(`OCR extraction warning: ${err.message || 'Worker recognition failed'}`);
  } finally {
    if (worker) {
      try {
        await worker.terminate();
      } catch (_) {}
    }
  }

  const normalizedRaw = normalizeText(rawText);

  // 1. Name Matching
  const expectedFirst = normalizeText(expected.firstname);
  const expectedLast = normalizeText(expected.lastname);
  const fullName = `${expectedFirst} ${expectedLast}`.trim();
  const reverseFullName = `${expectedLast} ${expectedFirst}`.trim();

  let nameMatchScore = 0.0;
  const rawWords = normalizedRaw.split(/\s+/);

  const hasFirst = expectedFirst ? rawWords.some((w) => stringSimilarity(w, expectedFirst) >= 0.85) : false;
  const hasLast = expectedLast ? rawWords.some((w) => stringSimilarity(w, expectedLast) >= 0.85) : false;

  if (hasFirst && hasLast) {
    nameMatchScore = 1.0;
  } else if (hasFirst || hasLast) {
    nameMatchScore = 0.65;
  } else {
    // Sliding window over 2-3 words
    for (let i = 0; i < rawWords.length - 1; i++) {
      const windowStr = `${rawWords[i]} ${rawWords[i + 1]}`;
      const sim1 = stringSimilarity(windowStr, fullName);
      const sim2 = stringSimilarity(windowStr, reverseFullName);
      nameMatchScore = Math.max(nameMatchScore, sim1, sim2);
    }
  }

  nameMatchScore = Math.round(nameMatchScore * 100) / 100;
  if (nameMatchScore < 0.70) {
    warnings.push(`Extracted document name does not closely match submitted name (${expected.firstname} ${expected.lastname}).`);
  }

  // 2. Date of Birth Matching
  const cleanSubmittedDob = expected.dob ? expected.dob.slice(0, 10) : '';
  const foundDates = extractDatesFromText(rawText);
  let dobMatch = false;

  if (cleanSubmittedDob) {
    dobMatch = foundDates.includes(cleanSubmittedDob);
    if (!dobMatch) {
      // Check partial match (year + month or year + day)
      const [expY, expM, expD] = cleanSubmittedDob.split('-');
      for (const d of foundDates) {
        const [fY, fM, fD] = d.split('-');
        if (fY === expY && (fM === expM || fD === expD)) {
          dobMatch = true;
          break;
        }
      }
    }
  }

  if (!dobMatch && cleanSubmittedDob) {
    warnings.push(`Date of birth (${cleanSubmittedDob}) was not detected in document text.`);
  }

  // 3. Document Identification / NIN Matching
  const cleanNin = (expected.nin || '').replace(/[^a-zA-Z0-9]/g, '');
  let docNumberMatch = false;
  if (cleanNin) {
    const rawNoSpace = rawText.replace(/[^a-zA-Z0-9]/g, '');
    docNumberMatch = rawNoSpace.includes(cleanNin);
    if (!docNumberMatch && cleanNin.length >= 6) {
      // Check 6-digit substring overlap
      const prefix = cleanNin.slice(0, 6);
      const suffix = cleanNin.slice(-5);
      docNumberMatch = rawNoSpace.includes(prefix) && rawNoSpace.includes(suffix);
    }
  }

  if (!docNumberMatch && cleanNin) {
    warnings.push(`Document identification number (${cleanNin}) was not detected in document text.`);
  }

  // 4. Document Type Validation
  const docTypeLower = (expected.documentType || '').toLowerCase();
  let docTypeMatch = false;
  if (docTypeLower.includes('nin') || docTypeLower.includes('national')) {
    docTypeMatch = normalizedRaw.includes('national') || normalizedRaw.includes('identity') || normalizedRaw.includes('nimc') || normalizedRaw.includes('nin');
  } else if (docTypeLower.includes('voter')) {
    docTypeMatch = normalizedRaw.includes('voter') || normalizedRaw.includes('inec') || normalizedRaw.includes('commission');
  } else if (docTypeLower.includes('license') || docTypeLower.includes('driver')) {
    docTypeMatch = normalizedRaw.includes('driver') || normalizedRaw.includes('license') || normalizedRaw.includes('frsc');
  } else if (docTypeLower.includes('passport')) {
    docTypeMatch = normalizedRaw.includes('passport') || normalizedRaw.includes('republic') || normalizedRaw.includes('immigration');
  } else {
    docTypeMatch = true;
  }

  // 5. Expiration Date Check
  let isExpired = false;
  let expiryDateFound: string | undefined;
  const nowStr = new Date().toISOString().slice(0, 10);

  // Search for expiry date markers
  const expMatch = rawText.match(/(?:expir|valid\s+until|expiry|date\s+of\s+expiry)[:\s]*([0-9a-zA-Z\s/-]+)/i);
  if (expMatch) {
    const parsedExpDates = extractDatesFromText(expMatch[1]);
    if (parsedExpDates.length > 0) {
      expiryDateFound = parsedExpDates[0];
      if (expiryDateFound < nowStr) {
        isExpired = true;
        warnings.push(`Document appears to be EXPIRED (Expiry Date: ${expiryDateFound}).`);
      }
    }
  }

  // Calculate composite OCR score
  let matchWeights = 0;
  if (nameMatchScore >= 0.70) matchWeights += 0.40;
  if (dobMatch) matchWeights += 0.25;
  if (docNumberMatch) matchWeights += 0.25;
  if (docTypeMatch) matchWeights += 0.10;

  const confidence = Math.round((ocrConfidence * 0.3 + matchWeights * 0.7) * 100) / 100;

  return {
    rawText,
    extractedName: `${expectedFirst} ${expectedLast}`,
    nameMatchScore,
    extractedDob: cleanSubmittedDob,
    dobMatch,
    extractedDocNumber: cleanNin,
    docNumberMatch,
    extractedDocType: expected.documentType,
    docTypeMatch,
    isExpired,
    expiryDateFound,
    confidence,
    warnings
  };
}
