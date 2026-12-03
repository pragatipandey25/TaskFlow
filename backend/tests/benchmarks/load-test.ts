import { performance } from 'perf_hooks';
import mongoose from 'mongoose';
import { setupTestDatabase, teardownTestDatabase, clearTestDatabase } from '../helpers/db-test.helper.js';
import { JobModel } from '../../src/models/job.model.js';
import { workerManager } from '../../src/core/worker/worker-manager.js';
import { processorRegistry } from '../../src/core/worker/processor.registry.js';
import { JobStatus, JobPriority, JobType } from '@taskflow/shared';

interface BenchmarkMetrics {
  totalJobs: number;
  concurrency: number;
  totalTimeMs: number;
  throughputJps: number;
  avgLatencyMs: number;
  p50Ms: number;
  p90Ms: number;
  p95Ms: number;
  p99Ms: number;
  memoryUsageMb: number;
}

function calculatePercentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.ceil((p / 100) * sorted.length) - 1;
  return Number(sorted[Math.max(0, Math.min(index, sorted.length - 1))].toFixed(2));
}

export async function runLoadBenchmark(
  totalJobs = 100,
  concurrencyLevel = 10
): Promise<BenchmarkMetrics> {
  const userId = new mongoose.Types.ObjectId();

  // Register lightweight deterministic benchmark processor
  processorRegistry.register('BENCHMARK_NOOP_TASK', {
    process: async (_job, updateProgress) => {
      await updateProgress(100);
      return { executed: true, timestamp: Date.now() };
    },
  });

  // Pre-seed jobs in MongoDB with QUEUED status
  const seedJobs = Array.from({ length: totalJobs }).map((_, i) => ({
    jobId: `bench_job_${i}_${Date.now()}`,
    userId,
    name: `Benchmark Job ${i}`,
    type: 'BENCHMARK_NOOP_TASK',
    payload: { index: i },
    status: JobStatus.QUEUED,
    priority: JobPriority.HIGH,
    maxAttempts: 3,
  }));

  await JobModel.insertMany(seedJobs);

  const latencies: number[] = [];
  const startMemory = process.memoryUsage().heapUsed;
  const overallStart = performance.now();

  // Execute with bounded concurrency pool
  let jobIndex = 0;
  const workers = Array.from({ length: concurrencyLevel }).map(async () => {
    while (jobIndex < totalJobs) {
      const current = jobIndex++;
      if (current >= totalJobs) break;

      const jobSpec = seedJobs[current];
      const jobStart = performance.now();

      const mockBullJob: any = {
        id: jobSpec.jobId,
        data: { jobId: jobSpec.jobId },
        attemptsMade: 0,
        updateProgress: async () => {},
      };

      await workerManager.processJob(mockBullJob);
      const latency = performance.now() - jobStart;
      latencies.push(latency);
    }
  });

  await Promise.all(workers);

  const overallEnd = performance.now();
  const totalTimeMs = overallEnd - overallStart;
  const throughputJps = Number(((totalJobs / totalTimeMs) * 1000).toFixed(2));

  latencies.sort((a, b) => a - b);
  const avgLatencyMs = Number(
    (latencies.reduce((sum, v) => sum + v, 0) / latencies.length).toFixed(2)
  );
  const p50Ms = calculatePercentile(latencies, 50);
  const p90Ms = calculatePercentile(latencies, 90);
  const p95Ms = calculatePercentile(latencies, 95);
  const p99Ms = calculatePercentile(latencies, 99);

  const endMemory = process.memoryUsage().heapUsed;
  const memoryUsageMb = Number(((endMemory - startMemory) / 1024 / 1024).toFixed(2));

  return {
    totalJobs,
    concurrency: concurrencyLevel,
    totalTimeMs: Number(totalTimeMs.toFixed(2)),
    throughputJps,
    avgLatencyMs,
    p50Ms,
    p90Ms,
    p95Ms,
    p99Ms,
    memoryUsageMb,
  };
}

// Standalone runner when invoked directly via tsx / node
if (process.argv[1]?.includes('load-test')) {
  (async () => {
    console.log('=== TaskFlow Milestone 8 Load & Performance Benchmark ===');
    console.log('Environment: Node.js', process.version, 'OS:', process.platform);

    await setupTestDatabase();
    await clearTestDatabase();

    const concurrencyLevels = [1, 5, 10, 20];
    const results: BenchmarkMetrics[] = [];

    for (const c of concurrencyLevels) {
      console.log(`Running benchmark with Concurrency = ${c}, Jobs = 100...`);
      const metrics = await runLoadBenchmark(100, c);
      results.push(metrics);
      await clearTestDatabase();
    }

    console.log('\n=== Benchmark Results Table ===');
    console.table(
      results.map((r) => ({
        'Concurrency': r.concurrency,
        'Jobs': r.totalJobs,
        'Throughput (JPS)': r.throughputJps,
        'Avg Latency (ms)': r.avgLatencyMs,
        'P50 (ms)': r.p50Ms,
        'P90 (ms)': r.p90Ms,
        'P95 (ms)': r.p95Ms,
        'P99 (ms)': r.p99Ms,
        'Heap Delta (MB)': r.memoryUsageMb,
      }))
    );

    await teardownTestDatabase();
    process.exit(0);
  })().catch((err) => {
    console.error('Benchmark error:', err);
    process.exit(1);
  });
}
