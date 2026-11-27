import { Temporal } from '@js-temporal/polyfill';
import { describe, expect, it } from 'vitest';
import { checkSchedule, compareScores, scheduleModel, scoreLevels, scoreSchedule } from '../../src/shared/domain/schedule-rules';
import type { RuleSettings } from '../../src/shared/domain/schedule-rules';
import { deriveSchedule, generateSchedule, selectBackup } from '../../src/shared/domain/scheduler';
import { emptySnapshot } from '../../src/shared/domain/models';
import type { ProposedAssignment, Session, Snapshot, Volunteer, Weekday } from '../../src/shared/domain/models';

const zone = 'America/New_York';
const cutoverDate = '2027-01-01';
const settings: RuleSettings = { now: '2026-12-01T12:00:00Z', cutoverDate };
// Monday 2027-01-04 starts a Monday–Sunday week after the cutover.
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
const violations = (input: Snapshot, assignments: Array<ProposedAssignment>, at = settings) =>
  checkSchedule(scheduleModel(input, at), assignments).map(v => [v.rule, v.sessionId, v.volunteerId]);
const score = (input: Snapshot, assignments: Array<ProposedAssignment>, at = settings) => scoreSchedule(scheduleModel(input, at), assignments);
const withoutBackup = (input: Snapshot, assignments: Array<ProposedAssignment>) => score(input, assignments)[scoreLevels.indexOf('sessionsWithoutBackup')];
function publish(input: Snapshot, assignments: Array<ProposedAssignment>): Snapshot {
  input.schedulingRuns = [{ id: 'run', inputRevision: 0, outputRevision: 1, status: 'completed', assignmentIds: [], backupIds: [], shortfalls: [] }];
  input.assignments = assignments.map((assignment, index) => ({ id: `published-${index}`, ...assignment, scheduleRevision: 1, status: 'assigned' }));
  return input;
}
/** A 10:00–11:00 center session on `date`. */
const on = (date: string, id: string, extra: Partial<Session> = {}) => session(id, '10:00', '11:00', { date, ...extra });
const assign = (volunteerId: string, ...sessionIds: Array<string>) => sessionIds.map(id => pair(id, volunteerId));
const univ100 = (id: string, start: string, end: string) => session(id, start, end, { kind: 'univ100', centerId: null, status: 'confirmed' });
const center = (id: string, centerId: string, start: string, end: string) => session(id, start, end, { centerId });
const beforeCutover = (item: Session) => ({ ...item, date: '2026-12-28' });
const bufferCheck = (first: Session, second: Session) => violations(snapshot([volunteer('a')], [first, second]), [pair(first.id, 'a'), pair(second.id, 'a')]);
const weeklyCheck = (sessions: Array<Session>, input = snapshot([volunteer('a')], sessions)) => violations(input, sessions.map(item => pair(item.id, 'a')));
const rankThreeInput = (date = monday) => snapshot([volunteer('a', 3), volunteer('b', 3), volunteer('c', 2)], [session('pair', '10:00', '11:00', { requiredStaffCount: 2, date })]);
const frozenInput = () => publish(snapshot([volunteer('a'), volunteer('b')], [session('s1')]), [pair('s1', 'a')]);
const weekSessions = (week: number) => [`w${week}-mon`, `w${week}-wed`];
const bufferPair = (date: string) => [session('x', '10:00', '11:00', { date }), session('y', '11:30', '12:30', { date, centerId: 'c2' })];
/** Seed allocator output as `session:volunteer`, asserting it passes the checker. */
function seedPairs(input: Snapshot, at = settings) {
  const output = generateSchedule(input, at.now, at.cutoverDate);
  expect(violations(input, output.assignments, at)).toEqual([]);
  return output.assignments.map(assignment => `${assignment.sessionId}:${assignment.volunteerId}`);
}

describe('known greedy failure', () => {
  // Two one-person sessions overlap; `a` can do both, `b` only the first.
  const input = snapshot([volunteer('a'), volunteer('b')], [session('first'), session('second', '10:30', '11:30')]);
  input.availabilityExceptions = [{ id: 'b-busy', volunteerId: 'b', date: monday, kind: 'unavailable', start: '11:00', end: '11:30', timeZone: zone }];

  it('leaves the second session empty in the seed allocator', () => {
    expect(generateSchedule(input, settings.now, cutoverDate)).toMatchObject({
      assignments: [pair('first', 'a')], shortfalls: [{ sessionId: 'second', required: 1, assigned: 0, missing: 1 }] });
  });
  it('ranks the swapped schedule strictly better, and both pass the checker', () => {
    const seed = [pair('first', 'a')], swapped = [pair('first', 'b'), pair('second', 'a')];
    expect(violations(input, seed)).toEqual([]);
    expect(violations(input, swapped)).toEqual([]);
    expect(compareScores(score(input, swapped), score(input, seed))).toBeLessThan(0);
    expect(compareScores(score(input, seed), score(input, swapped))).toBeGreaterThan(0);
  });
});

