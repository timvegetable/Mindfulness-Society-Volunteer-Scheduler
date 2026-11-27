import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { resolve } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { runBackup } from '../../scripts/backup-d1.mjs';

const env = {
  CLOUDFLARE_API_TOKEN: 'synthetic-token-value',
  CLOUDFLARE_ACCOUNT_ID: 'account-1',
  D1_DATABASE_ID: 'database-1',
  R2_BUCKET: 'backups',
};
const api = 'https://api.cloudflare.com/client/v4/accounts/account-1';
const signedUrl = 'https://exports.example.invalid/signed?X-Amz-Signature=synthetic-signature';
const exportSql = "PRAGMA defer_foreign_keys=TRUE;\nCREATE TABLE volunteers (id TEXT PRIMARY KEY, email TEXT);\nINSERT INTO volunteers VALUES('v1','private-volunteer@example.invalid');\n";

interface FakeOptions { stored?: Array<string>; exportStatus?: 'complete' | 'error'; exportHttpStatus?: number; download?: string; downloadStatus?: number; putStatus?: number }

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** In-memory stand-in for the Cloudflare D1 export and R2 object REST endpoints. */
function fakeCloudflare(options: FakeOptions = {}) {
  const objects = new Set(options.stored ?? []);
  const calls: Array<{ method: string; url: string; authorization: string | null }> = [];
  let polls = 0;
  const fetch = async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({ method, url, authorization: new Headers(init.headers).get('authorization') });
    if (url === signedUrl) {return new Response(options.download ?? exportSql, { status: options.downloadStatus ?? 200 });}
    if (url === `${api}/d1/database/database-1/export` && method === 'POST') {
      if (options.exportHttpStatus) {return json({ success: false, errors: [{ code: 7403, message: 'not authorized' }], messages: [] }, options.exportHttpStatus);}
      const body = JSON.parse(String(init.body)) as { current_bookmark?: string };
      polls += 1;
      if (polls === 1) {
        expect(body.current_bookmark).toBeUndefined();
        return json({ success: true, result: { success: true, status: 'active', at_bookmark: 'bookmark-1', messages: ['Uploaded part 1'] } });
      }
      expect(body.current_bookmark).toBe('bookmark-1');
      if (options.exportStatus === 'error') {return json({ success: true, result: { success: true, status: 'error', error: 'export failed', messages: [] } });}
      return json({ success: true, result: { success: true, status: 'complete', at_bookmark: 'bookmark-2', messages: [], result: { filename: 'x.sql', signed_url: signedUrl } } });
    }
    const objectsPath = `${api}/r2/buckets/backups/objects`;
    if (url.startsWith(`${objectsPath}?`) && method === 'GET') {
      const query = new URL(url).searchParams;
      const keys = [...objects].filter(key => key.startsWith(query.get('prefix') ?? '')).sort();
      const start = Number(query.get('cursor') ?? 0), size = 5;
      const page = keys.slice(start, start + size);
      const truncated = start + size < keys.length;
      return json({ success: true, result: page.map(key => ({ key, size: 1 })), result_info: { is_truncated: truncated, cursor: truncated ? String(start + size) : '' } });
    }
    if (url.startsWith(`${objectsPath}/`)) {
      const key = url.slice(objectsPath.length + 1);
      if (method === 'PUT') {
        if (options.putStatus) {return json({ success: false, errors: [{ code: 10_000, message: 'denied' }] }, options.putStatus);}
        objects.add(key); return json({ success: true, result: { key } });
      }
      if (method === 'DELETE') { objects.delete(key); return json({ success: true, result: { key } }); }
    }
    return json({ success: false, errors: [{ code: 404, message: `unexpected ${method} ${url}` }] }, 404);
  };
  vi.stubGlobal('fetch', fetch);
  return { objects, calls };
}

