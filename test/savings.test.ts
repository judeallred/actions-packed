import { describe, expect, it } from 'vitest';
import { packedLine } from '../src/run.js';
import { measureSavings, savingsHeadline } from '../src/savings.js';
import type { RunRecord, TimingRecord } from '../src/timings.js';

const record = (runId: number, seconds: number[], runner?: string): RunRecord => ({
  runId,
  record: {
    version: 1,
    pool: 'default',
    group: '1',
    units: seconds.map((s, i) => ({ name: `u${i}`, seconds: s, outcome: 'success' })),
    ...(runner ? { runner } : {}),
  } satisfies TimingRecord,
});

describe('measureSavings', () => {
  it('compares real job billing with one job per unit', () => {
    // One packed job ran 70 s + 70 s of units in 160 s: three minutes. Alone, each unit plus
    // 20 s of setup is 90 s: two minutes each, four in all.
    const report = measureSavings(
      [record(1, [70, 70], 'r1')],
      new Map([[1, [{ runner: 'r1', seconds: 160 }]]]),
      20,
      60,
    );
    expect(report).toMatchObject({ actual: 3, withoutPacking: 4, saved: 1, savedPerRun: 1 });
    expect(report?.savedShare).toBeCloseTo(0.25, 10);
    expect(report?.runs[0]?.measuredJobs).toBe(1);
  });

  it('estimates a job without a runner from setup plus its recorded work', () => {
    const report = measureSavings([record(1, [70, 70])], new Map(), 20, 60);
    expect(report).toMatchObject({ actual: 3, withoutPacking: 4 });
    expect(report?.runs[0]?.measuredJobs).toBe(0);
  });

  it('shows no savings for a cold-start run where every unit ran alone', () => {
    const report = measureSavings(
      [record(1, [40]), record(1, [50]), record(1, [30])],
      new Map(),
      20,
      60,
    );
    expect(report?.saved).toBe(0);
  });

  it('projects a month from the workflow run count', () => {
    const report = measureSavings(
      [record(1, [70, 70]), record(2, [70, 70])],
      new Map(),
      20,
      60,
      300,
    );
    expect(report?.savedPerRun).toBe(1);
    expect(report?.projectedMonthly).toBe(300);
  });

  it('scales the projection to the share of recent runs that ran the pool', () => {
    const report = measureSavings(
      [record(1, [70, 70]), record(2, [70, 70])],
      new Map(),
      20,
      60,
      300,
      { scanned: 20, withTimings: 15 },
    );
    expect(report?.poolRunsLast30Days).toBe(225);
    expect(report?.projectedMonthly).toBe(225);
    const text = savingsHeadline(report, { saved: 0, share: 0 }, 60, 0);
    expect(text).toContain(
      "At this workflow's pace (300 runs in the last 30 days, about 225 of which ran this pool: 15 of the last 20 checked did), that is about **225 billed minutes a month**.",
    );
  });

  it('says so when every run checked ran the pool', () => {
    const report = measureSavings([record(1, [70, 70])], new Map(), 20, 60, 300, {
      scanned: 20,
      withTimings: 20,
    });
    expect(report?.projectedMonthly).toBe(300);
    expect(savingsHeadline(report, { saved: 0, share: 0 }, 60, 0)).toContain(
      '(300 runs in the last 30 days; all of the last 20 checked ran this pool)',
    );
  });

  it('returns nothing without records', () => {
    expect(measureSavings([], new Map(), 20, 60)).toBeUndefined();
  });
});

describe('savingsHeadline', () => {
  it('leads with measured savings and a monthly projection with dollars', () => {
    const report = measureSavings(
      [record(1, [70, 70]), record(2, [70, 70])],
      new Map(),
      20,
      60,
      600,
    );
    const text = savingsHeadline(report, { saved: 0, share: 0 }, 60, 0.008);
    expect(text).toMatch(/Actions Packed saved 2 billed minutes over the last 2 runs \(25%\)/);
    expect(text).toMatch(/about \*\*600 billed minutes a month\*\*, about \$4\.80/);
  });

  it('falls back to the expected saving before any run is measured', () => {
    const text = savingsHeadline(undefined, { saved: 20.4, share: 0.31 }, 60, 0);
    expect(text).toMatch(/expects to save 20 billed minutes per run \(31%\)/);
  });
});

describe('packedLine', () => {
  it('compares this job with its units run alone', () => {
    const line = packedLine(
      {
        timings: [
          { name: 'a', seconds: 70, outcome: 'success' },
          { name: 'b', seconds: 70, outcome: 'success' },
        ],
        failed: [],
        skipped: [],
        totalSeconds: 140,
        outOfTime: false,
      },
      { overheadSeconds: 20, granularitySeconds: 60 },
    );
    expect(line).toBe(
      '📦 Together these 2 units bill about 3 minutes; run alone they would bill 4.',
    );
  });

  it('says nothing for a single unit', () => {
    expect(
      packedLine(
        {
          timings: [{ name: 'a', seconds: 70, outcome: 'success' }],
          failed: [],
          skipped: [],
          totalSeconds: 70,
          outOfTime: false,
        },
        { overheadSeconds: 20, granularitySeconds: 60 },
      ),
    ).toBeUndefined();
  });
});

describe('savings edge cases', () => {
  it('counts a single-unit job the same on both sides, so a cold start saves exactly zero', () => {
    // A learned setup of 25 s would estimate 25 + 30 = 55 s (one minute) for each unit, while the
    // real jobs ran 61 s (two minutes). Single-unit jobs must not show a phantom difference.
    const report = measureSavings(
      [record(1, [30], 'r1'), record(1, [30], 'r2')],
      new Map([
        [
          1,
          [
            { runner: 'r1', seconds: 61 },
            { runner: 'r2', seconds: 61 },
          ],
        ],
      ]),
      25,
      60,
    );
    expect(report).toMatchObject({ actual: 4, withoutPacking: 4, saved: 0 });
  });

  it('never shows negative savings in the headline', () => {
    const report = measureSavings([record(1, [30])], new Map(), 20, 60, 100);
    const text = savingsHeadline(report, { saved: 12, share: 0.25 }, 60, 0.004);
    expect(text).toMatch(/has not saved billed minutes yet/);
    expect(text).not.toMatch(/-\d/);
    expect(text).toMatch(/expects to save 12 billed minutes per run \(25%\)/);
  });
});
