import { authorizedAccount } from './authorization';
import { decodePayload, decodeRequest, decodeResult } from './validation';
import { SynchronizationJobs } from '../synchronizationJobs';
import { synchronize } from '../synchronization';
import { Effect, Option } from 'effect';
import { AppError } from '../../shared/api/errors';
import type { Operation } from '../../shared/api/schemas';
import { normalizeWeeklyIntervals } from '../../shared/domain/intervals';
import type { Snapshot, User, VolunteerChange } from '../../shared/domain/models';
import { AuthService } from '../services/AuthService';
import { Database, schedulingInputsChanged } from '../services/Database';
import { Clock } from '../services/Clock';
import { EmailService } from '../services/EmailService';
import { scheduleChangeEmails, volunteerNotification } from '../notifications';
import { deliverScheduleChangeEmails } from '../scheduleChangeDelivery';
import { AfterResponse } from '../services/AfterResponse';
import { canUseCenter, policies } from './policies';
import { handleOperation } from './handlers';
import type { AppConfig } from '../config';

type NormalizedValue = string | number | boolean | null | undefined | Array<NormalizedValue> | { [key: string]: NormalizedValue };

function normalize(value: unknown): NormalizedValue {
  if (typeof value === 'string') {return value.trim();}
  if (Array.isArray(value)) {return value.map(normalize);}
  if (value && typeof value === 'object') {return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item)]));}
  return value as NormalizedValue;
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) {return `[${value.map(canonical).join(',')}]`;}
  if (value && typeof value === 'object') {return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;}
  return JSON.stringify(value);
}

function normalizePayload(operation: Operation, raw: unknown) {
  const normalized = normalize(decodePayload(operation, raw));
  if (operation === 'volunteer.availability.recurring.update') {
    const input = decodePayload(operation, normalized);
    return decodePayload(operation, { intervals: normalizeWeeklyIntervals(input.intervals) });
  }
  if (operation === 'admin.import.mapping.upsert') {
    const input = decodePayload(operation, normalized);
    return decodePayload(operation, input.sourceEmail ? { ...input, sourceEmail: input.sourceEmail.toLowerCase() } : input);
  }
  return decodePayload(operation, normalized);
}

function authorizeScope(operation: Operation, payload: unknown, user: User, state: Snapshot) {
  if (operation === 'center.candidate.update') {
    const input = decodePayload(operation, payload);
    const candidate = state.candidateSchedules.find((row) => row.id === input.candidateId);
    if ((candidate && !canUseCenter(user, candidate.centerId)) || (input.centerId && !canUseCenter(user, input.centerId))) {return false;}
  }
  if (operation === 'volunteer.assignment.cancel') {
    const input = decodePayload(operation, payload);
    const assignment = state.assignments.find((row) => row.id === input.assignmentId);
    if (assignment && assignment.volunteerId !== user.volunteerId) {return false;}
  }
  return true;
}

