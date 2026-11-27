import { Temporal } from '@js-temporal/polyfill';
import { eligibleVolunteer, instantMilliseconds } from './availability';
import { applicationTimeZone, emptySnapshot } from './models';
import type { AvailabilityException, ProposedAssignment, RecurringInterval, ScheduleOutput, Session, Snapshot, Volunteer } from './models';
import { admitAssignments, checkSchedule, scheduleModel } from './schedule-rules';
import type { RuleName, RuleSettings, Violation } from './schedule-rules';
import { currentAssignments, currentRun, deriveSchedule, generateSchedule, workedAssignments } from './scheduler';
import { optimizeSchedule, searchBudget } from './schedule-search';
import type { SearchReport } from './schedule-search';

/**
 * Everything the administrator's browser needs to propose a schedule: the sessions from the start of the current
 * New York week (earlier ones cannot affect a proposal), eligible volunteers with their availability, and the
 * assignments of the current published schedule, plus those of sessions already worked this week that an earlier
 * revision staffed. `now` and `cutoverDate` are the server's, so every browser
 * evaluates the same rules at the same instant.
 */
export interface SchedulingInputs extends RuleSettings {
  /** Output revision of the published schedule these inputs were read from, or 0 before the first publication. */
  publishedRevision: number;
  sessions: ReadonlyArray<Session>;
  volunteers: ReadonlyArray<Volunteer>;
  recurringAvailability: ReadonlyArray<RecurringInterval>;
  availabilityExceptions: ReadonlyArray<AvailabilityException>;
  published: ReadonlyArray<ProposedAssignment>;
}

/** Assignments of sessions that started this week and that the current revision no longer holds, so the browser still counts them. */
function workedEarlier(snapshot: Snapshot, sessions: ReadonlyArray<Session>, now: string): Array<ProposedAssignment> {
  const instant = Temporal.Instant.from(now).epochMilliseconds;
  const current = new Set(currentAssignments(snapshot).map(row => row.sessionId));
  const started = new Set(sessions.flatMap(session => !current.has(session.id) && instantMilliseconds(session.date, session.start, session.timeZone) <= instant ? [session.id] : []));
  return workedAssignments(snapshot, started);
}

export function schedulingInputs(snapshot: Snapshot, settings: RuleSettings): SchedulingInputs {
  const today = Temporal.Instant.from(settings.now).toZonedDateTimeISO(applicationTimeZone).toPlainDate();
  const weekStart = today.subtract({ days: today.dayOfWeek - 1 }).toString();
  const sessions = snapshot.sessions.filter(session => session.status !== 'cancelled' && session.date >= weekStart);
  const sessionIds = new Set(sessions.map(session => session.id));
  const volunteers = snapshot.volunteers.filter(eligibleVolunteer);
  const volunteerIds = new Set(volunteers.map(volunteer => volunteer.id));
  return {
    ...settings,
    publishedRevision: currentRun(snapshot)?.outputRevision ?? 0,
    sessions, volunteers,
    recurringAvailability: snapshot.recurringAvailability.filter(row => volunteerIds.has(row.volunteerId)),
    availabilityExceptions: snapshot.availabilityExceptions.filter(row => volunteerIds.has(row.volunteerId) && row.date >= weekStart),
    published: [...currentAssignments(snapshot).filter(row => row.status === 'assigned' && sessionIds.has(row.sessionId))
      .map(({ sessionId, volunteerId }) => ({ sessionId, volunteerId })), ...workedEarlier(snapshot, sessions, settings.now)],
  };
}

/** A proposal with what the search did to reach it. */
export interface Proposal extends ScheduleOutput { search: SearchReport }

/**
 * The snapshot a proposal is made and checked against: the inputs, with volunteers in ID order so the work the
 * search counts (and so where it stops) never depends on input order.
 */
export function inputsSnapshot(inputs: SchedulingInputs): Snapshot {
  const snapshot: Snapshot = { ...emptySnapshot(), sessions: [...inputs.sessions], volunteers: [...inputs.volunteers].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    recurringAvailability: [...inputs.recurringAvailability], availabilityExceptions: [...inputs.availabilityExceptions] };
  if (inputs.publishedRevision > 0) {
    snapshot.schedulingRuns = [{ id: 'published', inputRevision: 0, outputRevision: inputs.publishedRevision, status: 'completed', assignmentIds: [], backupIds: [], shortfalls: [] }];
    snapshot.assignments = inputs.published.map((row, index) => ({ id: `published-${index}`, ...row, scheduleRevision: inputs.publishedRevision, status: 'assigned' }));
  }
  return snapshot;
}

/**
 * The proposal the browser makes from the preview inputs: the seed allocator's schedule, improved for sessions
 * after the cutover by the bounded search. It pauses after each slice of work so the page can stay responsive;
 * use `proposeSchedule` to run it in one go.
 */
export function* proposalSearch(inputs: SchedulingInputs, budget = searchBudget): Generator<void, Proposal> {
  const snapshot = inputsSnapshot(inputs);
  const seed = generateSchedule(snapshot, inputs.now, inputs.cutoverDate);
  const model = scheduleModel(snapshot, inputs);
  const { assignments, report } = yield* optimizeSchedule(model, seed.assignments, budget);
  return assignments === seed.assignments ? { ...seed, search: report } : { assignments: [...assignments], ...deriveSchedule(snapshot, model, assignments), search: report };
}
export function proposeSchedule(inputs: SchedulingInputs, budget = searchBudget): Proposal {
  const steps = proposalSearch(inputs, budget);
  for (;;) {
    const step = steps.next();
    if (step.done) {return step.value;}
  }
}

