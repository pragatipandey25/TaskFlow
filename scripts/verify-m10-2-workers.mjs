import { execFileSync } from 'node:child_process';

const BASE_URL = process.env.BASE_URL || 'http://127.0.0.1';
const COMPOSE_FILE = process.env.COMPOSE_FILE || 'docker-compose.yml';
const ENV_FILE = process.env.ENV_FILE || '.env';
const EXPECTED_WORKERS = Number(process.env.EXPECTED_WORKERS || 4);
const BATCH_SIZE = Number(process.env.CONCURRENT_BATCH_SIZE || 40);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runDocker(args) {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}

function getWorkerContainerIds() {
  const out = runDocker([
    'compose',
    '-f',
    COMPOSE_FILE,
    '--env-file',
    ENV_FILE,
    'ps',
    '-q',
    'worker',
  ]);
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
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

async function pollUntil(fn, { timeoutMs = 60000, intervalMs = 500, label = 'condition' } = {}) {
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

function buildItems(count) {
  return Array.from({ length: count }, (_, idx) => ({
    id: idx + 1,
    value: ((idx % 10) + 1) * 12.5,
    category: idx % 2 === 0 ? 'compute' : 'storage',
  }));
}

async function waitForJobsTerminal(token, jobIds, timeoutMs = 60000) {
  const terminalStatuses = new Set(['COMPLETED', 'FAILED', 'DEAD_LETTER', 'CANCELLED']);
  return pollUntil(
    async () => {
      const details = await Promise.all(
        jobIds.map((id) => apiRequest(`/api/jobs/${id}`, { token }).then((r) => r.data.data))
      );
      const pending = details.filter((j) => !terminalStatuses.has(j.status));
      if (pending.length === 0) {
        return details;
      }
      return null;
    },
    { timeoutMs, intervalMs: 500, label: `${jobIds.length} jobs reaching terminal state` }
  );
}

async function main() {
  console.log('=== TaskFlow M10.2 Distributed 4-Worker Verification ===');

  // 1. Confirm 4 running worker containers
  const workerContainers = getWorkerContainerIds();
  if (workerContainers.length !== EXPECTED_WORKERS) {
    throw new Error(
      `Expected ${EXPECTED_WORKERS} worker containers in Compose, found ${workerContainers.length}`
    );
  }
  console.log(`PASS [Containers]: ${workerContainers.length} worker containers running.`);

  // 2. Register authenticated developer account
  const uniqueEmail = `m10_2_${Date.now()}@taskflow.dev`;
  const reg = await apiRequest('/api/auth/register', {
    method: 'POST',
    body: {
      name: 'M10.2 Verifier',
      email: uniqueEmail,
      password: 'M10_2_Verify!Pass1',
    },
  });
  const token = reg.data.data.tokens.accessToken;

  // 3. Verify 4 distinct healthy workers via API telemetry
  const healthyWorkers = await pollUntil(
    async () => {
      const res = await apiRequest('/api/workers', { token });
      const workers = res.data.data || [];
      const healthy = workers.filter((w) => w.status === 'healthy');
      const uniqueIds = new Set(healthy.map((w) => w.workerId));
      if (healthy.length === EXPECTED_WORKERS && uniqueIds.size === EXPECTED_WORKERS) {
        return healthy;
      }
      return null;
    },
    { timeoutMs: 30000, intervalMs: 1000, label: '4 distinct healthy workers' }
  );
  console.log(
    `PASS [Telemetry]: 4 distinct healthy workers registered:`,
    healthyWorkers.map((w) => `${w.workerId} (conc=${w.concurrency})`)
  );

  // 4. Concurrent batch submission + multi-worker distribution + zero duplicate completion
  const items300 = buildItems(300);
  const batch1Subs = await Promise.all(
    Array.from({ length: BATCH_SIZE }, (_, i) =>
      apiRequest('/api/jobs', {
        method: 'POST',
        token,
        body: {
          name: `M10.2 Concurrent Job ${i + 1}`,
          type: 'DATA_PROCESSING',
          payload: { items: items300, operation: 'aggregate' },
          priority: 5,
          maxAttempts: 3,
        },
      })
    )
  );
  const batch1Ids = batch1Subs.map((r) => r.data.data.jobId);
  const batch1Jobs = await waitForJobsTerminal(token, batch1Ids, 60000);

  const workerDistribution = {};
  for (const job of batch1Jobs) {
    if (job.status !== 'COMPLETED') {
      throw new Error(`Batch 1 job ${job.jobId} ended with status ${job.status}`);
    }
    if (job.attemptsMade !== 1 || !Array.isArray(job.executions) || job.executions.length !== 1) {
      throw new Error(
        `Batch 1 job ${job.jobId} had duplicate/unexpected attempts: attemptsMade=${job.attemptsMade}, executions=${job.executions?.length}`
      );
    }
    if (job.executions[0].status !== 'COMPLETED') {
      throw new Error(`Batch 1 job ${job.jobId} execution status was ${job.executions[0].status}`);
    }
    const wId = job.executions[0].workerId;
    workerDistribution[wId] = (workerDistribution[wId] || 0) + 1;
  }

  const distinctWorkerExecutions = Object.keys(workerDistribution).length;
  if (distinctWorkerExecutions < 2) {
    throw new Error(
      `Expected jobs to distribute across multiple workers (>= 2), saw only ${distinctWorkerExecutions}: ${JSON.stringify(workerDistribution)}`
    );
  }
  console.log(
    `PASS [Concurrent Batch]: ${batch1Jobs.length}/${BATCH_SIZE} COMPLETED (0 duplicates) across ${distinctWorkerExecutions} workers:`,
    workerDistribution
  );

  // 5. Concurrent identical Idempotency-Key burst
  const idemKey = `m10_2_idem_${Date.now()}`;
  const idemResponses = await Promise.all(
    Array.from({ length: 10 }, () =>
      apiRequest('/api/jobs', {
        method: 'POST',
        token,
        headers: { 'Idempotency-Key': idemKey },
        body: {
          name: 'M10.2 Idempotent Job',
          type: 'EMAIL_SIMULATION',
          payload: { to: 'idem@taskflow.dev', subject: 'Idempotency Check' },
        },
      })
    )
  );
  const idemJobIds = new Set(idemResponses.map((r) => r.data.data.jobId));
  if (idemJobIds.size !== 1) {
    throw new Error(`Expected 1 unique jobId for idempotent burst, got ${idemJobIds.size}`);
  }
  const [idemJobId] = Array.from(idemJobIds);
  const [idemJob] = await waitForJobsTerminal(token, [idemJobId], 30000);
  if (idemJob.status !== 'COMPLETED' || idemJob.attemptsMade !== 1 || idemJob.executions.length !== 1) {
    throw new Error(
      `Idempotent job ${idemJobId} invalid final state: status=${idemJob.status}, attempts=${idemJob.attemptsMade}`
    );
  }
  console.log(`PASS [Idempotency]: 10 concurrent requests collapsed to 1 job (${idemJobId}), 1 execution.`);

  // 6. Real BullMQ retry policy & DLQ quarantine
  // Note: EmailSimulationProcessor computes (mongoJob.attemptsMade + 1) <= failUntilAttempt,
  // so failUntilAttempt: 3 with maxAttempts: 3 fails attempts 1 & 2 and succeeds on attempt 3.
  const retrySubmit = await apiRequest('/api/jobs', {
    method: 'POST',
    token,
    body: {
      name: 'M10.2 Transient Retry Job',
      type: 'EMAIL_SIMULATION',
      payload: {
        to: 'retry-m10-2@taskflow.dev',
        shouldFail: true,
        failUntilAttempt: 3,
      },
      maxAttempts: 3,
      backoff: { type: 'exponential', delayMs: 250 },
    },
  });
  const retryJobId = retrySubmit.data.data.jobId;
  const [retryJob] = await waitForJobsTerminal(token, [retryJobId], 45000);
  const retryHistory = retryJob.executions.map((e) => e.status);
  if (
    retryJob.status !== 'COMPLETED' ||
    retryJob.attemptsMade !== 3 ||
    JSON.stringify(retryHistory) !== JSON.stringify(['FAILED', 'FAILED', 'COMPLETED'])
  ) {
    throw new Error(
      `Retry job ${retryJobId} mismatch: status=${retryJob.status}, attempts=${retryJob.attemptsMade}, history=${JSON.stringify(retryHistory)}`
    );
  }
  console.log(`PASS [BullMQ Retry]: ${retryJobId} succeeded on attempt 3 with history ${JSON.stringify(retryHistory)}.`);

  const dlqSubmit = await apiRequest('/api/jobs', {
    method: 'POST',
    token,
    body: {
      name: 'M10.2 DLQ Exhaustion Job',
      type: 'EMAIL_SIMULATION',
      payload: {
        to: 'dlq-m10-2@taskflow.dev',
        shouldFail: true,
        failUntilAttempt: 99,
      },
      maxAttempts: 2,
      backoff: { type: 'fixed', delayMs: 200 },
    },
  });
  const dlqJobId = dlqSubmit.data.data.jobId;
  const [dlqJob] = await waitForJobsTerminal(token, [dlqJobId], 45000);
  const dlqHistory = dlqJob.executions.map((e) => e.status);
  if (
    dlqJob.status !== 'DEAD_LETTER' ||
    dlqJob.attemptsMade !== 2 ||
    JSON.stringify(dlqHistory) !== JSON.stringify(['FAILED', 'FAILED'])
  ) {
    throw new Error(
      `DLQ job ${dlqJobId} mismatch: status=${dlqJob.status}, attempts=${dlqJob.attemptsMade}, history=${JSON.stringify(dlqHistory)}`
    );
  }
  const dlqStats = await apiRequest('/api/jobs/dlq/stats', { token });
  if ((dlqStats.data.data?.totalDeadLetters || 0) < 1) {
    throw new Error(`Expected totalDeadLetters >= 1, got ${JSON.stringify(dlqStats.data)}`);
  }
  console.log(
    `PASS [BullMQ DLQ]: ${dlqJobId} quarantined to DEAD_LETTER (${JSON.stringify(dlqHistory)}), DLQ stats:`,
    dlqStats.data.data
  );

  // 7. Stop 1 worker container mid-batch and verify queue continuity on remaining 3 workers
  const items400 = buildItems(400);
  const batch2Promise = Promise.all(
    Array.from({ length: BATCH_SIZE }, (_, i) =>
      apiRequest('/api/jobs', {
        method: 'POST',
        token,
        body: {
          name: `M10.2 Failover Job ${i + 1}`,
          type: 'DATA_PROCESSING',
          payload: { items: items400, operation: 'aggregate' },
          priority: 5,
          maxAttempts: 3,
        },
      })
    )
  );

  // Stop 1 worker container while batch 2 is being ingested/processed
  const victimContainerId = workerContainers[0];
  await sleep(150);
  runDocker(['stop', victimContainerId]);
  console.log(`Stopped 1 worker container (${victimContainerId.slice(0, 12)}) during active batch.`);

  const batch2Subs = await batch2Promise;
  const batch2Ids = batch2Subs.map((r) => r.data.data.jobId);
  const batch2Jobs = await waitForJobsTerminal(token, batch2Ids, 60000);

  const failoverDistribution = {};
  for (const job of batch2Jobs) {
    if (job.status !== 'COMPLETED' || job.attemptsMade !== 1 || job.executions.length !== 1) {
      throw new Error(
        `Failover batch job ${job.jobId} invalid state: status=${job.status}, attempts=${job.attemptsMade}, execs=${job.executions?.length}`
      );
    }
    const wId = job.executions[0].workerId;
    failoverDistribution[wId] = (failoverDistribution[wId] || 0) + 1;
  }

  const workerFleetAfterStop = await pollUntil(
    async () => {
      const res = await apiRequest('/api/workers', { token });
      const workers = res.data.data || [];
      const healthy = workers.filter((w) => w.status === 'healthy');
      const dead = workers.filter((w) => w.status === 'dead');
      if (healthy.length === EXPECTED_WORKERS - 1 && dead.length >= 1) {
        return { healthy: healthy.length, dead: dead.length };
      }
      return null;
    },
    { timeoutMs: 25000, intervalMs: 1000, label: '3 healthy and 1 dead worker after stop' }
  );

  // Submit 10 additional jobs after worker stop to prove surviving 3 workers keep draining queue
  const postStopSubs = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      apiRequest('/api/jobs', {
        method: 'POST',
        token,
        body: {
          name: `M10.2 Post-Stop Job ${i + 1}`,
          type: 'EMAIL_SIMULATION',
          payload: { to: `poststop${i}@taskflow.dev` },
        },
      })
    )
  );
  const postStopJobs = await waitForJobsTerminal(
    token,
    postStopSubs.map((r) => r.data.data.jobId),
    30000
  );
  for (const job of postStopJobs) {
    if (job.status !== 'COMPLETED' || job.attemptsMade !== 1 || job.executions.length !== 1) {
      throw new Error(`Post-stop job ${job.jobId} failed continuity check: status=${job.status}`);
    }
  }

  console.log(
    `PASS [Worker Stop Continuity]: ${batch2Jobs.length}/${BATCH_SIZE} failover + ${postStopJobs.length}/10 post-stop jobs COMPLETED after stopping 1 worker. Fleet:`,
    workerFleetAfterStop,
    'Distribution:',
    failoverDistribution
  );

  console.log('=== M10.2 Distributed 4-Worker Verification PASSED ===');
}

main().catch((err) => {
  console.error('M10.2 Verification FAILED:', err);
  process.exit(1);
});
