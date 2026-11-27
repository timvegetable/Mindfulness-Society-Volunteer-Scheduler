import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { deliverScheduleChangeEmails } from '../../src/worker/scheduleChangeDelivery';
import { addPublishedFixture, createApplication, success } from '../helpers/application';
import type { Application } from '../helpers/application';
import { publishProposal, reviewedPublication } from '../helpers/schedule';

const apps: Array<Application> = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.dispose())); });
async function application(options: Parameters<typeof createApplication>[0] = {}) {
  const app = await createApplication(options); apps.push(app); return app;
}
const deliver = (app: Application) => Effect.runPromise(deliverScheduleChangeEmails.pipe(Effect.provide(app.layer)));
const changeEmails = (app: Application) => app.notifications.filter(message => message.subject === 'Your volunteer schedule changed');

/** Revision 1 assigns Alex to the Monday Oct 5 session; Blair and Casey are backups. */
async function publishedWithAlexUnavailable(app: Application, extraSession: boolean) {
  await addPublishedFixture(app);
  await app.db.batch([
    app.db.prepare("INSERT INTO availability_exceptions (id,volunteer_id,date,kind,start_time,end_time,time_zone) VALUES ('alex-away','volunteer-1','2026-10-05','unavailable','10:00','11:00','America/New_York')"),
    ...(extraSession ? [app.db.prepare("INSERT INTO sessions (id,kind,center_id,title,date,start_time,end_time,time_zone,required_staff_count,status) VALUES ('session-2','center','center-2','South mindfulness','2026-10-12','14:00','15:30','America/New_York',1,'locked')")] : []),
  ]);
}

