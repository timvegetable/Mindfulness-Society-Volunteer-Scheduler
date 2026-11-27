#!/usr/bin/env node
// Restore drill: imports a D1 export into a disposable local D1 database in a temporary
// directory, then prints SQLite integrity and foreign-key results and the row count of every
// table. D1 does not authorize PRAGMA integrity_check; quick_check is its permitted
// structural check. Prints table names and counts only, never rows or Wrangler's SQL diagnostics.
// The temporary database is deleted afterwards. Makes no network connection.
// Usage: node scripts/verify-d1-restore.mjs --file <private-export.sql>
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

class RestoreError extends Error {}
const quoted = name => `"${name.replaceAll('"', '""')}"`;

function restoreInto(workspace, file) {
  const config = join(workspace, 'wrangler.json');
  writeFileSync(config, JSON.stringify({ name: 'restore-drill', compatibility_date: '2026-10-04',
    d1_databases: [{ binding: 'DB', database_name: 'restore-drill', database_id: '00000000-0000-0000-0000-000000000000' }] }));
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_WRITE_LOGS: 'false', XDG_CONFIG_HOME: workspace };
  const wrangler = (args, stage) => {
    const run = spawnSync('npx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--config', config, ...args],
      { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
    if (run.status !== 0) {throw new RestoreError(`Restore failed: ${stage} exited with status ${run.status ?? 'unknown'}.`);}
    return run.stdout;
  };
  const query = sql => JSON.parse(wrangler(['--json', '--command', sql], 'check query')).map(statement => statement.results);

  wrangler(['--file', resolve(file), '--yes'], 'import');
  const [quickCheck, foreignKeys, tableRows] = query("PRAGMA quick_check; PRAGMA foreign_key_check; SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name");
  const tables = tableRows.map(row => row.name);
  if (!tables.length) {throw new RestoreError('Restore failed: the export restored no tables.');}
  const [[counts]] = query(`SELECT ${tables.map(name => `(SELECT COUNT(*) FROM ${quoted(name)}) AS ${quoted(name)}`).join(', ')}`);
  return { integrity: quickCheck.map(row => row.quick_check), violations: foreignKeys.length, counts };
}

/** Restores `file` into a throwaway local D1 database and returns its integrity results and row counts. */
function verifyRestore(file) {
  const workspace = mkdtempSync(join(tmpdir(), 'd1-restore-drill-'));
  try { return restoreInto(workspace, file); } finally { rmSync(workspace, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const index = process.argv.indexOf('--file');
  const file = index > 0 ? process.argv[index + 1] : undefined;
  if (!file) { console.error('Usage: node scripts/verify-d1-restore.mjs --file <private-export.sql>'); process.exit(2); }
  try {
    const { integrity, violations, counts } = verifyRestore(file);
    console.log(`quick_check: ${integrity.join('; ')}`);
    console.log(`foreign_key_check: ${violations} violation(s)`);
    for (const [name, count] of Object.entries(counts)) {console.log(`rows ${name}: ${count}`);}
    process.exit(integrity.length === 1 && integrity[0] === 'ok' && violations === 0 ? 0 : 1);
  } catch (error) {
    console.error(error instanceof RestoreError ? error.message : 'Restore failed: unexpected error.');
    process.exit(1);
  }
}
