import { describe, expect, it } from 'vitest';
import {
  driftWarning,
  failureMessage,
  MAX_BUDGET_SECONDS,
  type RunDeps,
  renderCommand,
  runSummary,
  runUnits,
} from '../src/run.js';
import type { UnitTiming } from '../src/timings.js';

function fakeDeps(
  durations: Record<string, number>,
  codes: Record<string, number> = {},
  interruptedOn?: string,
) {
  let clock = 0;
  const executed: { command: string; env: Record<string, string>; limit: number | undefined }[] =
    [];
  // Each event in order, so a test can check a failure is reported before the next unit starts.
  const events: string[] = [];
  const reported: UnitTiming[] = [];
  const deps: RunDeps = {
    execute: async (command, env, limit) => {
      executed.push({ command, env, limit });
      const unit = env.ACTIONS_PACKED_UNIT ?? '';
      events.push(`start ${unit}`);
      const ms = (durations[unit] ?? 0) * 1000;
      if (unit === interruptedOn) {
        clock += ms;
        return { code: 130, stopped: false, interrupted: 'SIGINT' as const };
      }
      if (limit !== undefined && ms > limit) {
        clock += limit;
        return { code: 143, stopped: true };
      }
      clock += ms;
      return { code: codes[unit] ?? 0, stopped: false };
    },
    now: () => clock,
    startGroup: () => {},
    endGroup: () => {},
    unitFailed: (timing) => {
      events.push(`failed ${timing.name}`);
      reported.push(timing);
    },
  };
  return { deps, executed, events, reported };
}

describe('renderCommand', () => {
  it('substitutes every placeholder', () => {
    expect(renderCommand('pnpm run test:{unit} -- --tag {unit}', 'offer')).toBe(
      'pnpm run test:offer -- --tag offer',
    );
  });

  it('refuses a unit name that could change the command', () => {
    expect(() => renderCommand('run {unit}', 'a; rm -rf /')).toThrow();
  });
});

describe('runUnits', () => {
  it('runs every unit in order, times each, and keeps going after a failure', async () => {
    const { deps, executed } = fakeDeps({ a: 10, b: 5, c: 20 }, { b: 1 });
    const result = await runUnits(
      { units: ['a', 'b', 'c'], command: 'test {unit}', failFast: false },
      deps,
    );
    expect(executed.map((e) => e.command)).toEqual(['test a', 'test b', 'test c']);
    expect(executed[0]?.env).toEqual({ ACTIONS_PACKED_UNIT: 'a' });
    expect(result.timings).toEqual([
      { name: 'a', seconds: 10, outcome: 'success' },
      { name: 'b', seconds: 5, outcome: 'failure' },
      { name: 'c', seconds: 20, outcome: 'success' },
    ]);
    expect(result.failed).toEqual(['b']);
    expect(result.totalSeconds).toBe(35);
    expect(result.outOfTime).toBe(false);
    expect(executed.every((e) => e.limit === undefined)).toBe(true);
  });

  it('reports each failure as it happens, before the next unit starts', async () => {
    const { deps, events } = fakeDeps({ a: 1, b: 1, c: 1 }, { a: 1, b: 1 });
    await runUnits({ units: ['a', 'b', 'c'], command: '{unit}', failFast: false }, deps);
    expect(events).toEqual(['start a', 'failed a', 'start b', 'failed b', 'start c']);
  });

  it('skips the rest after a failure with fail-fast', async () => {
    const { deps } = fakeDeps({ a: 1, b: 1, c: 1 }, { a: 2 });
    const result = await runUnits(
      { units: ['a', 'b', 'c'], command: '{unit}', failFast: true },
      deps,
    );
    expect(result.failed).toEqual(['a']);
    expect(result.skipped).toEqual(['b', 'c']);
  });

  it('validates every unit before running any', async () => {
    const { deps, executed } = fakeDeps({});
    await expect(
      runUnits({ units: ['ok', 'bad name'], command: '{unit}', failFast: false }, deps),
    ).rejects.toThrow();
    expect(executed).toEqual([]);
  });

  it('rejects an empty group', async () => {
    await expect(
      runUnits({ units: [], command: '{unit}', failFast: false }, fakeDeps({}).deps),
    ).rejects.toThrow();
  });
});