/** Assignments grouped by session in first-seen order, which keeps a publish request well inside the 64 KiB limit. */
export function groupAssignments(assignments: ReadonlyArray<ProposedAssignment>): Array<{ sessionId: string; volunteerIds: Array<string> }> {
  const groups = new Map<string, Array<string>>();
  for (const { sessionId, volunteerId } of assignments) {groups.set(sessionId, [...groups.get(sessionId) ?? [], volunteerId]);}
  return [...groups].map(([sessionId, volunteerIds]) => ({ sessionId, volunteerIds }));
}
export function flattenAssignments(groups: ReadonlyArray<{ sessionId: string; volunteerIds: ReadonlyArray<string> }>): Array<ProposedAssignment> {
  return groups.flatMap(({ sessionId, volunteerIds }) => volunteerIds.map(volunteerId => ({ sessionId, volunteerId })));
}

/** The outcome of checking a proposal against the data as it is now. */
export interface ProposalReview {
  /** Proposed assignments for sessions that are still upcoming. */
  accepted: Array<ProposedAssignment>;
  /** Proposed assignments for sessions that have started since the preview; these are left out without complaint. */
  dropped: Array<ProposedAssignment>;
  violations: Array<Violation>;
  /** Backups and shortfalls of the accepted assignments; null when there are violations. */
  derived: Pick<ScheduleOutput, 'backups' | 'shortfalls'> | null;
}

/**
 * The one check every publication passes, whether from a preview or a restore: sessions that have started are
 * dropped, every hard rule is checked on the rest, and backups and shortfalls are derived from what is accepted.
 * A `restore` is the only mode that may replace assignments the freeze would keep.
 */
export function reviewProposal(snapshot: Snapshot, settings: RuleSettings, proposed: ReadonlyArray<ProposedAssignment>, mode: 'publish' | 'restore' = 'publish'): ProposalReview {
  const model = scheduleModel(snapshot, settings);
  const accepted = proposed.filter(assignment => !model.hasStarted(assignment.sessionId));
  const dropped = proposed.filter(assignment => model.hasStarted(assignment.sessionId));
  const violations = checkSchedule(model, accepted, mode === 'publish');
  return { accepted, dropped, violations, derived: violations.length ? null : deriveSchedule(snapshot, model, accepted) };
}

/** An assignment of an earlier revision that a restore leaves out, with why: its session has started, or the rules it now breaks. */
export interface RestoreDrop extends ProposedAssignment { reasons: Array<'started' | RuleName> }
/** What restoring an earlier revision publishes, and what it leaves out or keeps instead. */
export interface RestorePlan {
  /** The assignments to publish through `reviewProposal` in restore mode: the restored ones that are still valid, plus the published ones kept on sessions the revision did not staff. */
  assignments: Array<ProposedAssignment>;
  dropped: Array<RestoreDrop>;
  /** Frozen published assignments kept because the restored revision did not staff their session. */
  kept: Array<ProposedAssignment>;
  /** How `assignments` differ from the published schedule on upcoming sessions. */
  added: Array<ProposedAssignment>;
  removed: Array<ProposedAssignment>;
}

const key = ({ sessionId, volunteerId }: ProposedAssignment) => `${sessionId}\0${volunteerId}`;
/**
 * Turns the assignments of an earlier revision into a proposal that passes `reviewProposal` in restore mode. The
 * restored assignments replace frozen ones wherever they are still valid, so the freeze does not apply to them;
 * every other hard rule does. Sessions that have started and anything no longer valid are dropped rather than
 * rejecting the restore, and what is dropped is left unstaffed, which `reviewProposal` then reports as a
 * shortfall. Frozen assignments on sessions the revision did not staff stay, if the restored ones allow them.
 */
export function restoreProposal(snapshot: Snapshot, settings: RuleSettings, revision: ReadonlyArray<ProposedAssignment>): RestorePlan {
  const model = scheduleModel(snapshot, settings);
  const started = revision.filter(assignment => model.hasStarted(assignment.sessionId));
  const restoring = revision.filter(assignment => !model.hasStarted(assignment.sessionId));
  const staffed = new Set(revision.map(assignment => assignment.sessionId));
  const { admitted, rejected } = admitAssignments(model, restoring, model.frozen.filter(assignment => !staffed.has(assignment.sessionId)));
  const proposed = new Set(admitted.map(key)), published = new Set(model.published.map(key)), restored = new Set(restoring.map(key));
  return {
    assignments: admitted,
    dropped: [...started.map(assignment => ({ ...assignment, reasons: ['started' as const] })),
      ...rejected.filter(({ assignment }) => restored.has(key(assignment)))
        .map(({ assignment, violations }) => ({ ...assignment, reasons: [...new Set(violations.map(violation => violation.rule))] }))],
    kept: admitted.filter(assignment => !staffed.has(assignment.sessionId)),
    added: admitted.filter(assignment => !published.has(key(assignment))),
    removed: model.published.filter(assignment => !proposed.has(key(assignment))),
  };
}

/** The request that publishes `assignments` as proposed from `preview`, which fences it on what the preview read, including the cutover date it used. */
export function publicationRequest(preview: { schedulingInputRevision: number; publishedRevision: number; cutoverDate: string }, assignments: ReadonlyArray<ProposedAssignment>) {
  return { schedulingInputRevision: preview.schedulingInputRevision, publishedRevision: preview.publishedRevision, cutoverDate: preview.cutoverDate, assignments: groupAssignments(assignments) };
}
