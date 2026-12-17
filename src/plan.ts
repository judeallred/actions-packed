import { DEFAULT_MODEL_OPTIONS, fitModel, type NoiseModel, type RunSample } from './model.js';
import { groupLabel } from './naming.js';
import { type PackOptions, type PackResult, pack } from './pack.js';
import { median } from './timings.js';

export interface MatrixEntry {
  /** Stable within one plan; use it to name the job and the timing artifact. */
  readonly group: string;
  readonly name: string;
  /** Space-separated unit names, ready to pass to run mode. */
  readonly units: string;
  /** Typical job duration in seconds, setup included. */
  readonly estimate: number;
}

export interface PlanOptions extends Omit<PackOptions, 'runLogSigma' | 'overheadSeconds'> {
  /** Setup time to plan with until history has enough job timings to learn it. */
  readonly overheadSeconds: number;
  readonly defaultSeconds: number;
  /** Plan for run-wide slowdowns as well as each unit's own variation. */
  readonly runFactor: boolean;
}

/** How many measured jobs it takes before learned setup time replaces the configured value. */
export const MIN_OVERHEAD_SAMPLES = 3;

export interface Plan {
  readonly model: NoiseModel;
  readonly result: PackResult;
  readonly matrix: { readonly include: readonly MatrixEntry[] };
  readonly overheadSeconds: number;
  readonly overheadSource: 'learned' | 'configured';
}

export function buildPlan(
  units: readonly string[],
  runs: readonly RunSample[],
  seed: ReadonlyMap<string, number>,
  overheadSamples: readonly number[],
  options: PlanOptions,
): Plan {
  if (units.length === 0) {
    throw new Error('No units to plan. Check the units, package-json, and exclude inputs.');
  }
  const model = fitModel(units, runs, seed, {
    ...DEFAULT_MODEL_OPTIONS,
    defaultSeconds: options.defaultSeconds,
  });
  const learned = overheadSamples.length >= MIN_OVERHEAD_SAMPLES;
  const overheadSeconds = learned ? median(overheadSamples) : options.overheadSeconds;
  const result = pack(model.units, {
    granularitySeconds: options.granularitySeconds,
    overheadSeconds,
    headroomSeconds: options.headroomSeconds,
    maxGroupSeconds: options.maxGroupSeconds,
    maxGroups: options.maxGroups,
    runLogSigma: options.runFactor ? model.runLogSigma : 0,
  });
  const width = String(result.groups.length).length;
  const include = result.groups.map((group, index) => ({
    group: String(index + 1).padStart(width, '0'),
    name: groupLabel(group.units),
    units: group.units.join(' '),
    estimate: Math.round(group.estimateSeconds),
  }));
  return {
    model,
    result,
    matrix: { include },
    overheadSeconds,
    overheadSource: learned ? 'learned' : 'configured',
  };
}

const percent = (logSigma: number) => `±${Math.round((Math.exp(logSigma) - 1) * 100)}%`;

export interface Exclusions {
  readonly excluded: readonly string[];
  readonly unmatchedExcludes: readonly string[];
}

/** A Markdown report for the job summary. */
export function planSummary(
  plan: Plan,
  granularitySeconds: number,
  exclusions: Exclusions = { excluded: [], unmatchedExcludes: [] },
): string {
  const { result, model } = plan;
  const unit = granularitySeconds === 60 ? 'min' : `× ${granularitySeconds} s`;
  const saved = result.baselineExpectedIncrements - result.expectedIncrements;
  const lines = [
    "### This run's plan",
    '',
    `${model.units.length} units in ${result.groups.length} groups. Expected billing: **${result.expectedIncrements.toFixed(1)} ${unit}** per run, against ${result.baselineExpectedIncrements.toFixed(1)} ${unit} with one unit per job (${saved >= 0 ? `${saved.toFixed(1)} saved` : `${(-saved).toFixed(1)} more`}).`,
    '',
    `Setup per job: ${Math.round(plan.overheadSeconds)} s (${plan.overheadSource}). Runs vary as a whole by about ${percent(model.runLogSigma)}, measured over ${model.runs} run${model.runs === 1 ? '' : 's'}.`,
    '',
    '| Group | Typical | Expected billing | Units |',
    '| --- | --- | --- | --- |',
    ...result.groups.map(
      (group, index) =>
        `| ${index + 1} | ${Math.round(group.estimateSeconds)} s | ${group.expectedIncrements.toFixed(2)} ${unit} | ${group.units.join(', ')} |`,
    ),
  ];
  const missing = model.units.filter((u) => u.source !== 'history');
  if (missing.length > 0) {
    lines.push(
      '',
      `${missing.length} units have no timing history yet and are planned from a ${missing.some((m) => m.source === 'seed') ? 'seed or default' : 'default'} estimate with a wide spread: ${missing.map((m) => `${m.name} (${Math.round(m.seconds)} s, ${m.source})`).join(', ')}.`,
    );
  }
  const thin = model.units.filter((u) => u.source === 'history' && u.samples < 3);
  if (thin.length > 0) {
    lines.push(
      '',
      `${thin.length} units have fewer than 3 samples, so their spread leans on the default: ${thin.map((u) => u.name).join(', ')}.`,
    );
  }
  if (exclusions.excluded.length > 0) {
    lines.push(
      '',
      `${exclusions.excluded.length === 1 ? '1 unit was' : `${exclusions.excluded.length} units were`} left out by \`exclude\` and will not run in this pool: ${exclusions.excluded.join(', ')}.`,
    );
  }
  if (exclusions.unmatchedExcludes.length > 0) {
    lines.push(
      '',
      `These \`exclude\` patterns match no unit: ${exclusions.unmatchedExcludes.map((p) => `\`${p}\``).join(', ')}.`,
    );
  }
  return `${lines.join('\n')}\n`;
}
