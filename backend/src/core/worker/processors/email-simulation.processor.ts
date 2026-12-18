import { IJobProcessor } from '../processor.registry.js';
import { IJobDocument } from '../../../models/job.model.js';

export interface EmailJobPayload {
  to?: string;
  recipient?: string;
  subject?: string;
  template?: string;
  shouldFail?: boolean;
  failUntilAttempt?: number;
  simulateDelayMs?: number;
}

const MAX_SIMULATE_DELAY_MS = 30000;

async function waitWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  const clampedMs = Math.min(MAX_SIMULATE_DELAY_MS, Math.max(0, Math.floor(delayMs)));
  if (clampedMs <= 0) return;

  if (signal?.aborted) {
    throw new Error('Job execution aborted during simulated delay');
  }

  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Job execution aborted during simulated delay'));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, clampedMs);

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class EmailSimulationProcessor implements IJobProcessor {
  async process(
    job: IJobDocument,
    updateProgress: (percentage: number, logMessage?: string) => Promise<void>,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const payload = job.payload as EmailJobPayload;
    const recipient = payload.to || payload.recipient || 'noreply@taskflow.dev';
    const subject = payload.subject || 'TaskFlow Notification';
    const template = payload.template || 'default_alert';

    const startTime = Date.now();

    // Step 1: Validate recipient and render template (25%)
    await updateProgress(25, `Validating recipient format for: ${recipient}`);
    if (!recipient.includes('@')) {
      throw new Error(`Invalid email address: ${recipient}`);
    }

    // Step 2: Render email template (50%)
    await updateProgress(50, `Rendering email template: ${template} with subject "${subject}"`);

    if (typeof payload.simulateDelayMs === 'number' && payload.simulateDelayMs > 0) {
      await waitWithAbort(payload.simulateDelayMs, signal);
    }

    // Check if test-induced failure is requested
    const currentAttempt = (job.attemptsMade || 0) + 1;
    if (payload.shouldFail) {
      const failThreshold = payload.failUntilAttempt || 999;
      if (currentAttempt <= failThreshold) {
        throw new Error(
          `SMTP 503 Transient Relay Failure: Mailbox busy or connection timeout (Attempt ${currentAttempt})`
        );
      }
    }

    // Step 3: Connect to simulated SMTP relay (75%)
    await updateProgress(75, 'Connecting to SMTP relay server...');

    // Step 4: Dispatch email (100%)
    const messageId = `msg_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const durationMs = Date.now() - startTime;
    await updateProgress(100, `Email dispatched successfully. Message ID: ${messageId}`);

    return {
      messageId,
      recipient,
      subject,
      template,
      deliveredAt: new Date().toISOString(),
      durationMs,
      relayStatus: '250 2.0.0 Ok: queued for delivery',
    };
  }
}
