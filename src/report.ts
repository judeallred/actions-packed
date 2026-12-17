import { mapWithConcurrency } from './history.js';
import { describeError } from './inputs.js';
import { timingArtifactPoolPrefix } from './naming.js';
import { parseTimingRecord, type TimingRecord } from './timings.js';
import { globToRegExp } from './units.js';

/** One job of one attempt of the current run, from the jobs API. */
export interface AttemptJob {
  readonly id: number;
  readonly name: string;
  readonly url: string;
  readonly attempt: number;
  readonly runner?: string;
  readonly status: string;
  readonly conclusion: string | null;
}

/** The calls report mode needs, kept narrow so tests can supply a fake. */
export interface ReportClient {
  /** Every artifact of a run, from all of its attempts. */
  listArtifacts(runId: number): Promise<{ id: number; name: string }[]>;
  readArtifact(runId: number, artifactId: number): Promise<string[]>;
  listAttemptJobs(runId: number, attempt: number): Promise<AttemptJob[]>;
  /** How an attempt ended, or null while it is still running. */
  attemptConclusion(runId: number, attempt: number): Promise<string | null>;
}

/** A timing record and the attempt that wrote it. */
export interface AttemptRecord {
  readonly attempt: number;
  readonly record: TimingRecord;
}

export interface ReportOptions {
  readonly runId: number;
  /** The attempt this step runs in; attempts 1 to this one are read. */
  readonly attempt: number;
  readonly pool: string;
  /** Names or `*` globs of the packed jobs, to find ones that failed without uploading timings. */
  readonly jobPatterns: readonly string[];
  readonly concurrency: number;
}

export interface ReportData {
  readonly records: AttemptRecord[];
  readonly jobs: AttemptJob[];
  readonly attemptConclusions: Map<number, string | null>;
  readonly warnings: string[];
}

/**
 * The attempt an artifact was uploaded in, from the `-<attempt>` its name ends with. Records
 * written before 3.1 carry no attempt of their own.
 */
export function attemptFromArtifactName(name: string): number | undefined {
  const match = /-(\d+)$/.exec(name);
  return match ? Number(match[1]) : undefined;
}

/**
 * Reads every attempt's timing records and jobs for the current run. Like history, every failure
 * is a warning: the report is information, and must not turn a passing run red.
 */
export async function loadReport(
  client: ReportClient,
  options: ReportOptions,
): Promise<ReportData> {
  const warnings: string[] = [];
  const prefix = timingArtifactPoolPrefix(options.pool);
  let artifacts: { id: number; name: string }[] = [];
  try {
    artifacts = (await client.listArtifacts(options.runId)).filter((a) =>
      a.name.startsWith(prefix),
    );
  } catch (error) {
    warnings.push(`Could not list this run's artifacts: ${describeError(error)}`);
  }
  const read = await mapWithConcurrency(artifacts, options.concurrency, async (artifact) => {
    const records: AttemptRecord[] = [];
    try {
      for (const text of await client.readArtifact(options.runId, artifact.id)) {
        const record = parseTimingRecord(text);
        const attempt = record.attempt ?? attemptFromArtifactName(artifact.name);
        if (record.pool !== options.pool) {
          continue;
        }
        if (attempt === undefined) {
          warnings.push(
            `Skipped artifact ${artifact.name}: it does not say which attempt wrote it`,
          );
          continue;
        }
        records.push({ attempt, record });
      }
    } catch (error) {
      warnings.push(`Skipped artifact ${artifact.name}: ${describeError(error)}`);
    }
    return records;
  });

  const attempts = Array.from({ length: options.attempt }, (_, index) => index + 1);
  const jobs = await mapWithConcurrency(attempts, options.concurrency, async (attempt) => {
    try {
      return await client.listAttemptJobs(options.runId, attempt);
    } catch (error) {
      warnings.push(`Could not list the jobs of attempt ${attempt}: ${describeError(error)}`);
      return [];
    }
  });
  const attemptConclusions = new Map<number, string | null>();
  // The current attempt is still running, so only earlier attempts have a conclusion.
  await mapWithConcurrency(attempts.slice(0, -1), options.concurrency, async (attempt) => {
    try {
      attemptConclusions.set(attempt, await client.attemptConclusion(options.runId, attempt));
    } catch (error) {
      warnings.push(`Could not read how attempt ${attempt} ended: ${describeError(error)}`);
    }
  });
  return { records: read.flat(), jobs: jobs.flat(), attemptConclusions, warnings };
}

/** One attempt's result for a unit. */
export interface UnitAttempt {
  readonly attempt: number;
  readonly outcome: 'success' | 'failure';
  readonly timedOut: boolean;
  readonly group: string;
  /** The job that ran it, or the attempt when the job cannot be told apart. */
  readonly url: string;
}

export interface UnitReport {
  readonly name: string;
  /** Every recorded attempt, oldest first. */
  readonly attempts: readonly UnitAttempt[];
}

export interface FlakyReport {
  /** Failed on an earlier attempt and passed on the latest attempt that ran them. */
  readonly flaky: readonly UnitReport[];
  /** Failed on the latest attempt that ran them. */
  readonly failing: readonly UnitReport[];
  /** Packed jobs that failed, or were cancelled, without uploading timings, so their units are unknown. */
  readonly unrecordedJobs: readonly AttemptJob[];
  readonly attempts: number;
  readonly records: number;
}

