import { readFile } from 'node:fs/promises';
import { Effect, Layer } from 'effect';
import { dispatchResponse } from '../../src/worker/api/dispatch';
import type { AppConfig } from '../../src/worker/config';
import { AppError } from '../../src/shared/api/errors';
import { isMutation } from '../../src/shared/api/operations';
import type { Operation } from '../../src/shared/api/operations';
import type { ResultOf } from '../../src/shared/api/schemas';
import { applicationTimeZone } from '../../src/shared/domain/models';
import { Database } from '../../src/worker/services/Database';
import { AuthService } from '../../src/worker/services/AuthService';
import { AfterResponse } from '../../src/worker/services/AfterResponse';
import { Clock } from '../../src/worker/services/Clock';
import { IdGenerator } from '../../src/worker/services/IdGenerator';
import { EmailService } from '../../src/worker/services/EmailService';
import type { EmailMessage } from '../../src/worker/services/EmailService';
import { WhenIsGoodClient } from '../../src/worker/services/WhenIsGoodClient';
import { createTestDatabase } from './database';

export const testConfig: AppConfig = {
  timeZone: applicationTimeZone, displayIncrementMinutes: 30,
  operatingHoursStart: '09:00', operatingHoursEnd: '21:00',
  oauthClientId: 'test-client', adminEmails: ['admin@example.invalid'], appUrl: 'https://scheduler.example.test',
  calendarTokenKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  scheduleCutoverDate: '2027-01-01',
};
function sequentialIds(prefix = 'test') {
  let sequence = 0;
  return Layer.succeed(IdGenerator, { next: Effect.sync(() => `${prefix}-${++sequence}`) });
}

