import { describe, expect, it } from 'vitest';
import { reviewProposal, schedulingInputs } from '../../src/shared/domain/schedule-proposal';
import { proposeSchedule } from '../helpers/proposal';
import { checkSchedule, compareScores, scheduleModel, scoreSchedule } from '../../src/shared/domain/schedule-rules';
import type { RuleSettings } from '../../src/shared/domain/schedule-rules';
import { generateSchedule } from '../../src/shared/domain/scheduler';
import { optimizeSchedule, searchBudget } from '../../src/shared/domain/schedule-search';
import { weeklyLimit } from '../../src/shared/domain/schedule-rules';
import { datasets } from '../comparison/datasets';
import type { DatasetName } from '../comparison/datasets';
import { inputsSnapshot } from '../../src/shared/domain/schedule-proposal';
import { emptySnapshot } from '../../src/shared/domain/models';
import type { ProposedAssignment, Session, Snapshot, Volunteer, Weekday } from '../../src/shared/domain/models';

const zone = 'America/New_York';
const cutoverDate = '2027-01-01';
const settings: RuleSettings = { now: '2026-12-01T12:00:00Z', cutoverDate };
const monday = '2027-01-04';
const volunteer = (id: string, readinessRank = 1): Volunteer => ({ id, name: id, email: `${id}@example.test`, lifecycleStatus: 'active', interviewStatus: 'complete', readinessRank });
const session = (id: string, start = '10:00', end = '11:00', extra: Partial<Session> = {}): Session => ({
  id, kind: 'center', centerId: 'c1', title: 'Center', date: monday, start, end, timeZone: zone, requiredStaffCount: 1, status: 'locked', ...extra });
const pair = (sessionId: string, volunteerId: string): ProposedAssignment => ({ sessionId, volunteerId });
function snapshot(volunteers: Array<Volunteer>, sessions: Array<Session>): Snapshot {
  const weekdays: Array<Weekday> = [1, 2, 3, 4, 5, 6, 7];
  return { ...emptySnapshot(), volunteers, sessions, recurringAvailability: volunteers.flatMap(v => weekdays.map(weekday => ({
    id: `availability-${v.id}-${weekday}`, volunteerId: v.id, weekday, start: '08:00', end: '20:00', timeZone: zone }))) };
}
/** Mulberry32: a small seeded generator, so every random snapshot can be reproduced from its seed. */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6D_2B_79_F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  const pick = <T>(items: ReadonlyArray<T>): T => items[int(0, items.length - 1)]!;
  return { next, int, pick, chance: (p: number) => next() < p };
}
const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const dates = ['2026-12-30', '2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-11', '2027-01-12', '2027-01-20'];
/**
 * A random snapshot around the cutover: varied ranks (and some ineligible volunteers), weekly intervals, dated
 * exceptions, sessions at three centers and `univ100` classes needing 0–2 people, and a published run, read at a
 * clock that leaves some sessions started, some frozen and some free to move.
 */