/** Returns the exact serialized successful response; durable replays preserve those bytes. */
export function dispatch(raw: unknown, config: AppConfig) {
  return Effect.gen(function* () {
    const envelope = yield* Effect.try({ try: () => decodeRequest(raw), catch: () => new AppError('INVALID_REQUEST', 'Invalid request envelope or operation.') });
    // Attribute invocation CPU without logging credentials, identities or payloads.
    console.info('Scheduling API operation:', envelope.operation);
    const auth = yield* AuthService;
    const identity = yield* auth.verify(envelope.credential);
    const database = yield* Database;
    const before = yield* (database.readForOperation?.(envelope.operation) ?? database.read);
    const operation = envelope.operation;
    const user = yield* Effect.try({ try: () => authorizedAccount(before.users, identity, operation),
      catch: error => error instanceof AppError ? error : new AppError('INTERNAL_ERROR', 'Stored account data is invalid.') });
    const payload = yield* Effect.try({ try: () => normalizePayload(operation, envelope.payload), catch: () => new AppError('INVALID_REQUEST', 'Invalid operation payload.') });
    if (!authorizeScope(operation, payload, user, before)) {return yield* Effect.fail(new AppError('FORBIDDEN', 'This resource is outside your account.'));}
    const clock = yield* Clock;
    const now = yield* clock.now;
    const write = policies[operation].write;
    if (write && (envelope.expectedRevision === undefined || !envelope.idempotencyKey?.trim())) {return yield* Effect.fail(new AppError('INVALID_REQUEST', 'Mutations require expectedRevision and idempotencyKey.'));}
    const key = { actorId: user.id, operation, idempotencyKey: envelope.idempotencyKey ?? '' };
    const fingerprint = canonical(payload);
    if (write) {
      const replay = yield* database.findIdempotency(key, now.toISOString());
      if (replay) {
        if (replay.fingerprint !== fingerprint) {return yield* Effect.fail(new AppError('INVALID_REQUEST', 'This idempotency key was used with different input.'));}
        return replay.response;
      }
      // Publishing and restoring are fenced by the scheduling inputs and published revision it was reviewed against, so unrelated writes do not block it.
      if (envelope.expectedRevision !== before.dataRevision && operation !== 'admin.schedule.rerun' && operation !== 'admin.schedule.restore') {return yield* Effect.fail(new AppError('STALE_REVISION', 'Data changed. Reload before saving.'));}
    }
    if (operation === 'admin.sync.now') {
      const jobs = yield* Effect.serviceOption(SynchronizationJobs);
      if (Option.isSome(jobs)) {return yield* Effect.tryPromise({ try: () => jobs.value.start({ actor: { kind: 'administrator', id: user.id }, key, fingerprint, before, now }), catch: error => error instanceof AppError ? error : new AppError('INTERNAL_ERROR', 'Could not start the availability check.') });}
      return yield* synchronize(config, { kind: 'administrator', id: user.id }, { key, fingerprint, before });
    }
    const state = write ? structuredClone(before) : before;
    const volunteerChanges: Array<VolunteerChange> = [];
    const result = yield* handleOperation(operation, payload, { state, user, config, now, volunteerChanges });
    const dataRevision = before.dataRevision + (write ? 1 : 0);
    const schedulingInputRevision = before.schedulingInputRevision + (write && schedulingInputsChanged(before, state) ? 1 : 0);
    const data = yield* Effect.try({ try: () => decodeResult(operation, { ...result, dataRevision, schedulingInputRevision }), catch: () => new AppError('INTERNAL_ERROR', 'The operation produced an invalid response.') });
    const response = JSON.stringify({ ok: true, data });
    if (!write) {return response;}
    const changeEmails = scheduleChangeEmails(before, state, now, config.appUrl);
    const committed = yield* database.commit({ before, after: state, volunteerChanges, scheduleChangeEmails: changeEmails, key, fingerprint, response, createdAt: now.toISOString() }).pipe(Effect.match({ onSuccess: () => null, onFailure: (error) => error }));
    if (committed) {
      const replay = yield* database.findIdempotency(key, now.toISOString());
      if (replay) {
        if (replay.fingerprint !== fingerprint) {return yield* Effect.fail(new AppError('INVALID_REQUEST', 'This idempotency key was used with different input.'));}
        return replay.response;
      }
      return yield* Effect.fail(committed);
    }
    yield* Effect.gen(function* () {
      const notification = yield* Effect.sync(() => volunteerNotification(operation, payload, state, user, config.adminEmails));
      if (notification) {
        const email = yield* EmailService;
        yield* email.send(notification);
      }
    }).pipe(Effect.catchCause(() => Effect.logError('Administrative notification failed after the mutation committed.')));
    // The first bounded batch goes out after the response, so a slow provider never delays the administrator;
    // maintenance deliveries send the rest and retry failures.
    if (changeEmails.length) {
      const services = yield* Effect.context<Database | Clock | EmailService>();
      yield* (yield* AfterResponse).run(deliverScheduleChangeEmails.pipe(Effect.provideContext(services), Effect.asVoid,
        Effect.catchCause(() => Effect.logError('Schedule change email delivery failed after the publication committed.'))));
    }
    return response;
  });
}

export function publicFailure(error: AppError) {
  const details = error.details === undefined ? { code: error.code, message: error.message } : { code: error.code, message: error.message, details: error.details };
  return JSON.stringify({ ok: false, error: details });
}

export function dispatchResponse(raw: unknown, config: AppConfig) {
  return dispatch(raw, config).pipe(
    Effect.catch((error) => Effect.succeed(publicFailure(error))),
    Effect.catchDefect(() => Effect.succeed(publicFailure(new AppError('INTERNAL_ERROR', 'An unexpected error occurred.')))),
  );
}
