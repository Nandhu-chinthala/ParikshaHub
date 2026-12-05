import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import zlib from 'node:zlib';
import { createLogger, createServiceApp } from '@parikshahub/shared';
import {
  authenticate, requireRole, signToken, verifyToken, hashPassword, verifyPassword, assertOwnerOrStaff,
  sign, verifySignature, signatureHeader, makeQrToken, parseQrToken, sniffImage, validateImageUpload, assertJwtSecret,
} from '../src';

const SECRET = 'x'.repeat(40);

function crc32(buf: Buffer): number {
  let c, crc = 0xffffffff;
  for (const b of buf) { c = (crc ^ b) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; }
  return (crc ^ 0xffffffff) >>> 0;
}
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};
export function tinyPng(w = 4, h = 4): Buffer {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  const raw = Buffer.alloc((w + 1) * h);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

describe('authentication & RBAC (HTTP)', () => {
  const logger = createLogger({ service: 't', level: 'silent' });
  const app = createServiceApp({
    serviceName: 't', logger,
    registerRoutes: (r) => {
      r.get('/me', authenticate(SECRET), (req, res) => res.json(req.user));
      r.get('/admin', authenticate(SECRET), requireRole('EXAM_ADMIN', 'SYSTEM_ADMIN'), (_q, res) => res.json({ ok: true }));
      r.get('/cand/:cid', authenticate(SECRET), (req, res) => { assertOwnerOrStaff(req.user, req.params.cid!, ['EXAM_ADMIN']); res.json({ ok: true }); });
    },
  });
  const tok = (role: any, extra = {}) => `Bearer ${signToken({ userId: 'u1', role, ...extra }, SECRET)}`;

  it('rejects missing, malformed, wrongly-signed and expired tokens with 401', async () => {
    expect((await request(app).get('/me')).status).toBe(401);
    expect((await request(app).get('/me').set('authorization', 'Bearer junk')).status).toBe(401);
    expect((await request(app).get('/me').set('authorization', `Bearer ${signToken({ userId: 'u', role: 'CANDIDATE' }, 'y'.repeat(40))}`)).status).toBe(401);
    expect((await request(app).get('/me').set('authorization', `Bearer ${signToken({ userId: 'u', role: 'CANDIDATE' }, SECRET, -10)}`)).status).toBe(401);
  });
  it('rejects alg=none forged tokens', async () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const forged = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'u', role: 'SYSTEM_ADMIN', iss: 'parikshahub', aud: 'parikshahub-api', exp: 9999999999 })}.`;
    expect((await request(app).get('/admin').set('authorization', `Bearer ${forged}`)).status).toBe(401);
  });
  it('enforces roles on the server: candidate gets 403 on admin route, admin gets 200', async () => {
    expect((await request(app).get('/admin').set('authorization', tok('CANDIDATE'))).status).toBe(403);
    expect((await request(app).get('/admin').set('authorization', tok('FINANCE_ADMIN'))).status).toBe(403);
    expect((await request(app).get('/admin').set('authorization', tok('EXAM_ADMIN'))).status).toBe(200);
  });
  it('candidate isolation: other candidates see 404, owner and staff see 200', async () => {
    expect((await request(app).get('/cand/c1').set('authorization', tok('CANDIDATE', { candidateId: 'c2' }))).status).toBe(404);
    expect((await request(app).get('/cand/c1').set('authorization', tok('CANDIDATE', { candidateId: 'c1' }))).status).toBe(200);
    expect((await request(app).get('/cand/c1').set('authorization', tok('EXAM_ADMIN'))).status).toBe(200);
    expect((await request(app).get('/cand/c1').set('authorization', tok('EVALUATOR'))).status).toBe(403);
  });
});

describe('passwords, jwt, secrets', () => {
  it('hashes with scrypt and verifies', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h).not.toContain('correct');
    expect(await verifyPassword('correct horse battery', h)).toBe(true);
    expect(await verifyPassword('wrong', h)).toBe(false);
  });
  it('token round-trips claims', () => {
    expect(verifyToken(signToken({ userId: 'u', role: 'DEPARTMENT_OFFICER', departmentId: 'd' }, SECRET), SECRET)).toEqual({ userId: 'u', role: 'DEPARTMENT_OFFICER', departmentId: 'd', candidateId: undefined });
  });
  it('refuses weak JWT secrets', () => {
    expect(() => assertJwtSecret('short')).toThrow();
    expect(assertJwtSecret(SECRET)).toBe(SECRET);
  });
});

describe('webhook signatures', () => {
  const body = JSON.stringify({ a: 1 });
  it('accepts valid, rejects tampered / stale / malformed', () => {
    const now = 1_700_000_000;
    const h = signatureHeader('s3cret', body, now);
    expect(verifySignature('s3cret', body, h, 300, now + 10)).toBe(true);
    expect(verifySignature('s3cret', body + ' ', h, 300, now)).toBe(false);
    expect(verifySignature('other', body, h, 300, now)).toBe(false);
    expect(verifySignature('s3cret', body, h, 300, now + 1000)).toBe(false);
    expect(verifySignature('s3cret', body, undefined)).toBe(false);
    expect(verifySignature('s3cret', body, 't=abc,v1=zz')).toBe(false);
    expect(sign('k', 'b', 1)).toHaveLength(64);
  });
});

describe('QR tokens', () => {
  const app = '123e4567-e89b-12d3-a456-426614174000';
  it('round-trips and contains no personal data', () => {
    const t = makeQrToken('qrsecret', app, 3);
    expect(parseQrToken('qrsecret', t)).toEqual({ applicationId: app, version: 3 });
    expect(t.startsWith(app)).toBe(true);
  });
  it('rejects tampering (version bump, wrong secret, garbage)', () => {
    const t = makeQrToken('qrsecret', app, 3);
    expect(parseQrToken('qrsecret', t.replace('.3.', '.4.'))).toBeNull();
    expect(parseQrToken('other', t)).toBeNull();
    expect(parseQrToken('qrsecret', 'garbage')).toBeNull();
  });
});

describe('upload validation', () => {
  it('accepts a real PNG and reports dimensions + checksum', () => {
    const r = validateImageUpload(tinyPng(8, 6), { maxBytes: 10_000 });
    expect(r).toMatchObject({ mime: 'image/png', width: 8, height: 6 });
    expect(r.checksum).toHaveLength(64);
  });
  it('rejects non-images, spoofed content, truncated files, oversize, empty', () => {
    expect(() => validateImageUpload(Buffer.from('<script>alert(1)</script>'), { maxBytes: 1000 })).toThrow(/valid PNG or JPEG/);
    const png = tinyPng();
    expect(sniffImage(png.subarray(0, png.length - 6))).toBeNull(); // truncated => corrupt
    expect(() => validateImageUpload(png, { maxBytes: 10 })).toThrow(/too large/);
    expect(() => validateImageUpload(Buffer.alloc(0), { maxBytes: 10 })).toThrow(/Empty/);
    expect(() => validateImageUpload(tinyPng(2, 2), { maxBytes: 10_000, minWidth: 10 })).toThrow(/too small/);
  });
});
