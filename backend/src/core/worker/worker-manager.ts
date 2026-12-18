import crypto from 'node:crypto';
import { Worker, Job as BullJob } from 'bullmq';
import { getRedisConnectionOptions } from '../../config/redis.js';
import { env } from '../../config/env.config.js';
import { logger } from '../logging/logger.js';
import { JobModel } from '../../models/job.model.js';
import { processorRegistry } from './processor.registry.js';
import { JobStatus, JobExecutionRecord, SocketEventName } from '@taskflow/shared';
import { sanitizePayload } from '../logging/log-sanitizer.js';
import { backoffService } from '../queue/backoff.service.js';
import { dlqService } from '../queue/dlq.service.js';
import { AppError } from '../errors/app-error.js';
import { eventPublisher } from '../socket/event-publisher.js';

export class WorkerManager {
  private static instance: WorkerManager;
  private workers = new Map<string, Worker>();
  private workerId: string;
  private activeJobs = new Set<string>();
  private activeAbortControllers = new Map<string, AbortController>();

  private constructor() {
    this.workerId = `worker-${process.pid}-${Math.random().toString(36).substring(2, 7)}`;
  }

  public static getInstance(): WorkerManager {
    if (!WorkerManager.instance) {
      WorkerManager.instance = new WorkerManager();
    }
    return WorkerManager.instance;
  }

  public getWorkerId(): string {
    return this.workerId;
  }

  public getActiveJobCount(): number {
    return this.activeJobs.size;
  }

  public getActiveJobIds(): string[] {
    return Array.from(this.activeJobs);
  }

  public getQueuesSubscribed(): string[] {
    return Array.from(this.workers.keys());
  }

  public isJobActive(jobId: string): boolean {
    return this.activeJobs.has(jobId);
  }

  /**
   * Cooperatively dispatches an AbortSignal to a currently executing in-flight job.
   */
  public cancelActiveJob(jobId: string, reason?: string): boolean {
    const controller = this.activeAbortControllers.get(jobId);
    if (controller) {
      controller.abort(reason || 'Job cancelled by operator request');
      logger.info(`Dispatched cooperative AbortSignal to active job '${jobId}'.`);
      return true;
    }
    return false;
  }

  /**
   * Spawns a BullMQ worker for the specified queue with configured concurrency and watchdog intervals.
   */
  public startWorker(queueName: string = env.DEFAULT_QUEUE_NAME): Worker {
    if (this.workers.has(queueName)) {
      return this.workers.get(queueName)!;
    }

    const connection = getRedisConnectionOptions();

    const worker = new Worker(
      queueName,
      async (bullJob: BullJob) => {
        return this.processJob(bullJob);
      },
      {
        connection,
        concurrency: env.WORKER_CONCURRENCY,
        lockDuration: env.WORKER_LOCK_DURATION_MS,
        stalledInterval: env.WORKER_STALLED_INTERVAL_MS,
        maxStalledCount: env.WORKER_MAX_STALLED_COUNT,
        settings: {
          backoffStrategy: (attemptsMade, type, _err, bullJob) => {
            const jobBackoff = bullJob?.opts?.backoff as { type?: string; delay?: number } | undefined;
            return backoffService.calculateBackoff(attemptsMade, {
              type: (type as 'exponential' | 'fixed') || (jobBackoff?.type as 'exponential' | 'fixed') || 'exponential',
              delayMs: jobBackoff?.delay || 1000,
              jitter: true,
            });
          },
        },
      }
    );

    worker.on('active', (bullJob) => {
      logger.info(`Worker [${this.workerId}] ACTIVE: Job ${bullJob.id} (${bullJob.name})`);
    });

    worker.on('completed', (bullJob) => {
      logger.info(`Worker [${this.workerId}] COMPLETED: Job ${bullJob.id} (${bullJob.name})`);
    });

    worker.on('failed', (bullJob, err) => {
      logger.warn(`Worker [${this.workerId}] FAILED: Job ${bullJob?.id} - Error: ${err.message}`);
      if (bullJob && err?.message?.includes('stalled more than allowable limit')) {
        void this.handleTerminalStallFailure(bullJob, err);
      }
    });

    worker.on('error', (err) => {
      logger.error(`Worker [${this.workerId}] error on queue '${queueName}':`, err);
    });

    this.workers.set(queueName, worker);
    logger.info(
      `Started BullMQ Worker [${this.workerId}] on queue '${queueName}' with concurrency ${env.WORKER_CONCURRENCY}`
    );

    return worker;
  }

