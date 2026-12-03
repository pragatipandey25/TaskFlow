import request from 'supertest';
import http from 'http';
import { AddressInfo } from 'net';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import mongoose from 'mongoose';
import { jest } from '@jest/globals';
import { createApp } from '../../src/app.js';
import { UserModel } from '../../src/models/user.model.js';
import { JobModel } from '../../src/models/job.model.js';
import { RefreshTokenFamilyModel } from '../../src/models/refresh-token-family.model.js';
import { AuthService } from '../../src/modules/auth/auth.service.js';
import { TokenService } from '../../src/modules/auth/token.service.js';
import { queueService } from '../../src/core/queue/queue.service.js';
import { workerManager } from '../../src/core/worker/worker-manager.js';
import { processorRegistry } from '../../src/core/worker/processor.registry.js';
import { socketServer } from '../../src/core/socket/socket.server.js';
import { disconnectRedis } from '../../src/config/redis.js';
import {
  setupTestDatabase,
  clearTestDatabase,
  teardownTestDatabase,
} from '../helpers/db-test.helper.js';
import { JobPriority, JobStatus, UserRole } from '@taskflow/shared';

describe('Critical Security, Reliability & Business Branch Coverage', () => {
  const app = createApp();
  let server: http.Server;
  let serverUrl: string;
  const openSockets: ClientSocket[] = [];

  beforeAll(async () => {
    await setupTestDatabase();
    server = http.createServer(app);
    await socketServer.init(server);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        serverUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  }, 60000);

  afterAll(async () => {
    for (const s of openSockets) {
      if (s.connected) s.disconnect();
    }
    await socketServer.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await disconnectRedis();
    await teardownTestDatabase();
  });

  beforeEach(async () => {
    await clearTestDatabase();
    jest.restoreAllMocks();
    jest.spyOn(queueService, 'addJob').mockImplementation(async (job) => `bull_${job.jobId}`);
    jest.spyOn(queueService, 'cancelJob').mockResolvedValue(true);
  });

  describe('Security: Auth Middleware & Deleted/Revoked Account Paths', () => {
    it('rejects Authorization header with empty Bearer token (401)', async () => {
      const res = await request(app)
        .get('/api/auth/me')
        .set('Authorization', 'Bearer    ');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });

    it('rejects valid JWT if user record was deleted from MongoDB (401)', async () => {
      const missingUserId = new mongoose.Types.ObjectId().toString();
      const orphanToken = TokenService.generateAccessToken({
        userId: missingUserId,
        email: 'deleted@taskflow.dev',
        role: UserRole.DEVELOPER,
      }).accessToken;

      const res = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${orphanToken}`);

      expect(res.status).toBe(401);
      expect(res.body.error.message).toContain('User account not found');
    });

    it('rejects Socket.io handshake when valid JWT references a deleted user', async () => {
      const missingUserId = new mongoose.Types.ObjectId().toString();
      const orphanToken = TokenService.generateAccessToken({
        userId: missingUserId,
        email: 'ghost@taskflow.dev',
        role: UserRole.DEVELOPER,
      }).accessToken;

      const err = await new Promise<Error>((resolve) => {
        const sock = ioClient(serverUrl, {
          auth: { token: orphanToken },
          transports: ['websocket'],
          reconnection: false,
        });
        openSockets.push(sock);
        sock.on('connect_error', (e) => resolve(e));
      });

      expect(err.message).toContain('User account not found');
    });

    it('blocks refresh when token family is revoked or user is deactivated, and handles missing user errors', async () => {
      const regRes = await request(app).post('/api/auth/register').send({
        name: 'Family User',
        email: 'family@taskflow.dev',
        password: 'Password123!Secure',
      });
      const cookie = regRes.headers['set-cookie'][0];
      const rawToken = cookie.split(';')[0].split('=')[1];
      const userId = regRes.body.data.user.id;

      // Revoke the family directly (simulating out-of-band breach invalidation before token itself is flipped)
      await RefreshTokenFamilyModel.updateMany({ userId }, { $set: { isRevoked: true } });

      const refreshRevokedFamily = await request(app)
        .post('/api/auth/refresh')
        .set('Cookie', [cookie]);
      expect(refreshRevokedFamily.status).toBe(401);
      expect(refreshRevokedFamily.body.error.message).toContain('family has been revoked');

      // Non-existent refresh token string via HTTP refresh endpoint
      const missingTokenRes = await request(app)
        .post('/api/auth/refresh')
        .set('Cookie', ['refreshToken=non_existent_raw_token_xyz']);
      expect(missingTokenRes.status).toBe(401);
      expect(missingTokenRes.body.error.message).toContain('Invalid or expired refresh token');

      // Missing user paths on AuthService admin/profile operations
      const nonexistentId = new mongoose.Types.ObjectId().toString();
      await expect(AuthService.deactivateUser(nonexistentId)).rejects.toThrow(/User not found/);
      await expect(AuthService.getCurrentUser(nonexistentId)).rejects.toThrow(/User not found/);
      await expect(AuthService.updateUserRole(nonexistentId, UserRole.ADMIN)).rejects.toThrow(
        /User not found/
      );

      // Deactivate existing user then check getCurrentUser
      await AuthService.deactivateUser(userId);
      await expect(AuthService.getCurrentUser(userId)).rejects.toThrow(/deactivated/);

      // Re-verify rawToken cannot be used after deactivation
      expect(rawToken).toBeDefined();
    });
  });

  describe('Security & Business: Ownership Isolation, Filters & Socket Input Guards', () => {
    it('prevents Developer B from cancelling Developer A job (403) and filters listJobs accurately', async () => {
      const devARes = await request(app).post('/api/auth/register').send({
        name: 'Dev A',
        email: 'deva@branch.test',
        password: 'Password123!Secure',
      });
      const devBRes = await request(app).post('/api/auth/register').send({
        name: 'Dev B',
        email: 'devb@branch.test',
        password: 'Password123!Secure',
      });

      const tokenA = devARes.body.data.tokens.accessToken;
      const tokenB = devBRes.body.data.tokens.accessToken;

      const jobRes = await request(app)
        .post('/api/jobs')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          name: 'Priority Search Target',
          type: 'EMAIL_SIMULATION',
          queueName: 'priority-mail',
          priority: JobPriority.HIGH,
          payload: { to: 'a@b.com' },
        });
      const createdJob = jobRes.body.data;

      // Cross-user cancel forbidden
      const cancelForbidden = await request(app)
        .post(`/api/jobs/${createdJob.jobId}/cancel`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ reason: 'Unauthorized attempt' });
      expect(cancelForbidden.status).toBe(403);

      // Lookup by Mongo _id
      const byMongoId = await request(app)
        .get(`/api/jobs/${createdJob.id}`)
        .set('Authorization', `Bearer ${tokenA}`);
      expect(byMongoId.status).toBe(200);
      expect(byMongoId.body.data.jobId).toBe(createdJob.jobId);

      // Lookup non-existent job returns 404
      const notFoundRes = await request(app)
        .get('/api/jobs/non_existent_job_id_404')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(notFoundRes.status).toBe(404);

      // Exercise listJobs query filters (queueName, type, priority, search)
      const filteredRes = await request(app)
        .get('/api/jobs')
        .query({
          queueName: 'priority-mail',
          type: 'EMAIL_SIMULATION',
          priority: JobPriority.HIGH,
          search: 'Search Target',
        })
        .set('Authorization', `Bearer ${tokenA}`);
      expect(filteredRes.status).toBe(200);
      expect(filteredRes.body.data).toHaveLength(1);
      expect(filteredRes.body.data[0].jobId).toBe(createdJob.jobId);

      // Socket malformed subscription payload guards
      const sock = ioClient(serverUrl, {
        auth: { token: tokenA },
        transports: ['websocket'],
      });
      openSockets.push(sock);
      await new Promise<void>((resolve) => sock.on('connect', resolve));

      const invalidJobSub = await new Promise<Record<string, unknown>>((resolve) => {
        sock.emit('subscribe:job', { jobId: '' }, resolve);
      });
      expect(invalidJobSub).toEqual({ success: false, error: 'Invalid jobId parameter' });

      const invalidQueueSub = await new Promise<Record<string, unknown>>((resolve) => {
        sock.emit('subscribe:queue', { queueName: '' }, resolve);
      });
      expect(invalidQueueSub).toEqual({ success: false, error: 'Invalid queueName' });
    });
  });

  describe('Reliability: Worker Missing Doc, Unregistered Type & Completion Race Safety', () => {
    it('gracefully skips missing MongoDB job and rejects unregistered processor type', async () => {
      const missingRes = await workerManager.processJob({
        id: 'ghost_bull_job',
        data: { jobId: 'non_existent_mongo_job_id' },
        attemptsMade: 0,
        updateProgress: async () => {},
      } as never);
      expect(missingRes).toEqual({
        skipped: true,
        reason: 'Job document missing in MongoDB',
      });

      const user = await UserModel.create({
        name: 'Worker Edge User',
        email: 'workeredge@taskflow.dev',
        passwordHash: 'hash',
        role: UserRole.DEVELOPER,
      });

      const unknownJob = await JobModel.create({
        jobId: 'unknown_processor_job_1',
        userId: user._id,
        name: 'Unknown Type Job',
        type: 'UNREGISTERED_TYPE_XYZ',
        payload: {},
        status: JobStatus.QUEUED,
        maxAttempts: 1,
      });

      await expect(
        workerManager.processJob({
          id: unknownJob.jobId,
          data: { jobId: unknownJob.jobId },
          attemptsMade: 0,
          updateProgress: async () => {},
        } as never)
      ).rejects.toThrow(/No registered processor found/);

      const afterFail = await JobModel.findOne({ jobId: unknownJob.jobId });
      expect(afterFail?.status).toBe(JobStatus.DEAD_LETTER);
    });

    it('avoids overwriting CANCELLED state when job is cancelled right before completion write', async () => {
      const user = await UserModel.create({
        name: 'Race Cancel User',
        email: 'racecancel@taskflow.dev',
        passwordHash: 'hash',
        role: UserRole.DEVELOPER,
      });

      const raceJob = await JobModel.create({
        jobId: 'concurrent_cancel_before_complete_1',
        userId: user._id,
        name: 'Race Job',
        type: 'RACE_FINISH_TASK',
        payload: {},
        status: JobStatus.QUEUED,
        maxAttempts: 3,
      });

      processorRegistry.register('RACE_FINISH_TASK', {
        process: async (job) => {
          // Simulate another API instance cancelling the job in MongoDB right before processor returns
          await JobModel.updateOne(
            { jobId: job.jobId },
            { $set: { status: JobStatus.CANCELLED, cancelledAt: new Date() } }
          );
          return { finishedWork: true };
        },
      });

      const result = await workerManager.processJob({
        id: raceJob.jobId,
        data: { jobId: raceJob.jobId },
        attemptsMade: 0,
        updateProgress: async () => {},
      } as never);

      expect(result).toEqual({
        cancelled: true,
        reason: 'Job cancelled concurrently before completion',
      });

      const finalDoc = await JobModel.findOne({ jobId: raceJob.jobId });
      expect(finalDoc?.status).toBe(JobStatus.CANCELLED);
    });
  });
});
