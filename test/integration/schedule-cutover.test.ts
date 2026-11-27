import { afterEach, describe, expect, it } from 'vitest';
import { proposeSchedule } from '../../src/shared/domain/schedule-proposal';
import { createApplication, success } from '../helpers/application';
import type { Application } from '../helpers/application';
import { publishProposal } from '../helpers/schedule';

const apps: Array<Application> = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.dispose())); });

const farFuture = '2099-01-01', springCutover = '2027-01-01';
const pair = (sessionId: string, volunteerId: string) => ({ sessionId, volunteerId });
/**
 * Two overlapping sessions where the seed greedy fails: it gives the first to volunteer-1, so the second, which only
 * volunteer-1 can do, stays empty. Moving volunteer-1 to the second and volunteer-2 to the first staffs both.
 */
async function addGreedyTrap(app: Application, date: string, prefix: string) {
  await app.db.batch([
    ...[[`${prefix}-first`, 'center-1', '10:00', '11:00'], [`${prefix}-second`, 'center-2', '10:30', '11:30']].map(([id, center, start, end]) => app.db.prepare(
      `INSERT INTO sessions (id,kind,center_id,title,date,start_time,end_time,time_zone,required_staff_count,status) VALUES (?,'center',?,'Session',?,?,?,'America/New_York',1,'locked')`).bind(id, center, date, start, end)),
    app.db.prepare("INSERT INTO availability_exceptions (id,volunteer_id,date,kind,start_time,end_time,time_zone) VALUES (?,'volunteer-2',?,'unavailable','11:00','11:30','America/New_York')").bind(`${prefix}-away`, date),
  ]);
}
const published = async (app: Application, revision: number) => {
  const state = await app.read();
  const inRevision = <Row extends { scheduleRevision: number; sessionId: string }>(rows: Array<Row>) => rows.filter(row => row.scheduleRevision === revision);
  return { assignments: inRevision(state.assignments).map(({ sessionId, volunteerId }) => pair(sessionId, volunteerId)),
    backups: inRevision(state.backups).map(({ sessionId, volunteerId, position }) => ({ sessionId, volunteerId, position })) };
};
const withoutSpring = <Row extends { sessionId: string }>(rows: Array<Row>) => rows.filter(row => !row.sessionId.startsWith('spring'));
const forSessions = <Row extends { sessionId: string }>(rows: Array<Row>, prefix: string) => rows.filter(row => row.sessionId.startsWith(prefix));

describe('switching spring scheduling to the optimizing scheduler', () => {
  it('leaves a published fall schedule unchanged by a preview and publish after the switch, while improving spring', async () => {
    const app = await createApplication({ config: { scheduleCutoverDate: farFuture } });
    apps.push(app);
    await addGreedyTrap(app, '2026-10-12', 'fall');
    // Before the switch every session is scheduled by the seed greedy, which leaves the fall pair half staffed.
    success(await publishProposal(app));
    const fall = await published(app, 1);
    expect(forSessions(fall.assignments, 'fall')).toEqual([pair('fall-first', 'volunteer-1')]);

    app.setConfig({ scheduleCutoverDate: springCutover });
    await addGreedyTrap(app, '2027-01-11', 'spring');
    const preview = success(await app.request('admin.schedule.preview'));
    const proposal = proposeSchedule(preview);
    expect(proposal.search.groups).toBe(1);
    success(await publishProposal(app));

    const after = await published(app, 2);
    // Every pre-cutover assignment and backup list, including the fixture's own session, is as it was.
    expect(withoutSpring(after.assignments)).toEqual(withoutSpring(fall.assignments));
    expect(withoutSpring(after.backups)).toEqual(withoutSpring(fall.backups));
    // The new scheduler staffs both spring sessions, which the seed greedy could not.
    expect(forSessions(after.assignments, 'spring')).toEqual([pair('spring-first', 'volunteer-2'), pair('spring-second', 'volunteer-1')]);
  });
});

describe('rolling the cutover back', () => {
  it('returns later previews to seed-greedy scheduling and leaves published revisions as they were', async () => {
    const app = await createApplication({ config: { scheduleCutoverDate: springCutover } });
    apps.push(app);
    await addGreedyTrap(app, '2027-01-11', 'spring');
    success(await publishProposal(app));
    const optimized = await published(app, 1);
    expect(forSessions(optimized.assignments, 'spring')).toEqual([pair('spring-first', 'volunteer-2'), pair('spring-second', 'volunteer-1')]);

    app.setConfig({ scheduleCutoverDate: farFuture });
    await addGreedyTrap(app, '2027-01-18', 'later');
    const preview = success(await app.request('admin.schedule.preview'));
    const proposal = proposeSchedule(preview);
    // Nothing is searched, and the new pair is staffed exactly as the seed greedy staffs it.
    expect(proposal.search).toMatchObject({ groups: 0, work: 0 });
    expect(proposal).toEqual({ ...proposeSchedule(preview, 0), search: proposal.search });
    expect(forSessions(proposal.assignments, 'later')).toEqual([pair('later-first', 'volunteer-1')]);
    // What is already published stays as it is.
    expect(forSessions(proposal.assignments, 'spring')).toEqual(forSessions(optimized.assignments, 'spring'));

    success(await publishProposal(app));
    expect(await published(app, 1)).toEqual(optimized);
    expect(forSessions((await published(app, 2)).assignments, 'later')).toEqual([pair('later-first', 'volunteer-1')]);
  });
});
