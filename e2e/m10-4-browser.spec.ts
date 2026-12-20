import { execFileSync } from 'node:child_process';
import { test, expect, Page } from '@playwright/test';

const BASE_URL = process.env.E2E_BASE_URL || 'http://localhost';
const COMPOSE_FILE = process.env.COMPOSE_FILE || 'docker-compose.yml';
const ENV_FILE = process.env.ENV_FILE || '.env';
const PASSWORD = 'M10_4_Browser!Pass99';

const runSuffix = Date.now();
const accounts = {
  dev: {
    name: 'M10.4 E2E Developer',
    email: `e2e_dev_${runSuffix}@taskflow.dev`,
    password: PASSWORD,
  },
  viewer: {
    name: 'M10.4 E2E Viewer',
    email: `e2e_viewer_${runSuffix}@taskflow.dev`,
    password: PASSWORD,
  },
  admin: {
    name: 'M10.4 E2E Admin',
    email: `e2e_admin_${runSuffix}@taskflow.dev`,
    password: PASSWORD,
  },
};

function runCompose(args: string[]): string {
  return execFileSync(
    'docker',
    ['compose', '-f', COMPOSE_FILE, '--env-file', ENV_FILE, ...args],
    { encoding: 'utf8' }
  ).trim();
}

function attachBrowserDiagnostics(page: Page, consoleErrors: string[], serverErrors: string[]) {
  page.on('pageerror', (err) => {
    consoleErrors.push(`pageerror: ${err.message}`);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(`console.error: ${msg.text()}`);
    }
  });
  page.on('response', (res) => {
    if (res.status() >= 500) {
      serverErrors.push(`HTTP ${res.status()} ${res.url()}`);
    }
  });
}

async function loginViaUI(page: Page, email: string, password: string) {
  await page.goto('/login');
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/dashboard/);
  await expect(page.getByText('WebSocket Connected')).toBeVisible();
  await expect(page.getByText('Real-Time Sync')).toBeVisible();
}

async function logoutViaUI(page: Page) {
  await page.getByRole('button', { name: 'Sign Out Session' }).click();
  await expect(page).toHaveURL(/\/login/);
  const storedToken = await page.evaluate(() => window.localStorage.getItem('tf_access_token'));
  expect(storedToken).toBeNull();
}

