import { Temporal } from '@js-temporal/polyfill';
import type { ProposedAssignment, Session } from './models';
import { compareScores, scoreLevels, scoreSchedule, weeklyLimit } from './schedule-rules';
import type { ScheduleModel, ScheduleScore } from './schedule-rules';

/**
 * Work the search may do, in counted operations rather than time, so every browser reaches the same result.
 * One unit is one hard-rule check (`blockers`), whether to place a volunteer or to score a schedule, and
 * scoring also costs one per upcoming session. Sized to take
 * about 1–2 seconds on a typical laptop (see `docs/performance/schedule-search.md` and
 * `docs/performance/scheduler-comparison.md`).
 */
export const searchBudget = 400_000;
/** Work between pauses, so a caller can yield to the page: about 10–30 ms. */
const sliceWork = 10_000;

/** What the search did, for the preview and for comparing it with the seed allocator. */
export interface SearchReport {
  /** The work budget the search was given. */
  budget: number;
  /** Work the search used, in the same units. */
  work: number;
  /** Whether the budget ran out before every group was searched completely. */
  exhausted: boolean;
  /** Groups of sessions searched together. */
  groups: number;
  /** Sessions in the largest group. */
  largestGroup: number;
}

const assignmentKey = (sessionId: string, volunteerId: string) => `${sessionId}\0${volunteerId}`;
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const level = (name: typeof scoreLevels[number]) => scoreLevels.indexOf(name);
const emptyLevel = level('emptySessions'), unfilledLevel = level('unfilledPositions'), droppedLevel = level('publishedDropped');

/** Assignments indexed by session and volunteer: the only ones a placement check can involve. */
class Placements {
  private readonly bySession = new Map<string, Array<ProposedAssignment>>();
  private readonly byVolunteer = new Map<string, Array<ProposedAssignment>>();
  add(assignment: ProposedAssignment) {
    for (const [map, key] of [[this.bySession, assignment.sessionId], [this.byVolunteer, assignment.volunteerId]] as const) {
      const list = map.get(key);
      if (list) {list.push(assignment);} else {map.set(key, [assignment]);}
    }
  }
  remove(sessionId: string, volunteerId: string) {
    for (const [map, key] of [[this.bySession, sessionId], [this.byVolunteer, volunteerId]] as const) {
      const list = map.get(key)!;
      list.splice(list.findIndex(item => item.sessionId === sessionId && item.volunteerId === volunteerId), 1);
    }
  }
  /** Whether the volunteer has any assignment. */
  busy(volunteerId: string) { return !!this.byVolunteer.get(volunteerId)?.length; }
  around(sessionId: string, volunteerId: string): Array<ProposedAssignment> {
    return [...this.bySession.get(sessionId) ?? [], ...this.byVolunteer.get(volunteerId) ?? []];
  }
}

/**
 * Splits the open sessions into groups that must be searched together: two sessions are linked when a volunteer
 * who could take both could not take them together because they overlap or fall within a travel buffer. Buffers
 * are far shorter than a day, so only sessions starting on the same or the next New York day can be linked.
 * Overlap and buffers depend on the two sessions alone, so one shared candidate decides a pair. The rule checks
 * go through `model`, which counts them, and `pause` is told after each pair; it returns false once the budget is
 * spent, which abandons the grouping (`undefined`).
 */
function* searchGroups(model: ScheduleModel, open: ReadonlyArray<Session>, pause: () => Generator<void, boolean>): Generator<void, Array<Array<Session>> | undefined> {
  const parent = new Map(open.map(item => [item.id, item.id]));
  const root = (id: string): string => { const up = parent.get(id)!; if (up === id) {return id;} const top = root(up); parent.set(id, top); return top; };
  const byDay = new Map<string, Array<Session>>();
  for (const item of open) {byDay.set(model.day(item.id), [...byDay.get(model.day(item.id)) ?? [], item]);}
  const linked = (a: Session, b: Session) => {
    const shared = new Set(model.candidates(a.id).map(item => item.id));
    const common = model.candidates(b.id).find(item => shared.has(item.id));
    return !!common && model.blockers([{ sessionId: a.id, volunteerId: common.id }], b.id, common.id).some(found => found.rule === 'overlap' || found.rule === 'travel-buffer');
  };
  for (const [day, sessions] of byDay) {
    const next = byDay.get(Temporal.PlainDate.from(day).add({ days: 1 }).toString()) ?? [];
    for (const [index, item] of sessions.entries()) {
      for (const other of [...sessions.slice(index + 1), ...next]) {
        if (!(yield* pause())) {return undefined;}
        if (root(item.id) !== root(other.id) && linked(item, other)) {parent.set(root(item.id), root(other.id));}
      }
    }
  }
  const groups = new Map<string, Array<Session>>();
  for (const item of open) {groups.set(root(item.id), [...groups.get(root(item.id)) ?? [], item]);}
  return [...groups.values()];
}

