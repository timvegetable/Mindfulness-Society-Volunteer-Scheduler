import { describe, expect, it } from 'vitest';
import worker from '../../src/worker';
import { executionContext } from '../helpers/execution';
import { appConfig } from '../../src/worker/runtime/live';
import type { Bindings } from '../../src/worker/runtime/live';

const env: Bindings = {
  DB: {
    prepare() { throw new Error('Unexpected D1 access in HTTP pre-auth test'); },
    batch() { throw new Error('Unexpected D1 access in HTTP pre-auth test'); },
    exec() { throw new Error('Unexpected D1 access in HTTP pre-auth test'); },
    withSession() { throw new Error('Unexpected D1 access in HTTP pre-auth test'); },
    dump() { throw new Error('Unexpected D1 access in HTTP pre-auth test'); },
  },
  SYNC_QUEUE: { send: async () => {} },
  SYNC_DEAD_LETTER_QUEUE: 'unused',
  DISPLAY_INCREMENT_MINUTES: '30',
  OPERATING_HOURS_START: '09:00',
  OPERATING_HOURS_END: '21:00',
  ADMIN_EMAILS: '',
  EMAIL_FROM: 'unused@example.test', APP_URL: 'https://scheduler.example.test',
  OAUTH_CLIENT_ID: 'public-client', TIME_ZONE: 'America/New_York', EMAIL_API_KEY: 'never-expose',
  ASSETS: { fetch: async () => new Response('static asset'), connect() { throw new Error('Unused socket'); } },
};

describe('Worker HTTP boundary', () => {
  it('exposes only the public client configuration', async () => {
    const response = await worker.fetch(new Request('http://local/client-config'), env, executionContext());
    expect(await response.json()).toEqual({ oauthClientId: 'public-client', timeZone: 'America/New_York' });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
  it('serves the client through the static assets binding', async () => {
    expect(await (await worker.fetch(new Request('http://local/schedule'), env, executionContext())).text()).toBe('static asset');
  });
  it('rejects GET on the mutation-capable endpoint', async () => {
    const response = await worker.fetch(new Request('http://local/api'), env, executionContext());
    expect(response.status).toBe(405);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
  });
  it('rejects wrong content type, malformed and oversized JSON before authentication', async () => {
    for (const [body, type, status] of [['{}', 'text/plain', 415], ['{', 'application/json', 400], [JSON.stringify('x'.repeat(65_536)), 'application/json', 400]] as const) {
      const response = await worker.fetch(new Request('http://local/api', { method: 'POST', headers: { 'Content-Type': type }, body }), env, executionContext());
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
    }
  });
});

describe('scheduling cutover setting', () => {
  it('defaults to 2027-01-01, accepts a configured date and rejects a malformed one', () => {
    expect(appConfig(env).scheduleCutoverDate).toBe('2027-01-01');
    expect(appConfig({ ...env, SCHEDULE_CUTOVER_DATE: '2099-01-01' }).scheduleCutoverDate).toBe('2099-01-01');
    expect(() => appConfig({ ...env, SCHEDULE_CUTOVER_DATE: '2027-13-01' })).toThrow(RangeError);
  });
});
