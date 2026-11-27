import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const workflow = readFileSync(new URL('../../.github/workflows/backup-d1.yml', import.meta.url), 'utf8');
const steps = workflow.split(/\n\s+- name: /).slice(1);

describe('weekly D1 backup workflow', () => {
  it('runs weekly and on manual dispatch', () => {
    expect(workflow).toMatch(/\non:\n {2}schedule:\n {4}- cron: "\d+ \d+ \* \* [0-6]"\n {2}workflow_dispatch:\n/);
  });

  it('never prints, uploads as an artifact, or caches the export', () => {
    expect(workflow).not.toMatch(/upload-artifact|actions\/cache|\bcache:|set -x|ACTIONS_STEP_DEBUG|::debug::/);
    const commands = [...workflow.matchAll(/\n\s+run: (.+)/g)].map(match => match[1]);
    expect(commands).toEqual(['node scripts/backup-d1.mjs']);
    const actions = [...workflow.matchAll(/uses: ([^@\s]+)@[0-9a-f]{40}/g)].map(match => match[1]);
    expect(actions).toEqual(['actions/checkout', 'actions/setup-node']);
    expect(workflow.match(/uses: /g)).toHaveLength(actions.length);
  });

  it('limits secrets and repository access to the backup step', () => {
    expect(workflow).toMatch(/\npermissions:\n {2}contents: read\n/);
    expect(workflow).toContain('persist-credentials: false');
    const withSecrets = steps.filter(step => step.includes('secrets.'));
    expect(withSecrets).toHaveLength(1);
    expect(withSecrets[0]).toContain('run: node scripts/backup-d1.mjs');
    expect(workflow.slice(0, workflow.indexOf('steps:'))).not.toContain('secrets.');
  });

  it('does not cancel a backup in progress', () => {
    expect(workflow).toMatch(/concurrency:\n {2}group: [^\n]+\n {2}cancel-in-progress: false/);
  });
});
