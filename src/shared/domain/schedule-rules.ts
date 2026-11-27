import { Temporal } from '@js-temporal/polyfill';
import { availabilityForSessions, eligibleVolunteer, instantMilliseconds, rangesOverlap } from './availability';
import { applicationTimeZone } from './models';
import type { ProposedAssignment, Session, Snapshot, Volunteer } from './models';
import { currentAssignments, isSchedulable, schedulableSessions, workedAssignments } from './scheduler';

/** Sessions dated on or after this New York date follow the rules below; the deployment setting overrides it. */
export const defaultCutoverDate = '2027-01-01';
/** Sessions per volunteer per week above which an assignment is over-limit; the seed allocator never exceeds it. */
export const weeklyLimit = 2;
/** Sessions per volunteer per week that no schedule may exceed. */
export const weeklyCeiling = 3;
/** Published assignments for sessions after the cutover starting within this many New York calendar days of the run are kept. */
export const freezeDays = 14;

/** The run instant and the cutover date every rule and score is evaluated against. */
export interface RuleSettings { now: string; cutoverDate: string }

/** Minutes one volunteer needs between the end of one session and the start of the next. */
export function travelBufferMinutes(a: Pick<Session, 'kind' | 'centerId'>, b: Pick<Session, 'kind' | 'centerId'>): number {
  if (a.kind === 'univ100' && b.kind === 'univ100') {return 30;}
  return a.kind === 'center' && b.kind === 'center' && a.centerId !== null && a.centerId === b.centerId ? 0 : 90;
}

export const ruleNames = ['not-schedulable', 'duplicate', 'over-staffed', 'ineligible', 'unavailable', 'overlap', 'travel-buffer', 'rank-3-pair', 'weekly-ceiling', 'frozen-dropped'] as const;
export type RuleName = typeof ruleNames[number];
/** One hard-rule violation by `volunteerId` on `sessionId`; pairwise rules name the other session. */
export interface Violation { rule: RuleName; sessionId: string; volunteerId: string; otherSessionId?: string }

/** Start and end instants, and the New York date and Monday of the start. */
interface Timing { start: number; end: number; day: string; week: string }

/** A snapshot prepared once for repeated rule checks and scores against one run instant and cutover. */
export interface ScheduleModel {
  readonly settings: RuleSettings;
  /** Position of each upcoming session in `sessions`. */
  readonly order: ReadonlyMap<string, number>;
  /** Upcoming schedulable sessions in start order; the only sessions a proposal may assign. */
  readonly sessions: ReadonlyArray<Session>;
  /** Published assignments of the current run on upcoming sessions, in canonical order. */
  readonly published: ReadonlyArray<ProposedAssignment>;
  /**
   * Published assignments every proposal must keep, taken in canonical order while they still pass every hard
   * rule: every upcoming session before the cutover, and sessions after it starting within the freeze window.
   */
  readonly frozen: ReadonlyArray<ProposedAssignment>;
  /**
   * Assignments worked on sessions after the cutover that already started in the run's week, from whichever
   * revision staffed them. They are not part of a proposal but count toward weekly loads, overlaps and travel buffers.
   */
  readonly context: ReadonlyArray<ProposedAssignment>;
  /** Whether the session is dated on or after the cutover, where the new rules apply. */
  ruled(sessionId: string): boolean;
  /** Whether the session is one the scheduler staffs that has already started at the run instant. */
  hasStarted(sessionId: string): boolean;
  /** The Monday (New York) of the week the session starts in. */
  week(sessionId: string): string;
  /** The New York date the session starts on. */
  day(sessionId: string): string;
  /** Distinct sessions after the cutover the volunteer has in that session's week, excluding the session itself. */
  weekLoad(assignments: ReadonlyArray<ProposedAssignment>, volunteerId: string, sessionId: string): number;
  /** The volunteer's readiness rank, or null when unknown. */
  rank(volunteerId: string): number | null;
  /** Eligible volunteers available for the whole session, in snapshot order. */
  candidates(sessionId: string): ReadonlyArray<Volunteer>;
  /**
   * Hard rules broken by adding `volunteerId` to `sessionId` alongside `assignments`.
   * Empty means the placement is allowed. `assignments` should not already contain the pair.
   */
  blockers(assignments: ReadonlyArray<ProposedAssignment>, sessionId: string, volunteerId: string): Array<Violation>;
}