describe('hard rules carried over from the current scheduler', () => {
  it('reports ineligible, unavailable, overlapping, duplicate, over-staffed and unschedulable assignments', () => {
    const input = snapshot([volunteer('a'), volunteer('b'), { ...volunteer('new'), lifecycleStatus: 'newly-joined' }],
      [session('s1'), session('s2', '10:30', '11:30'), session('late', '19:30', '20:30'), session('gone', '13:00', '14:00', { status: 'cancelled' })]);
    expect(violations(input, [pair('s1', 'new'), pair('late', 'a'), pair('s1', 'a'), pair('s2', 'a'), pair('s1', 'b'), pair('s2', 'a'), pair('gone', 'b')])).toEqual([
      ['over-staffed', 's1', 'b'], ['ineligible', 's1', 'new'], ['over-staffed', 's1', 'new'],
      ['overlap', 's2', 'a'], ['overlap', 's2', 'a'], ['duplicate', 's2', 'a'],
      ['unavailable', 'late', 'a'], ['not-schedulable', 'gone', 'b'],
    ]);
  });
  it('uses dated exceptions for full-session availability', () => {
    const input = snapshot([volunteer('a')], [session('s1')]);
    input.availabilityExceptions = [{ id: 'gap', volunteerId: 'a', date: monday, kind: 'unavailable', start: '10:59', end: '11:30', timeZone: zone }];
    expect(violations(input, [pair('s1', 'a')])).toEqual([['unavailable', 's1', 'a']]);
  });
});

describe('travel buffers after the cutover', () => {
  it('needs 30 minutes between two univ100 classes', () => {
    expect(bufferCheck(univ100('x', '10:00', '11:00'), univ100('y', '11:29', '12:00'))).toEqual([['travel-buffer', 'y', 'a']]);
    expect(bufferCheck(univ100('x', '10:00', '11:00'), univ100('y', '11:30', '12:00'))).toEqual([]);
  });
  it('needs 90 minutes between a class and a center session, in either order', () => {
    expect(bufferCheck(univ100('x', '10:00', '11:00'), center('y', 'c1', '12:29', '13:00'))).toEqual([['travel-buffer', 'y', 'a']]);
    expect(bufferCheck(univ100('x', '10:00', '11:00'), center('y', 'c1', '12:30', '13:00'))).toEqual([]);
    expect(bufferCheck(center('x', 'c1', '10:00', '11:00'), univ100('y', '12:29', '13:00'))).toEqual([['travel-buffer', 'y', 'a']]);
  });
  it('needs 90 minutes between different centers but none at the same center', () => {
    expect(bufferCheck(center('x', 'c1', '10:00', '11:00'), center('y', 'c2', '12:29', '13:00'))).toEqual([['travel-buffer', 'y', 'a']]);
    expect(bufferCheck(center('x', 'c1', '10:00', '11:00'), center('y', 'c2', '12:30', '13:00'))).toEqual([]);
    expect(bufferCheck(center('x', 'c1', '10:00', '11:00'), center('y', 'c1', '11:00', '12:00'))).toEqual([]);
  });
  it('does not apply to sessions before the cutover', () => {
    expect(bufferCheck(beforeCutover(univ100('x', '10:00', '11:00')), beforeCutover(center('y', 'c2', '11:00', '12:00')))).toEqual([]);
  });
});

describe('rank-3 pairs after the cutover', () => {
  it('never staffs a two-person session with two rank-3 volunteers', () => {
    expect(violations(rankThreeInput(), [pair('pair', 'a'), pair('pair', 'b')])).toEqual([['rank-3-pair', 'pair', 'b']]);
    expect(violations(rankThreeInput(), [pair('pair', 'a'), pair('pair', 'c')])).toEqual([]);
    expect(violations(rankThreeInput('2026-12-28'), [pair('pair', 'a'), pair('pair', 'b')])).toEqual([]);
  });
});

describe('weekly ceiling after the cutover', () => {
  const week = ['2027-01-04', '2027-01-05', '2027-01-06'].map((date, index) => on(date, `w${index}`));
  it('allows three sessions in a Monday–Sunday week and rejects a fourth', () => {
    expect(weeklyCheck(week)).toEqual([]);
    expect(weeklyCheck([...week, on('2027-01-10', 'sunday')])).toEqual([['weekly-ceiling', 'sunday', 'a']]);
    expect(weeklyCheck([...week, on('2027-01-11', 'next-monday')])).toEqual([]);
  });
  it('places a session in the New York week of its start instant', () => {
    // 02:00 Monday in London is 21:00 Sunday in New York.
    const london = on('2027-01-11', 'london', { start: '02:00', end: '03:00', timeZone: 'Europe/London' });
    const input = snapshot([volunteer('a')], [...week, london]);
    input.recurringAvailability.push({ id: 'a-london', volunteerId: 'a', weekday: 1, start: '01:00', end: '04:00', timeZone: 'Europe/London' });
    expect(weeklyCheck([...week, london], input)).toEqual([['weekly-ceiling', 'london', 'a']]);
  });
  it('counts only sessions on or after the cutover', () => {
    const cutoverWeek = ['2026-12-28', '2026-12-29', '2026-12-30', '2027-01-01'].map((date, index) => on(date, `x${index}`));
    expect(weeklyCheck(cutoverWeek)).toEqual([]);
  });
});

