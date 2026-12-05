import type { Express } from 'express';
import { createServiceApp } from '@parikshahub/shared';
import { securityMiddleware, parseOrigins } from '@parikshahub/platform';
import type { Deps } from './container';
import { registerRoutes } from './routes';
import { SERVICE_NAME } from './config';

/** Builds the Express app from injected dependencies (real clients in production, fakes in unit tests). */
export function buildApp(deps: Deps): Express {
  return createServiceApp({
    serviceName: SERVICE_NAME,
    logger: deps.logger,
    readinessChecks: deps.readiness,
    middleware: securityMiddleware(parseOrigins(deps.config.CORS_ORIGINS)),
    extraPublicRoutes: (r) => r.get('/metrics', (_req, res) => res.type('text/plain').send(deps.metrics.render())),
    registerRoutes: registerRoutes(deps),
  });
}
