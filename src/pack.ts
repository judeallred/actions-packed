/**
 * Packs units of work into groups that each run as one CI job, minimizing billed time.
 *
 * Runners bill each job rounded up to a whole billing increment (usually a minute), plus a fixed
 * setup cost every job pays before any work starts. A balancer that only evens out wall time
 * ignores both, so it can produce two 70-second jobs that bill four minutes where one 130-second
 * job would bill three. This module minimizes the billed total instead, subject to a cap on how
 * long any one group may run.
 */

export interface EstimatedUnit {
  readonly name: string;
  /** Expected run time of this unit alone, in seconds, excluding per-job setup. */
  readonly seconds: number;
}

export interface PackOptions {
  /** Billing increment in seconds. Each job is billed in whole increments, rounded up. */
  readonly granularitySeconds: number;
  /** Fixed time every job spends before its first unit starts: checkout, install, and so on. */
  readonly overheadSeconds: number;
  /** Safety margin kept below each billing boundary, so ordinary variance does not cross it. */
  readonly headroomSeconds: number;
  /**
   * The longest a group may run, setup included. Units that exceed it on their own run alone.
   * Zero means automatic: the longest single unit plus setup, so packing never lengthens the
   * slowest job.
   */
  readonly maxGroupSeconds: number;
  /** Upper bound on the number of groups, for runner concurrency limits. Zero means no limit. */
  readonly maxGroups: number;
}

export interface Group {
  readonly units: readonly string[];
  /** Sum of the units' estimates, excluding setup. */
  readonly workSeconds: number;
  /** Expected job duration: setup plus work. */
  readonly estimateSeconds: number;
  /** Billing increments this job is expected to consume. */
  readonly billedIncrements: number;
}

export interface PackResult {
  readonly groups: readonly Group[];
  readonly billedIncrements: number;
  /** Billing increments if every unit ran as its own job, for comparison. */
  readonly baselineBilledIncrements: number;
  readonly longestGroupSeconds: number;
  readonly capSeconds: number;
}

interface MutableGroup {
  units: EstimatedUnit[];
  work: number;
}

const byDurationDescending = (a: EstimatedUnit, b: EstimatedUnit): number =>
  b.seconds - a.seconds || a.name.localeCompare(b.name);