const weekly = (count: number) => Array.from({ length: count }, (_, index) =>
  `d1-exports/2026-${String(1 + Math.floor(index / 4)).padStart(2, '0')}-${String(1 + (index % 4) * 7).padStart(2, '0')}T08-17-00Z.sql`);

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('weekly D1 backup', () => {
  let run: SpawnSyncReturns<string>;
  beforeAll(() => {
    run = spawnSync(process.execPath, [resolve('scripts/backup-d1.mjs')], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
  });

  it('uploads one timestamped export and prunes the bucket to the newest 12', async () => {
    const existing = weekly(14);
    const cloudflare = fakeCloudflare({ stored: [...existing, 'notes/keep-me.txt'] });

    await runBackup(env);

    const uploads = cloudflare.calls.filter(call => call.method === 'PUT');
    expect(uploads).toHaveLength(1);
    const uploaded = uploads[0]!.url.split('/objects/')[1]!;
    expect(uploaded).toMatch(/^d1-exports\/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.sql$/);
    const kept = [...cloudflare.objects].filter(key => key.startsWith('d1-exports/')).sort();
    expect(kept).toHaveLength(12);
    expect(kept).toContain(uploaded);
    expect(kept).toEqual([...existing.slice(-11), uploaded].sort());
    expect(cloudflare.objects.has('notes/keep-me.txt')).toBe(true);
  });

  it.each([
    ['the export request is refused', { exportHttpStatus: 403 }, /D1 export failed: HTTP 403, Cloudflare error 7403/],
    ['the export job reports an error', { exportStatus: 'error' as const }, /D1 export failed/],
    ['the download is refused', { downloadStatus: 403 }, /Export download failed: HTTP 403/],
    ['the download is empty', { download: '' }, /Export download failed/],
  ])('uploads and prunes nothing when %s', async (_case, options, message) => {
    const existing = weekly(14);
    const cloudflare = fakeCloudflare({ ...options, stored: existing });

    await expect(runBackup(env)).rejects.toThrow(message);

    expect(cloudflare.calls.filter(call => call.method === 'PUT' || call.method === 'DELETE')).toEqual([]);
    expect([...cloudflare.objects].sort()).toEqual(existing);
  });

  it('prunes nothing when the upload fails', async () => {
    const existing = weekly(14);
    const cloudflare = fakeCloudflare({ stored: existing, putStatus: 403 });

    await expect(runBackup(env)).rejects.toThrow(/R2 upload failed: HTTP 403/);

    expect(cloudflare.calls.filter(call => call.method === 'DELETE')).toEqual([]);
    expect([...cloudflare.objects].sort()).toEqual(existing);
  });

  it('exits non-zero with a visible reason when run without configuration', () => {
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('Missing configuration: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, D1_DATABASE_ID, R2_BUCKET.');
  });

  it('keeps database contents, signed links and credentials out of logs and errors', async () => {
    const output: Array<string> = [];
    const consoles = (['log', 'error', 'info', 'warn'] as const).map(method => vi.spyOn(console, method));

    const cloudflare = fakeCloudflare({ stored: weekly(3) });
    await runBackup(env);
    for (const options of [{ exportHttpStatus: 403 }, { downloadStatus: 500 }, { putStatus: 403 }]) {
      fakeCloudflare(options);
      await runBackup(env).catch((error: unknown) => { output.push(String(error)); });
    }

    for (const spy of consoles) {output.push(...spy.mock.calls.map(args => args.map(String).join(' ')));}
    const logs = output.join('\n');
    expect(logs).toMatch(/Export complete: \d+ bytes\./);
    for (const secret of [env.CLOUDFLARE_API_TOKEN, 'synthetic-signature', signedUrl, 'private-volunteer@example.invalid', 'INSERT INTO', 'not authorized', 'denied']) {
      expect(logs).not.toContain(secret);
    }
    const download = cloudflare.calls.find(call => call.url === signedUrl);
    expect(download?.authorization).toBeNull();
  });
});

