import { createHmac, timingSafeEqual } from 'node:crypto';

/** HMAC-SHA256 hex over `${timestamp}.${body}`. Used for gateway webhooks, department deliveries and QR tokens. */
export function sign(secret: string, body: string, timestamp: number): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

/**
 * Verifies a signature in constant time and rejects stale timestamps (replay protection).
 * Header format used everywhere: `t=<unix seconds>,v1=<hex>`.
 */
export function verifySignature(secret: string, body: string, header: string | undefined, toleranceSeconds = 300, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const t = Number(parts['t']);
  const v1 = parts['v1'];
  if (!Number.isFinite(t) || !v1) return false;
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return false;
  const expected = Buffer.from(sign(secret, body, t), 'hex');
  const got = Buffer.from(v1, 'hex');
  return expected.length === got.length && timingSafeEqual(expected, got);
}

export const signatureHeader = (secret: string, body: string, nowSeconds = Math.floor(Date.now() / 1000)): string =>
  `t=${nowSeconds},v1=${sign(secret, body, nowSeconds)}`;

/**
 * QR token: `<applicationId>.<version>.<mac>`. Contains NO personal data - only ids. The verifier looks the
 * card up server-side, so an invalidated version fails even though its signature is still mathematically valid.
 */
export function makeQrToken(secret: string, applicationId: string, version: number): string {
  const mac = createHmac('sha256', secret).update(`qr|${applicationId}|${version}`).digest('base64url').slice(0, 32);
  return `${applicationId}.${version}.${mac}`;
}
export function parseQrToken(secret: string, token: string): { applicationId: string; version: number } | null {
  const m = /^([0-9a-fA-F-]{36})\.(\d{1,9})\.([A-Za-z0-9_-]{32})$/.exec(token);
  if (!m) return null;
  const expected = makeQrToken(secret, m[1]!, Number(m[2]));
  const a = Buffer.from(expected);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b) ? { applicationId: m[1]!, version: Number(m[2]) } : null;
}
