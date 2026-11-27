import type { DatasetComparison, Outcome } from './compare';
import { scoreLevels } from '../../src/shared/domain/schedule-rules';
import type { DatasetName } from './datasets';

/** Browser timings recorded by `test/browser/scheduler-comparison.spec.ts` and checked in beside the report. */
export interface BrowserTimings {
  environment: { browser: string; cpu: string; node: string };
  /** Milliseconds from the start of the seed allocator to the end of the search, driven in slices as the client drives it. */
  results: Partial<Record<DatasetName, { seedMs: number; searchMs: number }>>;
}
/** Searches at larger budgets, recorded by the budget investigation and checked in beside the report. */
export interface BudgetInvestigation {
  rows: Array<{ dataset: DatasetName; budget: number; work: number; exhausted: boolean; score: Array<number> }>;
}

const levelLabels: Record<typeof scoreLevels[number], string> = {
  emptySessions: '1. Sessions with no one', overLimitAssignments: '1. Over-limit assignments (above 2 a week)', overLimitSpread: '1. Over-limit spread (sum of squares)',
  unfilledPositions: '2. Unfilled positions', publishedDropped: '3. Published assignments moved', multiSessionDays: '4. Volunteer-days with 2+ sessions',
  nonRank1Assignments: '5. Assignments to rank 2 or 3', rank3Assignments: '5. Assignments to rank 3', workload: '6. Workload (sum of squares)',
  backToBackHeavyWeeks: '7. Back-to-back heavy weeks', sessionsWithoutBackup: '8. Sessions without a backup',
};
const descriptions: Record<DatasetName, string> = {
  'public-fixture': 'The public synthetic fixture (`test/fixtures/seed.sql`): one session, two eligible volunteers.',
  'historical-scale': '75 volunteers, 150 two-person sessions (15 weeks of 10); two sessions a weekday that overlap or sit inside a travel buffer, so groups of two; about 30 candidates per session; first two weeks frozen.',
  'thin-roster': '20 volunteers, 80 two-person sessions (8 weeks of 10), so the weekly limit binds.',
  'dense-small': '30 volunteers, 2 days of 20 sessions inside one three-hour window each.',
  'dense-large': '60 volunteers, 4 days of 30 sessions inside one three-hour window each.',
};
const count = (value: number | null) => value === null ? 'n/a' : value.toLocaleString('en-US');
const yes = (value: boolean) => value ? 'yes' : 'no';
const row = (label: string, ...cells: Array<string>) => `| ${label} | ${cells.join(' | ')} |`;

/** The first objective level where `to` differs from `from`, as text, or 'same' when none does. */
export function firstDifference(from: ReadonlyArray<number>, to: ReadonlyArray<number>): string {
  const level = from.findIndex((value, index) => value !== to[index]);
  return level === -1 ? 'same' : `${levelLabels[scoreLevels[level]!].replace(/^\d+\. /, '')}: ${from[level]} → ${to[level]}`;
}
const scoreOf = (outcome: Outcome) => scoreLevels.map(level => outcome.score[level]);

function dataset(name: DatasetName, result: DatasetComparison, browser: BrowserTimings): Array<string> {
  const { greedy, optimizing } = result;
  const timing = browser.results[name];
  const lines = [`### ${name}`, '', descriptions[name], '', '| | Greedy (seed) | Optimizing |', '| --- | ---: | ---: |'];
  const both = (label: string, pick: (outcome: Outcome) => number | null) => lines.push(row(label, count(pick(greedy)), count(pick(optimizing))));
  both(`Sessions needing staff with no one`, outcome => outcome.unstaffedSessions);
  both('Fully staffed sessions', outcome => outcome.fullyStaffedSessions);
  both('Over-limit assignments', outcome => outcome.score.overLimitAssignments);
  both(`Published assignments displaced (of ${count(result.published)})`, outcome => outcome.displacedPublished);
  both('Sessions whose backup list differs from the published one', outcome => outcome.backupChanges);
  lines.push(row('Sessions whose backup list differs from greedy', '–', count(optimizing.backupChangesFromGreedy)),
    row('Hard-rule violations', count(greedy.violations), count(optimizing.violations)));
  for (const level of scoreLevels) {both(levelLabels[level], outcome => outcome.score[level]);}
  lines.push(row('Search work used / budget', '–', `${count(optimizing.work)} / ${count(optimizing.budget)}`),
    row('Budget ran out', '–', yes(optimizing.exhausted)), row('Groups / largest group (sessions)', '–', `${count(optimizing.groups)} / ${count(optimizing.largestGroup)}`),
    row('Browser time, seed allocator and search (ms)', '–', timing ? `${count(timing.searchMs)} (seed ${count(timing.seedMs)})` : 'not measured'));
  return lines;
}

