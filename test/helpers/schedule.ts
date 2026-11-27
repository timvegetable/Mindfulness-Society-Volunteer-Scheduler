import type { ProposedAssignment } from '../../src/shared/domain/models';
import { proposeSchedule, publicationRequest } from '../../src/shared/domain/schedule-proposal';
import type { Actor, Application } from './application';
import { success } from './application';

/** Previews as an administrator would, then publishes `assignments` (default: the browser's own proposal). */
export async function publishProposal(app: Application, options: { assignments?: Array<ProposedAssignment>; actor?: Actor } = {}) {
  const preview = success(await app.request('admin.schedule.preview', {}, options.actor));
  const assignments = options.assignments ?? proposeSchedule(preview).assignments;
  return app.request('admin.schedule.rerun', publicationRequest(preview, assignments), options.actor);
}
