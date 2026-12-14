import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

/**
 * Saves a base64-encoded image or document to disk matching PHP's storage structure,
 * returning ONLY the clean short filename (e.g. "a1b2c3d4e5.jpg") suitable for MySQL VARCHAR(255).
 */
export async function saveBase64File(
  base64String: string,
  targetFolder: 'kyc' | 'profilephotos',
  prefix: string = ''
): Promise<string> {
  if (!base64String || typeof base64String !== 'string') {
    return '';
  }

  const trimmed = base64String.trim();

  // If already a clean filename (e.g. "abc12345.jpg"), return as-is
  if (!trimmed.startsWith('data:') && trimmed.length <= 100 && !trimmed.includes('/') && !trimmed.includes('\\')) {
    return trimmed;
  }

  // If it's a URL path, extract just the filename if it fits
  if (trimmed.startsWith('http') || (trimmed.startsWith('/') && !trimmed.startsWith('data:'))) {
    const filenameFromUrl = trimmed.split('/').pop()?.split('?')[0];
    if (filenameFromUrl && filenameFromUrl.length <= 100) {
      return filenameFromUrl;
    }
  }

  // Determine file extension and decode base64 buffer
  let extension = targetFolder === 'profilephotos' ? 'jpg' : 'png';
  let buffer: Buffer;

  const match = trimmed.match(/^data:([a-zA-Z0-9]+\/[a-zA-Z0-9-.+]+);base64,(.+)$/);
  if (match) {
    const mime = match[1].toLowerCase();
    const data = match[2];
    if (mime === 'image/png') extension = 'png';
    else if (mime === 'image/jpeg' || mime === 'image/jpg') extension = 'jpg';
    else if (mime === 'application/pdf') extension = 'pdf';
    else if (mime === 'image/webp') extension = 'webp';
    buffer = Buffer.from(data, 'base64');
  } else if (trimmed.startsWith('data:')) {
    const commaIndex = trimmed.indexOf(',');
    const data = commaIndex !== -1 ? trimmed.slice(commaIndex + 1) : trimmed;
    buffer = Buffer.from(data, 'base64');
  } else {
    buffer = Buffer.from(trimmed, 'base64');
  }

  // Generate 10-character alphanumeric filename matching PHP's get_rand_alphanumeric(10)
  const randomHex = crypto.randomBytes(5).toString('hex');
  const filename = `${prefix ? prefix + '_' : ''}${randomHex}.${extension}`;

  // Candidate destination paths (handles Next.js standalone, Hostinger VPS, or shared hosting)
  const targetDirs = [
    // 1. Next.js public directory (servable via Next.js at /dashboard/assets/img/...)
    path.join(process.cwd(), 'public', 'dashboard', 'assets', 'img', targetFolder),
    // 2. Relative to backend directory (c:\Users\PC\Desktop\emmmarapp\dashboard\assets\img\...)
    path.join(process.cwd(), '..', 'dashboard', 'assets', 'img', targetFolder),
    // 3. Hostinger public_html structure
    path.join(process.cwd(), '..', 'public_html', 'dashboard', 'assets', 'img', targetFolder),
    path.join(process.cwd(), '..', '..', 'public_html', 'dashboard', 'assets', 'img', targetFolder)
  ];

  for (const dir of targetDirs) {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(path.join(dir, filename), buffer);
    } catch (_) {
      // Ignore directory write failure in locations that don't exist
    }
  }

  return filename;
}
