import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { groupAlive, runStoppable } from '../src/process.js';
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

  it('reports success when the command exits 0 as the budget runs out', async () => {
    // The shell is still running when time runs out, but finishes cleanly on SIGTERM.
    const result = await runStoppable(
      shell[0],
      [...shell[1], "trap 'exit 0' TERM; sleep 5 & wait"],
      { env, timeoutMs: 300 },
    );
    expect(result).toEqual({ code: 0, stopped: false });
  });

  it('gives up waiting on a group it may not signal, and says so, instead of hanging', async () => {
    const eperm = () => {
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    };
    const started = Date.now();
    const result = await runStoppable(shell[0], [...shell[1], 'sleep 3'], {
      env,
      timeoutMs: 200,
      graceMs: 200,
      killWaitMs: 300,
      kill: eperm,
    });
    expect(Date.now() - started).toBeLessThan(2500);
    expect(result).toMatchObject({ stopped: true, abandoned: true });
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

describe('groupAlive', () => {
  const failing = (code: string) => () => {
    throw Object.assign(new Error(code), { code });
  };

  it('counts a group it may not signal as alive, and only ESRCH as gone', () => {
    expect(groupAlive(123, failing('EPERM'))).toBe(true);
    expect(groupAlive(123, failing('ESRCH'))).toBe(false);
    expect(groupAlive(123, () => {})).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('a step interrupted while a unit runs', () => {
  it.each(['SIGINT', 'SIGTERM'] as const)(
    'stops on %s without recording a failure or running more units',
    async (signal) => {
      const directory = await mkdtemp(join(tmpdir(), 'actions-packed-test-'));
      const bundle = join(directory, 'runner.mjs');
      await build({
        entryPoints: [join(import.meta.dirname, 'fixtures', 'interrupt-runner.mts')],
        outfile: bundle,
        bundle: true,
        platform: 'node',
        format: 'esm',
        logLevel: 'silent',
      });
      const log = join(directory, 'log');
      const pidFile = join(directory, 'pids');
      const child = spawn(process.execPath, [bundle, log, pidFile, fixture], { stdio: 'ignore' });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => child.on('exit', (code, exitSignal) => resolve({ code, signal: exitSignal })),
      );
      const deadline = Date.now() + 10_000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      child.kill(signal);
      const exit = await exited;

      // It ends as the signal would have ended it, not as a step that finished.
      expect(exit.signal === signal || exit.code === 128 + constants.signals[signal]).toBe(true);
      expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
        'start first',
        'start stuck',
        `interrupted ${signal}`,
      ]);
      expect(await waitForExit(await readPids(pidFile))).toEqual([]);
    },
    20_000,
  );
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
