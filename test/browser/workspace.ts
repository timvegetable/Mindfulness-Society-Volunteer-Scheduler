import '../../src/client/style.css';
import { Schema } from 'effect';
import { payloadSchemas } from '../../src/shared/api/schemas';
import { startClient } from '../../src/client/app';
import { sessionsStartingAfter, weekdayOf } from '../../src/shared/domain/availability';
import { planSessionCsv } from '../../src/shared/imports/sessionsCsv';
import { sessionCenters } from '../../src/shared/domain/session-label';
import type { ResultOf } from '../../src/shared/api/schemas';

const revisions = { dataRevision: 1, schedulingInputRevision: 1 };
const center = { id: 'synthetic-center', name: 'Synthetic Center', active: true };
const sessionCenter = { id: center.id, name: center.name };
const query = new URLSearchParams(location.search);
const elapsedComparison = query.has('elapsed-comparison');
const futureEmpty = query.has('future-empty');
const futureCutoff = futureEmpty || elapsedComparison;
const weeklySchedule = query.has('weekly-schedule');
const rotatingWeeklySchedule = query.has('rotating-weekly');
const springCrowd = query.has('spring-crowd');
const volunteers = Array.from({ length: 40 }, (_, i) => ({
  id: `synthetic-v${i}`, name: `Synthetic Volunteer ${String(i + 1).padStart(2, '0')}`,
  email: `volunteer${i}@example.test`, lifecycleStatus: 'active' as const,
  interviewStatus: 'complete' as const, readinessRank: i,
}));
const allSessions = futureCutoff
  ? futureEmpty
      ? [
        { id: 'synthetic-past', kind: 'center' as const, centerId: center.id, title: 'Past session', date: '2026-10-04', start: '07:59', end: '08:30', timeZone: 'America/New_York', requiredStaffCount: 1, status: 'locked' as const },
        { id: 'synthetic-boundary', kind: 'center' as const, centerId: center.id, title: 'Boundary session', date: '2026-10-04', start: '08:00', end: '08:30', timeZone: 'America/New_York', requiredStaffCount: 1, status: 'locked' as const },
      ]
      : [
        { id: 'synthetic-past', kind: 'center' as const, centerId: center.id, title: 'Past session', date: '2026-10-04', start: '07:59', end: '08:30', timeZone: 'America/New_York', requiredStaffCount: 1, status: 'locked' as const },
        { id: 'synthetic-boundary', kind: 'center' as const, centerId: center.id, title: 'Boundary session', date: '2026-10-04', start: '08:00', end: '08:30', timeZone: 'America/New_York', requiredStaffCount: 1, status: 'locked' as const },
        { id: 'synthetic-later-today', kind: 'center' as const, centerId: center.id, title: 'Later today', date: '2026-10-04', start: '08:01', end: '08:30', timeZone: 'America/New_York', requiredStaffCount: 1, status: 'locked' as const },
        { id: 'synthetic-next-day', kind: 'center' as const, centerId: center.id, title: 'Next day', date: '2026-10-05', start: '09:00', end: '10:00', timeZone: 'America/New_York', requiredStaffCount: 1, status: 'locked' as const },
        { id: 'synthetic-cancelled', kind: 'center' as const, centerId: center.id, title: 'Cancelled future session', date: '2026-10-05', start: '11:00', end: '12:00', timeZone: 'America/New_York', requiredStaffCount: 1, status: 'cancelled' as const },
      ]
  : weeklySchedule
  ? [
    ...['2026-10-02', '2026-10-09', '2026-10-16'].map((date, i) => ({
      id: `synthetic-weekly-${i}`, kind: 'center' as const, centerId: center.id, title: `Synthetic weekly ${i + 1}`, date,
      start: '09:00', end: '10:00', timeZone: 'America/New_York', requiredStaffCount: 2, status: 'locked' as const,
    })),
    ...volunteers.slice(3).map((_, i) => ({
      id: `synthetic-supplement-${i}`, kind: 'center' as const, centerId: center.id, title: `Synthetic session ${i + 4}`, date: '2026-11-03',
      start: '09:00', end: '10:00', timeZone: 'America/New_York', requiredStaffCount: 2, status: 'locked' as const,
    })),
  ]
  : volunteers.map((_, i) => ({
    id: `synthetic-s${i}`, kind: 'center' as const, centerId: center.id,
    title: `Synthetic session ${i + 1}`, date: '2026-10-06', start: '09:00', end: '10:00',
    timeZone: 'America/New_York', requiredStaffCount: 2, status: 'locked' as const,
  }));
