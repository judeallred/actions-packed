/**
 * Packs units of work into groups that each run as one CI job, minimizing billed time.
 *
 * Runners bill each job rounded up to a whole billing increment (usually a minute), plus a fixed
 * setup cost every job pays before any work starts. A balancer that only evens out wall time
 * ignores both, so it can produce two 70-second jobs that bill four minutes where one 130-second
 * job would bill three.
 *
 * Run times are uncertain, so a group planned just under a boundary often lands just over it.
 * This module therefore minimizes the *expected* number of billed increments under a noise model
 * (see model.ts): each unit varies on its own, and the whole run can be faster or slower. With
 * no spread the expected cost is exactly the rounded-up cost, so deterministic inputs behave as
 * before.
 */

export interface EstimatedUnit {
  readonly name: string;
  /** Typical run time of this unit alone, in seconds, excluding per-job setup. */
  readonly seconds: number;
  /** Spread of the unit's own run time, on the log scale. Zero means exact. */
  readonly logSigma?: number;
}

export interface PackOptions {
  /** Billing increment in seconds. Each job is billed in whole increments, rounded up. */
  readonly granularitySeconds: number;
  /** Fixed time every job spends before its first unit starts: checkout, install, and so on. */
  readonly overheadSeconds: number;
  /** Extra margin added to every group's duration before costing it, in seconds. */
  readonly headroomSeconds: number;
  /**
   * The longest a group may typically run, setup included. Units that exceed it on their own run
   * alone. Zero means automatic: the slowest unit's typical time plus setup, so packing never
   * lengthens the slowest job in a typical run.
   */
  readonly maxGroupSeconds: number;
  /** Upper bound on the number of groups, for runner concurrency limits. Zero means no limit. */
  readonly maxGroups: number;
  /** Spread of the run-wide speed factor, on the log scale. Zero means runs never vary as a whole. */
  readonly runLogSigma?: number;
}

export interface Group {
  readonly units: readonly string[];
  /** Sum of the units' typical times, excluding setup. */
  readonly workSeconds: number;
  /** Typical job duration: setup plus work. */
  readonly estimateSeconds: number;
  /** Increments this job bills in a typical run. */
  readonly billedIncrements: number;
  /** Increments this job is expected to bill, averaged over run-to-run variation. */
  readonly expectedIncrements: number;
}

export interface PackResult {
  readonly groups: readonly Group[];
  /** Typical-run billed increments. */
  readonly billedIncrements: number;
  /** Expected billed increments, averaged over run-to-run variation. */
  readonly expectedIncrements: number;
  /** Billed increments in a typical run if every unit ran as its own job. */
  readonly baselineBilledIncrements: number;
  /** Expected billed increments if every unit ran as its own job. */
  readonly baselineExpectedIncrements: number;
  readonly longestGroupSeconds: number;
  readonly capSeconds: number;
}

const byDurationDescending = (a: EstimatedUnit, b: EstimatedUnit): number =>
  b.seconds - a.seconds || a.name.localeCompare(b.name);

export function billedIncrements(seconds: number, granularitySeconds: number): number {
  return Math.max(1, Math.ceil(seconds / granularitySeconds));
}

/** Standard normal CDF, via the Abramowitz and Stegun 7.1.26 erf approximation (|error| < 2e-7). */
export function normalCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/** Inverse of the standard normal CDF, via Acklam's rational approximation (|error| < 1.2e-9). */
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) {
    throw new Error(`normalQuantile needs 0 < p < 1, got ${p}`);
  }
  const a = [
    -39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716,
    2.506628277459239,
  ];
  const b = [
    -54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972,
    -13.28068155288572,
  ];
  const c = [
    -0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const [a0, a1, a2, a3, a4, a5] = a as [number, number, number, number, number, number];
  const [b0, b1, b2, b3, b4] = b as [number, number, number, number, number];
  const [c0, c1, c2, c3, c4, c5] = c as [number, number, number, number, number, number];
  const [d0, d1, d2, d3] = d as [number, number, number, number];
  const tail = (q: number) =>
    (((((c0 * q + c1) * q + c2) * q + c3) * q + c4) * q + c5) /
    ((((d0 * q + d1) * q + d2) * q + d3) * q + 1);
  if (p < 0.02425) {
    return tail(Math.sqrt(-2 * Math.log(p)));
  }
  if (p > 1 - 0.02425) {
    return -tail(Math.sqrt(-2 * Math.log(1 - p)));
  }
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a0 * r + a1) * r + a2) * r + a3) * r + a4) * r + a5) * q) /
    (((((b0 * r + b1) * r + b2) * r + b3) * r + b4) * r + 1)
  );
}

