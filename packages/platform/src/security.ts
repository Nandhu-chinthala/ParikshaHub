import cors from 'cors';
import express, { type Express, type RequestHandler } from 'express';
import helmet from 'helmet';

/** Parses CORS_ORIGINS (comma separated). Empty => no cross-origin browser access at all. */
export const parseOrigins = (raw: string | undefined): string[] => (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/** Security headers + strict CORS allow-list. Applied by every service BEFORE routes. */
export function securityMiddleware(origins: string[]): RequestHandler[] {
  return [
    helmet({ crossOriginResourcePolicy: { policy: 'same-site' } }),
    cors({
      origin: (origin, cb) => cb(null, !origin || origins.includes(origin)), // no Origin header = non-browser client
      credentials: false, // we use Bearer tokens, not cookies => no CSRF surface
      allowedHeaders: ['authorization', 'content-type', 'x-correlation-id', 'idempotency-key'],
      exposedHeaders: ['x-correlation-id', 'ratelimit-remaining', 'retry-after'],
      maxAge: 600,
    }),
  ];
}

/** Raw binary body parser for uploads (validated later by magic bytes), size-capped. */
export const rawUpload = (maxBytes: number): RequestHandler => express.raw({ type: () => true, limit: maxBytes });

export function applySecurity(app: Express, origins: string[]): void {
  for (const m of securityMiddleware(origins)) app.use(m);
}
