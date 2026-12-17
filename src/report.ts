import { mapWithConcurrency } from './history.js';
import { describeError } from './inputs.js';
import { timingArtifactPoolPrefix } from './naming.js';
import { parseTimingRecord, type TimingRecord } from './timings.js';
import { assertSafeUnitName, globToRegExp } from './units.js';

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
  /**
   * Whether a job's check run carries GitHub's annotation for exceeding `timeout-minutes`. A job's
   * ID is its check run's ID. Needs `checks: read`.
   */
  jobTimedOut(jobId: number): Promise<boolean>;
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

/**
 * Why a packed job that left no timings was cancelled: it hit `timeout-minutes`, something else
 * cancelled it (the run, `concurrency`, or the matrix's `fail-fast`), or its annotations could
 * not be read to tell.
 */
export type CancelReason = 'timed-out' | 'cancelled' | 'unknown';

export interface ReportData {
  readonly records: AttemptRecord[];
  readonly jobs: AttemptJob[];
  /** For each cancelled packed job that left no timings, by job ID, why it was cancelled. */
  readonly cancelReasons: Map<number, CancelReason>;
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

/** A unit name in a record that run mode would have refused, or undefined when all are safe. */
function unsafeName(record: TimingRecord): string | undefined {
  for (const name of [...record.units.map((unit) => unit.name), ...(record.skipped ?? [])]) {
    try {
      assertSafeUnitName(name);
    } catch {
      return name;
    }
  }
  return undefined;
}

/**
 * Packed jobs, matched by name, that failed or were cancelled and have no timing record from the
 * same attempt and runner. A record names its runner, which on hosted runners is unique to a
 * job; a self-hosted runner that ran two packed jobs in one attempt can hide one job's missing
 * record behind the other's.
 */
export function jobsWithoutRecords(
  records: readonly AttemptRecord[],
  jobs: readonly AttemptJob[],
  jobPatterns: readonly string[],
): AttemptJob[] {
  const matchers = jobPatterns.map(globToRegExp);
  const recorded = new Set(
    records.flatMap(({ attempt, record }) =>
      record.runner ? [`${attempt}\u0000${record.runner}`] : [],
    ),
  );
  return jobs.filter(
    (job) =>
      job.status === 'completed' &&
      (job.conclusion === 'failure' || job.conclusion === 'cancelled') &&
      matchers.some((matcher) => matcher.test(job.name)) &&
      !(job.runner && recorded.has(`${job.attempt}\u0000${job.runner}`)),
  );
}

/**
 * Reads every attempt's timing records and jobs for the current run, and why each cancelled
 * packed job without timings was cancelled. Like history, every failure is a warning: the report
 * is information, and must not turn a passing run red.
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
        if (record.pool !== options.pool) {
          continue;
        }
        const attempt = record.attempt ?? attemptFromArtifactName(artifact.name);
        if (attempt === undefined) {
          warnings.push(
            `Skipped artifact ${artifact.name}: it does not say which attempt wrote it`,
          );
          continue;
        }
        // Names reach the summary and the outputs, so hold them to the rule run mode enforces.
        const unsafe = unsafeName(record);
        if (unsafe !== undefined) {
          warnings.push(
            `Skipped artifact ${artifact.name}: it names a unit run mode would not run, ${JSON.stringify(unsafe)}`,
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
  const records = read.flat();

  const attempts = Array.from({ length: options.attempt }, (_, index) => index + 1);
  const listed = await mapWithConcurrency(attempts, options.concurrency, async (attempt) => {
    try {
      return await client.listAttemptJobs(options.runId, attempt);
    } catch (error) {
      warnings.push(`Could not list the jobs of attempt ${attempt}: ${describeError(error)}`);
      return [];
    }
  });
  const jobs = listed.flat();

  const cancelled = jobsWithoutRecords(records, jobs, options.jobPatterns).filter(
    (job) => job.conclusion === 'cancelled',
  );
  const cancelReasons = new Map<number, CancelReason>();
  const unreadable: string[] = [];
  await mapWithConcurrency(cancelled, options.concurrency, async (job) => {
    try {
      cancelReasons.set(job.id, (await client.jobTimedOut(job.id)) ? 'timed-out' : 'cancelled');
    } catch (error) {
      cancelReasons.set(job.id, 'unknown');
      unreadable.push(describeError(error));
    }
  });
  if (unreadable.length > 0) {
    warnings.push(
      `Could not read the annotations of ${unreadable.length} cancelled job${unreadable.length === 1 ? '' : 's'} (${unreadable[0]}), so each is listed as a timeout or a cancellation. Give the job \`checks: read\` to tell them apart.`,
    );
  }
  return { records, jobs, cancelReasons, warnings };
}

/** One attempt's result for a unit. */
export interface UnitAttempt {
  readonly attempt: number;
  readonly outcome: 'success' | 'failure' | 'skipped';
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

/** A packed job that failed or was cancelled without uploading timings. */
export interface UnrecordedJob {
  readonly job: AttemptJob;
  /** How it ended, as the summary shows it. */
  readonly result: string;
}

export interface FlakyReport {
  /** Failed on an earlier attempt and passed on the latest attempt that recorded them. */
  readonly flaky: readonly UnitReport[];
  /** Failed, or were skipped, on the latest attempt that recorded them. */
  readonly failing: readonly UnitReport[];
  /** Packed jobs that failed or timed out without uploading timings, so their units are unknown. */
  readonly unrecordedJobs: readonly UnrecordedJob[];
  /** How many jobs, across every attempt, group-jobs matched. */
  readonly matchedJobs: number;
  readonly attempts: number;
  readonly records: number;
}

export interface AnalyzeOptions {
  readonly runUrl: string;
  readonly attempt: number;
  readonly jobPatterns: readonly string[];
}

/** Within one attempt, the worst result counts: a failure over a skip over a pass. */
const SEVERITY = { success: 0, skipped: 1, failure: 2 } as const;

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
  const add = (name: string, entry: UnitAttempt) => {
    const list = byUnit.get(name) ?? [];
    list.push(entry);
    byUnit.set(name, list);
  };
  for (const { attempt, record } of data.records) {
    const url = jobUrl(attempt, record.runner);
    for (const unit of record.units) {
      add(unit.name, {
        attempt,
        outcome: unit.outcome,
        timedOut: unit.timedOut === true,
        group: record.group,
        url,
      });
    }
    for (const name of record.skipped ?? []) {
      add(name, { attempt, outcome: 'skipped', timedOut: false, group: record.group, url });
    }
  }