const sessions = futureCutoff ? sessionsStartingAfter(allSessions, Date.now()) : allSessions;
const rotatingAssignments = [['synthetic-v0', 'synthetic-v1'], ['synthetic-v0', 'synthetic-v2'], ['synthetic-v1', 'synthetic-v2']];
const rotatingBackups = [['synthetic-v2', 'synthetic-v3'], ['synthetic-v1', 'synthetic-v3'], ['synthetic-v0', 'synthetic-v3']];
const scheduleAssignments = elapsedComparison
  ? sessions.filter(session => session.id === 'synthetic-past').map(session => ({
    id: 'synthetic-assignment-elapsed', sessionId: session.id, volunteerId: 'synthetic-v0', scheduleRevision: 1, status: 'assigned' as const,
  }))
  : weeklySchedule ? sessions.slice(0, 3).flatMap((session, i) =>
    (rotatingWeeklySchedule ? rotatingAssignments[i]! : ['synthetic-v0']).map((volunteerId, j) => ({
      id: `synthetic-assignment-${i}-${j}`, sessionId: session.id, volunteerId, scheduleRevision: 1, status: 'assigned' as const,
    }))) : [];
const scheduleBackups = weeklySchedule ? sessions.slice(0, 3).flatMap((session, i) =>
  (rotatingWeeklySchedule ? rotatingBackups[i]! : ['synthetic-v1']).map((volunteerId, j) => ({
    id: `synthetic-backup-${i}-${j}`, sessionId: session.id, volunteerId, scheduleRevision: 1, position: j + 1, status: 'available' as const,
  }))) : [];
