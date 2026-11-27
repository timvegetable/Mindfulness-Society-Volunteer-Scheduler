import { afterEach, describe, expect, it } from 'vitest';
import { groupAssignments, publicationRequest } from '../../src/shared/domain/schedule-proposal';
import { proposeSchedule } from '../helpers/proposal';
import { searchBudget } from '../../src/shared/domain/schedule-search';
import { createApplication, interval, success } from '../helpers/application';
import type { Application } from '../helpers/application';
import { publishProposal } from '../helpers/schedule';

const apps: Array<Application> = [];
async function application(options: Parameters<typeof createApplication>[0] = {}) {
  const app = await createApplication(options); apps.push(app); return app;
}
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.dispose())); });
const pair = (sessionId: string, volunteerId: string) => ({ sessionId, volunteerId });
const insertSessions = (app: Application, ...rows: Array<[id: string, center: string, date: string, start: string, end: string, staff?: number]>) =>
  app.db.batch(rows.map(([id, center, date, start, end, staff = 1]) => app.db.prepare(`INSERT INTO sessions (id,kind,center_id,title,date,start_time,end_time,time_zone,required_staff_count,status)
    VALUES (?,'center',?,'Session',?,?,?,'America/New_York',?,'locked')`).bind(id, center, date, start, end, staff)));
const publishedRows = async (app: Application) => {
  const state = await app.read();
  const run = state.schedulingRuns.at(-1)!;
  return { run, assignments: state.assignments.filter(row => row.scheduleRevision === run.outputRevision), backups: state.backups.filter(row => row.scheduleRevision === run.outputRevision) };
};
const activateThird = async (app: Application) => { await app.db.prepare("UPDATE volunteers SET lifecycle_status='active' WHERE id='volunteer-3'").run(); };
const rejected = async (app: Application, assignments: Array<{ sessionId: string; volunteerId: string }>) => {
  const before = await app.read();
  const result = await publishProposal(app, { assignments });
  expect(result.ok).toBe(false);
  expect(await app.read()).toEqual(before);
  return result;
};
const violationDetails = (result: { ok: boolean }) => (result as { error?: { details?: { violations: Array<unknown>; total: number } } }).error?.details;
const rules = (result: { ok: boolean }) => (result as { error?: { details?: { violations: Array<{ rule: string }> } } }).error?.details?.violations.map(violation => violation.rule);

describe('previewing the scheduling inputs', () => {
  it('returns the inputs and cutover without writing, and the browser proposal matches today\'s pre-cutover schedule', async () => {
    const app = await application(); const before = await app.read();
    const preview = success(await app.request('admin.schedule.preview'));
    expect(await app.read()).toEqual(before);
    expect(preview).toMatchObject({ now: '2026-10-04T12:00:00.000Z', cutoverDate: '2027-01-01', publishedRevision: 0, published: [], schedulingInputRevision: 0 });
    expect(preview.sessions.map(row => row.id)).toEqual(['session-1']);
    expect(preview.volunteers.map(row => row.id)).toEqual(['volunteer-1', 'volunteer-2']);
    // Every session is before the cutover, so there is nothing to search.
    expect(proposeSchedule(preview)).toEqual({
      assignments: [pair('session-1', 'volunteer-1')], backups: [{ sessionId: 'session-1', volunteerId: 'volunteer-2', position: 1 }], shortfalls: [],
      search: { budget: searchBudget, work: 0, exhausted: false, groups: 0, largestGroup: 0 } });
  });
});

