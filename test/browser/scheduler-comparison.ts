import { compareDataset } from '../comparison/compare';
import { datasets } from '../comparison/datasets';
import type { DatasetName } from '../comparison/datasets';
import { proposalSearch } from '../../src/shared/domain/schedule-proposal';
import { proposeSchedule } from '../helpers/proposal';

/** Drives the search as the client does: a timer tick before every slice, so the page can stay responsive. */
async function timedSearch(name: DatasetName) {
  const inputs = datasets[name]();
  const seedStart = performance.now();
  proposeSchedule(inputs, 0);
  const seedMs = performance.now() - seedStart;
  const start = performance.now();
  const steps = proposalSearch(inputs);
  for (;;) {
    await new Promise(resolve => { setTimeout(resolve, 0); });
    if (steps.next().done) {break;}
  }
  return { seedMs, searchMs: performance.now() - start };
}

const api = { compare: (name: DatasetName) => compareDataset(datasets[name]()), time: timedSearch, userAgent: navigator.userAgent };
declare global { interface Window { schedulerComparison: typeof api } }
window.schedulerComparison = api;
