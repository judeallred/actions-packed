import { timingArtifactPoolPrefix } from './naming.js';
import { type JobDuration, parseTimingRecord, type RunRecord } from './timings.js';

/** The calls history needs, kept narrow so tests can supply a fake. */
export interface HistoryClient {
  /** Recent completed runs of a workflow on one branch, newest first. */
  listRuns(workflow: string, branch: string, limit: number): Promise<RunInfo[]>;
  listArtifacts(runId: number): Promise<{ id: number; name: string }[]>;
  /** Contents of every file in an artifact. */
  readArtifact(runId: number, artifactId: number): Promise<string[]>;
  /** Runner name and duration of each job in a run's latest attempt. */
  listJobs(runId: number): Promise<JobDuration[]>;
  /** How many runs of a workflow, on any branch, were created in the last `days` days. */
  countRecentRuns(workflow: string, days: number): Promise<number>;
}

export interface RunInfo {
  readonly id: number;
  /** When the run was created, in milliseconds since the epoch. */
  readonly createdAt: number;
}

export interface HistoryOptions {
  readonly workflow: string;
  readonly branches: readonly string[];
  readonly runs: number;
  readonly pool: string;
  readonly excludeRunId: number;
  readonly concurrency: number;
}

export interface HistoryResult {
  readonly records: RunRecord[];
  /** Job durations per run, for learning setup time. Only runs whose records name a runner. */
  readonly jobs: Map<number, JobDuration[]>;
  /** Creation time of each run read, in milliseconds since the epoch. */
  readonly runTimes: Map<number, number>;
  readonly runsRead: number;
  /**
   * Of the recent runs scanned, how many had this pool's timings, for scaling a monthly
   * projection to the runs that actually ran the pool. Runs older than the oldest run with
   * timings are left out, so runs from before the pool existed do not count against it.
   */
  readonly poolRuns: { readonly scanned: number; readonly withTimings: number };
  readonly warnings: string[];
}

/** How many runs to scan per run wanted, and the least to scan, when looking for timings. */
const SCAN_FACTOR = 6;
const MIN_SCAN = 30;
/** Runs to check for this pool's timings, at least, when measuring how many runs ran the pool. */
const SHARE_SAMPLE = 20;

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Reads timing records from recent runs. Every failure is downgraded to a warning: missing
 * history only makes the plan less precise, and must never stop the CI run that asked for it.
 */
export async function loadHistory(
  client: HistoryClient,
  options: HistoryOptions,
): Promise<HistoryResult> {
  const warnings: string[] = [];
  const runTimes = new Map<number, number>();
  // Look further back than the runs wanted, because many recent runs may have no timings for this
  // pool: a busy default branch from before Actions Packed was adopted, or runs that skipped these jobs.
  const scan = Math.max(options.runs * SCAN_FACTOR, MIN_SCAN);
  for (const branch of options.branches) {
    try {
      for (const run of await client.listRuns(options.workflow, branch, scan)) {
        if (run.id !== options.excludeRunId) {
          runTimes.set(run.id, run.createdAt);
        }
      }
    } catch (error) {
      warnings.push(`Could not list runs of ${options.workflow} on ${branch}: ${describe(error)}`);
    }
  }
  // Run IDs increase over time, so the largest are the most recent. Walk them newest first, a batch
  // at a time, until enough runs with this pool's timings are found.
  const candidates = [...runTimes.keys()].sort((a, b) => b - a);
  const prefix = timingArtifactPoolPrefix(options.pool);
  const selected: number[] = [];
  const listed: { runId: number; id: number; name: string }[] = [];
  // Every run whose artifacts were listed, and whether it had this pool's timings.
  const scanned: { runId: number; hasTimings: boolean }[] = [];
  for (
    let start = 0;
    start < candidates.length && (selected.length < options.runs || scanned.length < SHARE_SAMPLE);
    start += options.concurrency
  ) {
    const batch = candidates.slice(start, start + options.concurrency);
    const found = await mapWithConcurrency(batch, options.concurrency, async (runId) => {
      try {
        const artifacts = await client.listArtifacts(runId);
        return artifacts.filter((a) => a.name.startsWith(prefix)).map((a) => ({ runId, ...a }));
      } catch (error) {
        warnings.push(`Could not list artifacts of run ${runId}: ${describe(error)}`);
        return undefined;
      }
    });
    batch.forEach((runId, index) => {
      const artifacts = found[index];
      if (artifacts === undefined) {
        return;
      }
      scanned.push({ runId, hasTimings: artifacts.length > 0 });
      if (artifacts.length > 0 && selected.length < options.runs) {
        selected.push(runId);
        listed.push(...artifacts);
      }
    });
  }
  const withTimings = scanned.filter((run) => run.hasTimings);
  const oldestWithTimings = Math.min(...withTimings.map((run) => run.runId));
  const poolRuns = {
    scanned: scanned.filter((run) => run.runId >= oldestWithTimings).length,
    withTimings: withTimings.length,
  };

  const downloaded = await mapWithConcurrency(listed, options.concurrency, async (artifact) => {
    const records: RunRecord[] = [];
    try {
      for (const text of await client.readArtifact(artifact.runId, artifact.id)) {
        const record = parseTimingRecord(text);
        if (record.pool === options.pool) {
          records.push({ runId: artifact.runId, record });
        }
      }
    } catch (error) {
      warnings.push(
        `Skipped artifact ${artifact.name} of run ${artifact.runId}: ${describe(error)}`,
      );
    }
    return records;
  });
  const records = downloaded.flat();

  const jobs = new Map<number, JobDuration[]>();
  const runsWithRunners = [...new Set(records.filter((r) => r.record.runner).map((r) => r.runId))];
  await mapWithConcurrency(runsWithRunners, options.concurrency, async (runId) => {
    try {
      jobs.set(runId, await client.listJobs(runId));
    } catch (error) {
      warnings.push(`Could not list jobs of run ${runId}: ${describe(error)}`);
    }
  });

  return {
    records,
    jobs,
    runTimes: new Map(selected.map((id) => [id, runTimes.get(id) as number])),
    runsRead: selected.length,
    poolRuns,
    warnings,
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
