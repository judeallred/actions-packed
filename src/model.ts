/**
 * A noise model of unit run times, fitted from history.
 *
 * Run times vary in two ways. Units slow down together when the whole run is slow (a busy runner
 * fleet, a cold cache), and each unit also varies on its own. These two behave differently inside
 * a group: independent noise partly cancels out as units are added, while a run-wide slowdown
 * stretches the whole group. So the model has two layers:
 *
 *   seconds(unit, run) = typical(unit) × runFactor(run) × unitNoise(unit, run)
 *
 * with log(runFactor) ~ Normal(0, runLogSigma²) and log(unitNoise) ~ Normal(0, logSigma(unit)²).
 * Each spread is shrunk toward a prior when there are few samples, so one lucky or unlucky run
 * cannot convince the planner that a unit never varies.
 */

export interface UnitModel {
  readonly name: string;
  /** Run time in a typical run, in seconds. */
  readonly seconds: number;
  /** Standard deviation of the unit's own noise, on the log scale. */
  readonly logSigma: number;
  readonly samples: number;
  readonly source: 'history' | 'seed' | 'default';
}

export interface NoiseModel {
  readonly units: readonly UnitModel[];
  /** Standard deviation of the run-wide factor, on the log scale. */
  readonly runLogSigma: number;
  /** How many runs informed the run-wide spread. */
  readonly runs: number;
}

/** One run's observed seconds per unit. */
export type RunSample = ReadonlyMap<string, number>;

export interface ModelOptions {
  readonly defaultSeconds: number;
  /** Prior spread of a unit's own noise, on the log scale. */
  readonly priorUnitLogSigma: number;
  /** Prior spread of the run-wide factor, on the log scale. */
  readonly priorRunLogSigma: number;
  /** How many samples' worth of weight the priors carry. */
  readonly priorStrength: number;
  /** Extra spread for a unit planned from a seed or default rather than history. */
  readonly unknownLogSigma: number;
}

export const DEFAULT_MODEL_OPTIONS: Omit<ModelOptions, 'defaultSeconds'> = {
  priorUnitLogSigma: 0.15,
  priorRunLogSigma: 0.15,
  priorStrength: 3,
  unknownLogSigma: 0.4,
};

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

function shrunkVariance(
  sumOfSquares: number,
  degreesOfFreedom: number,
  prior: number,
  strength: number,
): number {
  return (sumOfSquares + strength * prior * prior) / (degreesOfFreedom + strength);
}

export function fitModel(
  units: readonly string[],
  runs: readonly RunSample[],
  seed: ReadonlyMap<string, number>,
  options: ModelOptions,
): NoiseModel {
  // log seconds per unit per run, for units we are planning
  const logs = runs.map((run) => {
    const entries = new Map<string, number>();
    for (const unit of units) {
      const seconds = run.get(unit);
      if (seconds !== undefined && seconds > 0) {
        entries.set(unit, Math.log(seconds));
      }
    }
    return entries;
  });

  const unitLevel = new Map<string, number>();
  for (const unit of units) {
    const values = logs.flatMap((run) => (run.has(unit) ? [run.get(unit) as number] : []));
    if (values.length > 0) {
      unitLevel.set(unit, median(values));
    }
  }

  // Alternate between run factors and unit levels. Medians keep one outlier from moving either.
  let runLevel = logs.map(() => 0);
  for (let iteration = 0; iteration < 8; iteration++) {
    runLevel = logs.map((run) => {
      const residuals = [...run].flatMap(([unit, value]) =>
        unitLevel.has(unit) ? [value - (unitLevel.get(unit) as number)] : [],
      );
      // A run with only a couple of units says little about the run as a whole.
      return residuals.length >= 3 ? median(residuals) : 0;
    });
    for (const unit of unitLevel.keys()) {
      const values = logs.flatMap((run, index) =>
        run.has(unit) ? [(run.get(unit) as number) - (runLevel[index] as number)] : [],
      );
      unitLevel.set(unit, median(values));
    }
  }
  // Express unit levels relative to a typical run.
  const informative = runLevel.filter((_, index) => (logs[index]?.size ?? 0) >= 3);
  const center = informative.length > 0 ? median(informative) : 0;
  runLevel = runLevel.map((level) => level - center);
  for (const [unit, level] of unitLevel) {
    unitLevel.set(unit, level + center);
  }

  const runSquares = informative.reduce((sum, level) => sum + (level - center) ** 2, 0);
  const runLogSigma = Math.sqrt(
    shrunkVariance(
      runSquares,
      Math.max(0, informative.length - 1),
      options.priorRunLogSigma,
      options.priorStrength,
    ),
  );

  const models = units.map((name): UnitModel => {
    const level = unitLevel.get(name);
    if (level === undefined) {
      const seeded = seed.get(name);
      return {
        name,
        seconds: seeded ?? options.defaultSeconds,
        logSigma: options.unknownLogSigma,
        samples: 0,
        source: seeded === undefined ? 'default' : 'seed',
      };
    }
    let squares = 0;
    let count = 0;
    logs.forEach((run, index) => {
      if (run.has(name)) {
        squares += ((run.get(name) as number) - level - (runLevel[index] as number)) ** 2;
        count++;
      }
    });
    return {
      name,
      seconds: Math.exp(level),
      logSigma: Math.sqrt(
        shrunkVariance(
          squares,
          Math.max(0, count - 1),
          options.priorUnitLogSigma,
          options.priorStrength,
        ),
      ),
      samples: count,
      source: 'history',
    };
  });

  return { units: models, runLogSigma, runs: informative.length };
}