describe('runUnits with a time budget', () => {
  it('passes each unit the time left, stops the one that runs out, and skips the rest', async () => {
    const { deps, executed, reported } = fakeDeps({ a: 10, b: 30, c: 5, d: 5 }, { a: 1 });
    const result = await runUnits(
      { units: ['a', 'b', 'c', 'd'], command: '{unit}', failFast: false, budgetSeconds: 25 },
      deps,
    );
    expect(executed.map((e) => e.limit)).toEqual([25_000, 15_000]);
    expect(result.timings).toEqual([
      { name: 'a', seconds: 10, outcome: 'failure' },
      { name: 'b', seconds: 15, outcome: 'failure', timedOut: true },
    ]);
    expect(result.failed).toEqual(['a', 'b']);
    expect(result.skipped).toEqual(['c', 'd']);
    expect(result.outOfTime).toBe(true);
    expect(reported.map((t) => t.name)).toEqual(['a', 'b']);
  });

  it('skips the rest when the budget is spent exactly as a unit finishes', async () => {
    const { deps } = fakeDeps({ a: 10, b: 1 });
    const result = await runUnits(
      { units: ['a', 'b'], command: '{unit}', failFast: false, budgetSeconds: 10 },
      deps,
    );
    expect(result.failed).toEqual([]);
    expect(result.skipped).toEqual(['b']);
    expect(result.outOfTime).toBe(true);
  });

  it('runs everything when the budget is enough', async () => {
    const { deps } = fakeDeps({ a: 10, b: 10 });
    const result = await runUnits(
      { units: ['a', 'b'], command: '{unit}', failFast: false, budgetSeconds: 60 },
      deps,
    );
    expect(result).toMatchObject({ failed: [], skipped: [], outOfTime: false });
  });

  it('skips a unit rather than start it with under a second of the budget left', async () => {
    const { deps, executed } = fakeDeps({ a: 9.5, b: 1 });
    const result = await runUnits(
      { units: ['a', 'b'], command: '{unit}', failFast: false, budgetSeconds: 10 },
      deps,
    );
    expect(executed.map((e) => e.env.ACTIONS_PACKED_UNIT)).toEqual(['a']);
    expect(result).toMatchObject({ failed: [], skipped: ['b'], outOfTime: true });
  });

  it('rejects a budget too long for a timer, instead of stopping the first unit at once', async () => {
    const { deps, executed } = fakeDeps({ a: 1 });
    await expect(
      runUnits(
        { units: ['a'], command: '{unit}', failFast: false, budgetSeconds: MAX_BUDGET_SECONDS + 1 },
        deps,
      ),
    ).rejects.toThrow(/at most 2147483/);
    expect(executed).toEqual([]);
    await expect(
      runUnits(
        { units: ['a'], command: '{unit}', failFast: false, budgetSeconds: MAX_BUDGET_SECONDS },
        deps,
      ),
    ).resolves.toMatchObject({ failed: [] });
  });

  it('stops at an interruption without recording, reporting, or running anything more', async () => {
    const { deps, executed, reported } = fakeDeps({ a: 1, b: 5, c: 1 }, {}, 'b');
    const result = await runUnits(
      { units: ['a', 'b', 'c'], command: '{unit}', failFast: false, budgetSeconds: 60 },
      deps,
    );
    expect(result.interrupted).toBe('SIGINT');
    expect(result.timings.map((t) => t.name)).toEqual(['a']);
    expect(result.failed).toEqual([]);
    expect(reported).toEqual([]);
    expect(executed.map((e) => e.env.ACTIONS_PACKED_UNIT)).toEqual(['a', 'b']);
  });

  it('names the budget in the annotation of a stopped unit', () => {
    expect(failureMessage({ name: 'b', seconds: 15, outcome: 'failure', timedOut: true }, 25)).toBe(
      "b was stopped after 15 s because the group's time budget of 25 s ran out",
    );
    expect(failureMessage({ name: 'a', seconds: 1, outcome: 'failure' }, 0)).toBe('a failed');
  });
});

describe('driftWarning', () => {
  it('warns only when the job bills more increments than planned', () => {
    const base = { overheadSeconds: 20, plannedSeconds: 165, granularitySeconds: 60 };
    expect(driftWarning({ ...base, totalSeconds: 150 })).toBeUndefined();
    expect(driftWarning({ ...base, totalSeconds: 170 })).toMatch(/4 increments instead of 3/);
    expect(driftWarning({ ...base, plannedSeconds: 0, totalSeconds: 999 })).toBeUndefined();
  });
});

describe('runSummary', () => {
  it('lists each unit with its result', () => {
    const text = runSummary(
      {
        timings: [{ name: 'a', seconds: 3, outcome: 'failure' }],
        failed: ['a'],
        skipped: ['b'],
        totalSeconds: 3,
        outOfTime: false,
      },
      '01',
    );
    expect(text).toContain('| a | 3 s | **failed** |');
    expect(text).toContain('| b | — | skipped |');
    expect(text).not.toContain('budget');
  });

  it('marks a unit stopped by the time budget', () => {
    const text = runSummary(
      {
        timings: [{ name: 'a', seconds: 3, outcome: 'failure', timedOut: true }],
        failed: ['a'],
        skipped: ['b', 'c'],
        totalSeconds: 3,
        outOfTime: true,
      },
      '01',
    );
    expect(text).toContain('| a | 3 s | **stopped: out of time** |');
    expect(text).toContain('The time budget ran out, so 2 units were skipped.');
  });

  it('words it properly when the stopped unit was the last', () => {
    const text = runSummary(
      {
        timings: [{ name: 'a', seconds: 3, outcome: 'failure', timedOut: true }],
        failed: ['a'],
        skipped: [],
        totalSeconds: 3,
        outOfTime: true,
      },
      '01',
    );
    expect(text).toContain('The time budget ran out during the last unit.');
    expect(text).not.toContain('0 units');
  });
});
