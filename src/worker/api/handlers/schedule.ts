import { Effect } from 'effect';
import { AppError } from '../../../shared/api/errors';
import type { PayloadOf } from '../../../shared/api/schemas';
import type { ProposedAssignment, ScheduleOutput } from '../../../shared/domain/models';
import { flattenAssignments, reviewProposal, schedulingInputs } from '../../../shared/domain/schedule-proposal';
import { currentRun } from '../../../shared/domain/scheduler';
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
    if (input.schedulingInputRevision !== ctx.state.schedulingInputRevision || input.publishedRevision !== (currentRun(ctx.state)?.outputRevision ?? 0)) {
      return yield* fail('STALE_REVISION', 'Sessions, volunteers, availability or the published schedule changed since you previewed. Preview the schedule again.');
    }
    return yield* publishAssignments(ctx, flattenAssignments(input.assignments));
  });
}