/**
 * Assignments placed one at a time, indexed so that checking the next one reads only the assignments of its own
 * session and volunteer (the only ones a rule can involve), in the order they were placed.
 */
class PlacedAssignments {
  private readonly all: Array<ProposedAssignment> = [];
  private readonly bySession = new Map<string, Array<number>>();
  private readonly byVolunteer = new Map<string, Array<number>>();
  add(assignment: ProposedAssignment) {
    const index = this.all.push(assignment) - 1;
    for (const [map, key] of [[this.bySession, assignment.sessionId], [this.byVolunteer, assignment.volunteerId]] as const) {
      const indexes = map.get(key);
      if (indexes) {indexes.push(index);} else {map.set(key, [index]);}
    }
  }
  around(sessionId: string, volunteerId: string): Array<ProposedAssignment> {
    const sessions = this.bySession.get(sessionId) ?? [], volunteers = this.byVolunteer.get(volunteerId) ?? [];
    const found: Array<ProposedAssignment> = [];
    for (let s = 0, v = 0; s < sessions.length || v < volunteers.length;) {
      const next = v >= volunteers.length || (s < sessions.length && sessions[s]! <= volunteers[v]!) ? sessions[s++]! : volunteers[v++]!;
      if (found.length === 0 || found.at(-1) !== this.all[next]) {found.push(this.all[next]!);}
    }
    return found;
  }
}

