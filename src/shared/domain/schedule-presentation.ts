import { Temporal } from '@js-temporal/polyfill';
import { isISODate } from './dates';
import type { Session, Weekday } from './models';
import type { RuleName } from './schedule-rules';

export interface ScheduleOccurrence {
  session: Session;
  assignedVolunteerIds: ReadonlyArray<string>;
  orderedBackupVolunteerIds: ReadonlyArray<string>;
  unfilledCount: number;
}

export type GroupedScheduleRow =
  | { occurrences: Array<ScheduleOccurrence>; weekly: true; weekday: Weekday }
  | { occurrences: Array<ScheduleOccurrence>; weekly: false };

interface IndexedOccurrence {
  index: number;
  occurrence: ScheduleOccurrence;
}

interface IndexedGroup {
  index: number;
  row: GroupedScheduleRow;
}

function oneWeekAfter(previous: string, next: string): boolean {
  try { return Temporal.PlainDate.from(previous).add({ days: 7 }).equals(Temporal.PlainDate.from(next)); }
  catch { return false; }
}

function signature(row: ScheduleOccurrence): string {
  const { session } = row;
  return JSON.stringify([
    session.centerId,
    session.start,
    session.end,
    session.timeZone,
    session.status,
    session.requiredStaffCount,
    [...row.assignedVolunteerIds].sort(),
    row.orderedBackupVolunteerIds,
    row.unfilledCount,
  ]);
}

function single(row: IndexedOccurrence): IndexedGroup {
  return { index: row.index, row: { occurrences: [row.occurrence], weekly: false } };
}

/** Collapses only three or more actual, uninterrupted weekly center occurrences with identical visible staffing. */
export function groupWeeklyScheduleRows(rows: ReadonlyArray<ScheduleOccurrence>): Array<GroupedScheduleRow> {
  const buckets = new Map<string, Array<IndexedOccurrence>>();
  const result: Array<IndexedGroup> = [];

  rows.forEach((occurrence, index) => {
    const { session } = occurrence;
    if (session.kind !== 'center' || !session.centerId || !isISODate(session.date)) {
      result.push(single({ index, occurrence }));
      return;
    }
    const key = signature(occurrence);
    const bucket = buckets.get(key) ?? [];
    bucket.push({ index, occurrence });
    buckets.set(key, bucket);
  });

  for (const bucket of buckets.values()) {
    const dateCounts = new Map<string, number>();
    for (const item of bucket) {dateCounts.set(item.occurrence.session.date, (dateCounts.get(item.occurrence.session.date) ?? 0) + 1);}
    const ordered = [...bucket].sort((left, right) => left.occurrence.session.date.localeCompare(right.occurrence.session.date) || left.index - right.index);
    let run: Array<IndexedOccurrence> = [];
    const flush = () => {
      if (run.length >= 3) {
        const first = run[0]!.occurrence.session.date;
        const weekday = Temporal.PlainDate.from(first).dayOfWeek as Weekday;
        result.push({ index: run[0]!.index, row: { occurrences: run.map(item => item.occurrence), weekly: true, weekday } });
      } else {run.forEach(item => result.push(single(item)));}
      run = [];
    };
    for (const item of ordered) {
      const { date } = item.occurrence.session;
      if (dateCounts.get(date) !== 1) {
        flush();
        result.push(single(item));
      } else if (!run.length || oneWeekAfter(run.at(-1)!.occurrence.session.date, date)) {run.push(item);}
      else { flush(); run.push(item); }
    }
    flush();
  }

  return result.sort((left, right) => left.index - right.index).map(({ row }) => row);
}

/** Why a volunteer cannot be placed in a session, finishing the sentence "<volunteer> …". */
export const ruleDescriptions: Record<RuleName, string> = {
  'not-schedulable': 'is proposed for a session that cannot be staffed any more',
  'duplicate': 'is assigned to this session twice',
  'over-staffed': 'is one more than this session needs',
  'ineligible': 'is not eligible to volunteer',
  'unavailable': 'is not available for the whole session',
  'overlap': 'is also assigned to an overlapping session',
  'travel-buffer': 'does not have enough travel time from another session',
  'rank-3-pair': 'would be paired with another rank-3 volunteer',
  'weekly-ceiling': 'would have more than 3 sessions that week',
  'frozen-dropped': 'has a kept assignment that this schedule removes',
};