function randomCase(seed: number): { input: Snapshot; at: RuleSettings } {
  const r = random(seed);
  const volunteers = Array.from({ length: r.int(2, 8) }, (_, index) => {
    const item = volunteer(`v${index}`, r.pick([1, 1, 2, 2, 3]));
    if (r.chance(0.1)) {item.lifecycleStatus = 'inactive';}
    return item;
  });
  const sessions = Array.from({ length: r.int(2, 12) }, (_, index): Session => {
    const start = r.int(18, 28) * 30, kind = r.chance(0.25) ? 'univ100' : 'center';
    return { id: `s${index}`, kind, centerId: kind === 'center' ? r.pick(['c1', 'c1', 'c2', 'c3']) : null, title: 'Session', date: r.pick(dates),
      start: clock(start), end: clock(start + r.pick([30, 60, 60, 90, 120])), timeZone: zone, requiredStaffCount: r.pick([0, 1, 1, 2, 2]),
      status: r.chance(0.08) ? 'cancelled' : kind === 'center' ? 'locked' : 'confirmed' };
  });
  const input: Snapshot = { ...emptySnapshot(), volunteers, sessions };
  input.recurringAvailability = volunteers.flatMap(v => Array.from({ length: r.int(1, 6) }, (_, index) => {
    const start = r.int(14, 26) * 30;
    return { id: `availability-${v.id}-${index}`, volunteerId: v.id, weekday: r.int(1, 7) as Weekday, start: clock(start), end: clock(Math.min(start + r.int(4, 20) * 30, 22 * 60)), timeZone: zone };
  }));
  input.availabilityExceptions = Array.from({ length: r.int(0, 4) }, (_, index) => {
    const start = r.int(16, 34) * 30;
    return { id: `exception-${index}`, volunteerId: r.pick(volunteers).id, date: r.pick(dates), kind: r.pick(['available', 'unavailable'] as const), start: clock(start), end: clock(start + r.int(1, 8) * 30), timeZone: zone };
  });
  if (r.chance(0.6)) {
    const published = sessions.flatMap(item => volunteers.filter(() => r.chance(0.3)).slice(0, Math.max(1, item.requiredStaffCount)).map(v => pair(item.id, v.id)));
    input.schedulingRuns = [{ id: 'run', inputRevision: 0, outputRevision: 3, status: 'completed', assignmentIds: [], backupIds: [], shortfalls: [] }];
    input.assignments = published.map((row, index) => ({ id: `published-${index}`, ...row, scheduleRevision: 3, status: 'assigned' }));
  }
  return { input, at: { now: r.pick(['2026-12-20T12:00:00Z', '2026-12-31T15:00:00Z', '2027-01-05T14:00:00Z', '2027-01-06T16:15:00Z']), cutoverDate } };
}
function shuffled<T>(items: ReadonlyArray<T>, seed: number): Array<T> {
  const r = random(seed), copy = [...items];
  for (let index = copy.length - 1; index > 0; index--) {const other = r.int(0, index); [copy[index], copy[other]] = [copy[other]!, copy[index]!];}
  return copy;
}
const reordered = (input: Snapshot, seed: number): Snapshot => ({ ...input, volunteers: shuffled(input.volunteers, seed), sessions: shuffled(input.sessions, seed + 1),
  recurringAvailability: shuffled(input.recurringAvailability, seed + 2), availabilityExceptions: shuffled(input.availabilityExceptions, seed + 3), assignments: shuffled(input.assignments, seed + 4) });
const seeds = Array.from({ length: 150 }, (_, index) => index + 1);
/** A budget small enough that the denser snapshots stop at the limit, and the default one, which lets these complete. */
const budgets = [150, undefined];

const propose = (input: Snapshot, budget?: number, at = settings) => proposeSchedule(schedulingInputs(input, at), budget);

describe('optimizing search', () => {
  it('fills both positions of the known greedy failure', () => {
    // Two one-person sessions overlap; `a` can do both, `b` only the first. The seed leaves the second empty.
    const input = snapshot([volunteer('a'), volunteer('b')], [session('first'), session('second', '10:30', '11:30')]);
    input.availabilityExceptions = [{ id: 'b-busy', volunteerId: 'b', date: monday, kind: 'unavailable', start: '11:00', end: '11:30', timeZone: zone }];
    const proposal = propose(input);
    expect(proposal.assignments).toEqual([pair('first', 'b'), pair('second', 'a')]);
    expect(proposal.shortfalls).toEqual([]);
    expect(proposal.search).toMatchObject({ exhausted: false, largestGroup: 2 });
  });
  it('keeps the seed result on a complete tie', () => {
    // `a` and `b` are interchangeable, so either schedule scores the same; the seed's choice stands.
    const input = snapshot([volunteer('a'), volunteer('b')], [session('only')]);
    expect(propose(input).assignments).toEqual([pair('only', 'a')]);
  });
});