describe('publishing the schedule the administrator reviewed', () => {
  it('saves exactly the submitted assignments with server-derived backups, shortfalls and the publisher', async () => {
    const app = await application();
    await insertSessions(app, ['session-2', 'center-1', '2026-10-12', '10:00', '11:00', 2]);
    const submitted = [pair('session-1', 'volunteer-2'), pair('session-2', 'volunteer-1')];
    const published = success(await publishProposal(app, { assignments: submitted }));
    const { run, assignments, backups } = await publishedRows(app);
    expect(assignments.map(({ sessionId, volunteerId }) => pair(sessionId, volunteerId))).toEqual(submitted);
    expect(backups.map(({ sessionId, volunteerId, position }) => ({ sessionId, volunteerId, position }))).toEqual([
      { sessionId: 'session-1', volunteerId: 'volunteer-1', position: 1 }, { sessionId: 'session-2', volunteerId: 'volunteer-2', position: 1 }]);
    expect(run).toMatchObject({ outputRevision: 1, publishedBy: 'user-admin', completedAt: '2026-10-04T12:00:00.000Z', status: 'completed',
      shortfalls: [{ sessionId: 'session-2', required: 2, assigned: 1, missing: 1, reasons: { available: 1, counts: { unassigned: 1 } } }] });
    expect(published.run).toMatchObject({ outputRevision: 1, publishedBy: 'user-admin' });
    expect(published.assignments.map(row => row.id)).toEqual(run.assignmentIds);
    expect(published.stale).toBe(false);
  });
  it('records each publishing administrator on its own revision', async () => {
    const app = await application();
    success(await publishProposal(app));
    success(await publishProposal(app, { actor: 'multi' }));
    expect((await app.read()).schedulingRuns.map(run => [run.outputRevision, run.publishedBy])).toEqual([[1, 'user-admin'], [2, 'user-multi']]);
  });
  it('leaves other tables untouched', async () => {
    const app = await application(); const before = await app.read();
    success(await publishProposal(app));
    const { schedulingRuns, assignments, backups, dataRevision, ...rest } = await app.read();
    const { schedulingRuns: _runs, assignments: _assignments, backups: _backups, dataRevision: _data, ...unchanged } = before;
    expect(rest).toEqual(unchanged); expect(dataRevision).toBe(1);
    expect([schedulingRuns.length, assignments.length, backups.length]).toEqual([1, 1, 1]);
  });

  describe('stale previews', () => {
    it('rejects the request when a scheduling input changed since the preview, saving nothing', async () => {
      const app = await application();
      const preview = success(await app.request('admin.schedule.preview'));
      success(await app.request('volunteer.availability.exception.create', { date: '2026-10-05', kind: 'unavailable', start: '10:00', end: '11:00', timeZone: interval.timeZone }, 'volunteer'));
      const before = await app.read();
      const result = await app.request('admin.schedule.rerun', { schedulingInputRevision: preview.schedulingInputRevision, publishedRevision: 0, cutoverDate: preview.cutoverDate, assignments: groupAssignments(proposeSchedule(preview).assignments) });
      expect(result).toMatchObject({ ok: false, error: { code: 'STALE_REVISION', message: expect.stringContaining('Preview the schedule again') } });
      expect(await app.read()).toEqual(before);
    });
    it('rejects the request when another administrator published since the preview', async () => {
      const app = await application();
      const preview = success(await app.request('admin.schedule.preview'));
      success(await publishProposal(app, { actor: 'multi' }));
      const before = await app.read();
      expect(await app.request('admin.schedule.rerun', { schedulingInputRevision: 0, publishedRevision: preview.publishedRevision, cutoverDate: preview.cutoverDate, assignments: groupAssignments(proposeSchedule(preview).assignments) }))
        .toMatchObject({ ok: false, error: { code: 'STALE_REVISION' } });
      expect(await app.read()).toEqual(before);
    });
    it('rejects the request when the cutover date changed since the preview, saving nothing', async () => {
      const app = await application();
      const preview = success(await app.request('admin.schedule.preview'));
      const request = publicationRequest(preview, proposeSchedule(preview).assignments);
      app.setConfig({ scheduleCutoverDate: '2099-01-01' });
      const before = await app.read();
      expect(await app.request('admin.schedule.rerun', request))
        .toMatchObject({ ok: false, error: { code: 'STALE_REVISION', message: expect.stringContaining('Preview the schedule again') } });
      expect(await app.read()).toEqual(before);
      app.setConfig({ scheduleCutoverDate: preview.cutoverDate });
      expect((await app.request('admin.schedule.rerun', request)).ok).toBe(true);
    });
    it('does not mind changes that are not scheduling inputs', async () => {
      const app = await application();
      const preview = success(await app.request('admin.schedule.preview'));
      success(await app.request('volunteer.calendar.enable', {}, 'volunteer'));
      expect((await app.request('admin.schedule.rerun', { schedulingInputRevision: 0, publishedRevision: 0, cutoverDate: preview.cutoverDate, assignments: groupAssignments(proposeSchedule(preview).assignments) })).ok).toBe(true);
    });
    it('answers an already-open preview from the previous client version with a refresh-and-preview-again error', async () => {
      const app = await application(); const before = await app.read();
      expect(await app.request('admin.schedule.rerun', {})).toEqual({ ok: false, error: { code: 'INVALID_REQUEST',
        message: 'This page is out of date. Refresh the page, then preview the schedule again.' } });
      expect(await app.read()).toEqual(before);
    });
  });

  describe('sessions that started in the meantime', () => {
    it('are quietly left out of the published schedule', async () => {
      const app = await application();
      await insertSessions(app, ['session-2', 'center-1', '2026-10-12', '10:00', '11:00']);
      const preview = success(await app.request('admin.schedule.preview'));
      const proposal = proposeSchedule(preview).assignments;
      expect(proposal.map(row => row.sessionId)).toEqual(['session-1', 'session-2']);
      app.setNow('2026-10-05T15:00:00.000Z');
      const published = success(await app.request('admin.schedule.rerun', { schedulingInputRevision: 0, publishedRevision: 0, cutoverDate: preview.cutoverDate, assignments: groupAssignments(proposal) }));
      expect((await publishedRows(app)).assignments.map(row => row.sessionId)).toEqual(['session-2']);
      expect(published.shortfalls).toEqual([]);
    });
  });

  describe('hard rules', () => {
    it.each([
      ['an ineligible volunteer', [pair('session-1', 'volunteer-5')], ['ineligible']],
      ['a volunteer who is unavailable', [pair('session-2', 'volunteer-1')], ['unavailable']],
      ['a session that does not exist', [pair('missing', 'volunteer-1')], ['not-schedulable']],
      ['a volunteer twice in one session', [pair('session-1', 'volunteer-1'), pair('session-1', 'volunteer-1')], ['duplicate']],
      ['more volunteers than the session needs', [pair('session-1', 'volunteer-1'), pair('session-1', 'volunteer-2')], ['over-staffed']],
      ['a volunteer in two overlapping sessions', [pair('session-1', 'volunteer-1'), pair('overlap', 'volunteer-1')], ['overlap']],
    ])('rejects %s, listing the violation', async (_name, assignments, expected) => {
      const app = await application();
      await insertSessions(app, ['session-2', 'center-1', '2026-10-06', '10:00', '11:00'], ['overlap', 'center-2', '2026-10-05', '10:30', '11:30']);
      const result = await rejected(app, assignments);
      expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
      expect(rules(result)).toEqual(expect.arrayContaining(expected));
    });
    it('rejects a change to a published pre-cutover assignment, since those are kept', async () => {
      const app = await application();
      success(await publishProposal(app));
      const result = await rejected(app, [pair('session-1', 'volunteer-2')]);
      expect(rules(result)).toEqual(['frozen-dropped']);
      expect(success(await publishProposal(app, { assignments: [pair('session-1', 'volunteer-1')] })).run!.outputRevision).toBe(2);
    });
    it('accepts replacing a kept pre-cutover assignment that is no longer valid', async () => {
      const app = await application();
      success(await publishProposal(app));
      await app.db.prepare("UPDATE volunteers SET interview_status='incomplete' WHERE id='volunteer-1'").run();
      expect(success(await publishProposal(app, { assignments: [pair('session-1', 'volunteer-2')] })).assignments.map(row => row.volunteerId)).toEqual(['volunteer-2']);
    });
    it('enforces the new rules after the cutover: travel buffers, rank-3 pairs and the weekly ceiling', async () => {
      const app = await application({ config: { scheduleCutoverDate: '2026-10-01' } });
      await activateThird(app);
      await app.db.batch([
        app.db.prepare("UPDATE volunteers SET readiness_rank=3 WHERE id IN ('volunteer-2','volunteer-3')"),
        ...['volunteer-1', 'volunteer-2', 'volunteer-3'].flatMap(id => [2, 3, 4, 5, 7].map(weekday => app.db.prepare("INSERT INTO recurring_availability (id,volunteer_id,weekday,start_time,end_time,time_zone) VALUES (?,?,?,'08:00','20:00','America/New_York')").bind(`extra-${id}-${weekday}`, id, weekday))),
      ]);
      await insertSessions(app, ['near', 'center-2', '2026-10-05', '11:30', '12:30'], ['pair', 'center-1', '2026-10-06', '10:00', '11:00', 2],
        ['tue', 'center-1', '2026-10-07', '10:00', '11:00'], ['wed', 'center-1', '2026-10-08', '10:00', '11:00'], ['thu', 'center-1', '2026-10-09', '10:00', '11:00']);
      expect(rules(await rejected(app, [pair('session-1', 'volunteer-1'), pair('near', 'volunteer-1')]))).toEqual(['travel-buffer']);
      expect(rules(await rejected(app, [pair('pair', 'volunteer-2'), pair('pair', 'volunteer-3')]))).toEqual(['rank-3-pair']);
      expect(rules(await rejected(app, [pair('session-1', 'volunteer-1'), pair('pair', 'volunteer-1'), pair('tue', 'volunteer-1'), pair('wed', 'volunteer-1')]))).toEqual(['weekly-ceiling']);
    });
    it('lists at most a bounded number of violations, with the total', async () => {
      const app = await application();
      const many = Array.from({ length: 80 }, (_, index) => pair(`missing-${index}`, 'volunteer-1'));
      const details = violationDetails(await rejected(app, many));
      expect(details?.violations).toHaveLength(50); expect(details?.total).toBe(80);
    });
  });

  describe('backup rows', () => {
    it('can never be submitted, added, altered or removed directly', async () => {
      const app = await application();
      const preview = success(await app.request('admin.schedule.preview'));
      const payload = { schedulingInputRevision: 0, publishedRevision: 0, cutoverDate: preview.cutoverDate, assignments: groupAssignments(proposeSchedule(preview).assignments) };
      const before = await app.read();
      for (const extra of [{ backups: [{ sessionId: 'session-1', volunteerId: 'volunteer-3', position: 1 }] }, { shortfalls: [] }, { publishedBy: 'someone' }]) {
        expect(await app.request('admin.schedule.rerun', { ...payload, ...extra })).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
      }
      expect(await app.read()).toEqual(before);
    });
  });
});

