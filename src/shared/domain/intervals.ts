import type { Interval, WeeklyInterval } from './models';

export function timeMinutes(value: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) {throw new RangeError(`Invalid local time: ${value}`);}
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}
export function minuteTime(value: number): string {
  if (!Number.isInteger(value) || value < 0 || value >= 1440) {throw new RangeError('Minutes must be within a local day');}
  return `${Math.floor(value / 60).toString().padStart(2, '0')}:${(value % 60).toString().padStart(2, '0')}`;
}
export function validateInterval<T extends Interval>(interval: T): T {
  if (timeMinutes(interval.start) >= timeMinutes(interval.end)) {throw new RangeError('Interval start must precede end on the same day');}
  return interval;
}
export function normalizeIntervals(intervals: ReadonlyArray<Interval>): Array<Interval> {
  for (const interval of intervals) {validateInterval(interval);}
  return mergeValidatedIntervals(intervals);
}
function mergeValidatedIntervals(intervals: ReadonlyArray<Interval>): Array<Interval> {
  const sorted = [...intervals].sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
  const merged: Array<Interval> = [];
  for (const interval of sorted) {
    const previous = merged.at(-1);
    if (previous && interval.start <= previous.end) {previous.end = previous.end > interval.end ? previous.end : interval.end;}
    else {merged.push({ start: interval.start, end: interval.end });}
  }
  return merged;
}
export function normalizeWeeklyIntervals(intervals: ReadonlyArray<WeeklyInterval>): Array<WeeklyInterval> {
  const groups = new Map<string, Array<WeeklyInterval>>();
  for (const interval of intervals) {
    validateInterval(interval);
    if (!Number.isInteger(interval.weekday) || interval.weekday < 1 || interval.weekday > 7 || !interval.timeZone) {throw new RangeError('Invalid recurring interval');}
    const key = `${interval.weekday}:${interval.timeZone}`;
    const group = groups.get(key);
    if (group) {group.push(interval);}
    else {groups.set(key, [interval]);}
  }
  return [...groups.values()].flatMap((group) => mergeValidatedIntervals(group).map((interval) => ({ ...interval, weekday: group[0]!.weekday, timeZone: group[0]!.timeZone })))
    .sort((a, b) => a.weekday - b.weekday || a.start.localeCompare(b.start) || a.timeZone.localeCompare(b.timeZone));
}
export function coversInterval(intervals: ReadonlyArray<Interval>, target: Interval): boolean {
  validateInterval(target);
  return coversNormalizedInterval(normalizeIntervals(intervals), target);
}
/** Inputs must already be normalized and the target validated by their owner. */
export function coversNormalizedInterval(intervals: ReadonlyArray<Interval>, target: Interval): boolean {
  return intervals.some(interval => interval.start <= target.start && interval.end >= target.end);
}

export function intervalsOverlap(a: Interval, b: Interval): boolean { return a.start < b.end && b.start < a.end; }
export function subtractIntervals(base: ReadonlyArray<Interval>, exclusions: ReadonlyArray<Interval>): Array<Interval> {
  let remaining = normalizeIntervals(base);
  for (const exclusion of normalizeIntervals(exclusions)) {
    remaining = remaining.flatMap((interval) => {
      if (!intervalsOverlap(interval, exclusion)) {return [interval];}
      const parts: Array<Interval> = [];
      if (interval.start < exclusion.start) {parts.push({ start: interval.start, end: exclusion.start });}
      if (interval.end > exclusion.end) {parts.push({ start: exclusion.end, end: interval.end });}
      return parts;
    });
  }
  return normalizeIntervals(remaining);
}
