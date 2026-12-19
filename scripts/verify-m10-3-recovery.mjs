import { execFileSync } from 'node:child_process';
import { io } from 'socket.io-client';

const BASE_URL = process.env.BASE_URL || 'http://127.0.0.1';
const COMPOSE_FILE = process.env.COMPOSE_FILE || 'docker-compose.yml';
const ENV_FILE = process.env.ENV_FILE || '.env';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runDocker(args) {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}

function runCompose(args) {
  return runDocker(['compose', '-f', COMPOSE_FILE, '--env-file', ENV_FILE, ...args]);
}

function getWorkerContainers() {
  const idsOut = runCompose(['ps', '-q', 'worker']);
  const ids = idsOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (ids.length === 0) return [];

  const inspected = runDocker(['inspect', '--format', '{{.Id}}|{{.Config.Hostname}}', ...ids]);
  return inspected
    .split(/\r?\n/)
    .map((line) => {
      const [id, hostname] = line.trim().split('|');
      return id && hostname ? { id, hostname } : null;
    })
    .filter(Boolean);
}

async function apiRequest(path, { method = 'GET', token, body, headers = {}, allowStatuses } = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }

  const allowed = allowStatuses || [200, 201];
  if (!allowed.includes(res.status)) {
    throw new Error(`HTTP ${res.status} on ${method} ${path}: ${JSON.stringify(json)}`);
  }

  return { status: res.status, data: json };
}

async function pollUntil(fn, { timeoutMs = 60000, intervalMs = 300, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `Timed out waiting for ${label} after ${timeoutMs}ms${lastError ? `: ${lastError.message}` : ''}`
  );
}

async function waitForReadiness(expectedStatus, timeoutMs = 60000) {
  return pollUntil(
    async () => {
      const { data } = await apiRequest('/api/health/ready', { allowStatuses: [200, 503] });
      if (data?.data?.status === expectedStatus) {
        return data.data;
      }
      return null;
    },
    { timeoutMs, intervalMs: 500, label: `readiness '${expectedStatus}'` }
  );
}

async function waitForJobTerminal(token, jobId, timeoutMs = 60000) {
  const terminal = new Set(['COMPLETED', 'FAILED', 'DEAD_LETTER', 'CANCELLED']);
  return pollUntil(
    async () => {
      const { data } = await apiRequest(`/api/jobs/${jobId}`, { token });
      const job = data.data;
      if (terminal.has(job.status)) {
        return job;
      }
      return null;
    },
    { timeoutMs, intervalMs: 400, label: `job '${jobId}' reaching terminal state` }
  );
}

function emitCiAnnotation(level, title, message) {
  if (process.env.GITHUB_ACTIONS === 'true') {
    const clean = String(message).replace(/[\r\n]+/g, ' ').slice(0, 1000);
    console.log(`::${level} title=${title}::${clean}`);
  }
}

async function runScenario(name, fn) {
  const startedAt = Date.now();
  const context = { jobIds: [], diagnostics: [] };
  console.log(`\n[START] ${name}`);
  try {
    const result = await fn(context);
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
    console.log(`[PASS] ${name} (${elapsedSec}s)`);
    emitCiAnnotation('notice', `M10.3 PASS: ${name}`, `Completed in ${elapsedSec}s | jobs=${JSON.stringify(context.jobIds)}`);
    return result;
  } catch (err) {
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(
      `[FAIL] ${name} failed after ${elapsedSec}s | trackedJobIds=${JSON.stringify(context.jobIds)} | diag=${JSON.stringify(context.diagnostics)}`
    );
    emitCiAnnotation(
      'error',
      `M10.3 FAIL: ${name}`,
      `${errMsg} | elapsed=${elapsedSec}s | jobs=${JSON.stringify(context.jobIds)} | diag=${JSON.stringify(context.diagnostics)}`
    );
    throw err;
  }
}