describe('schedule change emails', () => {
  it('emails each volunteer whose upcoming assignments were added, removed or moved, and nobody else', async () => {
    const app = await application();
    await publishedWithAlexUnavailable(app, true);

    const published = success(await publishProposal(app));
    expect(published.assignments.map(({ sessionId, volunteerId }) => [sessionId, volunteerId]).sort((a, b) => a[0]!.localeCompare(b[0]!))).toEqual([['session-1', 'volunteer-2'], ['session-2', 'volunteer-1']]);

    const emails = changeEmails(app);
    expect(emails.map(email => email.to)).toEqual([['alex@example.test'], ['blair@example.test']]);
    const [alex, blair] = emails;
    expect(alex!.text).toBe([
      'Hello Alex Example,', '',
      'The volunteer schedule was updated and your upcoming assignments changed.', '',
      'Added:',
      '- Monday, October 12, 2026, 2:00 PM–3:30 PM (Eastern Time), South Center', '',
      'Removed:',
      '- Monday, October 5, 2026, 10:00 AM–11:00 AM (Eastern Time), North Center', '',
      'View your schedule: https://scheduler.example.test/', '',
      'UMD Mindfulness Society',
    ].join('\n'));
    expect(blair!.text).toContain('Added:\n- Monday, October 5, 2026, 10:00 AM–11:00 AM (Eastern Time), North Center\n\nView your schedule:');
    expect(blair!.text).not.toContain('Removed:');
  });

  it('lists only removed sessions for a volunteer who lost an assignment', async () => {
    const app = await application();
    await publishedWithAlexUnavailable(app, false);
    success(await publishProposal(app));
    const alex = changeEmails(app).find(email => email.to[0] === 'alex@example.test');
    expect(alex!.text).toContain('Removed:\n- Monday, October 5, 2026, 10:00 AM–11:00 AM (Eastern Time), North Center\n\nView your schedule:');
    expect(alex!.text).not.toContain('Added:');
  });

  it('sends no change email for a first publish or a publish that changes nobody', async () => {
    const app = await application();
    const first = success(await publishProposal(app));
    expect(first.assignments).toHaveLength(1);
    const second = success(await publishProposal(app));
    expect(second.run!.outputRevision).toBe(first.run!.outputRevision + 1);
    expect(app.notifications).toEqual([]);
    expect(success(await app.request('admin.schedule.emails.read')).delivery).toBeNull();
  });

  it('keeps the publish when sending fails, retries later and shows abandoned emails to administrators', async () => {
    const app = await application({ emailFails: true });
    await publishedWithAlexUnavailable(app, true);
    const metadata = { expectedRevision: 0, idempotencyKey: 'publish-with-failing-email' };
    const request = await reviewedPublication(app);
    const published = await app.request('admin.schedule.rerun', request, 'admin', metadata);
    expect(published.ok).toBe(true);
    expect((await app.read()).schedulingRuns.map(run => run.outputRevision).sort((a, b) => a - b)).toEqual([1, 2]);
    expect(changeEmails(app)).toHaveLength(2);
    expect(success(await app.request('admin.schedule.emails.read')).delivery).toEqual({ scheduleRevision: 2, sent: 0, pending: 2, failed: [] });

    // A replay neither queues nor sends the emails again; retries wait for the backoff.
    expect(await app.request('admin.schedule.rerun', request, 'admin', metadata)).toEqual(published);
    expect(await deliver(app)).toBe(0);
    expect(changeEmails(app)).toHaveLength(2);

    app.setNow('2026-10-04T12:06:00.000Z'); expect(await deliver(app)).toBe(2);
    app.setNow('2026-10-04T12:12:00.000Z'); expect(await deliver(app)).toBe(2);
    app.setNow('2026-10-04T12:18:00.000Z'); expect(await deliver(app)).toBe(0);
    expect(changeEmails(app)).toHaveLength(6);
    expect(success(await app.request('admin.schedule.emails.read')).delivery).toEqual({ scheduleRevision: 2, sent: 0, pending: 0, failed: [
      { volunteerId: 'volunteer-1', volunteerName: 'Alex Example', recipient: 'alex@example.test', attempts: 3, lastAttemptAt: '2026-10-04T12:12:00.000Z' },
      { volunteerId: 'volunteer-2', volunteerName: 'Blair Example', recipient: 'blair@example.test', attempts: 3, lastAttemptAt: '2026-10-04T12:12:00.000Z' },
    ] });
  });

  it('delivers a retried email once the provider recovers', async () => {
    const app = await application({ emailFails: true });
    await publishedWithAlexUnavailable(app, true);
    success(await publishProposal(app));
    app.setEmailFails(false);
    app.setNow('2026-10-04T12:06:00.000Z'); expect(await deliver(app)).toBe(2);
    expect(success(await app.request('admin.schedule.emails.read')).delivery).toEqual({ scheduleRevision: 2, sent: 2, pending: 0, failed: [] });
    app.setNow('2026-10-04T12:30:00.000Z'); expect(await deliver(app)).toBe(0);
    expect(changeEmails(app)).toHaveLength(4);
  });

  it('answers the publish before any email is sent, and the emails follow once the provider responds', async () => {
    const app = await application();
    await publishedWithAlexUnavailable(app, true);
    let release!: () => void;
    app.setEmailGate(new Promise<void>(resolve => { release = resolve; }));
    app.setBackgroundHeld(true);
    // The provider never answers until released; a publish that waited for it would hang here.
    const published = success(await publishProposal(app));
    expect(published.run!.outputRevision).toBe(2);
    expect(changeEmails(app)).toEqual([]);
    expect(success(await app.request('admin.schedule.emails.read')).delivery).toEqual({ scheduleRevision: 2, sent: 0, pending: 2, failed: [] });
    release();
    await app.settleBackground();
    expect(changeEmails(app)).toHaveLength(2);
    expect(success(await app.request('admin.schedule.emails.read')).delivery).toEqual({ scheduleRevision: 2, sent: 2, pending: 0, failed: [] });
  });

  it('ignores the result of an older attempt that finishes after a newer one succeeded', async () => {
    const app = await application({ emailFails: true });
    await publishedWithAlexUnavailable(app, true);
    success(await publishProposal(app));
    const claim = (now: string) => Effect.runPromise(app.service.claimScheduleChangeEmails(now));
    const record = (email: Parameters<typeof app.service.recordScheduleChangeEmail>[0], sent: boolean) => Effect.runPromise(app.service.recordScheduleChangeEmail(email, sent));
    const stale = await claim('2026-10-04T12:06:00.000Z');
    const current = await claim('2026-10-04T12:12:00.000Z');
    expect(stale.map(email => email.volunteerId)).toEqual(current.map(email => email.volunteerId));
    for (const email of current) {await record(email, true);}
    // The slow first attempt reports its failure last: that must not put sent rows back to pending or failed.
    for (const email of stale) {await record(email, false);}
    expect(success(await app.request('admin.schedule.emails.read')).delivery).toEqual({ scheduleRevision: 2, sent: 2, pending: 0, failed: [] });
  });

  it('sends at most one batch during the publish and leaves the rest for later deliveries', async () => {
    const app = await application();
    const dates = Array.from({ length: 12 }, (_, index) => `2026-10-${String(5 + index).padStart(2, '0')}`);
    // Twelve rank-one volunteers each take one session, replacing Blair on all twelve published sessions.
    await app.db.batch([
      ...dates.flatMap((date, index) => [
        app.db.prepare("INSERT INTO volunteers (id,name,email,lifecycle_status,interview_status,readiness_rank) VALUES (?,?,?,'active','complete',1)")
          .bind(`bulk-${String(index).padStart(2, '0')}`, `Bulk ${index}`, `bulk-${index}@example.test`),
        app.db.prepare("INSERT INTO recurring_availability (id,volunteer_id,weekday,start_time,end_time,time_zone) VALUES (?,?,?,'09:00','17:00','America/New_York')")
          .bind(`bulk-availability-${index}`, `bulk-${String(index).padStart(2, '0')}`, ((index) % 7) + 1),
        app.db.prepare("INSERT INTO sessions (id,kind,center_id,title,date,start_time,end_time,time_zone,required_staff_count,status) VALUES (?,'center','center-1','North mindfulness',?,'10:00','11:00','America/New_York',1,'locked')")
          .bind(`bulk-session-${index}`, date),
        app.db.prepare("INSERT INTO assignments (id,session_id,volunteer_id,schedule_revision,status) VALUES (?,?,'volunteer-2',1,'assigned')").bind(`old-${index}`, `bulk-session-${index}`),
      ]),
      app.db.prepare("UPDATE volunteers SET lifecycle_status='inactive' WHERE id IN ('volunteer-1','volunteer-2','volunteer-3')"),
      app.db.prepare("INSERT INTO scheduling_runs (id,input_revision,output_revision,status) VALUES ('bulk-run',0,1,'completed')"),
    ]);
    const published = success(await publishProposal(app));
    expect(new Set(published.assignments.map(row => row.volunteerId)).size).toBe(12);
    expect(changeEmails(app)).toHaveLength(10);
    expect(success(await app.request('admin.schedule.emails.read')).delivery).toMatchObject({ sent: 10, pending: 3, failed: [] });
    expect(await deliver(app)).toBe(3);
    const recipients = changeEmails(app).map(email => email.to[0]);
    expect(new Set(recipients).size).toBe(13);
    expect(recipients).toContain('blair@example.test');
  });
});
