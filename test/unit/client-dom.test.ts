// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { startClient } from '../../src/client/app';
import type { Role, Session, Volunteer } from '../../src/shared/domain/models';
import type { ResultOf } from '../../src/shared/api/schemas';
const volunteer: Volunteer = { id: 'v1', name: 'Alice', email: 'alice@example.test', lifecycleStatus: 'active', interviewStatus: 'complete', readinessRank: 1 };
const secondVolunteer: Volunteer = { id: 'v2', name: 'Bob', email: 'bob@example.test', lifecycleStatus: 'active', interviewStatus: 'complete', readinessRank: 2 };
const thirdVolunteer: Volunteer = { id: 'v3', name: 'Cara', email: 'cara@example.test', lifecycleStatus: 'active', interviewStatus: 'complete', readinessRank: 3 };
const center = { id: 'c1', name: 'Opal Senior Center', active: true };
const sessionCenter = { id: center.id, name: center.name };
const session: Session = { id: 's1', kind: 'center', centerId: 'c1', title: 'opal-senior-center', date: '2099-10-06', start: '09:00', end: '10:00', timeZone: 'America/New_York', requiredStaffCount: 1, status: 'locked' };
const univSession: Session = { ...session, id: 'univ100', kind: 'univ100', centerId: null, title: 'UNIV100: Professor Ada Example (Department: Biology, Room 110, Section 0123)' };
const legacySession = { ...session, id: 'legacy', centerId: null, title: 'Center session: Historical name' };
const assignment: ResultOf<'volunteer.dashboard'>['assignments'][number] = { id: 'a1', sessionId: 's1', volunteerId: 'v1', scheduleRevision: 1, status: 'assigned' };
const univAssignment = { ...assignment, id: 'a2', sessionId: univSession.id };
const base = { dataRevision: 7, schedulingInputRevision: 2 };
let callback: (response: { credential: string }) => void;
let requests: Array<{ operation: string; expectedRevision?: number; payload?: unknown }>;
let roles: Array<Role>;
let confirmAnswer: boolean;
let confirmMessage = '';
let previewRevision: number;
let configId: string;
let initialized: number;
let dashboardRead: Promise<void> | undefined;
let volunteerDashboardOverride: Partial<Pick<ResultOf<'volunteer.dashboard'>, 'assignments' | 'assignmentSessions' | 'sessions' | 'centers'>> | undefined;
let insightsGrid: Array<{ weekday: number; start: string; end: string; count: number; volunteers: Array<typeof volunteer> }>;
let syncPending: ResultOf<'admin.sync.read'>['pending'];
let syncVolunteers: ResultOf<'admin.sync.read'>['volunteers'];
let adminVolunteers: Array<Volunteer>;
let volunteerChanges: ResultOf<'admin.volunteer.read'>['changes'];
let volunteerPages: Array<ResultOf<'admin.volunteer.history'>>;
let adminSchedule: ResultOf<'admin.schedule.read'> | undefined;
/** What the fake server's preview returns beyond its defaults: the scheduling inputs the browser computes a proposal from. */
let previewInputs: Partial<ResultOf<'admin.schedule.preview'>>;
/** Pages the fake server returns for `admin.schedule.revisions`, in order, and what it returns when asked to review a restore. */
let revisionPages: Array<ResultOf<'admin.schedule.revisions'>>;
let restorePreview: Omit<ResultOf<'admin.schedule.restore.preview'>, 'dataRevision' | 'schedulingInputRevision'>;
/** Responses held back until released: the first request for each listed operation waits for its promise. */
let gates: Array<{ operation: string; open: Promise<void> }>;
let rerunFailure: { code: string; message: string; details?: unknown } | undefined;
const weeklyAvailability = (...volunteers: Array<Volunteer>) => volunteers.flatMap(item => [1, 2, 3, 4, 5, 6, 7].map(weekday => ({ id: `r-${item.id}-${weekday}`, volunteerId: item.id, weekday: weekday as 1, start: '00:00', end: '23:59', timeZone: 'America/New_York' })));
const unavailableOn = (volunteerId: string, ...dates: Array<string>) => dates.map(date => ({ id: `away-${volunteerId}-${date}`, volunteerId, date, kind: 'unavailable' as const, start: '00:00', end: '23:59', timeZone: 'America/New_York' }));
let changeEmailDelivery: ResultOf<'admin.schedule.emails.read'>['delivery'] | 'unavailable';
const pendingParticipant = (id: string, name: string): ResultOf<'admin.sync.read'>['pending'][number] => ({
  id, name, email: `${id}@example.test`, intervals: [], reason: 'new', resolvable: true, present: true,
  firstSeenAt: '2026-10-13T12:00:00Z', lastSeenAt: '2026-10-13T12:00:00Z',
});
const click = (label: string) => {
  const node = [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === label);
  expect(node, `Missing button ${label}`).toBeDefined(); node!.click();
};
async function settle() { for (let i = 0; i < 8; i++) {await new Promise(resolve => { setTimeout(resolve, 0); });} }
async function mount() {
  await startClient({ confirm: message => { confirmMessage = message; return confirmAnswer; }, prompt: () => '', fetch: async (input, init) => {
    if (input === '/client-config') {return new Response(JSON.stringify({ oauthClientId: configId, timeZone: 'America/New_York' }));}
    const body = JSON.parse(String(init?.body)) as { operation: string; expectedRevision?: number; payload?: { name?: string; email?: string; volunteerId?: string; outputRevision?: number; csv?: string } }; requests.push(body);
    const gate = gates.findIndex(item => item.operation === body.operation);
    if (gate >= 0) {await gates.splice(gate, 1)[0]!.open;}
    if (body.operation === 'admin.schedule.rerun' && rerunFailure) {return new Response(JSON.stringify({ ok: false, error: rerunFailure }));}
    let data: unknown;
    if (body.operation === 'session.me') {data = { ...base, user: { id: 'u1', email: volunteer.email, roles, volunteerId: 'v1', centerIds: ['c1'], active: true }, centers: roles.includes('administrator') || roles.includes('center-contact') ? [center] : [] };}
    else if (body.operation === 'volunteer.dashboard') { await dashboardRead; data = { ...base, volunteer, assignments: [assignment], recurringAvailability: [], availabilityExceptions: [], sessions: [session, univSession], assignmentSessions: [session], centers: [sessionCenter], calendarEnabled: false, ...volunteerDashboardOverride }; }
    else if (body.operation === 'admin.schedule.read' || body.operation === 'admin.schedule.rerun') {data = adminSchedule ?? { ...base, run: null, assignments: [assignment], backups: [], shortfalls: [], sessions: [legacySession, univSession, session, { ...session, id: 's2', title: 'An older readable label', requiredStaffCount: 2 }], volunteers: [volunteer], centers: [sessionCenter], stale: false };}
    else if (body.operation === 'admin.schedule.preview') {data = { ...base, dataRevision: previewRevision, now: '2026-09-01T12:00:00.000Z', cutoverDate: '2027-01-01', publishedRevision: 0,
      sessions: adminSchedule?.sessions ?? [legacySession, univSession, session, { ...session, id: 's2', title: 'An older readable label', requiredStaffCount: 2 }],
      volunteers: [volunteer], recurringAvailability: weeklyAvailability(volunteer), availabilityExceptions: [], published: [], ...previewInputs };}
    else if (body.operation === 'admin.schedule.revisions') {data = revisionPages.shift()!;}
    else if (body.operation === 'admin.schedule.restore.preview') {data = { ...base, schedulingInputRevision: 5, ...restorePreview, outputRevision: body.payload?.outputRevision ?? restorePreview.outputRevision };}
    else if (body.operation === 'admin.import.sessions.preview') {data = { ...base, sessions: [], skipped: [], errors: [{ row: 2, message: `Problem in ${body.payload?.csv}` }], centers: [] };}
    else if (body.operation === 'admin.schedule.restore') {data = { ...base, run: null, assignments: [], backups: [], shortfalls: [], sessions: [session], volunteers: [volunteer], centers: [sessionCenter], stale: false };}
    else if (body.operation === 'admin.schedule.emails.read') {
      if (changeEmailDelivery === 'unavailable') {return new Response(JSON.stringify({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'The database operation could not be completed.' } }));}
      data = { ...base, delivery: changeEmailDelivery };
    }
    else if (body.operation === 'center.candidate.read') {data = { ...base, centers: [center], candidates: [] };}
    else if (body.operation === 'admin.sync.read' || body.operation === 'admin.sync.now') {
      const status = { lastAttemptAt: '2026-10-13T12:00:00Z', lastSuccessAt: '2026-10-13T12:00:00Z', effectiveChangeAt: null, outcome: 'unchanged', diagnostic: null, participantCount: 1, matchedCount: 1, pendingCount: 0 };
      data = body.operation === 'admin.sync.read' ? { ...base, status, pending: syncPending, imports: [], volunteers: syncVolunteers } : { ...base, status };
    }
    else if (body.operation === 'admin.insights.read') {data = { ...base, leftoverVolunteers: [volunteer], grid: insightsGrid };}
    else if (body.operation === 'admin.volunteer.read') {data = { ...base, volunteers: adminVolunteers, changes: volunteerChanges, older: volunteerPages.length ? { occurredAt: volunteerChanges.at(-1)!.occurredAt, id: volunteerChanges.at(-1)!.id } : null };}
    else if (body.operation === 'admin.volunteer.history') {data = volunteerPages.shift()!;}
    else if (body.operation === 'admin.volunteer.create') {
      const payload = body.payload as { name: string; email: string };
      const created = { ...volunteer, id: 'v-new', ...payload, lifecycleStatus: 'newly-joined' as const, interviewStatus: 'incomplete' as const, readinessRank: null };
      adminVolunteers = [...adminVolunteers, created]; data = { ...base, volunteer: created };
    }
    else if (body.operation === 'admin.volunteer.remove') { adminVolunteers = adminVolunteers.map(row => row.id === body.payload?.volunteerId ? { ...row, lifecycleStatus: 'inactive' } : row); data = { ...base, volunteer: adminVolunteers[0] }; }
    else {throw new Error(`Unexpected mutation ${body.operation}`);}
    return new Response(JSON.stringify({ ok: true, data }));
  } });
}
beforeEach(() => {
  document.body.replaceChildren(); const app = document.createElement('div'); app.id = 'app'; document.body.append(app);
  requests = []; roles = ['volunteer']; confirmAnswer = false; confirmMessage = ''; previewRevision = 7; configId = 'fake.apps.googleusercontent.com'; initialized = 0; dashboardRead = undefined; volunteerDashboardOverride = undefined;
  syncPending = []; syncVolunteers = [{ id: volunteer.id, name: volunteer.name, email: volunteer.email }]; adminVolunteers = [volunteer]; volunteerChanges = []; volunteerPages = []; adminSchedule = undefined; previewInputs = {}; rerunFailure = undefined; gates = []; revisionPages = []; restorePreview = { outputRevision: 1, publishedRevision: 3, plan: 'plan-1', added: [], removed: [], kept: [], dropped: [], shortfalls: [], sessions: [], volunteers: [], centers: [] }; changeEmailDelivery = null;
  insightsGrid = [{ weekday: 1, start: '09:00', end: '10:00', count: 1, volunteers: [volunteer] }];
  window.google = { accounts: { id: { initialize(options) { initialized++; callback = options.callback; }, renderButton(node) { node.textContent = 'Google sign-in'; }, disableAutoSelect() {} } } };
});
async function signIn() { await mount(); callback({ credential: 'fake-credential' }); await settle(); }
const currentLabels = () => [...document.querySelectorAll('nav [aria-current="page"]')].map(node => node.textContent);
const scheduleRows = () => [...document.querySelectorAll('.schedule-panel tbody tr')];
const overlapTable = () => [...document.querySelectorAll('table')].find(node => node.querySelector('thead')?.textContent?.includes('Weekday'))!;
const volunteerRowActions = () => [...document.querySelectorAll('.volunteers-panel tbody tr')[0]!.querySelectorAll('button')].map(node => node.textContent);
const volunteerChangeEntry = (id: string, at: string) => ({ id, occurredAt: at, actorId: 'u1', actorEmail: 'admin@example.test', volunteerId: 'v1', volunteerName: 'Alex Example', kind: 'updated' as const, changedFields: [{ field: 'name' as const, before: 'A', after: 'B' }] });
const volunteerRows = () => [...document.querySelectorAll('.volunteers-panel tbody tr')];

