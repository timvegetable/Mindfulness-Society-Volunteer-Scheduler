import { Schema } from 'effect';
import { roles } from '../domain/roles';
import { isISODate } from '../domain/dates';
import { operations } from './operations';
import type { Operation } from './operations';
import { applicationTimeZone, shortfallReasons, volunteerChangeFields, volunteerChangeKinds } from '../domain/models';
import { ruleNames } from '../domain/schedule-rules';
export type { Operation } from './operations';

const strict = <S extends Schema.Top>(schema: S): S["Rebuild"] => schema.annotate({ parseOptions: { onExcessProperty: 'error' } });
const object = <F extends Schema.Struct.Fields>(fields: F) => strict(Schema.Struct(fields));
const text = Schema.String.check(Schema.isMinLength(1));
const integer = Schema.Number.check(Schema.isInt());
const revision = integer.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
export const IdentityProofSchema = object({ credential: text, expiresAt: revision });
const readSession = object({ credential: text, expiresAt: revision });
const count = integer.check(Schema.isBetween({ minimum: 0, maximum: 2 }));
const weekday = Schema.Literals([1, 2, 3, 4, 5, 6, 7]);
const workday = Schema.Literals([1, 2, 3, 4, 5]);
const time = Schema.String.check(Schema.isPattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/));
const date = Schema.String.check(Schema.makeFilter(isISODate));
const zone = text.check(Schema.makeFilter((value: string) => value === applicationTimeZone));
const maybeText = Schema.optionalKey(Schema.NullOr(Schema.String));
const timestamps = { createdAt: maybeText, updatedAt: maybeText };
const interval = { start: time, end: time };
const validInterval = Schema.makeFilter((value: { readonly start: string; readonly end: string }) => value.start < value.end, { parseOptions: { onExcessProperty: 'error' } });
export const WeeklyIntervalSchema = object({ ...interval, weekday, timeZone: zone }).check(validInterval);
export const CenterSchema = object({ id: text, name: text, active: Schema.Boolean, ...timestamps });
export const SessionCenterSchema = object({ id: text, name: text });
export const VolunteerSchema = object({
  id: text, name: text, email: text, lifecycleStatus: Schema.Literals(['active', 'newly-joined', 'inactive', 'graduated']),
  interviewStatus: Schema.Literals(['complete', 'incomplete']), readinessRank: Schema.NullOr(integer), source: maybeText, ...timestamps,
});
export const VolunteerChangeSchema = object({
  id: text, occurredAt: text, actorId: text, actorEmail: text, volunteerId: text, volunteerName: text, kind: Schema.Literals(volunteerChangeKinds),
  changedFields: Schema.Array(object({ field: Schema.Literals(volunteerChangeFields), before: Schema.NullOr(Schema.String), after: Schema.String })),
});
export const VolunteerChangeCursorSchema = object({ occurredAt: text, id: text });
const volunteerChangePage = { changes: Schema.Array(VolunteerChangeSchema), older: Schema.NullOr(VolunteerChangeCursorSchema) };
export const UserSchema = object({ id: text, email: text, roles: Schema.Array(Schema.Literals(roles)), volunteerId: Schema.NullOr(text), centerIds: Schema.Array(text), active: Schema.Boolean });
export const RecurringIntervalSchema = object({ id: text, volunteerId: text, ...interval, weekday, timeZone: zone, source: maybeText, updatedAt: maybeText }).check(validInterval);
export const AvailabilityExceptionSchema = object({ id: text, volunteerId: text, date, kind: Schema.Literals(['available', 'unavailable']), ...interval, timeZone: zone, reason: maybeText, updatedAt: maybeText }).check(validInterval);
export const CandidateSchema = object({ id: text, centerId: text, weekday: workday, ...interval, timeZone: zone, requestedStaffCount: count, status: Schema.Literals(['candidate', 'confirmed', 'cancelled']), createdBy: maybeText, ...timestamps }).check(validInterval);
export const SessionSchema = object({ id: text, kind: Schema.Literals(['center', 'univ100']), centerId: Schema.NullOr(text), title: text, date, ...interval, timeZone: zone, requiredStaffCount: count, status: Schema.Literals(['locked', 'proposed', 'confirmed', 'cancelled']), sourceCandidateId: maybeText, ...timestamps }).check(validInterval);
export const AssignmentSchema = object({ id: text, sessionId: text, volunteerId: text, scheduleRevision: revision, status: Schema.Literals(['assigned', 'cancelled']), createdAt: maybeText, cancelledAt: maybeText, cancellationReason: maybeText });
export const BackupSchema = object({ id: text, sessionId: text, volunteerId: text, scheduleRevision: revision, position: integer.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })), status: Schema.Literals(['available', 'promoted', 'skipped']) });
/** Counts per reason only (at most one entry for each reason), so a stored shortfall stays small. */
export const ShortfallReasonsSchema = object({ available: revision, counts: object(Object.fromEntries(shortfallReasons.map(reason => [reason, Schema.optionalKey(revision)])) as Record<typeof shortfallReasons[number], Schema.optionalKey<typeof revision>>) });
export const ShortfallSchema = object({ sessionId: text, required: count, assigned: count, missing: count, reasons: Schema.optionalKey(ShortfallReasonsSchema) });
export const SchedulingRunSchema = object({ id: text, inputRevision: revision, outputRevision: revision, status: Schema.Literals(['staged', 'completed', 'failed']), startedAt: maybeText, completedAt: maybeText, assignmentIds: Schema.Array(text), backupIds: Schema.Array(text), shortfalls: Schema.Array(ShortfallSchema), diagnostic: maybeText, publishedBy: maybeText });
export const ImportParticipantSchema = object({ id: text, name: Schema.String, email: Schema.NullOr(Schema.String), intervals: Schema.Array(WeeklyIntervalSchema), identityStable: Schema.optionalKey(Schema.Boolean) });
export const StagedParticipantSchema = object({ ...ImportParticipantSchema.fields, volunteerId: Schema.NullOr(text), pendingReason: Schema.optionalKey(Schema.Literals(['new', 'ambiguous', 'missing-identity', 'unstable-identity'])) });
export const ImportRunSchema = object({ id: text, source: text, contentHash: Schema.String, status: Schema.Literals(['staged', 'completed', 'failed']), startedAt: maybeText, completedAt: maybeText, actorId: maybeText, resultId: maybeText, participantCount: Schema.optionalKey(Schema.NullOr(revision)), matchedCount: Schema.optionalKey(Schema.NullOr(revision)), unmatched: Schema.Array(ImportParticipantSchema), stagedAvailability: Schema.Array(StagedParticipantSchema), diagnostic: maybeText, promotedAt: maybeText, promotedBy: maybeText });
export const ImportHistorySummarySchema = object({ id: ImportRunSchema.fields.id, status: ImportRunSchema.fields.status,
  startedAt: Schema.NullOr(Schema.String), actorId: Schema.NullOr(Schema.String), participantCount: revision, matchedCount: revision });