/** The checked-in comparison report. Everything in it is derived from the datasets, the recorded browser timings and the recorded budget investigation. */
export function renderReport(results: Record<DatasetName, DatasetComparison>, browser: BrowserTimings, investigation: BudgetInvestigation): string {
  const names = Object.keys(results) as Array<DatasetName>;
  const lines = [
    '# Optimizing scheduler against the seed greedy allocator',
    '',
    '<!-- Generated by test/unit/scheduler-comparison.test.ts. Do not edit; regenerate with `npm run compare:scheduler`. -->',
    '',
    'Issue #28. Both algorithms run on each dataset with the same inputs, the same clock and a cutover before every session, so the travel-buffer, weekly-limit, rank-3 and 14-day-freeze rules and the full objective apply to all of it. Greedy is `proposeSchedule(inputs, 0)` (the test helper that runs `proposalSearch` to completion), which returns the seed allocator\'s schedule. Optimizing is `proposeSchedule(inputs)` with the default budget. Both are scored with `scoreSchedule` and checked with `reviewProposal`, the check publishing uses. Each dataset below that has a published schedule starts from the schedule the old-rules greedy would have published, so "displaced" and "backup list" changes are measured against it. Objective levels are compared in order, so a schedule may take on over-limit assignments (level 1, after sessions with no one) to staff a session greedy left empty. Work can run a few hundred units past the budget, because the limit is checked between search steps, and about a thousand when the final pass that enforces the weekly limit has to run after the budget is spent. Datasets are synthetic and seeded; no production data was used, because none was authorized.',
    '',
    '## Summary',
    '',
    '| Dataset | Volunteers | Sessions | Hard rules | First level where optimizing differs from greedy | Budget ran out | Work used |',
    '| --- | ---: | ---: | --- | --- | --- | ---: |',
    ...names.map(name => {
      const { greedy, optimizing } = results[name];
      return row(name, count(results[name].volunteers), count(results[name].sessions), greedy.violations + optimizing.violations === 0 ? 'both pass' : 'FAIL',
        firstDifference(scoreOf(greedy), scoreOf(optimizing)), yes(optimizing.exhausted), count(optimizing.work));
    }),
    '',
    '## Per dataset',
    '',
    ...names.flatMap(name => [...dataset(name, results[name], browser), '']),
    '## Browser timing',
    '',
    browser.environment.browser ? `Measured in ${browser.environment.browser} on ${browser.environment.cpu}, Node ${browser.environment.node}, driving \`proposalSearch\` in slices with \`setTimeout\` between them as the client does (median of three runs). Run \`npm run compare:scheduler:browser\` to remeasure.` : 'Not measured.',
    '',
    '## Budget investigation',
    '',
    `The same searches at larger budgets, to see what the default budget gives up. "Result" compares each schedule with the default-budget schedule: the first objective level that differs, or "same". Run \`npm run compare:scheduler:budget\` to regenerate.`,
    '',
    '| Dataset | Budget | Work used | Finished | Result vs default budget |',
    '| --- | ---: | ---: | --- | --- |',
    ...investigation.rows.map(item => row(item.dataset, count(item.budget), count(item.work), yes(!item.exhausted),
      firstDifference(scoreOf(results[item.dataset].optimizing), item.score))),
    '',
  ];
  return lines.join('\n');
}