export type Actor = 'volunteer' | 'contact' | 'admin' | 'multi' | 'inactive' | 'missing';
export type ApiResult<O extends Operation> = { ok: true; data: ResultOf<O> } | { ok: false; error: { code: string; message: string } };
const emails: Record<Actor, string> = { volunteer: 'alex@example.test', contact: 'contact@example.test', admin: 'admin@example.test', multi: 'multi@example.test', inactive: 'inactive@example.test', missing: 'unknown@example.test' };
export const interval = { weekday: 1, start: '09:00', end: '17:00', timeZone: 'America/New_York' };
export const candidateInput = { centerId: 'center-2', weekday: 1, start: '12:00', end: '13:00', timeZone: 'America/New_York', requestedStaffCount: 1 };
export function success<O extends Operation>(result: ApiResult<O>): ResultOf<O> {
  if (!result.ok) {throw new Error(`Expected success, received ${result.error.code}: ${result.error.message}`);}
  return result.data;
}
export async function createApplication(options: { scheduleReads?: boolean; emailFails?: boolean; fetchFails?: boolean; fixture?: string; instant?: string; fetchResults?: () => Promise<string>; config?: Partial<AppConfig> } = {}) {
  const local = await createTestDatabase({ scheduleReads: options.scheduleReads });
  const notifications: Array<EmailMessage> = [];
  const fetches: Array<string> = [];
  let html = await readFile(new URL(`../fixtures/${options.fixture ?? 'import-normal.html'}`, import.meta.url), 'utf8');
  let sequence = 0;
  let now = new Date(options.instant ?? '2026-10-04T12:00:00.000Z');
  let fetchFails = options.fetchFails ?? false;
  let emailFails = options.emailFails ?? false;
  let config: Partial<AppConfig> = options.config ?? {};
  // Work deferred until after the response, like `waitUntil`: settled before `request` returns unless held.
  const background: Array<Promise<unknown>> = [];
  let holdBackground = false;
  let emailGate: Promise<void> | null = null;
  const settleBackground = async () => { await Promise.all(background.splice(0)); };
  const layer = Layer.mergeAll(
    Layer.succeed(AfterResponse, { run: work => Effect.sync(() => { background.push(Effect.runPromise(work.pipe(Effect.provide(layer)))); }) }),
    Layer.succeed(Database, local.service),
    Layer.succeed(AuthService, { verify: credential => Object.hasOwn(emails, credential)
      ? Effect.succeed({ email: emails[credential as Actor], expiresAt: Math.floor(now.getTime() / 1000) + 3600 })
      : Effect.fail(new AppError('UNAUTHORIZED', 'Invalid test credential.')) }),
    Layer.succeed(Clock, { now: Effect.sync(() => new Date(now)) }), sequentialIds('workflow'),
    Layer.succeed(EmailService, { send: message => Effect.gen(function* () {
      if (emailGate) {yield* Effect.promise(() => emailGate!);}
      notifications.push(message);
      if (emailFails) {yield* Effect.fail(new AppError('INTERNAL_ERROR', 'Synthetic email failure.'));}
    }) }),
    Layer.succeed(WhenIsGoodClient, { fetchResults: resultsCode => Effect.gen(function* () {
      fetches.push(resultsCode);
      if (fetchFails) {return yield* Effect.fail(new AppError('INVALID_REQUEST', 'Synthetic fetch failure.'));}
      return options.fetchResults ? yield* Effect.tryPromise({ try: options.fetchResults, catch: () => new AppError('INVALID_REQUEST', 'Synthetic fetch failure.') }) : html;
    }) }),
  );
  async function rawRequest(raw: unknown): Promise<string> {
    const response = await Effect.runPromise(dispatchResponse(raw, { ...testConfig, ...config }).pipe(Effect.provide(layer)));
    if (!holdBackground) {await settleBackground();}
    return response;
  }
  async function request<O extends Operation>(operation: O, payload: unknown = {}, actor: Actor = 'admin', metadata: { expectedRevision?: number; idempotencyKey?: string } = {}): Promise<ApiResult<O>> {
    const revision = (await Effect.runPromise(local.service.read)).dataRevision;
    const raw = isMutation(operation)
      ? { operation, payload, credential: actor, expectedRevision: revision, idempotencyKey: `request-${++sequence}`, ...metadata }
      : { operation, payload, credential: actor, ...metadata };
    return JSON.parse(await rawRequest(raw)) as ApiResult<O>;
  }
  return { ...local, layer, settleBackground, setBackgroundHeld: (value: boolean) => { holdBackground = value; }, setEmailGate: (value: Promise<void> | null) => { emailGate = value; }, setConfig: (value: Partial<AppConfig>) => { config = { ...config, ...value }; }, setNow: (value: string) => { now = new Date(value); }, setFetchFails: (value: boolean) => { fetchFails = value; }, setEmailFails: (value: boolean) => { emailFails = value; }, notifications, fetches, rawRequest, request, setHtml: (value: string) => { html = value; }, read: () => Effect.runPromise(local.service.read) };
}
export type Application = Awaited<ReturnType<typeof createApplication>>;

/** Valid cancellation and confirmation resources for all matrix cases. */
export async function addPublishedFixture(app: Application): Promise<void> {
  await app.db.batch([
    app.db.prepare("UPDATE users SET volunteer_id = 'volunteer-1' WHERE id = 'user-admin'"),
    app.db.prepare("UPDATE volunteers SET lifecycle_status = 'active' WHERE id = 'volunteer-3'"),
    app.db.prepare("INSERT INTO scheduling_runs (id,input_revision,output_revision,status,assignment_ids,backup_ids) VALUES ('fixture-run',0,1,'completed','[\"assignment-1\"]','[\"backup-2\",\"backup-3\"]')"),
    app.db.prepare("INSERT INTO assignments (id,session_id,volunteer_id,schedule_revision,status) VALUES ('assignment-1','session-1','volunteer-1',1,'assigned')"),
    app.db.prepare("INSERT INTO backups (id,session_id,volunteer_id,schedule_revision,position,status) VALUES ('backup-2','session-1','volunteer-2',1,1,'available'),('backup-3','session-1','volunteer-3',1,2,'available')"),
    app.db.prepare("INSERT INTO candidate_schedules (id,center_id,weekday,start_time,end_time,time_zone,requested_staff_count,status) VALUES ('candidate-1','center-2',1,'12:00','13:00','America/New_York',1,'candidate')"),
  ]);
}
