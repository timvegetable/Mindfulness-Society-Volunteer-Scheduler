import { Temporal } from '@js-temporal/polyfill';
import { instantMilliseconds, sessionsOverlap } from './availability';
import { defaultCutoverDate, scheduleModel, weeklyLimit } from './schedule-rules';
import type { RuleSettings, ScheduleModel, Violation } from './schedule-rules';
import { shortfallReasons } from './models';
import type { Assignment, Backup, ProposedAssignment, ScheduleOutput, SchedulingRun, Session, Shortfall, ShortfallReason, Snapshot, Volunteer } from './models';

export function currentRun<Run extends Pick<SchedulingRun, 'id' | 'status' | 'outputRevision'>>(snapshot: { schedulingRuns: ReadonlyArray<Run> }): Run | null {
  return snapshot.schedulingRuns.filter((run) => run.status === 'completed').sort((a, b) => b.outputRevision - a.outputRevision || a.id.localeCompare(b.id))[0] ?? null;
}
export function currentAssignments<Row extends Pick<Assignment, 'scheduleRevision'>>(snapshot: {
  schedulingRuns: ReadonlyArray<Pick<SchedulingRun, 'id' | 'status' | 'outputRevision'>>; assignments: ReadonlyArray<Row>;
}): Array<Row> {
  const run = currentRun(snapshot);
  return run ? snapshot.assignments.filter((assignment) => assignment.scheduleRevision === run.outputRevision) : [];
}
/**
 * The assignments actually worked in `sessionIds`: those of the latest revision that staffed each session. A
 * revision stores only the sessions that were upcoming when it was published, so once a session has started it
 * survives only in the revision published before it began, whichever revision is current.
 */
export function workedAssignments(snapshot: Pick<Snapshot, 'assignments'>, sessionIds: ReadonlySet<string>): Array<ProposedAssignment> {
  const latest = new Map<string, number>();
  for (const assignment of snapshot.assignments) {
    if (sessionIds.has(assignment.sessionId)) {latest.set(assignment.sessionId, Math.max(latest.get(assignment.sessionId) ?? 0, assignment.scheduleRevision));}
  }
  return snapshot.assignments.filter(assignment => assignment.status === 'assigned' && latest.get(assignment.sessionId) === assignment.scheduleRevision)
    .map(({ sessionId, volunteerId }) => ({ sessionId, volunteerId }));
}
export function currentBackups(snapshot: Pick<Snapshot, 'schedulingRuns' | 'backups'>): Array<Backup> {
  const run = currentRun(snapshot);
  return run ? snapshot.backups.filter((backup) => backup.scheduleRevision === run.outputRevision) : [];
}
export function assignmentConflicts(snapshot: Pick<Snapshot, 'sessions'>, assignments: ReadonlyArray<Pick<Assignment, 'sessionId' | 'volunteerId' | 'status'>>, volunteerId: string, session: Session): boolean {
  return assignments.some((assignment) => assignment.status === 'assigned' && assignment.volunteerId === volunteerId && assignment.sessionId !== session.id
    && snapshot.sessions.some((other) => other.id === assignment.sessionId && other.status !== 'cancelled' && sessionsOverlap(session, other)));
}
/**
 * Orders volunteers for a session: those not at the weekly limit first (backups only), then readiness rank,
 * the run's workload, continuity with the published assignment, and ID.
 */
function volunteerRanker(snapshot: Snapshot) {
  const assignments = currentAssignments(snapshot);
  const published = new Set(assignments.filter(assignment => assignment.status === 'assigned').map(assignment => `${assignment.sessionId}\0${assignment.volunteerId}`));
  return (volunteers: ReadonlyArray<Volunteer>, session: Session, assignmentCounts: ReadonlyMap<string, number>, atLimit: (volunteerId: string) => boolean = () => false): Array<Volunteer> => {
    const continuity = new Set(volunteers.flatMap(volunteer => published.has(`${session.id}\0${volunteer.id}`)
      && !assignmentConflicts(snapshot, assignments, volunteer.id, session) ? [volunteer.id] : []));
    return [...volunteers].sort((a, b) => Number(atLimit(a.id)) - Number(atLimit(b.id)) || (a.readinessRank ?? 99) - (b.readinessRank ?? 99)
      || (assignmentCounts.get(a.id) ?? 0) - (assignmentCounts.get(b.id) ?? 0)
      || Number(continuity.has(b.id)) - Number(continuity.has(a.id)) || a.id.localeCompare(b.id));
  };
}
/** Locked center sessions and confirmed `univ100` classes: the sessions the scheduler staffs. */
export const isSchedulable = (session: Session) => (session.kind === 'center' && session.status === 'locked') || (session.kind === 'univ100' && session.status === 'confirmed');
export function schedulableSessions(snapshot: Pick<Snapshot, 'sessions'>, now: string): Array<Session> {
  const instant = Temporal.Instant.from(now).epochMilliseconds;
  return snapshot.sessions.filter((session) => isSchedulable(session) && instantMilliseconds(session.date, session.start, session.timeZone) > instant)
    .sort((a, b) => instantMilliseconds(a.date, a.start, a.timeZone) - instantMilliseconds(b.date, b.start, b.timeZone) || a.id.localeCompare(b.id));
}
/**
 * The seed allocator. Published assignments that are still valid are kept: always before the cutover, and after
 * it within the freeze window. Open positions are filled greedily, where sessions after the cutover also respect
 * every hard rule and treat 2 sessions per week as a cap.
 */
