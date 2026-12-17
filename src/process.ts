import { spawn } from 'node:child_process';
import { constants } from 'node:os';

/** How long a stopped unit gets to exit after its first signal before it is killed. */
export const STOP_GRACE_MS = 5_000;
/** How long to wait for a killed unit to go before reporting anyway. */
export const KILL_WAIT_MS = 2_000;

/** The signals a cancelled job's step receives, which run mode passes on to the running unit. */
export type InterruptSignal = 'SIGINT' | 'SIGTERM';

export interface StoppableOptions {
  readonly env: Record<string, string>;
  readonly cwd?: string;
  /** Stop the command after this many milliseconds. */
  readonly timeoutMs: number;
  readonly graceMs?: number;
  readonly killWaitMs?: number;
  /** Sends a signal to a process or, with a negative ID, a process group. For tests. */
  readonly kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
}

export interface StoppableResult {
  readonly code: number;
  /** True when the command was stopped because it ran past `timeoutMs`. */
  readonly stopped: boolean;
  /** Set when the step itself was interrupted, such as by a cancelled job, while it ran. */
  readonly interrupted?: InterruptSignal;
  /** True when processes of the unit could not be confirmed gone, and the step went on anyway. */
  readonly abandoned?: boolean;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Whether any process in the group is still alive. EPERM means a process exists that this one
 * may not signal, so it counts as alive; only ESRCH means the group is gone.
 */
export function groupAlive(
  pid: number,
  kill: (pid: number, signal: NodeJS.Signals | 0) => void = process.kill,
): boolean {
  try {
    kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Runs a command in its own process group, so that when it runs past its time it can be stopped
 * together with everything it started, such as a test runner's worker processes. The group gets
 * SIGTERM, then SIGKILL once `graceMs` has passed. A process that moves itself into a new session
 * or process group (a daemon, or a container started through a daemon) escapes the group.
 *
 * A detached group no longer receives the signals the runner sends when the job is cancelled, so
 * while the command runs, SIGINT and SIGTERM are passed on to the group, the command is stopped,
 * and the result says the step was interrupted. The caller must then stop as the signal would
 * have stopped it.
 *
 * Every wait is bounded: when the group cannot be confirmed gone, the result says so and the
 * step reports anyway rather than hanging until the job's timeout.
 *
 * On Windows, which has no process groups, `taskkill /T /F` stops the process tree on timeout,
 * and signals are left to their default behavior.
 */
export async function runStoppable(
  file: string,
  args: readonly string[],
  options: StoppableOptions,
): Promise<StoppableResult> {
  const windows = process.platform === 'win32';
  const kill = options.kill ?? process.kill;
  const child = spawn(file, args, {
    env: options.env,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    stdio: 'inherit',
    // A detached child leads a new process group on POSIX systems.
    detached: !windows,
  });
  const exited = new Promise<number>((resolve, reject) => {
    child.on('exit', (code, signal) =>
      resolve(code ?? 128 + (signal ? constants.signals[signal] : 1)),
    );
    child.on('error', reject);
  });
  const pid = child.pid;
  if (pid === undefined) {
    // Spawning failed, and `exited` rejects with the reason.
    return { code: await exited, stopped: false };
  }

  let reason: 'timeout' | InterruptSignal | undefined;
  let wake: () => void = () => {};
  const stopRequested = new Promise<void>((resolve) => {
    wake = resolve;
  });
  const request = (why: 'timeout' | InterruptSignal) => {
    if (reason === undefined) {
      reason = why;
      wake();
    }
  };
  const timer = setTimeout(() => request('timeout'), Math.max(0, options.timeoutMs));
  const onInt = () => request('SIGINT');
  const onTerm = () => request('SIGTERM');
  if (!windows) {
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
  }

  try {
    const first = await Promise.race([exited, stopRequested.then(() => undefined)]);
    if (first !== undefined) {
      // The command finished first. Whatever its code, it was not stopped.
      return { code: first, stopped: false };
    }
    const why = reason as 'timeout' | InterruptSignal;
    const gone = windows
      ? await taskkill(pid)
      : await stopGroup(pid, why === 'timeout' ? 'SIGTERM' : why, kill, options);
    const killWaitMs = options.killWaitMs ?? KILL_WAIT_MS;
    const code = await Promise.race([exited, sleep(killWaitMs).then(() => undefined)]);
    const abandoned = !gone || code === undefined;
    if (why !== 'timeout') {
      return {
        code: code ?? 1,
        stopped: false,
        interrupted: why,
        ...(abandoned ? { abandoned } : {}),
      };
    }
    // A command that exits 0 as the budget runs out finished its work.
    return { code: code ?? 1, stopped: code !== 0, ...(abandoned ? { abandoned } : {}) };
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
}

/** Signals the group, waits up to the grace period, kills what is left, and says if it went. */
async function stopGroup(
  pid: number,
  first: NodeJS.Signals,
  kill: (pid: number, signal: NodeJS.Signals | 0) => void,
  options: StoppableOptions,
): Promise<boolean> {
  const signal = (name: NodeJS.Signals) => {
    try {
      kill(-pid, name);
    } catch {
      // Gone already, or not ours to signal; groupAlive tells which.
    }
  };
  const waitUntilGone = async (ms: number) => {
    const deadline = Date.now() + ms;
    while (groupAlive(pid, kill) && Date.now() < deadline) {
      await sleep(50);
    }
    return !groupAlive(pid, kill);
  };
  signal(first);
  if (await waitUntilGone(options.graceMs ?? STOP_GRACE_MS)) {
    return true;
  }
  signal('SIGKILL');
  return waitUntilGone(options.killWaitMs ?? KILL_WAIT_MS);
}

function taskkill(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
      .on('exit', (code) => resolve(code === 0))
      .on('error', () => resolve(false));
  });
}

/**
 * Ends this process the way an unhandled signal would, once nothing is listening for it, so the
 * runner sees a cancelled step rather than one that finished.
 */
export function exitForSignal(signal: InterruptSignal): never {
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
  // The signal is delivered asynchronously; exit with the conventional code meanwhile.
  process.exit(128 + constants.signals[signal]);
}