export const RosterOptionSchema = object({ id: VolunteerSchema.fields.id, name: VolunteerSchema.fields.name, email: VolunteerSchema.fields.email });
export const ImportMappingSchema = object({ id: text, source: text, sourceParticipantId: maybeText, sourceEmail: maybeText, sourceName: maybeText, volunteerId: text, ...timestamps, updatedBy: maybeText });
export const SyncStatusSchema = object({ lastAttemptAt: Schema.NullOr(Schema.String), lastSuccessAt: Schema.NullOr(Schema.String),
  effectiveChangeAt: Schema.NullOr(Schema.String), outcome: Schema.Literals(['never', 'changed', 'unchanged', 'failed']),
  diagnostic: Schema.NullOr(Schema.String), participantCount: revision, matchedCount: revision, pendingCount: revision });
export const SyncJobSchema = object({ id: text, state: Schema.Literals(['queued','running','succeeded','failed']), createdAt: text, updatedAt: text, diagnostic: Schema.NullOr(Schema.String) });
const jobResult = { job: Schema.optionalKey(Schema.NullOr(SyncJobSchema)) };
export const FreshnessSchema = object({ lastSuccessAt: Schema.NullOr(Schema.String), problem: Schema.Boolean });
export const PendingParticipantSchema = object({ ...ImportParticipantSchema.fields,
  resolvable: Schema.Boolean, reason: Schema.Literals(['new', 'ambiguous', 'missing-identity', 'unstable-identity']), present: Schema.Boolean,
  firstSeenAt: text, lastSeenAt: text, conflictingSubmissions: Schema.optionalKey(Schema.Array(ImportParticipantSchema)) });