export function generateSchedule(snapshot: Snapshot, now: string, cutoverDate = defaultCutoverDate): ScheduleOutput {
  const assignments: Array<ProposedAssignment> = [];
  const model = scheduleModel(snapshot, { now, cutoverDate });
  // Every kept assignment is placed up front, so that it counts toward weekly loads and blocks overlaps.
  const ruled = [...model.frozen];
  const rankVolunteers = volunteerRanker(snapshot);
  const proposed: Array<Pick<Assignment, 'sessionId' | 'volunteerId' | 'status'>> = model.frozen.map(frozen => ({ ...frozen, status: 'assigned' }));
  const assignmentCounts = new Map<string, number>();
  for (const session of model.sessions) {
    const available = model.candidates(session.id);
    const chosen = new Set<string>();
    const choose = (volunteerId: string) => {
      chosen.add(volunteerId);
      assignments.push({ sessionId: session.id, volunteerId });
      assignmentCounts.set(volunteerId, (assignmentCounts.get(volunteerId) ?? 0) + 1);
    };
    for (const frozen of model.frozen) {if (frozen.sessionId === session.id) {choose(frozen.volunteerId);}}
    const isRuled = model.ruled(session.id);
    while (chosen.size < session.requiredStaffCount) {
      const compatible = rankVolunteers(available.filter((volunteer) => !chosen.has(volunteer.id) && (isRuled
        ? !model.blockers(ruled, session.id, volunteer.id).length && model.weekLoad(ruled, volunteer.id, session.id) < weeklyLimit
        : !assignmentConflicts(snapshot, proposed, volunteer.id, session))), session, assignmentCounts);
      const next = compatible[0];
      if (!next) {break;}
      choose(next.id);
      proposed.push({ sessionId: session.id, volunteerId: next.id, status: 'assigned' });
      if (isRuled) {ruled.push({ sessionId: session.id, volunteerId: next.id });}
    }
  }
  return { assignments, ...deriveSchedule(snapshot, model, assignments) };
}
/**
 * Backup lists and shortfalls that follow from accepted assignments, in session order; the one owner of both for
 * the seed allocator, publication and any restore. A backup is an eligible, available volunteer who could take the
 * session without breaking a hard rule (a full session or a rank-3 pair does not rule one out: the assigned
 * volunteer may cancel). After the cutover, volunteers already at the weekly limit stay on the list, after
 * everyone under it.
 */
