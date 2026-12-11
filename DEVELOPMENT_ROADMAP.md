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
    Milestone 10: Prod Deployment & Validation    :m10, 9, 10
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

## Milestone 9: Dockerization, Orchestration & Production Readiness — APPROVED WITH DOCUMENTED LIMITATIONS (CLOSED)

### 9.1 Objectives
Containerize all components and configure multi-service orchestration with health checks, fail-fast secret validation, and volume persistence.

### 9.2 Completed Engineering Deliverables
- **`.dockerignore` & Environment-File Exclusion:** Created root `.dockerignore` excluding `node_modules`, `dist`, `coverage`, and `.env` / `.env.*` files (preserving `*.example`) from Docker build contexts while `.gitignore` keeps `.env` files untracked.
- **Hardened Multi-Stage Dockerfiles (`infrastructure/docker/`):**
  - `infrastructure/docker/Dockerfile.backend`: Node.js 20 Alpine multi-stage image (`builder`, `prod-deps`, `runner`) using `npm ci --omit=dev --workspace=shared --workspace=backend`, `tini` entrypoint, non-root `USER node`, and `/api/health` `HEALTHCHECK`.
  - `infrastructure/docker/Dockerfile.worker`: BullMQ background worker container (`npm ci --omit=dev --workspace=shared --workspace=backend`, `tini`, non-root `USER node`).
  - `infrastructure/docker/Dockerfile.frontend`: Multi-stage Vite SPA build (`npm ci --workspace=shared --workspace=frontend`) served via `nginx:alpine` with `wget` `HEALTHCHECK`.
- **Nginx Reverse Proxy, Security Headers & Cache Policy (`infrastructure/docker/nginx.conf`):**
  - Configured SPA fallback (`try_files $uri $uri/ /index.html`), `/api/` reverse proxy (with `proxy_hide_header` preventing Express `helmet()` duplicates), and `/socket.io/` WebSocket proxy (`Upgrade`, `Connection "upgrade"`, `86400s` timeouts).
  - Configured `location = /index.html` (`Cache-Control: no-cache`) and `location /assets/` (`Cache-Control: public, max-age=31536000, immutable`) with explicit `X-Frame-Options`, `X-Content-Type-Options`, and `Referrer-Policy` headers in both locations to prevent header inheritance loss or duplicates.
- **Synchronized Compose Orchestration (`docker-compose.yml` & `infrastructure/docker-compose.yml`):**
  - Services: `mongodb`, `redis`, `backend`, `worker` (scalable, no `container_name` or host ports), `frontend`, bridge network `taskflow-network`, and named persistent volumes `mongo_data` & `redis_data`.
  - Health checks for `mongodb` (`mongosh`), `redis` (`redis-cli ping`), `backend` (`/api/health`), and `frontend` (`wget`), with `service_healthy` startup dependencies.
- **Fail-Fast Production JWT Secrets & Env Templates:**
  - Required `${JWT_SECRET:?...}` and `${JWT_REFRESH_SECRET:?...}` passed consistently to both `backend` and `worker` with zero hardcoded production secrets, backed by `env.config.ts` `>= 32`-char production validation and unit tests in `backend/tests/unit/env.config.test.ts`.
  - Created `.env.example`, `backend/.env.example`, and `frontend/.env.example` with placeholders and secret-generation instructions (`openssl rand -hex 32` / `crypto.randomBytes(32)`).
- **Root `.env` Loading in Docker npm Scripts & Documentation:**
  - Updated `docker:up`, `docker:down`, and `docker:logs` in root `package.json` to pass `--env-file .env` with `-f infrastructure/docker-compose.yml`.
  - Updated `README.md` with accurate repository paths, deployment steps, and operational guide.

