import { describe, expect, it } from 'vitest';
import { compareToDeployed } from '../../scripts/check-production-config.mjs';

const deployed = {
  bindings: [
    { type: 'plain_text', name: 'ADMIN_EMAILS', text: 'admin@example.test' },
    { type: 'plain_text', name: 'TIME_ZONE', text: 'America/New_York' },
    { type: 'secret_text', name: 'CALENDAR_TOKEN_KEY' },
    { type: 'd1', name: 'DB', id: 'db-1' },
    { type: 'queue', name: 'SYNC_QUEUE', queue_name: 'sync' },
    { type: 'service', name: 'SCHEDULE_READER', service: 'reader' },
  ],
  script_runtime: { compatibility_date: '2026-10-04', assets: { raw_run_worker_first: ['/api', '/calendar/*'] } },
};
const config = {
  compatibility_date: '2026-10-04',
  vars: { ADMIN_EMAILS: 'admin@example.test', TIME_ZONE: 'America/New_York' },
  d1_databases: [{ binding: 'DB', database_id: 'db-1' }],
  queues: { producers: [{ binding: 'SYNC_QUEUE', queue: 'sync' }] },
  services: [{ binding: 'SCHEDULE_READER', service: 'reader' }],
  assets: { run_worker_first: ['/api', '/calendar/*'] },
};

describe('production config preflight', () => {
  it('accepts a config that matches the deployed version', () => {
    expect(compareToDeployed(config, deployed)).toEqual([]);
  });

  it('names every drifted setting without printing values', () => {
    const drifted = {
      ...config,
      vars: { ADMIN_EMAILS: 'old@example.test', EXTRA: 'x' },
      d1_databases: [{ binding: 'DB', database_id: 'db-2' }],
      queues: {},
      services: [],
      assets: { run_worker_first: ['/api'] },
      compatibility_date: '2026-01-01',
    };
    const problems = compareToDeployed(drifted, deployed);
    expect(problems).toEqual([
      'compatibility_date differs',
      'vars.ADMIN_EMAILS differs',
      'vars.TIME_ZONE is deployed but missing from the config',
      'vars.EXTRA is in the config but not deployed',
      'd1 DB differs',
      'queue SYNC_QUEUE differs',
      'service SCHEDULE_READER differs',
      'assets.run_worker_first differs',
    ]);
    expect(problems.join(' ')).not.toContain('old@example.test');
  });
});
