import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const BASE_URL = process.env.BASE_URL || 'http://127.0.0.1';
const COMPOSE_FILE = process.env.COMPOSE_FILE || 'docker-compose.yml';
const ENV_FILE = process.env.ENV_FILE || '.env';
const REPORT_PATH = process.env.LOAD_REPORT_PATH || 'reports/m10-5-load-report.json';
const PASSWORD = 'M10_5_LoadTest!Pass99';
const WORKER_SCALES = [1, 2, 4];
const SCALE_JOB_COUNT = Number(process.env.M10_5_SCALE_JOBS || 120);
const SCALE_HTTP_CONCURRENCY = Number(process.env.M10_5_HTTP_CONCURRENCY || 20);
const OVERLOAD_JOB_COUNT = Number(process.env.M10_5_OVERLOAD_JOBS || 240);
const OVERLOAD_HTTP_CONCURRENCY = Number(process.env.M10_5_OVERLOAD_CONCURRENCY || 40);
const READ_REQUEST_COUNT = Number(process.env.M10_5_READ_REQUESTS || 400);
const READ_CONCURRENCY = Number(process.env.M10_5_READ_CONCURRENCY || 25);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runDocker(args, options = {}) {
  try {
    return execFileSync('docker', args, { encoding: 'utf8', ...options }).trim();
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : '';
    const stdout = err?.stdout ? String(err.stdout).trim() : '';
    throw new Error(
      `docker ${args.slice(0, 5).join(' ')} failed: ${stderr || stdout || err.message}`
    );
  }
}

function runCompose(args, options = {}) {
  return runDocker(['compose', '-f', COMPOSE_FILE, '--env-file', ENV_FILE, ...args], options);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return Number(sorted[Math.max(0, Math.min(idx, sorted.length - 1))].toFixed(2));
}

function summarizeLatencies(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    minMs: sorted.length ? Number(sorted[0].toFixed(2)) : 0,
    avgMs: sorted.length ? Number((sum / sorted.length).toFixed(2)) : 0,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: sorted.length ? Number(sorted[sorted.length - 1].toFixed(2)) : 0,
  };
}

async function apiRequest(reqPath, { method = 'GET', token, body, headers = {}, allowStatuses } = {}) {
  const res = await fetch(`${BASE_URL}${reqPath}`, {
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
    throw new Error(`HTTP ${res.status} on ${method} ${reqPath}: ${JSON.stringify(json)}`);
  }

  return { status: res.status, data: json, responseBytes: Buffer.byteLength(text, 'utf8') };
}

async function pollUntil(fn, { timeoutMs = 60000, intervalMs = 400, label = 'condition' } = {}) {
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

function captureDockerStats() {
  const containerOut = runCompose(['ps', '-q']);
  const ids = containerOut
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (ids.length === 0) return [];

  const statsOut = runDocker([
    'stats',
    '--no-stream',
    '--format',
    '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.NetIO}}\t{{.PIDs}}',
    ...ids,
  ]);

  return statsOut
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [name, cpuPerc, memUsage, memPerc, netIO, pids] = line.split('\t');
      return { name, cpuPerc, memUsage, memPerc, netIO, pids: Number(pids) || 0 };
    });
}

async function waitForHealthyWorkers(token, expectedCount) {
  return pollUntil(
    async () => {
      const containerIds = runCompose(['ps', '-q', 'worker'])
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);

      if (containerIds.length !== expectedCount) {
        return null;
      }

      const res = await apiRequest('/api/workers', { token });
      const workers = res.data.data || [];
      const now = Date.now();
      const healthy = workers.filter(
        (w) =>
          w.status === 'healthy' &&
          w.lastHeartbeat &&
          now - new Date(w.lastHeartbeat).getTime() < 45000
      );
      if (healthy.length >= expectedCount) {
        return healthy;
      }
      return null;
    },
    { timeoutMs: 60000, intervalMs: 1000, label: `${expectedCount} healthy worker replicas` }
  );
}

async function runConcurrentPool(totalCount, concurrency, workerFn) {
  let cursor = 0;
  const results = new Array(totalCount);

  const runners = Array.from({ length: Math.min(concurrency, totalCount) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= totalCount) break;
      results[idx] = await workerFn(idx);
    }
  });

  await Promise.all(runners);
  return results;
}

