import { Temporal } from '@js-temporal/polyfill';
import type { RecurringInterval, Session, Volunteer, Weekday } from '../../src/shared/domain/models';
import { inputsSnapshot } from '../../src/shared/domain/schedule-proposal';
import type { SchedulingInputs } from '../../src/shared/domain/schedule-proposal';
import { generateSchedule } from '../../src/shared/domain/scheduler';

const zone = 'America/New_York';

const fixtureVolunteer = (id: string, name: string, readinessRank: number): Volunteer => ({ id, name, email: `${name.split(' ')[0]!.toLowerCase()}@example.test`, lifecycleStatus: 'active', interviewStatus: 'complete', readinessRank });
/**
 * The public synthetic fixture (`test/fixtures/seed.sql`) as the preview returns it, read at its test clock with
 * the cutover moved before its one session so the new rules apply to it. A test checks this against the real preview.
 */
function publicFixture(): SchedulingInputs {
  const monday = (id: string, volunteerId: string) => ({ id, volunteerId, weekday: 1 as Weekday, start: '09:00', end: '17:00', timeZone: zone });
  const session: Session = { id: 'session-1', kind: 'center', centerId: 'center-1', title: 'North mindfulness', date: '2026-10-05', start: '10:00', end: '11:00', timeZone: zone, requiredStaffCount: 1, status: 'locked' };
  return { now: '2026-10-04T12:00:00.000Z', cutoverDate: '2026-10-01', publishedRevision: 0, sessions: [session],
    volunteers: [fixtureVolunteer('volunteer-1', 'Alex Example', 1), fixtureVolunteer('volunteer-2', 'Blair Example', 2)],
    recurringAvailability: [monday('recurring-1', 'volunteer-1'), monday('recurring-2', 'volunteer-2')], availabilityExceptions: [], published: [] };
}

/** Mulberry32: a small seeded generator, so every dataset is the same on every run and in every browser. */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6D_2B_79_F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  const shuffle = <T>(items: ReadonlyArray<T>): Array<T> => {
    const copy = [...items];
    for (let index = copy.length - 1; index > 0; index--) {const other = int(0, index); [copy[index], copy[other]] = [copy[other]!, copy[index]!];}
    return copy;
  };
  return { next, int, shuffle };
}
const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const addDays = (date: string, days: number) => Temporal.PlainDate.from(date).add({ days }).toString();
/** Every session here is after this cutover, so the new rules apply to all of them. */
const earlyCutover = '2026-01-01';
/** The cutover an old-rules schedule is made under: far enough ahead that every session follows the seed's old rules. */
const farCutover = '2099-01-01';

/** `count` volunteers with the given share of rank 1 and rank 2 (the rest rank 3), in a fixed shuffled order of ranks. */
function roster(r: ReturnType<typeof random>, count: number, rank1: number, rank2: number): Array<Volunteer> {
  const ranks = r.shuffle(Array.from({ length: count }, (_, index) => index < rank1 * count ? 1 : index < (rank1 + rank2) * count ? 2 : 3));
  return ranks.map((readinessRank, index) => ({ id: `v${String(index + 1).padStart(3, '0')}`, name: `Volunteer ${index + 1}`, email: `v${index + 1}@example.test`,
    lifecycleStatus: 'active' as const, interviewStatus: 'complete' as const, readinessRank }));
}
/** Each volunteer is free from `start` to `end` on `days` weekdays chosen at random out of Monday to Friday. */
function weekdayAvailability(r: ReturnType<typeof random>, volunteers: ReadonlyArray<Volunteer>, days: number, start: string, end: string): Array<RecurringInterval> {
  return volunteers.flatMap(volunteer => r.shuffle([1, 2, 3, 4, 5] as Array<Weekday>).slice(0, days).map(weekday => ({
    id: `availability-${volunteer.id}-${weekday}`, volunteerId: volunteer.id, weekday, start, end, timeZone: zone })));
}
/**
 * Inputs read at `now`, with the old-rules greedy schedule already published for every session, as the fall
 * schedule was: it is what the preview would show as the current schedule, and what the new scheduler may move
 * once the sessions are past their 14-day freeze.
 */
function withPublishedSchedule(inputs: SchedulingInputs): SchedulingInputs {
  const snapshot = inputsSnapshot(inputs);
  const { assignments } = generateSchedule(snapshot, inputs.now, farCutover);
  return { ...inputs, publishedRevision: 1, published: assignments.map(({ sessionId, volunteerId }) => ({ sessionId, volunteerId })) };
}
const unpublished = (inputs: Omit<SchedulingInputs, 'publishedRevision' | 'published' | 'availabilityExceptions'>): SchedulingInputs => ({ ...inputs, publishedRevision: 0, published: [], availabilityExceptions: [] });
const session = (id: string, centerId: string, date: string, start: number, length: number, requiredStaffCount: number): Session => ({
  id, kind: 'center', centerId, title: 'Center session', date, start: clock(start), end: clock(start + length), timeZone: zone, requiredStaffCount, status: 'locked' });

