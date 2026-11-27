import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';

let workspace: string;
let sourceCounts: Record<string, number>;
let restored: SpawnSyncReturns<string>;
let broken: SpawnSyncReturns<string>;

function run(command: string, args: Array<string>, env: NodeJS.ProcessEnv) {
  const result = spawnSync(command, args, { encoding: 'utf8', env, maxBuffer: 16 * 1024 * 1024 });
  if (result.error) {throw result.error;}
  return result;
}

// Builds a disposable "production" database from synthetic data, exports it the way D1 does,
// then runs the documented restore check on that export and on a broken one.
beforeAll(() => {
  workspace = mkdtempSync(join(tmpdir(), 'd1-restore-source-'));
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_WRITE_LOGS: 'false', XDG_CONFIG_HOME: workspace };
  const config = join(workspace, 'wrangler.json');
  writeFileSync(config, JSON.stringify({ name: 'restore-source', compatibility_date: '2026-10-04',
    d1_databases: [{ binding: 'DB', database_name: 'restore-source', database_id: '00000000-0000-0000-0000-000000000000' }] }));
  const wrangler = (args: Array<string>) => {
    const result = run('npx', ['wrangler', 'd1', ...args, '--config', config], env);
    if (result.status !== 0) {throw new Error(`wrangler d1 ${args[0]} failed: ${result.stderr}`);}
    return result.stdout;
  };
  const source = join(workspace, 'source.sql');
  writeFileSync(source, `${readFileSync('schema.sql', 'utf8')}\n${readFileSync('test/fixtures/seed.sql', 'utf8')}`);
  wrangler(['execute', 'DB', '--local', '--file', source, '--yes']);
  const exported = join(workspace, 'export.sql');
  wrangler(['export', 'DB', '--local', '--output', exported]);
  const query = (sql: string) => (JSON.parse(wrangler(['execute', 'DB', '--local', '--json', '--command', sql])) as Array<{ results: Array<Record<string, unknown>> }>)[0]!.results;
  const tables = query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'").map(row => String(row.name));
  const [row] = query(`SELECT ${tables.map(name => `(SELECT COUNT(*) FROM "${name}") AS "${name}"`).join(', ')}`);
  sourceCounts = Object.fromEntries(Object.entries(row!).map(([name, count]) => [name, Number(count)]));

  restored = run(process.execPath, [resolve('scripts/verify-d1-restore.mjs'), '--file', exported], env);
  const brokenFile = join(workspace, 'broken.sql');
  writeFileSync(brokenFile, 'CREATE TABLE half (id TEXT PRIMARY KEY);\nINSERT INTO missing_table VALUES (1);\n');
  broken = run(process.execPath, [resolve('scripts/verify-d1-restore.mjs'), '--file', brokenFile], env);
}, 120_000);

afterAll(() => { rmSync(workspace, { recursive: true, force: true }); });

it('restores an export into a disposable local database and reports integrity and every table\'s row count', () => {
  expect(sourceCounts.centers).toBe(3);
  expect(sourceCounts.volunteers).toBe(5);
  expect(restored.status, restored.stderr).toBe(0);
  const lines = restored.stdout.trim().split('\n');
  expect(lines).toContain('quick_check: ok');
  expect(lines).toContain('foreign_key_check: 0 violation(s)');
  const counts = Object.fromEntries(lines.filter(line => line.startsWith('rows ')).map(line => {
    const [, name, count] = /^rows (\S+): (\d+)$/.exec(line)!;
    return [name, Number(count)];
  }));
  expect(counts).toEqual(sourceCounts);
  expect(restored.stdout).not.toMatch(/@example\.test|Example/);
});

it('fails visibly when the export cannot be restored', () => {
  expect(broken.status).toBe(1);
  expect(broken.stderr.trim()).toBe('Restore failed: import exited with status 1.');
});
