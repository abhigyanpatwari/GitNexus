import { expect, test } from '@playwright/test';

const backend = process.env.BACKEND_URL ?? 'http://localhost:4747';
const probe = 'RETURN 1';
const query = 'RETURN 42 AS answer';
const message = 'Too many requests, please try again later.';

// CI provisions an indexed fixture. Even with query interception the
// local browser tests require live repo and heartbeat APIs.
test.beforeAll(async ({ baseURL }) => {
  if (process.env.E2E || process.env.CI) return;
  const frontend = await fetch(baseURL ?? 'http://localhost:5173', {
    method: 'HEAD',
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined);
  // A local backend can run without Vite. These tests need the query UI to be reachable.
  test.skip(!frontend?.ok, 'A running GitNexus web frontend is required');
  const response = await fetch(backend + '/api/repos', {
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined);
  if (!response?.ok) {
    // Local runs still need a live backend for repository discovery and heartbeats.
    test.skip(true, 'A running GitNexus backend is required');
    return;
  }
  const repos = await response.json();
  // An empty local registry never opens the query panel. CI always supplies a fixture.
  test.skip(Array.isArray(repos) && repos.length === 0, 'An indexed repository is required');
});

for (const limited of ['readiness', 'Run preflight', 'Run'] as const) {
  test(`a throttled ${limited} rechecks readiness without replaying the query`, async ({
    page,
  }) => {
    const beforeRetry = [probe];
    if (limited !== 'readiness') beforeRetry.push(probe);
    if (limited === 'Run') beforeRetry.push(query);
    const unsent = page.getByRole('alert').filter({ hasText: /query was not sent.*Run again/i });
    const requests: string[] = [];
    const recovery = Promise.withResolvers<void>();

    // The landing page probes its stored backend even during ?server= auto-connect.
    await page.addInitScript((url) => localStorage.setItem('gitnexus-backend-url', url), backend);
    const now = Date.now();
    await page.clock.install({ time: now });
    await page.clock.pauseAt(now + 5_000);

    // Keep the live repo, health and heartbeat. Control just the query budget so
    // this test cannot consume the other browser tests' allowance.
    await page.route(`${backend}/api/query`, async (route) => {
      const { cypher } = route.request().postDataJSON();
      requests.push(cypher);
      if (requests.length === beforeRetry.length) {
        await route.fulfill({
          status: 429,
          headers: {
            'Access-Control-Expose-Headers': 'Retry-After, RateLimit, RateLimit-Policy',
            'Retry-After': '45',
            RateLimit: 'limit=60, remaining=0, reset=45',
            'RateLimit-Policy': '60;w=60',
          },
          json: { error: message },
        });
        return;
      }
      if (requests.length === beforeRetry.length + 1) await recovery.promise;
      await route.fulfill({ json: { result: cypher === probe ? [{ '1': 1 }] : [{ answer: 42 }] } });
    });

    const throttled = page.waitForResponse(
      (response) => response.url() === `${backend}/api/query` && response.status() === 429,
    );
    await page.goto(`/?server=${encodeURIComponent(backend)}&skipGraph=1&lng=en`);
    if (limited !== 'readiness') {
      await expect(page.getByTestId('status-ready')).toBeVisible({ timeout: 30_000 });
    }
    await page.getByRole('button', { name: 'Query', exact: true }).click();
    const input = page.getByPlaceholder(/MATCH \(n:Function\)/);
    const run = page.getByRole('button', { name: /^Run(?:\s*⌘↵)?$/ });
    await input.fill(query);
    if (limited === 'Run preflight') {
      await input.press('Control+Enter');
      await expect(unsent).toBeVisible();
    } else if (limited === 'Run') {
      await run.click();
      await expect(page.getByText(message)).toBeVisible();
    }
    // Readiness probes cancel the unused body once the 429 headers arrive.
    // Waiting for body completion can hang even after the cooldown starts.
    await throttled;
    expect(requests).toEqual(beforeRetry);
    await expect(page.getByTestId('status-query-checking')).toBeVisible();
    await expect(run).toBeDisabled();
    await input.press('Control+Enter');
    await page.clock.runFor(44_999);
    expect(requests).toEqual(beforeRetry);
    await expect(run).toBeDisabled();

    if (limited !== 'Run') {
      await page.clock.runFor(45_249 - 44_999);
      expect(requests).toEqual(beforeRetry);
      await expect(run).toBeDisabled();
    }
    await page.clock.runFor(1);
    const afterRetry = [...beforeRetry, probe];
    await expect.poll(() => requests).toEqual(afterRetry);
    await expect(run).toBeDisabled();
    recovery.resolve();
    await expect(page.getByTestId('status-ready')).toBeVisible();
    await expect(run).toBeEnabled();
    await expect(page.getByText(message)).toHaveCount(0);
    if (limited === 'Run preflight') await expect(unsent).toBeVisible();
    await expect(input).toHaveValue(query);
    await page.clock.runFor(60_000);
    expect(requests).toEqual(afterRetry);
    await run.click();
    await expect(page.getByRole('cell', { name: '42' })).toBeVisible();
    await expect(unsent).toHaveCount(0);
    expect(requests).toEqual([...afterRetry, probe, query]);
  });
}

test('repeated analysis throttling preserves the caret and a heartbeat drop keeps focus in the banner', async ({
  page,
}) => {
  // Replacing the active index retires its query editor. Throttle a
  // different destination so the user can keep editing the live graph.
  const sibling = {
    name: 'query-candidate',
    path: '/repos/query-candidate',
    indexedAt: '2026-01-01T00:00:00Z',
  };
  await page.route(
    (url) => url.pathname === '/api/repos',
    async (route) => {
      const response = await route.fetch();
      const repos = await response.json();
      await route.fulfill({ response, json: [...repos, sibling] });
    },
  );
  const complete = Promise.withResolvers<void>();
  const secondLimit = Promise.withResolvers<void>();
  const disconnect = Promise.withResolvers<void>();
  const requests: string[] = [];
  await page.addInitScript((url) => localStorage.setItem('gitnexus-backend-url', url), backend);
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 5_000);
  await page.route(`${backend}/api/query`, (route) => {
    requests.push(route.request().postDataJSON().cypher);
    return route.fulfill({ json: { result: [] } });
  });
  await page.route(`${backend}/api/analyze`, (route) =>
    route.fulfill({ json: { jobId: 'focus', status: 'running' } }),
  );
  await page.route(`${backend}/api/analyze/focus/progress`, async (route) => {
    await complete.promise;
    await route.fulfill({
      contentType: 'text/event-stream',
      body: 'event: complete\ndata: {}\n\n',
    });
  });
  await page.route(
    `${backend}/api/heartbeat`,
    async (route) => {
      await disconnect.promise;
      await route.abort('connectionfailed');
    },
    { times: 1 },
  );
  await page.goto(`/?server=${encodeURIComponent(backend)}&skipGraph=1&lng=en`);
  await expect(page.getByTestId('status-ready')).toBeVisible({ timeout: 30_000 });
  let attempts = 0;
  await page.route(
    (url) => url.pathname === '/api/repo',
    async (route) => {
      expect(new URL(route.request().url()).searchParams.get('repo')).toBe(sibling.path);
      if (++attempts === 2) await secondLimit.promise;
      await route.fulfill({
        status: 429,
        headers: { 'Access-Control-Expose-Headers': 'Retry-After', 'Retry-After': '45' },
        json: { error: message },
      });
    },
  );
  await page.getByTestId('repo-switcher-trigger').click();
  await page.getByTitle('Re-analyze ' + sibling.name).click();
  await page.getByRole('button', { name: 'Query', exact: true }).click();
  const input = page.getByPlaceholder(/MATCH \(n:Function\)/);
  await input.fill('RETURN 42');
  await page.keyboard.press('End');
  complete.resolve();
  const retry = page.getByRole('button', { name: 'Retry', exact: true });
  const timer = page.getByRole('timer');
  // Retry is also aria-disabled during the request. Wait for the response
  // and its deadline before advancing the browser clock.
  await expect(timer).toContainText('45s');
  await expect(retry).toBeDisabled();
  await page.clock.fastForward(45_000);
  await expect(retry).toBeEnabled();
  await retry.press('Enter');
  await expect(input).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(input).toHaveJSProperty('selectionStart', 8);
  await expect(timer).toHaveCount(0);
  secondLimit.resolve();
  await expect(timer).toContainText('45s');
  await expect(retry).toBeDisabled();
  await expect(input).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(input).toHaveValue('RETURN 4\n2');

  await page.clock.fastForward(44_999);
  await expect(timer).toContainText('1s');
  await expect(retry).toBeDisabled();
  await page.clock.fastForward(1);
  await expect(retry).toBeEnabled();
  await retry.focus();
  await expect(retry).toBeFocused();
  disconnect.resolve();
  await expect(retry).toBeDisabled();
  const dismiss = page.getByRole('button', { name: 'Dismiss', exact: true });
  await expect(dismiss).toBeFocused();
  await page.clock.fastForward(1_000);
  await expect(retry).toBeEnabled();
  await expect(dismiss).toBeFocused();
  expect(attempts).toBe(2);
  expect(requests).toContain(probe);
  expect(requests.every((cypher) => cypher === probe)).toBe(true);
});