function buildDataPayload(runTag, index, itemCount = 15) {
  const items = Array.from({ length: itemCount }, (_, i) => ({
    id: i + 1,
    value: ((i % 12) + 1) * 14.25,
    category: i % 3 === 0 ? 'compute' : i % 3 === 1 ? 'storage' : 'network',
  }));
  return {
    name: `M10.5 Load ${runTag} #${index}`,
    type: 'DATA_PROCESSING',
    queueName: 'default',
    priority: (index % 5) + 1,
    maxAttempts: 3,
    tags: ['m10-5', 'load-test', runTag],
    idempotencyKey: `m10_5_${runTag}_${index}_${Date.now()}`,
    payload: {
      items,
      operation: 'aggregate',
    },
  };
}

async function fetchJobsByTag(token, tag, expectedTotal) {
  const pageLimit = 100;
  const collected = [];
  let page = 1;
  while (collected.length < expectedTotal) {
    const res = await apiRequest(
      `/api/jobs?search=${encodeURIComponent(tag)}&limit=${pageLimit}&page=${page}`,
      { token }
    );
    const rows = res.data.data || [];
    collected.push(...rows);
    const totalPages = res.data.pagination?.totalPages || 1;
    if (page >= totalPages || rows.length === 0) break;
    page += 1;
  }
  return collected;
}

