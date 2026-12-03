import type { EstimatedUnit } from './pack.js';

/** What the run action records for one job, and what the plan action reads back as history. */
export interface TimingRecord {
  readonly version: 1;
  readonly pool: string;
  readonly group: string;
  readonly units: readonly UnitTiming[];
}

export interface UnitTiming {
  readonly name: string;
  readonly seconds: number;
  readonly outcome: 'success' | 'failure';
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
  return { version: 1, pool: record.pool, group: record.group, units: record.units };
}

/** Collects successful run times per unit. A failed run may have stopped early, so it is skipped. */
export function collectSamples(records: readonly TimingRecord[]): Map<string, number[]> {
  const samples = new Map<string, number[]>();
  for (const record of records) {
    for (const unit of record.units) {
      if (unit.outcome !== 'success') {
        continue;
      }
      const list = samples.get(unit.name) ?? [];
      list.push(unit.seconds);
      samples.set(unit.name, list);
    }
  }
  return samples;
}

/** Nearest-rank percentile of a non-empty list. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    throw new Error('Cannot take a percentile of no values');
  }
  if (!(p >= 0 && p <= 100)) {
    throw new Error(`Percentile must be between 0 and 100, got ${p}`);
  }
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1] as number;
}

export type EstimateSource = 'history' | 'seed' | 'default';

export interface ResolvedEstimate extends EstimatedUnit {
  readonly source: EstimateSource;
  readonly samples: number;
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

export interface EstimateOptions {
  readonly percentile: number;
  readonly defaultSeconds: number;
}

/** History first, then the seed, then the default. */
export function resolveEstimates(
  units: readonly string[],
  samples: ReadonlyMap<string, readonly number[]>,
  seed: ReadonlyMap<string, number>,
  options: EstimateOptions,
): ResolvedEstimate[] {
  return units.map((name) => {
    const history = samples.get(name);
    if (history && history.length > 0) {
      return {
        name,
        seconds: percentile(history, options.percentile),
        source: 'history',
        samples: history.length,
      };
    }
    const seeded = seed.get(name);
    if (seeded !== undefined) {
      return { name, seconds: seeded, source: 'seed', samples: 0 };
    }
    return { name, seconds: options.defaultSeconds, source: 'default', samples: 0 };
  });
}
