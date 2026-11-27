import type { Center, Session } from './models';
import { formatUniv100Label } from './univ100-label';

export function sessionCenters(
  sessions: ReadonlyArray<Pick<Session, 'kind' | 'centerId'>>,
  centers: ReadonlyArray<Center>,
): Array<Pick<Center, 'id' | 'name'>> {
  const referenced = new Set(sessions.flatMap(session => session.kind === 'center' && session.centerId ? [session.centerId] : []));
  return centers.flatMap(center => referenced.has(center.id) ? [{ id: center.id, name: center.name }] : []);
}

export function formatSessionTitle(
  session: Pick<Session, 'kind' | 'centerId' | 'title'>,
  centers: ReadonlyArray<Pick<Center, 'id' | 'name'>>,
): string {
  if (session.kind === 'univ100') {return formatUniv100Label(session);}
  if (session.kind === 'center' && session.centerId) {
    const center = centers.find(item => item.id === session.centerId);
    if (center) {return center.name;}
  }
  return session.title.replace(/^Center session:\s*/i, '').trim() || 'Session';
}