const explanations = () => [...document.querySelectorAll('.schedule-panel .shortfall-reasons')].map(node => node.textContent);

const openVersions = async () => {
  const panel = document.querySelector<HTMLDetailsElement>('.schedule-versions')!;
  panel.open = true; panel.dispatchEvent(new Event('toggle')); await settle();
  return panel;
};
const revision = (outputRevision: number, publishedBy: string | null = 'admin@example.test') => ({ outputRevision, publishedAt: '2026-10-04T12:00:00.000Z', publishedBy });
const versionRows = () => [...document.querySelectorAll('.schedule-versions tbody tr')].map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent));

describe('restoring an earlier published schedule', () => {
  beforeEach(() => {
    roles = ['administrator'];
    adminSchedule = { ...base, run: { id: 'run-3', inputRevision: 2, outputRevision: 3, status: 'completed', assignmentIds: [], backupIds: [], shortfalls: [] }, assignments: [], backups: [], shortfalls: [],
      sessions: [session], volunteers: [volunteer, secondVolunteer], centers: [sessionCenter], stale: false };
  });
  it('lists versions only once asked, with who published each, and pages older ones with the cursor', async () => {
    revisionPages = [{ ...base, revisions: [revision(3), revision(2, null)], older: { outputRevision: 2, id: 'run-2' } }, { ...base, revisions: [revision(1, 'other@example.test')], older: null }];
    await signIn(); click('Schedule'); await settle();
    expect(requests.some(request => request.operation === 'admin.schedule.revisions')).toBe(false);
    await openVersions();
    expect(requests.filter(request => request.operation === 'admin.schedule.revisions')).toHaveLength(1);
    expect(versionRows().map(row => [row[0], row[2], row[3]])).toEqual([['3 (published now)', 'admin@example.test', '—'], ['2', 'Unknown', 'Review restore']]);
    click('Show older versions'); await settle();
    expect(requests.filter(request => request.operation === 'admin.schedule.revisions').at(-1)?.payload).toEqual({ before: { outputRevision: 2, id: 'run-2' } });
    expect(versionRows().map(row => row[0])).toEqual(['3 (published now)', '2', '1']);
    expect([...document.querySelectorAll('button')].some(node => node.textContent === 'Show older versions' && !node.hidden)).toBe(false);
  });
  it('shows what a restore would change and drop before anything is saved, then restores what was reviewed', async () => {
    revisionPages = [{ ...base, revisions: [revision(3), revision(1)], older: null }];
    restorePreview = { outputRevision: 1, publishedRevision: 3, plan: 'plan-1', added: [{ sessionId: 's1', volunteerId: 'v1' }], removed: [{ sessionId: 's1', volunteerId: 'v2' }], kept: [],
      dropped: [{ sessionId: 's1', volunteerId: 'v2', reasons: ['started', 'unavailable'] }], shortfalls: [{ sessionId: 's1', required: 1, assigned: 0, missing: 1 }],
      sessions: [session], volunteers: [volunteer, secondVolunteer], centers: [sessionCenter] };
    await signIn(); click('Schedule'); await settle(); await openVersions();
    click('Review restore'); await settle();
    const review = document.querySelector('.restore-review')!.textContent;
    expect(review).toContain('Restore version 1?');
    expect(review).toContain('1 assignment added, 1 assignment removed');
    expect(review).toContain('Added (1)'); expect(review).toContain('Alice · Opal Senior Center · 2099-10-06 · 9:00 AM–10:00 AM');
    expect(review).toContain('Dropped, because it is no longer valid (1)');
    expect(review).toContain('Bob cannot be restored because the session has already started; is not available for the whole session');
    expect(review).toContain('Opal Senior Center · 2099-10-06 · 9:00 AM–10:00 AM: 1 of 1 places unfilled');
    expect(review).not.toContain('Kept as published');
    expect(requests.some(request => request.operation === 'admin.schedule.restore')).toBe(false);

    click('Restore version 1'); await settle();
    expect(confirmMessage).toContain('Restore version 1?');
    expect(requests.some(request => request.operation === 'admin.schedule.restore')).toBe(false);
    confirmAnswer = true; click('Restore version 1'); await settle();
    const restore = requests.find(request => request.operation === 'admin.schedule.restore')!;
    expect(restore.payload).toEqual({ outputRevision: 1, schedulingInputRevision: 5, publishedRevision: 3, plan: 'plan-1' });
    expect(restore.expectedRevision).toBe(base.dataRevision);
    expect(document.querySelector('[role=status], .status')?.textContent).toContain('Version 1 has been restored as a new published version.');
  });
  it('shows the version reviewed last when an earlier review answers late', async () => {
    revisionPages = [{ ...base, revisions: [revision(3), revision(2), revision(1)], older: null }];
    await signIn(); click('Schedule'); await settle(); await openVersions();
    let release!: () => void;
    gates.push({ operation: 'admin.schedule.restore.preview', open: new Promise<void>(resolve => { release = resolve; }) });
    const [first, second] = [...document.querySelectorAll<HTMLButtonElement>('.schedule-versions tbody button')];
    first!.click(); await settle();
    second!.click(); await settle();
    expect(document.querySelector('.restore-review')?.textContent).toContain('Restore version 1?');
    release(); await settle();
    expect(document.querySelector('.restore-review')?.textContent).toContain('Restore version 1?');
    expect(document.querySelector('.restore-review')?.textContent).not.toContain('Restore version 2?');
  });
  it('keeps a cancelled review closed when another review answers late', async () => {
    revisionPages = [{ ...base, revisions: [revision(3), revision(2), revision(1)], older: null }];
    await signIn(); click('Schedule'); await settle(); await openVersions();
    const [first, second] = [...document.querySelectorAll<HTMLButtonElement>('.schedule-versions tbody button')];
    first!.click(); await settle();
    let release!: () => void;
    gates.push({ operation: 'admin.schedule.restore.preview', open: new Promise<void>(resolve => { release = resolve; }) });
    second!.click(); await settle();
    click('Cancel'); await settle();
    release(); await settle();
    expect(document.querySelector('.restore-review')?.textContent).toBe('');
  });
  it('says plainly when restoring would change nothing and lets the administrator cancel', async () => {
    revisionPages = [{ ...base, revisions: [revision(3), revision(1)], older: null }];
    await signIn(); click('Schedule'); await settle(); await openVersions();
    click('Review restore'); await settle();
    expect(document.querySelector('.restore-review')?.textContent).toContain('Restoring would not change any upcoming assignment.');
    click('Cancel'); await settle();
    expect(document.querySelector('.restore-review')?.textContent).toBe('');
  });
});

