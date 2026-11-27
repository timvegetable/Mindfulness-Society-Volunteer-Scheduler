import { afterEach, describe, expect, it } from 'vitest';
import { createApplication, success } from '../helpers/application';
import type { Application } from '../helpers/application';

const apps: Array<Application> = [];
async function application() {
  const app = await createApplication(); apps.push(app); return app;
}
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.dispose())); });

const header = 'kind,center,title,date,start,end,staff';
const csv = (...rows: Array<string>) => [header, ...rows].join('\n');

describe('administrator session CSV import', () => {
  it('previews sessions to create and rows already present without saving anything', async () => {
    const app = await application();
    const before = await app.read();
    const preview = success(await app.request('admin.import.sessions.preview', { csv: csv(
      'center,South Center,Spring sit,2027-01-25,12:00,13:00,2',
      'univ100,,UNIV100 Section 0101,2027-01-26,09:30,10:45,1',
      'center,North Center,North mindfulness,2026-10-05,10:00,11:00,1',
    ) }));
    expect(preview.sessions).toEqual([
      { row: 2, kind: 'center', centerId: 'center-2', title: 'Spring sit', date: '2027-01-25', start: '12:00', end: '13:00', timeZone: 'America/New_York', requiredStaffCount: 2 },
      { row: 3, kind: 'univ100', centerId: null, title: 'UNIV100 Section 0101', date: '2027-01-26', start: '09:30', end: '10:45', timeZone: 'America/New_York', requiredStaffCount: 1 },
    ]);
    expect(preview.skipped).toEqual([
      { row: 4, kind: 'center', centerId: 'center-1', title: 'North mindfulness', date: '2026-10-05', start: '10:00', end: '11:00', timeZone: 'America/New_York', requiredStaffCount: 1 },
    ]);
    expect(preview.errors).toEqual([]);
    expect(await app.read()).toEqual(before);
  });

  it('promotes exactly the previewed sessions as schedulable and creates nothing on a re-upload', async () => {
    const app = await application();
    const file = csv(
      'center,South Center,Spring sit,2027-01-25,12:00,13:00,2',
      'univ100,,UNIV100 Section 0101,2027-01-26,09:30,10:45,1',
      'center,North Center,North mindfulness,2026-10-05,10:00,11:00,1',
    );
    const preview = success(await app.request('admin.import.sessions.preview', { csv: file }));
    const promoted = success(await app.request('admin.import.sessions.promote', { csv: file }, 'admin', { expectedRevision: preview.dataRevision }));
    expect(promoted.sessions).toMatchObject([
      { kind: 'center', centerId: 'center-2', title: 'Spring sit', date: '2027-01-25', start: '12:00', end: '13:00', requiredStaffCount: 2, status: 'locked' },
      { kind: 'univ100', centerId: null, title: 'UNIV100 Section 0101', date: '2027-01-26', start: '09:30', end: '10:45', requiredStaffCount: 1, status: 'confirmed' },
    ]);
    const state = await app.read();
    expect(state.sessions.map(({ id: _id, createdAt: _c, updatedAt: _u, ...row }) => row)).toEqual([
      { kind: 'center', centerId: 'center-1', title: 'North mindfulness', date: '2026-10-05', start: '10:00', end: '11:00', timeZone: 'America/New_York', requiredStaffCount: 1, status: 'locked', sourceCandidateId: null },
      { kind: 'center', centerId: 'center-2', title: 'Spring sit', date: '2027-01-25', start: '12:00', end: '13:00', timeZone: 'America/New_York', requiredStaffCount: 2, status: 'locked', sourceCandidateId: null },
      { kind: 'univ100', centerId: null, title: 'UNIV100 Section 0101', date: '2027-01-26', start: '09:30', end: '10:45', timeZone: 'America/New_York', requiredStaffCount: 1, status: 'confirmed', sourceCandidateId: null },
    ]);
    expect(state.schedulingInputRevision).toBe(1);

    const again = success(await app.request('admin.import.sessions.preview', { csv: file }));
    expect(again.sessions).toEqual([]);
    expect(again.skipped.map(row => row.row)).toEqual([2, 3, 4]);
    success(await app.request('admin.import.sessions.promote', { csv: file }));
    expect((await app.read()).sessions).toHaveLength(3);
  });

  it.each([
    ['unknown center', 'center,East Center,Sit,2027-01-25,12:00,13:00,1', 'Center "East Center" does not match an active center.'],
    ['missing center for a center session', 'center,,Sit,2027-01-25,12:00,13:00,1', 'Center is required for a center session.'],
    ['center given for a class', 'univ100,North Center,UNIV100 Section 0101,2027-01-25,12:00,13:00,1', 'Leave center blank for a univ100 class.'],
    ['unknown kind', 'workshop,North Center,Sit,2027-01-25,12:00,13:00,1', 'Kind must be center or univ100.'],
    ['missing title', 'center,North Center,,2027-01-25,12:00,13:00,1', 'Title is required.'],
    ['impossible date', 'center,North Center,Sit,2027-02-30,12:00,13:00,1', 'Date must be a real date in YYYY-MM-DD format.'],
    ['unformatted date', 'center,North Center,Sit,1/25/2027,12:00,13:00,1', 'Date must be a real date in YYYY-MM-DD format.'],
    ['bad start time', 'center,North Center,Sit,2027-01-25,12pm,13:00,1', 'Start must be a 24-hour time in HH:MM format.'],
    ['bad end time', 'center,North Center,Sit,2027-01-25,12:00,24:00,1', 'End must be a 24-hour time in HH:MM format.'],
    ['end before start', 'center,North Center,Sit,2027-01-25,13:00,12:00,1', 'End must be after start.'],
    ['end equal to start', 'center,North Center,Sit,2027-01-25,12:00,12:00,1', 'End must be after start.'],
    ['staff above range', 'center,North Center,Sit,2027-01-25,12:00,13:00,3', 'Staff must be 0, 1 or 2.'],
    ['staff not a whole number', 'center,North Center,Sit,2027-01-25,12:00,13:00,1.5', 'Staff must be 0, 1 or 2.'],
    ['wrong number of values', 'center,North Center,Sit,2027-01-25,12:00,13:00', 'Row has 6 values; expected 7.'],
  ])('rejects %s by row number in preview and promotion', async (_name, row, message) => {
    const app = await application();
    const file = csv('center,South Center,Spring sit,2027-01-25,12:00,13:00,2', row);
    const preview = success(await app.request('admin.import.sessions.preview', { csv: file }));
    expect(preview.errors).toEqual([{ row: 3, message }]);
    const before = await app.read();
    expect(await app.request('admin.import.sessions.promote', { csv: file })).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
    expect(await app.read()).toEqual(before);
  });

  it('says an inactive center is inactive, not unknown, and still rejects the row', async () => {
    const app = await application();
    await app.db.prepare("UPDATE centers SET active = 0 WHERE id = 'center-2'").run();
    const file = csv('center,south center,Spring sit,2027-01-25,12:00,13:00,2');
    const preview = success(await app.request('admin.import.sessions.preview', { csv: file }));
    expect(preview.errors).toEqual([{ row: 2, message: 'Center "south center" is inactive.' }]);
    expect(preview.sessions).toEqual([]);
    expect(await app.request('admin.import.sessions.promote', { csv: file })).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
  });

  it('lists every error in the file by row number', async () => {
    const app = await application();
    const preview = success(await app.request('admin.import.sessions.preview', { csv: csv(
      'center,East Center,Sit,2027-01-25,12:00,13:00,1',
      'center,South Center,Spring sit,2027-01-25,12:00,13:00,2',
      'univ100,West Center,,2027-13-01,13:00,12:00,-1',
    ) }));
    expect(preview.errors).toEqual([
      { row: 2, message: 'Center "East Center" does not match an active center.' },
      { row: 4, message: 'Leave center blank for a univ100 class.' },
      { row: 4, message: 'Title is required.' },
      { row: 4, message: 'Date must be a real date in YYYY-MM-DD format.' },
      { row: 4, message: 'End must be after start.' },
      { row: 4, message: 'Staff must be 0, 1 or 2.' },
    ]);
  });

  it('reports duplicate rows within the file as errors', async () => {
    const app = await application();
    const preview = success(await app.request('admin.import.sessions.preview', { csv: csv(
      'center,South Center,Spring sit,2027-01-25,12:00,13:00,2',
      'center,south center,Another title,2027-01-25,12:00,13:00,1',
    ) }));
    expect(preview.errors).toEqual([{ row: 3, message: 'Duplicates row 2.' }]);
  });

  it.each([
    ['a missing header', 'center,South Center,Spring sit,2027-01-25,12:00,13:00,2', 1, 'Row 1 must be the header: kind,center,title,date,start,end,staff.'],
    ['an empty file', '', 1, 'Row 1 must be the header: kind,center,title,date,start,end,staff.'],
    ['an oversized file', `${header}\n${'center,South Center,Spring sit,2027-01-25,12:00,13:00,2\n'.repeat(600)}`, null, 'The file is larger than 32 KiB. Split it into smaller files.'],
    ['too many rows', `${header}\n${'univ100,,U,2027-01-25,12:00,13:00,2\n'.repeat(501)}`, null, 'The file has more than 500 session rows. Split it into smaller files.'],
    ['an unclosed quote', `${header}\ncenter,South Center,"Spring sit,2027-01-25,12:00,13:00,2`, 2, 'A quoted value is missing its closing quote.'],
  ])('rejects %s as a whole', async (_name, file, row, message) => {
    const app = await application();
    const preview = success(await app.request('admin.import.sessions.preview', { csv: file }));
    expect(preview).toMatchObject({ sessions: [], skipped: [], errors: [{ row, message }] });
    expect(await app.request('admin.import.sessions.promote', { csv: file })).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
  });

  it('accepts quoted titles, any column order, a byte-order mark and Windows line endings', async () => {
    const app = await application();
    const preview = success(await app.request('admin.import.sessions.preview', {
      csv: '﻿title,kind,center,date,start,end,staff\r\n"Sit, then walk ""outside""",center,West Center,2027-01-27,17:00,18:30,0\r\n',
    }));
    expect(preview.errors).toEqual([]);
    expect(preview.sessions).toEqual([{ row: 2, kind: 'center', centerId: 'center-3', title: 'Sit, then walk "outside"', date: '2027-01-27', start: '17:00', end: '18:30', timeZone: 'America/New_York', requiredStaffCount: 0 }]);
  });

  it('creates no session when storage rejects any row of the promotion', async () => {
    const app = await application();
    await app.db.prepare("CREATE TRIGGER reject_synthetic_session BEFORE INSERT ON sessions WHEN NEW.title = 'Rejected by storage' BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END").run();
    const before = await app.read();
    const result = await app.request('admin.import.sessions.promote', { csv: csv(
      'center,South Center,Spring sit,2027-01-25,12:00,13:00,2',
      'univ100,,Rejected by storage,2027-01-26,09:30,10:45,1',
    ) });
    expect(result.ok).toBe(false);
    expect(await app.read()).toEqual(before);
  });

  it('rejects a promotion whose sessions changed since the reviewed preview', async () => {
    const app = await application();
    const file = csv('center,South Center,Spring sit,2027-01-25,12:00,13:00,2');
    const preview = success(await app.request('admin.import.sessions.preview', { csv: file }));
    success(await app.request('center.candidate.update', { centerId: 'center-2', weekday: 1, start: '12:00', end: '13:00', timeZone: 'America/New_York' }));
    const before = await app.read();
    expect(await app.request('admin.import.sessions.promote', { csv: file }, 'admin', { expectedRevision: preview.dataRevision }))
      .toMatchObject({ ok: false, error: { code: 'STALE_REVISION' } });
    expect(await app.read()).toEqual(before);
  });
});