/**
 * Historical scale: 75 volunteers and 150 two-person sessions (15 weeks of 10), the size of a real term. Each
 * weekday has two sessions at different centers that overlap or fall within a travel buffer, so the sessions form
 * groups of two. Volunteers are free on two weekdays, which gives each session about 30 candidates. The first two
 * weeks are inside the freeze window.
 */
function historicalScale(): SchedulingInputs {
  const r = random(2027);
  const volunteers = roster(r, 75, 0.25, 0.45);
  const sessions = Array.from({ length: 15 }, (_, week) => [0, 1, 2, 3, 4].flatMap(day => {
    const date = addDays('2027-01-04', week * 7 + day), first = 9 * 60 + r.int(0, 3) * 30, firstLength = 60;
    // Second session: overlapping the first (starts 30 minutes in), or just after it (within the travel buffer).
    const second = r.next() < 0.5 ? first + 30 : first + firstLength + r.int(0, 2) * 15;
    return [session(`week${week + 1}-day${day + 1}-a`, 'center-1', date, first, firstLength, 2), session(`week${week + 1}-day${day + 1}-b`, 'center-2', date, second, 60, 2)];
  })).flat();
  return withPublishedSchedule({ ...unpublished({ now: '2027-01-03T15:00:00.000Z', cutoverDate: earlyCutover, sessions, volunteers,
    recurringAvailability: weekdayAvailability(r, volunteers, 2, '08:00', '16:00') }) });
}

/**
 * A thin roster: 20 volunteers for 8 weeks of ten two-person sessions, so the weekly limit of two sessions binds
 * and the over-limit levels matter. Volunteers are free on three weekdays, and ranks are mixed with rank 3 common.
 */
function thinRoster(): SchedulingInputs {
  const r = random(8);
  const volunteers = roster(r, 20, 0.25, 0.4);
  const sessions = Array.from({ length: 8 }, (_, week) => [0, 1, 2, 3, 4].flatMap(day => {
    const date = addDays('2027-01-04', week * 7 + day), first = 9 * 60 + r.int(0, 2) * 30;
    return [session(`week${week + 1}-day${day + 1}-a`, 'center-1', date, first, 60, 2), session(`week${week + 1}-day${day + 1}-b`, 'center-3', date, first + 45 + r.int(0, 2) * 15, 60, 2)];
  })).flat();
  return withPublishedSchedule({ ...unpublished({ now: '2027-01-03T15:00:00.000Z', cutoverDate: earlyCutover, sessions, volunteers,
    recurringAvailability: weekdayAvailability(r, volunteers, 3, '08:00', '16:00') }) });
}

/**
 * Dense overlap: `perDay` sessions on each of `days` days all inside one three-hour window, so every day is one
 * group where almost every session conflicts with most others. Sessions need one or two people; all volunteers are
 * free all day. Everything is more than 14 days away, so published assignments may move.
 */
function dense(seed: number, volunteerCount: number, days: number, perDay: number): SchedulingInputs {
  const r = random(seed);
  const volunteers = roster(r, volunteerCount, 0.4, 0.4);
  const sessions = Array.from({ length: days }, (_, day) => Array.from({ length: perDay }, (_, index) =>
    session(`day${day + 1}-s${String(index + 1).padStart(2, '0')}`, `center-${r.int(1, 3)}`, addDays('2027-02-01', day), 10 * 60 + r.int(0, 12) * 10, r.int(0, 1) ? 60 : 90, r.int(1, 2)))).flat();
  const recurringAvailability = volunteers.flatMap(volunteer => [1, 2, 3, 4, 5].map(weekday => ({ id: `availability-${volunteer.id}-${weekday}`, volunteerId: volunteer.id, weekday: weekday as Weekday, start: '08:00', end: '20:00', timeZone: zone })));
  return withPublishedSchedule({ ...unpublished({ now: '2027-01-03T15:00:00.000Z', cutoverDate: earlyCutover, sessions, volunteers, recurringAvailability }) });
}

/** Datasets by name; each is built fresh and is fully deterministic. */
export const datasets = {
  'public-fixture': publicFixture,
  'historical-scale': historicalScale,
  'thin-roster': thinRoster,
  'dense-small': () => dense(30, 30, 2, 20),
  'dense-large': () => dense(60, 60, 4, 30),
};
export type DatasetName = keyof typeof datasets;
