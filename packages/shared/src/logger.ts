import pino, { type Logger } from 'pino';
import { getCorrelationId } from './correlation';

export interface LoggerOptions {
  service: string;
  level: string;
  /** Human-readable output for local development only. */
  pretty?: boolean;
}

/**
 * Structured JSON logger. Each line carries the service name and current correlation id.
 * Secrets are redacted; do not log personal data (names, phones, DOB) - log ids instead.
 */
export function createLogger({ service, level, pretty = false }: LoggerOptions): Logger {
  return pino({
    level,
    base: { service },
    mixin: () => ({ correlationId: getCorrelationId() }),
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.token', '*.secret'],
      censor: '[REDACTED]',
    },
    ...(pretty ? { transport: { target: 'pino-pretty', options: { colorize: true } } } : {}),
  });
}
