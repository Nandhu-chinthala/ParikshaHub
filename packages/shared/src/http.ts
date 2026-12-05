import express, { type ErrorRequestHandler, type Express, type RequestHandler, type Router } from 'express';
import pinoHttp from 'pino-http';
import type { Logger } from 'pino';
import { ZodError } from 'zod';
import { AppError } from './errors';
import type { ErrorResponse, HealthResponse, ReadinessResponse } from './contracts';
import { correlationMiddleware, getCorrelationId } from './correlation';

/** A named dependency probe, e.g. { name: 'postgres', check: () => db.ping() }. Added in later phases. */
export interface ReadinessCheck {
  name: string;
  check: () => Promise<void>;
}

export interface ServiceAppOptions {
  serviceName: string;
  logger: Logger;
  readinessChecks?: ReadinessCheck[];
  /** Domain routes, mounted after health endpoints and before the 404/error handlers. */
  registerRoutes?: (router: Router) => void;
  /** Cross-cutting middleware (security headers, CORS) applied before body parsing and routes. */
  middleware?: RequestHandler[];
  /** Extra unauthenticated endpoints such as /metrics, mounted next to /health. */
  extraPublicRoutes?: (router: Router) => void;
}

/** Wraps an async route so rejected promises reach the error handler (Express 4 does not do this itself). */
export const asyncHandler =
  (fn: (...args: Parameters<RequestHandler>) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(AppError.notFound(`Route ${req.method} ${req.path} not found`));
};

/** Single place where every error becomes a response. Unknown errors are logged in full but never leaked. */
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  const correlationId = getCorrelationId();
  let status = 500;
  let body: ErrorResponse['error'] = { code: 'INTERNAL_ERROR', message: 'Internal server error', correlationId };

  if (err instanceof AppError) {
    status = err.httpStatus;
    body = { code: err.code, message: err.message, correlationId, details: err.details };
  } else if (err instanceof ZodError) {
    status = 400;
    body = {
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      correlationId,
      details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  } else if (err instanceof SyntaxError && 'body' in err) {
    status = 400;
    body = { code: 'VALIDATION_ERROR', message: 'Malformed JSON body', correlationId };
  }

  // 5xx are bugs/outages -> error level with stack; 4xx are client mistakes -> warn without stack.
  if (status >= 500) req.log.error({ err }, 'unhandled error');
  else req.log.warn({ code: body.code, status }, 'request rejected');

  res.status(status).json({ error: body } satisfies ErrorResponse);
};

/**
 * Creates the standard service skeleton: correlation id -> request logging -> JSON parsing ->
 * /health (liveness) and /ready (dependencies) -> domain routes -> 404 -> error handler.
 */
export function createServiceApp(options: ServiceAppOptions): Express {
  const { serviceName, logger, readinessChecks = [], registerRoutes, middleware = [], extraPublicRoutes } = options;
  const app = express();
  app.disable('x-powered-by');

  app.use(correlationMiddleware);
  app.use(pinoHttp({ logger, genReqId: () => getCorrelationId() ?? '' }));
  for (const m of middleware) app.use(m);
  // Keep the exact bytes for webhook signature verification (a re-serialised JSON body would not match the MAC).
  app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { (req as unknown as { rawBody?: Buffer }).rawBody = buf; } }));

  // Liveness: "the process is up". Must NOT depend on external services, or orchestrators would restart healthy pods.
  app.get('/health', (_req, res) => {
    const body: HealthResponse = {
      status: 'ok',
      service: serviceName,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };
    res.json(body);
  });

  // Readiness: "can I serve traffic?" Reports each dependency; 503 if any is down.
  app.get(
    '/ready',
    asyncHandler(async (_req, res) => {
      const checks: ReadinessResponse['checks'] = {};
      for (const { name, check } of readinessChecks) {
        try {
          await check();
          checks[name] = 'up';
        } catch (err) {
          logger.warn({ err, dependency: name }, 'readiness check failed');
          checks[name] = 'down';
        }
      }
      const ready = Object.values(checks).every((v) => v === 'up');
      const body: ReadinessResponse = { status: ready ? 'ready' : 'not_ready', service: serviceName, checks };
      res.status(ready ? 200 : 503).json(body);
    }),
  );

  if (extraPublicRoutes) {
    const pub = express.Router();
    extraPublicRoutes(pub);
    app.use(pub);
  }

  if (registerRoutes) {
    const router = express.Router();
    registerRoutes(router);
    app.use(router);
  }

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
