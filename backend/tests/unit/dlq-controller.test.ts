import { jest } from '@jest/globals';
import { DlqController } from '../../src/modules/jobs/dlq.controller.js';
import { jobService } from '../../src/modules/jobs/job.service.js';
import { dlqService } from '../../src/core/queue/dlq.service.js';
import { UserRole } from '@taskflow/shared';

describe('DlqController Unit Tests', () => {
  let mockReq: any;
  let mockRes: any;

  beforeEach(() => {
    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('bulkRedrive', () => {
    it('should throw UnauthorizedError when user is missing from request', async () => {
      mockReq = { user: undefined };
      await expect(DlqController.bulkRedrive(mockReq, mockRes)).rejects.toThrow('Authentication required');
    });

    it('should successfully bulk redrive dead-letter jobs', async () => {
      mockReq = {
        user: { id: 'usr_123', role: UserRole.DEVELOPER },
        body: { queueName: 'default' },
        query: {},
      };

      jest.spyOn(jobService, 'bulkRedrive').mockResolvedValueOnce({
        redrivenCount: 3,
        jobIds: ['j1', 'j2', 'j3'],
      });

      await DlqController.bulkRedrive(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: { redrivenCount: 3, jobIds: ['j1', 'j2', 'j3'] },
        })
      );
    });
  });

  describe('getDlqStats', () => {
    it('should throw UnauthorizedError when user is missing from request', async () => {
      mockReq = { user: undefined };
      await expect(DlqController.getDlqStats(mockReq, mockRes)).rejects.toThrow('Authentication required');
    });

    it('should return aggregated DLQ stats for authorized user', async () => {
      mockReq = {
        user: { id: 'usr_456', role: UserRole.ADMIN },
      };

      jest.spyOn(dlqService, 'getDlqStats').mockResolvedValueOnce({
        totalDeadLetters: 5,
        byQueue: { default: 5 },
      });

      await DlqController.getDlqStats(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: { totalDeadLetters: 5, byQueue: { default: 5 } },
      });
    });
  });

  describe('redriveSingle', () => {
    it('should throw UnauthorizedError when user is missing from request', async () => {
      mockReq = { user: undefined, params: { id: 'job_dlq_1' } };
      await expect(DlqController.redriveSingle(mockReq, mockRes)).rejects.toThrow('Authentication required');
    });

    it('should throw AppError when job ID parameter is invalid', async () => {
      mockReq = {
        user: { id: 'usr_123', role: UserRole.DEVELOPER },
        params: { id: '' },
      };
      await expect(DlqController.redriveSingle(mockReq, mockRes)).rejects.toThrow('Invalid job ID parameter');
    });

    it('should successfully redrive single job when parameters are valid', async () => {
      mockReq = {
        user: { id: 'usr_123', role: UserRole.DEVELOPER },
        params: { id: 'job_dlq_valid' },
      };

      const mockJob: any = { jobId: 'job_dlq_valid', status: 'QUEUED' };
      jest.spyOn(dlqService, 'redriveJob').mockResolvedValueOnce(mockJob);

      await DlqController.redriveSingle(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: mockJob,
        })
      );
    });
  });
});
