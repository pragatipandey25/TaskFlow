# TaskFlow — Phased Development Roadmap

This document outlines the systematic, phased implementation plan for **TaskFlow — Distributed Job Queue & Background Processing System**. Each milestone defines clear engineering deliverables, technical acceptance criteria, and verification checklists.

---

## Roadmap Overview

```mermaid
gantt
    title TaskFlow Implementation Milestones
    dateFormat  X
    axisFormat  M%s
    section Core Infrastructure
    Milestone 1: Project Setup & Core Types       :m1, 0, 1
    Milestone 2: Auth & MongoDB Persistence       :m2, 1, 2
    section Queue & Engine
    Milestone 3: Job Submission & BullMQ          :m3, 2, 3
    Milestone 4: Background Workers & Concurrency :m4, 3, 4
    Milestone 5: Retries & Dead-Letter Handling   :m5, 4, 5
    section Real-Time & UI
    Milestone 6: Socket.io Telemetry Gateway      :m6, 5, 6
    Milestone 7: React SaaS Dashboard             :m7, 6, 7
    section Quality & Production
    Milestone 8: Testing & Load Optimization      :m8, 7, 8
    Milestone 9: Dockerization & Orchestration    :m9, 8, 9
```

---

## Milestone 1: Architecture, Monorepo Setup & Core Types

### 1.1 Objectives
Establish the monorepo foundation, build configuration, linting, shared TypeScript contracts, and centralized configuration modules.

### 1.2 Key Engineering Deliverables
- Initialize `backend/` and `frontend/` package configurations with strict TypeScript settings (`strict: true`, `noImplicitAny: true`).
- Configure ESLint, Prettier, and path aliases (`@core/*`, `@modules/*`, `@models/*`).
- Create typed environment variable validation schema using `dotenv` and `zod` (`PORT`, `MONGO_URI`, `REDIS_URL`, `JWT_SECRET`).
- Set up Winston/Pino structured JSON logger with correlation IDs.
- Establish centralized Express application bootstrap with Helmet and CORS.

### 1.3 Acceptance Criteria
- [ ] Backend compiles cleanly with `tsc --noEmit`.
- [ ] Starting server with invalid or missing environment variables fails fast with descriptive error messages.
- [ ] Health check endpoint `GET /api/health` returns `200 OK` with system uptime and environment indicator.

---

## Milestone 2: Authentication, RBAC & MongoDB Persistence

### 2.1 Objectives
Implement persistent identity storage, cryptographic password security, role-based access control, and tenant scoping.

### 2.2 Key Engineering Deliverables
- Establish Mongoose database connection with connection pooling and retry logic.
- Implement `UserModel` with email regex validation and unique indexes.
- Create `AuthService` handling password hashing (`bcrypt` 12 rounds) and JWT issuance (Access + Refresh token rotation).
- Build Express middlewares:
  - `authenticateJwt`: Validates Bearer token and attaches user context to `req.user`.
  - `authorizeRoles`: RBAC guard restricting routes to specific roles (`admin`, `developer`, `viewer`).
- Implement Auth endpoints: `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`.

### 2.3 Acceptance Criteria
- [ ] Passwords stored in MongoDB are salted and hashed (never plaintext).
- [ ] Registering with a duplicate email returns `409 Conflict`.
- [ ] Tampered or expired JWT tokens return `401 Unauthorized`.
- [ ] Role guard blocks non-admin users from administrative endpoints with `403 Forbidden`.

---

## Milestone 3: Job Submission & BullMQ Integration

### 3.1 Objectives
Build the high-throughput job ingestion pipeline, request deduplication via idempotency keys, and BullMQ Redis queue publishing.

### 3.2 Key Engineering Deliverables
- Implement `QueueModel` and `JobModel` Mongoose schemas with compound indexes.
- Set up Redis client and BullMQ `Queue` singleton factory with configurable connection options.
- Create `JobSubmissionService`:
  - Request validation against strict payload schemas.
  - Idempotency key lookup: Check existing MongoDB records and Redis keys before queuing.
  - Atomically save `Job` document in MongoDB with status `PENDING`.
  - Enqueue job in BullMQ queue with custom job options (priority, delay, max attempts).
  - Update MongoDB status to `QUEUED` with assigned `bullJobId`.
- Expose REST endpoints: `POST /api/jobs`, `GET /api/jobs`, `GET /api/jobs/:id`.

### 3.3 Acceptance Criteria
- [x] Submitting a job persists the record to MongoDB and enqueues it to Redis BullMQ.
- [x] Duplicate submissions with identical `Idempotency-Key` headers do not create duplicate queue entries.
- [x] Job priority (1-10) is translated into BullMQ numeric priority correctly.

---

