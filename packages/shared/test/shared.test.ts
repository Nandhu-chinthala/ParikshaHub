import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { z } from 'zod';
import {
  AppError,
  ConfigError,
  asyncHandler,
  createLogger,
  createServiceApp,
  createServiceConfig,
  parseEnv,
} from '../src';

const logger = createLogger({ service: 'test', level: 'silent' });

const app = createServiceApp({
  serviceName: 'test',
  logger,
  readinessChecks: [
    { name: 'good', check: async () => undefined },
    { name: 'bad', check: async () => { throw new Error('boom'); } },
  ],
  registerRoutes: (r) => {
    r.get('/app-error', () => { throw AppError.conflict('already exists', { id: 1 }); });
    r.get('/bug', () => { throw new Error('secret internal detail'); });
    r.get('/async-bug', asyncHandler(async () => { throw new Error('async secret'); }));
    r.post('/validate', (req) => { z.object({ n: z.number() }).parse(req.body); });
  },
});

describe('error handling', () => {
  it('maps AppError to its status, code and details', async () => {
    const res = await request(app).get('/app-error');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'CONFLICT', details: { id: 1 } });
  });

  it('hides internal error messages behind a generic 500', async () => {
    for (const path of ['/bug', '/async-bug']) {
      const res = await request(app).get(path);
      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      expect(JSON.stringify(res.body)).not.toMatch(/secret/);
    }
  });

  it('turns ZodError into a 400 with field details', async () => {
    const res = await request(app).post('/validate').send({ n: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details[0].path).toBe('n');
  });

  it('turns malformed JSON into a 400', async () => {
    const res = await request(app).post('/validate').set('content-type', 'application/json').send('{bad');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('correlation ids', () => {
  it('echoes a valid incoming id and includes it in error bodies', async () => {
    const res = await request(app).get('/nope').set('x-correlation-id', 'abc-123');
    expect(res.headers['x-correlation-id']).toBe('abc-123');
    expect(res.body.error.correlationId).toBe('abc-123');
  });

  it('replaces an unsafe incoming id with a generated one', async () => {
    const res = await request(app).get('/health').set('x-correlation-id', 'bad id with spaces!');
    expect(res.headers['x-correlation-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('readiness', () => {
  it('returns 503 and per-dependency status when a check fails', async () => {
    const res = await request(app).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: 'not_ready', checks: { good: 'up', bad: 'down' } });
  });

  it('liveness stays 200 even when a dependency is down', async () => {
    expect((await request(app).get('/health')).status).toBe(200);
  });
});

describe('config', () => {
  it('applies defaults', () => {
    expect(createServiceConfig({}, 4001)).toMatchObject({ PORT: 4001, NODE_ENV: 'development', LOG_LEVEL: 'info' });
  });

  it('reports invalid variable names without leaking values', () => {
    try {
      parseEnv(z.object({ SECRET_URL: z.string().url() }), { SECRET_URL: 'hunter2-not-a-url' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toContain('SECRET_URL');
      expect((err as Error).message).not.toContain('hunter2');
    }
  });

  it('validates optional infrastructure URLs when present', () => {
    expect(() => createServiceConfig({ DATABASE_URL: 'not a url' }, 4001)).toThrow(/DATABASE_URL/);
    expect(createServiceConfig({ DATABASE_URL: 'postgresql://u:p@localhost:5432/db' }, 4001).DATABASE_URL).toBeDefined();
  });
});