  /**
   * Core processing engine for a single BullMQ job.
   */
  public async processJob(bullJob: BullJob): Promise<Record<string, unknown>> {
    const startTime = Date.now();
    const jobId = String(bullJob.data.jobId || bullJob.id);

    this.activeJobs.add(jobId);
    const abortController = new AbortController();
    this.activeAbortControllers.set(jobId, abortController);

    try {
      // 1. Inspect Job in MongoDB before attempting atomic claim
      const preDoc = await JobModel.findOne({ jobId }).select(
        'status attemptsMade maxAttempts createdAt startedAt'
      );
      if (!preDoc) {
        logger.warn(`Job document '${jobId}' not found in MongoDB. Skipping processing.`);
        return { skipped: true, reason: 'Job document missing in MongoDB' };
      }

      if (preDoc.status === JobStatus.CANCELLED) {
        logger.info(`Job '${jobId}' was cancelled before worker execution.`);
        return { skipped: true, reason: 'Job already cancelled' };
      }

      // 2. Atomically claim job with claimToken + claimGeneration + BullMQ attempt fencing
      const bullAttemptNum =
        typeof bullJob.attemptsStarted === 'number' && bullJob.attemptsStarted > 0
          ? bullJob.attemptsStarted
          : (bullJob.attemptsMade || 0) + 1;
      const claimToken = crypto.randomUUID();
      const expectedAttempt = (preDoc.attemptsMade || 0) + 1;

      const queueWaitTimeMs = preDoc.createdAt
        ? Math.max(0, startTime - new Date(preDoc.createdAt).getTime())
        : 0;

      const executionRecord: JobExecutionRecord = {
        attemptNumber: expectedAttempt,
        workerId: this.workerId,
        status: 'PROCESSING',
        startedAt: new Date().toISOString(),
        logs: [
          {
            timestamp: new Date().toISOString(),
            level: 'info',
            message: `Worker ${this.workerId} started execution (Attempt ${expectedAttempt}/${preDoc.maxAttempts}, waitTime: ${queueWaitTimeMs}ms)`,
          },
        ],
      };

      const mongoJob = await JobModel.findOneAndUpdate(
        {
          jobId,
          $or: [
            {
              status: {
                $in: [
                  JobStatus.PENDING,
                  JobStatus.QUEUED,
                  JobStatus.DELAYED,
                  JobStatus.RETRYING,
                ],
              },
            },
            {
              status: JobStatus.PROCESSING,
              bullAttemptsStarted: { $lt: bullAttemptNum },
            },
          ],
        },
        {
          $set: {
            status: JobStatus.PROCESSING,
            lockedBy: this.workerId,
            claimToken,
            bullAttemptsStarted: bullAttemptNum,
            ...(!preDoc.startedAt ? { startedAt: new Date() } : {}),
          },
          $inc: { attemptsMade: 1, claimGeneration: 1 },
          $push: { executions: executionRecord },
        },
        { new: true }
      );

      if (!mongoJob) {
        logger.info(
          `Job '${jobId}' could not be claimed (already active for attempt ${bullAttemptNum} or terminal). Skipping processing.`
        );
        return { skipped: true, reason: 'Job already claimed or in non-claimable state' };
      }

      const currentAttempt =
        mongoJob.executions[mongoJob.executions.length - 1]?.attemptNumber ?? mongoJob.attemptsMade;
      const claimGeneration = mongoJob.claimGeneration;
      const claimFence = {
        jobId,
        claimToken,
        claimGeneration,
        status: JobStatus.PROCESSING,
      };

      // Close prior orphaned PROCESSING execution records left by a crashed/stalled worker
      if (preDoc.status === JobStatus.PROCESSING) {
        await JobModel.updateOne(
          claimFence,
          {
            $set: {
              'executions.$[stale].status': 'FAILED',
              'executions.$[stale].completedAt': new Date().toISOString(),
              'executions.$[stale].errorDetails': {
                message: 'Previous worker attempt stalled or terminated unexpectedly before completion.',
                code: 'WORKER_STALLED',
              },
            },
            $push: {
              'executions.$[stale].logs': {
                timestamp: new Date().toISOString(),
                level: 'warn',
                message: `Marked stale prior attempt as FAILED after lock expiration; reclaimed by worker ${this.workerId}.`,
              },
            },
          },
          {
            arrayFilters: [
              {
                'stale.attemptNumber': { $lt: currentAttempt },
                'stale.status': 'PROCESSING',
              },
            ],
          }
        );
      }

      await eventPublisher.publishJobEvent(SocketEventName.JOB_STARTED, {
        jobId: mongoJob.jobId,
        userId: mongoJob.userId.toString(),
        queueName: mongoJob.queueName,
        type: mongoJob.type,
        status: JobStatus.PROCESSING,
        priority: mongoJob.priority,
        attemptsMade: currentAttempt,
        maxAttempts: mongoJob.maxAttempts,
        workerId: this.workerId,
        startedAt: mongoJob.startedAt?.toISOString(),
      });

      let staleClaimAborted = false;

      // 4. Progress Updater Hook with cooperative cancellation and claim-fencing check
      const updateProgress = async (percentage: number, logMessage?: string) => {
        try {
          if (staleClaimAborted) {
            throw new AppError(
              `Worker claim superseded for job '${jobId}'`,
              409,
              'STALE_WORKER_CLAIM'
            );
          }
          if (abortController.signal.aborted) {
            throw new AppError(
              `Job '${jobId}' was cancelled during execution. Aborting further processing.`,
              499,
              'JOB_CANCELLED'
            );
          }

          // Check if status in MongoDB was changed to CANCELLED concurrently
          const currentDoc = await JobModel.findOne({ jobId }).select('status claimGeneration claimToken');
          if (currentDoc && currentDoc.status === JobStatus.CANCELLED) {
            abortController.abort('Job marked as cancelled in database');
            throw new AppError(
              `Job '${jobId}' was marked CANCELLED in database during execution.`,
              499,
              'JOB_CANCELLED'
            );
          }

          const sanitizedLog = logMessage ? sanitizePayload(logMessage) : undefined;
          const progressUpdate: Record<string, unknown> = {
            $set: { progress: percentage },
          };
          if (sanitizedLog) {
            progressUpdate.$push = {
              'executions.$[elem].logs': {
                timestamp: new Date().toISOString(),
                level: 'info',
                message: sanitizedLog,
              },
            };
          }

          const updated = await JobModel.findOneAndUpdate(
            claimFence,
            progressUpdate,
            {
              ...(sanitizedLog ? { arrayFilters: [{ 'elem.attemptNumber': currentAttempt }] } : {}),
              new: true,
            }
          );

          if (!updated) {
            const latest = await JobModel.findOne({ jobId }).select('status');
            if (latest?.status === JobStatus.CANCELLED) {
              abortController.abort('Job marked as cancelled in database');
              throw new AppError(
                `Job '${jobId}' was marked CANCELLED in database during execution.`,
                499,
                'JOB_CANCELLED'
              );
            }
            staleClaimAborted = true;
            abortController.abort('Worker claim superseded before progress update');
            throw new AppError(
              `Worker claim superseded for job '${jobId}'`,
              409,
              'STALE_WORKER_CLAIM'
            );
          }

          await bullJob.updateProgress(percentage);

          await eventPublisher.publishProgress({
            jobId: mongoJob.jobId,
            userId: mongoJob.userId.toString(),
            queueName: mongoJob.queueName,
            progress: percentage,
            message: logMessage,
            workerId: this.workerId,
            timestamp: new Date().toISOString(),
          });
        } catch (err) {
          const errObj = err as { errorCode?: string; code?: string };
          const errCode = errObj.errorCode || errObj.code;
          if (errCode === 'JOB_CANCELLED' || errCode === 'STALE_WORKER_CLAIM') {
            throw err;
          }
          logger.warn(`Failed to update progress for job '${jobId}':`, err);
        }
      };

      // 5. Execute Processor Handler
      try {
        const processor = processorRegistry.get(mongoJob.type);
        if (!processor) {
          throw new Error(
            `No registered processor found for job type '${mongoJob.type}'. Registered types: [${processorRegistry.getRegisteredTypes().join(', ')}]`
          );
        }

        const rawResult = await processor.process(mongoJob, updateProgress, abortController.signal);
        const durationMs = Date.now() - startTime;
        const result = sanitizePayload(rawResult) as Record<string, unknown>;

        if (staleClaimAborted) {
          logger.warn(`Worker claim superseded during processing for job '${jobId}'. Discarding stale result.`);
          return { skipped: true, reason: 'Worker claim superseded during execution' };
        }

        // 6. Check if cancelled before writing COMPLETED state
        if (abortController.signal.aborted) {
          logger.info(`Job '${jobId}' was cancelled during processing. Preserving CANCELLED state.`);
          return { cancelled: true, reason: 'Job cancelled during execution' };
        }

        // Atomically update MongoDB to COMPLETED only if claimToken, claimGeneration, and PROCESSING state still match
        const completedJob = await JobModel.findOneAndUpdate(
          claimFence,
          {
            $set: {
              status: JobStatus.COMPLETED,
              progress: 100,
              completedAt: new Date(),
              result,
              'executions.$[elem].status': 'COMPLETED',
              'executions.$[elem].completedAt': new Date().toISOString(),
              'executions.$[elem].durationMs': durationMs,
            },
          },
          {
            arrayFilters: [{ 'elem.attemptNumber': currentAttempt }],
            new: true,
          }
        );

        if (!completedJob) {
          const latest = await JobModel.findOne({ jobId }).select('status');
          if (latest?.status === JobStatus.CANCELLED) {
            logger.info(`Job '${jobId}' was cancelled concurrently before completion. COMPLETED state avoided.`);
            return { cancelled: true, reason: 'Job cancelled concurrently before completion' };
          }
          logger.warn(`Worker claim superseded before completion for job '${jobId}'. Discarding stale result.`);
          return { skipped: true, reason: 'Worker claim superseded before completion' };
        }

        await eventPublisher.publishJobEvent(SocketEventName.JOB_COMPLETED, {
          jobId: completedJob.jobId,
          userId: completedJob.userId.toString(),
          queueName: completedJob.queueName,
          type: completedJob.type,
          status: JobStatus.COMPLETED,
          priority: completedJob.priority,
          attemptsMade: currentAttempt,
          maxAttempts: completedJob.maxAttempts,
          progress: 100,
          workerId: this.workerId,
          result,
          completedAt: completedJob.completedAt?.toISOString(),
        });

        return result;
      } catch (err: unknown) {
        const durationMs = Date.now() - startTime;
        const error = err instanceof Error ? err : new Error(String(err));
        const errorObj = error as { errorCode?: string; code?: string };
        const errorCode = errorObj.errorCode || errorObj.code;

        if (staleClaimAborted || errorCode === 'STALE_WORKER_CLAIM') {
          logger.warn(`Halted stale worker execution for job '${jobId}' without mutating DB.`);
          return { skipped: true, reason: 'Worker claim superseded during execution' };
        }

        const sanitizedMessage = sanitizePayload(error.message);

        // Check if cancellation caused this failure or occurred concurrently
        const isCancelled =
          abortController.signal.aborted ||
          errorCode === 'JOB_CANCELLED' ||
          (await JobModel.findOne({ jobId }).select('status'))?.status === JobStatus.CANCELLED;

        if (isCancelled) {
          logger.info(`Job '${jobId}' halted due to cancellation. Skipping retries and DLQ quarantine.`);
          await JobModel.findOneAndUpdate(
            { jobId, status: { $ne: JobStatus.CANCELLED } },
            {
              $set: {
                status: JobStatus.CANCELLED,
                cancelledAt: new Date(),
              },
            }
          );
          return { cancelled: true, reason: 'Execution halted due to cancellation' };
        }

        // Evaluate Retry vs Dead-Letter Queue
        if (currentAttempt < mongoJob.maxAttempts) {
          const nextRetryDelayMs = backoffService.calculateBackoff(currentAttempt, {
            type: mongoJob.backoff?.type,
            delayMs: mongoJob.backoff?.delayMs,
            jitter: true,
          });

          const scheduledAt = new Date(Date.now() + nextRetryDelayMs);
          const errorDetails = {
            message: sanitizedMessage,
            stack: error.stack,
            code: errorCode || 'JOB_EXECUTION_FAILURE',
            failedAt: new Date(),
          };

          const retriedJob = await JobModel.findOneAndUpdate(
            claimFence,
            {
              $set: {
                status: JobStatus.RETRYING,
                scheduledAt,
                error: errorDetails,
                'executions.$[elem].status': 'FAILED',
                'executions.$[elem].completedAt': new Date().toISOString(),
                'executions.$[elem].durationMs': durationMs,
                'executions.$[elem].errorDetails': {
                  message: errorDetails.message,
                  stack: errorDetails.stack,
                  code: errorDetails.code,
                },
              },
              $push: {
                'executions.$[elem].logs': {
                  timestamp: new Date().toISOString(),
                  level: 'error',
                  message: `Attempt ${currentAttempt} failed: ${sanitizedMessage}. Next retry scheduled in ${nextRetryDelayMs}ms with jitter.`,
                },
              },
            },
            {
              arrayFilters: [{ 'elem.attemptNumber': currentAttempt }],
              new: true,
            }
          );

          if (!retriedJob) {
            logger.warn(`Stale worker claim ignored during retry transition for job '${jobId}'.`);
            return { skipped: true, reason: 'Worker claim superseded during failure handling' };
          }

          await eventPublisher.publishJobEvent(SocketEventName.JOB_RETRYING, {
            jobId: retriedJob.jobId,
            userId: retriedJob.userId.toString(),
            queueName: retriedJob.queueName,
            type: retriedJob.type,
            status: JobStatus.RETRYING,
            priority: retriedJob.priority,
            attemptsMade: currentAttempt,
            maxAttempts: retriedJob.maxAttempts,
            workerId: this.workerId,
            error: {
              message: sanitizedMessage,
              code: errorDetails.code,
            },
            scheduledAt: retriedJob.scheduledAt?.toISOString(),
          });
          logger.warn(
            `Job '${jobId}' failed attempt ${currentAttempt}/${mongoJob.maxAttempts}. State set to RETRYING with ${nextRetryDelayMs}ms backoff delay.`
          );
        } else {
          // Exhausted all attempts -> Route to Dead-Letter Queue (claim-fenced)
          await dlqService.quarantineJob(mongoJob, error, durationMs, {
            claimToken,
            claimGeneration,
            attemptNumber: currentAttempt,
          });
        }

        // Re-throw so BullMQ handles backoff delay or moves to failed state
        throw error;
      }
    } finally {
      this.activeAbortControllers.delete(jobId);
      this.activeJobs.delete(jobId);
    }
  }

