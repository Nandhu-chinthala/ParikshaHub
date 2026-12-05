import { createHash } from 'node:crypto';
import { AppError } from '@parikshahub/shared';

export type ImageType = { mime: 'image/jpeg' | 'image/png'; ext: 'jpg' | 'png'; width: number; height: number };

/**
 * Secure upload validation. NEVER trust the client's Content-Type or filename: we sniff magic bytes,
 * parse real dimensions, enforce size limits, and store under a server-generated key.
 * Returns null for anything that is not a well-formed PNG/JPEG header (used to detect CORRUPT scans too).
 */
export function sniffImage(buf: Buffer): ImageType | null {
  if (buf.length >= 24 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    if (buf.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
    // a valid PNG must end with an IEND chunk - catches truncated uploads
    if (!buf.subarray(buf.length - 12).equals(Buffer.from('0000000049454e44ae426082', 'hex'))) return null;
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { mime: 'image/png', ext: 'png', width, height } : null;
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    if (!(buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9)) return null; // truncated JPEG
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1]!;
      if (marker >= 0xc0 && marker <= 0xc3) return { mime: 'image/jpeg', ext: 'jpg', height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return null;
}

export interface UploadRules { maxBytes: number; minWidth?: number; minHeight?: number; maxWidth?: number; maxHeight?: number }

export function validateImageUpload(buf: Buffer, rules: UploadRules): ImageType & { checksum: string } {
  if (buf.length === 0) throw AppError.validation('Empty upload');
  if (buf.length > rules.maxBytes) throw AppError.validation(`File too large (max ${rules.maxBytes} bytes)`);
  const t = sniffImage(buf);
  if (!t) throw AppError.validation('Not a valid PNG or JPEG image');
  if ((rules.minWidth && t.width < rules.minWidth) || (rules.minHeight && t.height < rules.minHeight)) throw AppError.validation('Image dimensions too small');
  if ((rules.maxWidth && t.width > rules.maxWidth) || (rules.maxHeight && t.height > rules.maxHeight)) throw AppError.validation('Image dimensions too large');
  return { ...t, checksum: createHash('sha256').update(buf).digest('hex') };
}