describe('14-day freeze of published assignments', () => {
  // 15:00Z is 10:00 in New York, exactly 14 days before the Monday session starts.
  const atBoundary = { now: '2026-12-21T15:00:00Z', cutoverDate };
  it('keeps a published assignment for a session starting within 14 days', () => {
    expect(violations(frozenInput(), [pair('s1', 'b')], atBoundary)).toEqual([['frozen-dropped', 's1', 'a']]);
    expect(violations(frozenInput(), [pair('s1', 'a')], atBoundary)).toEqual([]);
    expect(scheduleModel(frozenInput(), atBoundary).frozen).toEqual([pair('s1', 'a')]);
  });
  it('lets a published assignment move when the session starts more than 14 days after the run', () => {
    expect(violations(frozenInput(), [pair('s1', 'b')], { now: '2026-12-21T14:59:00Z', cutoverDate })).toEqual([]);
  });
  it('keeps a published assignment before the cutover however far away the session is', () => {
    const early = publish(snapshot([volunteer('a'), volunteer('b')], [session('s1', '10:00', '11:00', { date: '2026-12-28' })]), [pair('s1', 'a')]);
    expect(scheduleModel(early, settings).frozen).toEqual([pair('s1', 'a')]);
    expect(violations(early, [pair('s1', 'b')])).toEqual([['frozen-dropped', 's1', 'a']]);
    expect(violations(early, [pair('s1', 'a')])).toEqual([]);
  });
  it('drops a kept pre-cutover assignment only when it is no longer valid', () => {
    const early = () => publish(snapshot([volunteer('a'), volunteer('b')], [session('s1', '10:00', '11:00', { date: '2026-12-28' })]), [pair('s1', 'a')]);
    const unavailable = early();
    unavailable.availabilityExceptions = [{ id: 'away', volunteerId: 'a', date: '2026-12-28', kind: 'unavailable', start: '10:00', end: '11:00', timeZone: zone }];
    const ineligible = early();
    ineligible.volunteers[0]!.interviewStatus = 'incomplete';
    const cancelled = early();
    cancelled.sessions[0]!.status = 'cancelled';
    const changed = early();
    changed.sessions[0]!.start = '07:00';
    changed.sessions[0]!.end = '07:30';
    changed.availabilityExceptions = [{ id: 'b-early', volunteerId: 'b', date: '2026-12-28', kind: 'available', start: '07:00', end: '07:30', timeZone: zone }];
    for (const input of [unavailable, ineligible, cancelled, changed]) {
      expect(scheduleModel(input, settings).frozen).toEqual([]);
    }
    expect(violations(unavailable, [pair('s1', 'b')])).toEqual([]);
  });
  it('drops a frozen assignment that a rule now makes impossible, so the position can be refilled', () => {
    const unavailable = frozenInput();
    unavailable.availabilityExceptions = [{ id: 'away', volunteerId: 'a', date: monday, kind: 'unavailable', start: '10:00', end: '11:00', timeZone: zone }];
    const ineligible = frozenInput();
    ineligible.volunteers[0]!.lifecycleStatus = 'inactive';
    const moved = frozenInput();
    moved.sessions[0]!.start = '07:00';
    moved.availabilityExceptions = [{ id: 'b-early', volunteerId: 'b', date: monday, kind: 'available', start: '07:00', end: '08:00', timeZone: zone }];
    for (const changed of [unavailable, ineligible, moved]) {
      expect(scheduleModel(changed, atBoundary).frozen).toEqual([]);
      expect(violations(changed, [pair('s1', 'b')], atBoundary)).toEqual([]);
    }
    const cancelled = frozenInput();
    cancelled.sessions[0]!.status = 'cancelled';
    expect(violations(cancelled, [], atBoundary)).toEqual([]);
  });
  it('drops the later of two frozen assignments that now conflict', () => {
    const conflicting = publish(snapshot([volunteer('a')], [session('s1'), session('s2', '10:30', '11:30')]), [pair('s1', 'a'), pair('s2', 'a')]);
    expect(scheduleModel(conflicting, atBoundary).frozen).toEqual([pair('s1', 'a')]);
  });
  it('counts frozen assignments toward the weekly ceiling', () => {
    const days = ['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07'].map((date, index) => session(`d${index}`, '10:00', '11:00', { date }));
    const frozen = publish(snapshot([volunteer('a')], days), days.slice(0, 3).map(item => pair(item.id, 'a')));
    expect(violations(frozen, days.map(item => pair(item.id, 'a')), atBoundary)).toEqual([['weekly-ceiling', 'd3', 'a']]);
  });
  it('counts published sessions that already started this week toward the weekly ceiling and buffers', () => {
    const days = ['2027-01-04', '2027-01-05', '2027-01-07', '2027-01-08'].map((date, index) => session(`d${index}`, '10:00', '11:00', { date }));
    const later = session('other-center', '11:30', '12:30', { date: '2027-01-05', centerId: 'c2' });
    const started = publish(snapshot([volunteer('a')], [...days, later]), [pair('d0', 'a'), pair('d1', 'a')]);
    // Tuesday 11:15 in New York: Monday's and Tuesday's sessions have started.
    const midweek = { now: '2027-01-05T16:15:00Z', cutoverDate };
    expect(violations(started, [pair('d2', 'a'), pair('d3', 'a')], midweek)).toEqual([['weekly-ceiling', 'd3', 'a']]);
    expect(violations(started, [pair('other-center', 'a')], midweek)).toEqual([['travel-buffer', 'other-center', 'a']]);
  });
  it('counts sessions already worked this week that only an earlier revision staffed', () => {
    const days = ['2027-01-04', '2027-01-05', '2027-01-07', '2027-01-08'].map((date, index) => session(`d${index}`, '10:00', '11:00', { date }));
    const input = snapshot([volunteer('a')], days);
    // Revision 1 staffed Monday and Tuesday; the midweek republish (revision 2) stored only the upcoming Thursday.
    input.schedulingRuns = [1, 2].map(revision => ({ id: `run-${revision}`, inputRevision: 0, outputRevision: revision, status: 'completed' as const, assignmentIds: [], backupIds: [], shortfalls: [] }));
    input.assignments = [['d0', 1], ['d1', 1], ['d2', 2]].map(([sessionId, scheduleRevision], index) =>
      ({ id: `published-${index}`, sessionId: sessionId as string, volunteerId: 'a', scheduleRevision: scheduleRevision as number, status: 'assigned' as const }));
    const midweek = { now: '2027-01-05T16:15:00Z', cutoverDate };
    expect(violations(input, [pair('d2', 'a'), pair('d3', 'a')], midweek)).toEqual([['weekly-ceiling', 'd3', 'a']]);
  });
  it('does not count a started assignment that was cancelled', () => {
    const days = ['2027-01-04', '2027-01-05', '2027-01-07', '2027-01-08'].map((date, index) => session(`d${index}`, '10:00', '11:00', { date }));
    const input = publish(snapshot([volunteer('a')], days), [pair('d0', 'a'), pair('d1', 'a')]);
    input.assignments[0] = { ...input.assignments[0]!, status: 'cancelled' };
    const midweek = { now: '2027-01-05T16:15:00Z', cutoverDate };
    expect(violations(input, [pair('d2', 'a'), pair('d3', 'a')], midweek)).toEqual([]);
  });
});