test.describe('M10.4 Real Browser End-to-End Validation', () => {
  test.beforeAll(async () => {
    // Wait until backend readiness probe is healthy
    for (let i = 0; i < 30; i += 1) {
      try {
        const res = await fetch(`${BASE_URL}/api/health/ready`);
        const json = (await res.json()) as { data?: { status?: string } };
        if (res.ok && json?.data?.status === 'healthy') break;
      } catch {
        // retry until backend responds through Nginx
      }
      await new Promise((r) => setTimeout(r, 1000));
    }

    // Seed Developer, Viewer, and Admin accounts so every test is isolated and independent
    for (const roleKey of ['dev', 'viewer', 'admin'] as const) {
      const acct = accounts[roleKey];
      const regRes = await fetch(`${BASE_URL}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: acct.name,
          email: acct.email,
          password: acct.password,
        }),
      });
      if (!regRes.ok) {
        throw new Error(`Failed seeding ${roleKey} account: HTTP ${regRes.status}`);
      }
      if (roleKey !== 'dev') {
        runCompose([
          'exec',
          '-T',
          'mongodb',
          'mongosh',
          'taskflow',
          '--quiet',
          '--eval',
          `db.users.updateOne({ email: "${acct.email}" }, { $set: { role: "${roleKey}" } })`,
        ]);
      }
    }
  });

  test.afterEach(async ({ page }, testInfo) => {
    if (testInfo.status !== testInfo.expectedStatus && process.env.GITHUB_ACTIONS === 'true') {
      const errMsg = testInfo.error?.message?.replace(/[\r\n]+/g, ' ').slice(0, 900) || 'Unknown error';
      const url = page.url();
      console.log(`::error title=M10.4 FAIL: ${testInfo.title}::url=${url} | ${errMsg}`);
    }
  });

  test('1. Protected routes, registration, invalid login, and authenticated session reload', async ({ page }) => {
    const consoleErrors: string[] = [];
    const serverErrors: string[] = [];
    attachBrowserDiagnostics(page, consoleErrors, serverErrors);

    // Protected route redirects unauthenticated users to /login
    await page.goto('/jobs');
    await expect(page).toHaveURL(/\/login/);

    // Invalid login surfaces user-friendly alert without 5xx crash
    await page.locator('input[type="email"]').fill('nonexistent@taskflow.dev');
    await page.locator('input[type="password"]').fill('WrongPassword123!');
    await page.locator('button[type="submit"]').click();
    await expect(page.getByText('Invalid email or password')).toBeVisible();

    // Real user registration flow via /register using an isolated test account
    const regUser = {
      name: 'M10.4 Register User',
      email: `e2e_reg_${runSuffix}@taskflow.dev`,
      password: PASSWORD,
    };
    await page.goto('/register');
    await page.locator('input[placeholder="Ada Lovelace"]').fill(regUser.name);
    await page.locator('input[type="email"]').fill(regUser.email);
    await page.locator('input[type="password"]').fill(regUser.password);
    await page.getByRole('button', { name: 'Create Account' }).click();

    await expect(page).toHaveURL(/\/dashboard/);
    await expect(page.locator('header').getByText('developer', { exact: false })).toBeVisible();
    await expect(page.getByText('WebSocket Connected')).toBeVisible();

    // Reload preserves authenticated session via HttpOnly refresh / persisted token
    await page.reload();
    await expect(page).toHaveURL(/\/dashboard/);
    await expect(page.getByRole('heading', { name: 'Mission Control Overview' })).toBeVisible();
    await expect(page.getByText('WebSocket Connected')).toBeVisible();

    await logoutViaUI(page);
    expect(serverErrors).toEqual([]);
    expect(consoleErrors.filter((e) => !e.includes('status of 401'))).toEqual([]);
  });

  test('2. Role-aware UI & API enforcement across Viewer, Developer, and Admin', async ({ page }) => {
    const consoleErrors: string[] = [];
    const serverErrors: string[] = [];
    attachBrowserDiagnostics(page, consoleErrors, serverErrors);

    // Viewer role checks
    await loginViaUI(page, accounts.viewer.email, accounts.viewer.password);
    await expect(page.locator('header').getByText('viewer', { exact: false })).toBeVisible();

    await page.getByRole('link', { name: 'Jobs', exact: true }).click();
    await expect(page).toHaveURL(/\/jobs/);
    await expect(page.getByText('Read-Only Viewer')).toBeVisible();
    await expect(page.getByRole('button', { name: /Submit New Job/i })).toHaveCount(0);

    await page.getByRole('link', { name: 'Dead Letter Queue' }).click();
    await expect(page).toHaveURL(/\/dlq/);
    await expect(page.getByText('Read-Only Viewer')).toBeVisible();
    await expect(page.getByRole('button', { name: /Bulk Redrive All/i })).toHaveCount(0);

    await page.getByRole('link', { name: 'Queues', exact: true }).click();
    await expect(page).toHaveURL(/\/queues/);
    await expect(page.getByRole('button', { name: /Create Queue/i })).toHaveCount(0);

    // Verify backend API independently rejects unauthorized Viewer mutation
    const viewerStatus = await page.evaluate(async () => {
      const token = window.localStorage.getItem('tf_access_token');
      const res = await fetch('/api/jobs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          name: 'Blocked Viewer Job',
          type: 'EMAIL_SIMULATION',
          payload: { recipient: 'v@taskflow.dev' },
        }),
      });
      return res.status;
    });
    expect(viewerStatus).toBe(403);
    await logoutViaUI(page);

    // Developer role checks (can submit jobs, cannot create queues)
    await loginViaUI(page, accounts.dev.email, accounts.dev.password);
    await page.getByRole('link', { name: 'Queues', exact: true }).click();
    await expect(page).toHaveURL(/\/queues/);
    await expect(page.getByRole('button', { name: /Create Queue/i })).toHaveCount(0);
    await page.getByRole('link', { name: 'Jobs', exact: true }).click();
    await expect(page.getByRole('button', { name: /Submit New Job/i })).toBeVisible();
    await logoutViaUI(page);

    // Admin role checks (can access admin queue creation)
    await loginViaUI(page, accounts.admin.email, accounts.admin.password);
    await page.getByRole('link', { name: 'Queues', exact: true }).click();
    await expect(page).toHaveURL(/\/queues/);
    const createQueueBtn = page.getByRole('button', { name: /Create Queue/i });
    await expect(createQueueBtn).toBeVisible();
    await createQueueBtn.click();

    const customQueueName = `e2equeue${runSuffix}`;
    await page.locator('input[placeholder*="notifications"]').fill(customQueueName);
    await page.locator('input[placeholder*="High-priority"]').fill('Browser E2E custom queue');
    await page.getByRole('button', { name: 'Initialize Queue' }).click();
    await expect(page.getByText(customQueueName).first()).toBeVisible();

    await logoutViaUI(page);
    expect(serverErrors).toEqual([]);
    expect(
      consoleErrors.filter((e) => !e.includes('status of 401') && !e.includes('status of 403'))
    ).toEqual([]);
  });

  test('3. Job submission, real-time Socket.io progress/completion, retry/DLQ, redrive & logout protection', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const serverErrors: string[] = [];
    attachBrowserDiagnostics(page, consoleErrors, serverErrors);

    await loginViaUI(page, accounts.dev.email, accounts.dev.password);

    // Navigate to Jobs page and submit an active job with live Socket.io progress
    await page.getByRole('link', { name: 'Jobs', exact: true }).click();
    await expect(page).toHaveURL(/\/jobs/);
    await page.getByRole('button', { name: /Submit New Job/i }).click();

    const submitModal = page.locator('div.fixed', {
      has: page.getByRole('heading', { name: 'Submit Background Job' }),
    });
    const liveJobName = `E2E Live Progress Job ${runSuffix}`;
    const nameInput = submitModal.locator('div:has(> label:has-text("Job Name")) input');
    await nameInput.fill(liveJobName);

    await submitModal.locator('textarea').fill(
      JSON.stringify(
        {
          recipient: 'e2e-live@taskflow.dev',
          subject: 'Real-Time Browser Progress',
          simulateDelayMs: 2000,
          shouldFail: false,
        },
        null,
        2
      )
    );
    await submitModal.getByRole('button', { name: /Dispatch Job/i }).click();

    // JobDetailModal opens and transitions live via Socket.io without reloading
    const liveModal = page.locator('div.fixed', { has: page.getByRole('heading', { name: liveJobName }) });
    await expect(liveModal).toBeVisible();
    await expect(liveModal.locator('span').filter({ hasText: /^COMPLETED$/ }).first()).toBeVisible({
      timeout: 30000,
    });
    await expect(liveModal.getByText('100%', { exact: true }).first()).toBeVisible();
    await liveModal.locator('button').first().click();
    await expect(page.getByRole('heading', { name: liveJobName })).toHaveCount(0);

    // Submit a job that retries and eventually exhausts retries into DEAD_LETTER
    await page.getByRole('button', { name: /Submit New Job/i }).click();
    const dlqJobName = `E2E DLQ Poison Job ${runSuffix}`;
    await nameInput.fill(dlqJobName);
    const maxRetriesInput = submitModal.locator('div:has(> label:has-text("Max Retries")) input');
    await maxRetriesInput.fill('2');
    await submitModal.locator('textarea').fill(
      JSON.stringify(
        {
          recipient: 'e2e-dlq@taskflow.dev',
          subject: 'DLQ E2E Validation',
          shouldFail: true,
          failUntilAttempt: 99,
        },
        null,
        2
      )
    );
    await submitModal.getByRole('button', { name: /Dispatch Job/i }).click();

    const dlqModal = page.locator('div.fixed', { has: page.getByRole('heading', { name: dlqJobName }) });
    await expect(dlqModal).toBeVisible();
    await expect(dlqModal.locator('span').filter({ hasText: /^DEAD_LETTER$/ }).first()).toBeVisible({
      timeout: 30000,
    });
    await dlqModal.locator('button').first().click();

    // Verify failure & retry count visibility in Jobs table
    const jobsRow = page.locator('tr', { hasText: dlqJobName });
    await expect(jobsRow.getByText('DEAD_LETTER').first()).toBeVisible();
    await expect(jobsRow.getByText('2 / 2').first()).toBeVisible();

    // Navigate to DLQ page, verify quarantined record + failure trace, and perform authorized redrive
    await page.getByRole('link', { name: 'Dead Letter Queue' }).click();
    await expect(page).toHaveURL(/\/dlq/);
    const dlqRow = page.locator('tr', { hasText: dlqJobName });
    await expect(dlqRow).toBeVisible();
    await expect(dlqRow.getByText(/SMTP 503 Transient Relay Failure/).first()).toBeVisible();
    await expect(dlqRow.getByText('2 / 2').first()).toBeVisible();

    await dlqRow.getByRole('button', { name: /Redrive/i }).click();
    await expect(page.getByText(new RegExp(`Job ${dlqJobName} successfully re-enqueued`, 'i'))).toBeVisible();

    // Logout and verify protected routes block direct access afterward
    await logoutViaUI(page);
    await page.goto('/dlq');
    await expect(page).toHaveURL(/\/login/);

    expect(consoleErrors.filter((e) => !e.includes('status of 401'))).toEqual([]);
    expect(serverErrors).toEqual([]);
  });

  test('4. Job cancellation workflow and WebSocket disconnect/reconnect recovery', async ({ page }) => {
    const consoleErrors: string[] = [];
    const serverErrors: string[] = [];
    attachBrowserDiagnostics(page, consoleErrors, serverErrors);

    await loginViaUI(page, accounts.dev.email, accounts.dev.password);
    await page.getByRole('link', { name: 'Jobs', exact: true }).click();
    await expect(page).toHaveURL(/\/jobs/);
    await expect(page.getByText('Real-Time Sync')).toBeVisible();

    // Submit a delayed job and cancel it through the JobDetailModal UI
    await page.getByRole('button', { name: /Submit New Job/i }).click();
    const submitModal = page.locator('div.fixed', {
      has: page.getByRole('heading', { name: 'Submit Background Job' }),
    });
    const cancelJobName = `E2E Cancel Job ${runSuffix}`;
    await submitModal.locator('div:has(> label:has-text("Job Name")) input').fill(cancelJobName);
    await submitModal.locator('div:has(> label:has-text("Delay (ms)")) input').fill('30000');
    await submitModal.getByRole('button', { name: /Dispatch Job/i }).click();

    const detailModal = page.locator('div.fixed', { has: page.getByRole('heading', { name: cancelJobName }) });
    await expect(detailModal).toBeVisible();
    await expect(detailModal.locator('span').filter({ hasText: /^DELAYED$/ }).first()).toBeVisible();

    await detailModal.getByRole('button', { name: 'Cancel Job' }).click();
    await expect(detailModal.locator('span').filter({ hasText: /^CANCELLED$/ }).first()).toBeVisible({
      timeout: 15000,
    });
    await detailModal.getByRole('button', { name: 'Close' }).click();
    await expect(page.locator('tr', { hasText: cancelJobName }).getByText('CANCELLED').first()).toBeVisible();

    expect(consoleErrors.filter((e) => !e.includes('status of 401'))).toEqual([]);
    expect(serverErrors).toEqual([]);

    // Restart backend API container while browser is connected and verify WebSocket recovery
    runCompose(['restart', 'backend']);
    await expect(page.getByText('Real-Time Sync')).toBeVisible({ timeout: 45000 });
    await expect(page.getByText('WebSocket Connected')).toBeVisible({ timeout: 15000 });

    // Confirm dashboard state remains interactive after reconnect
    await page.reload();
    await expect(page).toHaveURL(/\/jobs/);
    await expect(page.locator('tr', { hasText: cancelJobName }).getByText('CANCELLED').first()).toBeVisible({
      timeout: 15000,
    });
  });
});
