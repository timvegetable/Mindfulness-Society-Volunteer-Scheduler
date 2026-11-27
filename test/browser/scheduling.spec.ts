import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

declare global {
  interface Window { longestGap: number }
}

async function checkLayout(page: Page) {
  await expect(page.locator('.content')).toHaveAttribute('aria-busy', 'false');
  await page.getByRole('button', { name: 'Check current view', exact: true }).click();
  const report = JSON.parse(await page.locator('#layout-result').innerText());
  expect(report.failures).toEqual([]);
  expect(report.result).toBe('PASS');
  expect(report.viewport).toEqual(page.viewportSize());
}

test('automated browser checks serve built assets without a source or hot-reload endpoint', async ({ request }) => {
  for (const path of ['/__browser-check', '/__role-check']) {
    const response = await request.get(path);
    expect(response.ok()).toBe(true);
    const html = await response.text();
    expect(html).toContain('/assets/');
    expect(html).not.toContain('/@vite/client');
  }
  expect((await request.get('/src/client/app.ts')).status()).toBe(404);
});

test('workspace tables stay contained and schedule preview returns to published state', async ({ page }) => {
  const errors: Array<string> = [];
  page.on('pageerror', error => errors.push(error.message));
  // Layout uses the system fallback in CI; no third-party network is needed.
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  const viewport = page.viewportSize()!;
  await page.goto(`/__browser-check?width=${viewport.width}&height=${viewport.height}`);
  await expect(page.getByRole('heading', { name: 'Session schedule', exact: true })).toBeVisible();
  await expect(page.locator('.schedule-panel tbody tr').first()).toContainText('Synthetic Center');
  await expect(page.locator('.schedule-panel tbody')).not.toContainText('Synthetic session 1');
  const logo = page.locator('.brand-logo');
  await expect(logo).toBeVisible();
  await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
  await checkLayout(page);

  await page.getByRole('button', { name: 'Preview schedule', exact: true }).click();
  await page.getByRole('button', { name: 'Changes · 0', exact: true }).click();
  await expect(page.getByText('No staffing changes. The preview matches the current schedule.', { exact: true })).toBeVisible();
  await checkLayout(page);
  await page.getByText('Show unchanged sessions', { exact: true }).click();
  await checkLayout(page);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Schedule preview', exact: true })).toBeVisible();
  await expect(page.locator('.schedule-panel tbody tr').first()).toContainText('Synthetic Center');
  await expect(page.getByRole('button', { name: 'Publish schedule', exact: true })).toBeEnabled();
  await checkLayout(page);
  await page.getByRole('button', { name: 'Published', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Session schedule', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Publish schedule', exact: true })).toBeEnabled();
  await checkLayout(page);

  const region = page.getByRole('region');
  await region.focus();
  await expect(region).toBeFocused();
  await expect.poll(() => region.evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1);
  await expect(page.locator('.session-status')).toHaveCount(40);
  await expect(page.locator('.brand-badge .brand-logo')).toBeVisible();
  const horizontalOverflow = await region.evaluate(element => element.scrollWidth > element.clientWidth);
  expect(horizontalOverflow).toBe(viewport.width < 1000);
  await region.press('ArrowRight');
  await expect.poll(() => region.evaluate(element => element.scrollLeft > 0)).toBe(horizontalOverflow);

  // The synthetic harness declines discard confirmation; retain the reviewed preview.
  await page.getByRole('button', { name: 'Availability sync', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Session schedule', exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: 'Availability sync', exact: true }).click();
  await expect(page.getByLabel('WhenIsGood results code')).toHaveCount(0);
  await page.getByRole('button', { name: 'Sync now', exact: true }).click();
  await expect(page.locator('.table-scroll')).toHaveCount(1);
  await checkLayout(page);
  const syncRegion = page.getByRole('region');
  await syncRegion.focus();
  const header = syncRegion.locator('th').first();
  const headerTop = await header.evaluate(element => element.getBoundingClientRect().top);
  await syncRegion.press('End');
  await expect.poll(() => syncRegion.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  expect(Math.abs(await header.evaluate(element => element.getBoundingClientRect().top) - headerTop)).toBeLessThan(2);
  await page.getByRole('button', { name: 'Insights', exact: true }).click();
  await expect(page.locator('.table-scroll')).toHaveCount(2);
  await checkLayout(page);
  await page.getByRole('button', { name: 'Center proposals', exact: true }).click();
  await expect(page.locator('.table-scroll')).toHaveCount(1);
  await checkLayout(page);
  expect(errors).toEqual([]);
});

test('schedule comparison drops sessions that elapsed after the published view loaded', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-10-04T11:58:00.000Z') });
  await page.goto('/__browser-check?elapsed-comparison=1');
  const panel = page.locator('.schedule-panel');
  const elapsedRow = panel.locator('tbody tr').filter({ hasText: '7:59 AM' });
  await expect(elapsedRow).toHaveCount(1);
  await expect(elapsedRow.locator('td').nth(2)).toContainText('Synthetic Volunteer 01');

  await page.clock.setSystemTime(new Date('2026-10-04T12:00:00.000Z'));
  await page.getByRole('button', { name: 'Preview schedule', exact: true }).click();
  const changes = page.getByRole('button', { name: 'Changes · 0', exact: true });
  await expect(changes).toBeVisible();
  await changes.click();
  await expect(panel.getByText('No staffing changes. The preview matches the current schedule.', { exact: true })).toBeVisible();
});

test('the preview says it is optimizing, keeps the page responsive, and says when the search stopped at its limit', async ({ page }) => {
  const viewport = page.viewportSize()!;
  await page.goto(`/__browser-check?spring-crowd=1&width=${viewport.width}&height=${viewport.height}`);
  await expect(page.getByRole('heading', { name: 'Session schedule', exact: true })).toBeVisible();
  // Records the longest gap between timer ticks while the search runs: a blocked page would stall them.
  await page.evaluate(() => {
    window.longestGap = 0; let last = performance.now();
    setInterval(() => { const now = performance.now(); window.longestGap = Math.max(window.longestGap, now - last); last = now; }, 10);
  });
  await page.getByRole('button', { name: 'Preview schedule', exact: true }).click();
  const searching = page.getByRole('status').filter({ hasText: 'Optimizing…' });
  await expect(searching).toBeVisible();
  const limit = page.getByText('Stopped at the search limit. This schedule is valid and at least as good as the old scheduler, but may not be the best possible.', { exact: true });
  await expect(limit).toBeVisible({ timeout: 30_000 });
  await expect(searching).toBeHidden();
  expect(await page.evaluate(() => window.longestGap)).toBeLessThan(250);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(limit).toBeVisible();
  await expect(page.locator('.schedule-panel tbody tr').first()).toContainText('Synthetic Center');
  await checkLayout(page);
  await page.getByRole('button', { name: 'Published', exact: true }).click();
  await expect(limit).toBeHidden();
});

test('admin empty schedule states describe the lack of upcoming sessions', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-10-04T12:00:00.000Z') });
  await page.goto('/__browser-check?future-empty=1');
  const panel = page.locator('.schedule-panel');
  await expect(panel.getByText('No upcoming sessions.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Preview schedule', exact: true }).click();
  await expect(panel.getByText('No upcoming sessions to preview.', { exact: true })).toBeVisible();
});

