# TaskFlow — Distributed Job Queue & Background Processing System

[![Architecture](https://img.shields.io/badge/Architecture-Modular%20Monolith%20%2B%20Distributed%20Workers-blue.svg)](#)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0+-3178C6.svg?logo=typescript&logoColor=white)](#)
[![Node.js](https://img.shields.io/badge/Node.js-20%20LTS-339933.svg?logo=nodedotjs&logoColor=white)](#)
[![Express](https://img.shields.io/badge/Express-4.x-000000.svg?logo=express&logoColor=white)](#)
[![React](https://img.shields.io/badge/React-18.x-61DAFB.svg?logo=react&logoColor=black)](#)
[![Vite](https://img.shields.io/badge/Vite-5.x-646CFF.svg?logo=vite&logoColor=white)](#)
[![TailwindCSS](https://img.shields.io/badge/TailwindCSS-3.x-38B2AC.svg?logo=tailwind-css&logoColor=white)](#)
[![MongoDB](https://img.shields.io/badge/MongoDB-7.0-47A248.svg?logo=mongodb&logoColor=white)](#)
[![Redis](https://img.shields.io/badge/Redis-7.2-DC382D.svg?logo=redis&logoColor=white)](#)
[![BullMQ](https://img.shields.io/badge/BullMQ-5.x-orange.svg)](#)
[![Socket.io](https://img.shields.io/badge/Socket.io-4.x-010101.svg?logo=socketdotio&logoColor=white)](#)
[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED.svg?logo=docker&logoColor=white)](#)

---

## 1. Executive Summary

**TaskFlow** is an enterprise-grade distributed background job processing platform designed to handle asynchronous, concurrent, and fault-tolerant workload execution at scale. Built with **Node.js, Express, TypeScript, MongoDB, Redis, BullMQ, Socket.io**, and **React**, TaskFlow provides engineers with complete observability and control over long-running background tasks, schedule-based job dispatching, automatic retry mechanisms with exponential backoff, dead-letter queue (DLQ) isolation, and real-time execution analytics.

This project demonstrates core backend and distributed system engineering fundamentals:
- **Asynchronous Task Processing & Concurrency Control** via BullMQ workers and Redis-backed state coordination.
- **Strict Data Consistency & State Synchronization** between in-memory job queues (Redis) and durable document storage (MongoDB).
- **Fault Tolerance & Poison-Pill Isolation** via exponential backoff with jitter, retry limits, and Dead-Letter Queues.
- **Idempotent Job Dispatching** using cryptographic idempotency keys to prevent duplicate execution across distributed workers.
- **Real-Time Distributed Telemetry** powered by Redis Pub/Sub adapters and WebSocket broadcasting (Socket.io).
- **Graceful Degradation & Worker Crash Recovery** using BullMQ lock-renewal heartbeats, stalled job watchdogs, and deterministic POSIX signal handling (`SIGTERM`/`SIGINT`).

---

## 2. System Architecture At A Glance

TaskFlow follows a **Modular Monolith architecture with Decoupled Worker Processes**. The API Gateway/Server and Background Workers share domain schemas, TypeScript models, and database connections while running in isolated OS processes / containers for memory and CPU fault isolation.

```mermaid
flowchart TB
    subgraph ClientLayer ["Client & Management Layer"]
        UI["React 18 + Vite SPA\n(Tailwind CSS, Recharts)"]
        ExternalClients["External REST Clients\n(Third-party / Webhooks)"]
    end

    subgraph GatewayLayer ["API & Ingestion Gateway"]
        API["Express.js HTTP Server\n(TypeScript, JWT Auth, RBAC, Rate Limiting)"]
        SocketServer["Socket.io WebSocket Server\n(Real-Time Event Dispatcher)"]
    end

    subgraph StateAndMessageBrokers ["Persistence & In-Memory Brokers"]
        RedisDB[("Redis 7.2 Cluster / Sentinel\n- BullMQ Wait/Active/Delayed Sets\n- Socket.io Redis Adapter Pub/Sub\n- Distributed Locks & Rate Limiters")]
        MongoDB[("MongoDB 7.0 Replica Set\n- User & Queue Definitions\n- Durable Job State & Execution Logs\n- Schedules & Audit Trails")]
    end

    subgraph WorkerFleet ["Distributed Worker Fleet"]
        Worker1["Worker Instance 1\n(Concurrency: N, Sandboxed Process)"]
        Worker2["Worker Instance 2\n(Concurrency: N, Sandboxed Process)"]
        WorkerM["Worker Instance M\n(Dead-Letter Queue Redrive / Watchdog)"]
    end

    UI -->|REST API Calls| API
    ExternalClients -->|REST API Calls| API
    UI <-->|WebSocket bi-directional events| SocketServer
    
    API -->|Authenticate & Validate| MongoDB
    API -->|Write Job Metadata & Audit| MongoDB
    API -->|Enqueue Job with Idempotency Key| RedisDB
    
    SocketServer <-->|Pub/Sub Synchronization| RedisDB
    
    Worker1 <-->|Atomic Pop / Lock / Progress / Complete| RedisDB
    Worker2 <-->|Atomic Pop / Lock / Progress / Complete| RedisDB
    WorkerM <-->|DLQ Monitoring & Redrive| RedisDB

    Worker1 -->|Update Execution History & Metrics| MongoDB
    Worker2 -->|Update Execution History & Metrics| MongoDB
    WorkerM -->|Record DLQ Audit Events| MongoDB
```

---

## 3. Strict Technology Stack

The TaskFlow platform is strictly constrained to high-performance, industry-standard technologies:

| Domain | Technology | Version | Purpose |
| :--- | :--- | :--- | :--- |
| **Frontend Runtime** | React.js | 18.x | Declarative UI dashboard for monitoring and management |
| **Frontend Language** | TypeScript | 5.x | Compile-time type safety across UI components and API contracts |
| **Build Tool** | Vite | 5.x | Ultra-fast HMR and optimized production bundling |
| **Styling** | Tailwind CSS | 3.x | Utility-first responsive design system |
| **Data Visualization** | Recharts | 2.x | Real-time charts for queue throughput, latency, and worker health |
| **Backend Runtime** | Node.js | 20 LTS | Non-blocking asynchronous I/O runtime |
| **Backend Framework** | Express.js | 4.x | REST API server, middleware routing, and request validation |
| **Backend Language** | TypeScript | 5.x | End-to-end typed contracts matching domain models |
| **Database** | MongoDB | 7.0 | Document database for permanent job records, users, and audit trails |
| **ODM** | Mongoose | 8.x | Schema validation, type casting, middleware hooks, and aggregations |
| **In-Memory Broker** | Redis | 7.2 | High-throughput atomic queue primitives, locks, and Pub/Sub |
| **Queue Engine** | BullMQ | 5.x | Redis-backed distributed queue manager with delayed/retry semantics |
| **Real-Time Comms** | Socket.io | 4.x | Low-latency WebSockets with fallback and Redis Pub/Sub adapter |
| **Security & Auth** | JWT + bcrypt | - | Stateless bearer authentication and cryptographic password hashing |
| **Unit & Integration Test** | Jest + Supertest | 29.x | Comprehensive test suite for APIs, workers, and race conditions |
| **Containerization** | Docker & Compose | - | Reproducible multi-service deployment orchestrator |

> **Strict Non-Scope:** No Java, Spring Boot, Python, PostgreSQL, Kafka, or unnecessary external dependencies are used.

---

## 4. Key Architectural Features

1. **Atomic State Transitions**: Redis Lua scripts guarantee that a job is acquired by exactly one worker instance without race conditions.
2. **Dual-Layer Persistence**: Redis handles high-frequency in-flight queue operations; MongoDB guarantees durable audit trails, historical execution analytics, and transactional records.
3. **Strict Idempotency**: Cryptographic hashes of client-supplied or payload-derived tokens prevent duplicate job ingestion and execution.
4. **Resilient Retry Mechanism**: Configurable exponential backoff with randomized jitter prevents thundering herd problems on downstream services.
5. **Dead-Letter Queue (DLQ)**: Jobs failing after maximum retry thresholds are automatically transitioned to a quarantined DLQ for manual triage and replay.
6. **Worker Crash Watchdogs & Stalled Job Detection**: BullMQ lock-renewal heartbeats detect ungraceful worker terminations, re-queueing abandoned jobs automatically.
7. **Role-Based Access Control (RBAC)**: Fine-grained permissions (`admin`, `developer`, `viewer`) controlling queue operations and system administration.
8. **Real-Time Telemetry**: Immediate UI updates via Socket.io rooms segregated by user tenancy and job identifiers.

---

## 5. Comprehensive Documentation Index

All architectural specifications, designs, schemas, and roadmaps are split into dedicated, exhaustive specifications:

| Document | Purpose |
| :--- | :--- |
| [**ARCHITECTURE.md**](./ARCHITECTURE.md) | In-depth modular monolith topology, 10 core architectural modules, component boundaries, and event flow diagrams. |
| [**SYSTEM_DESIGN.md**](./SYSTEM_DESIGN.md) | Distributed systems deep-dive: atomic processing, concurrency, idempotency, failure modes, heartbeat watchdogs, and graceful shutdowns. |
| [**DATABASE_SCHEMA.md**](./DATABASE_SCHEMA.md) | Full Mongoose schemas, TypeScript interfaces, indices, validation rules, and the Redis-vs-MongoDB state segregation matrix. |
| [**API_DOCUMENTATION.md**](./API_DOCUMENTATION.md) | Complete OpenAPI-style REST endpoints, request/response payloads, validation rules, RBAC policies, and RFC 7807 error codes. |
| [**DEVELOPMENT_ROADMAP.md**](./DEVELOPMENT_ROADMAP.md) | 10 phased development milestones (Milestones 1–9 closed; Milestone 10 proposed/not started), deliverables, and acceptance checklists. |
| [**TESTING_STRATEGY.md**](./TESTING_STRATEGY.md) | Comprehensive test pyramid: Unit, Integration, Concurrency & Race Condition, Chaos/Crash, and Performance testing plans. |

---

## 6. Project Directory Layout (Planned Monorepo)

```text
TaskFlow/
├── .dockerignore                     # Excludes node_modules, dist, .env secrets from images
├── .env.example                      # Production Docker Compose env template (root)
├── docker-compose.yml                # Root multi-service orchestration (mongodb, redis, backend, worker, frontend)
├── infrastructure/                   # Container definitions and Nginx reverse proxy
│   ├── docker-compose.yml            # Mirrors root orchestration for npm docker:* scripts
│   └── docker/
│       ├── Dockerfile.backend        # Multi-stage Node 20 Alpine image for Express API
│       ├── Dockerfile.worker         # Multi-stage Node 20 Alpine image for BullMQ workers
│       ├── Dockerfile.frontend       # Multi-stage Vite SPA build + Nginx runner
│       └── nginx.conf                # SPA routing + /api/ & /socket.io/ WebSocket proxy
├── backend/                          # Backend source code (Modular Monolith)
│   ├── package.json
│   ├── tsconfig.json
│   └── src/
│       ├── config/                   # Env validation, DB, Redis, and Queue configs
│       ├── core/                     # Shared cross-cutting concerns (errors, logger, events)
│       ├── models/                   # Mongoose schemas & TypeScript interfaces
│       ├── modules/                  # Feature modules (Auth, Jobs, Queues, Workers, Analytics)
│       │   ├── auth/                 # JWT, bcrypt, RBAC guards
│       │   ├── jobs/                 # Ingestion, validation, BullMQ publisher
│       │   ├── queues/               # Queue config, pause/resume, concurrency rules
│       │   ├── workers/              # Worker registration & cluster monitoring
│       │   ├── schedules/            # Cron & repeatable job dispatchers
│       │   └── analytics/            # Aggregation pipelines & performance queries
│       ├── sockets/                  # Socket.io setup, Redis adapter, room management
│       ├── server.ts                 # Express HTTP server entrypoint
│       └── worker-entry.ts           # Standalone worker cluster process entrypoint
├── frontend/                         # Frontend React SPA
│   ├── package.json
│   ├── tsconfig.json
│   ├── vite.config.ts
│   ├── tailwind.config.js
│   └── src/
│       ├── assets/                   # Static assets & icons
│       ├── components/               # Reusable UI component library (atomic design)
│       ├── context/                  # AuthContext, SocketContext, ThemeContext
│       ├── hooks/                    # Custom React hooks (useSocket, useJobs, useMetrics)
│       ├── layouts/                  # AppLayout, DashboardLayout, AuthLayout
│       ├── pages/                    # 10 Dashboard & Authentication pages
│       ├── services/                 # Axios HTTP client & API service wrappers
│       ├── types/                    # Shared frontend TypeScript interfaces
│       ├── App.tsx                   # Route definitions & top-level providers
│       └── main.tsx                  # Client bootstrapping
└── README.md                         # Project overview and index
```

---

## 7. Current Project Status

- **Phase**: **Milestone 10 — Production Deployment, End-to-End Validation & Operational Reliability (Verified via GitHub Actions Run #24 `50753802384` on commit `5049fdc`)**
- **Verification Summary**:
  - Full TypeScript monorepo typecheck (`npm run typecheck`), ESLint (`npm run lint`), and production build (`npm run build`) across `@taskflow/shared`, `@taskflow/backend`, and `@taskflow/frontend`: **0 errors**.
  - Automated Jest test suites (local `MongoMemoryReplSet` / `MiniRedisServer` on Windows, and real Redis 7.2 + MongoDB 7.0 service containers in CI): **35 suites, 286 tests passed, 0 failed** (`7` shared + `251` backend across `30` suites + `28` frontend across `4` suites).
  - GitHub Actions 9-job Docker & E2E verification (`ubuntu-latest`, Run #24 `50753802384`): **9/9 jobs passed**, covering `M10.1` Docker Compose build/startup/Nginx proxy/health checks, `M10.2` `--scale worker=4` distributed processing (`scripts/verify-m10-2-workers.mjs`), `M10.3` `SIGKILL` recovery & volume persistence (`scripts/verify-m10-3-recovery.mjs`), `M10.4` Chromium Playwright E2E (`e2e/m10-4-browser.spec.ts`), and `M10.5` HTTP load, scaling & MongoDB `.explain("executionStats")` verification (`scripts/verify-m10-5-load.mjs`).

---

## 8. Local Setup & Execution Guide

### Prerequisites
- Node.js 20 LTS
- MongoDB 7.0+ (running locally or in Docker)
- Redis 7.2+ (running locally or in Docker)

### Installation
```bash
# Clone the repository
git clone https://github.com/your-username/taskflow.git
cd taskflow

# Install monorepo dependencies across all workspaces
npm install
```

### Environment Configuration
Copy `.env.example` in `backend` and `frontend`:
```bash
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
```

### Development Scripts
```bash
# 1. Run Shared Package Build
npm run build --workspace=@taskflow/shared

# 2. Start Express API Backend (Port 5000)
npm run dev --workspace=@taskflow/backend

# 3. Start Standalone Background Worker Process
npm run dev:worker --workspace=@taskflow/backend

# 4. Start React Frontend Dashboard (Port 5173)
npm run dev --workspace=@taskflow/frontend
```

### Running Test Suites & Quality Verification
```bash
# Run complete automated test suite across monorepo workspaces
npm test --workspace=@taskflow/shared
npm test --workspace=backend
npm test --workspace=@taskflow/frontend

# Measure backend code coverage
npm run test:coverage --workspace=backend

# Run reproducible queue & worker load benchmark (in-process vs. real Docker stack)
npm run benchmark:load --workspace=backend
npm run test:load:docker

# Run Playwright Chromium browser E2E tests against live Compose stack (http://localhost)
npm run test:e2e:browser

# Run strict TypeScript typechecking across all 3 workspaces
npm run typecheck

# Run ESLint across codebases
npm run lint

# Compile production bundles
npm run build
```

### Continuous Integration (GitHub Actions)
- Configured in [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) on pushes and pull requests to `main` and `develop`:
  - `lint-and-typecheck`: Runs `npm run lint` and `npm run typecheck`.
  - `test-shared-and-frontend`: Runs `@taskflow/shared` and `@taskflow/frontend` Jest suites.
  - `test-backend`: Provisions `redis:7.2-alpine` and `mongo:7.0` service containers and executes `npm test --workspace=backend`.
  - `docker-runtime-verification`: Builds images, validates both Compose files, tests Nginx proxies/headers and `USER node`.
  - `m10-2-worker-verification`, `m10-3-recovery-verification`, `m10-4-browser-e2e`, `m10-5-load-verification`: Execute live Docker Compose worker scaling, crash/persistence recovery, Chromium E2E, and HTTP/MongoDB benchmarks.
  - `build-production`: Verifies `npm run build` across all workspaces after all quality checks pass.

---

## 9. Production Deployment & Container Operations Guide

### 9.1 Required Secret Configuration (Fail-Fast)
Both `backend` and `worker` enforce `NODE_ENV=production` secret validation in [`backend/src/config/env.config.ts`](./backend/src/config/env.config.ts). Compose will fail fast if `JWT_SECRET` or `JWT_REFRESH_SECRET` is unset, and Node services will exit if either secret is under **32 characters** or uses development defaults.

1. Copy the root environment template:
   ```bash
   cp .env.example .env
   ```
2. Generate two distinct 32+ character cryptographic secrets and paste them into `.env`:
   ```bash
   # Linux / macOS / Git Bash
   openssl rand -hex 32

   # Cross-platform Node.js
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
3. Never commit `.env` (already excluded by `.gitignore` and `.dockerignore`).

### 9.2 Single-Command Startup & Worker Scaling
```bash
# Build images and start mongodb, redis, backend, worker, and frontend (reads root .env)
docker compose up --build -d

# Or using the infrastructure Compose file / npm scripts with explicit root .env
docker compose --env-file .env -f infrastructure/docker-compose.yml up --build -d
npm run docker:up

# Dynamically scale background BullMQ workers horizontally (e.g., 4 replicas)
docker compose up --scale worker=4 -d

# Inspect container health and service logs
docker compose ps
docker compose logs -f backend worker
```

### 9.3 Health Endpoints & Reverse Proxy Routing
- **Frontend SPA (Nginx):** `http://localhost/` (port `80`, proxies `/api/*` and WebSocket `/socket.io/*` to `backend:5000`).
- **API Liveness:** `GET http://localhost/api/health` (or `http://localhost:5000/api/health`).
- **API Readiness (MongoDB + Redis):** `GET http://localhost/api/health/ready`.

### 9.4 Data Persistence & Safe Shutdown
- MongoDB data persists in named volume `mongo_data` (`/data/db`) and Redis AOF state persists in `redis_data` (`/data`).
- Stop services while **preserving** data:
  ```bash
  docker compose down
  ```
- Warning: `docker compose down -v` deletes persistent volumes and wipes all queued/stored data.

### 9.5 Production Deployment Notes & Security Caveats
- Docker runtime checks (`M10.1`–`M10.5`) passed on GitHub Actions `ubuntu-latest` (Run #24 `50753802384`); the local Windows host remains without Docker CLI.
- Before exposing to untrusted networks, terminate TLS in front of Nginx (`80`), restrict direct host port bindings for `mongodb` (`27017`) and `redis` (`6379`) via firewall/Compose overrides, configure `REDIS_PASSWORD`, and review upstream dependency advisories via `npm audit --omit=dev` (documented in [`DEVELOPMENT_ROADMAP.md`](./DEVELOPMENT_ROADMAP.md)).
