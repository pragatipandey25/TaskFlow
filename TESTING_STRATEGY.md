# TaskFlow — Comprehensive Testing Strategy

## 1. Testing Philosophy & Test Pyramid

TaskFlow is a mission-critical distributed asynchronous processing engine. Failures in concurrency, state transitions, or distributed locks can lead to duplicate executions, lost jobs, or data corruption. Testing must verify both happy paths and edge cases (worker crashes, race conditions, network partitions).

```mermaid
flowchart BT
    subgraph Pyramid ["The TaskFlow Test Pyramid"]
        E2E["End-to-End & Chaos Tests (10%)\n- Worker Crash Simulation (SIGKILL)\n- Redis Disconnect Recovery\n- Load & Throughput Stress Tests"]
        Integration["Integration Tests (30%)\n- Supertest API Endpoints\n- BullMQ + Redis + MongoDB State Sync\n- Concurrent Worker Lock Contention\n- DLQ Routing & Redrive Flow"]
        Unit["Unit Tests (60%)\n- Domain Models & State Machine FSM\n- Exponential Backoff with Jitter Formulas\n- JWT & RBAC Middleware Guards\n- Idempotency Key Hashing & Validation"]
    end
```

---

## 2. Test Tooling & Environment Configuration

| Tool | Purpose | Configuration Details |
| :--- | :--- | :--- |
| **Jest** | Test Runner & Assertion Library | Configured with `ts-jest` for native TypeScript support without pre-compilation |
| **Supertest** | HTTP Integration Testing | Executes HTTP requests directly against Express `app` without binding real ports |
| **mongodb-memory-server** | In-Memory MongoDB Instance | Spawns isolated ephemeral MongoDB instances for fast, isolated integration tests |
| **ioredis-mock / Real Redis**| Redis Queue Testing | Unit tests use `ioredis-mock`; integration/concurrency tests run against a dedicated Docker Redis container |
| **Autocannon / Artillery** | Load & Concurrency Stress Testing | Generates high-concurrency HTTP bursts to measure throughput, latency, and race conditions |

---

## 3. Detailed Test Suites by Domain

### 3.1 Authentication & Authorization Test Suite (`auth.spec.ts`)
- **Password Cryptography**:
  - Verify password hash generation uses `bcrypt` with $\ge 12$ salt rounds.
  - Ensure plaintext passwords are never returned in user objects or stored in logs.
- **JWT Lifecycle**:
  - Issue valid Access Token and verify payload (`userId`, `role`).
  - Attempt request with expired token $\rightarrow$ Expect `401 Unauthorized`.
  - Attempt request with tampered signature $\rightarrow$ Expect `401 Unauthorized`.
- **Role-Based Access Control (RBAC)**:
  - As `viewer`, attempt `POST /api/jobs` $\rightarrow$ Expect `403 Forbidden`.
  - As `developer`, attempt `POST /api/queues` $\rightarrow$ Expect `403 Forbidden` (admin only).
  - As `admin`, attempt `POST /api/queues` $\rightarrow$ Expect `201 Created`.

### 3.2 Job Submission & Idempotency Test Suite (`jobs.spec.ts`)
- **Payload Validation**:
  - Submit job with missing required fields $\rightarrow$ Expect `400 Bad Request` with field-level RFC 7807 error schema.
  - Submit job with out-of-bounds priority ($<1$ or $>10$) $\rightarrow$ Expect `400 Bad Request`.
- **Strict Idempotency Verification**:
  - Send `POST /api/jobs` with `Idempotency-Key: test-key-101`.
  - Expect `201 Created` with a new `bullJobId`.
  - Re-send exact same request with `Idempotency-Key: test-key-101`.
  - Expect `200 OK` (or `409 Conflict`) returning the existing job ID without creating a duplicate record in MongoDB or Redis.
- **Simultaneous Race Condition Ingestion**:
  - Fire 10 concurrent HTTP requests with the *exact same* idempotency key simultaneously using `Promise.all()`.
  - Assert that exactly **one** job is created in MongoDB and BullMQ; the other 9 requests return idempotency conflict responses.

### 3.3 Queue Processing & Priority Ordering Test Suite (`queue.spec.ts`)
- **Priority Ingestion & Dequeue Order**:
  - Enqueue 3 jobs in order: Job A (priority: 5), Job B (priority: 1 - High), Job C (priority: 10 - Low).
  - Start worker with concurrency 1.
  - Verify worker dequeues and processes in order: Job B (1) $\rightarrow$ Job A (5) $\rightarrow$ Job C (10).
- **Delayed Execution**:
  - Enqueue job with `delayMs: 3000`.
  - Verify job immediately resides in Redis `delayed` sorted set.
  - Verify worker does not process the job before 3000ms have elapsed.

