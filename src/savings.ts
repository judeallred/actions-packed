import { billedIncrements } from './pack.js';
import type { JobDuration, RunRecord } from './timings.js';

/** What one recorded run billed with Actions Packed, and what the same work would have billed without. */
export interface RunSavings {
  readonly runId: number;
  /** Increments the packed jobs billed. */
  readonly actual: number;
  /** Increments the same units would have billed as one job each, with the same setup per job. */
  readonly withoutPacking: number;
  /** Jobs whose billing came from their real duration rather than an estimate. */
  readonly measuredJobs: number;
  readonly jobs: number;
}

export interface SavingsReport {
  readonly runs: readonly RunSavings[];
  readonly actual: number;
  readonly withoutPacking: number;
  readonly saved: number;
  /** Saved increments as a share of what one job per unit would have billed, 0 to 1. */
  readonly savedShare: number;
  readonly savedPerRun: number;
  /** Runs of this workflow in the last 30 days, when known. */
  readonly runsLast30Days?: number;
  /** savedPerRun times runsLast30Days, when known. */
  readonly projectedMonthly?: number;
}

/**
 * Measures savings from recorded runs. A packed job's billing comes from its real duration in
 * the jobs API when its record names a runner, and from setup plus recorded work otherwise. The
 * comparison bills every unit as its own job: the same setup, plus that unit's recorded time.
 */
export function measureSavings(
  records: readonly RunRecord[],
  jobs: ReadonlyMap<number, readonly JobDuration[]>,
  overheadSeconds: number,
  granularitySeconds: number,
  runsLast30Days?: number,
): SavingsReport | undefined {
  const byRun = new Map<number, RunRecord[]>();
  for (const record of records) {
    const list = byRun.get(record.runId) ?? [];
    list.push(record);
    byRun.set(record.runId, list);
  }
  const runs: RunSavings[] = [...byRun.entries()]
    .sort(([a], [b]) => b - a)
    .map(([runId, runRecords]) => {
      let actual = 0;
      let withoutPacking = 0;
      let measuredJobs = 0;
      for (const { record } of runRecords) {
        const work = record.units.reduce((sum, unit) => sum + unit.seconds, 0);
        const job = record.runner
          ? jobs.get(runId)?.find((candidate) => candidate.runner === record.runner)
          : undefined;
        const billed =
          job && job.seconds >= work
            ? billedIncrements(job.seconds, granularitySeconds)
            : billedIncrements(overheadSeconds + work, granularitySeconds);
        if (job && job.seconds >= work) {
          measuredJobs++;
        }
        actual += billed;
        if (record.units.length === 1) {
          // A job that ran one unit is exactly what that unit costs on its own.
          withoutPacking += billed;
        } else {
          for (const unit of record.units) {
            withoutPacking += billedIncrements(overheadSeconds + unit.seconds, granularitySeconds);
          }
        }
      }
      return { runId, actual, withoutPacking, measuredJobs, jobs: runRecords.length };
    });
  if (runs.length === 0) {
    return undefined;
  }
  const actual = runs.reduce((sum, run) => sum + run.actual, 0);
  const withoutPacking = runs.reduce((sum, run) => sum + run.withoutPacking, 0);
  const saved = withoutPacking - actual;
  const savedPerRun = saved / runs.length;
  return {
    runs,
    actual,
    withoutPacking,
    saved,
    savedShare: withoutPacking > 0 ? saved / withoutPacking : 0,
    savedPerRun,
    ...(runsLast30Days !== undefined
      ? { runsLast30Days, projectedMonthly: savedPerRun * runsLast30Days }
      : {}),
  };
}

const plural = (count: number, word: string) =>
  `${count.toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`;

/** The headline at the top of the plan summary. */
export function savingsHeadline(
  report: SavingsReport | undefined,
  expected: { saved: number; share: number },
  granularitySeconds: number,
  pricePerIncrement: number,
): string {
  const unit = granularitySeconds === 60 ? 'billed minute' : 'billed increment';
  const plainUnit = granularitySeconds === 60 ? 'minute' : 'increment';
  const money = (increments: number) =>
    pricePerIncrement > 0
      ? `, about $${(increments * pricePerIncrement).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      : '';
  if (!report || report.withoutPacking === 0) {
    return `## 📦 Actions Packed expects to save ${plural(Math.round(expected.saved), unit)} per run (${Math.round(expected.share * 100)}%)\n\nMeasured savings appear here once runs have recorded their timings.\n`;
  }
  if (report.saved <= 0) {
    return `## 📦 Actions Packed has not saved billed minutes yet\n\nThe last ${plural(report.runs.length, 'run')} billed ${plural(report.actual, plainUnit)}, the same as one job per unit would have. That is expected while history builds up, after which this plan expects to save ${plural(Math.round(expected.saved), unit)} per run (${Math.round(expected.share * 100)}%).\n`;
  }
  const lines = [
    `## 📦 Actions Packed saved ${plural(report.saved, unit)} over the last ${plural(report.runs.length, 'run')} (${Math.round(report.savedShare * 100)}%)`,
    '',
    `Those runs billed ${plural(report.actual, plainUnit)}; one job per unit would have billed ${report.withoutPacking.toLocaleString('en-US')}.`,
  ];
  if (report.projectedMonthly !== undefined && report.runsLast30Days !== undefined) {
    const monthly = Math.round(report.projectedMonthly);
    lines.push(
      '',
      `At this workflow's pace (${plural(report.runsLast30Days, 'run')} in the last 30 days), that is about **${plural(monthly, unit)} a month**${money(monthly)}.`,
    );
  } else if (pricePerIncrement > 0) {
    lines.push('', `That is about $${(report.saved * pricePerIncrement).toFixed(2)} so far.`);
  }
  return `${lines.join('\n')}\n`;
}
