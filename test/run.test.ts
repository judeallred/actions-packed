import { describe, expect, it } from 'vitest';
import { driftWarning, type RunDeps, renderCommand, runSummary, runUnits } from '../src/run.js';

function fakeDeps(durations: Record<string, number>, codes: Record<string, number> = {}) {
  let clock = 0;
  const executed: { command: string; env: Record<string, string> }[] = [];
  const deps: RunDeps = {
    execute: async (command, env) => {
      executed.push({ command, env });
      const unit = env.ACTIONS_PACKED_UNIT ?? '';
      clock += (durations[unit] ?? 0) * 1000;
      return codes[unit] ?? 0;
    },
    now: () => clock,
    startGroup: () => {},
    endGroup: () => {},
  };
  return { deps, executed };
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
      },
      '01',
    );
    expect(text).toContain('| a | 3 s | **failed** |');
    expect(text).toContain('| b | — | skipped |');
  });
});