test('weekly schedule groups disclose their finite dates in published and preview views', async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  const viewport = page.viewportSize()!;
  await page.goto(`/__browser-check?weekly-schedule=1&width=${viewport.width}&height=${viewport.height}`);
  const panel = page.locator('.schedule-panel');
  const firstGroup = () => panel.locator('tbody tr').first().locator('.schedule-session');
  const tableRegion = () => panel.locator('.table-scroll');
  const inspectDates = async () => {
    await expect(panel.locator('tbody tr')).toHaveCount(38);
    await expect(firstGroup().locator('.session-name')).toHaveText('Synthetic Center');
    await expect(firstGroup().locator('.session-time')).toHaveText('Friday · 9:00 AM–10:00 AM');
    const details = firstGroup().locator('details.schedule-dates');
    const summary = details.locator('summary');
    await expect(summary).toHaveText('View 3 dates · Oct 2, 2026 to Oct 16, 2026');
    await expect(details.locator('li')).toHaveCount(3);
    await expect(details.locator('li').first()).toBeHidden();
    await tableRegion().focus();
    await page.keyboard.press('Tab');
    await expect(summary).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(details).toHaveAttribute('open', '');
    await expect(details.getByText('Friday, October 2, 2026', { exact: true })).toBeVisible();
    await expect(details.getByText('Friday, October 9, 2026', { exact: true })).toBeVisible();
    await expect(details.getByText('Friday, October 16, 2026', { exact: true })).toBeVisible();
  };

  await inspectDates();
  await checkLayout(page);
  await page.getByRole('button', { name: 'Preview schedule', exact: true }).click();
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Schedule preview', exact: true })).toBeVisible();
  await inspectDates();
  await checkLayout(page);
  await page.getByRole('button', { name: 'Published', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Session schedule', exact: true })).toBeVisible();
  await inspectDates();
  await checkLayout(page);
});

test('weekly schedule keeps dates with different staffing visible in published and preview views', async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  const viewport = page.viewportSize()!;
  await page.goto(`/__browser-check?weekly-schedule=1&rotating-weekly=1&width=${viewport.width}&height=${viewport.height}`);
  const panel = page.locator('.schedule-panel');
  const inspectStaffing = async (published: boolean) => {
    const rows = panel.locator('tbody tr');
    await expect(rows).toHaveCount(40);
    const expected = [
      ['2026-10-02', 'Synthetic Volunteer 01, Synthetic Volunteer 02'],
      ['2026-10-09', 'Synthetic Volunteer 01, Synthetic Volunteer 03'],
      ['2026-10-16', 'Synthetic Volunteer 02, Synthetic Volunteer 03'],
    ];
    for (const [index, [date, assigned]] of expected.entries()) {
      const row = rows.nth(index);
      await expect(row.locator('.session-time')).toHaveText(`${date} · 9:00 AM–10:00 AM`);
      await expect(row.locator('details.schedule-dates')).toHaveCount(0);
      await expect(row.locator('td').nth(published ? 2 : 1)).toHaveText(assigned!);
    }
  };

  await inspectStaffing(true);
  await checkLayout(page);
  await page.getByRole('button', { name: 'Preview schedule', exact: true }).click();
  await inspectStaffing(false);
  await checkLayout(page);
  await page.getByRole('button', { name: 'Published', exact: true }).click();
  await inspectStaffing(true);
  await checkLayout(page);
});