/** The objective level that decides between two schedules, asserting `better` wins. */
function decidingLevel(input: Snapshot, better: Array<ProposedAssignment>, worse: Array<ProposedAssignment>) {
  const model = scheduleModel(input, settings);
  const a = scoreSchedule(model, better), b = scoreSchedule(model, worse);
  expect(compareScores(a, b)).toBeLessThan(0);
  return scoreLevels[a.findIndex((value, level) => value !== b[level])];
}

describe('schedule objective', () => {
  it('prefers fewer sessions with no one over fewer unfilled positions', () => {
    const input = snapshot([volunteer('a'), volunteer('b')], [session('two', '10:00', '11:00', { requiredStaffCount: 2 }), session('one', '10:30', '11:30')]);
    expect(decidingLevel(input, [pair('two', 'a'), pair('one', 'b')], [pair('two', 'a'), pair('two', 'b')])).toBe('emptySessions');
  });
  it('allows a third weekly session only when it prevents a session from having no one', () => {
    const week = [on('2027-01-04', 'mon'), on('2027-01-05', 'tue'), on('2027-01-06', 'wed'), on('2027-01-07', 'thu', { requiredStaffCount: 2 })];
    const input = snapshot([volunteer('a'), volunteer('b')], week);
    expect(decidingLevel(input, assign('a', 'mon', 'tue', 'wed'), assign('a', 'mon', 'tue'))).toBe('emptySessions');
    expect(decidingLevel(input, [...assign('a', 'mon', 'tue'), pair('thu', 'b')], [...assign('a', 'mon', 'tue', 'thu'), pair('thu', 'b')])).toBe('overLimitAssignments');
  });
  it('spreads over-limit assignments across different volunteers', () => {
    const first = ['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08', '2027-01-09'].map((date, index) => on(date, `x${index + 1}`));
    const second = ['2027-01-11', '2027-01-12', '2027-01-13', '2027-01-14'].map((date, index) => on(date, `y${index + 1}`));
    const input = snapshot([volunteer('a'), volunteer('b'), volunteer('c')], [...first, ...second]);
    expect(decidingLevel(input, [...assign('a', 'x1', 'x2', 'x3', 'y1', 'y2'), ...assign('b', 'x4', 'x5', 'x6'), ...assign('c', 'y3', 'y4')],
      [...assign('a', 'x1', 'x2', 'x3', 'y1', 'y2', 'y3'), ...assign('b', 'x4', 'x5'), ...assign('c', 'x6', 'y4')])).toBe('overLimitSpread');
  });
  it('then prefers fewer unfilled positions', () => {
    const input = snapshot([volunteer('a'), volunteer('b')], [session('two', '10:00', '11:00', { requiredStaffCount: 2 })]);
    expect(decidingLevel(input, assign('a', 'two').concat(assign('b', 'two')), assign('a', 'two'))).toBe('unfilledPositions');
  });
  it('then keeps published assignments, ahead of readiness rank', () => {
    const input = publish(snapshot([volunteer('a', 2), volunteer('b', 1)], [session('s1')]), [pair('s1', 'a')]);
    expect(decidingLevel(input, [pair('s1', 'a')], [pair('s1', 'b')])).toBe('publishedDropped');
  });
  it('then prefers fewer volunteer-days with two or more sessions', () => {
    const input = snapshot([volunteer('a'), volunteer('b')], [on(monday, 'mon-am'), session('mon-pm', '12:00', '13:00'), on('2027-01-05', 'tue')]);
    expect(decidingLevel(input, [...assign('a', 'mon-am', 'tue'), pair('mon-pm', 'b')], [...assign('a', 'mon-am', 'mon-pm'), pair('tue', 'b')])).toBe('multiSessionDays');
  });
  it('then prefers rank-1 assignments, then rank-2', () => {
    const input = snapshot([volunteer('a', 1), volunteer('b', 2), volunteer('c', 3)], [session('s1')]);
    expect(decidingLevel(input, [pair('s1', 'a')], [pair('s1', 'b')])).toBe('nonRank1Assignments');
    expect(decidingLevel(input, [pair('s1', 'b')], [pair('s1', 'c')])).toBe('rank3Assignments');
  });
  it('then prefers an even workload across volunteers', () => {
    const input = snapshot([volunteer('a'), volunteer('b')], [on(monday, 'mon'), on('2027-01-05', 'tue')]);
    expect(decidingLevel(input, [pair('mon', 'a'), pair('tue', 'b')], assign('a', 'mon', 'tue'))).toBe('workload');
  });
  it('then avoids heavy weeks back to back for one volunteer', () => {
    const weeks = ['2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25'];
    const sessions = weeks.flatMap((date, week) => [on(date, `w${week}-mon`), on(Temporal.PlainDate.from(date).add({ days: 2 }).toString(), `w${week}-wed`)]);
    const input = snapshot([volunteer('a'), volunteer('b')], sessions);
    expect(decidingLevel(input, [...assign('a', ...weekSessions(0), ...weekSessions(2)), ...assign('b', ...weekSessions(1), ...weekSessions(3))],
      [...assign('a', ...weekSessions(0), ...weekSessions(1)), ...assign('b', ...weekSessions(2), ...weekSessions(3))])).toBe('backToBackHeavyWeeks');
  });
  it('then prefers fewer sessions with no backup', () => {
    // `c` can do only `here`; whoever takes `here` overlaps `there`.
    const input = snapshot([volunteer('a'), volunteer('b'), volunteer('c')], [session('here'), session('there', '10:30', '11:30', { centerId: 'c2' })]);
    input.availabilityExceptions = [{ id: 'c-busy', volunteerId: 'c', date: monday, kind: 'unavailable', start: '11:00', end: '11:30', timeZone: zone }];
    expect(decidingLevel(input, [pair('here', 'c'), pair('there', 'a')], [pair('here', 'a'), pair('there', 'b')])).toBe('sessionsWithoutBackup');
  });
  describe('no backup', () => {
    it('counts a session whose only free volunteer is inside a travel buffer, as the backup list does', () => {
      const input = snapshot([volunteer('a'), volunteer('b')], [session('far', '08:30', '09:30', { date: '2027-01-06', centerId: 'c2' }), on('2027-01-06', 'target')]);
      const assignments = [pair('far', 'a'), pair('target', 'b')];
      expect(derive(input, assignments).backups).toEqual([]);
      expect(withoutBackup(input, assignments)).toBe(2);
    });
    it('counts a session whose only free volunteer is at the weekly ceiling, as the backup list does', () => {
      const input = snapshot([volunteer('full'), volunteer('owner')], [on('2027-01-04', 'mon'), on('2027-01-05', 'tue'), on('2027-01-07', 'thu'), on('2027-01-06', 'target')]);
      const assignments = [...assign('full', 'mon', 'tue', 'thu'), pair('target', 'owner')];
      expect(derive(input, assignments).backups.filter(backup => backup.sessionId === 'target')).toEqual([]);
      expect(withoutBackup(input, assignments)).toBe(1);
    });
    it('does not count a session that has a backup', () => {
      const input = snapshot([volunteer('a'), volunteer('b')], [on('2027-01-06', 'target')]);
      expect(derive(input, [pair('target', 'a')]).backups).toHaveLength(1);
      expect(withoutBackup(input, [pair('target', 'a')])).toBe(0);
    });
  });
  it('ties completely on identical schedules', () => {
    const input = snapshot([volunteer('a')], [session('s1')]);
    expect(compareScores(score(input, [pair('s1', 'a')]), score(input, [pair('s1', 'a')]))).toBe(0);
  });
});