export const CoverageSchema = object({ volunteers: Schema.Array(VolunteerSchema), requestedCount: count, shortfall: count });
export const CandidateWithCoverageSchema = object({ candidate: CandidateSchema, coverage: CoverageSchema });
export const GridCellSchema = object({ weekday: workday, ...interval, volunteers: Schema.Array(VolunteerSchema), count: revision }).check(validInterval);
export const SessionCsvRowSchema = object({ row: integer.check(Schema.isBetween({ minimum: 2, maximum: Number.MAX_SAFE_INTEGER })), kind: SessionSchema.fields.kind, centerId: Schema.NullOr(text), title: text, date, ...interval, timeZone: zone, requiredStaffCount: count }).check(validInterval);
export const SessionCsvErrorSchema = object({ row: Schema.NullOr(revision), message: text });

export const ScheduleRevisionCursorSchema = object({ outputRevision: revision, id: text });
const reviewedAssignments = object({ sessionId: text, volunteerIds: Schema.Array(text) });
/** What an administrator reviewed: the revisions the preview was computed from and the assignments it proposed. */
const reviewedSchedule = object({ schedulingInputRevision: revision, publishedRevision: revision, cutoverDate: date, assignments: Schema.Array(reviewedAssignments) });
const empty = object({}).check(Schema.makeFilter((value) => typeof value === 'object' && value !== null && !Array.isArray(value) && Reflect.ownKeys(value).length === 0));
const candidateUpdate = object({ candidateId: Schema.optionalKey(text), centerId: Schema.optionalKey(text), weekday: Schema.optionalKey(workday), start: Schema.optionalKey(time), end: Schema.optionalKey(time), timeZone: Schema.optionalKey(zone), requestedStaffCount: Schema.optionalKey(count), status: Schema.optionalKey(Schema.Literal('cancelled')) }).check(Schema.makeFilter((value) => {
  if (!value.candidateId && (!value.centerId || !value.weekday || !value.start || !value.end || !value.timeZone || value.status)) {return false;}
  return !value.start || !value.end || value.start < value.end;
}, { parseOptions: { onExcessProperty: 'error' } }));
export const payloadSchemas = {
  'admin.sync.read': empty, 'admin.sync.now': empty,
  'session.me': empty,
  'volunteer.dashboard': empty,
  'volunteer.availability.recurring.update': object({ intervals: Schema.Array(WeeklyIntervalSchema).check(Schema.isMaxLength(100)) }),
  'volunteer.availability.exception.create': object({ date, kind: Schema.Literals(['available', 'unavailable']), ...interval, timeZone: zone, reason: Schema.optionalKey(Schema.String) }).check(validInterval),
  'volunteer.assignment.cancel': object({ assignmentId: text, reason: Schema.optionalKey(Schema.String) }),
  'volunteer.calendar.read': empty, 'volunteer.calendar.enable': empty,
  'volunteer.calendar.reset': empty, 'volunteer.calendar.disable': empty,
  // An empty payload is the previous client version's publish, which the handler answers with a refresh message.
  'admin.schedule.read': empty, 'admin.schedule.preview': empty, 'admin.schedule.rerun': Schema.Union([reviewedSchedule, empty]), 'admin.schedule.emails.read': empty,
  'admin.schedule.revisions': object({ before: Schema.optionalKey(ScheduleRevisionCursorSchema) }),
  'admin.schedule.restore.preview': object({ outputRevision: revision }),
  'admin.schedule.restore': object({ outputRevision: revision, schedulingInputRevision: revision, publishedRevision: revision, plan: text }),
  'admin.import.whenIsGood.preview': empty,
  'admin.import.whenIsGood.promote': empty,
  'admin.import.sessions.preview': object({ csv: Schema.String }),
  'admin.import.sessions.promote': object({ csv: Schema.String }),
  'admin.import.mapping.upsert': object({ sourceParticipantId: Schema.optionalKey(text), sourceEmail: Schema.optionalKey(text), sourceName: Schema.optionalKey(text), volunteerId: text }).check(Schema.makeFilter((value) => !!(value.sourceParticipantId || value.sourceEmail || value.sourceName), { parseOptions: { onExcessProperty: 'error' } })),
  'admin.insights.read': empty, 'center.candidate.read': empty,
  'center.candidate.update': candidateUpdate,
  'admin.center.candidate.confirm': object({ candidateId: text }),
  'admin.volunteer.read': empty,
  'admin.volunteer.history': object({ before: VolunteerChangeCursorSchema }),
  // Name and email stay plain strings so the handler can explain blank or malformed values.
  'admin.volunteer.create': object({ name: Schema.String, email: Schema.String }),
  'admin.volunteer.update': object({ volunteerId: text, name: Schema.String, email: Schema.String }),
  'admin.volunteer.remove': object({ volunteerId: text }),
} satisfies Record<Operation, Schema.Top>;
const revisions = { dataRevision: revision, schedulingInputRevision: revision };
const ChangeEmailDeliverySchema = object({ scheduleRevision: revision, sent: revision, pending: revision,
  failed: Schema.Array(object({ volunteerId: text, volunteerName: Schema.String, recipient: Schema.String, attempts: revision, lastAttemptAt: Schema.NullOr(Schema.String) })) });
