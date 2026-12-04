/**
 * Replays planners against recorded runs. Each run is planned from the runs before it and then
 * billed against what actually happened in it, which is how a plan is used in CI.
 *
 * Usage: pnpm run bench [-- <dataset.json> [fixed-layout.json]]. Without a dataset it replays
 * synthetic runs from bench/synthetic.ts.
 *
 * dataset.json: [{ "id": "...", "units": { "<unit>": seconds }, "overhead": seconds }, ...] in
 * chronological order. fixed-layout.json, optional: [["unitA", "unitB"], ...], a static layout to
 * compare against, such as a hand-tuned one.
 */
import { readFile } from 'node:fs/promises';
import { billedIncrements } from '../src/pack.js';
import { oraclePlanner, type Planner, planners } from './planners.js';
import { syntheticRuns } from './synthetic.js';

export interface RecordedRun {
  readonly id: string;
  readonly units: Readonly<Record<string, number>>;
  readonly overhead: number;
}

interface Score {
  billed: number;
  longest: number;
  groups: number;
}

function bill(
  layout: readonly (readonly string[])[],
  run: RecordedRun,
  granularity: number,
): Score {
  let billed = 0;
  let longest = 0;
  for (const group of layout) {
    const seconds = run.overhead + group.reduce((sum, unit) => sum + (run.units[unit] ?? 0), 0);
    billed += billedIncrements(seconds, granularity);
    longest = Math.max(longest, seconds);
  }
  return { billed, longest, groups: layout.length };
}

export interface ReplayOptions {
  readonly granularity: number;
  readonly overhead: number;
  readonly warmup: number;
  readonly historyRuns: number;
}

export function replay(
  runs: readonly RecordedRun[],
  planner: Planner,
  options: ReplayOptions,
): Score[] {
  const scores: Score[] = [];
  for (let index = options.warmup; index < runs.length; index++) {
    const history = runs.slice(Math.max(0, index - options.historyRuns), index);
    const target = runs[index] as RecordedRun;
    const layout = planner.plan(Object.keys(target.units), history, options, target);
    scores.push(bill(layout, target, options.granularity));
  }
  return scores;
}

const mean = (values: readonly number[]) => values.reduce((a, b) => a + b, 0) / values.length;

async function main(): Promise<void> {
  const [datasetPath, layoutPath] = process.argv.slice(2).filter((arg) => arg !== '--');
  const runs = datasetPath
    ? (JSON.parse(await readFile(datasetPath, 'utf8')) as RecordedRun[])
    : syntheticRuns();
  if (!datasetPath) {
    console.log('No dataset given, so replaying synthetic runs (bench/synthetic.ts).');
  }
  const fixed = layoutPath
    ? (JSON.parse(await readFile(layoutPath, 'utf8')) as string[][])
    : undefined;
  const options: ReplayOptions = {
    granularity: 60,
    overhead: Number(process.env.BENCH_OVERHEAD ?? 20),
    warmup: Number(process.env.BENCH_WARMUP ?? 1),
    historyRuns: Number(process.env.BENCH_HISTORY ?? 5),
  };
  const all: Planner[] = [...planners, oraclePlanner];
  if (fixed) {
    all.push({ name: 'fixed layout', plan: () => fixed });
  }
  console.log(
    `${runs.length} runs, planning each from up to ${options.historyRuns} earlier runs, overhead ${options.overhead} s, skipping the first ${options.warmup}.`,
  );
  console.log(
    `${'planner'.padEnd(28)} ${'billed/run'.padStart(10)} ${'worst'.padStart(6)} ${'longest'.padStart(8)} ${'groups'.padStart(7)}`,
  );
  for (const planner of all) {
    const scores = replay(runs, planner, options);
    if (process.env.BENCH_DETAIL) {
      console.log(`  per run: ${scores.map((s) => s.billed).join(' ')}`);
    }
    console.log(
      `${planner.name.padEnd(28)} ${mean(scores.map((s) => s.billed))
        .toFixed(1)
        .padStart(
          10,
        )} ${String(Math.max(...scores.map((s) => s.billed))).padStart(6)} ${`${Math.round(Math.max(...scores.map((s) => s.longest)))} s`.padStart(8)} ${mean(
        scores.map((s) => s.groups),
      )
        .toFixed(1)
        .padStart(7)}`,
    );
  }
}

if (process.argv[1]?.endsWith('replay.mjs')) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