// Equal-probability points of a standard normal, used to average over the run-wide factor. Unlike
// Gauss-Hermite, this stays accurate when the cost is a step function of the factor, which it is
// for units with little noise of their own.
const RUN_FACTOR_POINTS = 24;
const RUN_FACTOR_NODES = Array.from({ length: RUN_FACTOR_POINTS }, (_, i) =>
  normalQuantile((i + 0.5) / RUN_FACTOR_POINTS),
);

interface Moments {
  /** Sum of units' expected times (lognormal mean). */
  mean: number;
  /** Sum of units' variances. */
  variance: number;
  /** Sum of typical times, for the cap and reporting. */
  typical: number;
}

function unitMoments(unit: EstimatedUnit): Moments {
  const s2 = (unit.logSigma ?? 0) ** 2;
  return {
    mean: unit.seconds * Math.exp(s2 / 2),
    variance: unit.seconds ** 2 * Math.exp(s2) * (Math.exp(s2) - 1),
    typical: unit.seconds,
  };
}

/** Expected billed increments for a group with the given summed moments. */
function expectedCost(moments: Moments, options: PackOptions): number {
  const g = options.granularitySeconds;
  const runSigma = options.runLogSigma ?? 0;
  const base = options.overheadSeconds + options.headroomSeconds;
  const nodes = runSigma > 0 ? RUN_FACTOR_NODES : [0];
  const weight = 1 / nodes.length;
  let total = 0;
  for (let i = 0; i < nodes.length; i++) {
    const factor = Math.exp(runSigma * (nodes[i] as number));
    const mean = base + factor * moments.mean;
    const sd = factor * Math.sqrt(moments.variance);
    // E[max(1, ceil(T / g))] = 1 + sum over k >= 1 of P(T > k g)
    let cost = 1;
    if (sd === 0) {
      cost = billedIncrements(mean, g);
    } else {
      const last = Math.ceil((mean + 8 * sd) / g);
      for (let k = 1; k <= last; k++) {
        cost += 1 - normalCdf((k * g - mean) / sd);
      }
    }
    total += weight * cost;
  }
  return total;
}

class Layout {
  readonly groups: { units: EstimatedUnit[]; moments: Moments; cost: number }[] = [];

  constructor(
    private readonly options: PackOptions,
    private readonly capTypical: number,
  ) {}

  private costOf(moments: Moments): number {
    return expectedCost(moments, this.options);
  }

  static momentsOf(units: readonly EstimatedUnit[]): Moments {
    const sum: Moments = { mean: 0, variance: 0, typical: 0 };
    for (const unit of units) {
      const m = unitMoments(unit);
      sum.mean += m.mean;
      sum.variance += m.variance;
      sum.typical += m.typical;
    }
    return sum;
  }

  add(units: EstimatedUnit[]): void {
    const moments = Layout.momentsOf(units);
    this.groups.push({ units, moments, cost: this.costOf(moments) });
  }

  total(): number {
    return this.groups.reduce((sum, group) => sum + group.cost, 0);
  }

  fits(typical: number, unitCount: number): boolean {
    return unitCount <= 1 || this.options.overheadSeconds + typical <= this.capTypical + 1e-9;
  }

  private withUnit(moments: Moments, unit: EstimatedUnit, sign: 1 | -1): Moments {
    const m = unitMoments(unit);
    return {
      mean: moments.mean + sign * m.mean,
      variance: Math.max(0, moments.variance + sign * m.variance),
      typical: moments.typical + sign * m.typical,
    };
  }

