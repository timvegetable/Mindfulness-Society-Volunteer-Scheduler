import { inputsSnapshot, reviewProposal } from '../../src/shared/domain/schedule-proposal';
import { proposeSchedule } from '../helpers/proposal';
import type { Proposal, SchedulingInputs } from '../../src/shared/domain/schedule-proposal';
import { compareScores, scheduleModel, scoreLevels, scoreSchedule } from '../../src/shared/domain/schedule-rules';
import { deriveSchedule } from '../../src/shared/domain/scheduler';
import type { SearchReport } from '../../src/shared/domain/schedule-search';

export type ScoreLevel = typeof scoreLevels[number];

/** What one algorithm's schedule looks like on a dataset. Everything here is deterministic. */
export interface Outcome {
  /** Every objective level, lower is better, in `scoreLevels` order. */
  score: Record<ScoreLevel, number>;
  /** Upcoming sessions needing staff that have no one. */
  unstaffedSessions: number;
  /** Upcoming sessions needing staff that have every position filled. */
  fullyStaffedSessions: number;
  /** Published assignments on upcoming sessions that the schedule moves. */
  displacedPublished: number;
  /** Sessions whose backup list differs from the one the published assignments give; null when nothing is published. */
  backupChanges: number | null;
  /** Hard-rule violations found by the publish check; every compared result must have none. */
  violations: number;
}
export interface DatasetComparison {
  sessions: number;
  volunteers: number;
  published: number;
  greedy: Outcome;
  optimizing: Outcome & SearchReport & {
    /** Sessions whose backup list differs from the greedy schedule's. */
    backupChangesFromGreedy: number;
  };
  /** Negative when the optimizing schedule is better, 0 on a tie, positive when it is worse (never expected). */
  comparison: number;
}

/** Each session's ordered backup list as one string, so two lists compare by equality. */
function backupLists(backups: Proposal['backups']) {
  const lists = new Map<string, string>();
  for (const { sessionId, volunteerId } of backups) {lists.set(sessionId, `${lists.get(sessionId) ?? ''}${volunteerId},`);}
  return lists;
}

/**
 * Runs the seed greedy allocator (`proposeSchedule` with a zero budget) and the optimizing search on `inputs`
 * under the same clock and cutover, and measures both with the shared scorer and the publish check.
 */
export function compareDataset(inputs: SchedulingInputs, budget?: number): DatasetComparison {
  const snapshot = inputsSnapshot(inputs);
  const model = scheduleModel(snapshot, inputs);
  const required = model.sessions.filter(session => session.requiredStaffCount > 0);
  const published = deriveSchedule(snapshot, model, model.published).backups;
  const differing = (a: Proposal['backups'], b: Proposal['backups']) => {
    const left = backupLists(a), right = backupLists(b);
    return model.sessions.filter(session => left.get(session.id) !== right.get(session.id)).length;
  };
  const outcome = (proposal: Proposal): Outcome => {
    const staffed = new Map<string, number>();
    for (const { sessionId } of proposal.assignments) {staffed.set(sessionId, (staffed.get(sessionId) ?? 0) + 1);}
    const score = scoreSchedule(model, proposal.assignments);
    return {
      score: Object.fromEntries(scoreLevels.map((level, index) => [level, score[index]!])) as Record<ScoreLevel, number>,
      unstaffedSessions: required.filter(session => !staffed.get(session.id)).length,
      fullyStaffedSessions: required.filter(session => (staffed.get(session.id) ?? 0) >= session.requiredStaffCount).length,
      displacedPublished: score[scoreLevels.indexOf('publishedDropped')]!,
      backupChanges: model.published.length ? differing(published, proposal.backups) : null,
      violations: reviewProposal(snapshot, inputs, proposal.assignments).violations.length,
    };
  };
  const greedy = proposeSchedule(inputs, 0), optimizing = proposeSchedule(inputs, budget);
  return {
    sessions: model.sessions.length, volunteers: inputs.volunteers.length, published: model.published.length,
    greedy: outcome(greedy),
    optimizing: { ...outcome(optimizing), ...optimizing.search, backupChangesFromGreedy: differing(greedy.backups, optimizing.backups) },
    comparison: compareScores(scoreSchedule(model, optimizing.assignments), scoreSchedule(model, greedy.assignments)),
  };
}

/** How a search at `budget` ends on `inputs`: the work it used, whether it stopped at the limit, and the schedule's score. */
export interface BudgetTrial { work: number; exhausted: boolean; score: ReadonlyArray<number> }
export function trialBudget(inputs: SchedulingInputs, budget: number): BudgetTrial {
  const proposal = proposeSchedule(inputs, budget);
  return { work: proposal.search.work, exhausted: proposal.search.exhausted, score: scoreSchedule(scheduleModel(inputsSnapshot(inputs), inputs), proposal.assignments) };
}
