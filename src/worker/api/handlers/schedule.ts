import { Effect } from 'effect';
import { AppError } from '../../../shared/api/errors';
import type { PayloadOf } from '../../../shared/api/schemas';
import type { ProposedAssignment, ScheduleOutput } from '../../../shared/domain/models';
import type { ScheduleRevisionCursor } from '../../../shared/domain/models';
import { flattenAssignments, restoreProposal, reviewProposal, schedulingInputs } from '../../../shared/domain/schedule-proposal';
import { currentRun } from '../../../shared/domain/scheduler';
import { sessionCenters } from '../../../shared/domain/session-label';
import { Database } from '../../services/Database';
import { IdGenerator } from '../../services/IdGenerator';
import { fail, scheduleView } from './context';
import type { HandlerContext } from './context';

/** At most this many violations are listed in a rejection; `total` counts them all. */
const listedViolations = 50;

const ruleSettings = (ctx: HandlerContext) => ({ now: ctx.now.toISOString(), cutoverDate: ctx.config.scheduleCutoverDate });

/** The preview is only the scheduling inputs: the administrator's browser computes the proposal from them. */
export function previewSchedule(ctx: HandlerContext) {
  return schedulingInputs(ctx.state, ruleSettings(ctx));
}

/** Checks `proposed` against the data as it is now and saves it as the next published revision, or rejects it with every violation. */
export function publishAssignments(ctx: HandlerContext, proposed: ReadonlyArray<ProposedAssignment>) {
  return Effect.gen(function* () {
    const review = reviewProposal(ctx.state, ruleSettings(ctx), proposed);
    if (!review.derived) {
      return yield* Effect.fail(new AppError('CONFLICT', `The schedule breaks ${review.violations.length} scheduling rule${review.violations.length === 1 ? '' : 's'}. Review the list, then preview the schedule again.`,
        { violations: review.violations.slice(0, listedViolations), total: review.violations.length }));
    }
    const ids = yield* IdGenerator;
    const revision = Math.max(0, ...ctx.state.schedulingRuns.map((run) => run.outputRevision)) + 1;
    const output: ScheduleOutput = { assignments: review.accepted, ...review.derived };
    const assignments = [];
    const backups = [];
    for (const row of output.assignments) {assignments.push({ ...row, id: yield* ids.next, scheduleRevision: revision, status: 'assigned' as const, createdAt: ctx.now.toISOString() });}
    for (const row of output.backups) {backups.push({ ...row, id: yield* ids.next, scheduleRevision: revision, status: 'available' as const });}
    ctx.state.assignments.push(...assignments);
    ctx.state.backups.push(...backups);
    ctx.state.schedulingRuns.push({ id: yield* ids.next, inputRevision: ctx.state.schedulingInputRevision, outputRevision: revision,
      status: 'completed', startedAt: ctx.now.toISOString(), completedAt: ctx.now.toISOString(), publishedBy: ctx.user.id,
      assignmentIds: assignments.map((row) => row.id), backupIds: backups.map((row) => row.id), shortfalls: output.shortfalls });
    return scheduleView(ctx.state, ctx.now);
  });
}

/** Publishes the schedule an administrator reviewed, provided nothing it was computed from has changed since. */
export function publishSchedule(ctx: HandlerContext, input: PayloadOf<'admin.schedule.rerun'>) {
  return Effect.gen(function* () {
    if (!('assignments' in input)) {return yield* fail('INVALID_REQUEST', 'This page is out of date. Refresh the page, then preview the schedule again.');}
    if (changedSincePreview(ctx, input)) {
      return yield* fail('STALE_REVISION', 'Sessions, volunteers, availability or the published schedule changed since you previewed. Preview the schedule again.');
    }
    return yield* publishAssignments(ctx, flattenAssignments(input.assignments));
  });
}

/** Whether anything an administrator's preview was computed from has changed since: the scheduling inputs or the published schedule. */
const changedSincePreview = (ctx: HandlerContext, reviewed: { schedulingInputRevision: number; publishedRevision: number }) =>
  reviewed.schedulingInputRevision !== ctx.state.schedulingInputRevision || reviewed.publishedRevision !== (currentRun(ctx.state)?.outputRevision ?? 0);

/** One bounded page of published revisions, newest first. */
export const readScheduleRevisions = (before: ScheduleRevisionCursor | null) =>
  Effect.gen(function* () { return yield* (yield* Database).readScheduleRevisions(before); });

/** What restoring the earlier published revision `outputRevision` would publish, or why it cannot be restored. */
function plannedRestore(ctx: HandlerContext, outputRevision: number) {
  return Effect.gen(function* () {
    const run = ctx.state.schedulingRuns.find(row => row.status === 'completed' && row.outputRevision === outputRevision);
    if (!run) {return yield* fail('NOT_FOUND', 'That published schedule does not exist.');}
    if (run.id === currentRun(ctx.state)?.id) {return yield* fail('INVALID_REQUEST', 'That is the schedule that is published now.');}
    const revision = ctx.state.assignments.filter(row => row.scheduleRevision === outputRevision && row.status === 'assigned')
      .map(({ sessionId, volunteerId }) => ({ sessionId, volunteerId }));
    return restoreProposal(ctx.state, ruleSettings(ctx), revision);
  });
}

/** Compares restoring an earlier revision with the published schedule, without writing anything. */
export function previewRestore(ctx: HandlerContext, input: PayloadOf<'admin.schedule.restore.preview'>) {
  return Effect.gen(function* () {
    const plan = yield* plannedRestore(ctx, input.outputRevision);
    const current = new Map((currentRun(ctx.state)?.shortfalls ?? []).map(shortfall => [shortfall.sessionId, shortfall.missing]));
    // Only sessions that would be shorter of volunteers than they are now: the others are not a consequence of restoring.
    const shortfalls = reviewProposal(ctx.state, ruleSettings(ctx), plan.assignments).derived!.shortfalls.filter(shortfall => shortfall.missing > (current.get(shortfall.sessionId) ?? 0));
    const listed = [...plan.added, ...plan.removed, ...plan.kept, ...plan.dropped, ...shortfalls];
    const sessionIds = new Set(listed.map(row => row.sessionId)), volunteerIds = new Set(listed.flatMap(row => 'volunteerId' in row ? [row.volunteerId] : []));
    const sessions = ctx.state.sessions.filter(session => sessionIds.has(session.id));
    return { outputRevision: input.outputRevision, publishedRevision: currentRun(ctx.state)?.outputRevision ?? 0,
      added: plan.added, removed: plan.removed, kept: plan.kept, dropped: plan.dropped, shortfalls,
      sessions, volunteers: ctx.state.volunteers.filter(volunteer => volunteerIds.has(volunteer.id)), centers: sessionCenters(sessions, ctx.state.centers) };
  });
}

/** Publishes an earlier revision's assignments through the same check as any publication, provided nothing has changed since the administrator reviewed the restore. */
export function restoreSchedule(ctx: HandlerContext, input: PayloadOf<'admin.schedule.restore'>) {
  return Effect.gen(function* () {
    if (changedSincePreview(ctx, input)) {
      return yield* fail('STALE_REVISION', 'Sessions, volunteers, availability or the published schedule changed since you previewed the restore. Preview it again.');
    }
    return yield* publishAssignments(ctx, (yield* plannedRestore(ctx, input.outputRevision)).assignments);
  });
}