describe('seed allocator after the cutover', () => {
  it('keeps travel buffers that the current rules ignore before the cutover', () => {
    expect(seedPairs(snapshot([volunteer('a', 1), volunteer('b', 2)], bufferPair(monday)))).toEqual(['x:a', 'y:b']);
    expect(seedPairs(snapshot([volunteer('a', 1), volunteer('b', 2)], bufferPair('2026-12-28')))).toEqual(['x:a', 'y:a']);
  });
  it('never pairs two rank-3 volunteers', () => {
    const two = [session('pair', '10:00', '11:00', { requiredStaffCount: 2 })];
    expect(generateSchedule(snapshot([volunteer('c', 3), volunteer('d', 3)], two), settings.now, cutoverDate))
      .toMatchObject({ assignments: [pair('pair', 'c')], shortfalls: [{ sessionId: 'pair', required: 2, assigned: 1, missing: 1 }] });
    expect(seedPairs(snapshot([volunteer('c', 3), volunteer('d', 3), volunteer('e', 2)], two))).toEqual(['pair:e', 'pair:c']);
  });
  it('treats two sessions per week as a hard cap, counting frozen assignments', () => {
    const days = ['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-11'].map((date, index) => on(date, `d${index}`));
    expect(seedPairs(snapshot([volunteer('a', 1), volunteer('b', 2)], days))).toEqual(['d0:a', 'd1:a', 'd2:b', 'd3:a']);
    const frozen = publish(snapshot([volunteer('a', 2), volunteer('b', 1)], days), [pair('d0', 'a'), pair('d1', 'a')]);
    expect(seedPairs(frozen, { now: '2026-12-28T12:00:00Z', cutoverDate })).toEqual(['d0:a', 'd1:a', 'd2:b', 'd3:b']);
  });
  it('only fills open positions before the cutover and keeps what was published, whatever the rank', () => {
    const input = publish(snapshot([volunteer('a', 1), volunteer('b', 2), volunteer('c', 1)], [session('two', '10:00', '11:00', { date: '2026-12-28', requiredStaffCount: 2 })]), [pair('two', 'b')]);
    expect(seedPairs(input)).toEqual(['two:b', 'two:a']);
    input.volunteers[1]!.lifecycleStatus = 'inactive';
    expect(seedPairs(input)).toEqual(['two:a', 'two:c']);
  });
  it('keeps frozen assignments and fills open positions inside the window', () => {
    const input = publish(snapshot([volunteer('a', 1), volunteer('b', 2), volunteer('c', 1)], [session('two', '10:00', '11:00', { requiredStaffCount: 2 })]), [pair('two', 'b')]);
    expect(seedPairs(input, { now: '2026-12-28T12:00:00Z', cutoverDate })).toEqual(['two:b', 'two:a']);
    expect(seedPairs(input)).toEqual(['two:a', 'two:c']);
  });
  it('refills a frozen position that a rule now makes impossible', () => {
    const input = publish(snapshot([volunteer('a', 1), volunteer('b', 2)], [session('s1')]), [pair('s1', 'b')]);
    input.volunteers[1]!.interviewStatus = 'incomplete';
    expect(seedPairs(input, { now: '2026-12-28T12:00:00Z', cutoverDate })).toEqual(['s1:a']);
  });
  it('produces identical output for identical and reordered inputs', () => {
    const days = ['2027-01-04', '2027-01-05', '2027-01-06'].map((date, index) => on(date, `d${index}`, { requiredStaffCount: 2 }));
    const input = snapshot([volunteer('a', 1), volunteer('b', 3), volunteer('c', 3), volunteer('d', 2)], days);
    const reordered = { ...structuredClone(input), volunteers: [...input.volunteers].reverse(), sessions: [...input.sessions].reverse() };
    expect(generateSchedule(input, settings.now, cutoverDate)).toEqual(generateSchedule(structuredClone(input), settings.now, cutoverDate));
    expect(generateSchedule(reordered, settings.now, cutoverDate)).toEqual(generateSchedule(input, settings.now, cutoverDate));
  });
});

