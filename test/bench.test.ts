import { beforeAll, describe, expect, it } from 'vitest';
import { oraclePlanner, type Planner, planners } from '../bench/planners.js';
import { type RecordedRun, replay } from '../bench/replay.js';
import { DEFAULT_SYNTHETIC, syntheticRuns } from '../bench/synthetic.js';

const options = { granularity: 60, overhead: 20, warmup: 3, historyRuns: 5 };

function byName(name: string): Planner {
  const planner = planners.find((p) => p.name === name);
  if (!planner) {
    throw new Error(`No planner named ${name}`);
  }
  return planner;
}

function meanBilled(runs: readonly RecordedRun[], planner: Planner): number {
  const scores = replay(runs, planner, options);
  return scores.reduce((sum, s) => sum + s.billed, 0) / scores.length;
}

interface DatasetResult {
  readonly solo: number;
  readonly previous: number;
  readonly current: number;
  readonly oracle: number;
}

describe('replay on synthetic runs (regression gate for planner changes)', () => {
  // Several seeds, so a change cannot win on one lucky dataset. Each replay plans every run, so
  // compute them once and share the results across the assertions.
  let results: DatasetResult[] = [];

  beforeAll(() => {
    results = [7, 11, 23].map((seed) => {
      const runs = syntheticRuns({ ...DEFAULT_SYNTHETIC, seed });
      return {
        solo: meanBilled(runs, byName('one unit per job')),
        previous: meanBilled(runs, byName('v0: p75 point estimates')),
        current: meanBilled(runs, byName('v1: expected cost')),
        oracle: meanBilled(runs, oraclePlanner),
      };
    });
  }, 180_000);

  it('beats one unit per job by a wide margin', () => {
    for (const result of results) {
      expect(result.current).toBeLessThan(0.8 * result.solo);
    }
  });

  it('is no worse than point estimates', () => {
    const current = results.reduce((sum, r) => sum + r.current, 0);
    const previous = results.reduce((sum, r) => sum + r.previous, 0);
    expect(current).toBeLessThanOrEqual(previous);
  });

  it('stays within 12% of a planner that knows the future', () => {
    for (const result of results) {
      expect(result.current).toBeLessThanOrEqual(result.oracle * 1.12);
    }
  });
});
