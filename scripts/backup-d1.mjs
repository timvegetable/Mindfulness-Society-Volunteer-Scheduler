#!/usr/bin/env node
// Weekly production backup: exports the D1 database and stores it in a private R2 bucket,
// keeping the newest RETAINED_EXPORTS exports. The export stays in memory; it is never
// written to disk or printed. Logs carry only stage names, sizes, object keys and HTTP/API
// error codes, never database contents, signed URLs or credentials.
// Usage: CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… D1_DATABASE_ID=… R2_BUCKET=… node scripts/backup-d1.mjs
import { resolve } from 'node:path';

const EXPORT_PREFIX = 'd1-exports/';
const RETAINED_EXPORTS = 12;
const EXPORT_KEY = /^d1-exports\/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.sql$/;
const MAX_EXPORT_POLLS = 100;
const REQUIRED = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'D1_DATABASE_ID', 'R2_BUCKET'];

class BackupError extends Error {}

/** Describes a failed Cloudflare API response by status and numeric error codes only. */
async function failure(stage, response) {
  let codes = [];
  try { codes = ((await response.json()).errors ?? []).map(error => error.code).filter(Number.isInteger); } catch { /* body withheld */ }
  return new BackupError(`${stage} failed: HTTP ${response.status}${codes.length ? `, Cloudflare error ${codes.join(', ')}` : ''}.`);
}

async function request(stage, url, init) {
  let response;
  try { response = await fetch(url, init); } catch { throw new BackupError(`${stage} failed: network error.`); }
  if (!response.ok) {throw await failure(stage, response);}
  return response;
}

async function exportDatabase(api, headers, databaseId) {
  let bookmark;
  for (let poll = 0; poll < MAX_EXPORT_POLLS; poll += 1) {
    const response = await request('D1 export', `${api}/d1/database/${databaseId}/export`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ output_format: 'polling', dump_options: {}, current_bookmark: bookmark }),
    });
    const { result } = await response.json();
    if (result?.status === 'complete') {
      const signedUrl = result.result?.signed_url;
      if (typeof signedUrl !== 'string') {throw new BackupError('D1 export failed: no download link returned.');}
      const download = await request('Export download', signedUrl);
      const sql = new Uint8Array(await download.arrayBuffer());
      if (!/CREATE TABLE/i.test(new TextDecoder().decode(sql))) {throw new BackupError('Export download failed: the export contains no tables.');}
      return sql;
    }
    if (result?.status === 'error' || result?.success === false) {throw new BackupError('D1 export failed: Cloudflare reported an export error.');}
    bookmark = result?.at_bookmark;
  }
  throw new BackupError(`D1 export failed: not complete after ${MAX_EXPORT_POLLS} polls.`);
}

async function listExports(objects, headers) {
  const keys = [];
  let cursor;
  do {
    const query = new URLSearchParams({ prefix: EXPORT_PREFIX, per_page: '1000' });
    if (cursor) {query.set('cursor', cursor);}
    const body = await (await request('R2 list', `${objects}?${query}`, { headers })).json();
    keys.push(...(body.result ?? []).map(object => object.key));
    cursor = body.result_info?.is_truncated ? body.result_info.cursor : undefined;
  } while (cursor);
  return keys.filter(key => EXPORT_KEY.test(key)).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/** Exports the database, uploads one timestamped object, then deletes all but the newest exports. */
export async function runBackup(env) {
  const missing = REQUIRED.filter(name => !env[name]);
  if (missing.length) {throw new BackupError(`Missing configuration: ${missing.join(', ')}.`);}
  const api = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}`;
  const objects = `${api}/r2/buckets/${env.R2_BUCKET}/objects`;
  const headers = { authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` };

  const sql = await exportDatabase(api, headers, env.D1_DATABASE_ID);
  console.log(`Export complete: ${sql.byteLength} bytes.`);

  const key = `${EXPORT_PREFIX}${new Date().toISOString().replace(/\.\d{3}Z$/, 'Z').replaceAll(':', '-')}.sql`;
  await request('R2 upload', `${objects}/${key}`, { method: 'PUT', headers: { ...headers, 'content-type': 'application/sql' }, body: sql });
  console.log(`Uploaded ${key}.`);

  const stored = await listExports(objects, headers);
  if (!stored.includes(key)) {throw new BackupError('R2 list failed: the new export is not listed; nothing was pruned.');}
  const expired = stored.slice(0, Math.max(0, stored.length - RETAINED_EXPORTS));
  for (const old of expired) {await request('R2 prune', `${objects}/${old}`, { method: 'DELETE', headers });}
  console.log(`Retained ${stored.length - expired.length} export(s); deleted ${expired.length}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try { await runBackup(process.env); } catch (error) {
    console.error(error instanceof BackupError ? error.message : 'Backup failed: unexpected error.');
    process.exit(1);
  }
}
