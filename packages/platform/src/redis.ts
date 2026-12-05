import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import type { RequestHandler } from 'express';
import type { Logger } from 'pino';
import { AppError } from '@parikshahub/shared';

export type { Redis };

/** Fails fast (2 retries per command) instead of queueing forever, so Redis outages surface as clear errors. */
export function createRedis(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: 2, enableOfflineQueue: false, lazyConnect: false, connectTimeout: 3000 });
}

/** Readiness probe: PING with a hard timeout. Used by /ready so Redis unavailability is reported, not hidden. */
export async function redisHealthCheck(redis: Redis): Promise<void> {
  const res = await Promise.race([
    redis.ping(),
    new Promise<string>((_, rej) => setTimeout(() => rej(new Error('redis ping timeout')), 1500)),
  ]);
  if (res !== 'PONG') throw new Error('unexpected redis reply');
}

// Atomic fixed-window counter: INCR and (first hit only) set expiry in one script, so a crash between the
// two commands can never leave a counter without a TTL (which would block a client forever).
const RATE_LUA = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {c, redis.call('PTTL', KEYS[1])}`;

export interface RateLimitOptions {
  name: string;
  max: number;
  windowMs: number;
  /** Identify the caller; default = client IP. Use the user id for authenticated routes. */
  key?: (req: Parameters<RequestHandler>[0]) => string;
  /**
   * If Redis is down: `open` lets traffic through (availability; logged loudly) and `closed` rejects with 503
   * (use for credential endpoints where brute-force protection matters more than availability).
   */
  onRedisFailure?: 'open' | 'closed';
}

export function rateLimit(redis: Redis, logger: Logger, o: RateLimitOptions): RequestHandler {
  const mode = o.onRedisFailure ?? 'open';
  return async (req, res, next) => {
    const id = o.key ? o.key(req) : (req.ip ?? 'unknown');
    try {
      const [count, ttl] = (await redis.eval(RATE_LUA, 1, `rl:${o.name}:${id}`, o.windowMs)) as [number, number];
      res.setHeader('RateLimit-Limit', o.max);
      res.setHeader('RateLimit-Remaining', Math.max(0, o.max - count));
      if (count > o.max) {
        res.setHeader('Retry-After', Math.ceil(Math.max(ttl, 0) / 1000));
        return next(AppError.rateLimited());
      }
      next();
    } catch (err) {
      logger.error({ err, limiter: o.name }, 'rate limiter: redis unavailable');
      if (mode === 'closed') return next(AppError.unavailable('Rate limiting backend unavailable'));
      next();
    }
  };
}

/**
 * Read-through cache. CACHE IS AN OPTIMISATION ONLY: any Redis error falls back to the loader (database),
 * so Redis downtime degrades latency but never correctness or availability of result lookups.
 */
export async function cached<T>(redis: Redis | null, logger: Logger, key: string, ttlSeconds: number, loader: () => Promise<T>): Promise<T> {
  if (redis) {
    try {
      const hit = await redis.get(key);
      if (hit !== null) return JSON.parse(hit) as T;
    } catch (err) {
      logger.warn({ err, key }, 'cache read failed, falling back to database');
    }
  }
  const value = await loader();
  if (redis && value !== undefined) {
    redis.set(key, JSON.stringify(value), 'EX', ttlSeconds).catch((err) => logger.warn({ err, key }, 'cache write failed'));
  }
  return value;
}

/** Invalidate a whole namespace in O(1) by bumping its version number (keys embed the version). */
export async function namespaceVersion(redis: Redis | null, ns: string): Promise<string> {
  if (!redis) return '0';
  try {
    return (await redis.get(`ver:${ns}`)) ?? '0';
  } catch {
    return '0';
  }
}
export async function bumpNamespace(redis: Redis | null, logger: Logger, ns: string): Promise<void> {
  if (!redis) return;
  try {
    await redis.incr(`ver:${ns}`);
  } catch (err) {
    logger.error({ err, ns }, 'cache invalidation failed - entries expire via TTL');
  }
}

const UNLOCK_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

/**
 * Temporary processing lock (SET NX PX). Used to avoid duplicate WORK (e.g. two workers rendering the same
 * PDF), never as the correctness guarantee - correctness always comes from DB constraints.
 * The random token + compare-and-delete prevents releasing someone else's lock after our TTL expired.
 */
export async function acquireLock(redis: Redis, key: string, ttlMs: number): Promise<string | null> {
  const token = randomUUID();
  const ok = await redis.set(`lock:${key}`, token, 'PX', ttlMs, 'NX');
  return ok === 'OK' ? token : null;
}
export async function releaseLock(redis: Redis, key: string, token: string): Promise<void> {
  await redis.eval(UNLOCK_LUA, 1, `lock:${key}`, token);
}
