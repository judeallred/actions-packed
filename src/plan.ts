import { groupLabel } from './naming.js';
import { type PackOptions, type PackResult, pack } from './pack.js';
import { type EstimateOptions, type ResolvedEstimate, resolveEstimates } from './timings.js';

export interface MatrixEntry {
  /** Stable within one plan; use it to name the job and the timing artifact. */
  readonly group: string;
  readonly name: string;
  /** Space-separated unit names, ready to pass to the run action. */
  readonly units: string;
  /** Expected job duration in seconds, setup included. */
  readonly estimate: number;
}

export interface Plan {
  readonly estimates: readonly ResolvedEstimate[];
  readonly result: PackResult;
  readonly matrix: { readonly include: readonly MatrixEntry[] };
}

export function buildPlan(
  units: readonly string[],
  samples: ReadonlyMap<string, readonly number[]>,
  seed: ReadonlyMap<string, number>,
  options: PackOptions & EstimateOptions,
): Plan {
  if (units.length === 0) {
    throw new Error('No units to plan. Check the units, package-json, and exclude inputs.');
  }
  const estimates = resolveEstimates(units, samples, seed, options);
  const result = pack(estimates, options);
  const width = String(result.groups.length).length;
  const include = result.groups.map((group, index) => ({
    group: String(index + 1).padStart(width, '0'),
    name: groupLabel(group.units),
    units: group.units.join(' '),
    estimate: Math.round(group.estimateSeconds),
  }));
  return { estimates, result, matrix: { include } };
}

/** A Markdown report for the job summary. */
export function planSummary(plan: Plan, granularitySeconds: number): string {
  const { result, estimates } = plan;
  const unit = granularitySeconds === 60 ? 'min' : `× ${granularitySeconds} s`;
  const saved = result.baselineBilledIncrements - result.billedIncrements;
  const lines = [
    '## Carpool plan',
    '',
    `${estimates.length} units in ${result.groups.length} groups. Estimated billing: **${result.billedIncrements} ${unit}** per run, against ${result.baselineBilledIncrements} ${unit} with one unit per job (${saved >= 0 ? `${saved} saved` : `${-saved} more`}).`,
    '',
    '| Group | Estimate | Billed | Units |',
    '| --- | --- | --- | --- |',
    ...result.groups.map(
      (group, index) =>
        `| ${index + 1} | ${Math.round(group.estimateSeconds)} s | ${group.billedIncrements} ${unit} | ${group.units.join(', ')} |`,
    ),
  ];
  const missing = estimates.filter((estimate) => estimate.source !== 'history');
  if (missing.length > 0) {
    lines.push(
      '',
      `${missing.length} units have no timing history yet and use a ${missing.some((m) => m.source === 'seed') ? 'seed or default' : 'default'} estimate: ${missing.map((m) => `${m.name} (${Math.round(m.seconds)} s, ${m.source})`).join(', ')}.`,
    );
  }
  return `${lines.join('\n')}\n`;
}
