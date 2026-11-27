export const applicationTimeZone = 'America/New_York';

import type { Role } from './roles';
export type { Role } from './roles';
export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export interface Interval { start: string; end: string }
export interface WeeklyInterval extends Interval { weekday: Weekday; timeZone: string }
export interface Center { id: string; name: string; active: boolean; createdAt?: string | null; updatedAt?: string | null }
export interface Volunteer {
  id: string; name: string; email: string;
  lifecycleStatus: 'active' | 'newly-joined' | 'inactive' | 'graduated';
  interviewStatus: 'complete' | 'incomplete'; readinessRank: number | null;
  source?: string | null; createdAt?: string | null; updatedAt?: string | null;
}
export interface User { id: string; email: string; roles: Array<Role>; volunteerId: string | null; centerIds: Array<string>; active: boolean }
export interface RecurringInterval extends WeeklyInterval { id: string; volunteerId: string; source?: string | null; updatedAt?: string | null }
export interface AvailabilityException extends Interval {
  id: string; volunteerId: string; date: string; kind: 'available' | 'unavailable'; timeZone: string;
  reason?: string | null; updatedAt?: string | null;
}
export interface Candidate extends WeeklyInterval {
  id: string; centerId: string; requestedStaffCount: number; status: 'candidate' | 'confirmed' | 'cancelled';
  createdBy?: string | null; createdAt?: string | null; updatedAt?: string | null;
}
export interface Session extends Interval {
  id: string; kind: 'center' | 'univ100'; centerId: string | null; title: string; date: string; timeZone: string;
  requiredStaffCount: number; status: 'locked' | 'proposed' | 'confirmed' | 'cancelled'; sourceCandidateId?: string | null;
  createdAt?: string | null; updatedAt?: string | null;
}
export interface Assignment {
  id: string; sessionId: string; volunteerId: string; scheduleRevision: number; status: 'assigned' | 'cancelled';
  createdAt?: string | null; cancelledAt?: string | null; cancellationReason?: string | null;
}
export interface Backup { id: string; sessionId: string; volunteerId: string; scheduleRevision: number; position: number; status: 'available' | 'promoted' | 'skipped' }
/** Why available volunteers were not placed in a short session, most specific first. */
export const shortfallReasons = ['covering-elsewhere', 'overlap', 'travel-buffer', 'rank-3-pair', 'weekly-limit', 'unassigned'] as const;
export type ShortfallReason = typeof shortfallReasons[number];
/** Volunteers available for the whole session but not in it, and how many fall under each reason. Counts only, so a stored shortfall stays small. */
export interface ShortfallReasons { available: number; counts: Partial<Record<ShortfallReason, number>> }
/** `reasons` is absent on shortfalls saved before they were explained. */
export interface Shortfall { sessionId: string; required: number; assigned: number; missing: number; reasons?: ShortfallReasons }
export interface SchedulingRun {
  id: string; inputRevision: number; outputRevision: number; status: 'staged' | 'completed' | 'failed';
  startedAt?: string | null; completedAt?: string | null; assignmentIds: Array<string>; backupIds: Array<string>; shortfalls: Array<Shortfall>; diagnostic?: string | null;
  /** The administrator who published this revision; absent on revisions saved before it was recorded. */
  publishedBy?: string | null;
}
export interface ImportParticipant { id: string; name: string; email: string | null; intervals: Array<WeeklyInterval>; identityStable?: boolean }
export type PendingReason = 'new' | 'ambiguous' | 'missing-identity' | 'unstable-identity';
export interface StagedParticipant extends ImportParticipant { volunteerId: string | null; pendingReason?: PendingReason }
export interface PendingParticipant extends ImportParticipant { reason: PendingReason; resolvable: boolean; present: boolean; firstSeenAt: string; lastSeenAt: string; conflictingSubmissions?: Array<ImportParticipant> }
export interface SyncStatus {
  lastAttemptAt: string | null; lastSuccessAt: string | null; effectiveChangeAt: string | null;
  outcome: 'never' | 'changed' | 'unchanged' | 'failed'; diagnostic: string | null;
  participantCount: number; matchedCount: number; pendingCount: number;
}
export interface SyncJobSummary {
  id: string; state: 'queued' | 'running' | 'succeeded' | 'failed'; createdAt: string; updatedAt: string; diagnostic: string | null;
}
export interface Synchronization extends SyncStatus {
  id: string; generation: number; checkId: string | null; participants: Array<StagedParticipant>; pending: Array<PendingParticipant>;
}
export interface CalendarSubscription {
  id: string;
  volunteerId: string;
  tokenHash: string | null;
  tokenCiphertext: string | null;
  tokenIv: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}
