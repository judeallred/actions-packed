import { billedIncrements } from './pack.js';
import type { InterruptSignal } from './process.js';
import type { UnitTiming } from './timings.js';
import { assertSafeUnitName } from './units.js';

export interface RunOptions {
  readonly units: readonly string[];
  /** Command template. `{unit}` is replaced with the unit name, also exported as ACTIONS_PACKED_UNIT. */
  readonly command: string;
  readonly failFast: boolean;
  /**
   * Seconds the group may spend running units, counted from the first unit's start. 0 means no
   * budget. When it runs out, the running unit is stopped and fails, and the rest are skipped.
   */
  readonly budgetSeconds?: number;
}

/** The longest budget a timer can hold: 2^31 - 1 milliseconds, about 24.8 days. */
export const MAX_BUDGET_SECONDS = 2_147_483;
/** A unit is not started with less of the budget left than this; it is skipped instead. */
export const MIN_START_MS = 1_000;

export interface ExecuteResult {
  readonly code: number;
  /** True when the command was stopped because it ran past its time limit. */
  readonly stopped: boolean;
  /** Set when the step was interrupted, such as by a cancelled job, while the command ran. */
  readonly interrupted?: InterruptSignal;
}

export interface RunDeps {
  /**
   * Runs one command. With a time limit, stops the command and everything it started once the
   * limit has passed.
   */
  execute(
    command: string,
    env: Record<string, string>,
    timeLimitMs: number | undefined,
  ): Promise<ExecuteResult>;
  /** Milliseconds from a monotonic clock. */
  now(): number;
  startGroup(name: string): void;
  endGroup(): void;
  /**
   * Called as soon as a unit fails, before the next unit starts, so its report survives the job
   * being killed later.
   */
  unitFailed(timing: UnitTiming): void;
}

export interface RunResult {
  readonly timings: readonly UnitTiming[];
  readonly failed: readonly string[];
  readonly skipped: readonly string[];
  readonly totalSeconds: number;
  /** True when the time budget ran out. */
  readonly outOfTime: boolean;
  /**
   * Set when the step was interrupted while a unit ran. The run stopped there, the interrupted
   * unit is not in the result, and nothing should be reported or uploaded.
   */
  readonly interrupted?: InterruptSignal;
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
  const budgetSeconds = options.budgetSeconds ?? 0;
  if (!(budgetSeconds <= MAX_BUDGET_SECONDS)) {
    throw new Error(
      `time-budget-seconds must be at most ${MAX_BUDGET_SECONDS} (about 24 days), got ${budgetSeconds}`,
    );
  }
  const budgetMs = budgetSeconds > 0 ? budgetSeconds * 1000 : 0;
  const timings: UnitTiming[] = [];
  const failed: string[] = [];
  const skipped: string[] = [];
  let outOfTime = false;
  const begun = deps.now();
  for (const { unit, command } of commands) {
    const remainingMs = budgetMs > 0 ? budgetMs - (deps.now() - begun) : undefined;
    if (remainingMs !== undefined && remainingMs < MIN_START_MS) {
      // Starting a unit only to stop it at once would record a failure it did not earn.
      outOfTime = true;
    }
    if (outOfTime || (options.failFast && failed.length > 0)) {
      skipped.push(unit);
      continue;
    }
    deps.startGroup(unit);
    const started = deps.now();
    let result: ExecuteResult;
    try {
      result = await deps.execute(command, { ACTIONS_PACKED_UNIT: unit }, remainingMs);
    } finally {
      deps.endGroup();
    }
    if (result.interrupted) {
      // The job is being cancelled: the unit did not fail, and nothing after it will run.
      return {
        timings,
        failed,
        skipped,
        totalSeconds: sumSeconds(timings),
        outOfTime,
        interrupted: result.interrupted,
      };
    }
    const seconds = Math.round((deps.now() - started) / 100) / 10;
    const timing: UnitTiming = result.stopped
      ? { name: unit, seconds, outcome: 'failure', timedOut: true }
      : { name: unit, seconds, outcome: result.code === 0 ? 'success' : 'failure' };
    timings.push(timing);
    if (result.stopped) {
      outOfTime = true;
    }
    if (timing.outcome === 'failure') {
      failed.push(unit);
      deps.unitFailed(timing);
    }
  }
  return { timings, failed, skipped, totalSeconds: sumSeconds(timings), outOfTime };
}

const sumSeconds = (timings: readonly UnitTiming[]) =>
  Math.round(timings.reduce((sum, t) => sum + t.seconds, 0) * 10) / 10;

/** The annotation for a failed unit. */
export function failureMessage(timing: UnitTiming, budgetSeconds: number): string {
  return timing.timedOut
    ? `${timing.name} was stopped after ${timing.seconds} s because the group's time budget of ${budgetSeconds} s ran out`
    : `${timing.name} failed`;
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
        `| ${t.name} | ${t.seconds} s | ${t.outcome === 'success' ? 'passed' : t.timedOut ? '**stopped: out of time**' : '**failed**'} |`,
    ),
    ...result.skipped.map((name) => `| ${name} | — | skipped |`),
    '',
    `Total: ${result.totalSeconds} s of work.`,
    ...(result.outOfTime
      ? [
          '',
          result.skipped.length === 0
            ? 'The time budget ran out during the last unit.'
            : `The time budget ran out, so ${result.skipped.length === 1 ? '1 unit was' : `${result.skipped.length} units were`} skipped.`,
        ]
      : []),
    ...(line ? ['', line] : []),
  ];
  return `${lines.join('\n')}\n`;
}