  const flaky: UnitReport[] = [];
  const failing: UnitReport[] = [];
  for (const [name, list] of [...byUnit.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const attempts = [...list].sort(
      (a, b) => a.attempt - b.attempt || SEVERITY[a.outcome] - SEVERITY[b.outcome],
    );
    const latest = attempts[attempts.length - 1];
    if (!latest) {
      continue;
    }
    if (latest.outcome !== 'success') {
      failing.push({ name, attempts });
    } else if (attempts.some((a) => a.outcome === 'failure' && a.attempt < latest.attempt)) {
      flaky.push({ name, attempts });
    }
  }

  const unrecordedJobs: UnrecordedJob[] = [];
  for (const job of jobsWithoutRecords(data.records, data.jobs, options.jobPatterns)) {
    if (job.conclusion === 'failure') {
      unrecordedJobs.push({ job, result: 'failed' });
      continue;
    }
    const reason = data.cancelReasons.get(job.id) ?? 'unknown';
    if (reason === 'timed-out') {
      unrecordedJobs.push({ job, result: 'timed out' });
    } else if (reason === 'unknown') {
      unrecordedJobs.push({ job, result: 'cancelled: timeout or run cancelled' });
    }
    // A job cancelled for any other reason never failed, so it is not reported.
  }

  const matchers = options.jobPatterns.map(globToRegExp);
  return {
    flaky,
    failing,
    unrecordedJobs,
    matchedJobs: data.jobs.filter((job) => matchers.some((matcher) => matcher.test(job.name)))
      .length,
    attempts: options.attempt,
    records: data.records.length,
  };
}

/** Text from a record or the jobs API, made safe for one Markdown table cell. */
export function tableCell(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/[\\|`[\]]/g, (character) => `\\${character}`);
}

function attemptLinks(
  attempts: readonly UnitAttempt[],
  outcomes: readonly UnitAttempt['outcome'][],
): string {
  return attempts
    .filter((a) => outcomes.includes(a.outcome))
    .map((a) => {
      const notes = [
        `group ${tableCell(a.group)}`,
        ...(a.timedOut ? ['out of time'] : []),
        ...(a.outcome === 'skipped' ? ['skipped'] : []),
      ];
      return `[attempt ${a.attempt}](${a.url}) (${notes.join(', ')})`;
    })
    .join(', ');
}

/** A Markdown report for the job summary. */
export function reportSummary(report: FlakyReport, pool: string): string {
  const lines = [
    `## 📦 Actions Packed report for pool ${tableCell(pool)}`,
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
          `| ${tableCell(unit.name)} | ${attemptLinks(unit.attempts, ['failure'])} | ${attemptLinks(unit.attempts.slice(-1), ['success'])} |`,
      ),
    );
  }
  if (report.failing.length > 0) {
    lines.push(
      '',
      '### Failing units',
      '',
      'These failed, or were skipped after the group ran out of time or failed fast, on the latest attempt that recorded them.',
      '',
      '| Unit | Failed or skipped on |',
      '| --- | --- |',
      ...report.failing.map(
        (unit) =>
          `| ${tableCell(unit.name)} | ${attemptLinks(unit.attempts, ['failure', 'skipped'])} |`,
      ),
    );
  }
  if (report.unrecordedJobs.length > 0) {
    lines.push(
      '',
      '### Jobs that left no timings',
      '',
      'These packed jobs failed or timed out without uploading timings, so which of their units failed is unknown.',
      '',
      '| Job | Attempt | Result |',
      '| --- | --- | --- |',
      ...report.unrecordedJobs.map(
        ({ job, result }) =>
          `| [${tableCell(job.name)}](${job.url}) | ${job.attempt} | ${result} |`,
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
