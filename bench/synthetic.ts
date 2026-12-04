/**
 * Generates CI runs that behave like real ones: a long tail of short units with one or two long
 * ones, each unit varying on its own, whole runs occasionally slower, and setup that wobbles.
 * Deterministic for a given seed, so benchmarks and tests reproduce exactly.
 */
import type { RecordedRun } from './replay.js';

export interface SyntheticOptions {
  readonly seed: number;
  readonly units: number;
  readonly runs: number;
  /** Chance a run is a slow one, where everything takes longer. */
  readonly slowRunChance: number;
  readonly slowRunFactor: number;
}

export const DEFAULT_SYNTHETIC: SyntheticOptions = {
  seed: 7,
  units: 36,
  runs: 16,
  slowRunChance: 0.2,
  slowRunFactor: 1.3,
};

function generator(seed: number): () => number {
  // mulberry32
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(next: () => number): number {
  const u = Math.max(next(), 1e-12);
  const v = next();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function syntheticRuns(options: SyntheticOptions = DEFAULT_SYNTHETIC): RecordedRun[] {
  const next = generator(options.seed);
  const units = Array.from({ length: options.units }, (_, i) => {
    // Mostly 20-90 s, with the first unit long.
    const typical = i === 0 ? 170 : Math.exp(Math.log(20) + next() * Math.log(90 / 20));
    return { name: `unit-${String(i + 1).padStart(2, '0')}`, typical, sigma: 0.05 + next() * 0.25 };
  });
  return Array.from({ length: options.runs }, (_, run) => {
    const slow = next() < options.slowRunChance ? options.slowRunFactor : 1;
    const factor = slow * Math.exp(0.05 * gaussian(next));
    const times: Record<string, number> = {};
    for (const unit of units) {
      times[unit.name] =
        Math.round(unit.typical * factor * Math.exp(unit.sigma * gaussian(next)) * 10) / 10;
    }
    return {
      id: `synthetic-${run + 1}`,
      units: times,
      overhead: Math.round((20 + 3 * gaussian(next)) * 10) / 10,
    };
  });
}