/** Every subset of `items` with at most `size` members. */
function subsets<T>(items: ReadonlyArray<T>, size: number): Array<Array<T>> {
  if (size === 0 || !items.length) {return [[]];}
  const [first, ...rest] = items;
  return [...subsets(rest, size - 1).map(subset => [first!, ...subset]), ...subsets(rest, size)];
}
/** The best score of any valid schedule, found by trying every staffing of every session (an independent oracle). */
function exhaustiveBest(input: Snapshot, at: RuleSettings) {
  const model = scheduleModel(input, at);
  let best: ReturnType<typeof scoreSchedule> | undefined;
  const visit = (index: number, chosen: Array<ProposedAssignment>) => {
    if (checkSchedule(model, chosen).some(found => found.rule !== 'frozen-dropped')) {return;}
    const item = model.sessions[index];
    if (!item) {
      if (checkSchedule(model, chosen).length) {return;}
      const score = scoreSchedule(model, chosen);
      if (!best || compareScores(score, best) < 0) {best = score;}
      return;
    }
    for (const subset of subsets(model.candidates(item.id), item.requiredStaffCount)) {visit(index + 1, [...chosen, ...subset.map(v => pair(item.id, v.id))]);}
  };
  visit(0, []);
  return best!;
}
/** A few sessions on one morning that a handful of volunteers compete for: one group, small enough to try exhaustively. */
function smallGroup(seed: number): { input: Snapshot; at: RuleSettings } {
  const r = random(seed);
  const volunteers = Array.from({ length: r.int(2, 4) }, (_, index) => volunteer(`v${index}`, r.pick([1, 2, 3, 3])));
  const sessions = Array.from({ length: r.int(2, 4) }, (_, index): Session => {
    const start = r.int(18, 22) * 30, kind = r.chance(0.3) ? 'univ100' : 'center';
    return { id: `s${index}`, kind, centerId: kind === 'center' ? r.pick(['c1', 'c2']) : null, title: 'Session', date: r.pick(['2027-01-04', '2027-01-04', '2027-01-06']),
      start: clock(start), end: clock(start + r.pick([60, 90])), timeZone: zone, requiredStaffCount: r.pick([1, 2, 2]), status: kind === 'center' ? 'locked' : 'confirmed' };
  });
  const input = snapshot(volunteers, sessions);
  input.availabilityExceptions = Array.from({ length: r.int(0, 3) }, (_, index) => ({ id: `exception-${index}`, volunteerId: r.pick(volunteers).id,
    date: '2027-01-04', kind: 'unavailable' as const, start: clock(r.int(18, 24) * 30), end: clock(r.int(25, 28) * 30), timeZone: zone }));
  // A published run more than 14 days ahead, so its assignments may move but are worth keeping.
  input.schedulingRuns = [{ id: 'run', inputRevision: 0, outputRevision: 1, status: 'completed', assignmentIds: [], backupIds: [], shortfalls: [] }];
  input.assignments = sessions.flatMap(item => r.chance(0.6) ? [pair(item.id, r.pick(volunteers).id)] : [])
    .map((row, index) => ({ id: `published-${index}`, ...row, scheduleRevision: 1, status: 'assigned' as const }));
  return { input, at: settings };
}

describe('optimizing search against an exhaustive oracle', () => {
  it('matches the best possible score on small single groups it searches completely', () => {
    let compared = 0;
    for (let seed = 1; compared < 40; seed++) {
      const { input, at } = smallGroup(seed);
      const proposal = propose(input, undefined, at);
      if (proposal.search.groups !== 1 || proposal.search.exhausted) {continue;}
      compared++;
      expect(scoreSchedule(scheduleModel(input, at), proposal.assignments), `seed ${seed}`).toEqual(exhaustiveBest(input, at));
    }
  });
});

describe('optimizing search over random snapshots', () => {
  it('returns the seed exactly with a zero budget', () => {
    for (const seed of seeds) {
      const { input, at } = randomCase(seed);
      const { search, ...proposal } = propose(input, 0, at);
      expect(proposal, `seed ${seed}`).toEqual(generateSchedule(input, at.now, at.cutoverDate));
      expect(search.work, `seed ${seed}`).toBe(0);
    }
  });
  it('passes every hard rule, derives what publishing would, and scores no worse than the seed on the full objective', () => {
    let improved = 0, stopped = 0;
    for (const seed of seeds) {for (const budget of budgets) {
      const { input, at } = randomCase(seed);
      const proposal = propose(input, budget, at);
      const review = reviewProposal(input, at, proposal.assignments);
      expect(review.violations, `seed ${seed}`).toEqual([]);
      // The preview shows the backups and shortfalls (with their reasons) that publishing would derive.
      expect({ backups: proposal.backups, shortfalls: proposal.shortfalls }, `seed ${seed}`).toEqual(review.derived);
      const model = scheduleModel(input, at);
      const comparison = compareScores(scoreSchedule(model, proposal.assignments), scoreSchedule(model, propose(input, 0, at).assignments));
      expect(comparison, `seed ${seed}`).toBeLessThanOrEqual(0);
      if (comparison < 0) {improved++;}
      if (proposal.search.exhausted) {stopped++;}
    }}
    // The generated snapshots exercise both outcomes: some schedules improve, and some searches stop at the limit.
    expect(improved).toBeGreaterThan(0);
    expect(stopped).toBeGreaterThan(0);
  });
  it('proposes identical schedules across repeated runs and shuffled input order', () => {
    for (const seed of seeds) {for (const budget of budgets) {
      const { input, at } = randomCase(seed);
      const proposal = propose(input, budget, at);
      expect(propose(input, budget, at), `seed ${seed}`).toEqual(proposal);
      expect(propose(reordered(input, seed * 7), budget, at), `seed ${seed}`).toEqual(proposal);
    }}
  });
});

