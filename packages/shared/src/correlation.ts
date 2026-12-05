import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export const CORRELATION_HEADER = 'x-correlation-id';
const store = new AsyncLocalStorage<{ correlationId: string }>();

/** Correlation id of the current request/job, if any. Used by the logger and (later) event publishing. */
export const getCorrelationId = (): string | undefined => store.getStore()?.correlationId;

/** Accepts only short, safe ids from callers so they cannot inject log noise. */
const SAFE_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** Reuses the caller's x-correlation-id or generates one, echoes it back, and makes it available async-wide. */
export function correlationMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header(CORRELATION_HEADER);
  const correlationId = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader(CORRELATION_HEADER, correlationId);
  store.run({ correlationId }, next);
}