  /** One pass of improving moves and swaps. Returns whether anything changed. */
  improve(): boolean {
    let changed = false;
    // Moves, including to a new group of its own.
    for (let a = 0; a < this.groups.length; a++) {
      const source = this.groups[a];
      if (!source) {
        continue;
      }
      for (const unit of [...source.units].sort(byDurationDescending)) {
        const without = this.withUnit(source.moments, unit, -1);
        const sourceAfter = source.units.length === 1 ? 0 : this.costOf(without);
        let best: { target: number; delta: number; after: Moments } | undefined;
        for (let b = 0; b <= this.groups.length; b++) {
          if (b === a) {
            continue;
          }
          const target = this.groups[b];
          const targetMoments = target?.moments ?? { mean: 0, variance: 0, typical: 0 };
          const after = this.withUnit(targetMoments, unit, 1);
          if (!this.fits(after.typical, (target?.units.length ?? 0) + 1)) {
            continue;
          }
          const delta = sourceAfter + this.costOf(after) - source.cost - (target ? target.cost : 0);
          if (delta < -1e-9 && (!best || delta < best.delta - 1e-12)) {
            best = { target: b, delta, after };
          }
        }
        if (best) {
          source.units.splice(source.units.indexOf(unit), 1);
          source.moments = without;
          source.cost = sourceAfter;
          const target = this.groups[best.target];
          if (target) {
            target.units.push(unit);
            target.moments = best.after;
            target.cost = this.costOf(best.after);
          } else {
            this.groups.push({ units: [unit], moments: best.after, cost: this.costOf(best.after) });
          }
          changed = true;
        }
      }
    }
    // Swaps between pairs of groups.
    for (let a = 0; a < this.groups.length; a++) {
      for (let b = a + 1; b < this.groups.length; b++) {
        const left = this.groups[a];
        const right = this.groups[b];
        if (!left || !right) {
          continue;
        }
        for (const u of [...left.units]) {
          for (const v of [...right.units]) {
            const leftAfter = this.withUnit(this.withUnit(left.moments, u, -1), v, 1);
            const rightAfter = this.withUnit(this.withUnit(right.moments, v, -1), u, 1);
            if (
              !this.fits(leftAfter.typical, left.units.length) ||
              !this.fits(rightAfter.typical, right.units.length)
            ) {
              continue;
            }
            const leftCost = this.costOf(leftAfter);
            const rightCost = this.costOf(rightAfter);
            if (leftCost + rightCost < left.cost + right.cost - 1e-9) {
              left.units[left.units.indexOf(u)] = v;
              right.units[right.units.indexOf(v)] = u;
              left.moments = leftAfter;
              right.moments = rightAfter;
              left.cost = leftCost;
              right.cost = rightCost;
              changed = true;
              break;
            }
          }
        }
      }
    }
    for (let i = this.groups.length - 1; i >= 0; i--) {
      if (this.groups[i]?.units.length === 0) {
        this.groups.splice(i, 1);
      }
    }
    return changed;
  }
}

function validate(units: readonly EstimatedUnit[], options: PackOptions): void {
  if (!(options.granularitySeconds > 0)) {
    throw new Error('granularitySeconds must be greater than zero');
  }
  for (const [label, value] of [
    ['overheadSeconds', options.overheadSeconds],
    ['headroomSeconds', options.headroomSeconds],
    ['maxGroupSeconds', options.maxGroupSeconds],
    ['maxGroups', options.maxGroups],
    ['runLogSigma', options.runLogSigma ?? 0],
  ] as const) {
    if (!(value >= 0) || !Number.isFinite(value)) {
      throw new Error(`${label} must be a finite number of at least zero`);
    }
  }
  const seen = new Set<string>();
  for (const unit of units) {
    if (seen.has(unit.name)) {
      throw new Error(`Duplicate unit: ${unit.name}`);
    }
    seen.add(unit.name);
    if (!(unit.seconds >= 0) || !Number.isFinite(unit.seconds)) {
      throw new Error(`Unit ${unit.name} has an invalid estimate: ${unit.seconds}`);
    }
    const sigma = unit.logSigma ?? 0;
    if (!(sigma >= 0) || !Number.isFinite(sigma)) {
      throw new Error(`Unit ${unit.name} has an invalid spread: ${sigma}`);
    }
  }
}

/** Best-fit decreasing on typical times: each unit joins the fullest group it fits in. */
function bestFitDecreasing(units: readonly EstimatedUnit[], capacity: number): EstimatedUnit[][] {
  const groups: { units: EstimatedUnit[]; work: number }[] = [];
  for (const unit of units) {
    let best: { units: EstimatedUnit[]; work: number } | undefined;
    for (const group of groups) {
      if (group.work + unit.seconds <= capacity && (!best || group.work > best.work)) {
        best = group;
      }
    }
    if (best) {
      best.units.push(unit);
      best.work += unit.seconds;
    } else {
      groups.push({ units: [unit], work: unit.seconds });
    }
  }
  return groups.map((group) => group.units);
}

