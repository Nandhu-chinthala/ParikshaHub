import type { ErrorCode } from './contracts';

/**
 * Expected, client-visible failure. Anything that is NOT an AppError is treated
 * as a bug and returned as a generic 500 (details only go to logs).
 */
export class AppError extends Error {
  constructor(
    public readonly code: ErrorCode,
    public readonly httpStatus: number,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }

  static validation(message: string, details?: unknown): AppError {
    return new AppError('VALIDATION_ERROR', 400, message, details);
  }
  static unauthenticated(message = 'Authentication required'): AppError {
    return new AppError('UNAUTHENTICATED', 401, message);
  }
  static forbidden(message = 'Not allowed'): AppError {
    return new AppError('FORBIDDEN', 403, message);
  }
  static rateLimited(message = 'Too many requests'): AppError {
    return new AppError('RATE_LIMITED', 429, message);
  }
  static unavailable(message: string): AppError {
    return new AppError('DEPENDENCY_UNAVAILABLE', 503, message);
  }
  static notFound(message = 'Resource not found'): AppError {
    return new AppError('NOT_FOUND', 404, message);
  }
  static conflict(message: string, details?: unknown): AppError {
    return new AppError('CONFLICT', 409, message, details);
  }
}
