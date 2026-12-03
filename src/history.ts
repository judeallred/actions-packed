import { timingArtifactPoolPrefix } from './naming.js';
import { parseTimingRecord, type TimingRecord } from './timings.js';

/** The calls history needs, kept narrow so tests can supply a fake. */
export interface HistoryClient {
  /** IDs of recent completed runs of a workflow on one branch, newest first. */
  listRunIds(workflow: string, branch: string, limit: number): Promise<number[]>;
  listArtifacts(runId: number): Promise<{ id: number; name: string }[]>;
  /** Contents of every file in an artifact. */
  readArtifact(runId: number, artifactId: number): Promise<string[]>;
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
  readonly records: TimingRecord[];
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
  const runIds = new Set<number>();
  for (const branch of options.branches) {
    try {
      for (const id of await client.listRunIds(options.workflow, branch, options.runs + 1)) {
        if (id !== options.excludeRunId) {
          runIds.add(id);
        }
      }
    } catch (error) {
      warnings.push(`Could not list runs of ${options.workflow} on ${branch}: ${describe(error)}`);
    }
  }
  // Run IDs increase over time, so the largest are the most recent.
  const selected = [...runIds].sort((a, b) => b - a).slice(0, options.runs);
  const prefix = timingArtifactPoolPrefix(options.pool);

  const perRun = await mapWithConcurrency(selected, options.concurrency, async (runId) => {
    const records: TimingRecord[] = [];
    let artifacts: { id: number; name: string }[];
    try {
      artifacts = (await client.listArtifacts(runId)).filter((a) => a.name.startsWith(prefix));
    } catch (error) {
      warnings.push(`Could not list artifacts of run ${runId}: ${describe(error)}`);
      return records;
    }
    for (const artifact of artifacts) {
      try {
        for (const text of await client.readArtifact(runId, artifact.id)) {
          const record = parseTimingRecord(text);
          if (record.pool === options.pool) {
            records.push(record);
          }
        }
      } catch (error) {
        warnings.push(`Skipped artifact ${artifact.name} of run ${runId}: ${describe(error)}`);
      }
    }
    return records;
  });

  return { records: perRun.flat(), runsRead: selected.length, warnings };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
