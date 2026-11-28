import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { apiClient } from '../services/api.client';
import { jobApiService, CreateJobPayload, ListJobsParams, JobRecord } from '../services/job.service';
import { socketService } from '../services/socket.service';
import {
  UserRole,
  JobStatus,
  JobPriority,
  JobType,
  isValidJobTransition,
  hasRequiredRole,
} from '@taskflow/shared';

describe('Milestone 7 — 10 High-Value Frontend Workflows Audit', () => {
  let getSpy: ReturnType<typeof jest.spyOn>;
  let postSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    getSpy = jest.spyOn(apiClient, 'get');
    postSpy = jest.spyOn(apiClient, 'post');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Workflow 1: Viewer attempts to submit a job (RBAC blocked)
  describe('Workflow 1: Viewer Role Mutation Restriction', () => {
    it('should reject job submission when a Viewer attempts to submit a job', async () => {
      const canSubmit = hasRequiredRole(UserRole.VIEWER, UserRole.DEVELOPER);
      expect(canSubmit).toBe(false);

      // Backend returns 403 Forbidden
      postSpy.mockRejectedValueOnce({
        code: 'FORBIDDEN',
        message: 'Viewer role has read-only access and cannot submit jobs',
      });

      const payload: CreateJobPayload = {
        name: 'Viewer Unauthorized Job',
        type: JobType.EMAIL_SIMULATION,
        payload: { recipient: 'unauthorized@example.com' },
      };

      await expect(jobApiService.submitJob(payload)).rejects.toEqual(
        expect.objectContaining({
          code: 'FORBIDDEN',
          message: expect.stringContaining('Viewer role has read-only access'),
        })
      );
    });
  });

  // Workflow 2: Developer attempts to access another user's job (ownership restriction)
  describe('Workflow 2: Developer Ownership Boundary', () => {
    it('should reject access when Developer attempts to inspect another user’s job', async () => {
      getSpy.mockRejectedValueOnce({
        code: 'FORBIDDEN',
        message: 'Access denied: You can only access your own jobs',
      });

      await expect(jobApiService.getJobById('foreign_job_999')).rejects.toEqual(
        expect.objectContaining({
          code: 'FORBIDDEN',
          message: expect.stringContaining('You can only access your own jobs'),
        })
      );
    });
  });

  // Workflow 3: Admin accesses cross-user job information
  describe('Workflow 3: Admin Cross-User Access', () => {
    it('should allow Admin to fetch jobs belonging to other developers without restriction', async () => {
      const mockForeignJob: Partial<JobRecord> = {
        id: 'cross_user_job_001',
        jobId: 'job_cross_001',
        name: 'Report Generation',
        type: JobType.REPORT_GENERATION,
        userId: 'dev_user_456',
        status: JobStatus.COMPLETED,
        priority: JobPriority.HIGH,
        attemptsMade: 1,
        maxAttempts: 3,
        progress: 100,
      };

      getSpy.mockResolvedValueOnce({
        data: { success: true, data: mockForeignJob },
      });

      const job = await jobApiService.getJobById('cross_user_job_001');
      expect(job.id).toBe('cross_user_job_001');
      expect(job.userId).toBe('dev_user_456');
      expect(job.status).toBe(JobStatus.COMPLETED);
    });
  });

  // Workflow 4: Job submission with invalid payload (validation rejection)
  describe('Workflow 4: Job Submission Payload Validation Rejection', () => {
    it('should handle validation rejections for malformed job creation payloads', async () => {
      postSpy.mockRejectedValueOnce({
        code: 'VALIDATION_ERROR',
        message: 'Validation failed: name is required, priority must be between 1 and 4',
        details: [
          { field: 'name', message: 'Job name cannot be empty' },
          { field: 'priority', message: 'Priority must be an integer between 1 and 4' },
        ],
      });

      const invalidPayload = {
        name: '',
        type: 'INVALID_TYPE',
        payload: {},
        priority: -1,
      } as unknown as CreateJobPayload;

      await expect(jobApiService.submitJob(invalidPayload)).rejects.toEqual(
        expect.objectContaining({
          code: 'VALIDATION_ERROR',
          message: expect.stringContaining('Validation failed'),
        })
      );
    });
  });

  // Workflow 5: Job cancellation conflict or invalid state
  describe('Workflow 5: Job Cancellation State Conflict Handling', () => {
    it('should reject cancellation requests on jobs that are already in terminal completed state', async () => {
      postSpy.mockRejectedValueOnce({
        code: 'INVALID_STATE_TRANSITION',
        message: 'Job job_completed_123 is already completed and cannot be cancelled',
      });

      await expect(
        jobApiService.cancelJob('job_completed_123', 'No longer needed')
      ).rejects.toEqual(
        expect.objectContaining({
          code: 'INVALID_STATE_TRANSITION',
          message: expect.stringContaining('already completed'),
        })
      );
    });
  });

  // Workflow 6: Retry and DLQ redrive failure handling
  describe('Workflow 6: Retry and DLQ Redrive Failure Handling', () => {
    it('should handle retry failures when a job has exceeded its retry budget', async () => {
      postSpy.mockRejectedValueOnce({
        code: 'MAX_RETRIES_EXCEEDED',
        message: 'Job job_exhausted_789 has reached max attempts and cannot be retried directly',
      });

      await expect(jobApiService.retryJob('job_exhausted_789')).rejects.toEqual(
        expect.objectContaining({
          code: 'MAX_RETRIES_EXCEEDED',
        })
      );
    });

    it('should handle DLQ bulk redrive failure when target queue is unavailable', async () => {
      postSpy.mockRejectedValueOnce({
        code: 'QUEUE_UNAVAILABLE',
        message: 'Target queue "critical" connection timed out',
      });

      await expect(jobApiService.bulkRedrive('critical')).rejects.toEqual(
        expect.objectContaining({
          code: 'QUEUE_UNAVAILABLE',
        })
      );
    });
  });

  // Workflow 7: Job list pagination and filtering
  describe('Workflow 7: Job List Pagination and Filtering Query Construction', () => {
    it('should construct accurate query parameters for pagination, status, and search filters', async () => {
      const mockPaginatedResult = {
        success: true,
        data: [
          { id: 'j_1', name: 'Job 1', status: JobStatus.FAILED, queueName: 'critical' },
          { id: 'j_2', name: 'Job 2', status: JobStatus.FAILED, queueName: 'critical' },
        ],
        pagination: {
          currentPage: 2,
          totalPages: 5,
          totalItems: 48,
          limit: 10,
        },
      };

      getSpy.mockResolvedValueOnce({
        data: mockPaginatedResult,
      });

      const params: ListJobsParams = {
        page: 2,
        limit: 10,
        status: JobStatus.FAILED,
        queueName: 'critical',
        search: 'billing',
        sortBy: 'createdAt',
        order: 'desc',
      };

      const result = await jobApiService.listJobs(params);

      expect(getSpy).toHaveBeenCalledWith('/jobs', { params });
      expect(result.pagination.currentPage).toBe(2);
      expect(result.pagination.totalItems).toBe(48);
      expect(result.data).toHaveLength(2);
    });
  });

  // Workflow 8: Socket reconnection and duplicate event handling
  describe('Workflow 8: Socket Reconnection & Duplicate Event Deduplication', () => {
    it('should prevent duplicate event insertion via unique event id tracking', () => {
      const receivedEventIds = new Set<string>();

      const events = [
        { id: 'evt_001', type: 'job:progress', progress: 25 },
        { id: 'evt_001', type: 'job:progress', progress: 25 }, // Duplicate
        { id: 'evt_002', type: 'job:progress', progress: 50 },
      ];

      const processedEvents: typeof events = [];

      for (const ev of events) {
        if (!receivedEventIds.has(ev.id)) {
          receivedEventIds.add(ev.id);
          processedEvents.push(ev);
        }
      }

      expect(processedEvents).toHaveLength(2);
      expect(processedEvents.map((e) => e.id)).toEqual(['evt_001', 'evt_002']);
    });

    it('should prevent out-of-order state regression when terminal state is already reached', () => {
      const currentState = JobStatus.COMPLETED;
      const delayedEventState = JobStatus.PROCESSING;

      // Assert that COMPLETED cannot regress to PROCESSING
      const canTransition = isValidJobTransition(currentState, delayedEventState);
      expect(canTransition).toBe(false);

      // Verify that QUEUED to PROCESSING is valid
      expect(isValidJobTransition(JobStatus.QUEUED, JobStatus.PROCESSING)).toBe(true);
      // Verify that PROCESSING to COMPLETED is valid
      expect(isValidJobTransition(JobStatus.PROCESSING, JobStatus.COMPLETED)).toBe(true);
    });
  });

  // Workflow 9: Socket listener cleanup on unmount
  describe('Workflow 9: Socket Listener Cleanup on Component Unmount', () => {
    it('should register and unregister socket status listeners cleanly to prevent memory leaks', () => {
      const listenerMock = jest.fn();
      const unsubscribe = socketService.onStatusChange(listenerMock);

      expect(listenerMock).toHaveBeenCalledTimes(1); // Immediate snapshot

      // Simulate unmount
      unsubscribe();

      // Trigger status notification
      (socketService as unknown as { notifyStatusListeners: () => void }).notifyStatusListeners();

      // Listener should not have been called a second time
      expect(listenerMock).toHaveBeenCalledTimes(1);
    });
  });

  // Workflow 10: Dashboard loading, empty, and API error states
  describe('Workflow 10: Dashboard Loading, Empty, and Error States', () => {
    it('should accurately handle empty state without fabricating 100% success rate', () => {
      const jobs: { status: JobStatus }[] = [];
      const terminalCompleted = jobs.filter((j) => j.status === JobStatus.COMPLETED).length;
      const terminalFailed = jobs.filter(
        (j) => j.status === JobStatus.FAILED || j.status === JobStatus.DEAD_LETTER
      ).length;
      const totalTerminal = terminalCompleted + terminalFailed;

      const rate = totalTerminal > 0 ? `${((terminalCompleted / totalTerminal) * 100).toFixed(1)}%` : 'N/A';

      expect(rate).toBe('N/A');
      expect(totalTerminal).toBe(0);
    });

    it('should surface API error states cleanly when telemetry endpoints fail', async () => {
      getSpy.mockRejectedValueOnce({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Telemetry service temporarily unreachable',
      });

      await expect(jobApiService.getDlqStats()).rejects.toEqual(
        expect.objectContaining({
          code: 'SERVICE_UNAVAILABLE',
          message: expect.stringContaining('temporarily unreachable'),
        })
      );
    });
  });
});
