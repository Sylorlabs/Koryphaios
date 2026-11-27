/**
 * Redis Connection Manager
 *
 * Manages Redis connections with fallback to in-memory for development.
 */

import Redis, { RedisOptions, Cluster as RedisCluster } from 'ioredis';
import { serverLog } from '../logger';
import { laneInterval, type LaneTimer } from '../runtime/lanes';

export interface RedisConfig {
  url?: string;
  host?: string;
  port?: number;
  password?: string;
  db?: number;
  tls?: boolean;
  sentinel?: {
    hosts: { host: string; port: number }[];
    masterName: string;
    password?: string;
  };
  cluster?: {
    startupNodes: { host: string; port: number }[];
    options?: RedisOptions;
  };
  maxRetriesPerRequest?: number;
  enableReadyCheck?: boolean;
  maxLoadingTimeout?: number;
  fallbackToMemory?: boolean;
  /**
   * Hand the manager an already-constructed client instead of dialing out.
   * A real ioredis client still gets the normal event wiring and ready-wait;
   * anything else (e.g. a test double) is used as-is and only `ping()` is
   * invoked on it by the health-check lane.
   */
  client?: Redis | RedisCluster | InMemoryRedis;
  /** Health-check ping cadence for real connections. Default 30s. */
  healthCheckIntervalMs?: number;
}

// Simple in-memory fallback for development
class InMemoryRedis {
  private data: Map<string, unknown> = new Map();
  private expirations: Map<string, number> = new Map();
  private timers: Map<string, NodeJS.Timeout> = new Map();
  private scripts: Map<string, string> = new Map();

  async get(key: string): Promise<string | null> {
    this.checkExpiration(key);
    const value = this.data.get(key);
    return value !== undefined ? String(value) : null;
  }

  async set(key: string, value: string, ...args: unknown[]): Promise<'OK'> {
    this.data.set(key, value);

    // Handle EX/PX arguments
    for (let i = 0; i < args.length; i++) {
      if (args[i] === 'EX' && args[i + 1]) {
        this.setExpiration(key, Number(args[i + 1]) * 1000);
      } else if (args[i] === 'PX' && args[i + 1]) {
        this.setExpiration(key, Number(args[i + 1]));
      }
    }

    return 'OK';
  }

  async del(...keys: string[]): Promise<number> {
    let count = 0;
    for (const key of keys) {
      if (this.data.has(key)) {
        this.data.delete(key);
        this.expirations.delete(key);
        const timer = this.timers.get(key);
        if (timer) {
          clearTimeout(timer);
          this.timers.delete(key);
        }
        count++;
      }
    }
    return count;
  }

  async exists(...keys: string[]): Promise<number> {
    let count = 0;
    for (const key of keys) {
      this.checkExpiration(key);
      if (this.data.has(key)) count++;
    }
    return count;
  }

  async expire(key: string, seconds: number): Promise<number> {
    if (!this.data.has(key)) return 0;
    this.setExpiration(key, seconds * 1000);
    return 1;
  }

  async ttl(key: string): Promise<number> {
    this.checkExpiration(key);
    const exp = this.expirations.get(key);
    if (!exp) return -1;
    return Math.ceil((exp - Date.now()) / 1000);
  }

  async zadd(key: string, ...args: unknown[]): Promise<number> {
    this.checkExpiration(key);
    let score: number | undefined;
    const members: { score: number; member: string }[] = [];

    for (let i = 0; i < args.length; i++) {
      if (score === undefined) {
        score = Number(args[i]);
      } else {
        members.push({ score, member: String(args[i]) });
        score = undefined;
      }
    }

    let set = this.data.get(key) as Map<string, number> | undefined;
    if (!set) {
      set = new Map();
      this.data.set(key, set);
    }

    let added = 0;
    for (const { score, member } of members) {
      if (!set.has(member)) added++;
      set.set(member, score);
    }

    return added;
  }

  async zremrangebyscore(key: string, min: string | number, max: string | number): Promise<number> {
    this.checkExpiration(key);
    const set = this.data.get(key) as Map<string, number> | undefined;
    if (!set) return 0;

    const minScore = min === '-inf' ? -Infinity : Number(min);
    const maxScore = max === '+inf' || max === 'inf' ? Infinity : Number(max);

    let removed = 0;
    for (const [member, score] of set.entries()) {
      if (score >= minScore && score <= maxScore) {
        set.delete(member);
        removed++;
      }
    }

    return removed;
  }