async function main() {
  console.log('=== TaskFlow M10.3 Failure Recovery & Persistence Verification ===');

  // 0. Baseline readiness, multi-worker fleet, and Redis AOF persistence config
  const { dev1Email, dev1Password, token1, token2 } = await runScenario(
    'Baseline Readiness, Redis AOF & Worker Registration',
    async () => {
      const baselineWorkers = getWorkerContainers();
      if (baselineWorkers.length < 2) {
        throw new Error(`Expected >= 2 worker containers, found ${baselineWorkers.length}`);
      }
      const baselineReady = await waitForReadiness('healthy', 30000);
      console.log(
        `PASS [Baseline]: Readiness=${baselineReady.status} (mongo=${baselineReady.dependencies.mongodb.status}, redis=${baselineReady.dependencies.redis.status}), workers=${baselineWorkers.length}`
      );

      const redisPersistenceCfg = runCompose([
        'exec',
        '-T',
        'redis',
        'redis-cli',
        'CONFIG',
        'GET',
        'appendonly',
        'appendfsync',
      ]);
      if (!/appendonly\s+yes/i.test(redisPersistenceCfg) || !/appendfsync\s+everysec/i.test(redisPersistenceCfg)) {
        throw new Error(`Unexpected Redis persistence configuration:\n${redisPersistenceCfg}`);
      }
      console.log(`PASS [Redis AOF Config]: ${redisPersistenceCfg.replace(/\r?\n/g, ' ')}`);

      // Register Developer 1 and Developer 2 for testing & RBAC ownership verification
      const ts = Date.now();
      const email1 = `m10_3_dev1_${ts}@taskflow.dev`;
      const password1 = 'M10_3_SecurePass!123';
      const reg1 = await apiRequest('/api/auth/register', {
        method: 'POST',
        body: {
          name: 'M10.3 Primary Developer',
          email: email1,
          password: password1,
          role: 'developer',
        },
      });

      const reg2 = await apiRequest('/api/auth/register', {
        method: 'POST',
        body: {
          name: 'M10.3 Secondary Developer',
          email: `m10_3_dev2_${ts}@taskflow.dev`,
          password: password1,
          role: 'developer',
        },
      });

      const runningHostnames = new Set(baselineWorkers.map((w) => w.hostname));
      const healthyWorkers = await pollUntil(
        async () => {
          const { data } = await apiRequest('/api/workers', { token: reg1.data.data.tokens.accessToken });
          const active = (data.data || []).filter(
            (w) => w.status === 'healthy' && runningHostnames.has(w.hostname)
          );
          const uniqueWorkerIds = new Set(active.map((w) => w.workerId));
          return uniqueWorkerIds.size >= 2 ? active : null;
        },
        { timeoutMs: 30000, intervalMs: 500, label: '2 healthy workers registered in /api/workers' }
      );
      console.log(
        `PASS [Workers Registered]: ${healthyWorkers.map((w) => `${w.workerId}@${w.hostname}`).join(', ')}`
      );

      return {
        dev1Email: email1,
        dev1Password: password1,
        token1: reg1.data.data.tokens.accessToken,
        token2: reg2.data.data.tokens.accessToken,
      };
    }
  );

  // =========================================================================
  // SCENARIO 1: API Restart During Queued/Delayed & Active Jobs + Socket Reconnect
  // =========================================================================
  await runScenario('Scenario 1: API Restart & Socket.io Reconnection', async (ctx) => {
    const socket = io(BASE_URL, {
      auth: { token: token1 },
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 300,
      reconnectionDelayMax: 1000,
    });

    let connectCount = 0;
    let disconnectCount = 0;
    const socketCompletedIds = new Set();

    socket.on('connect', () => {
      connectCount += 1;
      ctx.diagnostics.push(`socket:connect#${connectCount}`);
    });
    socket.on('disconnect', (reason) => {
      disconnectCount += 1;
      ctx.diagnostics.push(`socket:disconnect#${disconnectCount}:${reason}`);
    });
    socket.on('connect_error', (err) => {
      ctx.diagnostics.push(`socket:connect_error:${err?.message || String(err)}`);
    });
    socket.on('job:completed', (env) => {
      const id = env?.data?.jobId;
      if (id) socketCompletedIds.add(id);
    });

    try {
      await pollUntil(() => connectCount >= 1, { timeoutMs: 15000, label: 'initial Socket.io connection' });

      const delayedSubmit = await apiRequest('/api/jobs', {
        method: 'POST',
        token: token1,
        body: {
          name: 'M10.3 API Restart Delayed Job',
          type: 'EMAIL_SIMULATION',
          payload: { to: 'delayed-api-restart@taskflow.dev', subject: 'Delayed Survival' },
          delayMs: 5000,
          maxAttempts: 3,
        },
      });
      const delayedJobId = delayedSubmit.data.data.jobId;
      ctx.jobIds.push(delayedJobId);

      const activeSubmit = await apiRequest('/api/jobs', {
        method: 'POST',
        token: token1,
        body: {
          name: 'M10.3 API Restart Active Job',
          type: 'EMAIL_SIMULATION',
          payload: {
            to: 'active-api-restart@taskflow.dev',
            subject: 'Processing During API Restart',
            simulateDelayMs: 4500,
          },
          maxAttempts: 3,
        },
      });
      const activeApiJobId = activeSubmit.data.data.jobId;
      ctx.jobIds.push(activeApiJobId);

      await pollUntil(
        async () => {
          const { data } = await apiRequest(`/api/jobs/${activeApiJobId}`, { token: token1 });
          return data.data.status === 'PROCESSING' ? data.data : null;
        },
        { timeoutMs: 20000, intervalMs: 150, label: `job '${activeApiJobId}' entering PROCESSING` }
      );

      console.log(`Restarting backend while ${delayedJobId} is DELAYED and ${activeApiJobId} is PROCESSING...`);
      runCompose(['restart', 'backend']);

      await waitForReadiness('healthy', 45000);
      await pollUntil(() => disconnectCount >= 1 && connectCount >= 2, {
        timeoutMs: 30000,
        intervalMs: 300,
        label: 'Socket.io automatic reconnection after API restart',
      });

      const delayedDone = await waitForJobTerminal(token1, delayedJobId, 45000);
      const activeApiDone = await waitForJobTerminal(token1, activeApiJobId, 45000);
      if (delayedDone.status !== 'COMPLETED' || activeApiDone.status !== 'COMPLETED') {
        throw new Error(
          `API restart continuity failed: delayed=${delayedDone.status}, active=${activeApiDone.status}`
        );
      }
      console.log(
        `PASS [API Restart]: delayedJob=${delayedJobId} -> ${delayedDone.status}, activeJob=${activeApiJobId} -> ${activeApiDone.status}, socketReconnects=${connectCount - 1}`
      );
    } finally {
      socket.disconnect();
    }
  });

  // =========================================================================
  // SCENARIO 2: Abrupt Worker SIGKILL During Active Processing & Stalled Recovery
  // =========================================================================
  const sigkillJobId = await runScenario('Scenario 2: Worker SIGKILL & Stalled-Job Recovery', async (ctx) => {
    const sigkillSubmit = await apiRequest('/api/jobs', {
      method: 'POST',
      token: token1,
      body: {
        name: 'M10.3 Worker SIGKILL Stalled Recovery Job',
        type: 'EMAIL_SIMULATION',
        payload: {
          to: 'sigkill-recovery@taskflow.dev',
          subject: 'Crash Mid-Flight',
          simulateDelayMs: 6000,
        },
        maxAttempts: 3,
      },
    });
    const jobId = sigkillSubmit.data.data.jobId;
    ctx.jobIds.push(jobId);

    const processingSnapshot = await pollUntil(
      async () => {
        const { data } = await apiRequest(`/api/jobs/${jobId}`, { token: token1 });
        if (data.data.status === 'PROCESSING' && data.data.lockedBy) {
          return data.data;
        }
        return null;
      },
      { timeoutMs: 20000, intervalMs: 150, label: `job '${jobId}' locked by a worker` }
    );

    const crashedWorkerId = processingSnapshot.lockedBy;
    const workersList = (await apiRequest('/api/workers', { token: token1 })).data.data;
    const crashedWorkerMeta = workersList.find((w) => w.workerId === crashedWorkerId);
    if (!crashedWorkerMeta) {
      throw new Error(`Could not find worker '${crashedWorkerId}' in /api/workers`);
    }

    const currentContainers = getWorkerContainers();
    const targetContainer = currentContainers.find((c) => c.hostname === crashedWorkerMeta.hostname);
    if (!targetContainer) {
      throw new Error(
        `Could not match hostname '${crashedWorkerMeta.hostname}' to any running worker container`
      );
    }

    console.log(
      `Sending SIGKILL to container ${targetContainer.id.slice(0, 12)} (${crashedWorkerId}) holding job ${jobId}...`
    );
    runDocker(['kill', '-s', 'SIGKILL', targetContainer.id]);

    const sigkillRecovered = await waitForJobTerminal(token1, jobId, 60000);
    if (sigkillRecovered.status !== 'COMPLETED') {
      throw new Error(
        `Stalled recovery job ${jobId} expected COMPLETED, got ${sigkillRecovered.status}`
      );
    }
    if (sigkillRecovered.lockedBy === crashedWorkerId) {
      throw new Error(`Job ${jobId} still claims killed worker '${crashedWorkerId}'`);
    }
    const completedExecs = sigkillRecovered.executions.filter((e) => e.status === 'COMPLETED');
    const orphanedExecs = sigkillRecovered.executions.filter((e) => e.status === 'PROCESSING');
    if (completedExecs.length !== 1 || orphanedExecs.length !== 0 || sigkillRecovered.executions.length < 2) {
      throw new Error(
        `Invalid execution history after stalled recovery for ${jobId}: ${JSON.stringify(sigkillRecovered.executions)}`
      );
    }
    if (sigkillRecovered.executions[0].status !== 'FAILED') {
      throw new Error(
        `Expected crashed attempt 1 status FAILED, got ${sigkillRecovered.executions[0].status}`
      );
    }

    // Bring the killed container back cleanly (or confirm auto-restart) and wait for a new healthy worker
    runDocker(['start', targetContainer.id]);
    const restoredHostnames = new Set(getWorkerContainers().map((c) => c.hostname));
    await pollUntil(
      async () => {
        const { data } = await apiRequest('/api/workers', { token: token1 });
        const active = (data.data || []).filter(
          (w) =>
            w.status === 'healthy' &&
            w.workerId !== crashedWorkerId &&
            restoredHostnames.has(w.hostname)
        );
        const uniqueHostnames = new Set(active.map((w) => w.hostname));
        return uniqueHostnames.size >= 2 ? active : null;
      },
      { timeoutMs: 30000, intervalMs: 500, label: 'worker fleet restored to >=2 healthy containers' }
    );
    console.log(
      `PASS [Worker SIGKILL & Stalled Recovery]: job=${jobId}, killed=${crashedWorkerId}, recoveredBy=${sigkillRecovered.lockedBy}, executions=${sigkillRecovered.executions.map((e) => e.status).join('->')}`
    );
    return jobId;
  });

  // =========================================================================
  // SCENARIO 3: Retry Backoff & DLQ Quarantine / Ownership / Redrive
  // =========================================================================
  const dlqJobId = await runScenario('Scenario 3: Retry Backoff, DLQ Quarantine & Redrive', async (ctx) => {
    const retrySubmit = await apiRequest('/api/jobs', {
      method: 'POST',
      token: token1,
      body: {
        name: 'M10.3 Real Retry Recovery Job',
        type: 'EMAIL_SIMULATION',
        payload: {
          to: 'retry-real@taskflow.dev',
          shouldFail: true,
          failUntilAttempt: 3,
        },
        maxAttempts: 4,
        backoff: { type: 'exponential', delayMs: 250 },
      },
    });
    ctx.jobIds.push(retrySubmit.data.data.jobId);
    const retryDone = await waitForJobTerminal(token1, retrySubmit.data.data.jobId, 45000);
    if (
      retryDone.status !== 'COMPLETED' ||
      retryDone.attemptsMade !== 3 ||
      retryDone.executions.map((e) => e.status).join(',') !== 'FAILED,FAILED,COMPLETED'
    ) {
      throw new Error(`Retry verification failed: ${JSON.stringify(retryDone)}`);
    }

    const dlqSubmit = await apiRequest('/api/jobs', {
      method: 'POST',
      token: token1,
      body: {
        name: 'M10.3 Poison Pill DLQ Job',
        type: 'EMAIL_SIMULATION',
        payload: {
          to: 'poison-pill@taskflow.dev',
          shouldFail: true,
          failUntilAttempt: 99,
        },
        maxAttempts: 2,
        backoff: { type: 'fixed', delayMs: 200 },
      },
    });
    const jobId = dlqSubmit.data.data.jobId;
    ctx.jobIds.push(jobId);

    const dlqSettled = await waitForJobTerminal(token1, jobId, 45000);
    if (dlqSettled.status !== 'DEAD_LETTER' || dlqSettled.attemptsMade !== 2) {
      throw new Error(`Expected DEAD_LETTER after 2 attempts: ${JSON.stringify(dlqSettled)}`);
    }

    // Ownership check: non-owner Developer 2 cannot redrive Developer 1's DLQ job
    await apiRequest(`/api/dlq/${jobId}/redrive`, {
      method: 'POST',
      token: token2,
      allowStatuses: [403],
    });

    // Owner redrive verification: re-dispatches cleanly and finishes returning to DEAD_LETTER
    const redriveCheck = await apiRequest(`/api/dlq/${jobId}/redrive`, {
      method: 'POST',
      token: token1,
    });
    if (!['QUEUED', 'PROCESSING', 'RETRYING', 'DEAD_LETTER'].includes(redriveCheck.data.data.status)) {
      throw new Error(`Unexpected status on redrive response: ${redriveCheck.data.data.status}`);
    }
    const reQuarantined = await waitForJobTerminal(token1, jobId, 45000);
    if (reQuarantined.status !== 'DEAD_LETTER') {
      throw new Error(`Expected redriven poison-pill to return cleanly to DEAD_LETTER, got ${reQuarantined.status}`);
    }
    console.log(
      `PASS [Retry & DLQ]: retryJob=${retryDone.jobId} (attempts=3), dlqJob=${jobId} (RBAC=403 enforced, redrive re-executed & re-quarantined)`
    );
    return jobId;
  });

  // =========================================================================
  // SCENARIO 4: Graceful Worker Shutdown + Transient Redis Outage & Reconciliation
  // =========================================================================
  await runScenario('Scenario 4: Graceful Worker Shutdown & Redis Outage Reconciliation', async (ctx) => {
    console.log('Testing graceful SIGTERM worker shutdown and Redis outage outbox reconciliation...');
    runCompose(['stop', 'worker']);
    const gracefulLogs = runCompose(['logs', '--tail=60', 'worker']);
    if (
      !gracefulLogs.includes('Worker graceful shutdown complete') ||
      !gracefulLogs.includes('marked as DEAD on shutdown')
    ) {
      throw new Error('Graceful worker shutdown log markers were not observed after compose stop worker');
    }
    runCompose(['start', 'worker']);
    const restartedHostnames = new Set(getWorkerContainers().map((c) => c.hostname));
    await pollUntil(
      async () => {
        const { data } = await apiRequest('/api/workers', { token: token1 });
        const active = (data.data || []).filter(
          (w) => w.status === 'healthy' && restartedHostnames.has(w.hostname)
        );
        const uniqueHostnames = new Set(active.map((w) => w.hostname));
        return uniqueHostnames.size >= 2 ? active : null;
      },
      { timeoutMs: 30000, intervalMs: 500, label: 'workers healthy after graceful restart' }
    );

    // Stop Redis temporarily to verify degraded readiness + transactional outbox reconciliation
    runCompose(['stop', 'redis']);
    const degradedReady = await waitForReadiness('degraded', 20000);
    if (
      degradedReady.dependencies.redis.status !== 'disconnected' ||
      degradedReady.dependencies.mongodb.status !== 'connected'
    ) {
      throw new Error(`Unexpected degraded readiness payload: ${JSON.stringify(degradedReady)}`);
    }

    const outboxSubmit = await apiRequest('/api/jobs', {
      method: 'POST',
      token: token1,
      body: {
        name: 'M10.3 Redis Outage Outbox Job',
        type: 'DATA_PROCESSING',
        payload: {
          items: [
            { id: 1, value: 42, category: 'recovery' },
            { id: 2, value: 58, category: 'recovery' },
          ],
        },
      },
    });
    const outboxJob = outboxSubmit.data.data;
    ctx.jobIds.push(outboxJob.jobId);
    if (outboxJob.status !== 'PENDING') {
      throw new Error(`Expected PENDING status during Redis outage, got '${outboxJob.status}'`);
    }

    runCompose(['start', 'redis']);
    await waitForReadiness('healthy', 30000);

    // Worker periodic reconciliation runs every 30s for PENDING jobs older than 10s
    const reconciledDone = await waitForJobTerminal(token1, outboxJob.jobId, 75000);
    if (reconciledDone.status !== 'COMPLETED' || !reconciledDone.bullJobId) {
      throw new Error(`Outbox reconciliation failed: ${JSON.stringify(reconciledDone)}`);
    }
    console.log(
      `PASS [Graceful Shutdown & Redis Outage]: degraded readiness verified, outbox job ${outboxJob.jobId} reconciled from PENDING -> ${reconciledDone.status}`
    );
  });

  // =========================================================================
  // SCENARIO 5: MongoDB & Redis Named-Volume Persistence Across Container Recreation
  // =========================================================================
  await runScenario('Scenario 5: MongoDB & Redis Named-Volume Persistence', async (ctx) => {
    ctx.jobIds.push(sigkillJobId, dlqJobId);
    // Stop workers before queuing the Redis persistence test job so it remains queued inside Redis AOF
    runCompose(['stop', 'worker']);

    const redisPersistSubmit = await apiRequest('/api/jobs', {
      method: 'POST',
      token: token1,
      body: {
        name: 'M10.3 Redis Volume Persistence Job',
        type: 'REPORT_GENERATION',
        payload: { reportType: 'performance_audit', format: 'json' },
      },
    });
    const redisPersistJobId = redisPersistSubmit.data.data.jobId;
    ctx.jobIds.push(redisPersistJobId);
    if (redisPersistSubmit.data.data.status !== 'QUEUED') {
      throw new Error(
        `Expected QUEUED status before down/up persistence test, got ${redisPersistSubmit.data.data.status}`
      );
    }

    // Wait > 1s so Redis appendfsync everysec flushes the enqueued job to redis_data AOF volume
    await sleep(1500);

    console.log('Recreating Compose containers via down && up -d (preserving mongo_data & redis_data)...');
    runCompose(['down']);
    runCompose(['up', '-d', '--scale', 'worker=2', '--wait']);

    const postRecreateReady = await waitForReadiness('healthy', 60000);
    console.log(`Post-recreation readiness: ${postRecreateReady.status}`);

    // Verify MongoDB users collection survived recreation by logging in freshly
    const loginRes = await apiRequest('/api/auth/login', {
      method: 'POST',
      body: { email: dev1Email, password: dev1Password },
    });
    const postToken = loginRes.data.data.tokens.accessToken;

    // Verify MongoDB completed & DEAD_LETTER jobs survived recreation
    const persistedCompleted = (await apiRequest(`/api/jobs/${sigkillJobId}`, { token: postToken })).data.data;
    const persistedDlq = (await apiRequest(`/api/jobs/${dlqJobId}`, { token: postToken })).data.data;
    if (persistedCompleted.status !== 'COMPLETED' || persistedDlq.status !== 'DEAD_LETTER') {
      throw new Error(
        `MongoDB persistence failed after recreation: completed=${persistedCompleted.status}, dlq=${persistedDlq.status}`
      );
    }

    // Verify Redis AOF-persisted QUEUED job (which reconciliation does not re-enqueue) is consumed after restart
    const redisPersistedDone = await waitForJobTerminal(postToken, redisPersistJobId, 45000);
    if (redisPersistedDone.status !== 'COMPLETED') {
      throw new Error(
        `Redis AOF persistence failed: job ${redisPersistJobId} ended in ${redisPersistedDone.status}`
      );
    }

    console.log(
      `PASS [Named-Volume Persistence]: seeded user login succeeded; MongoDB jobs (${sigkillJobId}=COMPLETED, ${dlqJobId}=DEAD_LETTER) & Redis AOF queued job (${redisPersistJobId} -> COMPLETED) survived container recreation.`
    );
  });

  console.log('\nALL M10.3 FAILURE RECOVERY & PERSISTENCE CHECKS PASSED.');
}

main().catch((err) => {
  console.error('M10.3 verification failed:', err);
  process.exit(1);
});
