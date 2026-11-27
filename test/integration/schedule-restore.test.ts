import { afterEach, describe, expect, it } from 'vitest';
import { createApplication, success } from '../helpers/application';
import type { Application } from '../helpers/application';
import { publishProposal, restoreRevision, reviewedRestore } from '../helpers/schedule';

const apps: Array<Application> = [];
async function application(options: Parameters<typeof createApplication>[0] = {}) {
  const app = await createApplication({ config: { scheduleCutoverDate: '2026-10-01' }, ...options }); apps.push(app); return app;
}
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.dispose())); });
const pair = (sessionId: string, volunteerId: string) => ({ sessionId, volunteerId });
const pairs = (rows: ReadonlyArray<{ sessionId: string; volunteerId: string }>) => rows.map(({ sessionId, volunteerId }) => pair(sessionId, volunteerId));

/**
 * Today is Sunday 2026-10-04 and every session is after the cutover. Monday's session is within the 14 days the
 * rules keep; the two Mondays in November are not. Revision 1 has Alex on the first and Blair on the second,
 * revision 2 swaps them (Alex keeps Monday's session in both).
 */
async function twoRevisions(app: Application) {
  await app.db.batch([['far-1', '2026-11-02'], ['far-2', '2026-11-09']].map(([id, date]) => app.db.prepare(`INSERT INTO sessions (id,kind,center_id,title,date,start_time,end_time,time_zone,required_staff_count,status)
    VALUES (?,'center','center-1','North mindfulness',?,'10:00','11:00','America/New_York',1,'locked')`).bind(id, date)));
  success(await publishProposal(app, { assignments: [pair('session-1', 'volunteer-1'), pair('far-1', 'volunteer-1'), pair('far-2', 'volunteer-2')] }));
  success(await publishProposal(app, { assignments: [pair('session-1', 'volunteer-1'), pair('far-1', 'volunteer-2'), pair('far-2', 'volunteer-1')], actor: 'multi' }));
}
const rowsOf = async (app: Application, revision: number) => {
  const state = await app.read();
  return { run: state.schedulingRuns.find(run => run.outputRevision === revision), assignments: state.assignments.filter(row => row.scheduleRevision === revision),
    backups: state.backups.filter(row => row.scheduleRevision === revision) };
};
const current = async (app: Application) => {
  const state = await app.read();
  return pairs((await rowsOf(app, Math.max(...state.schedulingRuns.map(run => run.outputRevision)))).assignments);
};