### 3.4 Concurrency & Distributed Lock Test Suite (`worker-concurrency.spec.ts`)
- **Exclusive Lock Enforcement**:
  - Spawn 5 worker instances subscribing to the same queue.
  - Enqueue 100 jobs.
  - Monitor active execution set in Redis and `JobExecution` collection.
  - Assert that no single job ID has two concurrent `JobExecution` records in status `PROCESSING`.
  - Assert that total concurrent active jobs never exceeds $\sum (\text{worker concurrency})$.

### 3.5 Retry Mechanisms & Exponential Backoff Test Suite (`retry.spec.ts`)
- **Backoff Math & Jitter Verification**:
  - Unit test `BackoffCalculator.computeDelay(attempt, baseDelay, maxDelay)`.
  - Verify exponential doubling: Attempt 1 $\approx 1000\text{ms}$, Attempt 2 $\approx 2000\text{ms}$, Attempt 3 $\approx 4000\text{ms}$.
  - Verify jitter boundaries: $0 \le \text{delay} \le \text{maxDelay}$.
- **Transient Failure Handling**:
  - Configure mock worker handler to throw error on Attempt 1 and succeed on Attempt 2.
  - Assert MongoDB transitions: `QUEUED` $\rightarrow$ `PROCESSING` $\rightarrow$ `RETRYING` $\rightarrow$ `PROCESSING` $\rightarrow$ `COMPLETED`.
  - Assert two `JobExecution` records are created for attempts 1 and 2 with appropriate error logs.

### 3.6 Dead-Letter Queue (DLQ) & Poison Pill Suite (`dlq.spec.ts`)
- **Max Retries Exhaustion**:
  - Configure job with `maxRetries: 2`.
  - Mock worker handler throws persistent `FatalProcessingError`.
  - Worker executes Attempt 1 (fails) $\rightarrow$ Retrying $\rightarrow$ Attempt 2 (fails) $\rightarrow$ Retrying $\rightarrow$ Attempt 3 (final attempt fails).
  - Verify job is moved out of active BullMQ queue into DLQ.
  - Verify MongoDB `Job.status = 'DEAD_LETTER'`.
  - Verify `Job.failureReason` contains the terminal error stack trace.
- **DLQ Redrive API**:
  - Call `POST /api/jobs/:id/retry` on the quarantined job.
  - Verify status resets to `QUEUED` and a new execution cycle starts with `currentRetries = 0`.

### 3.7 Crash & Stalled Job Recovery Test Suite (`recovery.spec.ts`)
- **Abrupt Worker Crash (SIGKILL Simulation)**:
  - Worker 1 claims job and enters `PROCESSING` state.
  - Forcefully kill Worker 1 process (`process.exit(1)` or `worker.disconnect()`) without clean shutdown.
  - Advance mock Redis time past BullMQ lock TTL (30s) or wait for lock timeout.
  - Start Worker 2.
  - Assert Worker 2 stalled-job watchdog identifies abandoned lock, re-queues job, and completes execution successfully.

### 3.8 Frontend SPA Test Suite (`frontend/src/__tests__`)
- **Authentication & RBAC Entitlements (`auth-rbac.spec.ts`)**:
  - In-memory JWT access token storage and header attachment.
  - Role-based entitlements matrix for Viewer, Developer, and Admin.
  - Route guard enforcement and session cleanup.
- **Job API Service & DLQ Client (`job-service-dlq.spec.ts`)**:
  - Idempotency key header propagation on job submission.
  - Pagination, search, status, and sorting query parameter serialization.
  - Job retry, cancellation, single DLQ redrive, and bulk DLQ redrive API contracts.
  - Dead-letter queue statistics calculation and queue breakdown mapping.
- **Socket Real-Time Lifecycle (`socket-realtime.spec.ts`)**:
  - Singleton client instance guarantee and connection status tracking.
  - Reactive status change listener registration and cleanup.
  - Safe room subscriptions and unsubscriptions (`subscribeJob`, `subscribeQueue`).

---

## 4. Test Execution Commands & CI Pipeline Matrix

```bash
# Run shared types test suite
npm test --workspace=@taskflow/shared

# Run backend regression suite
npm test --workspace=backend

# Run backend Jest coverage report
npm run test:coverage --workspace=backend

# Run reproducible queue/worker load benchmark
npm run benchmark:load --workspace=backend

# Run frontend SPA test suite
npm test --workspace=@taskflow/frontend

# Run strict TypeScript typecheck
npm run typecheck

# Run ESLint across codebases
npm run lint

# Run monorepo production build
npm run build
```

---

## 5. Milestone 8 Verification & Coverage Matrix

