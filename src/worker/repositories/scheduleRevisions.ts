import type { ScheduleRevisionCursor } from '../../shared/domain/models';

export const SCHEDULE_REVISION_PAGE_SIZE = 50;

export interface ScheduleRevisionSummary { outputRevision: number; publishedAt: string | null; publishedBy: string | null }

interface StoredRevision { id: string; output_revision: number; completed_at: string | null; published_by: string | null }

/** One bounded page of published revisions, newest first. Ties on the revision fall back to descending id, matching the index. */
export async function readScheduleRevisionPage(db: D1Database, before: ScheduleRevisionCursor | null): Promise<{ revisions: Array<ScheduleRevisionSummary>; older: ScheduleRevisionCursor | null }> {
  const where = before ? 'AND (r.output_revision < ?1 OR (r.output_revision = ?1 AND r.id < ?2))' : '';
  const statement = db.prepare(`SELECT r.id, r.output_revision, r.completed_at, u.email AS published_by
    FROM scheduling_runs r LEFT JOIN users u ON u.id = r.published_by
    WHERE r.status = 'completed' ${where} ORDER BY r.output_revision DESC, r.id DESC LIMIT ${SCHEDULE_REVISION_PAGE_SIZE + 1}`);
  const { results } = await (before ? statement.bind(before.outputRevision, before.id) : statement).all<StoredRevision>();
  const page = results.slice(0, SCHEDULE_REVISION_PAGE_SIZE);
  const last = page.at(-1);
  return {
    revisions: page.map(row => ({ outputRevision: row.output_revision, publishedAt: row.completed_at, publishedBy: row.published_by })),
    older: results.length > page.length && last ? { outputRevision: last.output_revision, id: last.id } : null,
  };
}