  async zcard(key: string): Promise<number> {
    this.checkExpiration(key);
    const set = this.data.get(key) as Map<string, number> | undefined;
    return set ? set.size : 0;
  }

  async zrange(key: string, start: number, stop: number, ...args: string[]): Promise<string[]> {
    this.checkExpiration(key);
    const set = this.data.get(key) as Map<string, number> | undefined;
    if (!set) return [];

    const entries = Array.from(set.entries());
    entries.sort((a, b) => a[1] - b[1]);

    const sliced = entries.slice(start, stop === -1 ? undefined : stop + 1);

    if (args.includes('WITHSCORES')) {
      return sliced.flatMap(([member, score]) => [member, String(score)]);
    }

    return sliced.map(([member]) => member);
  }

  async hmset(key: string, ...args: unknown[]): Promise<'OK'> {
    this.checkExpiration(key);
    let hash = this.data.get(key) as Map<string, string> | undefined;
    if (!hash) {
      hash = new Map();
      this.data.set(key, hash);
    }

    for (let i = 0; i < args.length; i += 2) {
      if (args[i + 1] !== undefined) {
        hash.set(String(args[i]), String(args[i + 1]));
      }
    }

    return 'OK';
  }

  async hmget(key: string, ...fields: string[]): Promise<(string | null)[]> {
    this.checkExpiration(key);
    const hash = this.data.get(key) as Map<string, string> | undefined;
    if (!hash) return fields.map(() => null);

    return fields.map((f) => hash.get(f) || null);
  }

  async incr(key: string): Promise<number> {
    this.checkExpiration(key);
    const current = Number(this.data.get(key) ?? 0);
    const next = current + 1;
    this.data.set(key, String(next));
    return next;
  }

  async script(command: 'LOAD', script: string): Promise<string> {
    let hash = 0;
    for (let i = 0; i < script.length; i++) {
      const char = script.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash = hash & hash;
    }
    const sha = Math.abs(hash).toString(16);
    this.scripts.set(sha, script);
    return sha;
  }

  async evalsha(sha: string | null, numKeys: number, ...args: unknown[]): Promise<unknown[]> {
    const script = sha ? this.scripts.get(sha) : null;
    const keys = args.slice(0, numKeys);
    const argv = args.slice(numKeys);

    if (script?.includes('ZREMRANGEBYSCORE')) {
      return this._execSlidingWindow(keys[0] as string, argv);
    }
    if (script?.includes('last_refill')) {
      return this._execTokenBucket(keys[0] as string, argv);
    }
    return [1, 10, Date.now() + 60000];
  }

  private async _execSlidingWindow(key: string, argv: unknown[]): Promise<unknown[]> {
    const windowMs = Number(argv[0]);
    const maxRequests = Number(argv[1]);
    const now = Number(argv[2]);
    const member = String(argv[3]);
    const ttlSeconds = Number(argv[4]);
    const windowStart = now - windowMs;

    // Keep the in-memory fallback equivalent to Redis Lua: this entire method
    // executes without an await/yield, so concurrent callers cannot interleave
    // between the count and insertion steps.
    this.checkExpiration(key);
    let set = this.data.get(key) as Map<string, number> | undefined;
    if (!set) {
      set = new Map();
      this.data.set(key, set);
    }
    for (const [existingMember, score] of set.entries()) {
      if (score >= 0 && score <= windowStart) set.delete(existingMember);
    }
    const current = set.size;

    if (current < maxRequests) {
      set.set(member, now);
      this.setExpiration(key, ttlSeconds * 1000);
      const oldestScore = Math.min(...set.values());
      const resetAt = Number.isFinite(oldestScore) ? oldestScore + windowMs : now + windowMs;
      return [1, maxRequests - current - 1, resetAt];
    } else {
      const oldestScore = Math.min(...set.values());
      const resetAt = Number.isFinite(oldestScore) ? oldestScore + windowMs : now + windowMs;
      return [0, 0, resetAt];
    }
  }