/** Assignments that put a volunteer above the weekly limit although dropping them would leave their session staffed. */
function unnecessaryOverLimit(inputs: ReturnType<typeof schedulingInputs>, assignments: ReadonlyArray<ProposedAssignment>) {
  const model = scheduleModel(inputsSnapshot(inputs), inputs);
  const frozen = new Set(model.frozen.map(row => `${row.sessionId}\0${row.volunteerId}`));
  const staffed = new Map<string, number>();
  for (const row of assignments) {staffed.set(row.sessionId, (staffed.get(row.sessionId) ?? 0) + 1);}
  return assignments.flatMap(row => model.ruled(row.sessionId) && !frozen.has(`${row.sessionId}\0${row.volunteerId}`)
    && model.weekLoad(assignments, row.volunteerId, row.sessionId) >= weeklyLimit && staffed.get(row.sessionId)! > 1 ? [`${row.sessionId}:${row.volunteerId}`] : []);
}

describe('weekly limit in the optimizing search result', () => {
  it.each(['dense-small', 'thin-roster'] as Array<DatasetName>)('keeps no third weekly session that is not needed to staff a session (%s)', name => {
    const inputs = datasets[name]();
    expect(unnecessaryOverLimit(inputs, proposeSchedule(inputs).assignments)).toEqual([]);
  });
});

/** Runs the search on a dataset with its rule checks counted, returning how many had been made at each pause and in all. */
function checksDuringSearch(name: DatasetName, budget: number) {
  const inputs = datasets[name]();
  const snapshot = inputsSnapshot(inputs);
  const seed = generateSchedule(snapshot, inputs.now, inputs.cutoverDate);
  const model = scheduleModel(snapshot, inputs);
  let checks = 0;
  const counting = { ...model, blockers: (...check: Parameters<typeof model.blockers>) => { checks++; return model.blockers(...check); } };
  const search = optimizeSchedule(counting, seed.assignments, budget);
  const pauses: Array<number> = [];
  for (let step = search.next(); ; step = search.next()) {
    if (step.done) {return { pauses, checks, seed, result: step.value };}
    pauses.push(checks);
  }
}

describe('grouping work in the search budget', () => {
  it('does no rule checks and returns the seed exactly with a zero budget', () => {
    const { checks, seed, result } = checksDuringSearch('dense-small', 0);
    expect(checks).toBe(0);
    expect(result.assignments).toBe(seed.assignments);
    expect(result.report).toMatchObject({ work: 0, exhausted: true });
  });
  it('stops grouping when the budget runs out, within one pair of rule checks of it', () => {
    const { checks, seed, result } = checksDuringSearch('dense-small', 50);
    expect(result.assignments).toBe(seed.assignments);
    expect(result.report).toMatchObject({ exhausted: true, work: checks });
    expect(checks).toBeLessThanOrEqual(51);
  });
  it('pauses for the page while it groups, rather than only after grouping is done', () => {
    const { pauses, result } = checksDuringSearch('dense-large', searchBudget);
    expect(result.report.work).toBeGreaterThan(0);
    // The first pause comes after about one slice of work, however many sessions there are to group.
    expect(pauses[0]).toBeLessThan(11_000);
  });
});
