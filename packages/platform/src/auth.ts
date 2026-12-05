import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { AppError } from '@parikshahub/shared';

export const ROLES = [
  'CANDIDATE',
  'EXAM_ADMIN',
  'FINANCE_ADMIN',
  'SCANNING_OPERATOR',
  'EVALUATOR',
  'CONTROLLER',
  'DEPARTMENT_OFFICER',
  'SYSTEM_ADMIN',
] as const;
export type RoleName = (typeof ROLES)[number];

export interface AuthUser {
  userId: string;
  role: RoleName;
  /** Present for CANDIDATE: id of their CandidateProfile. Used for ownership checks. */
  candidateId?: string;
  /** Present for DEPARTMENT_OFFICER: they may only see their own department's data. */
  departmentId?: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

const ISSUER = 'parikshahub';
const AUDIENCE = 'parikshahub-api';
const SEP = '$';

const scrypt = (pw: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> =>
  new Promise((res, rej) =>
    scryptCb(pw, salt, 32, { N: n, r, p, maxmem: 128 * n * r * 2 }, (e, k) => (e ? rej(e) : res(k))),
  );

/**
 * Password hashing with scrypt: memory-hard, built into Node, and it runs on the libuv threadpool so it never
 * blocks the event loop (pure-JS bcrypt did - measured ~5 s per hash on the dev laptop).
 * Stored as scrypt$N$r$p$salt$hash (base64) so parameters can be raised later without breaking old hashes.
 */
export async function hashPassword(plain: string): Promise<string> {
  const salt = randomBytes(16);
  const [N, r, p] = [16384, 8, 1] as const;
  const key = await scrypt(plain, salt, N, r, p);
  return ['scrypt', N, r, p, salt.toString('base64'), key.toString('base64')].join(SEP);
}

export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split(SEP);
  if (alg !== 'scrypt' || !n || !r || !p || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const got = await scrypt(plain, Buffer.from(salt, 'base64'), Number(n), Number(r), Number(p));
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export function assertJwtSecret(secret: string | undefined): string {
  if (!secret || secret.length < 32) throw new Error('JWT_SECRET must be set and at least 32 characters');
  return secret;
}

/** Short-lived access token (default 1h). HS256 pinned on verify to prevent algorithm-confusion attacks. */
export function signToken(user: AuthUser, secret: string, expiresInSeconds = 3600): string {
  return jwt.sign(
    { role: user.role, cid: user.candidateId, did: user.departmentId },
    secret,
    { algorithm: 'HS256', subject: user.userId, issuer: ISSUER, audience: AUDIENCE, expiresIn: expiresInSeconds },
  );
}

export function verifyToken(token: string, secret: string): AuthUser {
  try {
    const p = jwt.verify(token, secret, { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE }) as jwt.JwtPayload;
    if (!p.sub || !ROLES.includes(p.role as RoleName)) throw new Error('bad claims');
    return {
      userId: p.sub,
      role: p.role as RoleName,
      candidateId: p.cid as string | undefined,
      departmentId: p.did as string | undefined,
    };
  } catch {
    throw AppError.unauthenticated('Invalid or expired token');
  }
}

/** Authentication: requires `Authorization: Bearer <jwt>`; sets req.user. */
export const authenticate =
  (secret: string): RequestHandler =>
  (req: Request, _res: Response, next: NextFunction) => {
    const header = req.header('authorization');
    if (!header?.startsWith('Bearer ')) return next(AppError.unauthenticated());
    try {
      req.user = verifyToken(header.slice(7), secret);
      next();
    } catch (e) {
      next(e);
    }
  };

/** Authorization: the authenticated user must hold one of `roles`. ALWAYS enforced server-side. */
export const requireRole =
  (...roles: RoleName[]): RequestHandler =>
  (req, _res, next) => {
    if (!req.user) return next(AppError.unauthenticated());
    if (!roles.includes(req.user.role)) return next(AppError.forbidden('Your role is not allowed to perform this action'));
    next();
  };

/** Candidate data isolation: a candidate may only touch their own records; staff roles pass through. */
export function assertOwnerOrStaff(user: AuthUser | undefined, ownerCandidateId: string, staffRoles: RoleName[]): void {
  if (!user) throw AppError.unauthenticated();
  if (user.role === 'CANDIDATE') {
    if (user.candidateId !== ownerCandidateId) throw AppError.notFound(); // 404 not 403: don't reveal existence
    return;
  }
  if (!staffRoles.includes(user.role)) throw AppError.forbidden();
}

export const STAFF_ALL: RoleName[] = ['EXAM_ADMIN', 'FINANCE_ADMIN', 'SCANNING_OPERATOR', 'EVALUATOR', 'CONTROLLER', 'SYSTEM_ADMIN'];