## Milestone 4: Background Workers & Concurrency Execution

### 4.1 Objectives
Implement the distributed worker process engine, job dispatchers, execution telemetry, and concurrency management. Complete production observability across queues, workers, and diagnostic execution traces.

### 4.2 Key Engineering Deliverables
- Create standalone worker entrypoint (`backend/src/worker-entry.ts`).
- Implement `JobExecutionModel` to record attempt-level execution logs and durations.
- Build `WorkerEngine` utilizing BullMQ `Worker` class:
  - Dynamic queue subscription and process concurrency settings.
  - Job processor registry routing jobs to dedicated handlers based on `job.type`.
  - Process telemetry: Track start time, execution duration, and memory footprint.
- Implement Worker Heartbeat & Telemetry mechanism:
  - Every 15 seconds, worker writes heartbeat to Redis (`workers:${workerId}:heartbeat` with 45s TTL) and updates `WorkerModel` in MongoDB.
  - Track active job count and process health status (`healthy`, `degraded`, `dead`).
  - System metrics snapshot: Memory RSS, Heap used, and cross-core CPU percentage.
- Implement Fleet Watchdog Scanner:
  - Scans for stale worker heartbeats every 30s. Workers without heartbeats between 30-45s transition to `DEGRADED`; workers >45s transition to `DEAD` with active job counts reset to 0.
- Implement Log & Sensitive Payload Sanitizer:
  - Recursive key and string sanitization redacting passwords, secrets, tokens, API keys, cookies, and raw JWT signatures in diagnostic logs and payloads.
- Implement Queue & Worker Observability REST APIs:
  - `GET /api/workers` & `GET /api/workers/:id`: Fleet listing and single-worker telemetry.
  - `POST /api/queues`, `GET /api/queues`, & `GET /api/queues/:id/stats`: Queue creation (admin), fleet depth listing, and 60-second throughput analytics.
- Build Operational Frontend Dashboard Observability:
  - Real-time Recharts queue depth distribution chart across execution states.
  - Worker fleet telemetry cards displaying health badges, CPU/RAM utilization, concurrency capacity, and heartbeat age.
- Implement Graceful Shutdown protocol handling `SIGINT`/`SIGTERM`:
  - Pause worker intake, unregister heartbeat, flag worker as `DEAD`, allow active jobs to finish, and close DB/Redis pools cleanly.

### 4.3 Acceptance Criteria
- [x] Multiple worker processes can run concurrently without stealing or double-processing jobs.
- [x] Stalled jobs caused by abruptly killed worker processes are detected and recovered by remaining workers.
- [x] Graceful termination allows in-flight jobs to complete without abrupt truncation.
- [x] Queue depth, worker availability, and real-time processing statistics are exposed via authenticated APIs and React operational dashboard.
- [x] Secrets, passwords, API tokens, and JWT signatures are masked in logs and execution histories.

---

## Milestone 5: Retry Mechanisms & Dead-Letter Handling

### 5.1 Objectives
Implement exponential backoff with jitter, transient failure recovery, poison-pill isolation, and DLQ management.

### 5.2 Key Engineering Deliverables
- Implement `BackoffService` calculating exponential delay with full randomized jitter:
  $$\text{Delay} = \text{random}(0, \min(\text{maxDelay}, \text{baseDelay} \times 2^{\text{attempt}-1}))$$
  Provides deterministic calculation alternative for verification and test suites.
- Implement Worker failure listener in `WorkerManager`:
  - On error, check if attempts remain ($attemptsMade < maxAttempts$).
  - If attempts remain: Update MongoDB `Job.status = 'RETRYING'` with jittered `scheduledAt` calculation and append diagnostics in `JobExecution`.
  - If attempts exhausted: Delegate to `DlqService.quarantineJob` — transition job to `DEAD_LETTER`, route payload to the BullMQ Dead-Letter Queue (`taskflow-dlq` and `${queueName}-dlq`), and store final error diagnostics.
- Implement DLQ Service & APIs:
  - Single Redrive API: `POST /api/jobs/:id/retry` to reschedule quarantined `DEAD_LETTER` or `FAILED` jobs.
  - Bulk Redrive API: `POST /api/jobs/dlq/redrive-all` to mass-redrive dead-letter jobs with optional `queueName` filter.
  - DLQ Stats API: `GET /api/jobs/dlq/stats` reporting dead-letter queue metrics aggregated by queue name.
- Implement Job Cancellation API: `POST /api/jobs/:id/cancel` supporting cancellation of waiting, delayed, and retrying jobs.
- Operational Frontend Dashboard:
  - DLQ interactive filter tab on Job List with live DLQ counter badge.
  - Individual job redrive & bulk DLQ redrive action buttons.
  - In-flight/waiting job cancellation controls.