let schedule: ResultOf<'admin.schedule.read'> = {
  ...revisions, run: null, sessions, volunteers, centers: [sessionCenter], assignments: scheduleAssignments, backups: scheduleBackups, shortfalls: [], stale: false,
};
// Small, explicitly synthetic schedule for visual comparison and publication-state checks.
if (new URLSearchParams(location.search).has('reference')) {
  const referenceSessions = sessions.slice(0, 5).map((session, i) => ({ ...session, status: i === 2 ? 'cancelled' as const : 'locked' as const }));
  const referenceAssignments = [1, 4].flatMap(i => [0, 1].map(j => ({ id: `synthetic-a${i}-${j}`, sessionId: sessions[i]!.id, volunteerId: volunteers[j]!.id, scheduleRevision: 1, status: 'assigned' as const })));
  const referenceShortfalls = [
    { sessionId: sessions[0]!.id, required: 2, assigned: 0, missing: 2, reasons: { available: 3, counts: { 'weekly-limit': 2, 'travel-buffer': 1 } } },
    // Saved before reasons were recorded.
    { sessionId: sessions[3]!.id, required: 2, assigned: 0, missing: 2 },
  ];
  schedule = { ...schedule, shortfalls: referenceShortfalls, sessions: referenceSessions, assignments: referenceAssignments, run: { id: 'synthetic-run', inputRevision: 1, outputRevision: 1, status: 'completed', assignmentIds: referenceAssignments.map(item => item.id), backupIds: [], shortfalls: [] } };
}
// Synthetic dates and staffing mirror the supplied diff reference's structure.
const diffReference = new URLSearchParams(location.search).has('diff-reference');
if (diffReference) {
  const centers = [{ id: 'diff-community', name: 'Example Community Center' }, { id: 'diff-virtual', name: 'Example Virtual Center' }];
  const diffSessions = [
    ...['2026-09-25', '2026-10-02', '2026-10-09', '2026-10-16'].map((date, i) => ({ ...sessions[0]!, id: `diff-friday-${i}`, centerId: centers[0]!.id, date, start: '13:00', end: '13:45', requiredStaffCount: 1 })),
    ...['2026-09-21', '2026-09-28', '2026-10-05', '2026-10-12'].map((date, i) => ({ ...sessions[0]!, id: `diff-monday-${i}`, centerId: centers[1]!.id, date, start: '13:00', end: '13:45', requiredStaffCount: 1 })),
    ...['2026-11-06', '2026-11-13', '2026-11-20'].map((date, i) => ({ ...sessions[0]!, id: `diff-unchanged-${i}`, centerId: centers[0]!.id, date, start: '13:00', end: '13:45', requiredStaffCount: 1 })),
  ];
  schedule = { ...schedule, sessions: diffSessions, centers,
    volunteers: volunteers.map((volunteer, i) => ({ ...volunteer, name: i === 0 ? 'Avery Example' : i === 1 ? 'Casey Example' : volunteer.name })),
    assignments: diffSessions.slice(0, 8).map(session => ({ id: `a-${session.id}`, sessionId: session.id, volunteerId: volunteers[0]!.id, scheduleRevision: 1, status: 'assigned' })),
    backups: diffSessions.slice(0, 8).map(session => ({ id: `b-${session.id}`, sessionId: session.id, volunteerId: volunteers[1]!.id, scheduleRevision: 1, position: 1, status: 'available' })),
  };
}
const insights: ResultOf<'admin.insights.read'> = {
  ...revisions, leftoverVolunteers: volunteers,
  grid: Array.from({ length: 40 }, (_, i) => {
    const members = volunteers.slice(0, i % 4);
    const hour = 9 + Math.floor(i / 5);
    return { weekday: i % 5 + 1 as 1 | 2 | 3 | 4 | 5, start: `${String(hour).padStart(2, '0')}:00`, end: `${String(hour + 1).padStart(2, '0')}:00`, count: members.length, volunteers: members };
  }).reverse(),
};
const candidates: ResultOf<'center.candidate.read'> = {
  ...revisions, centers: [center], candidates: volunteers.map((_, i) => ({
    candidate: { id: `synthetic-c${i}`, centerId: center.id, weekday: 1, start: '09:00', end: '10:00', timeZone: 'America/New_York', requestedStaffCount: 2, status: 'candidate' },
    coverage: { volunteers: volunteers.slice(0, 2), requestedCount: 2, shortfall: 0 },
  })),
};
const syncRoster: Array<{ id: string; name: string; email: string }> = new URLSearchParams(location.search).has('shuffled-roster')
  ? [
    { id: 'synthetic-v2', name: 'Zoe Example', email: 'zoe@example.test' },
    { id: 'synthetic-v3', name: 'ALex Example', email: 'z@example.test' },
    { id: 'synthetic-v1', name: 'alex Example', email: 'm@example.test' },
    { id: 'synthetic-v4', name: 'Beth Example', email: 'beth@example.test' },
    { id: 'synthetic-v0', name: 'Alex Example', email: 'a@example.test' },
  ]
  : volunteers.map(({ id, name, email }) => ({ id, name, email }));
let synchronization: ResultOf<'admin.sync.read'> = {
  ...revisions, status: { lastAttemptAt: '2026-10-13T12:00:00Z', lastSuccessAt: '2026-10-13T12:00:00Z', effectiveChangeAt: '2026-10-13T12:00:00Z',
    outcome: 'changed', diagnostic: null, participantCount: 40, matchedCount: 0, pendingCount: 40 },
  pending: volunteers.map(v => ({ id: `p-${v.id}`, name: v.name, email: v.email, intervals: [{ weekday: 1, start: '09:00', end: '10:00', timeZone: 'America/New_York' }],
    reason: 'new', resolvable: true, present: true, firstSeenAt: '2026-10-13T12:00:00Z', lastSeenAt: '2026-10-13T12:00:00Z' })), imports: new URLSearchParams(location.search).has('history') ? [{ id: 'synthetic-import', status: 'completed', startedAt: '2026-10-13T12:00:00Z', actorId: 'synthetic-admin', participantCount: 40, matchedCount: 0 }] : [], volunteers: syncRoster,
};

if (new URLSearchParams(location.search).has('collision')) {
  const first = synchronization.pending[0]!; const second = synchronization.pending[1]!;
  synchronization = { ...synchronization, status: { ...synchronization.status, pendingCount: 39 }, pending: [
    { ...first, id: 'collision', name: '', email: null, intervals: [], reason: 'ambiguous', resolvable: false,
      conflictingSubmissions: [
        { id: 'collision', name: first.name, email: first.email, intervals: first.intervals },
        { id: 'collision', name: second.name, email: second.email, intervals: [{ weekday: 3, start: '13:00', end: '14:00', timeZone: 'America/New_York' }] },
      ] }, ...synchronization.pending.slice(2),
  ] };
}

