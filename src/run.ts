import { billedIncrements } from './pack.js';
import type { UnitTiming } from './timings.js';
import { assertSafeUnitName } from './units.js';

export interface RunOptions {
  readonly units: readonly string[];
  /** Command template. `{unit}` is replaced with the unit name, also exported as ACTIONS_PACKED_UNIT. */
  readonly command: string;
  readonly failFast: boolean;
}

export interface RunDeps {
  /** Runs one command and resolves to its exit code. */
  execute(command: string, env: Record<string, string>): Promise<number>;
  /** Milliseconds from a monotonic clock. */
  now(): number;
  startGroup(name: string): void;
  endGroup(): void;
}

export interface RunResult {
  readonly timings: readonly UnitTiming[];
  readonly failed: readonly string[];
  readonly skipped: readonly string[];
  readonly totalSeconds: number;
}

export function renderCommand(template: string, unit: string): string {
  assertSafeUnitName(unit);
  return template.replaceAll('{unit}', unit);
}

/** Runs units one after another. By default a failure does not stop the rest. */
export async function runUnits(options: RunOptions, deps: RunDeps): Promise<RunResult> {
  if (options.units.length === 0) {
    throw new Error('No units to run');
  }
  const commands = options.units.map((unit) => ({
    unit,
    command: renderCommand(options.command, unit),
  }));
  const timings: UnitTiming[] = [];
  const failed: string[] = [];
  const skipped: string[] = [];
  for (const { unit, command } of commands) {
    if (options.failFast && failed.length > 0) {
      skipped.push(unit);
      continue;
    }
    deps.startGroup(unit);
    const started = deps.now();
    let code: number;
    try {
      code = await deps.execute(command, { ACTIONS_PACKED_UNIT: unit });
    } finally {
      deps.endGroup();
    }
    const seconds = Math.round((deps.now() - started) / 100) / 10;
    const outcome = code === 0 ? 'success' : 'failure';
    timings.push({ name: unit, seconds, outcome });
    if (outcome === 'failure') {
      failed.push(unit);
    }
  }
  const totalSeconds = Math.round(timings.reduce((sum, t) => sum + t.seconds, 0) * 10) / 10;
  return { timings, failed, skipped, totalSeconds };
}

export interface DriftInput {
  readonly totalSeconds: number;
  readonly overheadSeconds: number;
  readonly plannedSeconds: number;
  readonly granularitySeconds: number;
}

/**
 * A message when the job billed more increments than planned, or undefined when it did not.
 * The planner reads this run's timings next time, so drift corrects itself; the warning makes
 * it visible meanwhile.
 */
export function driftWarning(input: DriftInput): string | undefined {
  if (!(input.plannedSeconds > 0)) {
    return undefined;
  }
  const actual = input.totalSeconds + input.overheadSeconds;
  const planned = billedIncrements(input.plannedSeconds, input.granularitySeconds);
  const billed = billedIncrements(actual, input.granularitySeconds);
  if (billed <= planned) {
    return undefined;
  }
  return `This group ran about ${Math.round(actual)} s against a plan of ${Math.round(input.plannedSeconds)} s, so it bills ${billed} increments instead of ${planned}. The next plan uses these timings and re-packs.`;
}

export interface SummaryBilling {
  readonly overheadSeconds: number;
  readonly granularitySeconds: number;
}

/** How this job bills compared with running each of its units as a job of its own. */
export function packedLine(result: RunResult, billing: SummaryBilling): string | undefined {
  if (result.timings.length < 2) {
    return undefined;
  }
  const g = billing.granularitySeconds;
  const together = billedIncrements(billing.overheadSeconds + result.totalSeconds, g);
  const alone = result.timings.reduce(
    (sum, t) => sum + billedIncrements(billing.overheadSeconds + t.seconds, g),
    0,
  );
  const unit = g === 60 ? 'minute' : 'increment';
  return `📦 Together these ${result.timings.length} units bill about ${together} ${unit}${together === 1 ? '' : 's'}; run alone they would bill ${alone}.`;
}

export function runSummary(result: RunResult, label: string, billing?: SummaryBilling): string {
  const line = billing ? packedLine(result, billing) : undefined;
  const lines = [
    `## Packed group ${label}`,
    '',
    '| Unit | Time | Result |',
    '| --- | --- | --- |',
    ...result.timings.map(
      (t) =>
        `| ${t.name} | ${t.seconds} s | ${t.outcome === 'success' ? 'passed' : '**failed**'} |`,
    ),
    ...result.skipped.map((name) => `| ${name} | — | skipped |`),
    '',
    `Total: ${result.totalSeconds} s of work.`,
    ...(line ? ['', line] : []),
  ];
  return `${lines.join('\n')}\n`;
}