// After the cutover volunteer-2 already has two sessions that week, volunteer-3 none. Volunteer-1 holds the Monday session.
async function publishedWeek(extra: Array<{ sessionId: string; volunteerId: string }> = []) {
  const app = await application({ config: { scheduleCutoverDate: '2026-10-01' } });
  await app.db.batch([
    app.db.prepare("UPDATE volunteers SET lifecycle_status='active', readiness_rank=1 WHERE id='volunteer-2'"),
    app.db.prepare("UPDATE volunteers SET lifecycle_status='active', readiness_rank=3 WHERE id='volunteer-3'"),
    ...['volunteer-1', 'volunteer-2', 'volunteer-3'].flatMap(id => [2, 3, 4].map(weekday => app.db.prepare("INSERT INTO recurring_availability (id,volunteer_id,weekday,start_time,end_time,time_zone) VALUES (?,?,?,'08:00','20:00','America/New_York')").bind(`extra-${id}-${weekday}`, id, weekday))),
  ]);
  await insertSessions(app, ['tue', 'center-1', '2026-10-06', '10:00', '11:00'], ['wed', 'center-1', '2026-10-07', '10:00', '11:00'], ['thu', 'center-1', '2026-10-08', '10:00', '11:00']);
  success(await publishProposal(app, { assignments: [pair('session-1', 'volunteer-1'), pair('tue', 'volunteer-2'), pair('wed', 'volunteer-2'), ...extra] }));
  return app;
}
const backupOrder = async (app: Application) => (await publishedRows(app)).backups.filter(row => row.sessionId === 'session-1').sort((a, b) => a.position - b.position).map(row => row.volunteerId);
const cancelMonday = async (app: Application) => success(await app.request('volunteer.assignment.cancel', { assignmentId: (await publishedRows(app)).assignments.find(row => row.sessionId === 'session-1')!.id }, 'volunteer'));