  private async _execTokenBucket(key: string, argv: unknown[]): Promise<unknown[]> {
    const bucketSize = Number(argv[0]);
    const refillRate = Number(argv[1]);
    const now = Number(argv[2]);
    const cost = Number(argv[3]);
    const ttlSeconds = Number(argv[4]);

    // Match the atomic Redis Lua path without yielding between read and write.
    this.checkExpiration(key);
    let bucket = this.data.get(key) as Map<string, string> | undefined;
    if (!bucket) {
      bucket = new Map();
      this.data.set(key, bucket);
    }
    let tokens = bucket.has('tokens') ? Number(bucket.get('tokens')) : bucketSize;
    const lastRefill = bucket.has('last_refill') ? Number(bucket.get('last_refill')) : now;

    const timePassed = Math.max(0, now - lastRefill) / 1000;
    tokens = Math.min(bucketSize, tokens + timePassed * refillRate);

    let allowed = 0;
    let remaining = 0;
    let retryAfter = 0;

    if (tokens >= cost) {
      tokens -= cost;
      allowed = 1;
      remaining = Math.floor(tokens);
    } else {
      retryAfter = Math.ceil((cost - tokens) / refillRate);
    }

    bucket.set('tokens', String(tokens));
    bucket.set('last_refill', String(now));
    this.setExpiration(key, ttlSeconds * 1000);
    return [allowed, remaining, retryAfter];
  }

  async keys(pattern: string): Promise<string[]> {
    const regex = new RegExp(pattern.replace('*', '.*').replace('?', '.'));
    return Array.from(this.data.keys()).filter((k) => regex.test(k));
  }

  async flushall(): Promise<'OK'> {
    this.data.clear();
    this.expirations.clear();
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    return 'OK';
  }

  async ping(): Promise<'PONG'> {
    return 'PONG';
  }

  async quit(): Promise<'OK'> {
    return 'OK';
  }

  private checkExpiration(key: string): void {
    const exp = this.expirations.get(key);
    if (exp && exp < Date.now()) {
      this.data.delete(key);
      this.expirations.delete(key);
    }
  }

  private setExpiration(key: string, ttlMs: number): void {
    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);

    this.expirations.set(key, Date.now() + ttlMs);
    const timer = setTimeout(() => {
      this.del(key);
    }, ttlMs);

    this.timers.set(key, timer);
  }
}

// Connection manager
class RedisManager {
  private client: Redis | RedisCluster | InMemoryRedis | null = null;
  private config: RedisConfig = {};
  private isConnected = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private healthCheckLane: LaneTimer | null = null;

  async initialize(config: RedisConfig = {}): Promise<void> {
    this.config = {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      maxLoadingTimeout: 30000,
      fallbackToMemory: process.env.NODE_ENV === 'development',
      ...config,
    };

    if (
      !this.config.url &&
      !this.config.host &&
      !this.config.sentinel &&
      !this.config.cluster &&
      !this.config.client
    ) {
      if (this.config.fallbackToMemory) {
        serverLog.warn(
          'No Redis configuration provided, using in-memory fallback (NOT FOR PRODUCTION)',
        );
        this.client = new InMemoryRedis();
        this.isConnected = true;
        return;
      }
      throw new Error(
        'Redis configuration required. Set REDIS_URL or enable fallbackToMemory for development.',
      );
    }

    await this.connect();
    this.startHealthChecks();
  }

  getClient(): Redis | RedisCluster | InMemoryRedis {
    if (!this.client) {
      throw new Error('Redis not initialized. Call initialize() first.');
    }
    return this.client;
  }

  isHealthy(): boolean {
    return this.isConnected && this.client !== null;
  }

  async close(): Promise<void> {
    this.stopHealthChecks();

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.client instanceof Redis) {
      await this.client.quit();
    }

