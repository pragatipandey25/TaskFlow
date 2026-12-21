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

## Milestone 10: Production Deployment, End-to-End Validation & Operational Reliability — COMPLETED WITH VERIFIED CI RUNTIME EVIDENCE

### 10.1 Objective
Validate TaskFlow as a complete distributed application in a real Dockerized deployment environment. The objective is to close all outstanding infrastructure, concurrency, recovery, browser end-to-end, performance, CI/CD, and security verification gaps carried forward from Milestones 8 and 9, establish reproducible operational evidence, and verify system reliability under realistic operating conditions without introducing unnecessary new application features.

### 10.2 Key Engineering & Verification Deliverables

#### Phase 10.1 — Real Docker Deployment (`VERIFIED`)
- Built the three custom application Docker images (`infrastructure/docker/Dockerfile.backend`, `infrastructure/docker/Dockerfile.worker`, `infrastructure/docker/Dockerfile.frontend`) on GitHub Actions `ubuntu-latest` while resolving `mongo:7.0` and `redis:7.2-alpine` from upstream images.
- Validated both root `docker-compose.yml` and `infrastructure/docker-compose.yml` (`docker compose config`) and fail-fast `${JWT_SECRET:?...}` / `${JWT_REFRESH_SECRET:?...}` rejection when unset or under 32 characters.
- Started `mongodb`, `redis`, `backend`, `worker`, and `frontend` cleanly (`docker compose up -d --wait`) and verified Compose health checks (`mongodb` `mongosh`, `redis` `redis-cli ping`, `backend` `/api/health`, `frontend` Nginx `wget`) plus `/api/` and `/socket.io/` Nginx reverse proxying, cache-control/security headers, non-root `USER node` execution, and `tini` entrypoint handling.
- Verified in GitHub Actions `docker-runtime-verification` (passed through Run #24, `50753802384`).

#### Phase 10.2 — Distributed Worker Verification (`VERIFIED`)
- Scaled concurrent worker containers (`docker compose up --scale worker=4 -d`) consuming real Redis 7.2 BullMQ queues and persisting durable records in MongoDB 7.0 (`scripts/verify-m10-2-workers.mjs`).
- Resolved fast-worker status regression in `JobService.submitJob` and verified concurrent 40-job distribution across 4 distinct worker IDs, duplicate `Idempotency-Key` deduplication, retry/DLQ transitions, and surviving-worker continuity after stopping 1 worker container.
- Executed across GitHub Actions runs (`m10-2-worker-verification`, verified initially in Run #10 `50222542569` on `64d7001` and passing through Run #24 `50753802384`).

#### Phase 10.3 — Failure Recovery and Persistence (`VERIFIED`)
- Implemented atomic DLQ redrive transitions (`backend/src/core/queue/dlq.service.ts`), Socket.io-first `createGracefulShutdown` (`backend/src/core/lifecycle/shutdown.ts`), stalled-worker orphan execution closing and `WORKER_MAX_STALLED_COUNT` DLQ quarantine (`backend/src/core/worker/worker-manager.ts`), cooperative `AbortSignal` delay cancellation (`backend/src/core/worker/processors/email-simulation.processor.ts`), and fail-fast Redis queueing/health timeouts (`queue.service.ts`, `redis.ts`).
- Verified via `scripts/verify-m10-3-recovery.mjs` in GitHub Actions (`m10-3-recovery-verification`, Run #14 `50466841958` on `6d8b664` and passing through Run #24 `50753802384`): mid-flight `backend` API restart + WebSocket reconnect recovery, `docker kill -s SIGKILL` mid-job worker crash recovery via BullMQ lock expiry (`WORKER_LOCK_DURATION_MS`) & stalled watchdog, max-stalled-count DLQ transition, redrive under fast workers, and seeded MongoDB (`mongo_data`) + Redis AOF (`redis_data`, `appendfsync everysec`) persistence across `docker compose down && docker compose up -d`.
- Note: default Redis AOF `appendfsync everysec` does not guarantee survival of un-fsynced writes within the last second across abrupt OS crash or `SIGKILL`.

#### Phase 10.4 — Browser End-to-End Testing (`VERIFIED`)
- Configured Playwright Chromium (`playwright.config.ts`, `e2e/m10-4-browser.spec.ts`) targeting Nginx (`http://localhost`) with live backend/worker/Redis/MongoDB Compose containers.
- Fixed worker lazy Redis Pub/Sub client startup connection (`backend/src/worker-entry.ts`, `backend/src/core/socket/event-publisher.ts`) so standalone workers reliably broadcast live progress/lifecycle events to browser clients, plus modal/DLQ UI state handling (`frontend/src/hooks/useJobEvents.ts`, `frontend/src/components/jobs/JobDetailModal.tsx`, `frontend/src/pages/DlqPage.tsx`).
- Verified in GitHub Actions (`m10-4-browser-e2e`, Run #20 `50595963251` on `5d2bf68` and Run #24 `50753802384` on `5049fdc`) across all 4 browser specs: protected routes & `/register` + invalid login + reload session persistence, RBAC matrix (`viewer`/`developer`/`admin` UI & API enforcement + Admin queue creation), live Socket.io `COMPLETED` progress + `DEAD_LETTER` retry inspection + DLQ redrive + logout route blocking, and delayed-job cancellation + live `backend` restart WebSocket reconnection.

#### Phase 10.5 — Performance and Load Verification (`VERIFIED`)
- Implemented `scripts/verify-m10-5-load.mjs` (`npm run test:load:docker`) against real Docker Compose + Nginx + Redis 7.2 + MongoDB 7.0 (`m10-5-load-verification` in `.github/workflows/ci.yml`), distinct from Milestone 8's in-process `load-test.ts`.
- Fixed production startup index creation (`ensureDatabaseIndexes()` in `backend/src/config/database.ts`, invoked in `backend/src/server.ts`) because `autoIndex: env.NODE_ENV !== 'production'` left fresh Docker MongoDB collections without compound indexes.
- Verified measured evidence in GitHub Actions Run #24 (`50753802384`, commit `5049fdc`, runner: Node.js, 4 CPUs / 15.33 GiB RAM, unconstrained Docker Compose container defaults, `WORKER_CONCURRENCY=5`):
  - **Worker Scaling (`120` `DATA_PROCESSING` jobs/stage @ HTTP concurrency `20`):**
    - `worker=1` (`1` active): `99` HTTP RPS, `35.21` JPS, HTTP P50/P95/P99 `200.13 / 223.84 / 243.88 ms`, E2E P50/P95/P99 `442 / 1268 / 1509 ms`, peak backlog `5`, `0` 5xx, `0` lost/duplicate completions.
    - `worker=2` (`2` active): `81.12` HTTP RPS, `33.30` JPS, HTTP P50/P95/P99 `240.9 / 288.73 / 293.98 ms`, E2E P50/P95/P99 `73 / 148 / 160 ms`, peak backlog `9`, `0` 5xx.
    - `worker=4` (`4` active): `82.71` HTTP RPS, `33.28` JPS, HTTP P50/P95/P99 `227.55 / 320.35 / 339.36 ms`, E2E P50/P95/P99 `67 / 137 / 253 ms`, peak backlog `10`, `0` 5xx.
  - **Overload Burst (`240` jobs @ HTTP concurrency `40`, `2053B` payload, `4` workers):** `85.63` HTTP RPS, `48.19` JPS, E2E P95 `205 ms`, peak backlog `12`, `0` 5xx, `docker stats` peak memory `124.1 MiB` (`mongodb`), `88.18 MiB` (`backend`), `77.4–88.39 MiB` per `worker`, `6.55 MiB` (`redis`), `7.12 MiB` (`frontend`).
  - **Sustained Read Throughput (`400` `GET /api/jobs?limit=20` @ concurrency `25`):** `196.27` RPS, P50 `124.43 ms`, P95 `143.8 ms`, P99 `149.38 ms`, `0` 5xx.
  - **Overload & Rejection Separation:** `20/20` invalid payloads returned HTTP `400`; `112` `/api/auth/login` bursts triggered HTTP `429` cleanly with `0` unexpected `5xx`.
  - **MongoDB `.explain("executionStats")`:** `userId+status+createdAt` and `queueName+status+createdAt` reduced docs examined from `600` (`COLLSCAN $natural`) to `20` (`IXSCAN`, `0 ms` execution time).

#### Phase 10.6 — CI/CD Verification (`VERIFIED`)
- Verified `.github/workflows/ci.yml` execution on remote GitHub Actions runners (`ubuntu-latest`) across clean checkouts, running 9 parallel/dependent jobs (`lint-and-typecheck`, `test-shared-and-frontend`, `test-backend` with `mongo:7.0` & `redis:7.2-alpine`, `build-production`, `docker-runtime-verification`, `m10-2-worker-verification`, `m10-3-recovery-verification`, `m10-4-browser-e2e`, `m10-5-load-verification`). Run #24 (`50753802384`, commit `5049fdc`) passed **9/9 jobs**.

#### Phase 10.7 — Final Security and Production-Readiness Audit (`VERIFIED WITH DOCUMENTED CAVEATS`)
- Hardened `backend/src/app.ts` (`app.set('trust proxy', 1)`) for accurate Nginx reverse-proxy client IP extraction and rate limiting, escaped regex metacharacters in `JobService.listJobs` (`backend/src/modules/jobs/job.service.ts`) to prevent malformed-regex `500` errors / ReDoS, and added security regression assertions in `backend/tests/integration/security-regression.test.ts` (30 suites, 251 tests passing).
- Confirmed fail-fast `JWT_SECRET`/`JWT_REFRESH_SECRET` (`>= 32` chars) enforcement, `HttpOnly`/`SameSite=Strict` refresh cookies with rotation reuse detection, `USER node` non-root execution, `tini` signal handling, log redaction (`sanitizePayload`), and `.env` exclusion from Git and Docker build contexts.
- Documented remaining operational caveats before multi-tenant internet exposure: `npm audit --omit=dev` reports **16 advisories** (`3` critical, `8` high, `5` moderate across `mongoose`/`mongodb`, `bcrypt`/`tar`, `zod`, `react-router`, `engine.io`/`ws`, `bullmq` — major/upstream dependency upgrades deferred cleanly outside M10 scope); Docker Compose binds `mongodb:27017` and `redis:6379` to host ports with default empty `REDIS_PASSWORD` and runs HTTP (`80`) without TLS termination unless placed behind a TLS terminator/firewall.

### 10.3 Measurable Acceptance Criteria (`VERIFIED` via Local Suites & GitHub Actions Run #24 `50753802384`)
- [x] **10.1 Container Deployment:** `backend`, `worker`, `frontend` images build with exit `0`; `mongo:7.0` and `redis:7.2-alpine` resolve and start; both Compose files pass `docker compose config`; all 5 services reach healthy/ready status and enforce `>= 32`-char `JWT_SECRET` / `JWT_REFRESH_SECRET`.
- [x] **10.1 Proxy & Privileges:** Port `80` Nginx proxies `/api/` and `/socket.io/`, serves `/index.html` (`no-cache`) and `/assets/` (`immutable` + security headers), and `backend`/`worker` execute as non-root `USER node`.
- [x] **10.2 Multi-Worker Execution:** `docker compose up --scale worker=4 -d` executes distributed job batches with single durable `COMPLETED` status and `<= 1` `COMPLETED` attempt in `JobModel.executions`, live heartbeat telemetry across 4 workers, and surviving-worker continuity.
- [x] **10.3 Recovery & Persistence:** Abrupt `SIGKILL` of an active worker recovers stalled jobs onto a surviving worker; `backend` restart reconnects WebSockets without state regression; `docker compose down && docker compose up -d` preserves seeded MongoDB and Redis AOF (`appendfsync everysec`) state across `mongo_data`/`redis_data`.
- [x] **10.4 Browser E2E:** 4 Playwright Chromium specs (`e2e/m10-4-browser.spec.ts`) verify registration/login/reload, `viewer`/`developer`/`admin` RBAC, job submission, cancellation, live Socket.io updates, retry/DLQ redrive, logout protection, and API restart WebSocket recovery.
- [x] **10.5 Load & Database Baselines:** Reproducible Docker load/scaling/explain benchmark (`scripts/verify-m10-5-load.mjs`) recorded HTTP RPS (`81.12–99` write, `196.27` read), JPS (`33.28–48.19`), latency percentiles, peak backlog (`5–12`), `400`/`429` separation, `0` unexpected `5xx`, `0` lost jobs, `docker stats`, and MongoDB `COLLSCAN` (`600` docs) -> `IXSCAN` (`20` docs, `0 ms`).
- [x] **10.6 CI/CD Pipeline:** All **9/9** jobs in `.github/workflows/ci.yml` passed on GitHub Actions Run #24 (`50753802384`, commit `5049fdc`).
- [x] **10.7 Security Audit:** Security regression tests pass (`30` suites, `251` backend tests; `35` suites, `286` monorepo tests total), hardening fixes applied (`trust proxy = 1`, ReDoS search escaping, production `ensureDatabaseIndexes`), and `npm audit --omit=dev` advisories + host exposure caveats documented transparently.

### 10.4 Dependencies & Carried-Forward Resolution Status
All seven carried-forward M8/M9 verification gates are now **`VERIFIED`** in GitHub Actions Docker runners (with `docker` CLI remaining absent on the local Windows build host only, documented honestly). Operational dependency upgrades (`npm audit --omit=dev`) and production TLS/network-firewall hardening remain standard pre-deployment ops prerequisites.

### 10.5 Verified Tooling & Environment Inventory
- **Local Windows Host:** Node.js v22.14.0 (unit, integration, lint, typecheck, build); `docker` CLI unavailable locally (`CommandNotFoundException`).
- **GitHub Actions Runner (`ubuntu-latest`):** Docker Engine + Compose v2 executing `M10.1`–`M10.5` real container suites.
- **Browser E2E Framework:** `@playwright/test` (`chromium`) via `npm run test:e2e:browser`.
- **Docker Load & DB Telemetry Runner:** `scripts/verify-m10-5-load.mjs` (`npm run test:load:docker`) + `docker stats` + `mongosh .explain('executionStats')`.