describe('determinism of rules and scores', () => {
  it('returns identical violations and scores for identical and reordered inputs', () => {
    const input = publish(snapshot([volunteer('a', 3), volunteer('b', 3), volunteer('c')], [session('pair', '10:00', '11:00', { requiredStaffCount: 2 }), session('next', '11:00', '12:00', { centerId: 'c2' })]),
      [pair('pair', 'c')]);
    const proposal = [pair('next', 'a'), pair('pair', 'a'), pair('pair', 'b')];
    const at = { now: '2026-12-28T12:00:00Z', cutoverDate };
    const reordered = { ...structuredClone(input), volunteers: [...input.volunteers].reverse(), sessions: [...input.sessions].reverse() };
    const first = checkSchedule(scheduleModel(input, at), proposal);
    expect(first.map(v => v.rule)).toEqual(['rank-3-pair', 'travel-buffer', 'frozen-dropped']);
    expect(checkSchedule(scheduleModel(structuredClone(input), at), proposal)).toEqual(first);
    expect(checkSchedule(scheduleModel(reordered, at), [...proposal].reverse())).toEqual(first);
    expect(scoreSchedule(scheduleModel(reordered, at), [...proposal].reverse())).toEqual(scoreSchedule(scheduleModel(input, at), proposal));
  });
});

