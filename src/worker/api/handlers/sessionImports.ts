import { Effect } from 'effect';
import { AppError } from '../../../shared/api/errors';
import type { Session } from '../../../shared/domain/models';
import { sessionCenters } from '../../../shared/domain/session-label';
import { planSessionCsv } from '../../../shared/imports/sessionsCsv';
import { IdGenerator } from '../../services/IdGenerator';
import type { HandlerContext } from './context';

const plan = (ctx: HandlerContext, csv: string) => planSessionCsv(csv, ctx.state.centers, ctx.state.sessions, ctx.config.timeZone);

export function previewSessionImport(ctx: HandlerContext, csv: string) {
  const result = plan(ctx, csv);
  return { ...result, centers: sessionCenters([...result.sessions, ...result.skipped], ctx.state.centers) };
}

/** Recomputes the reviewed plan; the caller's expected revision guarantees it matches the preview. */
export function promoteSessionImport(ctx: HandlerContext, csv: string) {
  return Effect.gen(function* () {
    const result = plan(ctx, csv);
    if (result.errors.length) {
      return yield* Effect.fail(new AppError('INVALID_REQUEST', 'The file has errors. Preview it and correct every listed row.', { errors: result.errors }));
    }
    const ids = yield* IdGenerator;
    const now = ctx.now.toISOString();
    const sessions: Array<Session> = [];
    for (const { row: _row, ...row } of result.sessions) {
      sessions.push({ ...row, id: `session-${yield* ids.next}`, status: row.kind === 'center' ? 'locked' : 'confirmed', sourceCandidateId: null, createdAt: now, updatedAt: now });
    }
    ctx.state.sessions.push(...sessions);
    return { sessions, skipped: result.skipped, centers: sessionCenters([...sessions, ...result.skipped], ctx.state.centers) };
  });
}
