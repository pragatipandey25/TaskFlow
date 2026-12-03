import { jest } from '@jest/globals';
import { ResilientRedisStore } from '../../src/core/middleware/rate-limiter.middleware.js';

describe('ResilientRedisStore (Rate Limiter Store Unit)', () => {
  let mockRedis: any;
  let store: ResilientRedisStore;

  beforeEach(() => {
    mockRedis = {
      status: 'wait',
    };
    store = new ResilientRedisStore('rl:test:', () => mockRedis);
    store.init({ windowMs: 60000 } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('In-Memory Fallback Behavior', () => {
    it('should increment totalHits on successive calls when Redis is unavailable', async () => {
      mockRedis.status = 'wait';

      const hit1 = await store.increment('client_ip_1');
      expect(hit1.totalHits).toBe(1);
      expect(hit1.resetTime.getTime()).toBeGreaterThan(Date.now());

      const hit2 = await store.increment('client_ip_1');
      expect(hit2.totalHits).toBe(2);

      const hit3 = await store.increment('client_ip_1');
      expect(hit3.totalHits).toBe(3);
    });

    it('should track separate clients independently in memory', async () => {
      mockRedis.status = 'wait';

      const hitA = await store.increment('client_A');
      const hitB = await store.increment('client_B');

      expect(hitA.totalHits).toBe(1);
      expect(hitB.totalHits).toBe(1);
    });

    it('should decrement in-memory hit count when decrement is invoked', async () => {
      mockRedis.status = 'wait';

      await store.increment('client_dec');
      await store.increment('client_dec');
      await store.decrement('client_dec');

      const nextHit = await store.increment('client_dec');
      expect(nextHit.totalHits).toBe(2);
    });

    it('should clear key from memory on resetKey', async () => {
      mockRedis.status = 'wait';

      await store.increment('client_reset');
      await store.increment('client_reset');
      await store.resetKey('client_reset');

      const afterReset = await store.increment('client_reset');
      expect(afterReset.totalHits).toBe(1);
    });
  });

  describe('Redis Integration & Error Fallback Path', () => {
    it('should utilize Redis pipeline when Redis is connected and ready', async () => {
      const mockExec = jest.fn<any>().mockResolvedValue([
        [null, 4],
        [null, 30000],
      ]);
      const mockPipeline = {
        incr: jest.fn().mockReturnThis(),
        pttl: jest.fn().mockReturnThis(),
        exec: mockExec,
      };

      mockRedis = {
        status: 'ready',
        pipeline: () => mockPipeline,
      };

      const result = await store.increment('client_redis');
      expect(result.totalHits).toBe(4);
      expect(mockPipeline.incr).toHaveBeenCalledWith('rl:test:client_redis');
      expect(mockPipeline.pttl).toHaveBeenCalledWith('rl:test:client_redis');
    });

    it('should assign window TTL if Redis key has no expiry (pttl == -1)', async () => {
      const mockExec = jest.fn<any>().mockResolvedValue([
        [null, 1],
        [null, -1],
      ]);
      const mockPexpire = jest.fn<any>().mockResolvedValue(1);
      const mockPipeline = {
        incr: jest.fn().mockReturnThis(),
        pttl: jest.fn().mockReturnThis(),
        exec: mockExec,
      };

      mockRedis = {
        status: 'ready',
        pipeline: () => mockPipeline,
        pexpire: mockPexpire,
      };

      const result = await store.increment('client_new');
      expect(result.totalHits).toBe(1);
      expect(mockPexpire).toHaveBeenCalledWith('rl:test:client_new', 60000);
    });

    it('should catch Redis exceptions and gracefully fallback to in-memory store', async () => {
      const errStore = new ResilientRedisStore('rl:test:', () => {
        throw new Error('Redis connection timed out');
      });
      errStore.init({ windowMs: 60000 } as any);

      const result = await errStore.increment('client_err');
      expect(result.totalHits).toBe(1);
      expect(result.resetTime).toBeDefined();
    });

    it('should invoke Redis decr and del when ready', async () => {
      const mockDecr = jest.fn<any>().mockResolvedValue(1);
      const mockDel = jest.fn<any>().mockResolvedValue(1);

      mockRedis = {
        status: 'ready',
        decr: mockDecr,
        del: mockDel,
      };

      await store.decrement('client_ops');
      expect(mockDecr).toHaveBeenCalledWith('rl:test:client_ops');

      await store.resetKey('client_ops');
      expect(mockDel).toHaveBeenCalledWith('rl:test:client_ops');
    });
  });
});