const assignmentKey = (assignment: ProposedAssignment) => `${assignment.sessionId}\0${assignment.volunteerId}`;
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function scheduleModel(snapshot: Snapshot, settings: RuleSettings): ScheduleModel {
  const sessions = schedulableSessions(snapshot, settings.now);
  const upcoming = new Map(sessions.map(session => [session.id, session]));
  const allSessions = new Map(snapshot.sessions.map(session => [session.id, session]));
  const volunteers = new Map(snapshot.volunteers.map(volunteer => [volunteer.id, volunteer]));
  const canAttend = availabilityForSessions(snapshot);
  const timings = new Map<string, Timing>();
  const timing = (session: Session): Timing => {
    let cached = timings.get(session.id);
    if (!cached) {
      const start = instantMilliseconds(session.date, session.start, session.timeZone);
      const day = Temporal.Instant.fromEpochMilliseconds(start).toZonedDateTimeISO(applicationTimeZone).toPlainDate();
      cached = { start, end: instantMilliseconds(session.date, session.end, session.timeZone), day: day.toString(), week: day.subtract({ days: day.dayOfWeek - 1 }).toString() };
      timings.set(session.id, cached);
    }
    return cached;
  };
  const ruled = (session: Session) => session.date >= settings.cutoverDate;
  const now = Temporal.Instant.from(settings.now).toZonedDateTimeISO(applicationTimeZone);
  const today = now.toPlainDate();
  const thisWeek = today.subtract({ days: today.dayOfWeek - 1 }).toString();
  const runAssignments = currentAssignments(snapshot).filter(assignment => assignment.status === 'assigned')
    .map(({ sessionId, volunteerId }) => ({ sessionId, volunteerId }));
  const workedSessions = new Set(snapshot.sessions.filter(session => session.status !== 'cancelled' && ruled(session)
    && timing(session).start <= now.epochMilliseconds && timing(session).week === thisWeek).map(session => session.id));
  const context = workedAssignments(snapshot, workedSessions);
  const weekLoad = (assignments: ReadonlyArray<ProposedAssignment>, volunteerId: string, session: Session) => {
    const week = timing(session).week;
    const counted = new Set<string>();
    for (const assignment of [assignments, context].flat()) {
      const other = assignment.volunteerId === volunteerId && assignment.sessionId !== session.id ? allSessions.get(assignment.sessionId) : undefined;
      if (other && other.status !== 'cancelled' && ruled(other) && timing(other).week === week) {counted.add(other.id);}
    }
    return counted.size;
  };
  const candidates = new Map<string, Array<Volunteer>>();
  const blockers = (assignments: ReadonlyArray<ProposedAssignment>, sessionId: string, volunteerId: string): Array<Violation> => {
    const session = upcoming.get(sessionId);
    const violation = (rule: RuleName, otherSessionId?: string): Violation => otherSessionId ? { rule, sessionId, volunteerId, otherSessionId } : { rule, sessionId, volunteerId };
    if (!session) {return [violation('not-schedulable')];}
    const found: Array<Violation> = [];
    const volunteer = volunteers.get(volunteerId);
    if (!volunteer || !eligibleVolunteer(volunteer)) {found.push(violation('ineligible'));}
    if (!canAttend(volunteerId, session)) {found.push(violation('unavailable'));}
    const staffed = new Set<string>();
    const own = timing(session);
    for (const assignment of [assignments, context].flat()) {
      if (assignment.sessionId === sessionId) {
        if (assignment.volunteerId === volunteerId) {found.push(violation('duplicate'));}
        else {staffed.add(assignment.volunteerId);}
        continue;
      }
      if (assignment.volunteerId !== volunteerId) {continue;}
      const other = allSessions.get(assignment.sessionId);
      if (!other || other.status === 'cancelled') {continue;}
      const times = timing(other);
      if (rangesOverlap(times.start, times.end, own.start, own.end)) {found.push(violation('overlap', other.id));}
      else if (ruled(session) && ruled(other)
        && (times.start >= own.end ? times.start - own.end : own.start - times.end) < travelBufferMinutes(session, other) * 60_000) {
        found.push(violation('travel-buffer', other.id));
      }
    }
    if (staffed.size >= session.requiredStaffCount) {found.push(violation('over-staffed'));}
    if (ruled(session)) {
      if (volunteer?.readinessRank === 3 && [...staffed].some(id => volunteers.get(id)?.readinessRank === 3)) {found.push(violation('rank-3-pair'));}
      if (weekLoad(assignments, volunteerId, session) >= weeklyCeiling) {found.push(violation('weekly-ceiling'));}
    }
    return found;
  };
  const order = new Map(sessions.map((session, index) => [session.id, index]));
  const published = canonicalOrder(order, runAssignments.filter(assignment => upcoming.has(assignment.sessionId)));
  const freezeEnd = now.add({ days: freezeDays }).epochMilliseconds;
  const frozen: Array<ProposedAssignment> = [];
  const placedFrozen = new PlacedAssignments();
  for (const assignment of published) {
    const session = upcoming.get(assignment.sessionId)!;
    if ((!ruled(session) || timing(session).start <= freezeEnd) && !blockers(placedFrozen.around(assignment.sessionId, assignment.volunteerId), assignment.sessionId, assignment.volunteerId).length) {
      frozen.push(assignment); placedFrozen.add(assignment);
    }
  }
  return {
    settings, sessions, published, frozen, context, order,
    ruled: (sessionId) => { const session = allSessions.get(sessionId); return !!session && ruled(session); },
    hasStarted: (sessionId) => { const session = allSessions.get(sessionId); return !!session && isSchedulable(session) && timing(session).start <= now.epochMilliseconds; },
    week: (sessionId) => { const session = allSessions.get(sessionId); return session ? timing(session).week : ''; },
    day: (sessionId) => { const session = allSessions.get(sessionId); return session ? timing(session).day : ''; },
    rank: (volunteerId) => volunteers.get(volunteerId)?.readinessRank ?? null,
    weekLoad: (assignments, volunteerId, sessionId) => { const session = allSessions.get(sessionId); return session ? weekLoad(assignments, volunteerId, session) : 0; },
    candidates: (sessionId) => {
      let cached = candidates.get(sessionId);
      if (!cached) {
        const session = upcoming.get(sessionId);
        cached = session ? snapshot.volunteers.filter(volunteer => eligibleVolunteer(volunteer) && canAttend(volunteer.id, session)) : [];
        candidates.set(sessionId, cached);
      }
      return cached;
    },
    blockers,
  };
}

/**
 * Whether `volunteerId` could take `sessionId` as a backup: no hard rule would stop them given `own`, their own
 * assignments. A volunteer already in the session is not a backup (the placement would be a duplicate), and a full
 * session or a rank-3 pair does not rule one out, as the assigned volunteer may cancel. The one owner of backup
 * eligibility, for the backup lists and the "no backup" score level alike.
 */
export function isBackup(model: ScheduleModel, own: ReadonlyArray<ProposedAssignment>, sessionId: string, volunteerId: string): boolean {
  return !model.blockers(own, sessionId, volunteerId).length;
}

