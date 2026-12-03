import { setupTestDatabase, clearTestDatabase, teardownTestDatabase } from '../helpers/db-test.helper.js';
import { runLoadBenchmark } from '../benchmarks/load-test.js';

describe('Load & Concurrency Benchmark Verification', () => {
  beforeAll(async () => {
    await setupTestDatabase();
  });

  afterAll(async () => {
    await teardownTestDatabase();
  });

  beforeEach(async () => {
    await clearTestDatabase();
  });

  it('should execute benchmark and produce accurate statistical percentiles and throughput', async () => {
    const metrics = await runLoadBenchmark(20, 5); // 20 jobs, 5 workers

    expect(metrics.totalJobs).toBe(20);
    expect(metrics.concurrency).toBe(5);
    expect(metrics.throughputJps).toBeGreaterThan(0);
    expect(metrics.avgLatencyMs).toBeGreaterThan(0);
    expect(metrics.p50Ms).toBeGreaterThan(0);
    expect(metrics.p95Ms).toBeGreaterThanOrEqual(metrics.p50Ms);
    expect(metrics.p99Ms).toBeGreaterThanOrEqual(metrics.p95Ms);
  });
});