// Monday–Thursday of one week after the cutover, all at the same center.
const week = [on('2027-01-04', 'mon'), on('2027-01-05', 'tue'), on('2027-01-06', 'wed'), on('2027-01-07', 'thu')];
const derive = (input: Snapshot, assignments: Array<ProposedAssignment>, at = settings) => deriveSchedule(input, scheduleModel(input, at), assignments);
const backupIds = (input: Snapshot, assignments: Array<ProposedAssignment>, sessionId: string) =>
  derive(input, assignments).backups.filter(backup => backup.sessionId === sessionId).map(backup => backup.volunteerId);
const cancelled = (volunteers: Array<Volunteer>, backups: Array<string>, assigned: Array<ProposedAssignment>, extra: Array<Session> = []) => {
  const input = publish(snapshot(volunteers, [...week, ...extra]), assigned);
  input.backups = backups.map((id, index) => ({ id: `backup-${id}`, sessionId: 'wed', volunteerId: id, scheduleRevision: 1, position: index + 1, status: 'available' }));
  return input;
};
const promote = (input: Snapshot) => selectBackup(input, week[2]!, settings);

const reasonsFor = (input: Snapshot, assignments: Array<ProposedAssignment>) =>
  derive(input, assignments).shortfalls.find(shortfall => shortfall.sessionId === 'target')?.reasons;

