import type { Operation } from '../shared/api/operations';
import { decodePayload } from './api/validation';
import type { Session, Snapshot, User } from '../shared/domain/models';
import { formatSessionTitle } from '../shared/domain/session-label';
import { currentAssignments, currentRun } from '../shared/domain/scheduler';
import { sessionsStartingAfter } from '../shared/domain/availability';
import type { EmailMessage } from './services/EmailService';

let dateFormat: Intl.DateTimeFormat | undefined;
let timeFormat: Intl.DateTimeFormat | undefined;
const dateText = (date: string) => (dateFormat ??= new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })).format(new Date(`${date}T12:00:00Z`));
const timeText = (time: string) => (timeFormat ??= new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' })).format(new Date(`2000-01-01T${time}:00Z`));
const timeRange = (start: string, end: string) => `${timeText(start)}–${timeText(end)} (Eastern Time)`;
const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** Describe a committed volunteer change using the same saved snapshot as the mutation. */
export function volunteerNotification(operation: Operation, payload: unknown, state: Snapshot, user: User, to: Array<string>): EmailMessage | undefined {
  if (operation !== 'volunteer.availability.recurring.update' && operation !== 'volunteer.availability.exception.create' && operation !== 'volunteer.assignment.cancel') {return;}
  const volunteer = state.volunteers.find(item => item.id === user.volunteerId);
  if (!volunteer) {return;}
  const name = volunteer.name.replaceAll(/[\r\n]+/g, ' ').trim();
  let subject: string, details: Array<string>, nextStep: string;
  if (operation === 'volunteer.availability.exception.create') {
    const exception = decodePayload(operation, payload);
    subject = `Availability updated: ${name}`;
    details = [
      `${name} updated their availability.`, '',
      `${exception.kind === 'available' ? 'Available' : 'Unavailable'}: ${dateText(exception.date)}`,
      `Time: ${timeRange(exception.start, exception.end)}`,
      ...(exception.reason ? [`Reason: ${exception.reason}`] : []),
    ];
    nextStep = 'The change is saved. Review the latest availability in the volunteer scheduler.';
  } else if (operation === 'volunteer.availability.recurring.update') {
    const { intervals } = decodePayload(operation, payload);
    subject = `Weekly availability updated: ${name}`;
    details = [
      `${name} updated their weekly availability.`, '',
      ...(intervals.length ? intervals.map(interval => `${days[interval.weekday - 1]}: ${timeRange(interval.start, interval.end)}`)
        : ['No weekly availability is currently saved.']),
    ];
    nextStep = 'The change is saved. Review the latest availability in the volunteer scheduler.';
  } else {
    const input = decodePayload(operation, payload);
    const assignment = state.assignments.find(item => item.id === input.assignmentId);
    const session = state.sessions.find(item => item.id === assignment?.sessionId);
    subject = `Assignment cancelled: ${name}`;
    details = [
      `${name} cancelled a session assignment.`, '',
      ...(session ? [`Session: ${formatSessionTitle(session, state.centers)}`, `Date: ${dateText(session.date)}`, `Time: ${timeRange(session.start, session.end)}`] : []),
      ...(input.reason ? [`Reason: ${input.reason}`] : []),
    ];
    nextStep = 'The cancellation is saved. Review the schedule for current staffing and backup coverage.';
  }
  return { to, subject, text: [...details, '', `Submitted by: ${user.email}`, '', nextStep, '', 'UMD Mindfulness Society'].join('\n') };
}

export interface ScheduleChangeEmail { scheduleRevision: number; volunteerId: string; volunteerName: string; message: EmailMessage }

/**
 * Compare the upcoming assignments of the published runs before and after a committed write.
 * Only a newly published revision with a predecessor produces email; generator internals are not consulted.
 */
export function scheduleChangeEmails(before: Snapshot, after: Snapshot, now: Date, appUrl: string): Array<ScheduleChangeEmail> {
  const previous = currentRun(before), next = currentRun(after);
  if (!previous || !next || next.outputRevision === previous.outputRevision) {return [];}
  const upcoming = new Map(sessionsStartingAfter(after.sessions, now.getTime()).filter(session => session.status !== 'cancelled').map(session => [session.id, session]));
  const sessionsByVolunteer = (snapshot: Snapshot) => {
    const result = new Map<string, Set<string>>();
    for (const assignment of currentAssignments(snapshot)) {
      if (assignment.status !== 'assigned' || !upcoming.has(assignment.sessionId)) {continue;}
      result.set(assignment.volunteerId, (result.get(assignment.volunteerId) ?? new Set()).add(assignment.sessionId));
    }
    return result;
  };
  const was = sessionsByVolunteer(before), is = sessionsByVolunteer(after);
  const ordered = (ids: Array<string>) => ids.map(id => upcoming.get(id)!)
    .sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
  const line = (session: Session) => `- ${dateText(session.date)}, ${timeRange(session.start, session.end)}, ${formatSessionTitle(session, after.centers)}`;
  return after.volunteers.flatMap(volunteer => {
    const old = was.get(volunteer.id) ?? new Set<string>(), current = is.get(volunteer.id) ?? new Set<string>();
    const added = ordered([...current].filter(id => !old.has(id))), removed = ordered([...old].filter(id => !current.has(id)));
    if (!volunteer.email || (!added.length && !removed.length)) {return [];}
    const name = volunteer.name.replaceAll(/[\r\n]+/g, ' ').trim();
    const text = [
      `Hello ${name},`, '', 'The volunteer schedule was updated and your upcoming assignments changed.', '',
      ...(added.length ? ['Added:', ...added.map(line), ''] : []),
      ...(removed.length ? ['Removed:', ...removed.map(line), ''] : []),
      `View your schedule: ${new URL('/', appUrl).href}`, '', 'UMD Mindfulness Society',
    ].join('\n');
    return [{ scheduleRevision: next.outputRevision, volunteerId: volunteer.id, volunteerName: name,
      message: { to: [volunteer.email], subject: 'Your volunteer schedule changed', text } }];
  });
}
