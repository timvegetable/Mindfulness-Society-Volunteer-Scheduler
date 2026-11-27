import { readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { expect, test } from '@playwright/test';
import { compareDataset } from '../comparison/compare';
import { datasets } from '../comparison/datasets';
import type { DatasetName } from '../comparison/datasets';
import type { BrowserTimings } from '../comparison/report';

const names = Object.keys(datasets) as Array<DatasetName>;
const recordedFile = new URL('../../docs/performance/scheduler-comparison-browser.json', import.meta.url);
const median = (values: Array<number>) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const rounded = (value: number) => Math.round(value / 10) * 10;

// The measurement does not depend on the viewport, so it runs once. `npm run compare:scheduler:browser` records it.
test('every comparison dataset gives this browser the same result as Node, and finishes within 5 s', async ({ page, browser }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'The viewport does not affect the search.');
  test.setTimeout(300_000);
  await page.goto('/__comparison-check');
  await page.waitForFunction(() => 'schedulerComparison' in window);
  const recorded: BrowserTimings['results'] = {};
  for (const name of names) {
    // Same inputs, same clock, same work count: nothing about the result may depend on the engine.
    expect(await page.evaluate(dataset => window.schedulerComparison.compare(dataset), name), name).toEqual(compareDataset(datasets[name]()));
    const runs = [];
    for (let run = 0; run < 3; run++) {runs.push(await page.evaluate(dataset => window.schedulerComparison.time(dataset), name));}
    const searchMs = median(runs.map(item => item.searchMs));
    recorded[name] = { seedMs: rounded(median(runs.map(item => item.seedMs))), searchMs: rounded(searchMs) };
    expect(searchMs, `${name} search time`).toBeLessThan(5000);
  }
  const timings: BrowserTimings = { environment: { browser: `Chromium ${browser.version()}`, cpu: cpus()[0]?.model.trim() ?? 'unknown', node: process.version }, results: recorded };
  if (process.env.COMPARISON_BROWSER_REPORT) {writeFileSync(recordedFile, `${JSON.stringify(timings, null, 2)}\n`);}
  expect(Object.keys(JSON.parse(readFileSync(recordedFile, 'utf8')).results).sort(), 'recorded timings cover every dataset').toEqual([...names].sort());
});