| Workspace / Suite | Scope | Result | Notes |
| :--- | :--- | :--- | :--- |
| `@taskflow/shared` (`1 suite`) | Core enums, FSM transitions, RBAC hierarchy | 7 / 7 PASS | `npm test --workspace=@taskflow/shared` |
| `@taskflow/frontend` (`4 suites`) | Auth/RBAC, Job/DLQ client, Socket realtime, audit | 28 / 28 PASS | `npm test --workspace=@taskflow/frontend` |
| `@taskflow/backend` (`28 suites`) | Unit, Supertest integration, E2E workflows, distributed reliability, security regression, critical branch coverage | 234 / 234 PASS | Uses `MongoMemoryReplSet` and `MiniRedisServer` on Windows host without Docker |
| Backend Coverage (`src/**/*.ts` excl. CLI entrypoints) | Statements / Branches / Functions / Lines | 89.07% / 77.86% / 87.25% / 89.46% | `npm run test:coverage --workspace=backend` |

### Milestone 8 Added Suites & Benchmark
- **End-to-End Lifecycle (`backend/tests/e2e/e2e-workflow.test.ts`)**: Auth lifecycle, job submission/execution/persistence/WebSocket broadcast, retry exponential backoff, DLQ quarantine + redrive, cooperative `AbortSignal` cancellation.
- **Distributed Reliability (`backend/tests/integration/distributed-reliability.test.ts`)**: Multi-worker concurrency lock exclusivity, Redis outage transactional outbox (`PENDING` -> `JobReconciliationService` recovery), pagination bounding.
- **Security Regression (`backend/tests/integration/security-regression.test.ts`)**: Tampered/expired JWT rejection, deactivated account blocking, Viewer/Developer/Admin RBAC matrix, cross-user job isolation, log payload sanitization.
- **Targeted Unit Suites**: `rate-limiter.test.ts`, `queue-service.test.ts`, `dlq-controller.test.ts`, `error-handler-and-controllers.test.ts`, `load-test.spec.ts`.
- **Load Benchmark (`backend/tests/benchmarks/load-test.ts`)**: Recorded throughput & P50/P90/P95/P99 latencies across concurrency levels `1`, `5`, `10`, and `20`.
- **CI Pipeline (`.github/workflows/ci.yml`)**: Automated lint, typecheck, shared/frontend tests, backend tests against Redis 7.2 + MongoDB 7.0 services, and production build.

### Deferred Infrastructure Verification (NOT VERIFIED Locally)
The following remain **`NOT VERIFIED`** in the local Windows environment (no Docker installed) and are tracked in `DEVELOPMENT_ROADMAP.md` Section 8.4:
- Real Redis 7.2 and MongoDB 7.0 container testing
- Real BullMQ worker execution and stalled-job recovery
- Browser-based end-to-end testing
- API throughput and resource benchmarks (HTTP RPS, CPU %, queue backlog)
- Database before-and-after performance measurements
- Remote GitHub Actions execution

---

## 6. Milestone 9: APPROVED WITH DOCUMENTED LIMITATIONS (CLOSED)

### Delivered Scope
- Root `.dockerignore` and `.env` exclusion from Git and Docker build contexts.
- Hardened multi-stage Dockerfiles (`infrastructure/docker/Dockerfile.backend`, `Dockerfile.worker`, `Dockerfile.frontend`).
- Nginx SPA fallback, `/api/` reverse proxy, `/socket.io/` WebSocket proxy, security-header inheritance fixes (`location = /index.html`, `location /assets/`, `proxy_hide_header` on `/api/`), and cache policy (`infrastructure/docker/nginx.conf`).
- Synchronized `docker-compose.yml` and `infrastructure/docker-compose.yml` with fail-fast `${JWT_SECRET:?...}` and `${JWT_REFRESH_SECRET:?...}` across `backend` and `worker`.
- `.env.example`, `backend/.env.example`, and `frontend/.env.example` templates with secret-generation instructions, plus production secret-validation unit tests in `backend/tests/unit/env.config.test.ts`.
- Explicit `--env-file .env` loading in root `package.json` `docker:*` scripts and updated `README.md` deployment guide.

### Locally Executed Verification (Reported in M9 Completion Report)
*(Executed locally without modifying application source logic during the final configuration fixes; static checks and in-memory tests do not substitute for live Docker runtime checks.)*

