import { pack } from '../src/pack.js';
import { buildPlan } from '../src/plan.js';
import type { RecordedRun, ReplayOptions } from './replay.js';

export interface Planner {
  readonly name: string;
  plan(
    units: readonly string[],
    history: readonly RecordedRun[],
    options: ReplayOptions,
    /** The run being billed. Only the oracle may look at it. */
    target?: RecordedRun,
  ): readonly (readonly string[])[];
}

function nearestRank(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1] as number;
}

/** The first release's planner: a 75th-percentile point estimate per unit and 10 s of headroom. */
const pointEstimates: Planner = {
  name: 'v0: p75 point estimates',
  plan: (units, history, options) =>
    pack(
      units.map((name) => {
        const samples = history.flatMap((run) =>
          name in run.units ? [run.units[name] as number] : [],
        );
        return { name, seconds: samples.length > 0 ? nearestRank(samples, 75) : 90 };
      }),
      {
        granularitySeconds: options.granularity,
        overheadSeconds: options.overhead,
        headroomSeconds: 10,
        maxGroupSeconds: 0,
        maxGroups: 0,
      },
    ).groups.map((group) => group.units),
};

function current(name: string, runFactor: boolean): Planner {
  return {
    name,
    plan: (units, history, options) =>
      buildPlan(
        units,
        history.map((run) => new Map(Object.entries(run.units))),
        new Map(),
        // Setup samples come from each run's measured jobs; the replay has one figure per run.
        history.map((run) => run.overhead),
        {
          granularitySeconds: options.granularity,
          overheadSeconds: options.overhead,
          headroomSeconds: 0,
          maxGroupSeconds: 0,
          maxGroups: 0,
          defaultSeconds: 90,
          runFactor,
        },
      ).result.groups.map((group) => group.units),
  };
}

export const planners: readonly Planner[] = [
  { name: 'one unit per job', plan: (units) => units.map((unit) => [unit]) },
  pointEstimates,
  current('v1: expected cost', false),
  current('v1: + plan for slow runs', true),
];

/** Plans with perfect knowledge of the run being billed: a lower bound, not a real planner. */
export const oraclePlanner: Planner = {
  name: 'oracle (knows the future)',
  plan: (units, _history, options, target) =>
    pack(
      units.map((name) => ({ name, seconds: target?.units[name] ?? 0 })),
      {
        granularitySeconds: options.granularity,
        overheadSeconds: target?.overhead ?? options.overhead,
        headroomSeconds: 0,
        maxGroupSeconds: 0,
        maxGroups: 0,
      },
    ).groups.map((group) => group.units),
};
