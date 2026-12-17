import { describe, expect, it } from 'vitest';
import { type HistoryClient, loadHistory } from '../src/history.js';
import type { TimingRecord } from '../src/timings.js';

const record = (pool: string, name: string, seconds: number, runner?: string): string =>
  JSON.stringify({
    version: 1,
    pool,
    group: '1',
    units: [{ name, seconds, outcome: 'success' }],
    ...(runner ? { runner } : {}),
  } satisfies TimingRecord);

function fakeClient(overrides: Partial<HistoryClient> = {}): HistoryClient {
  return {
    listRuns: async (_workflow, branch) =>
      (branch === 'main' ? [30, 20, 10] : [25]).map((id) => ({ id, createdAt: id * 1000 })),
    listArtifacts: async (runId) => [
      { id: runId * 10, name: 'actions-packed-timings-default-1-1' },
      { id: runId * 10 + 1, name: 'actions-packed-timings-other-1-1' },
      { id: runId * 10 + 2, name: 'unrelated' },
    ],
    readArtifact: async (runId, artifactId) =>
      artifactId % 10 === 0
        ? [record('default', 'a', artifactId, `runner-${runId}`)]
        : [record('other', 'b', 1)],
    listJobs: async (runId) => [{ runner: `runner-${runId}`, seconds: runId * 10 + 25 }],
    countRecentRuns: async () => 120,
    ...overrides,
  };
}

const options = {
  workflow: 'ci.yml',
  branches: ['main'],
  runs: 5,
  pool: 'default',
  excludeRunId: 30,
  concurrency: 2,
};

describe('loadHistory', () => {
  it("reads only this pool's artifacts, keeps their run, and skips the current run", async () => {
    const result = await loadHistory(fakeClient(), options);
    expect(result.runsRead).toBe(2);
    expect(result.records.map((r) => [r.runId, r.record.units[0]?.seconds]).sort()).toEqual([
      [10, 100],
      [20, 200],
    ]);
    expect(result.warnings).toEqual([]);
  });

  it('fetches job durations for runs whose records name a runner', async () => {
    const result = await loadHistory(fakeClient(), options);
    expect(result.jobs.get(20)).toEqual([{ runner: 'runner-20', seconds: 225 }]);
  });

  it('skips the jobs call when no record names a runner', async () => {
    let calls = 0;
    await loadHistory(
      fakeClient({
        readArtifact: async (_runId, id) => [record('default', 'a', id)],
        listJobs: async () => {
          calls++;
          return [];
        },
      }),
      options,
    );
    expect(calls).toBe(0);
  });

  it('takes the most recent runs across branches', async () => {
    const result = await loadHistory(fakeClient(), {
      ...options,
      branches: ['main', 'feature'],
      runs: 2,
    });
    expect(result.records.map((r) => r.runId).sort()).toEqual([20, 25]);
  });

  it('turns every failure into a warning instead of throwing', async () => {
    const result = await loadHistory(
      fakeClient({
        listRuns: async () => {
          throw new Error('403 Resource not accessible by integration');
        },
      }),
      options,
    );
    expect(result.records).toEqual([]);
    expect(result.warnings[0]).toMatch(/403/);
  });

  it('skips a malformed artifact and keeps the rest', async () => {
    const result = await loadHistory(
      fakeClient({
        readArtifact: async (_runId, id) =>
          id === 200 ? ['not json'] : [record('default', 'a', id)],
      }),
      options,
    );
    expect(result.records).toHaveLength(1);
    expect(result.warnings).toHaveLength(1);
  });

  it('keeps the records when the jobs call fails', async () => {
    const result = await loadHistory(
      fakeClient({
        listJobs: async () => {
          throw new Error('rate limited');
        },
      }),
      options,
    );
    expect(result.records).toHaveLength(2);
    expect(result.jobs.size).toBe(0);
    expect(result.warnings.some((w) => /rate limited/.test(w))).toBe(true);
  });
});

describe('loadHistory measuring how many runs ran the pool', () => {
  it('counts recent runs with and without timings, ignoring runs from before the pool existed', async () => {
    // Runs 100 to 129, newest first. Every third run skipped the pool, and runs before 110 are
    // from before it was adopted.
    const ids = Array.from({ length: 30 }, (_, i) => 129 - i);
    const result = await loadHistory(
      fakeClient({
        listRuns: async () => ids.map((id) => ({ id, createdAt: id })),
        listArtifacts: async (runId) =>
          runId >= 110 && runId % 3 !== 0
            ? [{ id: runId * 10, name: 'actions-packed-timings-default-1-1' }]
            : [],
      }),
      { ...options, runs: 3, excludeRunId: 0, concurrency: 8 },
    );
    expect(result.runsRead).toBe(3);
    // The scan goes past the 3 runs wanted, in batches of 8, until it has checked at least 20:
    // 129 down to 106. Runs 106 to 109 predate the pool, so 20 count, and 13 of them had timings.
    expect(result.poolRuns).toEqual({ scanned: 20, withTimings: 13 });
  });

  it('leaves out runs whose artifacts could not be listed', async () => {
    const result = await loadHistory(
      fakeClient({
        listArtifacts: async (runId) => {
          if (runId === 20) {
            throw new Error('rate limited');
          }
          return [{ id: runId * 10, name: 'actions-packed-timings-default-1-1' }];
        },
      }),
      options,
    );
    expect(result.poolRuns).toEqual({ scanned: 1, withTimings: 1 });
  });
});

describe('loadHistory on a busy default branch', () => {
  it('looks past recent runs without timings to find runs that have them', async () => {
    // main has 40 newer runs from before adoption; only the feature branch has timings.
    const mainRuns = Array.from({ length: 40 }, (_, i) => ({ id: 1000 + i, createdAt: i }));
    const featureRuns = [500, 400, 300].map((id) => ({ id, createdAt: id }));
    const result = await loadHistory(
      fakeClient({
        listRuns: async (_workflow, branch) => (branch === 'main' ? mainRuns : featureRuns),
        listArtifacts: async (runId) =>
          runId < 1000 ? [{ id: runId * 10, name: 'actions-packed-timings-default-1-1' }] : [],
      }),
      { ...options, branches: ['main', 'feature'], runs: 3, excludeRunId: 0 },
    );
    expect([...new Set(result.records.map((r) => r.runId))].sort()).toEqual([300, 400, 500]);
    expect(result.runsRead).toBe(3);
  });
});