describe('previewing a restore', () => {
  it('shows what would change against the published schedule without writing anything', async () => {
    const app = await application(); await twoRevisions(app);
    const before = await app.read();
    const preview = success(await app.request('admin.schedule.restore.preview', { outputRevision: 1 }));
    expect(await app.read()).toEqual(before);
    expect(preview).toMatchObject({ outputRevision: 1, publishedRevision: 2, schedulingInputRevision: 0, dropped: [], kept: [], shortfalls: [],
      added: [pair('far-1', 'volunteer-1'), pair('far-2', 'volunteer-2')], removed: [pair('far-1', 'volunteer-2'), pair('far-2', 'volunteer-1')] });
    expect(preview.sessions.map(session => session.id)).toEqual(['far-1', 'far-2']);
    expect(preview.volunteers.map(volunteer => volunteer.id)).toEqual(['volunteer-1', 'volunteer-2']);
  });
  it('lists what the restore would drop, with the reason, and the shortfall that leaves', async () => {
    const app = await application(); await twoRevisions(app);
    await app.db.prepare("INSERT INTO availability_exceptions (id,volunteer_id,date,kind,start_time,end_time,time_zone) VALUES ('away','volunteer-1','2026-11-02','unavailable','10:00','11:00','America/New_York')").run();
    const preview = success(await app.request('admin.schedule.restore.preview', { outputRevision: 1 }));
    expect(preview.dropped).toEqual([{ sessionId: 'far-1', volunteerId: 'volunteer-1', reasons: ['unavailable'] }]);
    expect(preview.added).toEqual([pair('far-2', 'volunteer-2')]);
    expect(preview.shortfalls).toEqual([{ sessionId: 'far-1', required: 1, assigned: 0, missing: 1, reasons: { available: 1, counts: { unassigned: 1 } } }]);
  });
  it('rejects the revision that is already published and one that does not exist', async () => {
    const app = await application(); await twoRevisions(app);
    expect(await app.request('admin.schedule.restore.preview', { outputRevision: 2 })).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
    expect(await app.request('admin.schedule.restore.preview', { outputRevision: 9 })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});

describe('restoring an earlier revision', () => {
  it('publishes its assignments as a new revision for the restoring administrator and leaves earlier revisions untouched', async () => {
    const app = await application(); await twoRevisions(app);
    const earlier = [await rowsOf(app, 1), await rowsOf(app, 2)];
    const restored = success(await restoreRevision(app, 1, 'multi'));
    expect(restored.run).toMatchObject({ outputRevision: 3, publishedBy: 'user-multi', status: 'completed', completedAt: '2026-10-04T12:00:00.000Z', shortfalls: [] });
    expect(pairs(restored.assignments)).toEqual(await current(app));
    expect(pairs((await rowsOf(app, 3)).assignments)).toEqual([pair('session-1', 'volunteer-1'), pair('far-1', 'volunteer-1'), pair('far-2', 'volunteer-2')]);
    expect((await rowsOf(app, 3)).backups.map(({ sessionId, volunteerId, position }) => ({ sessionId, volunteerId, position }))).toEqual([
      { sessionId: 'session-1', volunteerId: 'volunteer-2', position: 1 }, { sessionId: 'far-1', volunteerId: 'volunteer-2', position: 1 }, { sessionId: 'far-2', volunteerId: 'volunteer-1', position: 1 }]);
    expect([await rowsOf(app, 1), await rowsOf(app, 2)]).toEqual(earlier);
  });
  it('can restore the first revision again after later restores', async () => {
    const app = await application(); await twoRevisions(app);
    success(await restoreRevision(app, 1)); success(await restoreRevision(app, 2));
    expect(await current(app)).toEqual([pair('session-1', 'volunteer-1'), pair('far-1', 'volunteer-2'), pair('far-2', 'volunteer-1')]);
    expect((await app.read()).schedulingRuns.map(run => run.outputRevision).sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  });
  it('leaves out sessions that have started, without complaint', async () => {
    const app = await application(); await twoRevisions(app);
    app.setNow('2026-10-05T15:00:00.000Z');
    const preview = success(await app.request('admin.schedule.restore.preview', { outputRevision: 1 }));
    expect(preview.dropped).toEqual([{ sessionId: 'session-1', volunteerId: 'volunteer-1', reasons: ['started'] }]);
    const restored = success(await restoreRevision(app, 1));
    expect(pairs(restored.assignments)).toEqual([pair('far-1', 'volunteer-1'), pair('far-2', 'volunteer-2')]);
    expect(restored.run!.shortfalls).toEqual([]);
  });
  it.each([
    ['is no longer available', "INSERT INTO availability_exceptions (id,volunteer_id,date,kind,start_time,end_time,time_zone) VALUES ('away','volunteer-1','2026-11-02','unavailable','10:00','11:00','America/New_York')",
      [pair('session-1', 'volunteer-1'), pair('far-2', 'volunteer-2')], [{ sessionId: 'far-1', required: 1, assigned: 0, missing: 1, reasons: { available: 1, counts: { unassigned: 1 } } }]],
    ['is no longer eligible', "UPDATE volunteers SET interview_status='incomplete' WHERE id='volunteer-1'",
      [pair('far-2', 'volunteer-2')], [{ sessionId: 'session-1', required: 1, assigned: 0, missing: 1, reasons: { available: 1, counts: { unassigned: 1 } } }, { sessionId: 'far-1', required: 1, assigned: 0, missing: 1, reasons: { available: 1, counts: { unassigned: 1 } } }]],
  ])('drops an assignment whose volunteer %s, leaving the session short', async (_name, change, expected, shortfalls) => {
    const app = await application(); await twoRevisions(app);
    await app.db.prepare(change).run();
    const restored = success(await restoreRevision(app, 1));
    expect(pairs(restored.assignments)).toEqual(expected);
    expect(restored.run!.shortfalls).toEqual(shortfalls);
  });
  it('drops an assignment that now breaks a scheduling rule alongside another restored assignment', async () => {
    const app = await application(); await twoRevisions(app);
    success(await publishProposal(app, { assignments: [pair('session-1', 'volunteer-1'), pair('far-1', 'volunteer-1'), pair('far-2', 'volunteer-1')] }));
    success(await publishProposal(app, { assignments: [pair('session-1', 'volunteer-1'), pair('far-1', 'volunteer-2'), pair('far-2', 'volunteer-2')] }));
    // Revision 3 has Alex on both Mondays; far-2 has since moved to overlap far-1.
    await app.db.prepare("UPDATE sessions SET date='2026-11-02', start_time='10:30', end_time='11:30', center_id='center-2' WHERE id='far-2'").run();
    const preview = success(await app.request('admin.schedule.restore.preview', { outputRevision: 3 }));
    expect(preview.dropped).toEqual([{ sessionId: 'far-2', volunteerId: 'volunteer-1', reasons: ['overlap'] }]);
    const restored = success(await restoreRevision(app, 3));
    expect(pairs(restored.assignments)).toEqual([pair('session-1', 'volunteer-1'), pair('far-1', 'volunteer-1')]);
    expect(restored.run!.shortfalls).toEqual([{ sessionId: 'far-2', required: 1, assigned: 0, missing: 1, reasons: { available: 2, counts: { 'covering-elsewhere': 1, unassigned: 1 } } }]);
  });
  it('replaces a frozen assignment with the restored one, because a restore overrides the freeze', async () => {
    const app = await application();
    success(await publishProposal(app, { assignments: [pair('session-1', 'volunteer-1')] }));
    success(await publishProposal(app, { assignments: [pair('session-1', 'volunteer-1')] }));
    await app.db.prepare("UPDATE assignments SET volunteer_id='volunteer-2' WHERE schedule_revision=1").run();
    const preview = success(await app.request('admin.schedule.restore.preview', { outputRevision: 1 }));
    expect(preview).toMatchObject({ kept: [], dropped: [], added: [pair('session-1', 'volunteer-2')], removed: [pair('session-1', 'volunteer-1')] });
    expect(pairs(success(await restoreRevision(app, 1)).assignments)).toEqual([pair('session-1', 'volunteer-2')]);
  });
  it('still drops a restored assignment another rule rules out, leaving the frozen session short', async () => {
    const app = await application(); await twoRevisions(app);
    await app.db.prepare("INSERT INTO availability_exceptions (id,volunteer_id,date,kind,start_time,end_time,time_zone) VALUES ('away','volunteer-1','2026-10-05','unavailable','10:00','11:00','America/New_York')").run();
    await app.db.prepare("UPDATE assignments SET volunteer_id='volunteer-1' WHERE schedule_revision=1 AND session_id='session-1'").run();
    await app.db.prepare("UPDATE assignments SET volunteer_id='volunteer-2' WHERE schedule_revision=2 AND session_id='session-1'").run();
    const preview = success(await app.request('admin.schedule.restore.preview', { outputRevision: 1 }));
    expect(preview.dropped).toEqual([{ sessionId: 'session-1', volunteerId: 'volunteer-1', reasons: ['unavailable'] }]);
    expect(preview.shortfalls.map(row => row.sessionId)).toEqual(['session-1']);
    expect(pairs(success(await restoreRevision(app, 1)).assignments)).toEqual([pair('far-1', 'volunteer-1'), pair('far-2', 'volunteer-2')]);
  });
  it('does not list a session imported since publication as having fewer volunteers when its staffing is unchanged', async () => {
    const app = await application(); await twoRevisions(app);
    await app.db.prepare(`INSERT INTO sessions (id,kind,center_id,title,date,start_time,end_time,time_zone,required_staff_count,status)
      VALUES ('imported','center','center-1','North mindfulness','2026-11-16','10:00','11:00','America/New_York',1,'locked')`).run();
    expect(success(await app.request('admin.schedule.restore.preview', { outputRevision: 1 })).shortfalls).toEqual([]);
  });
  it('rejects the confirmation, saving nothing, when the plan it would publish differs from the one reviewed', async () => {
    const app = await application(); await twoRevisions(app);
    const reviewed = await reviewedRestore(app, 1);
    // Monday's session starts after the review without any scheduling input changing, so the plan now leaves its assignment out.
    app.setNow('2026-10-05T15:00:00.000Z');
    const before = await app.read();
    expect(await app.request('admin.schedule.restore', reviewed)).toMatchObject({ ok: false, error: { code: 'STALE_REVISION', message: expect.stringContaining('Preview') } });
    expect(await app.read()).toEqual(before);
    expect(pairs(success(await restoreRevision(app, 1)).assignments)).toEqual([pair('far-1', 'volunteer-1'), pair('far-2', 'volunteer-2')]);
  });
  it('rejects a confirmation whose plan fingerprint was not issued by a preview', async () => {
    const app = await application(); await twoRevisions(app);
    const reviewed = await reviewedRestore(app, 1);
    expect(await app.request('admin.schedule.restore', { ...reviewed, plan: 'tampered' })).toMatchObject({ ok: false, error: { code: 'STALE_REVISION' } });
  });
  it('is rejected, saving nothing, when what the administrator reviewed has changed', async () => {
    const app = await application(); await twoRevisions(app);
    const reviewed = await reviewedRestore(app, 1);
    const before = await app.read();
    success(await app.request('volunteer.availability.exception.create', { date: '2026-11-02', kind: 'unavailable', start: '10:00', end: '11:00', timeZone: 'America/New_York' }, 'volunteer'));
    const afterException = await app.read();
    expect(await app.request('admin.schedule.restore', reviewed)).toMatchObject({ ok: false, error: { code: 'STALE_REVISION' } });
    expect(await app.read()).toEqual(afterException);
    expect(afterException.schedulingRuns).toEqual(before.schedulingRuns);

    const second = await reviewedRestore(app, 1);
    success(await restoreRevision(app, 1, 'multi'));
    expect(await app.request('admin.schedule.restore', second)).toMatchObject({ ok: false, error: { code: 'STALE_REVISION' } });
    expect((await app.read()).schedulingRuns).toHaveLength(3);
  });
  it('is not affected by changes that are not scheduling inputs', async () => {
    const app = await application(); await twoRevisions(app);
    const reviewed = await reviewedRestore(app, 1);
    success(await app.request('volunteer.calendar.enable', {}, 'volunteer'));
    expect((await app.request('admin.schedule.restore', reviewed)).ok).toBe(true);
  });
  it('rejects the revision that is already published and one that does not exist', async () => {
    const app = await application(); await twoRevisions(app);
    const before = await app.read();
    expect(await app.request('admin.schedule.restore', { outputRevision: 2, schedulingInputRevision: 0, publishedRevision: 2, plan: 'x' })).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
    expect(await app.request('admin.schedule.restore', { outputRevision: 7, schedulingInputRevision: 0, publishedRevision: 2, plan: 'x' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await app.read()).toEqual(before);
  });
  it('does not restore a run that never completed', async () => {
    const app = await application(); await twoRevisions(app);
    await app.db.prepare("INSERT INTO scheduling_runs (id,input_revision,output_revision,status) VALUES ('failed-run',0,9,'failed')").run();
    expect(await app.request('admin.schedule.restore.preview', { outputRevision: 9 })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
  it('is refused to anyone who is not an administrator', async () => {
    const app = await application(); await twoRevisions(app);
    for (const actor of ['volunteer', 'contact'] as const) {
      expect(await app.request('admin.schedule.restore.preview', { outputRevision: 1 }, actor)).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
      expect(await app.request('admin.schedule.restore', { outputRevision: 1, schedulingInputRevision: 0, publishedRevision: 2, plan: 'x' }, actor)).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
      expect(await app.request('admin.schedule.revisions', {}, actor)).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    }
  });
});

describe('listing past revisions', () => {
  it('shows each revision with when and by whom it was published, newest first', async () => {
    const app = await application(); await twoRevisions(app);
    app.setNow('2026-10-04T13:00:00.000Z');
    success(await restoreRevision(app, 1, 'multi'));
    await app.db.prepare("INSERT INTO scheduling_runs (id,input_revision,output_revision,status,completed_at) VALUES ('legacy',0,0,'completed','2026-09-01T00:00:00.000Z')").run();
    await app.db.prepare("INSERT INTO scheduling_runs (id,input_revision,output_revision,status) VALUES ('failed-run',0,9,'failed')").run();
    const page = success(await app.request('admin.schedule.revisions', {}));
    expect(page.revisions).toEqual([
      { outputRevision: 3, publishedAt: '2026-10-04T13:00:00.000Z', publishedBy: 'multi@example.test' },
      { outputRevision: 2, publishedAt: '2026-10-04T12:00:00.000Z', publishedBy: 'multi@example.test' },
      { outputRevision: 1, publishedAt: '2026-10-04T12:00:00.000Z', publishedBy: 'admin@example.test' },
      { outputRevision: 0, publishedAt: '2026-09-01T00:00:00.000Z', publishedBy: null },
    ]);
    expect(page.older).toBeNull();
  });
  it('pages through a long history with a stable cursor, never more than one page at a time', async () => {
    const app = await application();
    await app.db.batch(Array.from({ length: 120 }, (_, index) => app.db.prepare("INSERT INTO scheduling_runs (id,input_revision,output_revision,status,completed_at,published_by) VALUES (?,0,?,'completed','2026-10-01T00:00:00.000Z','user-admin')")
      .bind(`run-${index + 1}`, index + 1)));
    const first = success(await app.request('admin.schedule.revisions', {}));
    expect(first.revisions.map(row => row.outputRevision)).toEqual(Array.from({ length: 50 }, (_, index) => 120 - index));
    expect(first.older).toEqual({ outputRevision: 71, id: 'run-71' });
    const second = success(await app.request('admin.schedule.revisions', { before: first.older }));
    expect(second.revisions.map(row => row.outputRevision)).toEqual(Array.from({ length: 50 }, (_, index) => 70 - index));
    const third = success(await app.request('admin.schedule.revisions', { before: second.older }));
    expect(third.revisions.map(row => row.outputRevision)).toEqual(Array.from({ length: 20 }, (_, index) => 20 - index));
    expect(third.older).toBeNull();
  });
});

const changeEmails = (app: Application) => app.notifications.filter(message => message.subject === 'Your volunteer schedule changed');
const sessionLine = (date: string) => `- ${date}, 10:00 AM–11:00 AM (Eastern Time), North Center`;

describe('emailing volunteers after a restore', () => {

  it('emails each volunteer whose upcoming assignments the restore moved, and records the delivery', async () => {
    const app = await application(); await twoRevisions(app);
    app.notifications.splice(0);
    success(await restoreRevision(app, 1, 'multi'));
    const emails = changeEmails(app);
    expect(emails.map(email => email.to)).toEqual([['alex@example.test'], ['blair@example.test']]);
    expect(emails[0]!.text).toContain(`Added:\n${sessionLine('Monday, November 2, 2026')}\n\nRemoved:\n${sessionLine('Monday, November 9, 2026')}\n\nView your schedule:`);
    expect(emails[1]!.text).toContain(`Added:\n${sessionLine('Monday, November 9, 2026')}\n\nRemoved:\n${sessionLine('Monday, November 2, 2026')}\n\nView your schedule:`);
    expect(success(await app.request('admin.schedule.emails.read')).delivery).toEqual({ scheduleRevision: 3, sent: 2, pending: 0, failed: [] });
  });
  it('tells a volunteer only what they lose when the restore has to drop what they would have gained', async () => {
    const app = await application(); await twoRevisions(app);
    await app.db.prepare("INSERT INTO availability_exceptions (id,volunteer_id,date,kind,start_time,end_time,time_zone) VALUES ('away','volunteer-1','2026-11-02','unavailable','10:00','11:00','America/New_York')").run();
    app.notifications.splice(0);
    success(await restoreRevision(app, 1));
    const alex = changeEmails(app).find(email => email.to[0] === 'alex@example.test')!;
    expect(alex.text).toContain(`Removed:\n${sessionLine('Monday, November 9, 2026')}\n\nView your schedule:`);
    expect(alex.text).not.toContain('Added:');
  });
  it('sends nothing to volunteers whose upcoming assignments are the same', async () => {
    const app = await application(); await twoRevisions(app);
    await app.db.prepare("UPDATE volunteers SET lifecycle_status='active' WHERE id='volunteer-3'").run();
    success(await publishProposal(app, { assignments: [pair('session-1', 'volunteer-1'), pair('far-1', 'volunteer-1'), pair('far-2', 'volunteer-3')] }));
    app.notifications.splice(0);
    success(await restoreRevision(app, 1));
    expect(changeEmails(app).map(email => email.to[0])).toEqual(['blair@example.test', 'casey@example.test']);
  });
});