  /**
   * Transitions a MongoDB job stuck in PROCESSING to DEAD_LETTER when BullMQ
   * terminally fails it due to exceeding maxStalledCount without invoking processJob.
   */
  public async handleTerminalStallFailure(bullJob: BullJob, err: Error): Promise<void> {
    const jobId = String(bullJob.data?.jobId || bullJob.id || '');
    if (!jobId) return;

    try {
      const mongoJob = await JobModel.findOne({ jobId, status: JobStatus.PROCESSING });
      if (!mongoJob) return;

      const lastExec = mongoJob.executions[mongoJob.executions.length - 1];
      const durationMs = mongoJob.startedAt
        ? Math.max(0, Date.now() - new Date(mongoJob.startedAt).getTime())
        : 0;

      const claimContext =
        mongoJob.claimToken && lastExec
          ? {
              claimToken: mongoJob.claimToken,
              claimGeneration: mongoJob.claimGeneration,
              attemptNumber: lastExec.attemptNumber,
            }
          : undefined;

      await dlqService.quarantineJob(mongoJob, err, durationMs, claimContext);
    } catch (quarantineErr) {
      logger.error(
        `Failed to quarantine stall-exhausted job '${jobId}' after BullMQ stall limit exceeded:`,
        quarantineErr
      );
    }
  }

  /**
   * Graceful worker shutdown: pauses intake, allows active jobs to finish, then closes workers.
   */
  public async shutdown(): Promise<void> {
    logger.info(`Shutting down WorkerManager [PID: ${process.pid}]...`);

    // 1. Pause all workers from accepting new jobs
    for (const [name, worker] of this.workers.entries()) {
      try {
        await worker.pause(true);
        logger.info(`Worker paused on queue '${name}'`);
      } catch (err) {
        logger.warn(`Error pausing worker on '${name}':`, err);
      }
    }

    // 2. Close workers
    for (const [name, worker] of this.workers.entries()) {
      try {
        await worker.close();
        logger.info(`Worker closed on queue '${name}'`);
      } catch (err) {
        logger.error(`Error closing worker on '${name}':`, err);
      }
    }

    this.workers.clear();
    logger.info('All background workers stopped gracefully');
  }
}

export const workerManager = WorkerManager.getInstance();