describe('backups and promotion with the weekly limit', () => {
  it('lists the volunteer at 2 sessions after the one under the limit, even though they rank higher', async () => {
    expect(await backupOrder(await publishedWeek())).toEqual(['volunteer-3', 'volunteer-2']);
  });
  it('promotes the backup under the limit first', async () => {
    expect((await cancelMonday(await publishedWeek())).promotedAssignment?.volunteerId).toBe('volunteer-3');
  });
  it('promotes the volunteer at 2 sessions only when no eligible backup under the limit remains', async () => {
    const app = await publishedWeek();
    await app.db.prepare("INSERT INTO availability_exceptions (id,volunteer_id,date,kind,start_time,end_time,time_zone) VALUES ('away','volunteer-3','2026-10-05','unavailable','10:00','11:00','America/New_York')").run();
    expect((await cancelMonday(app)).promotedAssignment?.volunteerId).toBe('volunteer-2');
  });
  it('never promotes past the weekly ceiling of 3, leaving the session short', async () => {
    const app = await publishedWeek([pair('thu', 'volunteer-2')]);
    expect(await backupOrder(app)).toEqual(['volunteer-3']);
    await app.db.prepare("INSERT INTO availability_exceptions (id,volunteer_id,date,kind,start_time,end_time,time_zone) VALUES ('away','volunteer-3','2026-10-05','unavailable','10:00','11:00','America/New_York')").run();
    const result = await cancelMonday(app);
    expect(result.promotedAssignment).toBeNull();
    expect(result.shortfall).toEqual({ sessionId: 'session-1', required: 1, assigned: 0, missing: 1, reasons: { available: 1, counts: { 'weekly-limit': 1 } } });
    expect(success(await app.request('admin.schedule.read')).shortfalls).toEqual([result.shortfall]);
  });
});

