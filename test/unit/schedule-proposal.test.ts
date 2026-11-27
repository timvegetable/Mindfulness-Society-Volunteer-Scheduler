import { describe, expect, it } from 'vitest';
import { flattenAssignments, groupAssignments, restoreProposal, reviewProposal, schedulingInputs } from '../../src/shared/domain/schedule-proposal';
import { proposeSchedule } from '../helpers/proposal';
import type { RuleSettings } from '../../src/shared/domain/schedule-rules';
import { generateSchedule } from '../../src/shared/domain/scheduler';
import { emptySnapshot } from '../../src/shared/domain/models';
import type { ProposedAssignment, Session, Snapshot, Volunteer, Weekday } from '../../src/shared/domain/models';

const zone = 'America/New_York';
const cutoverDate = '2027-01-01';
// Wednesday 2027-01-06 11:15 in New York: Monday's and Tuesday's sessions have started.
const midweek: RuleSettings = { now: '2027-01-06T16:15:00Z', cutoverDate };
const volunteer = (id: string, readinessRank = 1, extra: Partial<Volunteer> = {}): Volunteer => ({ id, name: id, email: `${id}@example.test`, lifecycleStatus: 'active', interviewStatus: 'complete', readinessRank, ...extra });
const session = (id: string, date: string, start = '10:00', end = '11:00', extra: Partial<Session> = {}): Session => ({
  id, kind: 'center', centerId: 'c1', title: 'Center', date, start, end, timeZone: zone, requiredStaffCount: 1, status: 'locked', ...extra });
const pair = (sessionId: string, volunteerId: string): ProposedAssignment => ({ sessionId, volunteerId });
function snapshot(volunteers: Array<Volunteer>, sessions: Array<Session>): Snapshot {
  const weekdays: Array<Weekday> = [1, 2, 3, 4, 5, 6, 7];
  return { ...emptySnapshot(), volunteers, sessions, recurringAvailability: volunteers.flatMap(v => weekdays.map(weekday => ({
    id: `availability-${v.id}-${weekday}`, volunteerId: v.id, weekday, start: '08:00', end: '20:00', timeZone: zone }))) };
}
function publish(input: Snapshot, assignments: Array<ProposedAssignment>): Snapshot {
  input.schedulingRuns = [{ id: 'run', inputRevision: 0, outputRevision: 4, status: 'completed', assignmentIds: [], backupIds: [], shortfalls: [] }];
  input.assignments = assignments.map((assignment, index) => ({ id: `published-${index}`, ...assignment, scheduleRevision: 4, status: 'assigned' }));
  return input;
}
const away = (id: string, volunteerId: string, date: string) => ({ id, volunteerId, date, kind: 'unavailable' as const, start: '08:00', end: '20:00', timeZone: zone });

/** A busy snapshot: started and upcoming sessions on both sides of the cutover, with every kind of noise the inputs must drop. */
function busy(): Snapshot {
  const sessions = [
    session('old', '2026-11-02'), session('early', '2026-12-28'), session('early-class', '2026-12-29', '10:00', '11:00', { kind: 'univ100', centerId: null, status: 'confirmed' }),
    session('mon', '2027-01-04'), session('tue', '2027-01-05', '10:00', '11:00', { centerId: 'c2' }), session('wed', '2027-01-06', '13:00', '14:00', { requiredStaffCount: 2 }),
    session('thu', '2027-01-07'), session('next-week', '2027-01-11'), session('cancelled', '2027-01-08', '10:00', '11:00', { status: 'cancelled' }),
    session('proposed', '2027-01-08', '12:00', '13:00', { status: 'proposed' }),
  ];
  const input = snapshot([volunteer('a', 1), volunteer('b', 2), volunteer('c', 3), volunteer('d', 3), volunteer('gone', 1, { lifecycleStatus: 'inactive' }), volunteer('new', 1, { interviewStatus: 'incomplete' })], sessions);
  input.availabilityExceptions = [away('long-ago', 'a', '2026-11-02'), away('this-week', 'b', '2027-01-07'), away('later', 'c', '2027-01-11')];
  return publish(input, [pair('old', 'a'), pair('mon', 'a'), pair('tue', 'a'), pair('wed', 'b'), pair('thu', 'gone'), pair('early', 'a'), pair('cancelled', 'b')]);
}

