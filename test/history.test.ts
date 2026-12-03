import { describe, expect, it } from 'vitest';
import { type HistoryClient, loadHistory } from '../src/history.js';
import type { TimingRecord } from '../src/timings.js';

const record = (pool: string, name: string, seconds: number): string =>
  JSON.stringify({
    version: 1,
    pool,
    group: '1',
    units: [{ name, seconds, outcome: 'success' }],
  } satisfies TimingRecord);

function fakeClient(overrides: Partial<HistoryClient> = {}): HistoryClient {
  return {
    listRunIds: async (_workflow, branch) => (branch === 'main' ? [30, 20, 10] : [25]),
    listArtifacts: async (runId) => [
      { id: runId * 10, name: 'carpool-timings-default-1-1' },
      { id: runId * 10 + 1, name: 'carpool-timings-other-1-1' },
      { id: runId * 10 + 2, name: 'unrelated' },
    ],
    readArtifact: async (_runId, artifactId) =>
      artifactId % 10 === 0 ? [record('default', 'a', artifactId)] : [record('other', 'b', 1)],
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
  it("reads only this pool's artifacts and skips the current run", async () => {
    const result = await loadHistory(fakeClient(), options);
    expect(result.runsRead).toBe(2);
    expect(result.records.map((r) => r.units[0]?.seconds).sort()).toEqual([100, 200]);
    expect(result.warnings).toEqual([]);
  });

  it('takes the most recent runs across branches', async () => {
    const result = await loadHistory(fakeClient(), {
      ...options,
      branches: ['main', 'feature'],
      runs: 2,
    });
    expect(result.records.map((r) => r.units[0]?.seconds)).toEqual([250, 200]);
  });

  it('turns every failure into a warning instead of throwing', async () => {
    const result = await loadHistory(
      fakeClient({
        listRunIds: async () => {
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
});