async function runWriteDrainStage({ token, runTag, workerScale, jobCount, httpConcurrency, itemCount }) {
  runCompose(['up', '-d', '--no-recreate', '--scale', `worker=${workerScale}`, '--wait']);
  await waitForHealthyWorkers(token, workerScale);

  const sampleBody = buildDataPayload(runTag, 0, itemCount);
  const payloadBytes = Buffer.byteLength(JSON.stringify(sampleBody), 'utf8');

  const statusCounts = {};
  const httpLatencies = [];
  const acceptedJobIds = [];

  let peakBacklogDepth = 0;
  let pollingQueue = true;
  const backlogPoller = (async () => {
    while (pollingQueue) {
      try {
        const qRes = await apiRequest('/api/queues/default/stats', { token });
        const counts = qRes.data.data?.counts || qRes.data.data?.jobCounts || {};
        const depth = (counts.waiting || 0) + (counts.active || 0) + (counts.delayed || 0);
        if (depth > peakBacklogDepth) {
          peakBacklogDepth = depth;
        }
      } catch {
        // Ignore transient poll errors during peak bursts
      }
      await sleep(150);
    }
  })();

  const ingestStart = performance.now();
  await runConcurrentPool(jobCount, httpConcurrency, async (idx) => {
    const body = buildDataPayload(runTag, idx, itemCount);
    const t0 = performance.now();
    const res = await fetch(`${BASE_URL}/api/jobs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': body.idempotencyKey,
      },
      body: JSON.stringify(body),
    });
    const latency = performance.now() - t0;
    httpLatencies.push(latency);
    statusCounts[res.status] = (statusCounts[res.status] || 0) + 1;

    if (res.status === 201 || res.status === 200) {
      const json = await res.json();
      if (json?.data?.jobId) {
        acceptedJobIds.push(json.data.jobId);
      }
    }
  });
  const ingestDurationMs = performance.now() - ingestStart;

  const unexpected5xx = Object.entries(statusCounts)
    .filter(([code]) => Number(code) >= 500)
    .reduce((sum, [, count]) => sum + count, 0);

  if (unexpected5xx > 0) {
    pollingQueue = false;
    await backlogPoller;
    throw new Error(`Stage ${runTag} encountered ${unexpected5xx} unexpected 5xx responses`);
  }

  // Wait for Redis queue to drain & sample Docker stats mid/end drain
  let statsSnapshot = [];
  await pollUntil(
    async () => {
      if (statsSnapshot.length === 0) {
        statsSnapshot = captureDockerStats();
      }
      const qRes = await apiRequest('/api/queues/default/stats', { token });
      const counts = qRes.data.data?.counts || qRes.data.data?.jobCounts || {};
      const depth = (counts.waiting || 0) + (counts.active || 0);
      if (depth > peakBacklogDepth) {
        peakBacklogDepth = depth;
      }
      return counts.waiting === 0 && counts.active === 0 ? counts : null;
    },
    { timeoutMs: 90000, intervalMs: 250, label: `stage ${runTag} BullMQ drain` }
  );

  // Confirm all accepted MongoDB records reached COMPLETED (handling fast drain commit window)
  const completedJobs = await pollUntil(
    async () => {
      const docs = await fetchJobsByTag(token, runTag, acceptedJobIds.length);
      const byId = new Map(docs.map((d) => [d.jobId, d]));
      const allFound = acceptedJobIds.every((id) => {
        const doc = byId.get(id);
        return doc && ['COMPLETED', 'FAILED', 'DEAD_LETTER', 'CANCELLED'].includes(doc.status);
      });
      return allFound ? acceptedJobIds.map((id) => byId.get(id)) : null;
    },
    { timeoutMs: 45000, intervalMs: 300, label: `stage ${runTag} durable completion records` }
  );
  const totalDrainDurationMs = performance.now() - ingestStart;
  pollingQueue = false;
  await backlogPoller;

  if (statsSnapshot.length === 0) {
    statsSnapshot = captureDockerStats();
  }

  const completedCount = completedJobs.filter((j) => j.status === 'COMPLETED').length;
  const lostOrFailedCount = acceptedJobIds.length - completedCount;
  const duplicateCompletions = completedJobs.filter(
    (j) => (j.executions || []).filter((e) => e.status === 'COMPLETED').length > 1
  ).length;

  const workerDistribution = {};
  const endToEndLatencies = [];
  for (const job of completedJobs) {
    const workerId = job.lockedBy || 'unknown';
    workerDistribution[workerId] = (workerDistribution[workerId] || 0) + 1;
    if (job.completedAt && job.createdAt) {
      endToEndLatencies.push(
        Math.max(0, new Date(job.completedAt).getTime() - new Date(job.createdAt).getTime())
      );
    }
  }

  const ingestRps = Number(((jobCount / ingestDurationMs) * 1000).toFixed(2));
  const drainJps = Number(((completedCount / totalDrainDurationMs) * 1000).toFixed(2));

  if (acceptedJobIds.length !== jobCount || lostOrFailedCount > 0 || duplicateCompletions > 0) {
    throw new Error(
      `Stage ${runTag} integrity failure: accepted=${acceptedJobIds.length}/${jobCount}, failed/lost=${lostOrFailedCount}, duplicateCompletions=${duplicateCompletions}`
    );
  }

  return {
    runTag,
    workerScale,
    jobCount,
    httpConcurrency,
    payloadBytes,
    ingestDurationMs: Number(ingestDurationMs.toFixed(2)),
    totalDrainDurationMs: Number(totalDrainDurationMs.toFixed(2)),
    httpRps: ingestRps,
    jobThroughputJps: drainJps,
    statusDistribution: statusCounts,
    unexpected5xx,
    acceptedJobs: acceptedJobIds.length,
    completedJobs: completedCount,
    lostOrFailedJobs: lostOrFailedCount,
    duplicateCompletions,
    peakBacklogDepth,
    distinctWorkersUsed: Object.keys(workerDistribution).length,
    workerDistribution,
    httpLatencyMs: summarizeLatencies(httpLatencies),
    jobEndToEndLatencyMs: summarizeLatencies(endToEndLatencies),
    dockerStats: statsSnapshot,
  };
}

async function runReadThroughputTest(token, requestCount, concurrency) {
  const statusCounts = {};
  const latencies = [];
  let totalBytes = 0;

  const start = performance.now();
  await runConcurrentPool(requestCount, concurrency, async (idx) => {
    const page = (idx % 3) + 1;
    const t0 = performance.now();
    const res = await fetch(`${BASE_URL}/api/jobs?limit=20&page=${page}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const text = await res.text();
    latencies.push(performance.now() - t0);
    totalBytes += Buffer.byteLength(text, 'utf8');
    statusCounts[res.status] = (statusCounts[res.status] || 0) + 1;
  });
  const durationMs = performance.now() - start;

  const unexpected5xx = Object.entries(statusCounts)
    .filter(([code]) => Number(code) >= 500)
    .reduce((sum, [, count]) => sum + count, 0);

  if (unexpected5xx > 0 || (statusCounts[200] || 0) !== requestCount) {
    throw new Error(`Read throughput check failed: statusCounts=${JSON.stringify(statusCounts)}`);
  }

  return {
    endpoint: 'GET /api/jobs?limit=20',
    requestCount,
    concurrency,
    durationMs: Number(durationMs.toFixed(2)),
    rps: Number(((requestCount / durationMs) * 1000).toFixed(2)),
    avgResponseBytes: Math.round(totalBytes / requestCount),
    statusDistribution: statusCounts,
    unexpected5xx,
    latencyMs: summarizeLatencies(latencies),
  };
}

async function runValidationAndRateLimitProbe(token) {
  const validationStatuses = {};
  await runConcurrentPool(20, 10, async () => {
    const res = await fetch(`${BASE_URL}/api/jobs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ name: '', type: '' }),
    });
    await res.text();
    validationStatuses[res.status] = (validationStatuses[res.status] || 0) + 1;
  });

  if ((validationStatuses[400] || 0) !== 20) {
    throw new Error(`Expected 20 HTTP 400 validation rejections, got ${JSON.stringify(validationStatuses)}`);
  }

  // Trigger authRateLimiter (max: 100 / 15m per source IP) cleanly at the end of suite
  const authProbeStatuses = {};
  await runConcurrentPool(112, 16, async (idx) => {
    const res = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `ratelimit-probe-${idx}@taskflow.dev`,
        password: 'WrongPassword123!',
      }),
    });
    await res.text();
    authProbeStatuses[res.status] = (authProbeStatuses[res.status] || 0) + 1;
  });

  const unexpected5xx = Object.entries({ ...validationStatuses, ...authProbeStatuses })
    .filter(([code]) => Number(code) >= 500)
    .reduce((sum, [, count]) => sum + count, 0);

  if (unexpected5xx > 0 || !(authProbeStatuses[429] > 0)) {
    throw new Error(
      `Expected clean 429 rate limiting and zero 5xx, got validation=${JSON.stringify(
        validationStatuses
      )}, auth=${JSON.stringify(authProbeStatuses)}`
    );
  }

  return {
    validationRejections: { total: 20, statusDistribution: validationStatuses },
    authRateLimitProbe: { total: 112, statusDistribution: authProbeStatuses },
    unexpected5xx,
  };
}

function runMongoExplainBenchmark(userId) {
  const script = [
    `const uid = new ObjectId("${userId}");`,
    `const totalDocs = db.jobs.countDocuments({});`,
    `const q1 = { userId: uid, status: "COMPLETED" };`,
    `const q1Unindexed = db.jobs.find(q1).sort({ createdAt: -1 }).limit(20).hint({ $natural: 1 }).explain("executionStats");`,
    `const q1Indexed = db.jobs.find(q1).sort({ createdAt: -1 }).limit(20).hint({ userId: 1, status: 1, createdAt: -1 }).explain("executionStats");`,
    `const q2 = { queueName: "default", status: "COMPLETED" };`,
    `const q2Unindexed = db.jobs.find(q2).sort({ createdAt: -1 }).limit(20).hint({ $natural: 1 }).explain("executionStats");`,
    `const q2Indexed = db.jobs.find(q2).sort({ createdAt: -1 }).limit(20).hint({ queueName: 1, status: 1, createdAt: -1 }).explain("executionStats");`,
    `function extract(label, exp) {`,
    `  const es = exp.executionStats;`,
    `  const wp = exp.queryPlanner && exp.queryPlanner.winningPlan ? exp.queryPlanner.winningPlan : {};`,
    `  return {`,
    `    label,`,
    `    totalDocs,`,
    `    nReturned: es.nReturned,`,
    `    totalDocsExamined: es.totalDocsExamined,`,
    `    totalKeysExamined: es.totalKeysExamined,`,
    `    executionTimeMillis: es.executionTimeMillis,`,
    `    planSummary: (wp.inputStage && wp.inputStage.stage) || wp.stage || "UNKNOWN"`,
    `  };`,
    `}`,
    `print(JSON.stringify({`,
    `  userStatusSort: {`,
    `    baselineCollscan: extract("COLLSCAN ($natural)", q1Unindexed),`,
    `    compoundIndex: extract("IXSCAN (userId_1_status_1_createdAt_-1)", q1Indexed)`,
    `  },`,
    `  queueStatusSort: {`,
    `    baselineCollscan: extract("COLLSCAN ($natural)", q2Unindexed),`,
    `    compoundIndex: extract("IXSCAN (queueName_1_status_1_createdAt_-1)", q2Indexed)`,
    `  }`,
    `}));`,
  ].join('\n');

  const raw = runCompose(
    ['exec', '-T', 'mongodb', 'mongosh', 'taskflow', '--quiet', '--file', '/dev/stdin'],
    { input: script }
  );
  const parsed = JSON.parse(raw);

  if (
    parsed.userStatusSort.compoundIndex.totalDocsExamined >
      parsed.userStatusSort.baselineCollscan.totalDocsExamined ||
    parsed.userStatusSort.compoundIndex.totalKeysExamined === 0
  ) {
    throw new Error(`MongoDB compound index verification failed: ${raw}`);
  }

  return parsed;
}

function writeReportFiles(report) {
  const outDir = path.dirname(REPORT_PATH);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));

  const lines = [
    '## M10.5 Docker Load, Scaling & Database Benchmark Report',
    '',
    `- **Generated:** ${report.timestamp}`,
    `- **Target URL:** \`${report.environment.baseUrl}\` (Nginx -> Backend -> Redis 7.2 + MongoDB 7.0)`,
    `- **Runner Host:** Node ${report.environment.nodeVersion}, ${report.environment.hostCpuCount} CPUs, ${report.environment.hostMemoryMb} MB RAM`,
    `- **Container Limits:** ${report.environment.containerResourceLimits}`,
    '',
    '### 1. HTTP Ingestion & Multi-Worker Drain Scaling (`WORKER_CONCURRENCY=5`)',
    '',
    '| Stage | Workers | Jobs | HTTP Conc | Payload | HTTP RPS | Drain JPS | HTTP P50/P95/P99 (ms) | E2E P50/P95/P99 (ms) | Peak Backlog | 5xx |',
    '|---|---:|---:|---:|---:|---:|---:|---|---|---:|---:|',
  ];

  for (const s of [...report.scalingStages, report.overloadStage]) {
    lines.push(
      `| ${s.runTag} | ${s.workerScale} (${s.distinctWorkersUsed} active) | ${s.completedJobs}/${s.acceptedJobs} | ${s.httpConcurrency} | ${s.payloadBytes}B | ${s.httpRps} | ${s.jobThroughputJps} | ${s.httpLatencyMs.p50Ms} / ${s.httpLatencyMs.p95Ms} / ${s.httpLatencyMs.p99Ms} | ${s.jobEndToEndLatencyMs.p50Ms} / ${s.jobEndToEndLatencyMs.p95Ms} / ${s.jobEndToEndLatencyMs.p99Ms} | ${s.peakBacklogDepth} | ${s.unexpected5xx} |`
    );
  }

  lines.push(
    '',
    '### 2. Sustained Read Throughput & Overload Separation',
    '',
    `- **Read Benchmark (\`${report.readThroughput.endpoint}\`):** ${report.readThroughput.requestCount} reqs @ conc ${report.readThroughput.concurrency} -> **${report.readThroughput.rps} RPS**, P50=${report.readThroughput.latencyMs.p50Ms}ms, P95=${report.readThroughput.latencyMs.p95Ms}ms, P99=${report.readThroughput.latencyMs.p99Ms}ms, 5xx=${report.readThroughput.unexpected5xx}`,
    `- **Validation Rejections:** ${JSON.stringify(report.rejectionProbes.validationRejections.statusDistribution)}`,
    `- **Auth Rate-Limiter (max 100 / 15m):** ${JSON.stringify(report.rejectionProbes.authRateLimitProbe.statusDistribution)}`,
    `- **Unexpected 5xx Across Probes:** ${report.rejectionProbes.unexpected5xx}`,
    '',
    '### 3. MongoDB `.explain("executionStats")` Index Comparison',
    '',
    '| Query | Plan | Docs Examined | Keys Examined | Exec Time (ms) | nReturned | Total Collection Docs |',
    '|---|---|---:|---:|---:|---:|---:|',
    `| userId + status sort | COLLSCAN ($natural) | ${report.mongoExplain.userStatusSort.baselineCollscan.totalDocsExamined} | ${report.mongoExplain.userStatusSort.baselineCollscan.totalKeysExamined} | ${report.mongoExplain.userStatusSort.baselineCollscan.executionTimeMillis} | ${report.mongoExplain.userStatusSort.baselineCollscan.nReturned} | ${report.mongoExplain.userStatusSort.baselineCollscan.totalDocs} |`,
    `| userId + status sort | IXSCAN (userId_1_status_1_createdAt_-1) | ${report.mongoExplain.userStatusSort.compoundIndex.totalDocsExamined} | ${report.mongoExplain.userStatusSort.compoundIndex.totalKeysExamined} | ${report.mongoExplain.userStatusSort.compoundIndex.executionTimeMillis} | ${report.mongoExplain.userStatusSort.compoundIndex.nReturned} | ${report.mongoExplain.userStatusSort.compoundIndex.totalDocs} |`,
    `| queueName + status sort | COLLSCAN ($natural) | ${report.mongoExplain.queueStatusSort.baselineCollscan.totalDocsExamined} | ${report.mongoExplain.queueStatusSort.baselineCollscan.totalKeysExamined} | ${report.mongoExplain.queueStatusSort.baselineCollscan.executionTimeMillis} | ${report.mongoExplain.queueStatusSort.baselineCollscan.nReturned} | ${report.mongoExplain.queueStatusSort.baselineCollscan.totalDocs} |`,
    `| queueName + status sort | IXSCAN (queueName_1_status_1_createdAt_-1) | ${report.mongoExplain.queueStatusSort.compoundIndex.totalDocsExamined} | ${report.mongoExplain.queueStatusSort.compoundIndex.totalKeysExamined} | ${report.mongoExplain.queueStatusSort.compoundIndex.executionTimeMillis} | ${report.mongoExplain.queueStatusSort.compoundIndex.nReturned} | ${report.mongoExplain.queueStatusSort.compoundIndex.totalDocs} |`,
    '',
    '### 4. Peak Container Resource Snapshot (`docker stats --no-stream` during 4-worker overload)',
    '',
    '| Container | CPU % | Mem Usage / Limit | Mem % | Net I/O | PIDs |',
    '|---|---:|---|---:|---|---:|',
    ...report.overloadStage.dockerStats.map(
      (c) => `| ${c.name} | ${c.cpuPerc} | ${c.memUsage} | ${c.memPerc} | ${c.netIO} | ${c.pids} |`
    ),
    ''
  );

  const md = lines.join('\n');
  console.log('\n' + md);

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
  }

  if (process.env.GITHUB_ACTIONS === 'true') {
    const scaleSummary = report.scalingStages
      .map(
        (s) =>
          `w=${s.workerScale}(${s.distinctWorkersUsed}active):httpRPS=${s.httpRps},JPS=${s.jobThroughputJps},httpP50/95/99=${s.httpLatencyMs.p50Ms}/${s.httpLatencyMs.p95Ms}/${s.httpLatencyMs.p99Ms}ms,e2eP50/95/99=${s.jobEndToEndLatencyMs.p50Ms}/${s.jobEndToEndLatencyMs.p95Ms}/${s.jobEndToEndLatencyMs.p99Ms}ms,backlog=${s.peakBacklogDepth}`
      )
      .join(' | ');
    const ov = report.overloadStage;
    const rd = report.readThroughput;
    const exU = report.mongoExplain.userStatusSort;
    const exQ = report.mongoExplain.queueStatusSort;
    const statsSummary = ov.dockerStats
      .map((c) => `${c.name}:${c.cpuPerc}/${c.memUsage}`)
      .join(', ');
    console.log(`::notice title=M10.5 Scaling Metrics::${scaleSummary}`);
    console.log(
      `::notice title=M10.5 Overload, Read & DB Explain::overload(${ov.jobCount}@c${ov.httpConcurrency},${ov.payloadBytes}B):httpRPS=${ov.httpRps},JPS=${ov.jobThroughputJps},e2eP95=${ov.jobEndToEndLatencyMs.p95Ms}ms,backlog=${ov.peakBacklogDepth},5xx=${ov.unexpected5xx} | read(${rd.requestCount}@c${rd.concurrency}):RPS=${rd.rps},p50=${rd.latencyMs.p50Ms}ms,p95=${rd.latencyMs.p95Ms}ms,p99=${rd.latencyMs.p99Ms}ms | explainUser=${exU.baselineCollscan.totalDocsExamined}->${exU.compoundIndex.totalDocsExamined}docs(${exU.compoundIndex.executionTimeMillis}ms) | explainQueue=${exQ.baselineCollscan.totalDocsExamined}->${exQ.compoundIndex.totalDocsExamined}docs(${exQ.compoundIndex.executionTimeMillis}ms) | stats=${statsSummary}`
    );
  }
}

async function main() {
  console.log('=== TaskFlow M10.5 Real Docker Performance, Scaling & DB Benchmark ===');

  await pollUntil(
    async () => {
      const h = await apiRequest('/api/health/ready');
      return h.data?.data?.status === 'healthy' ? h.data.data : null;
    },
    { timeoutMs: 45000, intervalMs: 1000, label: 'backend /api/health/ready' }
  );

  const runId = Date.now();
  const loadEmail = `m10_5_load_${runId}@taskflow.dev`;
  const regRes = await apiRequest('/api/auth/register', {
    method: 'POST',
    body: {
      name: 'M10.5 Load Runner',
      email: loadEmail,
      password: PASSWORD,
    },
  });

  const token = regRes.data.data.tokens.accessToken;
  const userId = regRes.data.data.user.id;

  const scalingStages = [];
  for (const scale of WORKER_SCALES) {
    console.log(`\n[M10.5] Running worker scale=${scale} (${SCALE_JOB_COUNT} jobs @ HTTP conc=${SCALE_HTTP_CONCURRENCY})...`);
    const stage = await runWriteDrainStage({
      token,
      runTag: `scale-${scale}-${runId}`,
      workerScale: scale,
      jobCount: SCALE_JOB_COUNT,
      httpConcurrency: SCALE_HTTP_CONCURRENCY,
      itemCount: 15,
    });
    scalingStages.push(stage);
    console.log(
      `[M10.5 PASS] scale=${scale}: ${stage.httpRps} HTTP RPS, ${stage.jobThroughputJps} JPS, E2E P95=${stage.jobEndToEndLatencyMs.p95Ms}ms`
    );
  }

  console.log(
    `\n[M10.5] Running overload burst (${OVERLOAD_JOB_COUNT} larger jobs @ HTTP conc=${OVERLOAD_HTTP_CONCURRENCY}, workers=4)...`
  );
  const overloadStage = await runWriteDrainStage({
    token,
    runTag: `overload-${runId}`,
    workerScale: 4,
    jobCount: OVERLOAD_JOB_COUNT,
    httpConcurrency: OVERLOAD_HTTP_CONCURRENCY,
    itemCount: 40,
  });
  console.log(
    `[M10.5 PASS] overload burst: ${overloadStage.httpRps} HTTP RPS, ${overloadStage.jobThroughputJps} JPS, peakBacklog=${overloadStage.peakBacklogDepth}`
  );

  console.log(`\n[M10.5] Running sustained read benchmark (${READ_REQUEST_COUNT} GET /api/jobs @ conc=${READ_CONCURRENCY})...`);
  const readThroughput = await runReadThroughputTest(token, READ_REQUEST_COUNT, READ_CONCURRENCY);
  console.log(`[M10.5 PASS] read benchmark: ${readThroughput.rps} RPS, P95=${readThroughput.latencyMs.p95Ms}ms`);

  console.log('\n[M10.5] Running MongoDB .explain("executionStats") index comparison...');
  const mongoExplain = runMongoExplainBenchmark(userId);
  console.log('[M10.5 PASS] mongoExplain captured and IXSCAN verified');

  console.log('\n[M10.5] Running expected 400 validation & 429 rate-limit overload separation probe...');
  const rejectionProbes = await runValidationAndRateLimitProbe(token);
  console.log('[M10.5 PASS] 400/429 separation verified with 0 unexpected 5xx');

  const report = {
    timestamp: new Date().toISOString(),
    environment: {
      baseUrl: BASE_URL,
      composeFile: COMPOSE_FILE,
      nodeVersion: process.version,
      hostCpuCount: os.cpus().length,
      hostMemoryMb: Math.round(os.totalmem() / 1024 / 1024),
      workerConcurrencyPerContainer: Number(process.env.WORKER_CONCURRENCY || 5),
      containerResourceLimits: 'Unconstrained Docker Compose defaults (no deploy.resources limits in docker-compose.yml)',
    },
    scalingStages,
    overloadStage,
    readThroughput,
    mongoExplain,
    rejectionProbes,
  };

  writeReportFiles(report);
}

main().catch((err) => {
  console.error('[M10.5 FAIL]', err);
  if (process.env.GITHUB_ACTIONS === 'true') {
    const safeMsg = String(err?.message || err).replace(/[\r\n]+/g, ' ').slice(0, 900);
    console.log(`::error title=M10.5 Load Verification Failure::${safeMsg}`);
  }
  process.exit(1);
});