describe('scheduling inputs and the browser proposal', () => {
  it('without a search budget, proposes what the server allocator would, from inputs that survive a JSON round trip', () => {
    const input = busy();
    // A real JSON round trip, which structuredClone would not prove (it keeps undefined and other non-JSON values).
    // oxlint-disable-next-line unicorn/prefer-structured-clone -- The inputs travel as JSON.
    const inputs = JSON.parse(JSON.stringify(schedulingInputs(input, midweek))) as ReturnType<typeof schedulingInputs>;
    const { search: _search, ...proposal } = proposeSchedule(inputs, 0);
    expect(proposal).toEqual(generateSchedule(input, midweek.now, cutoverDate));
  });
  it('proposes the same schedule before the cutover as the server allocator', () => {
    const input = busy();
    const early = { now: '2026-12-20T12:00:00Z', cutoverDate };
    const { search, ...proposal } = proposeSchedule(schedulingInputs(input, early));
    expect(proposal).toEqual(generateSchedule(input, early.now, cutoverDate));
    expect(search).toMatchObject({ exhausted: false });
  });
  it('carries only the inputs a proposal needs, bounded by this week onward', () => {
    const inputs = schedulingInputs(busy(), midweek);
    expect(inputs).toMatchObject({ now: midweek.now, cutoverDate, publishedRevision: 4 });
    expect(inputs.sessions.map(item => item.id)).toEqual(['mon', 'tue', 'wed', 'thu', 'next-week', 'proposed']);
    expect(inputs.volunteers.map(item => item.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(new Set(inputs.recurringAvailability.map(row => row.volunteerId))).toEqual(new Set(['a', 'b', 'c', 'd']));
    expect(inputs.availabilityExceptions.map(row => row.id)).toEqual(['this-week', 'later']);
    expect(inputs.published).toEqual([pair('mon', 'a'), pair('tue', 'a'), pair('wed', 'b'), pair('thu', 'gone')]);
  });
  it('keeps sessions already worked this week in the inputs after a midweek republish stored only upcoming ones', () => {
    const days = ['2027-01-04', '2027-01-05', '2027-01-07', '2027-01-08'].map((date, index) => session(`d${index}`, date));
    const input = snapshot([volunteer('a'), volunteer('b')], days);
    input.schedulingRuns = [1, 2].map(revision => ({ id: `run-${revision}`, inputRevision: 0, outputRevision: revision, status: 'completed' as const, assignmentIds: [], backupIds: [], shortfalls: [] }));
    input.assignments = [['d0', 'a', 1], ['d1', 'a', 1], ['d2', 'a', 2], ['d3', 'b', 2]].map(([sessionId, volunteerId, scheduleRevision], index) =>
      ({ id: `row-${index}`, sessionId: sessionId as string, volunteerId: volunteerId as string, scheduleRevision: scheduleRevision as number, status: 'assigned' as const }));
    const inputs = schedulingInputs(input, midweek);
    expect(inputs.published).toEqual([pair('d2', 'a'), pair('d3', 'b'), pair('d0', 'a'), pair('d1', 'a')]);
    // The browser's proposal for the open session must not give 'a' a fourth session this week.
    const open = proposeSchedule({ ...inputs, published: inputs.published.filter(row => row.sessionId !== 'd3') }, 0);
    expect(open.assignments).not.toContainEqual(pair('d3', 'a'));
  });
  it('has no published revision before the first publication', () => {
    const inputs = schedulingInputs(snapshot([volunteer('a')], [session('mon', '2027-01-11')]), midweek);
    expect(inputs).toMatchObject({ publishedRevision: 0, published: [] });
  });
  it('round-trips assignments through the compact grouped form in session order', () => {
    const pairs = [pair('s2', 'b'), pair('s1', 'a'), pair('s2', 'a')];
    expect(groupAssignments(pairs)).toEqual([{ sessionId: 's2', volunteerIds: ['b', 'a'] }, { sessionId: 's1', volunteerIds: ['a'] }]);
    expect(flattenAssignments(groupAssignments(pairs))).toEqual([pair('s2', 'b'), pair('s2', 'a'), pair('s1', 'a')]);
  });
});

const week = () => snapshot([volunteer('a'), volunteer('b'), volunteer('c', 3)], [session('first', '2027-01-11'), session('second', '2027-01-12', '10:00', '11:00', { requiredStaffCount: 2 })]);
const review = (input: Snapshot, proposed: Array<ProposedAssignment>, at = midweek) => reviewProposal(input, at, proposed);

describe('reviewing a proposal for publication', () => {
  it('accepts a valid proposal and derives backups and shortfalls from it', () => {
    const result = review(week(), [pair('first', 'b'), pair('second', 'a')]);
    expect(result.violations).toEqual([]);
    expect(result.accepted).toEqual([pair('first', 'b'), pair('second', 'a')]);
    expect(result.derived).toEqual({
      backups: [{ sessionId: 'first', volunteerId: 'a', position: 1 }, { sessionId: 'first', volunteerId: 'c', position: 2 },
        { sessionId: 'second', volunteerId: 'b', position: 1 }, { sessionId: 'second', volunteerId: 'c', position: 2 }],
      shortfalls: [{ sessionId: 'second', required: 2, assigned: 1, missing: 1, reasons: { available: 2, counts: { unassigned: 2 } } }] });
  });
  it('quietly drops assignments for sessions that started since the preview', () => {
    const input = busy();
    const result = review(input, [pair('mon', 'a'), pair('tue', 'a'), pair('wed', 'b'), pair('thu', 'a')]);
    expect(result.dropped).toEqual([pair('mon', 'a'), pair('tue', 'a')]);
    expect(result.accepted).toEqual([pair('wed', 'b'), pair('thu', 'a')]);
    expect(result.violations).toEqual([]);
  });
  it('lists every hard-rule violation and derives nothing', () => {
    const input = week();
    input.volunteers[2]!.interviewStatus = 'incomplete';
    const result = review(input, [pair('first', 'c'), pair('first', 'a'), pair('second', 'a'), pair('second', 'a'), pair('nowhere', 'a')]);
    expect(result.violations.map(violation => [violation.rule, violation.sessionId, violation.volunteerId])).toEqual([
      ['ineligible', 'first', 'c'], ['over-staffed', 'first', 'c'], ['duplicate', 'second', 'a'], ['not-schedulable', 'nowhere', 'a']]);
    expect(result.derived).toBeNull();
  });
  it('requires frozen assignments to stay in a normal publish but not in a restore', () => {
    const input = publish(later(), [pair('soon', 'b')]);
    expect(reviewProposal(input, midweek, [pair('soon', 'a')]).violations.map(violation => violation.rule)).toEqual(['frozen-dropped']);
    const restored = reviewProposal(input, midweek, [pair('soon', 'a')], 'restore');
    expect(restored.violations).toEqual([]);
    expect(restored.accepted).toEqual([pair('soon', 'a')]);
  });
  it('treats a cancelled session as a violation, not as one that started', () => {
    const input = busy();
    const result = review(input, [pair('wed', 'b'), pair('cancelled', 'b')]);
    expect(result.dropped).toEqual([]);
    expect(result.violations.map(violation => [violation.rule, violation.sessionId])).toContainEqual(['not-schedulable', 'cancelled']);
  });
});

// Week of 2027-01-11 is more than 14 days after the run's 2027-01-06 instant, so nothing published there is kept; Wednesday's session is.
const later = () => snapshot([volunteer('a'), volunteer('b'), volunteer('c', 3)], [session('mon', '2027-01-04'), session('first', '2027-01-25'), session('second', '2027-01-26', '10:00', '11:00', { requiredStaffCount: 2 }), session('soon', '2027-01-08')]);
const restore = (input: Snapshot, revision: Array<ProposedAssignment>) => restoreProposal(input, midweek, revision);

describe('planning the restore of an earlier revision', () => {
  it('publishes a still-valid revision as it was, in session order', () => {
    const plan = restore(later(), [pair('second', 'b'), pair('first', 'a'), pair('second', 'a')]);
    expect(plan).toEqual({ assignments: [pair('first', 'a'), pair('second', 'a'), pair('second', 'b')], dropped: [], kept: [],
      added: [pair('first', 'a'), pair('second', 'a'), pair('second', 'b')], removed: [] });
  });
  it('drops assignments for sessions that have started, naming that reason', () => {
    const plan = restore(later(), [pair('mon', 'a'), pair('first', 'a')]);
    expect(plan.assignments).toEqual([pair('first', 'a')]);
    expect(plan.dropped).toEqual([{ sessionId: 'mon', volunteerId: 'a', reasons: ['started'] }]);
  });
  it('drops an assignment whose volunteer is no longer eligible or available, and keeps the rest', () => {
    const input = later();
    input.volunteers[2]!.interviewStatus = 'incomplete';
    input.availabilityExceptions = [away('away', 'b', '2027-01-26')];
    const plan = restore(input, [pair('first', 'c'), pair('second', 'b'), pair('second', 'a')]);
    expect(plan.assignments).toEqual([pair('second', 'a')]);
    expect(plan.dropped).toEqual([
      { sessionId: 'first', volunteerId: 'c', reasons: ['ineligible'] }, { sessionId: 'second', volunteerId: 'b', reasons: ['unavailable'] }]);
  });
  it('reports how the restored schedule differs from the published one', () => {
    const input = publish(later(), [pair('first', 'b'), pair('second', 'a')]);
    const plan = restore(input, [pair('first', 'a'), pair('second', 'a')]);
    expect([plan.added, plan.removed]).toEqual([[pair('first', 'a')], [pair('first', 'b')]]);
  });
  it('drops the later of two assignments that now clash, and one past the weekly ceiling', () => {
    const input = snapshot([volunteer('a')], [session('x', '2027-01-25'), session('y', '2027-01-25', '10:30', '11:30'),
      session('d1', '2027-01-26'), session('d2', '2027-01-27'), session('d3', '2027-01-28')]);
    const plan = restore(input, [pair('x', 'a'), pair('y', 'a'), pair('d1', 'a'), pair('d2', 'a'), pair('d3', 'a')]);
    expect(plan.assignments).toEqual([pair('x', 'a'), pair('d1', 'a'), pair('d2', 'a')]);
    expect(plan.dropped.map(row => [row.sessionId, row.reasons])).toEqual([['y', ['overlap']], ['d3', ['weekly-ceiling']]]);
  });
  it('replaces a frozen assignment with the restored one, since a restore overrides the 14-day freeze', () => {
    const input = publish(later(), [pair('soon', 'b')]);
    const plan = restore(input, [pair('soon', 'a'), pair('first', 'a')]);
    expect(plan.assignments).toEqual([pair('soon', 'a'), pair('first', 'a')]);
    expect(plan.kept).toEqual([]);
    expect([plan.added, plan.removed]).toEqual([[pair('soon', 'a'), pair('first', 'a')], [pair('soon', 'b')]]);
    expect(plan.dropped).toEqual([]);
  });
  it('replaces a hard-kept assignment before the cutover the same way', () => {
    const input = publish(snapshot([volunteer('a'), volunteer('b')], [session('early', '2026-12-28')]), [pair('early', 'b')]);
    const plan = restoreProposal(input, { now: '2026-12-20T12:00:00Z', cutoverDate }, [pair('early', 'a')]);
    expect(plan.assignments).toEqual([pair('early', 'a')]);
    expect(plan.removed).toEqual([pair('early', 'b')]);
  });
  it('leaves a session unstaffed when its restored volunteer is no longer valid, rather than keeping the frozen one', () => {
    const input = publish(later(), [pair('soon', 'b')]);
    input.availabilityExceptions = [away('away', 'a', '2027-01-08')];
    const plan = restore(input, [pair('soon', 'a')]);
    expect(plan.assignments).toEqual([]);
    expect(plan.dropped).toEqual([{ sessionId: 'soon', volunteerId: 'a', reasons: ['unavailable'] }]);
    expect(plan.removed).toEqual([pair('soon', 'b')]);
  });
  it('still keeps published assignments on sessions the restored revision did not staff, unless a restored one rules them out', () => {
    const input = publish(later(), [pair('soon', 'b'), pair('first', 'c')]);
    const plan = restore(input, [pair('first', 'a')]);
    expect(plan.assignments).toEqual([pair('soon', 'b'), pair('first', 'a')]);
    expect(plan.kept).toEqual([pair('soon', 'b')]);
    expect([plan.added, plan.removed]).toEqual([[pair('first', 'a')], [pair('first', 'c')]]);
  });
  it('overrides only the freeze: a restored assignment still cannot pass the weekly ceiling', () => {
    const input = snapshot([volunteer('a')], [session('d1', '2027-01-07'), session('d2', '2027-01-08'), session('d3', '2027-01-09'), session('d4', '2027-01-10')]);
    const plan = restore(publish(input, [pair('d1', 'a')]), [pair('d1', 'a'), pair('d2', 'a'), pair('d3', 'a'), pair('d4', 'a')]);
    expect(plan.dropped.map(row => [row.sessionId, row.reasons])).toEqual([['d4', ['weekly-ceiling']]]);
  });
  it('always plans something the one publication check accepts, deriving backups and shortfalls from it', () => {
    const input = publish(later(), [pair('soon', 'b')]);
    const plan = restore(input, [pair('soon', 'a'), pair('first', 'a'), pair('first', 'c'), pair('mon', 'a')]);
    expect(plan.assignments).toEqual([pair('soon', 'a'), pair('first', 'a')]);
    const reviewed = reviewProposal(input, midweek, plan.assignments, 'restore');
    expect(reviewed.violations).toEqual([]);
    expect(reviewed.accepted).toEqual(plan.assignments);
    expect(reviewed.derived!.shortfalls).toEqual([{ sessionId: 'second', required: 2, assigned: 0, missing: 2, reasons: { available: 3, counts: { unassigned: 3 } } }]);
  });
});
