import type { ProposedAssignment } from '../../src/shared/domain/models';
import { publicationRequest } from '../../src/shared/domain/schedule-proposal';
import { proposeSchedule } from './proposal';
import type { Actor, Application } from './application';
import { success } from './application';

/** Previews as an administrator would and returns the request that publishes `assignments` (default: the browser's own proposal). */
export async function reviewedPublication(app: Application, options: { assignments?: Array<ProposedAssignment>; actor?: Actor } = {}) {
  const preview = success(await app.request('admin.schedule.preview', {}, options.actor));
  return publicationRequest(preview, options.assignments ?? proposeSchedule(preview).assignments);
}

/** Previews, then publishes `assignments` (default: the browser's own proposal). */
export async function publishProposal(app: Application, options: { assignments?: Array<ProposedAssignment>; actor?: Actor } = {}) {
  return app.request('admin.schedule.rerun', await reviewedPublication(app, options), options.actor);
}

/** Previews restoring `outputRevision` as an administrator would and returns the request that restores it. */
export async function reviewedRestore(app: Application, outputRevision: number, actor?: Actor) {
  const preview = success(await app.request('admin.schedule.restore.preview', { outputRevision }, actor));
  return { outputRevision, schedulingInputRevision: preview.schedulingInputRevision, publishedRevision: preview.publishedRevision, plan: preview.plan };
}

/** Previews, then restores `outputRevision`. */
export async function restoreRevision(app: Application, outputRevision: number, actor?: Actor) {
  return app.request('admin.schedule.restore', await reviewedRestore(app, outputRevision, actor), actor);
}