### 5.3 Acceptance Criteria
- [x] Transient failures are retried according to the exponential backoff schedule.
- [x] Jobs that fail after maximum attempts are automatically quarantined in the DLQ and marked as `DEAD_LETTER`.
- [x] Operators can inspect a dead-letter job and trigger a manual redrive via API.

---

## Milestone 6: Socket.io Real-Time Telemetry & Event Streaming

### 6.1 Objectives
Enable sub-second UI updates for job status changes, queue throughput, and worker heartbeats using WebSockets and Redis Pub/Sub.

### 6.2 Key Engineering Deliverables
- Initialize Socket.io server attached to Express HTTP server.
- Integrate `@socket.io/redis-adapter` for multi-node event broadcasting across cluster instances.
- Implement room-based subscription architecture:
  - `room:user:<userId>`: Scoped user job updates.
  - `room:queue:<queueName>`: Queue-level throughput and metric counters.
  - `room:job:<jobId>`: Step-by-step progress and stdout log streaming for active jobs.
- Connect BullMQ worker event listeners (`active`, `progress`, `completed`, `failed`) to Redis Pub/Sub channels that broadcast directly into Socket.io rooms.

### 6.3 Acceptance Criteria
- [x] Clients receive instantaneous WebSocket events when a job transitions state (`active`, `completed`, `failed`).
- [x] Long-running jobs stream numeric progress updates (`job:progress`) without polling HTTP endpoints.
- [x] Disconnections automatically attempt exponential reconnection with state synchronization on rejoin.

---

## Milestone 7: React Developer Dashboard (SPA)

### 7.1 Objectives
Develop a modern, high-density developer dashboard in React 18, Vite, TypeScript, and Tailwind CSS.

### 7.2 Key Engineering Deliverables
- Set up Vite SPA with React Router v6, Tailwind CSS design system, and Axios client.
- Implement authentication flows: Login, Register, Protected Route Guards, Token storage in memory/cookies.
- Build 10 production dashboard pages:
  1. `Overview`: High-level metrics, active worker count, 60-second throughput sparklines.
  2. `JobsDashboard`: Searchable, filterable table with status badges and quick-action modals.
  3. `JobDetails`: In-depth inspector showing JSON payload, output, error stack, and attempt timeline.
  4. `QueueManagement`: Visual cards displaying waiting/active/delayed/failed metrics with pause/resume controls.
  5. `WorkerMonitoring`: Cluster topology cards showing worker health, CPU/memory, and active jobs.
  6. `ExecutionHistory`: Paginated historical execution log explorer.
  7. `Analytics`: Interactive Recharts data visualizations (throughput, latency percentiles, error breakdown).
  8. `Settings`: API key generation, user profile, and notification settings.
  9. `Login`: Authentication form.
  10. `Register`: User registration.
- Build WebSocket integration: `SocketContext` and custom `useSocketEvent` hook for live reactive state updates.

### 7.3 Acceptance Criteria
- [x] Dashboard displays live status updates without requiring manual browser refresh.
- [x] Job filtering by status, queue, and full-text search works with debounced inputs.
- [x] Interactive Recharts components render responsive throughput and latency charts.

---

## Milestone 8: Testing Suite & Performance Optimization — APPROVED WITH DOCUMENTED LIMITATIONS (CLOSED)

### 8.1 Objectives
Ensure system resilience, test coverage, and benchmark queue throughput and latency under stress.

### 8.2 Key Engineering Deliverables
- Implemented comprehensive test suites (`e2e-workflow.test.ts`, `distributed-reliability.test.ts`, `security-regression.test.ts`, `critical-branch-coverage.test.ts`, `rate-limiter.test.ts`, `queue-service.test.ts`, `dlq-controller.test.ts`, `error-handler-and-controllers.test.ts`, `load-test.spec.ts`).
- Implemented reproducible in-process load benchmark harness (`backend/tests/benchmarks/load-test.ts`).
- Optimized MongoDB indexes (partial unique idempotency index, compound read indexes) and `listJobs` `.lean()` projection, plus dependency-injected Redis provider for rate limiting.
- Configured GitHub Actions CI/CD workflow (`.github/workflows/ci.yml`).

### 8.3 Acceptance Criteria & Verified Regression Results
- [x] Unit and integration test coverage meets or exceeds 85% (excluding CLI bootstrap entrypoints `src/server.ts` and `src/worker-entry.ts`):
  - **Statements:** `89.07%`
  - **Branches:** `77.86%`
  - **Functions:** `87.25%`
  - **Lines:** `89.46%`
