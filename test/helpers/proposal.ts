import { proposalSearch } from '../../src/shared/domain/schedule-proposal';
import type { Proposal, SchedulingInputs } from '../../src/shared/domain/schedule-proposal';
import { searchBudget } from '../../src/shared/domain/schedule-search';

/** The browser's proposal, run to completion without pausing for a page. */
export function proposeSchedule(inputs: SchedulingInputs, budget = searchBudget): Proposal {
  const steps = proposalSearch(inputs, budget);
  for (;;) {
    const step = steps.next();
    if (step.done) {return step.value;}
  }
}
