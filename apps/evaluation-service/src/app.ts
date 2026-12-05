import type { Express } from 'express';
import { createServiceApp } from '@parikshahub/shared';
import { parseOrigins, securityMiddleware } from '@parikshahub/platform';
import type { Deps } from './container';
import { registerRoutes } from './routes';
import { SERVICE_NAME } from './config';

export function buildApp(deps: Deps): Express {
  return createServiceApp({
    serviceName: SERVICE_NAME, logger: deps.logger, readinessChecks: deps.readiness,
    middleware: securityMiddleware(parseOrigins(deps.config.CORS_ORIGINS)),
    extraPublicRoutes: (r) => r.get('/metrics', (_q, res) => res.type('text/plain').send(deps.metrics.render())),
    registerRoutes: registerRoutes(deps),
  });
}
