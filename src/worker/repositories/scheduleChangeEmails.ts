import type { ScheduleChangeEmail } from '../notifications';
import type { CommitStatement } from './database';

/** One invocation sends at most this many messages: Gmail spends two external subrequests per message, within the Free plan's 50. */
export const CHANGE_EMAIL_BATCH = 10;
/** A message is abandoned as failed after this many delivery attempts. */
export const CHANGE_EMAIL_ATTEMPTS = 3;
const RETRY_AFTER_MS = 5 * 60_000;
const RETENTION_MS = 30 * 86_400_000;

/** `attempt` is the claim's own attempt number; only the latest claim may record a result. */
export interface ClaimedChangeEmail { scheduleRevision: number; volunteerId: string; attempt: number; recipient: string; subject: string; body: string }
export interface ChangeEmailFailure { volunteerId: string; volunteerName: string; recipient: string; attempts: number; lastAttemptAt: string | null }
export interface ChangeEmailStatus { scheduleRevision: number; sent: number; pending: number; failed: Array<ChangeEmailFailure> }

/** Outbox rows commit with their publication, so a send never precedes or outlives a rolled-back publish. */
export function scheduleChangeEmailStatements(emails: ReadonlyArray<ScheduleChangeEmail>, createdAt: string): Array<CommitStatement> {
  if (!emails.length) {return [];}
  const rows = emails.map(email => [email.scheduleRevision, email.volunteerId, email.volunteerName, email.message.to.join(', '), email.message.subject, email.message.text]);
  return [
    { sql: `DELETE FROM schedule_change_emails WHERE rowid IN (SELECT rowid FROM schedule_change_emails WHERE created_at < ? LIMIT 500)`,
      values: [new Date(new Date(createdAt).getTime() - RETENTION_MS).toISOString()] },
    { sql: `INSERT INTO schedule_change_emails (schedule_revision, volunteer_id, volunteer_name, recipient, subject, body, status, created_at)
      SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[2]'), json_extract(value,'$[3]'),
        json_extract(value,'$[4]'), json_extract(value,'$[5]'), 'pending', ? FROM json_each(?)`, values: [createdAt, JSON.stringify(rows)] },
  ];
}

/** Record the attempt before sending; an interrupted send is retried after the backoff rather than lost. */
export async function claimScheduleChangeEmails(db: D1Database, now: string): Promise<Array<ClaimedChangeEmail>> {
  const { results } = await db.prepare(`UPDATE schedule_change_emails SET attempts = attempts + 1, last_attempt_at = ?1
    WHERE rowid IN (SELECT rowid FROM schedule_change_emails WHERE status = 'pending' AND (last_attempt_at IS NULL OR last_attempt_at < ?2)
      ORDER BY created_at, schedule_revision, volunteer_id LIMIT ?3)
    RETURNING created_at, schedule_revision, volunteer_id, attempts, recipient, subject, body`)
    .bind(now, new Date(new Date(now).getTime() - RETRY_AFTER_MS).toISOString(), CHANGE_EMAIL_BATCH)
    .all<{ created_at: string; schedule_revision: number; volunteer_id: string; attempts: number; recipient: string; subject: string; body: string }>();
  return results.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.schedule_revision - b.schedule_revision || (a.volunteer_id < b.volunteer_id ? -1 : 1))
    .map(row => ({ scheduleRevision: row.schedule_revision, volunteerId: row.volunteer_id, attempt: row.attempts, recipient: row.recipient, subject: row.subject, body: row.body }));
}

/** Records a claim's result unless a newer claim has since taken the row, so an older attempt can never undo a newer one. */
export async function recordScheduleChangeEmail(db: D1Database, email: ClaimedChangeEmail, sent: boolean): Promise<void> {
  await db.prepare(`UPDATE schedule_change_emails SET status = CASE WHEN ?1 THEN 'sent' WHEN attempts >= ?2 THEN 'failed' ELSE 'pending' END
    WHERE schedule_revision = ?3 AND volunteer_id = ?4 AND attempts = ?5 AND status = 'pending'`)
    .bind(Number(sent), CHANGE_EMAIL_ATTEMPTS, email.scheduleRevision, email.volunteerId, email.attempt).run();
}

/** Delivery of the most recent publication that changed anyone's assignments; its rows are bounded by the roster. */
export async function readScheduleChangeEmailStatus(db: D1Database): Promise<ChangeEmailStatus | null> {
  const { results } = await db.prepare(`SELECT schedule_revision, volunteer_id, volunteer_name, recipient, status, attempts, last_attempt_at
    FROM schedule_change_emails WHERE schedule_revision = (SELECT MAX(schedule_revision) FROM schedule_change_emails)
    ORDER BY volunteer_name, volunteer_id`)
    .all<{ schedule_revision: number; volunteer_id: string; volunteer_name: string; recipient: string; status: string; attempts: number; last_attempt_at: string | null }>();
  const first = results[0];
  if (!first) {return null;}
  return {
    scheduleRevision: first.schedule_revision,
    sent: results.filter(row => row.status === 'sent').length,
    pending: results.filter(row => row.status === 'pending').length,
    failed: results.filter(row => row.status === 'failed').map(row => ({ volunteerId: row.volunteer_id, volunteerName: row.volunteer_name,
      recipient: row.recipient, attempts: row.attempts, lastAttemptAt: row.last_attempt_at })),
  };
}