describe('backups and shortfalls derived from accepted assignments', () => {

  it('keeps volunteers already at 2 sessions that week on the list, after everyone under the limit', () => {
    const input = snapshot([volunteer('busy', 1), volunteer('fresh', 2), volunteer('rookie', 3), volunteer('owner', 1)], week);
    const assignments = [...assign('busy', 'mon', 'tue'), pair('wed', 'owner')];
    expect(backupIds(input, assignments, 'wed')).toEqual(['fresh', 'rookie', 'busy']);
  });
  it('leaves out volunteers at the weekly ceiling and those blocked by a travel buffer', () => {
    const input = snapshot([volunteer('full'), volunteer('far'), volunteer('ok'), volunteer('owner')],
      [...week, session('elsewhere', '08:30', '09:30', { date: '2027-01-06', centerId: 'c2' })]);
    const assignments = [...assign('full', 'mon', 'tue', 'thu'), pair('elsewhere', 'far'), pair('wed', 'owner')];
    expect(backupIds(input, assignments, 'wed')).toEqual(['ok']);
  });
  it('orders backups before the cutover as before, with no weekly limit', () => {
    const early = ['2026-12-21', '2026-12-22', '2026-12-23'].map((date, index) => on(date, `early${index}`));
    const input = snapshot([volunteer('busy', 1), volunteer('fresh', 2), volunteer('owner', 1)], early);
    expect(backupIds(input, [...assign('busy', 'early0', 'early1'), pair('early2', 'owner')], 'early2')).toEqual(['busy', 'fresh']);
  });
  it('derives shortfalls from the accepted assignments only', () => {
    const input = snapshot([volunteer('a'), volunteer('b')], [session('two', '10:00', '11:00', { requiredStaffCount: 2 }), session('one', '12:00', '13:00'), session('none', '14:00', '15:00', { requiredStaffCount: 0 })]);
    expect(derive(input, [pair('two', 'a')]).shortfalls).toEqual([
      { sessionId: 'two', required: 2, assigned: 1, missing: 1, reasons: { available: 1, counts: { unassigned: 1 } } },
      { sessionId: 'one', required: 1, assigned: 0, missing: 1, reasons: { available: 2, counts: { unassigned: 2 } } }]);
    expect(derive(input, [pair('two', 'a'), pair('two', 'b'), pair('one', 'a')]).shortfalls).toEqual([]);
  });
  describe('why each shortfall happened', () => {
    // `target` is a 10:00–11:00 session on Wednesday 2027-01-06 that one volunteer is short for.
    const target = on('2027-01-06', 'target');

    it('says no one is available when no eligible volunteer can attend the whole session', () => {
      const input = snapshot([volunteer('a')], [target]);
      input.availabilityExceptions = [{ id: 'away', volunteerId: 'a', date: '2027-01-06', kind: 'unavailable', start: '10:00', end: '11:00', timeZone: zone }];
      expect(reasonsFor(input, [])).toEqual({ available: 0, counts: {} });
    });
    it('counts volunteers at the weekly limit', () => {
      const input = snapshot([volunteer('a')], [on('2027-01-04', 'mon'), on('2027-01-05', 'tue'), target]);
      expect(reasonsFor(input, assign('a', 'mon', 'tue'))).toEqual({ available: 1, counts: { 'weekly-limit': 1 } });
    });
    it('counts volunteers blocked by a travel buffer', () => {
      const input = snapshot([volunteer('a'), volunteer('b')], [session('far', '08:30', '09:30', { date: '2027-01-06', centerId: 'c2', requiredStaffCount: 2 }), target]);
      expect(reasonsFor(input, [...assign('a', 'far'), ...assign('b', 'far')])).toEqual({ available: 2, counts: { 'travel-buffer': 2 } });
    });
    it('counts volunteers already assigned to an overlapping session that others also staff', () => {
      const input = snapshot([volunteer('a'), volunteer('b')], [session('busy', '10:30', '11:30', { date: '2027-01-06', requiredStaffCount: 2 }), target]);
      expect(reasonsFor(input, [...assign('a', 'busy'), ...assign('b', 'busy')])).toEqual({ available: 2, counts: { overlap: 2 } });
    });
    it('counts a volunteer who is the only one assigned to an overlapping session separately', () => {
      const input = snapshot([volunteer('a')], [session('busy', '10:30', '11:30', { date: '2027-01-06' }), target]);
      expect(reasonsFor(input, assign('a', 'busy'))).toEqual({ available: 1, counts: { 'covering-elsewhere': 1 } });
    });
    it('counts a rank-3 volunteer who would join another rank-3 volunteer', () => {
      const input = snapshot([volunteer('a', 3), volunteer('b', 3)], [{ ...target, requiredStaffCount: 2 }]);
      expect(reasonsFor(input, assign('a', 'target'))).toEqual({ available: 1, counts: { 'rank-3-pair': 1 } });
    });
    it('counts free volunteers the schedule left unassigned, and leaves out those already in the session', () => {
      const input = snapshot([volunteer('a'), volunteer('b')], [{ ...target, requiredStaffCount: 2 }]);
      expect(reasonsFor(input, assign('a', 'target'))).toEqual({ available: 1, counts: { unassigned: 1 } });
    });
    it('does not apply the weekly limit before the cutover', () => {
      const early = [on('2026-12-21', 'early0'), on('2026-12-22', 'early1'), on('2026-12-23', 'early2')];
      const input = snapshot([volunteer('a')], early);
      expect(derive(input, assign('a', 'early0', 'early1')).shortfalls).toEqual([
        { sessionId: 'early2', required: 1, assigned: 0, missing: 1, reasons: { available: 1, counts: { unassigned: 1 } } }]);
    });
    it('breaks one shortfall down by reason, in a fixed order', () => {
      const input = snapshot([volunteer('a'), volunteer('b'), volunteer('c'), volunteer('d')],
        [on('2027-01-04', 'mon'), on('2027-01-05', 'tue'), session('far', '08:30', '09:30', { date: '2027-01-06', centerId: 'c2', requiredStaffCount: 2 }), target]);
      const reasons = reasonsFor(input, [...assign('a', 'mon', 'tue'), ...assign('b', 'mon', 'tue'), ...assign('c', 'far'), ...assign('d', 'far')]);
      expect(reasons).toEqual({ available: 4, counts: { 'travel-buffer': 2, 'weekly-limit': 2 } });
      expect(Object.keys(reasons!.counts)).toEqual(['travel-buffer', 'weekly-limit']);
    });
  });
  describe('promotion after a cancellation', () => {
    it('promotes someone under the limit ahead of an earlier-listed volunteer at the limit', () => {
      const input = cancelled([volunteer('busy'), volunteer('fresh'), volunteer('owner')], ['busy', 'fresh'], assign('busy', 'mon', 'tue'));
      const choice = promote(input);
      expect(choice.selected?.volunteerId).toBe('fresh');
      expect(choice.remaining.map(backup => [backup.volunteerId, backup.position])).toEqual([['busy', 1]]);
    });
    it('promotes a volunteer at 2 sessions only when no eligible backup under the limit remains', () => {
      const input = cancelled([volunteer('busy'), volunteer('fresh')], ['busy', 'fresh'], assign('busy', 'mon', 'tue'));
      input.availabilityExceptions = [{ id: 'away', volunteerId: 'fresh', date: '2027-01-06', kind: 'unavailable', start: '10:00', end: '11:00', timeZone: zone }];
      const choice = promote(input);
      expect(choice.selected?.volunteerId).toBe('busy');
      expect(choice.skipped.map(backup => backup.volunteerId)).toEqual([]);
      expect(choice.remaining.map(backup => backup.volunteerId)).toEqual(['fresh']);
    });
    it('never promotes past the weekly ceiling of 3', () => {
      const input = cancelled([volunteer('full'), volunteer('ok')], ['full', 'ok'], assign('full', 'mon', 'tue', 'thu'));
      expect(promote(input).selected?.volunteerId).toBe('ok');
      input.availabilityExceptions = [{ id: 'away', volunteerId: 'ok', date: '2027-01-06', kind: 'unavailable', start: '10:00', end: '11:00', timeZone: zone }];
      const choice = promote(input);
      expect(choice.selected).toBeNull();
      expect(choice.skipped.map(backup => backup.volunteerId)).toEqual(['full', 'ok']);
    });
    it('still refuses a backup that a travel buffer or rank-3 pair now blocks', () => {
      const wednesday = on('2027-01-06', 'wed', { requiredStaffCount: 2 });
      const input = publish(snapshot([volunteer('far'), volunteer('three', 3), volunteer('mate', 3)],
        [wednesday, session('near', '08:30', '09:30', { date: '2027-01-06', centerId: 'c2' })]), [pair('near', 'far'), pair('wed', 'mate')]);
      input.backups = ['far', 'three'].map((id, index) => ({ id: `backup-${id}`, sessionId: 'wed', volunteerId: id, scheduleRevision: 1, position: index + 1, status: 'available' }));
      const choice = selectBackup(input, wednesday, settings);
      expect(choice.selected).toBeNull();
      expect(choice.skipped.map(backup => backup.volunteerId)).toEqual(['far', 'three']);
    });
  });
});
