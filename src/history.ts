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
  readonly warnings: string[];
}

async function mapWithConcurrency<T, R>(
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
  for (const branch of options.branches) {
    try {
      for (const run of await client.listRuns(options.workflow, branch, options.runs + 1)) {
        if (run.id !== options.excludeRunId) {
          runTimes.set(run.id, run.createdAt);
        }
      }
    } catch (error) {
      warnings.push(`Could not list runs of ${options.workflow} on ${branch}: ${describe(error)}`);
    }
  }
  // Run IDs increase over time, so the largest are the most recent.
  const selected = [...runTimes.keys()].sort((a, b) => b - a).slice(0, options.runs);
  const prefix = timingArtifactPoolPrefix(options.pool);

  const listed = await mapWithConcurrency(selected, options.concurrency, async (runId) => {
    try {
      const artifacts = await client.listArtifacts(runId);
      return artifacts.filter((a) => a.name.startsWith(prefix)).map((a) => ({ runId, ...a }));
    } catch (error) {
      warnings.push(`Could not list artifacts of run ${runId}: ${describe(error)}`);
      return [];
    }
  });

  const downloaded = await mapWithConcurrency(
    listed.flat(),
    options.concurrency,
    async (artifact) => {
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
    },
  );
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
    warnings,
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
