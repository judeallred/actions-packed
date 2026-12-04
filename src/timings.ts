import type { RunSample } from './model.js';

/** What the run action records for one job, and what the plan action reads back as history. */
export interface TimingRecord {
  readonly version: 1;
  readonly pool: string;
  readonly group: string;
  readonly units: readonly UnitTiming[];
  /**
   * The runner the job ran on, which the plan matches against the jobs API to learn how long a
   * job spends outside its units. Absent in records written before it was added.
   */
  readonly runner?: string;
}

export interface UnitTiming {
  readonly name: string;
  readonly seconds: number;
  readonly outcome: 'success' | 'failure';
}

/** A timing record together with the run it came from. */
export interface RunRecord {
  readonly runId: number;
  readonly record: TimingRecord;
}

function isUnitTiming(value: unknown): value is UnitTiming {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.name === 'string' &&
    typeof candidate.seconds === 'number' &&
    Number.isFinite(candidate.seconds) &&
    candidate.seconds >= 0 &&
    (candidate.outcome === 'success' || candidate.outcome === 'failure')
  );
}

/** Parses a record from an artifact. Anything malformed is rejected rather than half-read. */
export function parseTimingRecord(text: string): TimingRecord {
  const value: unknown = JSON.parse(text);
  if (typeof value !== 'object' || value === null) {
    throw new Error('Timing record is not an object');
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 1) {
    throw new Error(`Unsupported timing record version: ${String(record.version)}`);
  }
  if (typeof record.pool !== 'string' || typeof record.group !== 'string') {
    throw new Error('Timing record is missing its pool or group');
  }
  if (!Array.isArray(record.units) || !record.units.every(isUnitTiming)) {
    throw new Error('Timing record has malformed units');
  }
  if (record.runner !== undefined && typeof record.runner !== 'string') {
    throw new Error('Timing record has a malformed runner');
  }
  return {
    version: 1,
    pool: record.pool,
    group: record.group,
    units: record.units,
    ...(typeof record.runner === 'string' ? { runner: record.runner } : {}),
  };
}

/**
 * One sample map per run: each unit's successful run time. A failed run may have stopped early,
 * so it is skipped. A unit seen twice in a run (a re-run attempt) keeps the later time.
 */
export function runSamples(records: readonly RunRecord[]): RunSample[] {
  const byRun = new Map<number, Map<string, number>>();
  for (const { runId, record } of records) {
    const run = byRun.get(runId) ?? new Map<string, number>();
    for (const unit of record.units) {
      if (unit.outcome === 'success') {
        run.set(unit.name, unit.seconds);
      }
    }
    byRun.set(runId, run);
  }
  return [...byRun.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, run]) => run)
    .filter((run) => run.size > 0);
}

export interface JobDuration {
  readonly runner: string;
  readonly seconds: number;
}

/**
 * How long each recorded job spent outside its units: checkout, install, cache restore, artifact
 * upload, and runner startup. Matched by runner name, which is unique per job.
 */
export function overheadSamples(
  records: readonly RunRecord[],
  jobs: ReadonlyMap<number, readonly JobDuration[]>,
): number[] {
  const samples: number[] = [];
  for (const { runId, record } of records) {
    if (!record.runner) {
      continue;
    }
    const job = jobs.get(runId)?.find((candidate) => candidate.runner === record.runner);
    if (!job) {
      continue;
    }
    const work = record.units.reduce((sum, unit) => sum + unit.seconds, 0);
    const overhead = job.seconds - work;
    if (overhead >= 0) {
      samples.push(overhead);
    }
  }
  return samples;
}

/** Parses a seed file of `{ "unit": seconds }`, used when a unit has no history yet. */
export function parseSeed(text: string): Map<string, number> {
  const value: unknown = JSON.parse(text);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Seed timings must be a JSON object of unit names to seconds');
  }
  const seed = new Map<string, number>();
  for (const [name, seconds] of Object.entries(value)) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
      throw new Error(
        `Seed timing for ${name} must be a number of seconds, got ${String(seconds)}`,
      );
    }
    seed.set(name, seconds);
  }
  return seed;
}

/** Median of a non-empty list. */
export function median(values: readonly number[]): number {
  if (values.length === 0) {
    throw new Error('Cannot take the median of no values');
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}
