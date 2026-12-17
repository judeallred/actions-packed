import { describe, expect, it } from 'vitest';
import {
  type AttemptJob,
  analyzeAttempts,
  attemptFromArtifactName,
  loadReport,
  type ReportClient,
  type ReportData,
  reportSummary,
} from '../src/report.js';
import type { TimingRecord, UnitTiming } from '../src/timings.js';

const runUrl = 'https://github.com/o/r/actions/runs/7';

const record = (
  group: string,
  units: UnitTiming[],
  extra: Partial<Pick<TimingRecord, 'runner' | 'attempt' | 'job'>> = {},
): TimingRecord => ({ version: 1, pool: 'default', group, units, ...extra });

const pass = (name: string): UnitTiming => ({ name, seconds: 10, outcome: 'success' });
const fail = (name: string): UnitTiming => ({ name, seconds: 10, outcome: 'failure' });

const job = (overrides: Partial<AttemptJob> & Pick<AttemptJob, 'id' | 'attempt'>): AttemptJob => ({
  name: `test ${overrides.id}`,
  url: `${runUrl}/job/${overrides.id}`,
  status: 'completed',
  conclusion: 'success',
  ...overrides,
});

const data = (overrides: Partial<ReportData>): ReportData => ({
  records: [],
  jobs: [],
  attemptConclusions: new Map(),
  warnings: [],
  ...overrides,
});

describe('attemptFromArtifactName', () => {
  it('reads the attempt from the end of the name', () => {
    expect(attemptFromArtifactName('actions-packed-timings-default-03-2')).toBe(2);
    expect(attemptFromArtifactName('something-else')).toBeUndefined();
  });
});

describe('analyzeAttempts', () => {
  it('finds a flaky unit by name even though a re-plan moved it to another group', () => {
    const report = analyzeAttempts(
      data({
        records: [
          { attempt: 1, record: record('03', [pass('a'), fail('flaky')], { runner: 'r1' }) },
          { attempt: 1, record: record('04', [pass('b')], { runner: 'r2' }) },
          // "Re-run all jobs" planned again and packed the units differently.
          { attempt: 2, record: record('01', [pass('flaky'), pass('b')], { runner: 'r3' }) },
          { attempt: 2, record: record('02', [pass('a')], { runner: 'r4' }) },
        ],
        jobs: [
          job({ id: 11, attempt: 1, runner: 'r1', conclusion: 'failure' }),
          job({ id: 12, attempt: 1, runner: 'r2' }),
          job({ id: 21, attempt: 2, runner: 'r3' }),
          job({ id: 22, attempt: 2, runner: 'r4' }),
        ],
      }),
      { runUrl, attempt: 2, jobPatterns: [] },
    );
    expect(report.flaky.map((u) => u.name)).toEqual(['flaky']);
    expect(report.failing).toEqual([]);
    expect(report.flaky[0]?.attempts).toEqual([
      { attempt: 1, outcome: 'failure', timedOut: false, group: '03', url: `${runUrl}/job/11` },
      { attempt: 2, outcome: 'success', timedOut: false, group: '01', url: `${runUrl}/job/21` },
    ]);
  });

  it('reports a unit that still fails on its latest attempt as failing, not flaky', () => {
    const report = analyzeAttempts(
      data({
        records: [
          { attempt: 1, record: record('01', [fail('broken'), fail('fixed')]) },
          { attempt: 2, record: record('01', [fail('broken')]) },
          { attempt: 3, record: record('02', [pass('fixed')]) },
        ],
      }),
      { runUrl, attempt: 3, jobPatterns: [] },
    );
    expect(report.failing.map((u) => u.name)).toEqual(['broken']);
    expect(report.flaky.map((u) => u.name)).toEqual(['fixed']);
  });

  it('keeps a unit that "Re-run failed jobs" did not run again at its own latest result', () => {
    // Attempt 2 re-ran only the failed group, so `a` has no attempt 2 record and is not failing.
    const report = analyzeAttempts(
      data({
        records: [
          { attempt: 1, record: record('01', [pass('a')]) },
          { attempt: 1, record: record('02', [fail('b')]) },
          { attempt: 2, record: record('02', [pass('b')]) },
        ],
      }),
      { runUrl, attempt: 2, jobPatterns: [] },
    );
    expect(report.failing).toEqual([]);
    expect(report.flaky.map((u) => u.name)).toEqual(['b']);
  });

  it('links to the attempt when the runner does not single out one job', () => {
    const report = analyzeAttempts(
      data({
        records: [
          { attempt: 1, record: record('01', [fail('a')], { runner: 'self-hosted' }) },
          { attempt: 2, record: record('01', [pass('a')]) },
        ],
        jobs: [
          job({ id: 1, attempt: 1, runner: 'self-hosted' }),
          job({ id: 2, attempt: 1, runner: 'self-hosted' }),
        ],
      }),
      { runUrl, attempt: 2, jobPatterns: [] },
    );
    expect(report.flaky[0]?.attempts[0]?.url).toBe(`${runUrl}/attempts/1`);
  });

  it('marks a unit the time budget stopped', () => {
    const report = analyzeAttempts(
      data({
        records: [
          {
            attempt: 1,
            record: record('01', [
              { name: 'slow', seconds: 300, outcome: 'failure', timedOut: true },
            ]),
          },
        ],
      }),
      { runUrl, attempt: 1, jobPatterns: [] },
    );
    expect(report.failing[0]?.attempts[0]?.timedOut).toBe(true);
    expect(reportSummary(report, 'default')).toContain('(group 01, out of time)');
  });
});