function validate(units: readonly EstimatedUnit[], options: PackOptions): void {
  if (!(options.granularitySeconds > 0)) {
    throw new Error('granularitySeconds must be greater than zero');
  }
  for (const [label, value] of [
    ['overheadSeconds', options.overheadSeconds],
    ['headroomSeconds', options.headroomSeconds],
    ['maxGroupSeconds', options.maxGroupSeconds],
    ['maxGroups', options.maxGroups],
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
  }
}

export function billedIncrements(seconds: number, granularitySeconds: number): number {
  return Math.max(1, Math.ceil(seconds / granularitySeconds));
}

function finish(groups: MutableGroup[], options: PackOptions): Group[] {
  return groups
    .filter((group) => group.units.length > 0)
    .map((group) => {
      const units = [...group.units].sort(byDurationDescending);
      const estimateSeconds = options.overheadSeconds + group.work;
      return {
        units: units.map((unit) => unit.name),
        workSeconds: group.work,
        estimateSeconds,
        billedIncrements: billedIncrements(estimateSeconds, options.granularitySeconds),
      };
    })
    .sort(
      (a, b) =>
        b.estimateSeconds - a.estimateSeconds || (a.units[0] ?? '').localeCompare(b.units[0] ?? ''),
    );
}

/**
 * Increments a group would bill if it ran a headroom's worth slower than estimated. Comparing
 * packings on this, rather than on the bare estimate, keeps groups off the edge of a boundary.
 */
function riskCost(work: number, options: PackOptions): number {
  return billedIncrements(
    options.overheadSeconds + work + options.headroomSeconds,
    options.granularitySeconds,
  );
}

function totalCost(groups: readonly MutableGroup[], options: PackOptions): number {
  let cost = 0;
  for (const group of groups) {
    if (group.units.length > 0) {
      cost += riskCost(group.work, options);
    }
  }
  return cost;
}

/** Best-fit decreasing: each unit goes into the fullest group that still has room for it. */
function bestFitDecreasing(units: readonly EstimatedUnit[], capacity: number): MutableGroup[] {
  const groups: MutableGroup[] = [];
  for (const unit of units) {
    let best: MutableGroup | undefined;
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
  return groups;
}

/**
 * Moves units out of a group when that lowers its billed increments and the receiving group's
 * increments do not rise. Emptying a group entirely saves the setup it would have paid.
 */
function improve(groups: MutableGroup[], capWork: number, options: PackOptions): void {
  const cost = (work: number) => riskCost(work, options);
  for (let pass = 0; pass < 20; pass++) {
    let moved = false;
    const ordered = [...groups].sort((a, b) => a.work - b.work);
    for (const source of ordered) {
      for (const unit of [...source.units].sort(byDurationDescending)) {
        const sourceBefore = cost(source.work);
        const sourceAfter = source.units.length === 1 ? 0 : cost(source.work - unit.seconds);
        if (sourceAfter >= sourceBefore) {
          continue;
        }
        let target: MutableGroup | undefined;
        for (const candidate of groups) {
          if (candidate === source || candidate.units.length === 0) {
            continue;
          }
          const work = candidate.work + unit.seconds;
          if (work <= capWork && cost(work) === cost(candidate.work)) {
            if (!target || candidate.work > target.work) {
              target = candidate;
            }
          }
        }
        if (target) {
          source.units.splice(source.units.indexOf(unit), 1);
          source.work -= unit.seconds;
          target.units.push(unit);
          target.work += unit.seconds;
          moved = true;
        }
      }
    }
    if (!moved) {
      return;
    }
  }
}

/** Longest-processing-time-first into a fixed number of groups, used when maxGroups binds. */
function balanceInto(units: readonly EstimatedUnit[], count: number): MutableGroup[] {
  const groups: MutableGroup[] = Array.from({ length: count }, () => ({
    units: [],
    work: 0,
  }));
  for (const unit of units) {
    let lightest = groups[0] as MutableGroup;
    for (const group of groups) {
      if (group.work < lightest.work) {
        lightest = group;
      }
    }
    lightest.units.push(unit);
    lightest.work += unit.seconds;
  }
  return groups;
}

export function pack(units: readonly EstimatedUnit[], options: PackOptions): PackResult {
  validate(units, options);
  const sorted = [...units].sort(byDurationDescending);
  const g = options.granularitySeconds;
  const baselineBilledIncrements = sorted.reduce(
    (sum, unit) => sum + billedIncrements(options.overheadSeconds + unit.seconds, g),
    0,
  );
  const longestSolo = (sorted[0]?.seconds ?? 0) + options.overheadSeconds;
  const capSeconds =
    options.maxGroupSeconds > 0 ? options.maxGroupSeconds : Math.max(longestSolo, g);
  const capWork = capSeconds - options.overheadSeconds;

  if (sorted.length === 0) {
    return {
      groups: [],
      billedIncrements: 0,
      baselineBilledIncrements: 0,
      longestGroupSeconds: 0,
      capSeconds,
    };
  }

  // Try filling groups up to each billing boundary below the cap, and to the cap itself, and keep
  // whichever bills least. Ties go to the shorter longest group, then to fewer groups.
  const capacities = new Set<number>([capWork]);
  for (let k = 1; k * g - options.headroomSeconds <= capSeconds + g; k++) {
    const boundary = Math.min(capSeconds, k * g - options.headroomSeconds);
    const capacity = boundary - options.overheadSeconds;
    if (capacity > 0) {
      capacities.add(capacity);
    }
  }

  const score = (groups: MutableGroup[]) => ({
    groups,
    cost: totalCost(groups, options),
    longest: Math.max(...groups.map((group) => group.work)) + options.overheadSeconds,
  });

  // One unit per job is always feasible, so the result is never worse than not carpooling.
  let best = score(sorted.map((unit) => ({ units: [unit], work: unit.seconds })));
  for (const capacity of [...capacities].sort((a, b) => a - b)) {
    const groups = bestFitDecreasing(sorted, capacity);
    improve(groups, Math.max(capacity, capWork), options);
    const candidate = score(groups.filter((group) => group.units.length > 0));
    if (
      candidate.cost < best.cost ||
      (candidate.cost === best.cost && candidate.longest < best.longest) ||
      (candidate.cost === best.cost &&
        candidate.longest === best.longest &&
        candidate.groups.length < best.groups.length)
    ) {
      best = candidate;
    }
  }

  let chosen = best.groups;
  if (options.maxGroups > 0 && chosen.length > options.maxGroups) {
    chosen = balanceInto(sorted, options.maxGroups);
  }

  const groups = finish(chosen, options);
  return {
    groups,
    billedIncrements: groups.reduce((sum, group) => sum + group.billedIncrements, 0),
    baselineBilledIncrements,
    longestGroupSeconds: Math.max(...groups.map((group) => group.estimateSeconds)),
    capSeconds,
  };
}