const changes: Array<ResultOf<'admin.volunteer.read'>['changes'][number]> = [];
const record = (volunteer: { id: string; name: string }, kind: (typeof changes)[number]['kind'], changedFields: (typeof changes)[number]['changedFields']) => {
  if (changedFields.length) {changes.push({ id: `synthetic-change-${String(changes.length).padStart(3, '0')}`, occurredAt: new Date(Date.UTC(2026, 9, 4, 12, 0, changes.length)).toISOString(), actorId: 'synthetic-admin', actorEmail: 'admin@example.test', volunteerId: volunteer.id, volunteerName: volunteer.name, kind, changedFields });}
};
// Mirrors the Worker: newest first, 50 per page, resumed by the (occurredAt, id) of the last entry shown.
const historyPage = (before: { id: string } | null): Pick<ResultOf<'admin.volunteer.history'>, 'changes' | 'older'> => {
  const newest = [...changes].reverse(); const start = before ? newest.findIndex(row => row.id === before.id) + 1 : 0;
  const page = newest.slice(start, start + 50);
  return { changes: page, older: start + 50 < newest.length ? { occurredAt: page.at(-1)!.occurredAt, id: page.at(-1)!.id } : null };
};
for (let index = 0; index < Number(new URLSearchParams(location.search).get('history') ?? 0); index++) {record({ id: volunteers[0]!.id, name: 'Synthetic Volunteer 01' }, 'updated', [{ field: 'name', before: `Earlier ${index}`, after: `Earlier ${index + 1}` }]);}
const roster: Array<ResultOf<'admin.volunteer.read'>['volunteers'][number]> = volunteers.map(volunteer => ({ ...volunteer }));

const identity: ResultOf<'session.me'> = { ...revisions, user: { id: 'synthetic-admin', email: 'admin@example.test', active: true, roles: ['administrator'], volunteerId: null, centerIds: [center.id] }, centers: [center] };

// Sessions added from CSV stay in browser memory and are kept apart from the schedule fixture's row counts.
const uploadedSessions: Array<ResultOf<'admin.import.sessions.promote'>['sessions'][number]> = [];

