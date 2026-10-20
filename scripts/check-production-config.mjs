#!/usr/bin/env node
// Read-only preflight: compares a private production Wrangler config with the
// version currently serving traffic. Prints setting names only, never values.
// Usage: node scripts/check-production-config.mjs --config <private-config.json> [--name <worker>]
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const same = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
const byBinding = (rows = []) => new Map(rows.map(row => [row.binding, row]));

/** Returns one message per setting that differs between `config` and the deployed version's resources. */
export function compareToDeployed(config, deployed) {
  const problems = [];
  const bindings = deployed.bindings ?? [];
  if (config.compatibility_date !== deployed.script_runtime?.compatibility_date) problems.push('compatibility_date differs');
  const deployedVars = new Map(bindings.filter(row => row.type === 'plain_text').map(row => [row.name, row.text]));
  const vars = config.vars ?? {};
  for (const [name, text] of deployedVars) {
    if (!(name in vars)) problems.push(`vars.${name} is deployed but missing from the config`);
    else if (String(vars[name]) !== text) problems.push(`vars.${name} differs`);
  }
  for (const name of Object.keys(vars)) if (!deployedVars.has(name)) problems.push(`vars.${name} is in the config but not deployed`);
  const d1 = byBinding(config.d1_databases), queues = byBinding(config.queues?.producers), services = byBinding(config.services);
  for (const row of bindings) {
    if (row.type === 'd1' && d1.get(row.name)?.database_id !== row.id) problems.push(`d1 ${row.name} differs`);
    if (row.type === 'queue' && queues.get(row.name)?.queue !== row.queue_name) problems.push(`queue ${row.name} differs`);
    if (row.type === 'service' && services.get(row.name)?.service !== row.service) problems.push(`service ${row.name} differs`);
  }
  const routes = deployed.script_runtime?.assets?.raw_run_worker_first;
  if (routes && !same(config.assets?.run_worker_first, routes)) problems.push('assets.run_worker_first differs');
  return problems;
}

function wrangler(args) {
  const run = spawnSync('npx', ['wrangler', ...args, '--json'], { encoding: 'utf8',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_WRITE_LOGS: 'false' } });
  if (run.status !== 0) throw new Error(`wrangler ${args[0]} ${args[1]} failed; run \`npx wrangler login\` if access was refused.`);
  return JSON.parse(run.stdout);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const option = flag => { const index = process.argv.indexOf(flag); return index > 0 ? process.argv[index + 1] : undefined; };
  const configPath = option('--config');
  if (!configPath) { console.error('Usage: node scripts/check-production-config.mjs --config <private-config.json> [--name <worker>]'); process.exit(2); }
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const name = option('--name') ?? config.name;
  try {
    const versions = wrangler(['deployments', 'status', '--name', name]).versions;
    if (versions.length !== 1) throw new Error(`${name} is split across ${versions.length} versions; compare each before deploying.`);
    const version = wrangler(['versions', 'view', versions[0].version_id, '--name', name]);
    const problems = compareToDeployed(config, version.resources);
    for (const problem of problems) console.error(problem);
    console.log(problems.length ? `${name}: ${problems.length} setting(s) differ from version ${versions[0].version_id}.` : `${name}: config matches version ${versions[0].version_id}.`);
    process.exit(problems.length ? 1 : 0);
  } catch (error) { console.error(error.message); process.exit(1); }
}