export function deriveSchedule(snapshot: Snapshot, model: ScheduleModel, assignments: ReadonlyArray<ProposedAssignment>): Pick<ScheduleOutput, 'backups' | 'shortfalls'> {
  const rankVolunteers = volunteerRanker(snapshot);
  const { bySession, byVolunteer, counts } = indexAssignments(model, assignments);
  const output: Pick<ScheduleOutput, 'backups' | 'shortfalls'> = { backups: [], shortfalls: shortfallsOf(model, bySession, byVolunteer) };
  for (const session of model.sessions) {
    const assigned = bySession.get(session.id) ?? new Set<string>();
    const ruled = model.ruled(session.id);
    const own = (volunteerId: string) => byVolunteer.get(volunteerId) ?? [];
    const backups = rankVolunteers(model.candidates(session.id).filter(volunteer => !assigned.has(volunteer.id)
      && !model.blockers(own(volunteer.id), session.id, volunteer.id).length), session, counts,
    volunteerId => ruled && model.weekLoad(own(volunteerId), volunteerId, session.id) >= weeklyLimit);
    output.backups.push(...backups.map((volunteer, index) => ({ sessionId: session.id, volunteerId: volunteer.id, position: index + 1 })));
  }
  return output;
}
/** Upcoming sessions the accepted assignments leave short, in session order, each with the reasons available volunteers were not placed. */
export function deriveShortfalls(model: ScheduleModel, assignments: ReadonlyArray<ProposedAssignment>): Array<Shortfall> {
  const { bySession, byVolunteer } = indexAssignments(model, assignments);
  return shortfallsOf(model, bySession, byVolunteer);
}
function indexAssignments(model: ScheduleModel, assignments: ReadonlyArray<ProposedAssignment>) {
  const bySession = new Map<string, Set<string>>(), byVolunteer = new Map<string, Array<ProposedAssignment>>();
  const counts = new Map<string, number>();
  for (const assignment of assignments) {
    if (!model.order.has(assignment.sessionId) || bySession.get(assignment.sessionId)?.has(assignment.volunteerId)) {continue;}
    bySession.set(assignment.sessionId, (bySession.get(assignment.sessionId) ?? new Set()).add(assignment.volunteerId));
    byVolunteer.set(assignment.volunteerId, [...byVolunteer.get(assignment.volunteerId) ?? [], assignment]);
    counts.set(assignment.volunteerId, (counts.get(assignment.volunteerId) ?? 0) + 1);
  }
  return { bySession, byVolunteer, counts };
}
function shortfallsOf(model: ScheduleModel, bySession: ReadonlyMap<string, ReadonlySet<string>>, byVolunteer: ReadonlyMap<string, ReadonlyArray<ProposedAssignment>>): Array<Shortfall> {
  const shortfalls: Array<Shortfall> = [];
  for (const session of model.sessions) {
    const assigned = bySession.get(session.id) ?? new Set<string>();
    if (assigned.size >= session.requiredStaffCount) {continue;}
    const placed = [...assigned].map(volunteerId => ({ sessionId: session.id, volunteerId }));
    const found = new Map<ShortfallReason, number>();
    let available = 0;
    for (const volunteer of model.candidates(session.id)) {
      if (assigned.has(volunteer.id)) {continue;}
      available++;
      const own = byVolunteer.get(volunteer.id) ?? [];
      const reason = shortfallReason(model, bySession, session.id, volunteer.id, own, model.blockers([...own, ...placed], session.id, volunteer.id));
      found.set(reason, (found.get(reason) ?? 0) + 1);
    }
    const counts = Object.fromEntries(shortfallReasons.filter(reason => found.has(reason)).map(reason => [reason, found.get(reason)!]));
    shortfalls.push({ sessionId: session.id, required: session.requiredStaffCount, assigned: assigned.size, missing: session.requiredStaffCount - assigned.size, reasons: { available, counts } });
  }
  return shortfalls;
}
/** The one reason an available volunteer is not in a short session, from the rules `blockers` reports and the weekly limit. */
function shortfallReason(model: ScheduleModel, bySession: ReadonlyMap<string, ReadonlySet<string>>, sessionId: string, volunteerId: string,
  own: ReadonlyArray<ProposedAssignment>, blocked: ReadonlyArray<Violation>): ShortfallReason {
  const conflicts = blocked.filter(violation => violation.rule === 'overlap' || violation.rule === 'travel-buffer');
  if (conflicts.some(violation => bySession.get(violation.otherSessionId ?? '')?.size === 1)) {return 'covering-elsewhere';}
  if (blocked.some(violation => violation.rule === 'overlap')) {return 'overlap';}
  if (blocked.some(violation => violation.rule === 'travel-buffer')) {return 'travel-buffer';}
  if (blocked.some(violation => violation.rule === 'rank-3-pair')) {return 'rank-3-pair';}
  if (model.ruled(sessionId) && model.weekLoad(own, volunteerId, sessionId) >= weeklyLimit) {return 'weekly-limit';}
  return 'unassigned';
}
export interface BackupChoice { selected: Backup | null; skipped: Array<Backup>; remaining: Array<Backup> }
/**
 * Chooses who covers `session` after a cancellation: the first listed backup who breaks no hard rule now and is
 * under the weekly limit, otherwise the first one at the limit. Anyone who would pass the ceiling is skipped.
 * Backups listed before the chosen one that cannot take the session are skipped; the rest keep their order.
 */
export function selectBackup(snapshot: Snapshot, session: Session, settings: RuleSettings): BackupChoice {
  const model = scheduleModel(snapshot, settings);
  const backups = currentBackups(snapshot).filter((backup) => backup.sessionId === session.id && backup.status === 'available').sort((a, b) => a.position - b.position || a.volunteerId.localeCompare(b.volunteerId));
  const candidates = new Set(model.candidates(session.id).map(volunteer => volunteer.id));
  const eligible = backups.filter(backup => candidates.has(backup.volunteerId) && !model.blockers(model.published, session.id, backup.volunteerId).length);
  const ruled = model.ruled(session.id);
  const selected = eligible.find(backup => !ruled || model.weekLoad(model.published, backup.volunteerId, session.id) < weeklyLimit) ?? eligible[0] ?? null;
  const cutoff = selected ? backups.indexOf(selected) : backups.length;
  const skipped = backups.filter((backup, index) => index < cutoff && !eligible.includes(backup));
  return { selected, skipped, remaining: backups.filter((backup) => backup !== selected && !skipped.includes(backup)).map((backup, index) => ({ ...backup, position: index + 1 })) };
}