describe('analyzeAttempts on jobs that left no timings', () => {
  const records = [{ attempt: 1, record: record('01', [fail('a')], { runner: 'r-recorded' }) }];
  const jobs = [
    // Failed, and its record names its runner: already reported through its units.
    job({ id: 1, attempt: 1, name: 'test 01', runner: 'r-recorded', conclusion: 'failure' }),
    // Hit timeout-minutes: GitHub reports that as cancelled, and it uploaded nothing.
    job({ id: 2, attempt: 1, name: 'test 02', runner: 'r2', conclusion: 'cancelled' }),
    // Failed before run mode could upload anything.
    job({ id: 3, attempt: 1, name: 'test 03', runner: 'r3', conclusion: 'failure' }),
    // Not a packed job.
    job({ id: 4, attempt: 1, name: 'lint', runner: 'r4', conclusion: 'failure' }),
    // Cancelled because the whole of attempt 2 was cancelled.
    job({ id: 5, attempt: 2, name: 'test 01', runner: 'r5', conclusion: 'cancelled' }),
    // Still running in the current attempt.
    job({ id: 6, attempt: 3, name: 'test 01', status: 'in_progress', conclusion: null }),
    // Cancelled in the current attempt, which has no conclusion yet.
    job({ id: 7, attempt: 3, name: 'test 02', runner: 'r7', conclusion: 'cancelled' }),
  ];
  const attemptConclusions = new Map([
    [1, 'failure'],
    [2, 'cancelled'],
  ]);

  it('lists failed and cancelled packed jobs with no record, except in a cancelled attempt', () => {
    const report = analyzeAttempts(data({ records, jobs, attemptConclusions }), {
      runUrl,
      attempt: 3,
      jobPatterns: ['test *'],
    });
    expect(report.unrecordedJobs.map((j) => j.id)).toEqual([2, 3, 7]);
    const text = reportSummary(report, 'default');
    expect(text).toContain(
      '| [test 02](https://github.com/o/r/actions/runs/7/job/2) | 1 | cancelled |',
    );
  });

  it('lists none without job patterns, since it cannot tell packed jobs apart', () => {
    const report = analyzeAttempts(data({ records, jobs, attemptConclusions }), {
      runUrl,
      attempt: 3,
      jobPatterns: [],
    });
    expect(report.unrecordedJobs).toEqual([]);
  });
});

describe('loadReport', () => {
  function fakeClient(overrides: Partial<ReportClient> = {}): ReportClient {
    const artifacts: Record<number, string> = {
      // Written before 3.1: no attempt field, so the attempt comes from the artifact name.
      1: JSON.stringify(record('01', [fail('a')])),
      2: JSON.stringify(record('01', [pass('a')], { attempt: 2 })),
      3: JSON.stringify({ ...record('01', [fail('z')]), pool: 'other' }),
    };
    return {
      listArtifacts: async () => [
        { id: 1, name: 'actions-packed-timings-default-01-1' },
        { id: 2, name: 'actions-packed-timings-default-01-2' },
        { id: 3, name: 'actions-packed-timings-other-01-1' },
        { id: 4, name: 'unrelated' },
      ],
      readArtifact: async (_runId, id) => [artifacts[id] ?? 'not json'],
      listAttemptJobs: async (_runId, attempt) => [job({ id: attempt, attempt })],
      attemptConclusion: async () => 'failure',
      ...overrides,
    };
  }
  const options = { runId: 7, attempt: 2, pool: 'default', jobPatterns: [], concurrency: 2 };

  it("reads this pool's records from every attempt, with or without an attempt field", async () => {
    const result = await loadReport(fakeClient(), options);
    expect(result.records.map((r) => [r.attempt, r.record.units[0]?.outcome])).toEqual([
      [1, 'failure'],
      [2, 'success'],
    ]);
    expect(result.jobs.map((j) => j.attempt)).toEqual([1, 2]);
    // Only earlier attempts have ended.
    expect([...result.attemptConclusions.keys()]).toEqual([1]);
    expect(result.warnings).toEqual([]);
    const report = analyzeAttempts(result, { runUrl, attempt: 2, jobPatterns: [] });
    expect(report.flaky.map((u) => u.name)).toEqual(['a']);
  });

  it('turns every failure into a warning instead of throwing', async () => {
    const result = await loadReport(
      fakeClient({
        listArtifacts: async () => {
          throw new Error('403 Resource not accessible by integration');
        },
        listAttemptJobs: async () => {
          throw new Error('rate limited');
        },
      }),
      options,
    );
    expect(result.records).toEqual([]);
    expect(result.warnings.some((w) => /403/.test(w))).toBe(true);
    expect(result.warnings.some((w) => /rate limited/.test(w))).toBe(true);
  });
});

describe('reportSummary', () => {
  it('says when nothing failed', () => {
    const report = analyzeAttempts(
      data({ records: [{ attempt: 1, record: record('01', [pass('a')]) }] }),
      { runUrl, attempt: 1, jobPatterns: [] },
    );
    const text = reportSummary(report, 'default');
    expect(text).toContain('Read 1 timing record from attempt 1 of this run.');
    expect(text).toContain('No unit failed on any attempt.');
  });

  it('tables flaky units with links to the failing attempt', () => {
    const report = analyzeAttempts(
      data({
        records: [
          { attempt: 1, record: record('03', [fail('a')]) },
          { attempt: 2, record: record('01', [pass('a')]) },
        ],
      }),
      { runUrl, attempt: 2, jobPatterns: [] },
    );
    expect(reportSummary(report, 'default')).toContain(
      `| a | [attempt 1](${runUrl}/attempts/1) (group 03) | [attempt 2](${runUrl}/attempts/2) (group 01) |`,
    );
  });
});