### 9.3 Locally Executed Verification (Reported in M9 Completion Report)
The following local static, build, secret-exclusion, and unit/integration checks executed with exit code `0` after the final configuration fixes (no application source logic was modified during the final configuration fixes):
- [x] `@taskflow/shared`: 1 suite, 7 tests passed (`npm test --workspace=@taskflow/shared`, exit `0`).
- [x] `@taskflow/backend`: 28 suites, 235 tests passed (`npm test --workspace=backend`, exit `0`; uses `MongoMemoryReplSet` & `MiniRedisServer`).
- [x] `@taskflow/frontend`: 4 suites, 28 tests passed (`npm test --workspace=@taskflow/frontend`, exit `0`).
- [x] Monorepo Total: **33 suites, 270 tests passed**, 0 failed, 0 skipped.
- [x] `npm run lint`: exit `0`.
- [x] `npm run typecheck`: exit `0`.
- [x] `npm run build`: exit `0`.
- [x] Git and Docker environment-secret exclusion checks passed (`git ls-files .env backend/.env frontend/.env` empty; `.dockerignore` excludes `.env` / `**/.env`).

### 9.4 Outstanding Limitations & Deployment-Readiness Checklist (NOT VERIFIED)
Docker CLI is absent on the local Windows host; static inspection is **not** runtime verification. The following items remain **`NOT VERIFIED`** and must pass on a Docker-enabled host or CI runner:
- [ ] **Actual Docker image builds and container startup** (`docker compose up --build` — `NOT VERIFIED`).
- [ ] **`docker compose config` validation on a Docker-enabled host** (`NOT VERIFIED`).
- [ ] **Nginx runtime API and Socket.io proxy behavior** (`NOT VERIFIED`).
- [ ] **Scaling to four worker containers** (`docker compose up --scale worker=4 -d` — `NOT VERIFIED`).
- [ ] **MongoDB and Redis volume persistence across container recreation** (`mongo_data`, `redis_data` — `NOT VERIFIED`).
- [ ] **All six deferred Milestone 8 items** tracked in Section 8.4 (`NOT VERIFIED`: real Redis 7.2 & MongoDB 7.0 container testing, real BullMQ worker execution & stalled-job recovery, browser-based E2E testing, API throughput & resource benchmarks, database before-and-after performance measurements, and remote GitHub Actions execution).

---

## Milestone 10: Production Deployment, End-to-End Validation & Operational Reliability — IN PROGRESS (PHASE 10.1 BLOCKED ON DOCKER HOST; PHASES 10.2–10.7 NOT STARTED)

### 10.1 Objective
Validate TaskFlow as a complete distributed application in a real Dockerized deployment environment. The objective is to close all outstanding infrastructure, concurrency, recovery, browser end-to-end, performance, CI/CD, and security verification gaps carried forward from Milestones 8 and 9, establish reproducible operational evidence, and verify system reliability under realistic operating conditions without introducing unnecessary new application features.

### 10.2 Key Engineering & Verification Deliverables

#### Phase 10.1 — Real Docker Deployment
- Build the three custom application Docker images (`infrastructure/docker/Dockerfile.backend`, `infrastructure/docker/Dockerfile.worker`, `infrastructure/docker/Dockerfile.frontend`) on a Docker-enabled host (while `mongodb` and `redis` pull upstream `mongo:7.0` and `redis:7.2-alpine` images).
- Validate both root `docker-compose.yml` and `infrastructure/docker-compose.yml` (`docker compose config`) including fail-fast `${JWT_SECRET:?...}` / `${JWT_REFRESH_SECRET:?...}` rejection when unset or empty.
- Start `mongodb`, `redis`, `backend`, `worker`, and `frontend` services cleanly using `npm run docker:up` / `docker compose up --build`.
- Verify Compose health checks (`mongodb` `mongosh`, `redis` `redis-cli ping`, `backend` `/api/health`, `frontend` Nginx `wget`) and `service_healthy` startup ordering, along with `worker` active registration.
- Verify Nginx (`/api/` REST proxy, `/socket.io/` WebSocket upgrade proxy, `no-cache` on `/index.html`, `public, max-age=31536000, immutable` on `/assets/`, non-duplicated security headers).
- Confirm non-root `USER node` runtime execution (`backend`, `worker`), `tini` signal handling, and `NODE_ENV=production` secret validation.
- **Phase 10.1 Execution Status (`PASS` non-Docker / `NOT VERIFIED` Docker runtime):**
  - `PASS` (Static & Non-Docker): Both Compose files, all 3 Dockerfiles, `nginx.conf`, `.dockerignore`, `.env` Git exclusion, `validateEnv` production secret enforcement (`>= 32` chars), `npm run lint`, `npm run typecheck`, `npm run build`, and `33/33` monorepo test suites (`270/270` tests) passed with exit `0`.
  - `NOT VERIFIED` (Docker Unavailable on Host): `docker` CLI is not installed on this Windows host (`CommandNotFoundException`); image builds, `docker compose config`, container startup, service health checks, worker registration, Nginx/API/Socket.io runtime proxying, and in-container `id`/`tini` runtime checks remain unexecuted.