test('admin reload keeps the current reading position', async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.goto('/__browser-check?latency=50');
  for (const view of ['Schedule', 'Insights', 'Center proposals']) {
    await page.getByRole('button', { name: view, exact: true }).click();
    await expect(page.locator('.content')).toHaveAttribute('aria-busy', 'false');
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const before = await page.evaluate(() => window.scrollY);
    // Programmatic activation avoids scrolling up to the navigation button first.
    await page.getByRole('button', { name: 'Reload view', exact: true }).evaluate(node => (node as HTMLButtonElement).click());
    await expect(page.locator('.content')).toHaveAttribute('aria-busy', 'false');
    expect(Math.abs(await page.evaluate(() => window.scrollY) - before)).toBeLessThanOrEqual(2);
  }
});


test('administrator sees automatic synchronization status and pending submissions without a preview step', async ({ page }) => {
  await page.clock.install();
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.goto('/__browser-check');
  await page.getByRole('button', { name: 'Availability sync', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Availability sync', exact: true })).toBeVisible();
  await expect(page.getByText(/Last successful sync:/)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Participants needing attention', exact: true })).toBeVisible();
  await expect(page.locator('.pending-participants tbody tr')).toHaveCount(40);
  await expect(page.getByRole('button', { name: 'Promote matched availability' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sync now', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Availability check queued');
  await expect(page.getByText('An availability check is queued. Use Reload view to see its result.', { exact: true })).toBeVisible();
  const reads = await page.locator('#sync-read-count').innerText();
  await page.clock.fastForward(60_000);
  await expect(page.locator('#sync-read-count')).toHaveText(reads);
  await page.getByRole('button', { name: 'Reload view', exact: true }).click();
  await expect(page.getByText('An availability check is queued. Use Reload view to see its result.', { exact: true })).toBeVisible();
  await expect(page.locator('#sync-read-count')).toHaveText(String(Number(reads) + 1));
});

test('an administrator corrects a volunteer name and email in the Volunteers tab', async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  const viewport = page.viewportSize()!;
  await page.goto(`/__browser-check?width=${viewport.width}&height=${viewport.height}`);
  await page.getByRole('button', { name: 'Volunteers', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Volunteers', exact: true })).toBeVisible();
  const rows = page.locator('.volunteers-panel tbody tr');
  await expect(rows).toHaveCount(40);
  await checkLayout(page);
  const row = rows.filter({ hasText: 'Synthetic Volunteer 01' });
  await expect(row).toContainText('volunteer0@example.test');
  await expect(row).toContainText('active');
  await row.getByRole('button', { name: 'Edit', exact: true }).click();
  const name = page.getByLabel('Name for Synthetic Volunteer 01', { exact: true });
  await expect(name).toBeFocused();
  const editing = rows.filter({ has: name });
  await name.fill('Synthetic Volunteer Corrected');
  await editing.getByLabel('Email for Synthetic Volunteer 01', { exact: true }).fill('corrected@example.test');
  await editing.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Volunteer details saved.');
  const saved = rows.filter({ hasText: 'Synthetic Volunteer Corrected' });
  await expect(saved).toContainText('corrected@example.test');
  await expect(saved.getByRole('button', { name: 'Edit', exact: true })).toBeFocused();
  await page.getByText('Change history', { exact: true }).click();
  await expect(page.locator('.volunteer-changes')).toContainText('Showing all 1 change.');
  const changes = page.locator('.volunteer-changes tbody tr');
  await expect(changes).toHaveCount(1);
  await expect(changes.first()).toContainText('admin@example.test');
  await expect(changes.first()).toContainText('Synthetic Volunteer Corrected');
  await expect(changes.first()).toContainText('name: Synthetic Volunteer 01 → Synthetic Volunteer Corrected');
  await expect(changes.first()).toContainText('email: volunteer0@example.test → corrected@example.test');
  await expect(rows.filter({ hasText: 'volunteer0@example.test' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Reload view', exact: true }).click();
  await expect(rows.filter({ hasText: 'Synthetic Volunteer Corrected' })).toContainText('corrected@example.test');
  await checkLayout(page);
});

test('an administrator adds a volunteer in the Volunteers tab and can link it in Availability sync', async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  const viewport = page.viewportSize()!;
  await page.goto(`/__browser-check?width=${viewport.width}&height=${viewport.height}`);
  await page.getByRole('button', { name: 'Volunteers', exact: true }).click();
  const rows = page.locator('.volunteers-panel tbody tr');
  await expect(rows).toHaveCount(40);
  await checkLayout(page);
  const adder = page.getByRole('form', { name: 'Add volunteer', exact: true });
  await adder.getByLabel('Name', { exact: true }).fill('Synthetic Added Volunteer');
  await adder.getByLabel('Email', { exact: true }).fill('added@example.test');
  await adder.getByRole('button', { name: 'Add volunteer', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Volunteer added.');
  await expect(rows).toHaveCount(41);
  const added = rows.filter({ hasText: 'Synthetic Added Volunteer' });
  await expect(added).toContainText('added@example.test');
  await expect(added).toContainText('newly-joined');
  await expect(added.getByRole('button', { name: 'Edit', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Reload view', exact: true }).click();
  await expect(rows.filter({ hasText: 'Synthetic Added Volunteer' })).toContainText('added@example.test');
  await checkLayout(page);
  await page.getByRole('button', { name: 'Availability sync', exact: true }).click();
  await expect(page.locator('.pending-participants tbody tr').first().getByRole('combobox').locator('option', { hasText: 'Synthetic Added Volunteer (added@example.test)' })).toHaveCount(1);
});

test('the Volunteers tab shows the newest 50 changes and fetches older ones on request', async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  const viewport = page.viewportSize()!;
  await page.goto(`/__browser-check?history=120&width=${viewport.width}&height=${viewport.height}`);
  await page.getByRole('button', { name: 'Volunteers', exact: true }).click();
  await page.getByText('Change history', { exact: true }).click();
  const changes = page.locator('.volunteer-changes tbody tr');
  await expect(changes).toHaveCount(50);
  await expect(page.locator('.volunteer-changes')).toContainText('Showing the newest 50 changes.');
  await expect(changes.first()).toContainText('Earlier 119 → Earlier 120');
  const more = page.getByRole('button', { name: 'Show older', exact: true });
  await more.click();
  await expect(changes).toHaveCount(100);
  await more.click();
  await expect(changes).toHaveCount(120);
  await expect(changes.last()).toContainText('Earlier 0 → Earlier 1');
  await expect(page.locator('.volunteer-changes')).toContainText('Showing all 120 changes.');
  await expect(more).toBeHidden();
  await checkLayout(page);
});

test('an administrator removes a volunteer by marking them inactive in the Volunteers tab', async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  const viewport = page.viewportSize()!;
  await page.goto(`/__browser-check?width=${viewport.width}&height=${viewport.height}`);
  await page.getByRole('button', { name: 'Volunteers', exact: true }).click();
  const rows = page.locator('.volunteers-panel tbody tr');
  await expect(rows).toHaveCount(40);
  const row = rows.filter({ hasText: 'Synthetic Volunteer 02' });
  await expect(row).toContainText('active');
  await row.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Volunteer marked inactive.');
  await expect(rows).toHaveCount(40);
  await expect(row).toContainText('inactive');
  await expect(row.getByRole('button', { name: 'Remove', exact: true })).toHaveCount(0);
  await expect(row.getByRole('button', { name: 'Edit', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Reload view', exact: true }).click();
  await expect(rows.filter({ hasText: 'Synthetic Volunteer 02' })).toContainText('inactive');
  await checkLayout(page);
});

test('roster link pickers sort names and preserve selected IDs through a sync refresh', async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.goto('/__browser-check?shuffled-roster=1');
  await page.getByRole('button', { name: 'Availability sync', exact: true }).click();

  const first = page.getByRole('combobox', { name: 'Roster link for Synthetic Volunteer 01 (WhenIsGood ID: p-synthetic-v0)', exact: true });
  const second = page.getByRole('combobox', { name: 'Roster link for Synthetic Volunteer 02 (WhenIsGood ID: p-synthetic-v1)', exact: true });
  const values = await first.locator('option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value));
  expect(values).toEqual(['', 'synthetic-v0', 'synthetic-v1', 'synthetic-v3', 'synthetic-v4', 'synthetic-v2']);
  const labels = await first.locator('option').evaluateAll(options => options.map(option => option.textContent));
  expect(labels).toEqual([
    'Choose a volunteer', 'Alex Example (a@example.test)', 'alex Example (m@example.test)',
    'ALex Example (z@example.test)', 'Beth Example (beth@example.test)', 'Zoe Example (zoe@example.test)',
  ]);

  await first.selectOption('synthetic-v2'); await second.selectOption('synthetic-v1');
  await page.getByRole('button', { name: 'Sync now', exact: true }).click();
  await expect(first).toHaveValue('synthetic-v2'); await expect(second).toHaveValue('synthetic-v1');
  await expect(page.getByRole('button', { name: 'Sync now', exact: true })).toBeFocused();

  await first.selectOption('synthetic-v3');
  await expect(first).toHaveValue('synthetic-v3');
  await first.locator('xpath=ancestor::tr').getByRole('button', { name: 'Link participant', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Participant linked');
  await expect(page.getByRole('alert')).toContainText('unsaved roster link');
  await expect(page.locator('.pending-participants tbody tr')).toHaveCount(39);
  await expect(page.getByRole('combobox', { name: 'Roster link for Synthetic Volunteer 02 (WhenIsGood ID: p-synthetic-v1)', exact: true })).toHaveValue('synthetic-v1');
});

test('conflicting source identities expose every submission and block ambiguous links', async ({ page }) => {
  await page.goto('/__browser-check?collision=1');
  await page.getByRole('button', { name: 'Availability sync', exact: true }).click();
  const collision = page.locator('.pending-participants tbody tr').first();
  await expect(collision).toContainText('Conflicting source entries');
  await collision.getByText('Show all 2 submissions', { exact: true }).click();
  await expect(collision).toContainText('Synthetic Volunteer 01');
  await expect(collision).toContainText('Monday 9:00 AM–10:00 AM');
  await expect(collision).toContainText('Synthetic Volunteer 02');
  await expect(collision).toContainText('Wednesday 1:00 PM–2:00 PM');
  await expect(collision.getByRole('combobox')).toHaveCount(0);
  await expect(collision).toContainText('Correct the source identity');
});

test('a roster link changed during a refresh stays available for review', async ({ page }) => {
  await page.goto('/__browser-check?latency=300');
  await page.getByRole('button', { name: 'Availability sync', exact: true }).click();
  await expect(page.locator('.content')).toHaveAttribute('aria-busy', 'false');
  await page.getByRole('button', { name: 'Sync now', exact: true }).click();
  await expect(page.locator('.content')).toHaveAttribute('aria-busy', 'true');
  const picker = page.getByRole('combobox', { name: 'Roster link for Synthetic Volunteer 01 (WhenIsGood ID: p-synthetic-v0)', exact: true });
  await picker.selectOption('synthetic-v0');
  await expect(page.locator('.content')).toHaveAttribute('aria-busy', 'false');
  await expect(picker).toHaveValue('synthetic-v0');
  await expect(page.getByRole('alert')).toContainText('newer edits were kept');
});

test('read sessions renew only on explicit reads and navigation while the schedule stays visible', async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.clock.install();
  await page.goto('/__browser-check?read-session');
  await expect(page.getByRole('heading', { name: 'Session schedule', exact: true })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-session-exchanges', '1');
  await expect(page.locator('html')).toHaveAttribute('data-schedule-reads', '1');
  await page.getByRole('button', { name: 'Reload view', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-schedule-reads', '2');
  await page.clock.fastForward(16 * 60 * 1000);
  await expect(page.locator('html')).toHaveAttribute('data-session-exchanges', '1');
  await expect(page.locator('html')).toHaveAttribute('data-schedule-reads', '2');
  await page.getByRole('button', { name: 'Reload view', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-session-exchanges', '2');
  await expect(page.locator('html')).toHaveAttribute('data-schedule-reads', '3');
  await expect(page.getByRole('heading', { name: 'Session schedule', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Availability sync', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Availability sync', exact: true })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-session-exchanges', '2');
  await page.clock.fastForward(16 * 60 * 1000);
  await expect(page.locator('html')).toHaveAttribute('data-session-exchanges', '2');
  await page.getByRole('button', { name: 'Reload view', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-session-exchanges', '3');
  await page.getByRole('button', { name: 'Schedule', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-schedule-reads', '4');
  await expect(page.locator('html')).toHaveAttribute('data-session-exchanges', '3');
});


test('compact synchronization data preserves displayed history counts and roster choices', async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.goto('/__browser-check?history=1&read-session');
  await page.getByRole('button', { name: 'Availability sync', exact: true }).click();
  const history = page.locator('details').filter({ hasText: 'Import history (1)' });
  await history.locator('summary').click();
  await expect(history.getByRole('row')).toHaveCount(2);
  const cells = history.locator('tbody td');
  await expect(cells.nth(1)).toHaveText('completed');
  await expect(cells.nth(2)).toHaveText('40');
  await expect(cells.nth(3)).toHaveText('0');
  await expect(page.getByRole('combobox').first().getByRole('option')).toHaveCount(41);
});


test('schedule changes show before and after staffing and preserve the preview across views', async ({ page }) => {
  const viewport = page.viewportSize()!;
  await page.goto(`/__browser-check?reference&width=${viewport.width}&height=${viewport.height}`);
  await expect(page.locator('.publication-pill')).toHaveText('Published');
  await expect(page.locator('.publication-state')).toContainText('Version 1');
  await expect(page.locator('.session-status-cancelled')).toHaveText('cancelled');
  await expect(page.locator('tbody tr').nth(2).locator('.shortfall')).toHaveText('0');
  await checkLayout(page);
  await page.getByRole('button', { name: 'Preview schedule', exact: true }).click();
  const changes = page.getByRole('button', { name: 'Changes · 2', exact: true });
  await expect(changes).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.schedule-diff tbody tr')).toHaveCount(2);
  await expect(page.locator('.schedule-diff tbody tr').first()).toContainText('Unassigned');
  await expect(page.locator('.schedule-diff tbody tr').first().locator('s')).toContainText('Synthetic Volunteer 01');
  await expect(page.locator('.schedule-change-summary')).toContainText('2 dates now unfilled');
  await expect(page.locator('.schedule-unchanged table')).toBeHidden();
  await checkLayout(page);
  await page.getByText('Show unchanged sessions', { exact: true }).click();
  await expect(page.locator('.schedule-unchanged table')).toBeVisible();
  await checkLayout(page);
  await page.getByRole('button', { name: 'Published', exact: true }).click();
  await expect(page.locator('.publication-pill')).toHaveText('Published');
  await expect(page.locator('.session-status-cancelled')).toHaveText('cancelled');
  await checkLayout(page);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.locator('.publication-pill')).toHaveCount(0);
  await expect(page.locator('.publication-state')).toHaveText('Preview · Unpublished changes');
  await expect(page.locator('.schedule-panel tbody tr')).toHaveCount(4);
  await expect(page.getByRole('button', { name: 'Refresh preview', exact: true })).toBeVisible();
  await checkLayout(page);
  await changes.click();
  await expect(page.locator('.schedule-diff tbody tr')).toHaveCount(2);
});


test('a rejected publication lists the rules it broke and keeps the page contained', async ({ page }) => {
  const viewport = page.viewportSize()!;
  await page.goto(`/__browser-check?weekly-schedule=1&reject-publish=1&width=${viewport.width}&height=${viewport.height}`);
  await page.getByRole('button', { name: 'Preview schedule', exact: true }).click();
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await page.getByRole('button', { name: 'Publish schedule', exact: true }).click();
  const rejection = page.locator('.schedule-rejection');
  await expect(rejection).toBeVisible();
  await expect(rejection.locator('li')).toHaveCount(2);
  await expect(rejection.locator('li').first()).toContainText('would have more than 3 sessions that week');
  await expect(rejection.locator('li').nth(1)).toContainText('is also assigned to an overlapping session');
  await expect(page.locator('.status')).toContainText('The schedule breaks 2 scheduling rules');
  await checkLayout(page);
  await page.getByRole('button', { name: 'Refresh preview', exact: true }).click();
  await expect(rejection).toBeHidden();
});

test('schedule diff follows the supplied grouped-date reference', async ({ page }) => {
  const viewport = page.viewportSize()!;
  await page.goto(`/__browser-check?diff-reference&width=${viewport.width}&height=${viewport.height}`);
  await page.getByRole('button', { name: 'Preview schedule', exact: true }).click();
  await expect(page.locator('.schedule-change-summary')).toHaveText('2 sessions changed · 8 dates now unfilled · 0 dates newly filled');
  await expect(page.locator('.schedule-diff .session-status')).toHaveText(['Unassigned', 'Unassigned']);
  await expect(page.locator('.schedule-date-chips time')).toHaveText(['Sep 25', 'Oct 2', 'Oct 9', 'Oct 16']);
  await expect(page.locator('.schedule-diff tbody tr').last().locator('.schedule-dates summary')).toContainText('View 4 dates');
  await expect(page.locator('.schedule-diff-frame > .schedule-unchanged')).toBeVisible();
  await checkLayout(page);
});

test('an administrator downloads the template, previews a session CSV and adds its sessions once', async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  const viewport = page.viewportSize()!;
  await page.goto(`/__browser-check?width=${viewport.width}&height=${viewport.height}`);
  await page.getByRole('button', { name: 'Add sessions', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Add sessions from a CSV', exact: true })).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download template', exact: true }).click();
  const template = await download;
  expect(template.suggestedFilename()).toBe('sessions-template.csv');
  expect(await (await template.createReadStream()).toArray().then(chunks => Buffer.concat(chunks).toString('utf8'))).toBe('kind,center,title,date,start,end,staff\n');

  const rows = Array.from({ length: 40 }, (_, i) => i % 2
    ? `univ100,,UNIV100 Section ${String(101 + i).padStart(4, '0')},2027-02-${String(1 + (i - 1) / 2).padStart(2, '0')},09:30,10:45,1`
    : `center,Synthetic Center,"Spring sit, week ${i / 2 + 1}",2027-01-${String(4 + (i / 2)).padStart(2, '0')},12:00,13:00,2`);
  const file = { name: 'spring.csv', mimeType: 'text/csv', buffer: Buffer.from(['kind,center,title,date,start,end,staff', ...rows].join('\n')) };
  await page.getByLabel('CSV file', { exact: true }).setInputFiles(file);
  await page.getByRole('button', { name: 'Preview file', exact: true }).click();
  await expect(page.locator('.session-import-result .notice')).toHaveText('40 sessions to add · 0 rows already present · 0 errors');
  await expect(page.locator('.session-import-result tbody tr').first()).toContainText('Synthetic Center');
  await expect(page.locator('.session-import-result tbody tr').first()).toContainText('Spring sit, week 1');
  await checkLayout(page);
  await page.getByRole('button', { name: 'Add 40 sessions', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('40 sessions added. Preview the schedule before publishing.');
  await expect(page.locator('.session-import-result')).toBeEmpty();

  await page.getByLabel('CSV file', { exact: true }).setInputFiles(file);
  await page.getByRole('button', { name: 'Preview file', exact: true }).click();
  await expect(page.locator('.session-import-result .notice')).toHaveText('0 sessions to add · 40 rows already present · 0 errors');
  await expect(page.getByText('No new sessions in this file.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Add \d+ session/ })).toHaveCount(0);
  await page.getByText('Already present (40)', { exact: true }).click();
  await checkLayout(page);

  await page.getByLabel('CSV file', { exact: true }).setInputFiles({ ...file, buffer: Buffer.from('kind,center,title,date,start,end,staff\ncenter,Unknown Center,Sit,2027-01-04,12:00,13:00,1\nuniv100,,Class,2027-01-05,13:00,12:00,3') });
  await page.getByRole('button', { name: 'Preview file', exact: true }).click();
  const errors = page.locator('.session-import-result table').first();
  await expect(errors.locator('tbody tr')).toHaveText([/^2Center "Unknown Center" does not match an active center\.$/, /^3End must be after start\.$/, /^3Staff must be 0, 1 or 2\.$/]);
  await expect(page.getByRole('button', { name: /^Add \d+ session/ })).toHaveCount(0);
});

test('schedule shortfalls say why volunteers were not placed, in the published schedule and the preview', async ({ page }) => {
  const viewport = page.viewportSize()!;
  await page.goto(`/__browser-check?reference=1&width=${viewport.width}&height=${viewport.height}`);
  const panel = page.locator('.schedule-panel');
  const reasons = panel.locator('.shortfall-reasons');
  await expect(reasons).toHaveText([
    'Short 2 of 2. 3 available: 1 blocked by travel buffer, 2 at weekly limit.',
    'Short 2 of 2. Reasons were not recorded for this schedule.',
  ]);
  await expect(panel.locator('.has-shortfall').first()).toHaveText('2');
  await checkLayout(page);
  await page.getByRole('button', { name: 'Preview schedule', exact: true }).click();
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(panel.locator('.shortfall-reasons').first()).toContainText('Short 2 of 2.');
  await checkLayout(page);
});

test('published versions page in 50s and a restore is reviewed before it is confirmed', async ({ page }) => {
  const errors: Array<string> = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  const viewport = page.viewportSize()!;
  await page.goto(`/__browser-check?width=${viewport.width}&height=${viewport.height}`);
  await expect(page.getByRole('heading', { name: 'Session schedule', exact: true })).toBeVisible();
  const versions = page.locator('.schedule-versions');
  await versions.getByText('Published versions', { exact: true }).click();
  await expect(versions.locator('tbody tr')).toHaveCount(50);
  await expect(versions.locator('tbody tr').first()).toContainText('55');
  await versions.getByRole('button', { name: 'Show older versions', exact: true }).click();
  await expect(versions.locator('tbody tr')).toHaveCount(55);
  await expect(versions.getByRole('button', { name: 'Show older versions', exact: true })).toBeHidden();

  await versions.getByRole('button', { name: 'Review restore' }).nth(3).click();
  const review = versions.locator('.restore-review');
  await expect(review).toContainText('Restore version 52?');
  await expect(review).toContainText('1 assignment added, 1 assignment removed');
  await expect(review).toContainText('Dropped, because it is no longer valid (1)');
  await expect(review).toContainText('2 of 2 places unfilled');
  const box = await review.boundingBox();
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await review.getByRole('button', { name: 'Restore version 52', exact: true }).click();
  await expect(page.locator('.status')).toContainText('Version 52 has been restored as a new published version.');
  expect(errors).toEqual([]);
});