    this.client = null;
    this.isConnected = false;
  }

  private async connect(): Promise<void> {
    try {
      if (this.config.client) {
        // Caller-provided client: no dial-out. setupEventHandlers and
        // waitForReady below still apply when it is a real ioredis instance.
        this.client = this.config.client;
      } else if (this.config.cluster) {
        this.client = new RedisCluster(
          this.config.cluster.startupNodes,
          this.config.cluster.options,
        );
      } else if (this.config.sentinel) {
        this.client = new Redis({
          sentinels: this.config.sentinel.hosts,
          name: this.config.sentinel.masterName,
          sentinelPassword: this.config.sentinel.password,
          password: this.config.password,
          maxRetriesPerRequest: this.config.maxRetriesPerRequest,
          enableReadyCheck: this.config.enableReadyCheck,
        });
      } else if (this.config.url) {
        this.client = new Redis(this.config.url, {
          maxRetriesPerRequest: this.config.maxRetriesPerRequest,
          enableReadyCheck: this.config.enableReadyCheck,
        });
      } else {
        this.client = new Redis({
          host: this.config.host || 'localhost',
          port: this.config.port || 6379,
          password: this.config.password,
          db: this.config.db || 0,
          tls: this.config.tls ? {} : undefined,
          maxRetriesPerRequest: this.config.maxRetriesPerRequest,
          enableReadyCheck: this.config.enableReadyCheck,
        });
      }

      this.setupEventHandlers();
      await this.waitForReady();

      this.isConnected = true;
      serverLog.info('Redis connection established');
    } catch (error) {
      serverLog.error({ error }, 'Failed to connect to Redis');

      if (this.config.fallbackToMemory) {
        serverLog.warn('Falling back to in-memory Redis (NOT FOR PRODUCTION)');
        this.client = new InMemoryRedis();
        this.isConnected = true;
      } else {
        throw error;
      }
    }
  }

  private setupEventHandlers(): void {
    if (!(this.client instanceof Redis)) return;

    this.client.on('connect', () => {
      serverLog.info('Redis connecting...');
    });

    this.client.on('ready', () => {
      serverLog.info('Redis ready');
      this.isConnected = true;
    });

    this.client.on('error', (err) => {
      serverLog.error({ error: err }, 'Redis error');
      this.isConnected = false;
    });

    this.client.on('close', () => {
      serverLog.warn('Redis connection closed');
      this.isConnected = false;
      this.scheduleReconnect();
    });

    this.client.on('reconnecting', () => {
      serverLog.info('Redis reconnecting...');
    });
  }

  private async waitForReady(): Promise<void> {
    if (!(this.client instanceof Redis)) return;

    const timeout = this.config.maxLoadingTimeout || 30000;
    const start = Date.now();

    while (Date.now() - start < timeout) {
      if (this.client.status === 'ready') return;
      await new Promise((r) => setTimeout(r, 100));
    }

    throw new Error('Redis connection timeout');
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;

    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;

      if (!this.isConnected) {
        serverLog.info('Attempting Redis reconnection...');
        try {
          await this.connect();
        } catch (error) {
          serverLog.error({ error }, 'Redis reconnection failed');
          this.scheduleReconnect();
        }
      }
    }, 5000);
    // Don't keep the process alive just for reconnection attempts.
    if (this.reconnectTimer && typeof this.reconnectTimer.unref === 'function') {
      this.reconnectTimer.unref();
    }
  }

  private startHealthChecks(): void {
    // Re-initialization replaces the previous lane instead of stacking a
    // second pinger on top of it.
    this.stopHealthChecks();
    // The lane owns containment: ticks are serialized (a hung ping can never
    // overlap the next check), a throwing tick is recorded and cooled down,
    // and the timer is unref'd by default so it never keeps the process alive.
    this.healthCheckLane = laneInterval(
      'redis.health-check',
      this.config.healthCheckIntervalMs ?? 30_000,
      async () => {
        if (!this.client || this.client instanceof InMemoryRedis) return;

        try {
          await this.client.ping();
        } catch (error) {
          serverLog.error({ error }, 'Redis health check failed');
          this.isConnected = false;
          // The lane must see the failure too, so a sustained outage marks
          // the duty degraded instead of reporting a healthy lane.
          throw error;
        }
      },
    );
  }

  private stopHealthChecks(): void {
    if (this.healthCheckLane) {
      this.healthCheckLane.stop();
      this.healthCheckLane = null;
    }
  }
}

let redisManager: RedisManager | null = null;

export function getRedisManager(): RedisManager {
  if (!redisManager) {
    redisManager = new RedisManager();
  }
  return redisManager;
}

export async function initializeRedis(config?: RedisConfig): Promise<void> {
  const manager = getRedisManager();
  await manager.initialize(config);
}

export function getRedisClient(): Redis | RedisCluster | InMemoryRedis {
  return getRedisManager().getClient();
}

export async function closeRedis(): Promise<void> {
  if (redisManager) {
    await redisManager.close();
    redisManager = null;
  }
}

export { InMemoryRedis };