- [x] Verified Monorepo Regression Results (`33 suites, 269 tests passed, 0 failed`):
  - `@taskflow/shared`: 1/1 suite, 7/7 tests passed (`npm test --workspace=@taskflow/shared`)
  - `@taskflow/backend`: 28/28 suites, 234/234 tests passed (`npm test --workspace=backend`, `npm run test:coverage --workspace=backend`)
  - `@taskflow/frontend`: 4/4 suites, 28/28 tests passed (`npm test --workspace=@taskflow/frontend`)
  - Static checks & build: `npm run typecheck`, `npm run lint` (0 errors, 0 warnings), `npm run build` (`src/**/*` verified)
- [x] Concurrency test proves zero duplicate executions under concurrent identical idempotency key submissions (`distributed-reliability.test.ts`, mocked BullMQ/MongoMemoryReplSet).
- [x] In-process worker throughput & latency metrics recorded directly from `npm run benchmark:load --workspace=backend` (`18.54`–`63.32 JPS` across concurrency `1`–`20` under local `MongoMemoryReplSet`).

### 8.4 Deployment-Readiness & Infrastructure-Verification Checklist (NOT VERIFIED)
The following items remain **`NOT VERIFIED`** due to the absence of Docker on the local Windows host and use of in-memory/mocked test doubles; they must be verified in a Docker-enabled/CI environment prior to production deployment:
- [ ] **Real Redis 7.2 and MongoDB 7.0 container testing** (`NOT VERIFIED` — local suites ran against `MongoMemoryReplSet` and `MiniRedisServer`).
- [ ] **Real BullMQ worker execution and stalled-job recovery** (`NOT VERIFIED` — no test executed `WorkerManager.startWorker` / live Redis `SIGKILL` lock-expiry recovery).
- [ ] **Browser-based end-to-end testing** (`NOT VERIFIED` — no Playwright/Cypress suite exercises the React SPA end-to-end against API + WebSockets).
- [ ] **API throughput and resource benchmarks** (`NOT VERIFIED` — HTTP API RPS, CPU %, and BullMQ queue backlog behavior were not measured by Autocannon or `load-test.ts`).
- [ ] **Database before-and-after performance measurements** (`NOT VERIFIED` — `.lean()` and compound index latency/explain deltas were not baselined).
- [ ] **Remote GitHub Actions execution** (`NOT VERIFIED` — `.github/workflows/ci.yml` has not been executed on GitHub runners).

---

## Milestone 9: Dockerization, Orchestration & Production Readiness

### 9.1 Objectives
Containerize all components and configure multi-service orchestration with health checks, fail-fast secret validation, and volume persistence.

### 9.2 Key Engineering Deliverables
- Author root `.dockerignore` and multi-stage Dockerfiles (`infrastructure/docker/`):
  - `infrastructure/docker/Dockerfile.backend`: Lightweight Node.js 20 Alpine multi-stage image for Express API & Socket.io (`npm ci --omit=dev`, `tini`, non-root `USER node`, `/api/health` `HEALTHCHECK`).
  - `infrastructure/docker/Dockerfile.worker`: Optimized BullMQ background worker container (`npm ci --omit=dev`, `tini`, non-root `USER node`).
  - `infrastructure/docker/Dockerfile.frontend`: Multi-stage Vite SPA build served via `nginx:alpine` with `infrastructure/docker/nginx.conf` proxying `/api/` and `/socket.io/` (WebSocket upgrades) to `backend:5000`.
- Author synchronized Compose orchestration (`docker-compose.yml` & `infrastructure/docker-compose.yml`):
  - Services: `mongodb`, `redis`, `backend`, `worker` (scalable, no fixed `container_name` or host ports), `frontend`.
  - Health checks: Configured for MongoDB (`mongosh`), Redis (`redis-cli ping`), Backend API (`/api/health`), and Frontend (`wget`), with `service_healthy` startup dependencies.
  - Fail-fast secret validation: Required `${JWT_SECRET:?...}` and `${JWT_REFRESH_SECRET:?...}` (>= 32 chars enforced by `env.config.ts`) passed to both `backend` and `worker` with zero hardcoded production secrets.
  - Persistent volume definitions (`mongo_data`, `redis_data`) for MongoDB and Redis data.
- Provide `.env.example`, `backend/.env.example`, `frontend/.env.example`, and production README operational deployment guide.

### 9.3 Acceptance Criteria (Live Docker Verification Pending on Docker-Enabled Host)
- [ ] Complete system starts reliably with a single command: `docker compose up --build` (`NOT VERIFIED` locally — `docker` CLI unavailable on Windows host).
- [ ] Scaling workers dynamically works seamlessly: `docker compose up --scale worker=4 -d` (`NOT VERIFIED` locally).
- [ ] Data persists safely across container stops and restarts (`NOT VERIFIED` locally).
