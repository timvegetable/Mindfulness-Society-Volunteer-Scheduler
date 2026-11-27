import { Effect } from 'effect';
import type { AvailabilityException, WeeklyInterval, Assignment, Shortfall } from '../../../shared/domain/models';
import { sessionCenters } from '../../../shared/domain/session-label';
import { normalizeWeeklyIntervals } from '../../../shared/domain/intervals';
import { instantFor, sessionsStartingAfter } from '../../../shared/domain/availability';
import { scheduleModel } from '../../../shared/domain/schedule-rules';
import { deriveShortfalls, selectBackup } from '../../../shared/domain/scheduler';
import { IdGenerator } from '../../services/IdGenerator';
import { attempt, currentAssignments, currentRun, fail } from './context';
import type { HandlerContext } from './context';

export function ownVolunteer(ctx: HandlerContext) {
  const volunteer = ctx.state.volunteers.find((item) => item.id === ctx.user.volunteerId);
  return volunteer ? Effect.succeed(volunteer) : fail('NOT_FOUND', 'This account has no linked volunteer.');
}

export function dashboard(ctx: HandlerContext) {
  return Effect.gen(function* () {
    const volunteer = yield* ownVolunteer(ctx);
    const futureSessions = sessionsStartingAfter(ctx.state.sessions, ctx.now.getTime());
    const futureSessionIds = new Set(futureSessions.map(session => session.id));
    const assignments = currentAssignments(ctx.state).filter((row) => row.volunteerId === volunteer.id && futureSessionIds.has(row.sessionId));
    const assignedSessionIds = new Set(assignments.filter((row) => row.status === 'assigned').map((row) => row.sessionId));
    const assignmentSessions = futureSessions.filter((session) => assignedSessionIds.has(session.id));
    const sessions = futureSessions.filter((session) => session.status !== 'cancelled');
    return {
      volunteer,
      assignments,
      calendarEnabled: ctx.state.calendarSubscriptions.some((row) => row.volunteerId === volunteer.id && row.enabled),
      recurringAvailability: ctx.state.recurringAvailability.filter((row) => row.volunteerId === volunteer.id),
      availabilityExceptions: ctx.state.availabilityExceptions.filter((row) => row.volunteerId === volunteer.id),
      sessions,
      assignmentSessions,
      centers: sessionCenters([...sessions, ...assignmentSessions], ctx.state.centers),
    };
  });
}

export function updateRecurring(ctx: HandlerContext, intervals: ReadonlyArray<WeeklyInterval>) {
  return Effect.gen(function* () {
    const volunteer = yield* ownVolunteer(ctx);
    if (intervals.some((row) => row.timeZone !== ctx.config.timeZone)) {return yield* fail('INVALID_REQUEST', 'Use the application time zone.');}
    const normalized = yield* attempt(() => normalizeWeeklyIntervals(intervals));
    const ids = yield* IdGenerator;
    const saved = [];
    for (const interval of normalized) {saved.push({ ...interval, id: yield* ids.next, volunteerId: volunteer.id, source: 'self-service', updatedAt: ctx.now.toISOString() });}
    ctx.state.recurringAvailability = [...ctx.state.recurringAvailability.filter((row) => row.volunteerId !== volunteer.id), ...saved];
    return { intervals: saved };
  });
}

type ExceptionInput = Pick<AvailabilityException, 'date' | 'kind' | 'start' | 'end' | 'timeZone'> & { reason?: string };
export function createException(ctx: HandlerContext, input: ExceptionInput) {
  return Effect.gen(function* () {
    const volunteer = yield* ownVolunteer(ctx);
    if (input.timeZone !== ctx.config.timeZone) {return yield* fail('INVALID_REQUEST', 'Use the application time zone.');}
    yield* attempt(() => instantFor(input.date, input.start, input.timeZone));
    const ids = yield* IdGenerator;
    const exception: AvailabilityException = { ...input, id: yield* ids.next, volunteerId: volunteer.id, updatedAt: ctx.now.toISOString() };
    ctx.state.availabilityExceptions.push(exception);
    return { exception };
  });
}

export function cancelAssignment(ctx: HandlerContext, input: { assignmentId: string; reason?: string }) {
  return Effect.gen(function* () {
    const volunteer = yield* ownVolunteer(ctx);
    const assignment = currentAssignments(ctx.state).find((row) => row.id === input.assignmentId);
    if (!assignment || assignment.volunteerId !== volunteer.id) {return yield* fail('NOT_FOUND', 'Assignment not found.');}
    if (assignment.status !== 'assigned') {return yield* fail('CONFLICT', 'This assignment is already cancelled.');}
    const session = ctx.state.sessions.find((row) => row.id === assignment.sessionId);
    if (!session) {return yield* fail('NOT_FOUND', 'Session not found.');}
    const ids = yield* IdGenerator;
    assignment.status = 'cancelled';
    assignment.cancelledAt = ctx.now.toISOString();
    assignment.cancellationReason = input.reason ?? null;
    const exception: AvailabilityException = { id: yield* ids.next, volunteerId: volunteer.id, date: session.date,
      kind: 'unavailable', start: session.start, end: session.end, timeZone: ctx.config.timeZone,
      reason: input.reason ?? null, updatedAt: ctx.now.toISOString() };
    ctx.state.availabilityExceptions.push(exception);
    const choice = selectBackup(ctx.state, session, { now: ctx.now.toISOString(), cutoverDate: ctx.config.scheduleCutoverDate });
    for (const skipped of choice.skipped) {
      const row = ctx.state.backups.find((item) => item.id === skipped.id);
      if (row) {row.status = 'skipped';}
    }
    let promotedAssignment: Assignment | null = null;
    if (choice.selected) {
      const backup = ctx.state.backups.find((row) => row.id === choice.selected?.id);
      if (backup) {backup.status = 'promoted';}
      promotedAssignment = { id: yield* ids.next, sessionId: session.id, volunteerId: choice.selected.volunteerId,
        scheduleRevision: assignment.scheduleRevision, status: 'assigned', createdAt: ctx.now.toISOString() };
      ctx.state.assignments.push(promotedAssignment);
    }
    for (const remaining of choice.remaining) {
      const row = ctx.state.backups.find((item) => item.id === remaining.id);
      if (row) {row.position = remaining.position;}
    }
    const run = currentRun(ctx.state);
    // Any upcoming session's reasons can change when this volunteer is freed or the promoted one is placed, so every one is recomputed.
    const model = scheduleModel(ctx.state, { now: ctx.now.toISOString(), cutoverDate: ctx.config.scheduleCutoverDate });
    const upcoming = deriveShortfalls(model, model.published);
    const assigned = currentAssignments(ctx.state).filter((row) => row.sessionId === session.id && row.status === 'assigned').length;
    // A session that has already started is not explained: it is not recomputed by the rules, only counted.
    const shortfall: Shortfall | null = upcoming.find((row) => row.sessionId === session.id) ?? (!model.order.has(session.id) && assigned < session.requiredStaffCount ? {
      sessionId: session.id, required: session.requiredStaffCount, assigned, missing: session.requiredStaffCount - assigned,
    } : null);
    if (run) {
      run.shortfalls = [...run.shortfalls.filter((row) => !model.order.has(row.sessionId) && row.sessionId !== session.id), ...upcoming,
        ...(shortfall && !model.order.has(session.id) ? [shortfall] : [])];
      if (promotedAssignment) {run.assignmentIds.push(promotedAssignment.id);}
    }
    return { assignment, exception, promotedAssignment, shortfall };
  });
}