describe('client DOM behaviors', () => {
  it('keeps edits entered while Reload view is waiting for saved data', async () => {
    await signIn();
    let release!: () => void;
    dashboardRead = new Promise<void>(resolve => { release = resolve; });
    click('Reload view'); await settle();
    const date = document.querySelector<HTMLInputElement>('input[type=date]')!;
    date.value = '2099-10-20'; date.dispatchEvent(new Event('input', { bubbles: true }));
    release(); await settle();
    expect(document.querySelector<HTMLInputElement>('input[type=date]')?.value).toBe('2099-10-20');
    expect(document.querySelector('[role=alert]')?.textContent).toContain('newer edits were kept');
  });
  it('shows a rejected sign-in explanation and lets the user try again', async () => {
    await startClient({ fetch: async input => new Response(JSON.stringify(input === '/client-config'
      ? { oauthClientId: configId }
      : { ok: false, error: { code: 'UNAUTHORIZED', message: 'This account is not active.' } })) });
    callback({ credential: 'synthetic-credential' }); await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('This account is not active.');
    expect(document.body.textContent).toContain('Welcome back');
    expect(document.querySelector('nav')?.textContent).toBe('');
    await signIn();
    expect(document.querySelector('nav')?.textContent).toContain('My availability');
  });
  it('shows a clear unconfigured state without initializing Google for placeholders', async () => {
    configId = 'replace-with-public-google-client-id'; await mount();
    expect(document.body.textContent).toContain('Google sign-in is not configured yet'); expect(initialized).toBe(0);
  });
  it.each<{ authorizedRoles: Array<Role>; views: Array<[string, string]> }>([
    { authorizedRoles: ['volunteer'], views: [['My availability', 'Your assignments']] },
    { authorizedRoles: ['administrator'], views: [['Schedule', 'Session schedule'], ['Availability sync', 'Availability sync'], ['Insights', 'Volunteers with time to give'], ['Volunteers', 'Volunteers'], ['Add sessions', 'Add sessions from a CSV'], ['Center proposals', 'New proposal']] },
    { authorizedRoles: ['center-contact'], views: [['Center proposals', 'New proposal']] },
    { authorizedRoles: ['volunteer', 'administrator'], views: [['My availability', 'Your assignments'], ['Schedule', 'Session schedule'], ['Availability sync', 'Availability sync'], ['Insights', 'Volunteers with time to give'], ['Volunteers', 'Volunteers'], ['Add sessions', 'Add sessions from a CSV'], ['Center proposals', 'New proposal']] },
    { authorizedRoles: ['volunteer', 'center-contact'], views: [['My availability', 'Your assignments'], ['Center proposals', 'New proposal']] },
    { authorizedRoles: ['administrator', 'center-contact'], views: [['Schedule', 'Session schedule'], ['Availability sync', 'Availability sync'], ['Insights', 'Volunteers with time to give'], ['Volunteers', 'Volunteers'], ['Add sessions', 'Add sessions from a CSV'], ['Center proposals', 'New proposal']] },
    { authorizedRoles: ['center-contact', 'administrator', 'volunteer'], views: [['My availability', 'Your assignments'], ['Schedule', 'Session schedule'], ['Availability sync', 'Availability sync'], ['Insights', 'Volunteers with time to give'], ['Volunteers', 'Volunteers'], ['Add sessions', 'Add sessions from a CSV'], ['Center proposals', 'New proposal']] },
  ])('navigates and reloads exactly the authorized views for $authorizedRoles', async ({ authorizedRoles, views }) => {
    roles = authorizedRoles; await signIn();
    expect([...document.querySelectorAll('nav button')].map(node => node.textContent)).toEqual([...views.map(([label]) => label), 'Reload view']);
    expect(currentLabels()).toEqual([views[0]![0]]);
    for (const [label, heading] of views) {
      click(label); await settle();
      expect(currentLabels()).toEqual([label]);
      expect(document.querySelector('.content h2')?.textContent).toBe(heading);
      click('Reload view'); await settle();
      expect(currentLabels()).toEqual([label]);
      expect(document.querySelector('.content h2')?.textContent).toBe(heading);
    }
    click('Sign out'); await settle();
    expect(document.querySelector('nav')?.textContent).toBe('');
    expect(currentLabels()).toEqual([]);
    expect(document.querySelector('.content h2')?.textContent).toBe('Welcome back');
    roles = ['volunteer']; callback({ credential: 'another-credential' }); await settle();
    expect([...document.querySelectorAll('nav button')].map(node => node.textContent)).toEqual(['My availability', 'Reload view']);
    expect(currentLabels()).toEqual(['My availability']);
  });
  it('does not send a cancellation when confirmation is dismissed', async () => {
    await signIn(); click('Cancel assignment'); await settle();
    expect(confirmMessage).toContain('Opal Senior Center');
    expect(confirmMessage).not.toContain('opal-senior-center');
    expect(requests.some(item => item.operation === 'volunteer.assignment.cancel')).toBe(false);
  });
  it('uses referenced center names in volunteer assignments and upcoming sessions', async () => {
    roles = ['volunteer']; await signIn();
    expect(document.querySelector('.assignments-panel tbody')?.textContent).toContain('Opal Senior Center');
    expect(document.querySelector('.assignments-panel tbody')?.textContent).not.toContain('opal-senior-center');
    const upcoming = [...document.querySelectorAll('h2')].find(node => node.textContent === 'Upcoming sessions');
    expect(upcoming?.parentElement?.querySelector('tbody')?.textContent).toContain('Opal Senior Center');
    expect(upcoming?.parentElement?.querySelector('tbody')?.textContent).toContain('UNIV100-0123: Professor Ada Example');
    expect(document.body.textContent).not.toContain('opal-senior-center');
  });
  it('shows started assignments from their assignment details while Upcoming stays future-only', async () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const startedCenter: Session = { ...session, id: 'started-center', title: 'opal-senior-center', date: today, start: '07:00', end: '08:00' };
    const startedUniv: Session = { ...univSession, id: 'started-univ', date: today, start: '07:00', end: '08:00' };
    const futureSession: Session = { ...session, id: 'future-center', date: '2099-10-06' };
    volunteerDashboardOverride = {
      assignments: [{ ...assignment, sessionId: startedCenter.id }, { ...univAssignment, sessionId: startedUniv.id }],
      assignmentSessions: [startedCenter, startedUniv], sessions: [futureSession], centers: [sessionCenter],
    };
    await signIn();

    const assignmentRows = [...document.querySelectorAll<HTMLTableRowElement>('.assignments-panel tbody tr')];
    expect(assignmentRows).toHaveLength(2);
    expect(assignmentRows[0]?.textContent).toContain('Opal Senior Center');
    expect(assignmentRows[1]?.textContent).toContain('UNIV100-0123: Professor Ada Example');
    expect(assignmentRows.map(row => row.cells[0]?.textContent)).not.toContain('Session');

    const upcoming = [...document.querySelectorAll('h2')].find(node => node.textContent === 'Upcoming sessions');
    const upcomingRows = upcoming?.parentElement?.querySelectorAll('tbody tr');
    expect(upcomingRows).toHaveLength(1);
    expect(upcoming?.parentElement?.querySelector('tbody')?.textContent).toContain('2099-10-06');
    expect(upcoming?.parentElement?.querySelector('tbody')?.textContent).not.toContain('UNIV100-0123: Professor Ada Example');
  });
  it('publishes with the reviewed preview revision after explicit confirmation', async () => {
    roles = ['administrator']; confirmAnswer = true; await signIn();
    expect(document.querySelector('[role=alert]')?.textContent).toBe('');
    expect(document.querySelector('tbody tr:last-child td:last-child')?.textContent).toBe('2');
    expect(document.querySelector('tbody')?.textContent).toContain('Opal Senior Center');
    expect(document.querySelector('tbody')?.textContent).toContain('Historical name');
    expect(document.querySelector('tbody')?.textContent).toContain('UNIV100-0123: Professor Ada Example');
    expect(document.querySelector('tbody')?.textContent).not.toContain('Center session:');
    expect(document.querySelector('tbody')?.textContent).not.toContain('opal-senior-center');
    expect(document.querySelector('tbody')?.textContent).not.toContain('An older readable label');
    click('Preview schedule'); await settle(); click('Preview'); await settle();
    expect(document.querySelector('tbody tr:last-child td:last-child .shortfall')?.textContent).toBe('2');
    expect(document.querySelector('tbody')?.textContent).toContain('Opal Senior Center');
    expect(document.querySelector('tbody')?.textContent).toContain('Historical name');
    expect(document.querySelector('tbody')?.textContent).toContain('UNIV100-0123: Professor Ada Example');
    expect(document.querySelector('tbody')?.textContent).not.toContain('Center session:');
    expect(document.querySelector('tbody')?.textContent).not.toContain('opal-senior-center');
    expect(document.querySelector('tbody')?.textContent).not.toContain('An older readable label');
    expect(document.querySelectorAll('table')).toHaveLength(1);
    expect(document.querySelector('h2')?.textContent).toBe('Schedule preview');
    expect(document.querySelector<HTMLElement>('.schedule-search-limit')?.hidden).toBe(true);
    click('Published'); await settle();
    expect(document.querySelectorAll('table')).toHaveLength(1);
    expect(document.querySelector('h2')?.textContent).toBe('Session schedule');
    click('Refresh preview'); await settle(); click('Publish schedule'); await settle();
    expect(requests.find(item => item.operation === 'admin.schedule.rerun')?.expectedRevision).toBe(7);
  });
  it('publishes the proposal it computed from the preview inputs, with the revisions the preview read', async () => {
    roles = ['administrator']; confirmAnswer = true;
    previewInputs = { schedulingInputRevision: 5, publishedRevision: 3, volunteers: [volunteer, secondVolunteer], recurringAvailability: weeklyAvailability(volunteer, secondVolunteer),
      availabilityExceptions: unavailableOn('v1', '2099-10-06') };
    await signIn(); click('Preview schedule'); await settle(); click('Publish schedule'); await settle();
    const publication = requests.find(item => item.operation === 'admin.schedule.rerun');
    // Alice is away, so Bob takes the first of the three sessions that share the hour; he cannot also take the other two, which overlap it.
    expect(publication?.payload).toEqual({ schedulingInputRevision: 5, publishedRevision: 3, cutoverDate: '2027-01-01', assignments: [{ sessionId: 'legacy', volunteerIds: ['v2'] }] });
  });
  it('lists the scheduling rules a rejected publication broke', async () => {
    roles = ['administrator']; confirmAnswer = true;
    rerunFailure = { code: 'CONFLICT', message: 'The schedule breaks 2 scheduling rules. Review the list, then preview the schedule again.',
      details: { violations: [{ rule: 'weekly-ceiling', sessionId: 's1', volunteerId: 'v1' }, { rule: 'overlap', sessionId: 's2', volunteerId: 'v1', otherSessionId: 's1' }], total: 3 } };
    await signIn(); click('Preview schedule'); await settle(); click('Publish schedule'); await settle();
    const items = [...document.querySelectorAll('.schedule-rejection li')].map(item => item.textContent);
    expect(items).toEqual([
      'Alice would have more than 3 sessions that week (Opal Senior Center · 2099-10-06 · 9:00 AM–10:00 AM).',
      'Alice is also assigned to an overlapping session (Opal Senior Center · 2099-10-06 · 9:00 AM–10:00 AM, with Opal Senior Center · 2099-10-06 · 9:00 AM–10:00 AM).']);
    expect(document.querySelector('.schedule-rejection')?.textContent).toContain('And 1 more.');
    expect(document.querySelector('[role=alert]')?.textContent).toContain('The schedule breaks 2 scheduling rules');
    click('Refresh preview'); await settle();
    expect(document.querySelector<HTMLElement>('.schedule-rejection')?.hidden).toBe(true);
  });
  it('shows administrators schedule change emails that are waiting or could not be sent', async () => {
    roles = ['administrator'];
    changeEmailDelivery = { scheduleRevision: 4, sent: 3, pending: 1, failed: [
      { volunteerId: 'v1', volunteerName: 'Alice', recipient: 'alice@example.test', attempts: 3, lastAttemptAt: '2026-10-04T12:12:00.000Z' },
      { volunteerId: 'v2', volunteerName: 'Bob', recipient: 'bob@example.test', attempts: 3, lastAttemptAt: '2026-10-04T12:12:00.000Z' },
    ] };
    await signIn(); click('Schedule'); await settle();
    const notices = [...document.querySelectorAll('.change-email-status')].map(node => node.textContent);
    expect(notices).toEqual([
      'Version 4 change emails could not be sent to 2 volunteers after 3 attempts: Alice (alice@example.test), Bob (bob@example.test). Contact them directly.',
      'Version 4 change emails: 1 waiting to send.',
    ]);
  });
  it('stays quiet when change emails were all sent, and says when their status is unavailable', async () => {
    roles = ['administrator'];
    changeEmailDelivery = { scheduleRevision: 4, sent: 3, pending: 0, failed: [] };
    await signIn(); click('Schedule'); await settle();
    expect(document.querySelector('.change-email-status')).toBeNull();
    changeEmailDelivery = 'unavailable';
    click('Reload view'); await settle();
    expect([...document.querySelectorAll('.change-email-status')].map(node => node.textContent)).toEqual(['Change email delivery status is unavailable. Reload view to try again.']);
    expect(document.querySelector('table')).not.toBeNull();
  });
  it('groups published rows from published staffing and rebuilds preview groups from preview staffing', async () => {
    roles = ['administrator'];
    const sessions: ResultOf<'admin.schedule.read'>['sessions'] = ['2026-10-02', '2026-10-09', '2026-10-16'].map((date, index) => ({ ...session, id: `weekly-${index}`, date }));
    const publishedBackups = sessions.flatMap(item => [
      { id: `backup-a-${item.id}`, sessionId: item.id, volunteerId: 'v2', scheduleRevision: 1, position: 1, status: 'available' as const },
      { id: `backup-b-${item.id}`, sessionId: item.id, volunteerId: 'v3', scheduleRevision: 1, position: 2, status: 'available' as const },
    ]);
    adminSchedule = { ...base, run: null, sessions, assignments: sessions.map(item => ({ id: `assignment-${item.id}`, sessionId: item.id, volunteerId: 'v1', scheduleRevision: 1, status: 'assigned' as const })), backups: publishedBackups, shortfalls: [], volunteers: [volunteer, secondVolunteer, thirdVolunteer], centers: [sessionCenter], stale: false };
    // Alice is away on the second date, so Bob replaces her there; everything else keeps its published staffing.
    const people = { volunteers: [volunteer, secondVolunteer, thirdVolunteer], recurringAvailability: weeklyAvailability(volunteer, secondVolunteer, thirdVolunteer), publishedRevision: 1,
      published: sessions.map(item => ({ sessionId: item.id, volunteerId: 'v1' })) };
    previewInputs = { ...people, availabilityExceptions: unavailableOn('v1', '2026-10-09') };
    await signIn();

    expect(scheduleRows()).toHaveLength(1);
    expect(scheduleRows()[0]?.textContent).toContain('Friday');
    expect(scheduleRows()[0]?.querySelector('details summary')?.textContent).toContain('3 dates');

    click('Preview schedule'); await settle(); click('Preview'); await settle();
    expect(scheduleRows()).toHaveLength(3);
    expect(document.querySelector('.schedule-panel tbody')?.textContent).toContain('2026-10-09');
    click('Published'); await settle();
    expect(scheduleRows()).toHaveLength(1);
    expect(scheduleRows()[0]?.querySelector('details summary')?.textContent).toContain('3 dates');

    // Only the backups differ now: Bob is away on the second date, so Cara alone backs it up.
    previewInputs = { ...people, availabilityExceptions: unavailableOn('v2', '2026-10-09') };
    click('Refresh preview'); await settle(); click('Preview'); await settle();
    expect(scheduleRows()).toHaveLength(3);
    click('Published'); await settle();
    expect(scheduleRows()).toHaveLength(1);
  });
  it('keeps a reviewed preview while switching between date-level changes and the current schedule', async () => {
    roles = ['administrator']; confirmAnswer = true;
    const sessions = ['2026-10-02', '2026-10-09', '2026-10-16'].map((date, i) => ({ ...session, id: `diff-${i}`, date }));
    adminSchedule = { ...base, run: null, sessions, assignments: sessions.map(item => ({ ...assignment, id: `a-${item.id}`, sessionId: item.id })), backups: [], shortfalls: [], volunteers: [volunteer], centers: [sessionCenter], stale: false };
    // Alice is away on every date and no one else is available, so the preview empties the schedule.
    previewInputs = { publishedRevision: 1, published: sessions.map(item => ({ sessionId: item.id, volunteerId: 'v1' })), availabilityExceptions: unavailableOn('v1', ...sessions.map(item => item.date)) };
    await signIn(); click('Preview schedule'); await settle();
    expect(document.querySelector('.schedule-segments button[aria-pressed="true"]')?.textContent).toBe('Changes · 1');
    expect(document.querySelector('.schedule-change-summary')?.textContent).toContain('3 dates now unfilled');
    expect(document.querySelector('.schedule-diff tbody')?.textContent).toContain('Unassigned');
    expect(document.querySelector('.schedule-diff s')?.textContent).toBe(volunteer.name);
    click('Published'); await settle();
    expect(document.querySelector('tbody')?.textContent).toContain(volunteer.name);
    click('Preview'); await settle();
    expect(document.querySelector('tbody')?.textContent).not.toContain(volunteer.name);
    click('Changes · 1'); await settle();
    expect(document.querySelector('.schedule-diff')).not.toBeNull();
    expect(requests.filter(item => item.operation === 'admin.schedule.preview')).toHaveLength(1);
    click('Publish schedule'); await settle();
    expect(requests.find(item => item.operation === 'admin.schedule.rerun')?.expectedRevision).toBe(7);
  });
  it('explains each shortfall in the published schedule and in the preview, and says when reasons were not recorded', async () => {
    roles = ['administrator'];
    const sessions = ['2026-10-02', '2026-10-09'].map((date, i) => ({ ...session, id: `short-${i}`, date }));
    const shortfalls = [
      { sessionId: 'short-0', required: 1, assigned: 0, missing: 1, reasons: { available: 3, counts: { 'weekly-limit': 2, 'travel-buffer': 1 } } },
      { sessionId: 'short-1', required: 1, assigned: 0, missing: 1 },
    ];
    adminSchedule = { ...base, run: null, sessions, assignments: [], backups: [], shortfalls, volunteers: [volunteer], centers: [sessionCenter], stale: false };
    previewInputs = { publishedRevision: 1, published: [], availabilityExceptions: unavailableOn('v1', ...sessions.map(item => item.date)) };
    await signIn();
    expect(explanations()).toEqual(['Short 1 of 1. 3 available: 1 blocked by travel buffer, 2 at weekly limit.', 'Short 1 of 1. Reasons were not recorded for this schedule.']);
    expect(document.querySelector('.schedule-panel .has-shortfall')?.textContent).toBe('1');
    click('Preview schedule'); await settle(); click('Preview'); await settle();
    expect(explanations()).toEqual(['Short 1 of 1. No one available.', 'Short 1 of 1. No one available.']);
  });
  it('blocks publication if preview and displayed session revisions differ', async () => {
    roles = ['administrator']; previewRevision = 8; confirmAnswer = true; await signIn(); click('Preview schedule'); await settle();
    const publish = [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === 'Publish schedule'); expect(publish?.disabled).toBe(true);
    expect(document.body.textContent).toContain('Reload this view'); expect(requests.some(item => item.operation === 'admin.schedule.rerun')).toBe(false);
  });
  it('sorts overlap rows and keeps them aligned with heatmap selection and refreshed data', async () => {
    roles = ['administrator'];
    insightsGrid = [
      { weekday: 5, start: '11:00', end: '12:00', count: 0, volunteers: [] },
      { weekday: 2, start: '08:30', end: '09:00', count: 2, volunteers: [volunteer, thirdVolunteer] },
      { weekday: 1, start: '10:00', end: '11:00', count: 1, volunteers: [volunteer] },
      { weekday: 1, start: '09:00', end: '10:00', count: 2, volunteers: [volunteer, secondVolunteer] },
    ];
    await signIn(); click('Insights'); await settle();

    const tableRows = () => [...overlapTable().querySelectorAll('tbody tr')].map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent ?? ''));
    expect(overlapTable().closest('.table-scroll')).not.toBeNull();
    expect(overlapTable().classList.contains('overlap-table')).toBe(true);
    expect(tableRows()).toEqual([
      ['Monday', '9:00 AM–10:00 AM', '2', 'Alice, Bob'],
      ['Monday', '10:00 AM–11:00 AM', '1', 'Alice'],
      ['Tuesday', '8:30 AM–9:00 AM', '2', 'Alice, Cara'],
      ['Friday', '11:00 AM–12:00 PM', '0', '—'],
    ]);

    const sortLabel = [...document.querySelectorAll('label.field')].find(label => label.textContent?.includes('Sort overlap intervals by'));
    expect(sortLabel).toBeDefined();
    const sort = sortLabel!.querySelector('select')!;
    sort.value = 'count'; sort.dispatchEvent(new Event('change', { bubbles: true }));
    expect(tableRows().map(row => [row[0], row[1], row[2]])).toEqual([
      ['Monday', '9:00 AM–10:00 AM', '2'],
      ['Tuesday', '8:30 AM–9:00 AM', '2'],
      ['Monday', '10:00 AM–11:00 AM', '1'],
      ['Friday', '11:00 AM–12:00 PM', '0'],
    ]);
    const selectedRow = tableRows().find(row => row[0] === 'Monday' && row[1] === '9:00 AM–10:00 AM')!;
    click(`${selectedRow[1]} · ${selectedRow[2]}`); await settle();
    expect(document.querySelector('.cell-details h3')?.textContent).toBe(`${selectedRow[0]} · ${selectedRow[1]}`);
    expect(document.querySelector('.cell-details')?.textContent).toContain(`${selectedRow[2]} volunteers available`);
    expect([...document.querySelectorAll('.cell-details li')].map(item => item.textContent)).toEqual(selectedRow[3]!.split(', '));

    insightsGrid = [{ weekday: 3, start: '13:00', end: '14:30', count: 1, volunteers: [thirdVolunteer] }];
    click('Reload view'); await settle();
    const refreshedRow = tableRows()[0]!;
    expect(refreshedRow).toEqual(['Wednesday', '1:00 PM–2:30 PM', '1', 'Cara']);
    expect([...document.querySelectorAll('.heatmap-cell')].map(item => item.getAttribute('aria-label'))).toEqual([`${refreshedRow[0]} ${refreshedRow[1]!.replace('–', ' to ')}, ${refreshedRow[2]} available volunteers`]);
    click(`${refreshedRow[1]} · ${refreshedRow[2]}`); await settle();
    expect([...document.querySelectorAll('.cell-details li')].map(item => item.textContent)).toEqual(refreshedRow[3]!.split(', '));
  });
  it('explains when overlap data is empty or has no available volunteers', async () => {
    roles = ['administrator']; insightsGrid = []; await signIn(); click('Insights'); await settle();
    expect(document.body.textContent).toContain('No availability intervals to show.');
    expect(document.body.textContent).toContain('No overlap intervals are available.');

    insightsGrid = [{ weekday: 1, start: '09:00', end: '09:30', count: 0, volunteers: [] }];
    click('Reload view'); await settle();
    expect(document.body.textContent).toContain('No volunteers are available during the listed intervals.');
    click('9:00 AM–9:30 AM · 0'); await settle();
    expect(document.querySelector('.cell-details')?.textContent).toContain('No volunteers are available in this interval.');
  });
  it('synchronizes matched participants without requiring preview, mapping or promotion', async () => {
    roles = ['administrator']; await signIn(); click('Availability sync'); await settle();
    expect(document.body.textContent).toContain('All current participants are matched. No links are needed.');
    click('Sync now'); await settle();
    expect(document.body.textContent).toContain('Availability is up to date.');
    expect(requests.some(item => item.operation === 'admin.sync.now')).toBe(true);
    expect(requests.some(item => item.operation.includes('promote') || item.operation.includes('whenIsGood.preview'))).toBe(false);
  });

  it('lists Volunteers tab rows in the same deterministic order as roster link choices', async () => {
    roles = ['administrator'];
    adminVolunteers = [
      { ...volunteer, id: 'v-z', name: 'alex Morgan', email: 'z@example.test' },
      { ...volunteer, id: 'v-tie-z', name: 'Alex Morgan', email: 'a@example.test' },
      { ...volunteer, id: 'v-tie-a', name: 'ALEx Morgan', email: 'a@example.test' },
      { ...volunteer, id: 'v-last', name: 'zoe Example', email: 'zoe@example.test' },
      { ...volunteer, id: 'v-first', name: 'Ada Example', email: 'ada@example.test' },
    ];
    await signIn(); click('Volunteers'); await settle();

    expect([...document.querySelectorAll<HTMLButtonElement>('.volunteers-panel button[data-focus-key]')].map(node => node.dataset.focusKey))
      .toEqual(['volunteer-v-first', 'volunteer-v-tie-a', 'volunteer-v-tie-z', 'volunteer-v-z', 'volunteer-v-last']);
  });

  it('adds a volunteer from the Volunteers tab, shows it in the list and moves focus to its Edit button', async () => {
    roles = ['administrator']; await signIn(); click('Volunteers'); await settle();
    const [name, email] = [...document.querySelectorAll<HTMLInputElement>('.volunteers-panel form[aria-label="Add volunteer"] input')];
    name!.value = 'Frankie Example'; email!.value = 'frankie@example.test';
    document.querySelector<HTMLFormElement>('.volunteers-panel form[aria-label="Add volunteer"]')!.requestSubmit(); await settle();
    expect(requests.find(item => item.operation === 'admin.volunteer.create')).toMatchObject({ payload: { name: 'Frankie Example', email: 'frankie@example.test' }, expectedRevision: 7 });
    expect(document.body.textContent).toContain('Volunteer added.');
    expect([...document.querySelectorAll('.volunteers-panel tbody tr')].map(row => row.textContent)).toEqual(expect.arrayContaining([expect.stringContaining('frankie@example.test')]));
    expect(document.activeElement).toBe(document.querySelector('[data-focus-key="volunteer-v-new"]'));
  });

  it('shows the change history below the roster in the order received, with administrator and before/after values', async () => {
    roles = ['administrator'];
    volunteerChanges = [
      { id: 'c2', occurredAt: '2026-10-04T14:00:00.000Z', actorId: 'u1', actorEmail: 'admin@example.test', volunteerId: 'v1', volunteerName: 'Alex Example', kind: 'removed', changedFields: [{ field: 'status', before: 'active', after: 'inactive' }] },
      { id: 'c1', occurredAt: '2026-10-04T13:00:00.000Z', actorId: 'u2', actorEmail: 'other@example.test', volunteerId: 'v1', volunteerName: 'Alex Example', kind: 'updated', changedFields: [{ field: 'email', before: 'old@example.test', after: 'new@example.test' }] },
    ];
    await signIn(); click('Volunteers'); await settle();
    expect(document.querySelector('.volunteers-panel')!.textContent).not.toContain('Change history');
    const rows = [...document.querySelectorAll('.volunteer-changes tbody tr')].map(row => row.textContent);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('admin@example.test'); expect(rows[0]).toContain('Removed'); expect(rows[0]).toContain('status: active → inactive');
    expect(rows[1]).toContain('other@example.test'); expect(rows[1]).toContain('Updated'); expect(rows[1]).toContain('email: old@example.test → new@example.test');
  });

  it('restores a volunteer row with both Edit and Remove after cancelling an edit', async () => {
    roles = ['administrator']; await signIn(); click('Volunteers'); await settle();
    expect(volunteerRowActions()).toEqual(['Edit', 'Remove']);
    click('Edit'); await settle(); click('Cancel'); await settle();
    expect(volunteerRowActions()).toEqual(['Edit', 'Remove']);
    expect(document.activeElement?.textContent).toBe('Edit');
    expect(requests.some(item => item.operation === 'admin.volunteer.update')).toBe(false);
  });

  it('describes the changes shown, and fetches the next older page with the cursor when asked', async () => {
    roles = ['administrator'];
    volunteerChanges = [volunteerChangeEntry('c3', '2026-10-04T15:00:00.000Z'), volunteerChangeEntry('c2', '2026-10-04T14:00:00.000Z')];
    volunteerPages = [{ dataRevision: 7, schedulingInputRevision: 7, changes: [volunteerChangeEntry('c1', '2026-10-04T13:00:00.000Z')], older: null }];
    await signIn(); click('Volunteers'); await settle();
    const panel = document.querySelector('.volunteer-changes')!;
    expect(panel.textContent).toContain('Showing the newest 2 changes.'); expect(panel.textContent).not.toMatch(/Every add/);
    expect(panel.querySelectorAll('tbody tr')).toHaveLength(2);
    const more = [...panel.querySelectorAll('button')].find(node => node.textContent === 'Show older')!;
    expect(more.hidden).toBe(false);
    more.click(); await settle();
    expect(requests.find(item => item.operation === 'admin.volunteer.history')).toMatchObject({ payload: { before: { occurredAt: '2026-10-04T14:00:00.000Z', id: 'c2' } } });
    expect([...panel.querySelectorAll('tbody tr')].map(row => row.textContent)).toHaveLength(3);
    expect(panel.textContent).toContain('Showing all 3 changes.'); expect(more.hidden).toBe(true);
  });

  it('says so when no volunteer changes have been recorded', async () => {
    roles = ['administrator']; await signIn(); click('Volunteers'); await settle();
    expect(document.querySelector('.volunteer-changes')!.textContent).toContain('No changes recorded yet.');
  });

  it('removes a volunteer only after confirming they will be marked inactive, and offers no removal for inactive volunteers', async () => {
    roles = ['administrator'];
    adminVolunteers = [{ ...volunteer, id: 'v-active', name: 'Ada Example' }, { ...volunteer, id: 'v-gone', name: 'Zed Example', lifecycleStatus: 'inactive' }];
    await signIn(); click('Volunteers'); await settle();
    expect(volunteerRows().map(row => [...row.querySelectorAll('button')].map(node => node.textContent))).toEqual([['Edit', 'Remove'], ['Edit']]);
    click('Remove'); await settle();
    expect(confirmMessage).toContain('Ada Example'); expect(confirmMessage).toContain('inactive');
    expect(requests.some(item => item.operation === 'admin.volunteer.remove')).toBe(false);
    confirmAnswer = true; click('Remove'); await settle();
    expect(requests.find(item => item.operation === 'admin.volunteer.remove')).toMatchObject({ payload: { volunteerId: 'v-active' } });
    expect(volunteerRows().map(row => row.textContent)).toEqual([expect.stringContaining('inactive'), expect.stringContaining('inactive')]);
    expect(document.querySelectorAll('.volunteers-panel tbody button')).toHaveLength(2);
  });

  it('keeps roster link choices alphabetized with deterministic ties in every pending participant picker', async () => {
    roles = ['administrator'];
    syncVolunteers = [
      { id: 'v-z', name: 'alex Morgan', email: 'z@example.test' },
      { id: 'v-tie-z', name: 'Alex Morgan', email: 'a@example.test' },
      { id: 'v-tie-a', name: 'ALEx Morgan', email: 'a@example.test' },
      { id: 'v-last', name: 'zoe Example', email: 'zoe@example.test' },
      { id: 'v-first', name: 'Ada Example', email: 'ada@example.test' },
    ];
    syncPending = [pendingParticipant('p-one', 'New participant one'), pendingParticipant('p-two', 'New participant two')];
    await signIn(); click('Availability sync'); await settle();

    const pickers = [...document.querySelectorAll<HTMLSelectElement>('select[data-participant-id]')];
    expect(pickers).toHaveLength(2);
    for (const picker of pickers) {
      expect([...picker.options].map(option => option.value)).toEqual(['', 'v-first', 'v-tie-a', 'v-tie-z', 'v-z', 'v-last']);
      expect([...picker.options].map(option => option.textContent)).toEqual([
        'Choose a volunteer', 'Ada Example (ada@example.test)', 'ALEx Morgan (a@example.test)',
        'Alex Morgan (a@example.test)', 'alex Morgan (z@example.test)', 'zoe Example (zoe@example.test)',
      ]);
    }
    pickers[0]!.value = 'v-z';
    pickers[0]!.dispatchEvent(new Event('change', { bubbles: true }));
    expect(pickers[0]!.value).toBe('v-z');
  });
});

const choose = (name: string) => {
  const input = document.querySelector<HTMLInputElement>('.session-import-panel input[type=file]')!;
  // The fake file list is not seen by the DOM's own required-file check.
  input.required = false;
  Object.defineProperty(input, 'files', { configurable: true, value: [new File([name], `${name}.csv`, { type: 'text/csv' })] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
};
const submit = () => document.querySelector<HTMLFormElement>('.session-import-panel form')!.dispatchEvent(new Event('submit', { cancelable: true }));

describe('previewing a session CSV', () => {
  beforeEach(() => { roles = ['administrator']; });
  it('shows the preview of the file chosen last, not an earlier file that answers late', async () => {
    await signIn(); click('Add sessions'); await settle();
    let release!: () => void;
    gates.push({ operation: 'admin.import.sessions.preview', open: new Promise<void>(resolve => { release = resolve; }) });
    choose('first'); submit(); await settle();
    choose('second'); await settle();
    release(); await settle();
    expect(document.querySelector('.session-import-result')?.textContent).toBe('');
    submit(); await settle();
    expect(document.querySelector('.session-import-result')?.textContent).toContain('Problem in second');
    expect(document.querySelector('.session-import-result')?.textContent).not.toContain('Problem in first');
  });
});
