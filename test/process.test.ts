import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runStoppable } from '../src/process.js';
import { runUnits } from '../src/run.js';

const fixture = join(import.meta.dirname, 'fixtures', 'spawn-tree.mjs');

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // On Linux, a zombie still answers signal 0 until its new parent reaps it, but it has stopped.
  try {
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return true;
  }
}

/** Waits for processes to go, since an orphaned worker is reaped by init a moment after it dies. */
async function waitForExit(pids: readonly number[], ms = 3000): Promise<number[]> {
  const deadline = Date.now() + ms;
  let living = pids.filter(alive);
  while (living.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    living = living.filter(alive);
  }
  return living;
}

async function readPids(file: string): Promise<number[]> {
  expect(existsSync(file)).toBe(true);
  return (await readFile(file, 'utf8')).trim().split(' ').map(Number);
}

const env = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);
const shell = ['bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c']] as const;

describe.skipIf(process.platform === 'win32')('runStoppable', () => {
  it('passes the exit code through when the command finishes in time', async () => {
    const result = await runStoppable(shell[0], [...shell[1], 'exit 3'], {
      env,
      timeoutMs: 10_000,
    });
    expect(result).toEqual({ code: 3, stopped: false });
  });

  it('stops a command and the worker process it started when time runs out', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'actions-packed-test-'));
    const pidFile = join(directory, 'pids');
    const started = Date.now();
    const result = await runStoppable(
      shell[0],
      [...shell[1], `node ${JSON.stringify(fixture)} ${JSON.stringify(pidFile)}; echo after`],
      { env, timeoutMs: 1500 },
    );
    expect(result.stopped).toBe(true);
    expect(result.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await waitForExit(await readPids(pidFile))).toEqual([]);
  });

  it('kills processes that ignore SIGTERM once the grace period ends', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'actions-packed-test-'));
    const pidFile = join(directory, 'pids');
    const result = await runStoppable(
      shell[0],
      [...shell[1], `node ${JSON.stringify(fixture)} ${JSON.stringify(pidFile)} ignore-term`],
      { env, timeoutMs: 1500, graceMs: 300 },
    );
    expect(result.stopped).toBe(true);
    expect(await waitForExit(await readPids(pidFile))).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('runUnits with a real process and a budget', () => {
  it('stops the stuck unit, reports it out of time, and skips the rest', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'actions-packed-test-'));
    const reported: string[] = [];
    const result = await runUnits(
      {
        units: ['quick', 'stuck', 'never'],
        command: `if [ {unit} = stuck ]; then node ${JSON.stringify(fixture)} ${JSON.stringify(join(directory, 'pids'))}; fi`,
        failFast: false,
        budgetSeconds: 2,
      },
      {
        execute: (line, unitEnv, limit) =>
          runStoppable(shell[0], [...shell[1], line], {
            env: { ...env, ...unitEnv },
            timeoutMs: limit ?? 60_000,
          }),
        now: () => performance.now(),
        startGroup: () => {},
        endGroup: () => {},
        unitFailed: (timing) => reported.push(timing.name),
      },
    );
    expect(result.timings.map((t) => [t.name, t.outcome, t.timedOut ?? false])).toEqual([
      ['quick', 'success', false],
      ['stuck', 'failure', true],
    ]);
    expect(result.skipped).toEqual(['never']);
    expect(result.outOfTime).toBe(true);
    expect(reported).toEqual(['stuck']);
    expect(await waitForExit(await readPids(join(directory, 'pids')))).toEqual([]);
  });
});