const scheduleResult = object({ ...revisions, run: Schema.NullOr(SchedulingRunSchema), assignments: Schema.Array(AssignmentSchema), backups: Schema.Array(BackupSchema), shortfalls: Schema.Array(ShortfallSchema), sessions: Schema.Array(SessionSchema), volunteers: Schema.Array(VolunteerSchema), centers: Schema.Array(SessionCenterSchema), stale: Schema.Boolean });
const assignmentPair = object({ sessionId: text, volunteerId: text });
const syncResult = object({ ...revisions, ...jobResult, status: SyncStatusSchema, pending: Schema.Array(PendingParticipantSchema),
  imports: Schema.Array(ImportHistorySummarySchema), volunteers: Schema.Array(RosterOptionSchema) });
export const resultSchemas = {
  'admin.sync.read': syncResult, 'admin.sync.now': object({ ...revisions, ...jobResult, status: SyncStatusSchema }),
  'session.me': object({ ...revisions, user: UserSchema, centers: Schema.Array(CenterSchema), scheduleRead: Schema.optionalKey(readSession), readSession: Schema.optionalKey(readSession) }),
  'volunteer.dashboard': object({ ...revisions, volunteer: VolunteerSchema, calendarEnabled: Schema.Boolean, assignments: Schema.Array(AssignmentSchema), recurringAvailability: Schema.Array(RecurringIntervalSchema), availabilityExceptions: Schema.Array(AvailabilityExceptionSchema), sessions: Schema.Array(SessionSchema), assignmentSessions: Schema.optionalKey(Schema.Array(SessionSchema)), centers: Schema.Array(SessionCenterSchema), freshness: Schema.optionalKey(FreshnessSchema) }),
  'volunteer.availability.recurring.update': object({ ...revisions, intervals: Schema.Array(RecurringIntervalSchema) }),
  'volunteer.availability.exception.create': object({ ...revisions, exception: AvailabilityExceptionSchema }),
  'volunteer.assignment.cancel': object({ ...revisions, assignment: AssignmentSchema, exception: AvailabilityExceptionSchema, promotedAssignment: Schema.NullOr(AssignmentSchema), shortfall: Schema.NullOr(ShortfallSchema) }),
  'volunteer.calendar.read': object({ ...revisions, enabled: Schema.Boolean, token: Schema.NullOr(text) }),
  'volunteer.calendar.enable': object({ ...revisions, enabled: Schema.Boolean }),
  'volunteer.calendar.reset': object({ ...revisions, enabled: Schema.Boolean }),
  'volunteer.calendar.disable': object({ ...revisions, enabled: Schema.Boolean }),
  'admin.schedule.read': scheduleResult, 'admin.schedule.rerun': scheduleResult, 'admin.schedule.restore': scheduleResult,
  'admin.schedule.revisions': object({ ...revisions, older: Schema.NullOr(ScheduleRevisionCursorSchema),
    revisions: Schema.Array(object({ outputRevision: revision, publishedAt: Schema.NullOr(Schema.String), publishedBy: Schema.NullOr(Schema.String) })) }),
  'admin.schedule.restore.preview': object({ ...revisions, outputRevision: revision, publishedRevision: revision, plan: text,
    added: Schema.Array(assignmentPair), removed: Schema.Array(assignmentPair), kept: Schema.Array(assignmentPair),
    dropped: Schema.Array(object({ sessionId: text, volunteerId: text, reasons: Schema.Array(Schema.Literals(['started', ...ruleNames])) })),
    shortfalls: Schema.Array(ShortfallSchema), sessions: Schema.Array(SessionSchema), volunteers: Schema.Array(VolunteerSchema), centers: Schema.Array(SessionCenterSchema) }),
  'admin.schedule.preview': object({ ...revisions, now: text, cutoverDate: date, publishedRevision: revision, sessions: Schema.Array(SessionSchema), volunteers: Schema.Array(VolunteerSchema),
    recurringAvailability: Schema.Array(RecurringIntervalSchema), availabilityExceptions: Schema.Array(AvailabilityExceptionSchema), published: Schema.Array(assignmentPair) }),
  'admin.schedule.emails.read': object({ ...revisions, delivery: Schema.NullOr(ChangeEmailDeliverySchema) }),
  'admin.import.whenIsGood.preview': object({ ...revisions, import: ImportRunSchema }),
  'admin.import.whenIsGood.promote': object({ ...revisions, import: ImportRunSchema }),
  'admin.import.sessions.preview': object({ ...revisions, sessions: Schema.Array(SessionCsvRowSchema), skipped: Schema.Array(SessionCsvRowSchema), errors: Schema.Array(SessionCsvErrorSchema), centers: Schema.Array(SessionCenterSchema) }),
  'admin.import.sessions.promote': object({ ...revisions, sessions: Schema.Array(SessionSchema), skipped: Schema.Array(SessionCsvRowSchema), centers: Schema.Array(SessionCenterSchema) }),
  'admin.import.mapping.upsert': object({ ...revisions, mapping: ImportMappingSchema }),
  'admin.insights.read': object({ ...revisions, leftoverVolunteers: Schema.Array(VolunteerSchema), grid: Schema.Array(GridCellSchema) }),
  'center.candidate.read': object({ ...revisions, candidates: Schema.Array(CandidateWithCoverageSchema), centers: Schema.Array(CenterSchema) }),
  'center.candidate.update': object({ ...revisions, candidate: CandidateSchema, coverage: CoverageSchema }),
  'admin.center.candidate.confirm': object({ ...revisions, candidate: CandidateSchema, session: SessionSchema }),
  'admin.volunteer.read': object({ ...revisions, volunteers: Schema.Array(VolunteerSchema), ...volunteerChangePage }),
  'admin.volunteer.history': object({ ...revisions, ...volunteerChangePage }),
  'admin.volunteer.create': object({ ...revisions, volunteer: VolunteerSchema }),
  'admin.volunteer.update': object({ ...revisions, volunteer: VolunteerSchema }),
  'admin.volunteer.remove': object({ ...revisions, volunteer: VolunteerSchema }),
} satisfies Record<Operation, Schema.Top>;
export type PayloadOf<O extends Operation> = typeof payloadSchemas[O]['Type'];
export type ResultOf<O extends Operation> = typeof resultSchemas[O]['Type'];
export const RequestEnvelopeSchema = object({ operation: Schema.Literals(operations), payload: Schema.Unknown, credential: text, idempotencyKey: Schema.optionalKey(text), expectedRevision: Schema.optionalKey(revision) });
export type RequestEnvelope = typeof RequestEnvelopeSchema.Type;
/** The `details` of a publication the hard rules rejected: the first violations, and how many there were in all. */
export const RuleViolationsSchema = object({ violations: Schema.Array(object({ rule: Schema.Literals(ruleNames), sessionId: text, volunteerId: text, otherSessionId: Schema.optionalKey(text) })), total: revision });
export const PublicErrorSchema = object({ code: Schema.Literals(['UNAUTHORIZED', 'FORBIDDEN', 'INVALID_REQUEST', 'NOT_FOUND', 'STALE_REVISION', 'DUPLICATE_REQUEST', 'CONFLICT', 'INTERNAL_ERROR']), message: Schema.String, details: Schema.optionalKey(Schema.Unknown) });
export const ErrorEnvelopeSchema = object({ ok: Schema.Literal(false), error: PublicErrorSchema });