const readSessions = new URLSearchParams(location.search).has('read-session');
let sessionExchanges = 0, scheduleReads = 0;
let apiReadCount = 0;
const fixtureFetch: typeof fetch = async (input, init) => {
  if (input === '/client-config') {return Response.json({ oauthClientId: 'synthetic.apps.googleusercontent.com', timeZone: 'America/New_York' });}
  const latency = Math.min(1000, Math.max(0, Number(new URLSearchParams(location.search).get('latency')) || 0));
  if (latency) {await new Promise(resolve => { setTimeout(resolve, latency); });}
  if (input === '/api/identity' && readSessions) {return Response.json({ ok: true, data: { credential: 'g1.synthetic-proof', expiresAt: Date.now() + 60_000 } });}
  if (input !== '/api' && input !== '/api/schedule') {throw new Error('Synthetic workspace blocks external requests');}
  const request = JSON.parse(String(init?.body)) as { operation?: unknown; credential?: string; expectedRevision?: number; payload?: unknown };
  const operation = String(request.operation);
  if (operation.endsWith('.read')) {document.querySelector('#sync-read-count')!.textContent = String(++apiReadCount);}
  if (readSessions && ['admin.sync.read', 'admin.insights.read', 'center.candidate.read', 'admin.schedule.read', 'admin.schedule.preview'].includes(operation)
    && request.credential !== `read-${sessionExchanges}`) {throw new Error('Incorrect synthetic read-session credential');}
  let data: unknown;
  switch (operation) {
    case 'admin.sync.read': data = { ...synchronization, ...revisions }; break;
    case 'admin.sync.now': {
      synchronization = { ...synchronization, job: { id: 'synthetic-job', state: 'queued', createdAt: '2026-10-16T12:00:00Z', updatedAt: '2026-10-16T12:00:00Z', diagnostic: null } };
      data = { ...revisions, status: synchronization.status, job: synchronization.job }; break;
    }
    case 'admin.import.mapping.upsert': {
      if (request.expectedRevision !== revisions.dataRevision) {return Response.json({ ok: false, error: { code: 'STALE_REVISION', message: 'Reload before saving.' } });}
      const payload = Schema.decodeUnknownSync(payloadSchemas[operation])(request.payload);
      const mapping = { id: `mapping-${payload.sourceParticipantId}`, source: 'whenIsGood', ...payload };
      const pending = synchronization.pending.filter(row => row.id !== payload.sourceParticipantId);
      synchronization = { ...synchronization, pending,
        status: { ...synchronization.status, pendingCount: pending.length, matchedCount: 40 - pending.length } };
      revisions.dataRevision++;
      data = { ...revisions, mapping }; break;
    }
    case 'session.me': {
      if (readSessions && request.credential !== 'g1.synthetic-proof') {return Response.json({ ok: false, error: { code: 'INVALID_REQUEST', message: 'Use split sign-in.', details: { signInProtocol: 3 } } }, { status: 400 });}
      sessionExchanges++; document.documentElement.dataset.sessionExchanges = String(sessionExchanges);
      data = readSessions ? { ...identity, readSession: { credential: `read-${sessionExchanges}`, expiresAt: Date.now() + 900_000 } } : identity; break;
    }
    case 'admin.schedule.read': {
      if (readSessions && (input !== '/api/schedule' || request.credential !== `read-${sessionExchanges}`)) {throw new Error('Incorrect synthetic read protocol');}
      document.documentElement.dataset.scheduleReads = String(++scheduleReads);
      data = schedule; break;
    }
    case 'admin.schedule.preview': {
      // The browser computes the proposal. These inputs make its seed allocation reproduce the synthetic published staffing:
      // only the volunteers involved are available, and only on the weekdays of the staffed sessions.
      const previewSessions = (futureCutoff ? sessionsStartingAfter(allSessions, Date.now()) : schedule.sessions).filter(session => session.status !== 'cancelled');
      const previewSessionIds = new Set(previewSessions.map(session => session.id));
      const published = scheduleAssignments.filter(assignment => previewSessionIds.has(assignment.sessionId)).map(({ sessionId, volunteerId }) => ({ sessionId, volunteerId }));
      const assigned = new Set(published.map(assignment => assignment.volunteerId));
      const involved = new Set([...assigned, ...scheduleBackups.filter(backup => previewSessionIds.has(backup.sessionId)).map(backup => backup.volunteerId)]);
      const weekdays = new Set(previewSessions.filter(session => published.some(assignment => assignment.sessionId === session.id)).map(session => weekdayOf(session.date)));
      const people = volunteers.filter(volunteer => involved.has(volunteer.id)).map(volunteer => ({ ...volunteer, readinessRank: assigned.has(volunteer.id) ? 1 : 2 }));
      data = { ...revisions, now: futureCutoff ? new Date().toISOString() : '2026-09-01T12:00:00.000Z', cutoverDate: '2027-01-01', publishedRevision: published.length ? 1 : 0,
        sessions: previewSessions, volunteers: people, availabilityExceptions: [], published,
        recurringAvailability: people.flatMap(volunteer => [...weekdays].map(weekday => ({ id: `${volunteer.id}-${weekday}`, volunteerId: volunteer.id, weekday, start: '00:00', end: '23:59', timeZone: 'America/New_York' }))) };
      // Spring sessions after the cutover, crowded into one hour, so the optimizing search runs until its work limit.
      if (springCrowd) {
        const crowd = volunteers.slice(0, 20).map((volunteer, i) => ({ ...volunteer, readinessRank: 1 + (i % 3) }));
        data = { ...data as object, publishedRevision: 0, published: [], volunteers: crowd,
          sessions: Array.from({ length: 20 }, (_, i) => ({ id: `synthetic-spring-${i}`, kind: 'center' as const, centerId: center.id, title: `Synthetic spring ${i + 1}`,
            date: '2027-01-12', start: '09:00', end: '10:00', timeZone: 'America/New_York', requiredStaffCount: 2, status: 'locked' as const })),
          recurringAvailability: crowd.map(volunteer => ({ id: `${volunteer.id}-spring`, volunteerId: volunteer.id, weekday: 2 as const, start: '08:00', end: '12:00', timeZone: 'America/New_York' })) };
      }
      break;
    }
    case 'admin.import.sessions.preview': {
      const plan = planSessionCsv(Schema.decodeUnknownSync(payloadSchemas[operation])(request.payload).csv.trim(), [center], uploadedSessions, 'America/New_York');
      data = { ...revisions, ...plan, centers: sessionCenters([...plan.sessions, ...plan.skipped], [center]) }; break;
    }
    case 'admin.import.sessions.promote': {
      if (request.expectedRevision !== revisions.dataRevision) {return Response.json({ ok: false, error: { code: 'STALE_REVISION', message: 'Reload before saving.' } });}
      const plan = planSessionCsv(Schema.decodeUnknownSync(payloadSchemas[operation])(request.payload).csv.trim(), [center], uploadedSessions, 'America/New_York');
      if (plan.errors.length) {return Response.json({ ok: false, error: { code: 'INVALID_REQUEST', message: 'The file has errors.' } });}
      const sessions = plan.sessions.map(({ row, ...session }) => ({ ...session, id: `synthetic-upload-${row}-${uploadedSessions.length}`, status: session.kind === 'center' ? 'locked' as const : 'confirmed' as const }));
      uploadedSessions.push(...sessions); revisions.dataRevision++;
      data = { ...revisions, sessions, skipped: plan.skipped, centers: sessionCenters(sessions, [center]) }; break;
    }
    case 'admin.schedule.emails.read': data = { ...revisions, delivery: null }; break;
    case 'admin.schedule.rerun': {
      // Only reachable with ?reject-publish: the synthetic server rejects the reviewed schedule for breaking two hard rules.
      const [first, second] = schedule.sessions;
      return Response.json({ ok: false, error: { code: 'CONFLICT', message: 'The schedule breaks 2 scheduling rules. Review the list, then preview the schedule again.',
        details: { violations: [{ rule: 'weekly-ceiling', sessionId: first!.id, volunteerId: volunteers[0]!.id }, { rule: 'overlap', sessionId: second!.id, volunteerId: volunteers[1]!.id, otherSessionId: first!.id }], total: 2 } } });
    }
    case 'admin.schedule.revisions': {
      // 55 synthetic versions, newest first, 50 to a page like the Worker; the cursor is the last revision shown.
      const before = Schema.decodeUnknownSync(payloadSchemas[operation])(request.payload).before?.outputRevision ?? 56;
      const page = Array.from({ length: Math.min(50, before - 1) }, (_, i) => ({ outputRevision: before - 1 - i, publishedAt: '2026-10-04T12:00:00.000Z', publishedBy: i % 2 ? null : 'admin@example.test' }));
      const last = page.at(-1)!.outputRevision;
      data = { ...revisions, revisions: page, older: last > 1 ? { outputRevision: last, id: `synthetic-run-${last}` } : null }; break;
    }
    case 'admin.schedule.restore.preview': {
      const [first, second] = schedule.sessions;
      data = { ...revisions, outputRevision: Schema.decodeUnknownSync(payloadSchemas[operation])(request.payload).outputRevision, publishedRevision: 55, plan: 'synthetic-plan',
        added: [{ sessionId: first!.id, volunteerId: volunteers[1]!.id }], removed: [{ sessionId: first!.id, volunteerId: volunteers[0]!.id }], kept: [],
        dropped: [{ sessionId: second!.id, volunteerId: volunteers[2]!.id, reasons: ['unavailable'] }], shortfalls: [{ sessionId: second!.id, required: 2, assigned: 0, missing: 2 }],
        sessions: [first!, second!], volunteers: volunteers.slice(0, 3), centers: [sessionCenter] }; break;
    }
    case 'admin.schedule.restore': {
      if (request.expectedRevision !== revisions.dataRevision) {return Response.json({ ok: false, error: { code: 'STALE_REVISION', message: 'Reload before saving.' } });}
      revisions.dataRevision++; data = { ...schedule, ...revisions }; break;
    }
    case 'admin.insights.read': data = insights; break;
    case 'center.candidate.read': data = candidates; break;
    case 'admin.volunteer.read': data = { ...revisions, volunteers: roster, ...historyPage(null) }; break;
    case 'admin.volunteer.history': data = { ...revisions, ...historyPage(Schema.decodeUnknownSync(payloadSchemas[operation])(request.payload).before) }; break;
    case 'admin.volunteer.create': {
      if (request.expectedRevision !== revisions.dataRevision) {return Response.json({ ok: false, error: { code: 'STALE_REVISION', message: 'Reload before saving.' } });}
      const payload = Schema.decodeUnknownSync(payloadSchemas[operation])(request.payload);
      const volunteer = { id: `synthetic-new-${roster.length}`, name: payload.name, email: payload.email, lifecycleStatus: 'newly-joined' as const, interviewStatus: 'incomplete' as const, readinessRank: null };
      record(volunteer, 'added', [{ field: 'name', before: null, after: volunteer.name }, { field: 'email', before: null, after: volunteer.email }, { field: 'status', before: null, after: volunteer.lifecycleStatus }]);
      roster.push(volunteer); syncRoster.push({ id: volunteer.id, name: volunteer.name, email: volunteer.email });
      revisions.dataRevision++;
      data = { ...revisions, volunteer }; break;
    }
    case 'admin.volunteer.update': {
      if (request.expectedRevision !== revisions.dataRevision) {return Response.json({ ok: false, error: { code: 'STALE_REVISION', message: 'Reload before saving.' } });}
      const payload = Schema.decodeUnknownSync(payloadSchemas[operation])(request.payload);
      const volunteer = roster.find(row => row.id === payload.volunteerId);
      if (!volunteer) {return Response.json({ ok: false, error: { code: 'NOT_FOUND', message: 'Volunteer not found.' } });}
      record({ id: volunteer.id, name: payload.name }, 'updated', [
        ...volunteer.name === payload.name ? [] : [{ field: 'name' as const, before: volunteer.name, after: payload.name }],
        ...volunteer.email === payload.email ? [] : [{ field: 'email' as const, before: volunteer.email, after: payload.email }],
      ]);
      Object.assign(volunteer, { name: payload.name, email: payload.email });
      revisions.dataRevision++;
      data = { ...revisions, volunteer }; break;
    }

    case 'admin.volunteer.remove': {
      if (request.expectedRevision !== revisions.dataRevision) {return Response.json({ ok: false, error: { code: 'STALE_REVISION', message: 'Reload before saving.' } });}
      const payload = Schema.decodeUnknownSync(payloadSchemas[operation])(request.payload);
      const volunteer = roster.find(row => row.id === payload.volunteerId);
      if (!volunteer) {return Response.json({ ok: false, error: { code: 'NOT_FOUND', message: 'Volunteer not found.' } });}
      record(volunteer, 'removed', [{ field: 'status', before: volunteer.lifecycleStatus, after: 'inactive' }]);
      Object.assign(volunteer, { lifecycleStatus: 'inactive' });
      revisions.dataRevision++;
      data = { ...revisions, volunteer }; break;
    }

    default: return Response.json({ ok: false, error: { code: 'INVALID_REQUEST', message: 'This synthetic workspace supports reads and previews only.' } });
  }
  return Response.json({ ok: true, data });
};

