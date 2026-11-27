import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { compareDataset, trialBudget } from '../comparison/compare';
import type { DatasetComparison } from '../comparison/compare';
import { datasets } from '../comparison/datasets';
import type { DatasetName } from '../comparison/datasets';
import { renderReport } from '../comparison/report';
import type { BrowserTimings, BudgetInvestigation } from '../comparison/report';
import { createApplication, success } from '../helpers/application';
import type { Application } from '../helpers/application';
import { searchBudget } from '../../src/shared/domain/schedule-search';

const names = Object.keys(datasets) as Array<DatasetName>;
const recorded = (file: string) => new URL(`../../docs/performance/${file}`, import.meta.url);
const read = <T>(file: string): T => JSON.parse(readFileSync(recorded(file), 'utf8')) as T;
const results = {} as Record<DatasetName, DatasetComparison>;
for (const name of names) {results[name] = compareDataset(datasets[name]());}

describe('comparing the optimizing scheduler with the seed greedy allocator', () => {
  it('records both algorithms\' objective levels and staffing on the public synthetic fixture', () => {
    const result = results['public-fixture'];
    // One Monday session needing one person; volunteer-1 (rank 1) and volunteer-2 (rank 2) are eligible and free.
    const staffed = {
      score: { emptySessions: 0, overLimitAssignments: 0, overLimitSpread: 0, unfilledPositions: 0, publishedDropped: 0, multiSessionDays: 0,
        nonRank1Assignments: 0, rank3Assignments: 0, workload: 1, backToBackHeavyWeeks: 0, sessionsWithoutBackup: 0 },
      unstaffedSessions: 0, fullyStaffedSessions: 1, displacedPublished: 0, violations: 0,
    };
    expect(result.greedy).toMatchObject(staffed);
    expect(result.optimizing).toMatchObject({ ...staffed, exhausted: false, groups: 1, largestGroup: 1 });
    expect(result.sessions).toBe(1);
  });

  it.each(names)('passes every hard rule and scores no worse than greedy on %s', name => {
    const { greedy, optimizing, comparison } = results[name];
    expect(greedy.violations).toBe(0);
    expect(optimizing.violations).toBe(0);
    expect(comparison).toBeLessThanOrEqual(0);
    expect(optimizing.budget).toBe(searchBudget);
  });

  it('builds the historical-scale dataset at the size of a real term, in groups of at most two sessions', () => {
    expect(results['historical-scale']).toMatchObject({ volunteers: 75, sessions: 150, optimizing: { largestGroup: 2 } });
  });

  it('improves on greedy where greedy leaves sessions empty', () => {
    for (const name of ['dense-small', 'dense-large'] as const) {
      const { greedy, optimizing } = results[name];
      expect(greedy.unstaffedSessions, name).toBeGreaterThan(0);
      expect(optimizing.unstaffedSessions, name).toBeLessThan(greedy.unstaffedSessions);
    }
  });

  it('reports which datasets stop at the budget, so the report says when a search was cut short', () => {
    expect(names.filter(name => results[name].optimizing.exhausted)).toEqual(['historical-scale', 'thin-roster', 'dense-small', 'dense-large']);
  });
});

describe('the public fixture dataset', () => {
  const apps: Array<Application> = [];
  afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.dispose())); });
  it('is what the preview returns for test/fixtures/seed.sql once the cutover is moved before its session', async () => {
    const app = await createApplication({ config: { scheduleCutoverDate: '2026-10-01' } });
    apps.push(app);
    const preview = success(await app.request('admin.schedule.preview'));
    expect(preview).toMatchObject(datasets['public-fixture']());
  });
});

describe('the budget investigation', () => {
  const budgets = [searchBudget, 600_000, 1_500_000, 3_000_000];
  const investigated = names.filter(name => results[name].optimizing.exhausted);
  // Takes about a minute, so it runs only when asked: `npm run compare:scheduler:budget`.
  it.runIf(process.env.COMPARISON_BUDGET)('records each exhausted dataset at larger budgets', () => {
    const rows = investigated.flatMap(dataset => budgets.map(budget => ({ dataset, budget, ...trialBudget(datasets[dataset](), budget) })))
      .map(({ dataset, budget, work, exhausted, score }) => ({ dataset, budget, work, exhausted, score: [...score] }));
    writeFileSync(recorded('scheduler-budget-investigation.json'), `${JSON.stringify({ rows }, null, 2)}\n`);
  }, 300_000);
  it('has a default-budget row for each exhausted dataset that matches this comparison', () => {
    const { rows } = read<BudgetInvestigation>('scheduler-budget-investigation.json');
    for (const dataset of investigated) {
      const row = rows.find(item => item.dataset === dataset && item.budget === searchBudget);
      expect(row, dataset).toMatchObject({ work: results[dataset].optimizing.work, exhausted: true });
      expect(row!.score, dataset).toEqual(Object.values(results[dataset].optimizing.score));
    }
  });
});

describe('the comparison report', () => {
  it('is the checked-in docs/performance/scheduler-comparison.md; regenerate with npm run compare:scheduler', async () => {
    const report = renderReport(results, read<BrowserTimings>('scheduler-comparison-browser.json'), read<BudgetInvestigation>('scheduler-budget-investigation.json'));
    await expect(report).toMatchFileSnapshot('../../docs/performance/scheduler-comparison.md');
  });
});