/** Longest-processing-time-first into a fixed number of groups, used when maxGroups binds. */
function balanceInto(units: readonly EstimatedUnit[], count: number): EstimatedUnit[][] {
  const groups = Array.from({ length: count }, () => ({ units: [] as EstimatedUnit[], work: 0 }));
  for (const unit of units) {
    let lightest = groups[0] as { units: EstimatedUnit[]; work: number };
    for (const group of groups) {
      if (group.work < lightest.work) {
        lightest = group;
      }
    }
    lightest.units.push(unit);
    lightest.work += unit.seconds;
  }
  return groups.filter((group) => group.units.length > 0).map((group) => group.units);
}

export function pack(units: readonly EstimatedUnit[], options: PackOptions): PackResult {
  validate(units, options);
  const sorted = [...units].sort(byDurationDescending);
  const g = options.granularitySeconds;
  const longestSolo = (sorted[0]?.seconds ?? 0) + options.overheadSeconds;
  const capSeconds =
    options.maxGroupSeconds > 0 ? options.maxGroupSeconds : Math.max(longestSolo, g);
  const capWork = capSeconds - options.overheadSeconds;

  const solo = new Layout(options, capSeconds);
  for (const unit of sorted) {
    solo.add([unit]);
  }
  const baselineExpectedIncrements = solo.total();
  const baselineBilledIncrements = sorted.reduce(
    (sum, unit) => sum + billedIncrements(options.overheadSeconds + unit.seconds, g),
    0,
  );

  if (sorted.length === 0) {
    return {
      groups: [],
      billedIncrements: 0,
      expectedIncrements: 0,
      baselineBilledIncrements: 0,
      baselineExpectedIncrements: 0,
      longestGroupSeconds: 0,
      capSeconds,
    };
  }

  // Seed the search from best-fit layouts at a range of capacities, plus one unit per job, then
  // improve each with moves and swaps, and keep whichever is expected to bill least.
  const capacities = new Set<number>([capWork]);
  const step = Math.max(1, g / 24);
  for (let capacity = step; capacity < capWork; capacity += step) {
    capacities.add(Math.round(capacity * 100) / 100);
  }

  const score = (layout: Layout) => ({
    layout,
    cost: layout.total(),
    longest: Math.max(...layout.groups.map((group) => group.moments.typical)),
  });
  let best = score(solo);
  const seen = new Set<string>();
  for (const capacity of [...capacities].sort((a, b) => a - b)) {
    const seedGroups = bestFitDecreasing(sorted, capacity);
    const key = seedGroups.map((group) => group.map((unit) => unit.name).join(',')).join('|');
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const layout = new Layout(options, capSeconds);
    for (const group of seedGroups) {
      layout.add(group);
    }
    for (let pass = 0; pass < 30 && layout.improve(); pass++) {}
    const candidate = score(layout);
    if (
      candidate.cost < best.cost - 1e-9 ||
      (Math.abs(candidate.cost - best.cost) <= 1e-9 &&
        (candidate.longest < best.longest ||
          (candidate.longest === best.longest &&
            candidate.layout.groups.length < best.layout.groups.length)))
    ) {
      best = candidate;
    }
  }

  let chosen = best.layout.groups.map((group) => group.units);
  if (options.maxGroups > 0 && chosen.length > options.maxGroups) {
    chosen = balanceInto(sorted, options.maxGroups);
  }

  const groups: Group[] = chosen
    .map((group) => {
      const ordered = [...group].sort(byDurationDescending);
      const moments = Layout.momentsOf(ordered);
      const estimateSeconds = options.overheadSeconds + moments.typical;
      return {
        units: ordered.map((unit) => unit.name),
        workSeconds: moments.typical,
        estimateSeconds,
        billedIncrements: billedIncrements(estimateSeconds, g),
        expectedIncrements: expectedCost(moments, options),
      };
    })
    .sort(
      (a, b) =>
        b.estimateSeconds - a.estimateSeconds || (a.units[0] ?? '').localeCompare(b.units[0] ?? ''),
    );

  return {
    groups,
    billedIncrements: groups.reduce((sum, group) => sum + group.billedIncrements, 0),
    expectedIncrements: groups.reduce((sum, group) => sum + group.expectedIncrements, 0),
    baselineBilledIncrements,
    baselineExpectedIncrements,
    longestGroupSeconds: Math.max(...groups.map((group) => group.estimateSeconds)),
    capSeconds,
  };
}