/** Assignments in session start order, then session and volunteer ID, so results never depend on input order. */
function canonicalOrder(order: ReadonlyMap<string, number>, assignments: ReadonlyArray<ProposedAssignment>): Array<ProposedAssignment> {
  return [...assignments].sort((a, b) => (order.get(a.sessionId) ?? Infinity) - (order.get(b.sessionId) ?? Infinity)
    || compareText(a.sessionId, b.sessionId) || compareText(a.volunteerId, b.volunteerId));
}

/**
 * Every hard-rule violation in a proposed set of assignments. Each assignment is checked against those
 * before it in canonical order, so a pairwise conflict is reported once, on the later assignment. Frozen
 * assignments must stay unless `freeze` is false, which only a restore may choose.
 */
export function checkSchedule(model: ScheduleModel, assignments: ReadonlyArray<ProposedAssignment>, freeze = true): Array<Violation> {
  const placed = new PlacedAssignments();
  const ordered = canonicalOrder(model.order, assignments);
  const found: Array<Violation> = [];
  for (const assignment of ordered) {
    found.push(...model.blockers(placed.around(assignment.sessionId, assignment.volunteerId), assignment.sessionId, assignment.volunteerId));
    placed.add(assignment);
  }
  const kept = new Set(ordered.map(assignmentKey));
  for (const assignment of freeze ? model.frozen : []) {
    if (!kept.has(assignmentKey(assignment))) {found.push({ rule: 'frozen-dropped', ...assignment });}
  }
  return found;
}

/**
 * The assignments of each priority group that can stand beside those admitted before it, placed in canonical
 * order within the group; each of the others comes back with the hard rules that rule it out. `admitted` is
 * canonical order and always passes `checkSchedule` without the freeze.
 */
export function admitAssignments(model: ScheduleModel, ...priorities: ReadonlyArray<ReadonlyArray<ProposedAssignment>>): {
  admitted: Array<ProposedAssignment>; rejected: Array<{ assignment: ProposedAssignment; violations: Array<Violation> }>;
} {
  const placed = new PlacedAssignments();
  const taken = new Set<string>();
  const admitted: Array<ProposedAssignment> = [];
  const rejected: Array<{ assignment: ProposedAssignment; violations: Array<Violation> }> = [];
  for (const proposed of priorities) {
    for (const assignment of canonicalOrder(model.order, proposed)) {
      if (taken.has(assignmentKey(assignment))) {continue;}
      const violations = model.blockers(placed.around(assignment.sessionId, assignment.volunteerId), assignment.sessionId, assignment.volunteerId);
      if (violations.length) {rejected.push({ assignment, violations });}
      else {placed.add(assignment); taken.add(assignmentKey(assignment)); admitted.push(assignment);}
    }
  }
  return { admitted: canonicalOrder(model.order, admitted), rejected };
}

export const scoreLevels = [
  /** 1. Upcoming sessions needing staff with no one assigned. */
  'emptySessions',
  /** 1. Assignments above the weekly limit of 2 (sessions after the cutover, including started ones this week)… */
  'overLimitAssignments',
  /** …spread across volunteers: the sum over volunteers of their over-limit count squared. */
  'overLimitSpread',
  /** 2. Open positions. */
  'unfilledPositions',
  /** 3. Published assignments on upcoming sessions that the schedule moves. */
  'publishedDropped',
  /** 4. Volunteer-days (New York) with two or more sessions. */
  'multiSessionDays',
  /** 5. Assignments not to rank 1, then assignments to rank 3 (positions are equal by then, so this is most rank 1, then rank 2). */
  'nonRank1Assignments', 'rank3Assignments',
  /** 6. Sum over volunteers of their upcoming assignment count squared. */
  'workload',
  /** 7. Consecutive weeks in which one volunteer has two or more sessions in both. */
  'backToBackHeavyWeeks',
  /** 8. Upcoming sessions needing staff with no backup: an eligible, available, unassigned volunteer no hard rule rules out (`isBackup`). */
  'sessionsWithoutBackup',
] as const;
/** Objective levels in `scoreLevels` order, each lower-is-better; compare with `compareScores`, never weight them. */
type LevelValues<Levels extends ReadonlyArray<string>> = { readonly [Level in keyof Levels]: number };
export type ScheduleScore = LevelValues<typeof scoreLevels>;