| Check / Suite | Scope | Exit Code | Result |
| :--- | :--- | :---: | :--- |
| `npm test --workspace=@taskflow/shared` | Shared enums, FSM transitions, RBAC hierarchy | `0` | 1 suite, **7 tests passed** |
| `npm test --workspace=backend` | Unit, Supertest integration, E2E, reliability, security, production env tests (`MongoMemoryReplSet` / `MiniRedisServer`) | `0` | 28 suites, **235 tests passed** |
| `npm test --workspace=@taskflow/frontend` | Auth/RBAC, Job/DLQ client, Socket realtime, workflow audit | `0` | 4 suites, **28 tests passed** |
| **Monorepo Test Total** | All 3 workspaces combined | `0` | **33 suites, 270 tests passed** |
| `npm run lint` | Monorepo ESLint (`shared`, `backend`, `frontend`) | `0` | 0 errors, 0 warnings |
| `npm run typecheck` | Monorepo TypeScript (`tsc --noEmit` / `tsc -b --noEmit`) | `0` | 0 errors |
| `npm run build` | Monorepo production builds (`tsc` + `vite build`) | `0` | Clean build |
| Secret Exclusion Checks | `git ls-files .env backend/.env frontend/.env` & `.dockerignore` inspection | `0` | `.env` excluded from Git and Docker contexts |

### Preserved Limitations (`NOT VERIFIED`)
- Actual Docker image builds and container startup (`docker compose up --build`).
- `docker compose config` validation on a Docker-enabled host.
- Nginx runtime API and Socket.io proxy behavior.
- Scaling to four worker containers (`docker compose up --scale worker=4 -d`).
- MongoDB and Redis volume persistence across container recreation (`mongo_data`, `redis_data`).
- All six deferred Milestone 8 infrastructure/browser/load verification items listed above.

---

## 7. Milestone 10 Verification Strategy (PHASE 10.1 STATIC PASS / DOCKER RUNTIME NOT VERIFIED; PHASES 10.2–10.7 NOT STARTED)

Milestone 10 (**Production Deployment, End-to-End Validation & Operational Reliability**) transitions TaskFlow verification from in-memory test doubles (`MongoMemoryReplSet`, `MiniRedisServer`, mocked `BullJob`, and mocked Jest frontend tests) to full containerized and browser-verified execution. In Phase 10.1 local checks, static configuration inspection, `env.config.test.ts` production secret validation, `.env` exclusion checks, `lint`, `typecheck`, `build`, and `33/33` test suites (`270/270` tests) recorded `PASS`, while all live Docker build, Compose, container health, and Nginx runtime checks remain `NOT VERIFIED` due to `docker` CLI unavailability on the local Windows host.

### Verification Layers & Tooling Distinction

| Verification Layer | Current Local State (`M8–M9`) | Proposed Milestone 10 Scope (`NOT VERIFIED`) | Additional Tooling / Prerequisites |
| :--- | :--- | :--- | :--- |
| **Container Build & Orchestration** | Static Dockerfile, Nginx & Compose inspection only (`docker` absent locally) | Build 3 custom images (`backend`, `worker`, `frontend`), pull upstream `mongo:7.0` & `redis:7.2-alpine`, run `docker compose config` & `up`, verify Compose health checks (`mongodb`, `redis`, `backend`, `frontend`) & worker registration, non-root `USER node`, Nginx `/api/` + `/socket.io/` + cache/security headers | Docker-enabled host / Compose v2 |
| **Distributed Workers & Recovery** | In-process `workerManager.processJob(mockBullJob)` & mocked `queueService` | Scale `--scale worker=4`, verify real Redis 7.2 BullMQ workers (at-least-once delivery; `JobModel` + embedded `executions` completion uniqueness vs. idempotent external side effects), `backend` restart, `SIGKILL` stalled-job recovery, and seeded-data verification across `mongo_data` & `redis_data` (AOF `appendfsync everysec`) | Real MongoDB 7.0 & Redis 7.2 containers |
| **Browser End-to-End (E2E)** | 4 mocked Jest unit/service suites in `frontend/src/__tests__/` (28 tests) | Single browser automation framework covering registration/login, RBAC, job submit/cancel, retry/DLQ redrive, live Socket.io updates, and reconnect recovery via Nginx | **Proposed (subject to repo check):** Playwright only (avoid redundant frameworks) |
| **HTTP & Resource Load Testing** | Custom `perf_hooks` in-process worker loop (`load-test.ts`: `18.54`–`63.32 jobs/sec`, bypassing HTTP & Redis) | Reproducible HTTP `POST /api/jobs` + multi-worker queue runs recording duration, concurrency, payload sizes, resource limits, overload behavior, HTTP status distribution (`429`/`400` vs. unexpected `5xx`), `RPS`, `JPS`, P50/P95/P99, queue backlog, `docker stats` CPU/RAM, and MongoDB `.explain('executionStats')` comparisons | **Proposed (subject to repo check):** `autocannon` (or equivalent) + `docker stats` |
| **CI/CD Pipeline** | Local `.github/workflows/ci.yml` inspected; local npm checks passed | Remote GitHub Actions run confirming lint, typecheck, tests, build, and optional Docker build/Compose validation | GitHub repository push & Actions runner access |

*All Milestone 10 verification items remain **`NOT STARTED` / `NOT VERIFIED`** pending formal Milestone 10 authorization.*