const tools = document.querySelector<HTMLElement>('#browser-check')!;
tools.style.cssText = 'padding:1rem;background:#fff;border-bottom:2px solid #245b47;overflow-wrap:anywhere';
tools.innerHTML = `<strong>Synthetic browser workspace — no real data or services</strong><p>Saved-view reads: <span id="sync-read-count">0</span></p>
  <p>Set the expected viewport after resizing, then check each page. Review synchronization and pending participants.</p>
  <label>Expected width <input id="expected-width" type="number" min="1" style="width:7rem"></label>
  <label>Expected height <input id="expected-height" type="number" min="1" style="width:7rem"></label>
  <button id="check-layout" type="button">Check current view</button><pre id="layout-result" aria-live="polite" style="white-space:pre-wrap;max-height:12rem;overflow:auto"></pre>`;
const params = new URLSearchParams(location.search);
for (const dimension of ['width', 'height']) {
  const control = document.querySelector<HTMLInputElement>(`#expected-${dimension}`)!;
  control.value = params.get(dimension) ?? '';
}
document.querySelector('#check-layout')!.addEventListener('click', () => {
  const failures: Array<string> = [];
  const check = (condition: boolean, message: string) => { if (!condition) {failures.push(message);} };
  const expectedWidth = Number(document.querySelector<HTMLInputElement>('#expected-width')!.value);
  const expectedHeight = Number(document.querySelector<HTMLInputElement>('#expected-height')!.value);
  check(location.pathname === '/__browser-check', 'Wrong target URL');
  check(innerWidth === expectedWidth && innerHeight === expectedHeight, 'Actual viewport differs from expected dimensions');
  check(document.querySelector('.content')?.getAttribute('aria-busy') === 'false', 'Page has not finished rendering');
  check(document.documentElement.scrollWidth <= document.documentElement.clientWidth, 'Page expands horizontally');
  const regions = [...document.querySelectorAll<HTMLElement>('#app .table-scroll')].filter(region => !region.closest('details:not([open])') && !region.closest('.schedule-versions'));
  const emptyChanges = document.querySelector('.schedule-segments button[aria-pressed="true"]')?.textContent === 'Changes · 0';
  check(regions.length > 0 || emptyChanges, 'No table present');
  const tables = regions.map(region => {
    const header = region.querySelector<HTMLElement>('th')!;
    const rows = region.querySelectorAll('tbody tr').length;
    const original = region.scrollTop;
    region.scrollTop = 0;
    const before = header.getBoundingClientRect().top;
    region.scrollTop = region.scrollHeight;
    const sticky = Math.abs(header.getBoundingClientRect().top - before) < 2;
    const style = getComputedStyle(region);
    const page = document.querySelector('[aria-current="page"]')?.textContent;
    const expectedRows = page === 'Availability sync' ? synchronization.pending.length : page === 'Schedule' ? springCrowd && document.querySelector('.schedule-heading h2')?.textContent === 'Schedule preview' ? 20 : rotatingWeeklySchedule ? 40 : weeklySchedule ? 38 : schedule.sessions.filter(session => document.querySelector('.schedule-heading h2')?.textContent !== 'Schedule preview' || session.status !== 'cancelled').length : page === 'Volunteers' ? region.closest('.volunteer-changes') ? Number(region.closest('.volunteer-changes')!.textContent?.match(/Showing (?:the newest|all) (\d+) change/)?.[1]) : roster.length : 40;
    // The reference fixture has two changed dates and two unchanged active dates.
    const comparisonRows = diffReference ? region.classList.contains('schedule-diff') ? 2 : region.closest('.schedule-unchanged') ? 1 : 3 : params.has('reference') && (region.classList.contains('schedule-diff') || region.closest('.schedule-unchanged')) ? 2 : expectedRows;
    check(rows === comparisonRows, 'Synthetic row count does not match the current records');
    if (region.closest('.schedule-panel')) {
      check(style.maxHeight === 'none' && region.scrollHeight <= region.clientHeight + 1, 'Schedule rows are vertically clipped');
    } else {
      check(style.overflowY === 'auto' && style.maxHeight !== 'none', 'Bounded scroll CSS is missing or stale');
      check(region.clientHeight <= Math.min(28 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize), innerHeight * .55) + 1, 'Table exceeds height cap');
      check(region.scrollTop > 0 && sticky && getComputedStyle(header).position === 'sticky', 'Table does not scroll with a pinned header');
    }
    check(region.tabIndex === 0 && !!region.getAttribute('aria-label'), 'Scroll region lacks keyboard access or name');
    const evidence = { rows, height: region.clientHeight, contentHeight: region.scrollHeight, width: region.clientWidth, contentWidth: region.scrollWidth, sticky };
    region.scrollTop = original;
    return evidence;
  });
  document.querySelector('#layout-result')!.textContent = JSON.stringify({ result: failures.length ? 'FAIL' : 'PASS', url: location.pathname, viewport: { width: innerWidth, height: innerHeight }, page: document.querySelector('[aria-current="page"]')?.textContent, tables, failures }, null, 2);
});

window.google = { accounts: { id: {
  initialize({ callback }) { queueMicrotask(() => callback({ credential: 'synthetic-only' })); },
  renderButton() {}, disableAutoSelect() {},
} } };
await startClient({ fetch: fixtureFetch, confirm: message => message.startsWith('Remove ') || message.startsWith('Restore version ') || (query.has('reject-publish') && message.startsWith('Publish this reviewed schedule')), prompt: () => null });