describe('shortfall reasons after a cancellation', () => {
  it('explains the new shortfall and refreshes the reasons of the other short sessions', async () => {
    const app = await application();
    await insertSessions(app, ['session-x', 'center-2', '2026-10-05', '10:00', '11:00']);
    success(await publishProposal(app, { assignments: [pair('session-1', 'volunteer-1')] }));
    const before = success(await app.request('admin.schedule.read')).shortfalls;
    expect(before).toEqual([{ sessionId: 'session-x', required: 1, assigned: 0, missing: 1, reasons: { available: 2, counts: { 'covering-elsewhere': 1, unassigned: 1 } } }]);
    const result = success(await app.request('volunteer.assignment.cancel', { assignmentId: (await publishedRows(app)).assignments[0]!.id }, 'volunteer'));
    expect(result.promotedAssignment?.volunteerId).toBe('volunteer-2');
    expect(result.shortfall).toBeNull();
    expect(success(await app.request('admin.schedule.read')).shortfalls).toEqual([
      { sessionId: 'session-x', required: 1, assigned: 0, missing: 1, reasons: { available: 1, counts: { 'covering-elsewhere': 1 } } }]);
  });
  it('keeps legacy shortfalls without reasons readable, and explains them once a cancellation recomputes them', async () => {
    const app = await application();
    await insertSessions(app, ['session-x', 'center-2', '2026-10-05', '10:00', '11:00']);
    success(await publishProposal(app, { assignments: [pair('session-1', 'volunteer-1')] }));
    await app.db.prepare("UPDATE scheduling_runs SET shortfalls='[{\"sessionId\":\"session-x\",\"required\":1,\"assigned\":0,\"missing\":1}]' WHERE output_revision=1").run();
    expect(success(await app.request('admin.schedule.read')).shortfalls).toEqual([{ sessionId: 'session-x', required: 1, assigned: 0, missing: 1 }]);
    success(await app.request('volunteer.assignment.cancel', { assignmentId: (await publishedRows(app)).assignments[0]!.id }, 'volunteer'));
    expect(success(await app.request('admin.schedule.read')).shortfalls).toEqual([
      { sessionId: 'session-x', required: 1, assigned: 0, missing: 1, reasons: { available: 1, counts: { 'covering-elsewhere': 1 } } }]);
  });
});