export const emptySyncStatus = (): SyncStatus => ({ lastAttemptAt: null, lastSuccessAt: null, effectiveChangeAt: null,
  outcome: 'never', diagnostic: null, participantCount: 0, matchedCount: 0, pendingCount: 0 });
export interface ImportRun {
  id: string; source: string; contentHash: string; status: 'staged' | 'completed' | 'failed';
  startedAt?: string | null; completedAt?: string | null; actorId?: string | null; resultId?: string | null;
  participantCount?: number | null; matchedCount?: number | null; unmatched: Array<ImportParticipant>;
  stagedAvailability: Array<StagedParticipant>; diagnostic?: string | null; promotedAt?: string | null; promotedBy?: string | null;
}
export interface ImportMapping {
  id: string; source: string; sourceParticipantId?: string | null; sourceEmail?: string | null; sourceName?: string | null;
  volunteerId: string; createdAt?: string | null; updatedAt?: string | null; updatedBy?: string | null;
}
export interface ImportedAvailability extends WeeklyInterval {
  id: string; volunteerId: string; sourceParticipantId?: string | null; source?: string | null; importedAt?: string | null; importRunId?: string | null;
}
/** The one owner of the change vocabulary; schemas and the client label map derive from it. */
export const volunteerChangeKinds = ['added', 'updated', 'removed'] as const;
export const volunteerChangeFields = ['name', 'email', 'status'] as const;
export type VolunteerChangeKind = typeof volunteerChangeKinds[number];
export type VolunteerChangeField = typeof volunteerChangeFields[number];
/** An append-only record of one administrator change to a volunteer; `before` is null for a newly added field. */
export interface VolunteerChange {
  id: string; occurredAt: string; actorId: string; actorEmail: string; volunteerId: string; volunteerName: string;
  kind: VolunteerChangeKind;
  changedFields: Array<{ field: VolunteerChangeField; before: string | null; after: string }>;
}
/** Keyset position in the newest-first history: entries strictly older than this (occurredAt, then id). */
export interface VolunteerChangeCursor { occurredAt: string; id: string }
export interface ScheduleRevisionCursor { outputRevision: number; id: string }
export interface Snapshot {
  centers: Array<Center>; volunteers: Array<Volunteer>; users: Array<User>; recurringAvailability: Array<RecurringInterval>;
  availabilityExceptions: Array<AvailabilityException>; candidateSchedules: Array<Candidate>; sessions: Array<Session>;
  schedulingRuns: Array<SchedulingRun>; assignments: Array<Assignment>; backups: Array<Backup>; imports: Array<ImportRun>;
  importMappings: Array<ImportMapping>; importedAvailability: Array<ImportedAvailability>;
  synchronizations: Array<Synchronization>; calendarSubscriptions: Array<CalendarSubscription>;
  dataRevision: number; schedulingInputRevision: number;
  /** Last domain revision fully reconciled with the saved source participants. */
  synchronizedDataRevision: number | null;
  /** Versioned digest of the source HTML last parsed and committed successfully. */
  synchronizedSourceHash: string | null;
}
export interface ProposedAssignment { sessionId: string; volunteerId: string }
export interface ProposedBackup extends ProposedAssignment { position: number }
export interface ScheduleOutput { assignments: Array<ProposedAssignment>; backups: Array<ProposedBackup>; shortfalls: Array<Shortfall> }
export interface Coverage { volunteers: Array<Volunteer>; requestedCount: number; shortfall: number }
export interface CandidateWithCoverage { candidate: Candidate; coverage: Coverage }
export interface GridCell extends Interval { weekday: Weekday; volunteers: Array<Volunteer>; count: number }
export interface Insights { leftoverVolunteers: Array<Volunteer>; grid: Array<GridCell> }
export function emptySnapshot(): Snapshot {
  return { centers: [], volunteers: [], users: [], recurringAvailability: [], availabilityExceptions: [], candidateSchedules: [], sessions: [], schedulingRuns: [], assignments: [], backups: [], imports: [], importMappings: [], importedAvailability: [], synchronizations: [], calendarSubscriptions: [], dataRevision: 0, schedulingInputRevision: 0, synchronizedDataRevision: null, synchronizedSourceHash: null };
}