const increment = <K>(map: Map<K, number>, key: K) => map.set(key, (map.get(key) ?? 0) + 1);
const sumSquares = (counts: Iterable<number>) => [...counts].reduce((sum, count) => sum + count * count, 0);
const nextWeek = (week: string) => Temporal.PlainDate.from(week).add({ days: 7 }).toString();

/**
 * Scores a proposal on upcoming sessions. Pairs naming other sessions are ignored and duplicates count once;
 * use `checkSchedule` for validity. Scores are only meaningful between proposals for the same model.
 */
export function scoreSchedule(model: ScheduleModel, assignments: ReadonlyArray<ProposedAssignment>): ScheduleScore {
  const keys = new Set<string>();
  const proposal = assignments.filter(assignment => {
    const key = assignmentKey(assignment);
    if (!model.order.has(assignment.sessionId) || keys.has(key)) {return false;}
    keys.add(key);
    return true;
  });
  const staffed = new Map<string, number>(), perVolunteer = new Map<string, number>(), perDay = new Map<string, number>();
  // An overlap involves only the volunteer's own assignments, so the backup check reads just those.
  const byVolunteer = new Map<string, Array<ProposedAssignment>>();
  const weeks = new Map<string, Map<string, number>>(), ruledWeeks = new Map<string, Map<string, Set<string>>>();
  for (const { sessionId, volunteerId } of proposal) {
    increment(staffed, sessionId);
    increment(perVolunteer, volunteerId);
    if (!byVolunteer.has(volunteerId)) {byVolunteer.set(volunteerId, []);}
    byVolunteer.get(volunteerId)!.push({ sessionId, volunteerId });
    increment(perDay, `${volunteerId}\0${model.day(sessionId)}`);
    if (!weeks.has(volunteerId)) {weeks.set(volunteerId, new Map());}
    increment(weeks.get(volunteerId)!, model.week(sessionId));
  }
  for (const { sessionId, volunteerId } of [...proposal, ...model.context]) {
    if (!model.ruled(sessionId)) {continue;}
    const byWeek = ruledWeeks.get(volunteerId) ?? new Map<string, Set<string>>();
    ruledWeeks.set(volunteerId, byWeek);
    const week = model.week(sessionId);
    byWeek.set(week, (byWeek.get(week) ?? new Set()).add(sessionId));
  }
  let emptySessions = 0, unfilledPositions = 0, sessionsWithoutBackup = 0;
  for (const session of model.sessions) {
    const count = staffed.get(session.id) ?? 0;
    if (session.requiredStaffCount === 0) {continue;}
    if (count === 0) {emptySessions++;}
    unfilledPositions += Math.max(0, session.requiredStaffCount - count);
    if (!model.candidates(session.id).some(volunteer => isBackup(model, byVolunteer.get(volunteer.id) ?? [], session.id, volunteer.id))) {sessionsWithoutBackup++;}
  }
  const overLimit = [...ruledWeeks.values()].map(byWeek => [...byWeek.values()].reduce((sum, sessions) => sum + Math.max(0, sessions.size - weeklyLimit), 0));
  const kept = model.published.filter(assignment => keys.has(assignmentKey(assignment))).length;
  let backToBackHeavyWeeks = 0;
  for (const byWeek of weeks.values()) {
    for (const [week, count] of byWeek) {
      if (count >= weeklyLimit && (byWeek.get(nextWeek(week)) ?? 0) >= weeklyLimit) {backToBackHeavyWeeks++;}
    }
  }
  return [emptySessions, overLimit.reduce((sum, count) => sum + count, 0), sumSquares(overLimit), unfilledPositions,
    model.published.length - kept, [...perDay.values()].filter(count => count >= 2).length,
    proposal.filter(assignment => model.rank(assignment.volunteerId) !== 1).length,
    proposal.filter(assignment => model.rank(assignment.volunteerId) === 3).length,
    sumSquares(perVolunteer.values()), backToBackHeavyWeeks, sessionsWithoutBackup];
}

/** Negative when `a` is the better schedule. On a complete tie (0), callers keep the seed result. */
export function compareScores(a: ScheduleScore, b: ScheduleScore): number {
  for (let level = 0; level < a.length; level++) {
    if (a[level] !== b[level]) {return a[level]! - b[level]!;}
  }
  return 0;
}
