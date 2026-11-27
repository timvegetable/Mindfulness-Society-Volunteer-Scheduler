import { Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import { dispatchResponse } from '../../src/worker/api/dispatch';
import { testConfig } from '../helpers/application';
import { AfterResponse } from '../../src/worker/services/AfterResponse';
import { AuthService } from '../../src/worker/services/AuthService';
import { Clock } from '../../src/worker/services/Clock';
import { Database, schedulingInputsChanged } from '../../src/worker/services/Database';
import type { IdempotencyRecord } from '../../src/worker/services/Database';
import { EmailService } from '../../src/worker/services/EmailService';
import { IdGenerator } from '../../src/worker/services/IdGenerator';
import { WhenIsGoodClient } from '../../src/worker/services/WhenIsGoodClient';
import { AppError } from '../../src/shared/api/errors';
import { emptySnapshot } from '../../src/shared/domain/models';

const zone = 'America/New_York';
function harness() {
  const now = '2026-10-04T12:00:00.000Z';
  let state = { ...emptySnapshot(),
    users: [{ id: 'user', email: 'v@example.test', roles: ['volunteer' as const], volunteerId: 'v1', centerIds: [] as Array<string>, active: true },
      { id: 'admin', email: 'admin@example.test', roles: ['administrator' as const], volunteerId: null, centerIds: [] as Array<string>, active: true }],
    volunteers: [{ id: 'v1', name: 'Volunteer', email: 'v@example.test', lifecycleStatus: 'active' as const, interviewStatus: 'complete' as const, readinessRank: 1 }],
    recurringAvailability: [{ id: 'original', volunteerId: 'v1', weekday: 1 as const, start: '09:00', end: '12:00', timeZone: zone }],
  };
  const records: Array<IdempotencyRecord> = [];
  let commits = 0; let emails = 0; let ids = 0;
  let html = '<script>{"participants":[{"id":"p1","name":"Volunteer","email":"v@example.test","availability":[[1,"09:00","12:00"]]}]}</script>';
  let authDefect = false; let emailDefect = false;
  const layer = Layer.mergeAll(
    Layer.succeed(AfterResponse, { run: work => Effect.sync(() => { void Effect.runPromise(work); }) }),
    Layer.succeed(AuthService, { verify: credential => authDefect ? Effect.die(new Error('private auth details')) : Effect.succeed({ email: credential, expiresAt: 2_000_000_000 }) }),
    Layer.succeed(Clock, { now: Effect.sync(() => new Date(now)) }),
    Layer.succeed(IdGenerator, { next: Effect.sync(() => `generated-${++ids}`) }),
    Layer.succeed(EmailService, { send: () => Effect.sync(() => { emails += 1; }).pipe(Effect.flatMap(() => emailDefect ? Effect.die(new Error('private provider details')) : Effect.void)) }),
    Layer.succeed(WhenIsGoodClient, { fetchResults: () => Effect.sync(() => html) }),
    Layer.succeed(Database, {
      read: Effect.sync(() => structuredClone(state)),
      readVolunteerChanges: () => Effect.succeed({ changes: [], older: null }),
      readScheduleRevisions: () => Effect.succeed({ revisions: [], older: null }),
      claimScheduleChangeEmails: () => Effect.succeed([]),
      recordScheduleChangeEmail: () => Effect.void,
      readScheduleChangeEmailStatus: Effect.succeed(null),
      findIdempotency: (key) => Effect.sync(() => records.find(record => record.actorId === key.actorId && record.operation === key.operation && record.idempotencyKey === key.idempotencyKey) ?? null),
      commit: input => Effect.gen(function* () {
        if (input.before.dataRevision !== state.dataRevision) {return yield* Effect.fail(new AppError('STALE_REVISION', 'Changed'));}
        commits += 1;
        const inputChanged = schedulingInputsChanged(input.before, input.after);
        state = structuredClone(input.after) as typeof state;
        state.dataRevision = input.before.dataRevision + 1;
        state.schedulingInputRevision = input.before.schedulingInputRevision + Number(inputChanged);
        records.push({ ...input.key, fingerprint: input.fingerprint, response: input.response, createdAt: input.createdAt });
      }),
    }),
  );
  const request = (operation: string, payload: unknown = {}, key = 'key', revision = state.dataRevision, credential = 'v@example.test') => ({ operation, payload, idempotencyKey: key, expectedRevision: revision, credential });
  return {
    request, invoke: (raw: unknown) => Effect.runPromise(dispatchResponse(raw, testConfig).pipe(Effect.provide(layer))),
    state: () => state, commits: () => commits, emails: () => emails,
    setHtml: (value: string) => { html = value; },
    setAuthDefect: () => { authDefect = true; }, setEmailDefect: () => { emailDefect = true; },
  };
}

describe('dispatch normalization, identity and failure boundaries', () => {
  it('reauthenticates and rejects inactive users before an otherwise valid replay', async () => {
    const h = harness(); const raw = h.request('volunteer.availability.recurring.update', { intervals: [] });
    expect(JSON.parse(await h.invoke(raw)).ok).toBe(true);
    h.state().users[0]!.active = false;
    expect(JSON.parse(await h.invoke(raw)).error.code).toBe('UNAUTHORIZED');
    expect(h.commits()).toBe(1);
  });
  it('checks current roles before an otherwise valid replay', async () => {
    const h = harness(); const raw = h.request('volunteer.availability.recurring.update', { intervals: [] });
    expect(JSON.parse(await h.invoke(raw)).ok).toBe(true);
    h.state().users[0]!.roles = [];
    expect(JSON.parse(await h.invoke(raw)).error.code).toBe('FORBIDDEN');
    expect(h.commits()).toBe(1);
  });
  it('returns INTERNAL_ERROR for an authentication defect without leaking implementation details', async () => {
    const h = harness(); h.setAuthDefect();
    const response = await h.invoke(h.request('session.me'));
    expect(JSON.parse(response).error.code).toBe('INTERNAL_ERROR'); expect(response).not.toContain('private auth details');
  });
  it('keeps a successful mutation committed after an email service defect and never retries email on replay', async () => {
    const h = harness(); h.setEmailDefect(); const raw = h.request('volunteer.availability.recurring.update', { intervals: [] });
    const response = await h.invoke(raw);
    expect(JSON.parse(response).ok).toBe(true); expect(h.state().recurringAvailability).toEqual([]);
    expect(await h.invoke(raw)).toBe(response); expect(h.emails()).toBe(1); expect(h.commits()).toBe(1);
  });
  it.each([[], {}])('permits explicitly empty import availability %j without calling it a parse failure', async (availability) => {
    const h = harness();
    h.setHtml(`<script>${JSON.stringify({ participants: [{ id: 'p1', name: 'Volunteer', email: 'v@example.test', availability }] })}</script>`);
    const result = JSON.parse(await h.invoke(h.request('admin.import.whenIsGood.preview', {}, 'preview', 0, 'admin@example.test')));
    expect(result.ok).toBe(true); expect(result.data.import.status).toBe('staged');
    expect(result.data.import.stagedAvailability[0].intervals).toEqual([]);
  });
  it('treats a malformed nonempty import availability payload as parse failure instead of destructive empty availability', async () => {
    const h = harness(); const before = structuredClone(h.state().recurringAvailability);
    h.setHtml('<script>{"participants":[{"id":"p1","name":"Volunteer","email":"v@example.test","availability":[[1,"not-a-time","also-invalid"]]}]}</script>');
    const result = JSON.parse(await h.invoke(h.request('admin.import.whenIsGood.preview', {}, 'preview', 0, 'admin@example.test')));
    expect(result.ok).toBe(true); expect(result.data.import.status).toBe('failed');
    const promoted = JSON.parse(await h.invoke(h.request('admin.import.whenIsGood.promote', {}, 'promote', 1, 'admin@example.test')));
    expect(promoted.ok).toBe(false); expect(h.state().recurringAvailability).toEqual(before);
  });
});