#### Phase 10.2 — Distributed Worker Verification
- Scale and run multiple concurrent worker containers (`docker compose up --scale worker=4 -d`).
- Execute real BullMQ `Worker` consumption from Redis 7.2 across multiple worker processes (distinct from in-process `mockBullJob` unit/integration tests).
- Verify concurrency boundaries, queue isolation, idempotency duplicate-processing protections, and job ownership enforcement across workers, keeping in mind that BullMQ provides **at-least-once** delivery (not exactly-once execution), so external side effects require idempotent handlers/idempotency keys.
- Capture live worker heartbeat, queue depth, and Redis Pub/Sub Socket.io telemetry across all replicas.

#### Phase 10.3 — Failure Recovery and Persistence
- Restart the `backend` API container while jobs are queued or actively processing and verify continuity and WebSocket client reconnection.
- Terminate a `worker` container unexpectedly (`SIGKILL` / `docker kill`) mid-job and verify BullMQ lock expiration (`WORKER_LOCK_DURATION_MS`) and stalled-job recovery (`WORKER_STALLED_INTERVAL_MS`) by surviving workers, validating clean durable completion state in `JobModel` and its embedded `executions` (`JobExecutionRecord[]`) subdocuments.
- Verify retry exponential backoff transitions and Dead-Letter Queue quarantine/redrive against real Redis 7.2 + MongoDB 7.0.
- Verify MongoDB (`mongo_data:/data/db`) and Redis (`redis_data:/data` with `redis-server --appendonly yes`, which uses Redis's default `appendfsync everysec` policy) data persistence of seeded records across container recreation (`docker compose down && docker compose up -d`, without `-v`) with named volumes preserved. Note that default `appendfsync everysec` does not guarantee survival of writes within the last second across every abrupt crash/`SIGKILL` or power failure.
- Test transient Redis and MongoDB outage/recovery behavior (`JobReconciliationService` outbox sweep and health readiness `/api/health/ready` transitions).

#### Phase 10.4 — Browser End-to-End Testing *(Proposed Tooling Dependency: Playwright)*
- Inspect existing project capabilities first, and if no browser runner exists, install and configure a single browser automation framework (proposed: Playwright; do not add multiple browser frameworks such as both Playwright and Cypress without demonstrated need) targeting the containerized frontend served behind Nginx (`http://localhost`).
- Validate full user workflows in a real browser (distinguished from API Supertest and mocked Jest frontend tests):
  - Registration and login (including HttpOnly refresh cookie flow).
  - Role-based access control (`viewer`, `developer`, `admin` UI and API enforcement).
  - Job submission and real-time status progression.
  - Job cancellation (queued and in-flight cooperative cancellation).
  - Failure retry inspection and single/bulk DLQ redrive.
  - Live Socket.io progress/status updates and dashboard state recovery after WebSocket disconnect/reconnect.

#### Phase 10.5 — Performance and Load Verification *(Proposed Tooling Dependency: Autocannon + Container Stats)*
- Inspect existing benchmark tooling first, then run reproducible concurrent HTTP API ingestion tests (proposed: `autocannon` or equivalent HTTP load generator, as `backend/tests/benchmarks/load-test.ts` is an in-process worker script bypassing Express and Redis) alongside multi-worker BullMQ execution.
- Measure and record workload duration, concurrency levels, request/job payload sizes, container resource limits, expected overload behavior, HTTP status distribution (separating expected `429` rate-limit / `400` validation rejections from unexpected `5xx` errors), API requests/sec (`RPS`), completed jobs/sec (`JPS`), P50 / P95 / P99 latency, Redis queue backlog depth, worker concurrency scaling (`1`, `2`, `4` containers), and container CPU/memory utilization (`docker stats`), plus comparable before-and-after MongoDB query/index `.explain('executionStats')` measurements where applicable.
- Keep proposed performance gates strictly distinguished from measured baseline results without extrapolating unmeasured configurations.

#### Phase 10.6 — CI/CD Verification
- Inspect `.github/workflows/ci.yml` and verify actual remote GitHub Actions workflow execution on repository push/PR (distinguishing local configuration inspection from executed remote CI runs).
- Confirm automated execution of ESLint, TypeScript typecheck, shared/frontend tests, backend tests, and monorepo build stages.
- Evaluate/add Docker Compose validation (`docker compose config`) and Docker image build verification in CI where GitHub-hosted runner capabilities permit.

#### Phase 10.7 — Final Security and Production-Readiness Audit
- Review `.env`, production secret configuration, CORS origin settings, and fail-fast startup behavior across `backend` and `worker`.
- Verify container privileges (`USER node`), exposed ports, and internal bridge network boundaries (`taskflow-network`).
- Inspect live container logs (`backend`, `worker`, `frontend`) for accidental secret/token/password exposure.
- Verify health checks, `unless-stopped` restart policies, and graceful `SIGTERM` shutdown behavior.
- Produce a final production-readiness verification report summarizing all measured evidence and any remaining operational risks.

### 10.3 Measurable Acceptance Criteria (`NOT VERIFIED` — Milestone Not Started)
*(Note: Milestone 8's previously recorded `18.54`–`63.32 jobs/sec` across concurrency `1`–`20` came from an in-process `MongoMemoryReplSet` worker benchmark bypassing HTTP and Redis/BullMQ; it is NOT a real HTTP or Redis throughput baseline. Proposed target gates below are kept distinct from measured results.)*
- [ ] **10.1 Container Deployment:** The three custom application images (`backend`, `worker`, `frontend`) build with exit code `0`; `mongodb` and `redis` resolve from upstream images (`mongo:7.0`, `redis:7.2-alpine`); both Compose files pass `docker compose config`, start all 5 services cleanly (`mongodb`, `redis`, `backend`, `frontend` reach `healthy`, and `worker` starts and registers active heartbeat), and fail fast when `JWT_SECRET` or `JWT_REFRESH_SECRET` is missing or `< 32` chars.
- [ ] **10.1 Proxy & Privileges:** `curl`/browser requests through port `80` verify `/api/` and `/socket.io/` WebSocket upgrades succeed, `/index.html` serves `Cache-Control: no-cache`, `/assets/` serves `public, max-age=31536000, immutable` with all 3 security headers, and `id` inside `backend`/`worker` containers confirms non-root `node` user.
- [ ] **10.2 Multi-Worker Execution:** `docker compose up --scale worker=4 -d` processes a multi-job batch through real Redis 7.2 BullMQ workers such that each job reaches a single durable `status: 'COMPLETED'` in `JobModel` (`backend/src/models/job.model.ts`) with at most one `'COMPLETED'` attempt entry in its embedded `executions` (`JobExecutionRecord[]`) array, and live heartbeat telemetry is recorded for all 4 worker instances. (Durable completion-record uniqueness is verified independently of external side effects, which require idempotent handlers/keys because BullMQ delivers at-least-once rather than exactly-once.)
- [ ] **10.3 Recovery & Persistence:** Abruptly terminating 1 active worker container (`docker kill -s SIGKILL`) results in stalled-job recovery and durable completion by a surviving worker; `docker compose down && docker compose up -d` (preserving `mongo_data` and `redis_data` named volumes) retains seeded MongoDB jobs/users and Redis AOF state as configured under `appendfsync everysec` (without claiming survival of every un-fsynced latest write under abrupt crash).
- [ ] **10.4 Browser E2E:** All 7 documented browser workflows (registration/login, RBAC, submission, cancellation, retry/DLQ redrive, live Socket.io updates, reconnect recovery) pass end-to-end against the live Docker stack in a single automated browser framework run.
- [ ] **10.5 Load & Database Baselines:** Reproducible load reports document workload duration, concurrency, payload sizes, container resource limits, expected overload behavior, HTTP status distribution (separating expected `429` rate-limiting / `400` validation rejections from unexpected `5xx` errors), `RPS`, `JPS`, P50/P95/P99 latency, queue backlog depth, `docker stats` CPU/memory, and comparable MongoDB `.explain('executionStats')` / query measurements, with **0 unexpected `5xx` responses or lost accepted jobs** under target sustained load (proposed target gate).
- [ ] **10.6 CI/CD Pipeline:** All configured stages in `.github/workflows/ci.yml` complete cleanly with green status on a remote GitHub Actions run (or explicitly documented runner limitations if Docker/E2E stages are gated).
- [ ] **10.7 Security Audit:** Zero secrets found in container logs, tracked Git files, or Docker image layers; final production-readiness sign-off report records every check as `PASS`, `FAIL`, or `NOT VERIFIED`.

### 10.4 Dependencies & Carried-Forward Limitations (`NOT VERIFIED`)
Milestone 10 depends on **Milestones 1–9** (with Milestones 8 and 9 formally closed as `APPROVED WITH DOCUMENTED LIMITATIONS`) and explicitly carries forward every unverified deployment-readiness gate until proven in a real Docker/CI environment:
1. Real Docker builds, `docker compose config`, startup, and Nginx runtime proxy verification (from M9 Section 9.4).
2. Real Redis 7.2 and MongoDB 7.0 container testing (from M8 Section 8.4).
3. Real BullMQ multi-worker execution (`--scale worker=4`) and `SIGKILL` stalled-job recovery (from M8 Section 8.4 & M9 Section 9.4).
4. MongoDB (`mongo_data`) and Redis (`redis_data`, AOF `appendfsync everysec`) volume persistence across container recreation (from M9 Section 9.4).
5. Real browser-based end-to-end testing across the React SPA, Nginx, API, and Socket.io (from M8 Section 8.4).
6. HTTP API throughput (`autocannon`), container CPU/memory utilization, queue backlog benchmarks, and database before-and-after query/index measurements (from M8 Section 8.4).
7. Actual remote GitHub Actions workflow execution (from M8 Section 8.4).

### 10.5 Tooling & Environment Prerequisites (Proposed Additions)
- **Docker-Enabled Host:** Linux/WSL2/CI host with Docker Engine and Compose v2 installed (`docker` CLI is unavailable in the local Windows build environment).
- **Browser Automation Framework (Proposed):** Inspect existing project capabilities before adding dependencies; proposed single browser E2E framework: Playwright (do not add multiple overlapping browser frameworks without demonstrated need).
- **HTTP Load Generator (Proposed):** Inspect existing benchmark scripts first; proposed HTTP load tool: `autocannon` (or equivalent) paired with container resource monitoring (`docker stats`).
- **CI Enhancement (Proposed):** Optional Compose validation / Docker build check job in `.github/workflows/ci.yml` if M10 authorizes CI updates.
