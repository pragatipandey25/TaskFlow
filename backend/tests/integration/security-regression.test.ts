import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createApp } from '../../src/app.js';
import { UserModel } from '../../src/models/user.model.js';
import { JobModel } from '../../src/models/job.model.js';
import { env } from '../../src/config/env.config.js';
import { ensureDatabaseIndexes } from '../../src/config/database.js';
import { TokenService } from '../../src/modules/auth/token.service.js';
import { sanitizePayload } from '../../src/core/logging/log-sanitizer.js';
import {
  setupTestDatabase,
  clearTestDatabase,
  teardownTestDatabase,
} from '../helpers/db-test.helper.js';
import { UserRole, JobStatus } from '@taskflow/shared';

describe('Phase 11: Security Regression & Authorization Audit Tests', () => {
  const app = createApp();
  let adminToken: string;
  let devToken: string;
  let devUserId: string;
  let viewerToken: string;

  beforeAll(async () => {
    await setupTestDatabase();
  });

  afterAll(async () => {
    await teardownTestDatabase();
  });

  beforeEach(async () => {
    await clearTestDatabase();

    // 1. Create Admin directly (since public registration enforces DEVELOPER role)
    const adminUser = await UserModel.create({
      name: 'Security Admin',
      email: 'admin@sec.audit',
      passwordHash: 'dummy_hash',
      role: UserRole.ADMIN,
    });
    adminToken = TokenService.generateAccessToken({
      userId: adminUser._id.toString(),
      email: adminUser.email,
      role: UserRole.ADMIN,
    }).accessToken;

    // 2. Create Developer
    const devRes = await request(app).post('/api/auth/register').send({
      name: 'Security Developer',
      email: 'dev@sec.audit',
      password: 'DevPassword123!',
      role: 'developer',
    });
    devToken = devRes.body.data.tokens.accessToken;
    devUserId = devRes.body.data.user.id;

    // 3. Create Viewer directly
    const viewerUser = await UserModel.create({
      name: 'Security Viewer',
      email: 'viewer@sec.audit',
      passwordHash: 'dummy_hash',
      role: UserRole.VIEWER,
    });
    viewerToken = TokenService.generateAccessToken({
      userId: viewerUser._id.toString(),
      email: viewerUser.email,
      role: UserRole.VIEWER,
    }).accessToken;
  });

  describe('1. JWT Validation & Tampering Protections', () => {
    it('should reject tampered JWT signatures with 401 Unauthorized', async () => {
      const tamperedToken = devToken.slice(0, -6) + 'abcdef';

      const res = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${tamperedToken}`);

      expect(res.status).toBe(401);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });

    it('should reject expired JWT tokens with 401 Unauthorized', async () => {
      const expiredToken = jwt.sign(
        { userId: devUserId, email: 'dev@sec.audit', role: UserRole.DEVELOPER },
        env.JWT_SECRET,
        { expiresIn: '-10s' }
      );

      const res = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${expiredToken}`);

      expect(res.status).toBe(401);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });

    it('should reject requests missing Authorization header', async () => {
      const res = await request(app).get('/api/auth/me');
      expect(res.status).toBe(401);
    });
  });

  describe('2. Account Deactivation & Session Invalidation', () => {
    it('should immediately block requests from deactivated accounts', async () => {
      // Deactivate developer account in MongoDB
      await UserModel.findByIdAndUpdate(devUserId, { isActive: false });

      const res = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${devToken}`);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
      expect(res.body.error.message).toContain('deactivated');
    });
  });

  describe('3. Strict RBAC Matrix Enforcement', () => {
    it('should forbid Viewer from submitting background jobs', async () => {
      const res = await request(app)
        .post('/api/jobs')
        .set('Authorization', `Bearer ${viewerToken}`)
        .send({
          name: 'Viewer Unauthorized Submission',
          type: 'EMAIL_SIMULATION',
          payload: {},
        });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('should forbid Developer from creating queues (Admin only)', async () => {
      const res = await request(app)
        .post('/api/queues')
        .set('Authorization', `Bearer ${devToken}`)
        .send({
          name: 'restricted-queue',
          description: 'Developer trying to create queue',
        });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('should allow Admin to create queues successfully', async () => {
      const res = await request(app)
        .post('/api/queues')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'admin-authorized-queue',
          description: 'Authorized queue by administrator',
        });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.name).toBe('admin-authorized-queue');
    });
  });

  describe('4. Cross-User Data Isolation & Ownership Restrictions', () => {
    it('should prevent Developer from inspecting another user’s job details', async () => {
      // Create a foreign user and job
      const foreignUser = await UserModel.create({
        name: 'Foreign Dev',
        email: 'foreign@sec.audit',
        passwordHash: 'dummy_hash',
        role: UserRole.DEVELOPER,
      });

      const foreignJob = await JobModel.create({
        jobId: 'foreign_job_secret_123',
        userId: foreignUser._id,
        name: 'Confidential Payroll',
        type: 'PAYROLL',
        payload: { secretSalary: 999999 },
        status: JobStatus.COMPLETED,
      });

      // Developer attempts to read foreign job
      const res = await request(app)
        .get(`/api/jobs/${foreignJob.jobId}`)
        .set('Authorization', `Bearer ${devToken}`);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');

      // Admin can inspect foreign job without restriction
      const adminRes = await request(app)
        .get(`/api/jobs/${foreignJob.jobId}`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(adminRes.status).toBe(200);
      expect(adminRes.body.data.jobId).toBe(foreignJob.jobId);
    });
  });

  describe('5. Log Sanitization & Sensitive Exposure Guardrails', () => {
    it('should mask passwords, tokens, API keys, and authorization headers in log sanitizer', () => {
      const sensitiveData = {
        name: 'Task with secrets',
        password: 'PlainTextPassword123!',
        token: 'super.secret.jwt.token',
        nested: {
          apiKey: 'AIzaSySecretApiKey12345',
          creditCard: '4111222233334444',
          nonSensitive: 'Visible string',
        },
      };

      const sanitized = sanitizePayload(sensitiveData);

      expect(sanitized.password).toBe('[REDACTED]');
      expect(sanitized.token).toBe('[REDACTED]');
      expect(sanitized.nested.apiKey).toBe('[REDACTED]');
      expect(sanitized.nested.creditCard).toBe('[REDACTED]');
      expect(sanitized.nested.nonSensitive).toBe('Visible string');
    });

    it('should never expose passwordHash in user registration or profile responses', async () => {
      const res = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${devToken}`);

      expect(res.body.data.passwordHash).toBeUndefined();
      expect(res.body.data.password).toBeUndefined();
    });
  });

  describe('6. M10.7 Production Hardening, Proxy Trust & ReDoS Protection', () => {
    it('should safely handle malformed regex and ReDoS patterns in /api/jobs search query without 500 error', async () => {
      await JobModel.create({
        jobId: 'job_regex_literal_01',
        userId: devUserId,
        name: 'Invoice (2026) [Final]+Check',
        type: 'DATA_PROCESSING',
        payload: { items: [] },
        status: JobStatus.QUEUED,
      });

      const malformedRes = await request(app)
        .get('/api/jobs?search=' + encodeURIComponent('(((unclosed['))
        .set('Authorization', `Bearer ${devToken}`);

      expect(malformedRes.status).toBe(200);
      expect(malformedRes.body.success).toBe(true);
      expect(malformedRes.body.data).toEqual([]);

      const literalRes = await request(app)
        .get('/api/jobs?search=' + encodeURIComponent('(2026) [Final]+Check'))
        .set('Authorization', `Bearer ${devToken}`);

      expect(literalRes.status).toBe(200);
      expect(literalRes.body.data).toHaveLength(1);
      expect(literalRes.body.data[0].jobId).toBe('job_regex_literal_01');
    });

    it('should configure trust proxy = 1 for reverse-proxy client IP isolation', () => {
      expect(app.get('trust proxy')).toBe(1);
    });

    it('should idempotently ensure production MongoDB indexes via ensureDatabaseIndexes()', async () => {
      await ensureDatabaseIndexes();
      const jobIndexes = await JobModel.collection.indexes();
      const hasCompoundUserStatus = jobIndexes.some(
        (idx) =>
          idx.key &&
          idx.key.userId === 1 &&
          idx.key.status === 1 &&
          idx.key.createdAt === -1
      );
      expect(hasCompoundUserStatus).toBe(true);
    });
  });
});
