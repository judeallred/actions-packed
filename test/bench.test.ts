import { describe, expect, it } from 'vitest';
import { oraclePlanner, planners } from '../bench/planners.js';
import { type RecordedRun, replay } from '../bench/replay.js';
import { DEFAULT_SYNTHETIC, syntheticRuns } from '../bench/synthetic.js';

const options = { granularity: 60, overhead: 20, warmup: 3, historyRuns: 5 };

function meanBilled(runs: readonly RecordedRun[], name: string): number {
  const planner = planners.find((p) => p.name === name);
  if (!planner) {
    throw new Error(`No planner named ${name}`);
  }
  const scores = replay(runs, planner, options);
  return scores.reduce((sum, s) => sum + s.billed, 0) / scores.length;
}

describe('replay on synthetic runs (regression gate for planner changes)', () => {
  // Several seeds, so a change cannot win on one lucky dataset.
  const datasets = [7, 11, 23].map((seed) => syntheticRuns({ ...DEFAULT_SYNTHETIC, seed }));

  it('beats one unit per job by a wide margin', () => {
    for (const runs of datasets) {
      expect(meanBilled(runs, 'v1: expected cost')).toBeLessThan(
        0.8 * meanBilled(runs, 'one unit per job'),
      );
    }
  });

  it('is no worse than point estimates', () => {
    let current = 0;
    let previous = 0;
    for (const runs of datasets) {
      current += meanBilled(runs, 'v1: expected cost');
      previous += meanBilled(runs, 'v0: p75 point estimates');
    }
    expect(current).toBeLessThanOrEqual(previous);
  });

  it('stays within 12% of a planner that knows the future', () => {
    for (const runs of datasets) {
      const scores = replay(runs, oraclePlanner, options);
      const best = scores.reduce((sum, s) => sum + s.billed, 0) / scores.length;
      expect(meanBilled(runs, 'v1: expected cost')).toBeLessThanOrEqual(best * 1.12);
    }
  });
});
