import { jest } from '@jest/globals';
import { QueueService } from '../../src/core/queue/queue.service.js';

describe('QueueService Unit Tests', () => {
  let queueService: QueueService;

  beforeEach(() => {
    queueService = QueueService.getInstance();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await queueService.closeAll();
  });

  describe('Queue Initialization & Caching', () => {
    it('should return a singleton QueueService instance', () => {
      const another = QueueService.getInstance();
      expect(queueService).toBe(another);
    });

    it('should initialize and cache Queue instances by name', () => {
      const q1 = queueService.getQueue('notifications');
      const q2 = queueService.getQueue('notifications');
      expect(q1).toBe(q2);
      expect(q1.name).toBe('notifications');
    });
  });

  describe('Job Cancellation in BullMQ', () => {
    it('should remove job and return true when job state is waiting or delayed', async () => {
      const mockBullJob = {
        getState: jest.fn<any>().mockResolvedValue('waiting'),
        remove: jest.fn<any>().mockResolvedValue(undefined),
      };

      const mockQueue = {
        getJob: jest.fn<any>().mockResolvedValue(mockBullJob),
      };

      jest.spyOn(queueService, 'getQueue').mockReturnValue(mockQueue as any);

      const success = await queueService.cancelJob('test-queue', 'bull_123');
      expect(success).toBe(true);
      expect(mockBullJob.remove).toHaveBeenCalled();
    });

    it('should return false if job is not found or not in cancellable state', async () => {
      const mockQueue = {
        getJob: jest.fn<any>().mockResolvedValue(null),
      };

      jest.spyOn(queueService, 'getQueue').mockReturnValue(mockQueue as any);

      const success = await queueService.cancelJob('test-queue', 'bull_nonexistent');
      expect(success).toBe(false);
    });
  });

  describe('Job Retrying in BullMQ', () => {
    it('should retry job and return true when job exists in BullMQ', async () => {
      const mockBullJob = {
        retry: jest.fn<any>().mockResolvedValue(undefined),
      };

      const mockQueue = {
        getJob: jest.fn<any>().mockResolvedValue(mockBullJob),
      };

      jest.spyOn(queueService, 'getQueue').mockReturnValue(mockQueue as any);

      const success = await queueService.retryJob('test-queue', 'bull_retry_1');
      expect(success).toBe(true);
      expect(mockBullJob.retry).toHaveBeenCalled();
    });

    it('should return false when job cannot be found to retry', async () => {
      const mockQueue = {
        getJob: jest.fn<any>().mockResolvedValue(null),
      };

      jest.spyOn(queueService, 'getQueue').mockReturnValue(mockQueue as any);

      const success = await queueService.retryJob('test-queue', 'bull_unknown');
      expect(success).toBe(false);
    });
  });

  describe('Queue Metrics & CloseAll', () => {
    it('should fetch aggregated counts and pause state', async () => {
      const mockQueue = {
        getJobCounts: jest.fn<any>().mockResolvedValue({
          waiting: 5,
          active: 2,
          completed: 100,
          failed: 3,
          delayed: 1,
        }),
        isPaused: jest.fn<any>().mockResolvedValue(false),
      };

      jest.spyOn(queueService, 'getQueue').mockReturnValue(mockQueue as any);

      const metrics = await queueService.getQueueMetrics('test-queue');
      expect(metrics.waiting).toBe(5);
      expect(metrics.active).toBe(2);
      expect(metrics.completed).toBe(100);
      expect(metrics.failed).toBe(3);
      expect(metrics.delayed).toBe(1);
      expect(metrics.paused).toBe(false);
    });

    it('should close all queues gracefully without throwing', async () => {
      await expect(queueService.closeAll()).resolves.not.toThrow();
    });
  });
});