/**
 * Improves a complete, valid schedule by branch-and-bound over each group of interacting sessions after the
 * cutover, most constrained session first. Everything outside the group stays fixed, including its weekly and
 * workload counts, and the schedule is replaced only by one whose whole-schedule score is strictly better, so
 * the result is valid and never worse than `seed`. Yields every slice of work so a caller can pause; with no
 * budget left the best complete schedule found is returned, and with a zero budget that is `seed` itself.
 */
export function* optimizeSchedule(model: ScheduleModel, seed: ReadonlyArray<ProposedAssignment>, budget = searchBudget): Generator<void, { assignments: ReadonlyArray<ProposedAssignment>; report: SearchReport }> {
  const frozen = new Set(model.frozen.map(item => assignmentKey(item.sessionId, item.volunteerId)));
  const published = new Set(model.published.map(item => assignmentKey(item.sessionId, item.volunteerId)));
  const staffing = new Map<string, Array<string>>();
  const placements = new Placements();
  for (const assignment of seed) {
    staffing.set(assignment.sessionId, [...staffing.get(assignment.sessionId) ?? [], assignment.volunteerId]);
    placements.add(assignment);
  }
  const kept = (item: Session) => (staffing.get(item.id) ?? []).filter(volunteerId => frozen.has(assignmentKey(item.id, volunteerId)));
  const open = model.sessions.filter(item => model.ruled(item.id) && item.requiredStaffCount > kept(item).length);
  const report: SearchReport = { budget, work: 0, exhausted: false, groups: 0, largestGroup: 0 };
  let improved = false, best: ScheduleScore | undefined, nextPause = sliceWork;
  // Work is counted in rule checks, including those scoring and grouping make, plus one per upcoming session for each score.
  const counted: ScheduleModel = { ...model, blockers: (...check) => { report.work++; return model.blockers(...check); } };
  /** Yields every slice of work; false once the budget is spent. */
  const pause = function* (): Generator<void, boolean> {
    if (report.work >= budget) {return false;}
    if (report.work >= nextPause) {nextPause = report.work + sliceWork; yield;}
    return true;
  };
  const found = open.length && (yield* pause()) ? yield* searchGroups(counted, open, pause) : undefined;
  if (!found) {
    // Nothing to search, or no budget to group with: the seed stands.
    report.exhausted = open.length > 0;
    return { assignments: seed, report };
  }
  const groups = found.sort((a, b) => a.length - b.length || model.order.get(a[0]!.id)! - model.order.get(b[0]!.id)!);
  report.groups = groups.length; report.largestGroup = Math.max(0, ...groups.map(group => group.length));
  const schedule = () => model.sessions.flatMap(item => (staffing.get(item.id) ?? []).map(volunteerId => ({ sessionId: item.id, volunteerId })));
  const place = (sessionId: string, volunteerId: string) => { staffing.get(sessionId)!.push(volunteerId); placements.add({ sessionId, volunteerId }); };
  const unplace = (sessionId: string, volunteerId: string) => { const list = staffing.get(sessionId)!; list.splice(list.lastIndexOf(volunteerId), 1); placements.remove(sessionId, volunteerId); };
  const fits = (sessionId: string, volunteerId: string) => !counted.blockers(placements.around(sessionId, volunteerId), sessionId, volunteerId).length;
  const score = () => { report.work += model.sessions.length; return scoreSchedule(counted, schedule()); };
  // Volunteers with the same rank who are candidates for the same sessions and have no published or started
  // assignment are interchangeable while neither has an assignment: swapping them changes neither validity nor score.
  const anchored = new Set([...model.published, ...model.context].map(item => item.volunteerId));
  const membership = new Map<string, Array<number>>();
  model.sessions.forEach((item, index) => { for (const volunteer of model.candidates(item.id)) {membership.set(volunteer.id, [...membership.get(volunteer.id) ?? [], index]);} });
  const kind = new Map([...membership].flatMap(([volunteerId, indexes]) => anchored.has(volunteerId) ? [] : [[volunteerId, `${model.rank(volunteerId)}|${indexes.join(',')}`] as const]));
  const interchangeable = (volunteerId: string) => placements.busy(volunteerId) ? undefined : kind.get(volunteerId);

  for (const [index, group] of groups.entries()) {
    // Each group may use an equal share of what is left; work a group does not need passes to the next.
    const limit = report.work + Math.floor((budget - report.work) / (groups.length - index));
    if (report.work >= limit) {report.exhausted = true; continue;}
    best ??= score();
    const previous = new Map(group.map(item => [item.id, [...staffing.get(item.id) ?? []]]));
    const free = new Map<string, number>(), options = new Map<string, Array<string>>();
    for (const item of group) {
      const keep = kept(item);
      for (const volunteerId of previous.get(item.id)!) {if (!keep.includes(volunteerId)) {placements.remove(item.id, volunteerId);}}
      staffing.set(item.id, keep);
      free.set(item.id, item.requiredStaffCount - keep.length);
      // Published volunteers first, then readiness rank and ID, so good schedules are found early and the order never depends on input order.
      const order = (volunteerId: string) => [published.has(assignmentKey(item.id, volunteerId)) ? 0 : 1, model.rank(volunteerId) ?? 99] as const;
      options.set(item.id, model.candidates(item.id).map(volunteer => volunteer.id).filter(volunteerId => !keep.includes(volunteerId))
        .sort((a, b) => order(a)[0] - order(b)[0] || order(a)[1] - order(b)[1] || compareText(a, b)));
    }
    const decided = new Set<string>();
    let found: Map<string, Array<string>> | undefined, stopped = false;

    /** An undecided session, with the volunteers who could still join it and how many positions it has left. */
    interface Prospect { item: Session; fitting: ReadonlyArray<string>; slots: number }
    /**
     * Whether some completion of the current schedule could beat the best one. Completions only add assignments,
     * and every level except the first few can only grow when one is added, so the current score bounds them. The
     * others are bounded by filling each undecided session with whoever could still join it (an overestimate, as
     * a volunteer who fits now may not later) and keeping its published volunteers.
     */
    const promising = (current: ScheduleScore, prospects: ReadonlyArray<Prospect>) => {
      const bound: { -readonly [Level in keyof ScheduleScore]: ScheduleScore[Level] } = [...current];
      for (const { item, fitting, slots } of prospects) {
        const fill = Math.min(slots, fitting.length);
        if (fill > 0 && staffing.get(item.id)!.length === 0) {bound[emptyLevel]!--;}
        bound[unfilledLevel]! -= fill;
        bound[droppedLevel]! -= fitting.filter(volunteerId => published.has(assignmentKey(item.id, volunteerId))).length;
      }
      return compareScores(bound, best!) < 0;
    };
    /**
     * Decides the most constrained undecided session, unless no completion can beat the best schedule. A check
     * reads only assignments of the same session or volunteer, so after `placed` joined a session only they need
     * checking again for the sessions still undecided.
     */
    const decide = function* (parent?: ReadonlyArray<Prospect>, placed: ReadonlyArray<string> = []): Generator<void, void> {
      if (report.work >= limit) {stopped = true; return;}
      if (report.work >= nextPause) {nextPause = report.work + sliceWork; yield;}
      const current = score();
      const undecided = group.filter(item => !decided.has(item.id));
      if (!undecided.length) {
        if (compareScores(current, best!) < 0) {best = current; found = new Map(group.map(item => [item.id, [...staffing.get(item.id)!]]));}
        return;
      }
      const prospects = parent
        ? parent.flatMap(prospect => decided.has(prospect.item.id) ? [] : [{ ...prospect, fitting: prospect.fitting.filter(volunteerId => !placed.includes(volunteerId) || fits(prospect.item.id, volunteerId)) }])
        : undecided.map(item => ({ item, fitting: options.get(item.id)!.filter(volunteerId => fits(item.id, volunteerId)), slots: free.get(item.id)! }));
      if (!promising(current, prospects)) {return;}
      const next = prospects.reduce((most, prospect) => prospect.fitting.length - prospect.slots < most.fitting.length - most.slots ? prospect : most);
      yield* choose(next, prospects, 0, 0);
    };
    // Adds volunteers to the session in option order, each subset once, then leaves the remaining positions open.
    const choose = function* (next: Prospect, prospects: ReadonlyArray<Prospect>, from: number, count: number): Generator<void, void> {
      const { item, fitting, slots } = next;
      if (count < slots) {
        for (let at = from; at < fitting.length && !stopped; at++) {
          // Of interchangeable volunteers, take them in order: passing over one and choosing another is the same.
          const kindAt = interchangeable(fitting[at]!);
          if (kindAt !== undefined && fitting.slice(0, at).some(volunteerId => interchangeable(volunteerId) === kindAt)) {continue;}
          // Volunteers already chosen for this session can rule out the next (a rank-3 pair), so check again.
          if (count > 0 && !fits(item.id, fitting[at]!)) {continue;}
          place(item.id, fitting[at]!);
          // With positions still open, give up on this choice early when no completion of it can win.
          const remaining = { item, fitting: fitting.slice(at + 1), slots: slots - count - 1 };
          if (remaining.slots === 0 || promising(score(), prospects.map(prospect => prospect === next ? remaining : prospect))) {
            yield* choose(next, prospects, at + 1, count + 1);
          }
          unplace(item.id, fitting[at]!);
        }
        if (stopped) {return;}
      }
      decided.add(item.id);
      yield* decide(prospects, staffing.get(item.id)!.filter(volunteerId => fitting.includes(volunteerId)));
      decided.delete(item.id);
    };
    yield* decide();
    if (stopped) {report.exhausted = true;}
    const chosen = found ?? previous;
    for (const item of group) {
      for (const volunteerId of staffing.get(item.id)!) {placements.remove(item.id, volunteerId);}
      staffing.set(item.id, []);
      for (const volunteerId of chosen.get(item.id)!) {place(item.id, volunteerId);}
    }
    improved ||= !!found;
  }
  if (improved) {
    best = score();
    // A volunteer may go above the weekly limit only to keep a session from having no one, which the search's
    // bound cannot always see, so drop or replace each such assignment whose removal is not needed.
    for (let changed = true; changed;) {
      changed = false;
      for (const item of model.sessions) {
        if (!model.ruled(item.id)) {continue;}
        for (const volunteerId of (staffing.get(item.id) ?? []).slice()) {
          if (frozen.has(assignmentKey(item.id, volunteerId)) || model.weekLoad(placements.around(item.id, volunteerId), volunteerId, item.id) < weeklyLimit) {continue;}
          if (report.work >= nextPause) {nextPause = report.work + sliceWork; yield;}
          unplace(item.id, volunteerId);
          // Dropping the volunteer, or, failing that, the best-ranked free volunteer who stays within the limit.
          const replacements = model.candidates(item.id).map(volunteer => volunteer.id).filter(other => other !== volunteerId && !(staffing.get(item.id) ?? []).includes(other))
            .sort((a, b) => (model.rank(a) ?? 99) - (model.rank(b) ?? 99) || compareText(a, b));
          let kept = false;
          for (const option of [undefined, ...replacements]) {
            if (option !== undefined && (!fits(item.id, option) || model.weekLoad(placements.around(item.id, option), option, item.id) >= weeklyLimit)) {continue;}
            if (option !== undefined) {place(item.id, option);}
            const next = score();
            if (compareScores(next, best) < 0) {best = next; kept = true; break;}
            if (option !== undefined) {unplace(item.id, option);}
          }
          if (kept) {changed = true;} else {place(item.id, volunteerId);}
        }
      }
    }
  }
  return { assignments: improved ? schedule() : seed, report };
}