export interface AnalyzeOptions {
  readonly runUrl: string;
  readonly attempt: number;
  readonly jobPatterns: readonly string[];
}

/**
 * Finds flaky and failing units across a run's attempts. Units are matched by name only, never
 * by group or job, because "Re-run all jobs" plans again and may put a unit in another group.
 */
export function analyzeAttempts(data: ReportData, options: AnalyzeOptions): FlakyReport {
  const jobUrl = (attempt: number, runner: string | undefined): string => {
    const matches = runner
      ? data.jobs.filter((job) => job.attempt === attempt && job.runner === runner)
      : [];
    // Runner names identify a job on hosted runners, but a self-hosted runner runs many jobs.
    return matches.length === 1 && matches[0]
      ? matches[0].url
      : `${options.runUrl}/attempts/${attempt}`;
  };

  const byUnit = new Map<string, UnitAttempt[]>();
  for (const { attempt, record } of data.records) {
    for (const unit of record.units) {
      const list = byUnit.get(unit.name) ?? [];
      list.push({
        attempt,
        outcome: unit.outcome,
        timedOut: unit.timedOut === true,
        group: record.group,
        url: jobUrl(attempt, record.runner),
      });
      byUnit.set(unit.name, list);
    }
  }

  const flaky: UnitReport[] = [];
  const failing: UnitReport[] = [];
  for (const [name, list] of [...byUnit.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    // Oldest first; within an attempt, a failure sorts last so it counts as the attempt's result.
    const attempts = [...list].sort(
      (a, b) =>
        a.attempt - b.attempt || (a.outcome === b.outcome ? 0 : a.outcome === 'failure' ? 1 : -1),
    );
    const latest = attempts[attempts.length - 1];
    if (!latest) {
      continue;
    }
    if (latest.outcome === 'failure') {
      failing.push({ name, attempts });
    } else if (attempts.some((a) => a.outcome === 'failure' && a.attempt < latest.attempt)) {
      flaky.push({ name, attempts });
    }
  }

  const matchers = options.jobPatterns.map(globToRegExp);
  const recorded = new Set(
    data.records.flatMap(({ attempt, record }) =>
      record.runner ? [`${attempt}\u0000${record.runner}`] : [],
    ),
  );
  const unrecordedJobs = data.jobs.filter(
    (job) =>
      job.status === 'completed' &&
      matchers.some((matcher) => matcher.test(job.name)) &&
      (job.conclusion === 'failure' ||
        // A job killed by its timeout-minutes ends cancelled, but so does every job of an
        // attempt that was cancelled as a whole; only the first kind is worth reporting.
        (job.conclusion === 'cancelled' &&
          data.attemptConclusions.get(job.attempt) !== 'cancelled')) &&
      !(job.runner && recorded.has(`${job.attempt}\u0000${job.runner}`)),
  );

  return {
    flaky,
    failing,
    unrecordedJobs,
    attempts: options.attempt,
    records: data.records.length,
  };
}

function attemptLinks(attempts: readonly UnitAttempt[], outcome: 'success' | 'failure'): string {
  return attempts
    .filter((a) => a.outcome === outcome)
    .map(
      (a) =>
        `[attempt ${a.attempt}](${a.url}) (group ${a.group}${a.timedOut ? ', out of time' : ''})`,
    )
    .join(', ');
}

/** A Markdown report for the job summary. */
export function reportSummary(report: FlakyReport, pool: string): string {
  const lines = [
    `## 📦 Actions Packed report for pool ${pool}`,
    '',
    `Read ${report.records} timing record${report.records === 1 ? '' : 's'} from ${report.attempts === 1 ? 'attempt 1' : `attempts 1 to ${report.attempts}`} of this run.`,
  ];
  if (report.flaky.length > 0) {
    lines.push(
      '',
      '### Flaky units',
      '',
      'These failed on an earlier attempt and passed on a later one.',
      '',
      '| Unit | Failed on | Passed on |',
      '| --- | --- | --- |',
      ...report.flaky.map(
        (unit) =>
          `| ${unit.name} | ${attemptLinks(unit.attempts, 'failure')} | ${attemptLinks(unit.attempts.slice(-1), 'success')} |`,
      ),
    );
  }
  if (report.failing.length > 0) {
    lines.push(
      '',
      '### Failing units',
      '',
      'These failed on the latest attempt that ran them.',
      '',
      '| Unit | Failed on |',
      '| --- | --- |',
      ...report.failing.map(
        (unit) => `| ${unit.name} | ${attemptLinks(unit.attempts, 'failure')} |`,
      ),
    );
  }
  if (report.unrecordedJobs.length > 0) {
    lines.push(
      '',
      '### Jobs that left no timings',
      '',
      'These packed jobs failed or were cancelled without uploading timings, so which of their units failed is unknown. A job that hit its `timeout-minutes` ends cancelled.',
      '',
      '| Job | Attempt | Result |',
      '| --- | --- | --- |',
      ...report.unrecordedJobs.map(
        (job) => `| [${job.name}](${job.url}) | ${job.attempt} | ${job.conclusion ?? ''} |`,
      ),
    );
  }
  if (
    report.flaky.length === 0 &&
    report.failing.length === 0 &&
    report.unrecordedJobs.length === 0
  ) {
    lines.push('', 'No unit failed on any attempt.');
  }
  return `${lines.join('\n')}\n`;
}
