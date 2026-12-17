import { spawn } from 'node:child_process';

/** How long a stopped unit gets to exit after SIGTERM before its processes are killed. */
export const STOP_GRACE_MS = 5_000;

export interface StoppableOptions {
  readonly env: Record<string, string>;
  readonly cwd?: string;
  /** Stop the command after this many milliseconds. */
  readonly timeoutMs: number;
  readonly graceMs?: number;
}

export interface StoppableResult {
  readonly code: number;
  /** True when the command was stopped because it ran past `timeoutMs`. */
  readonly stopped: boolean;
}

/** Whether any process in the group is still alive. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group has already exited.
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs a command in its own process group, so that when it runs past its time it can be stopped
 * together with everything it started, such as a test runner's worker processes. The group gets
 * SIGTERM, then SIGKILL once `graceMs` has passed. A process that moves itself into a new session
 * or process group (a daemon, or a container started through a daemon) escapes the group.
 *
 * On Windows, which has no process groups, `taskkill /T /F` stops the process tree instead.
 */
export function runStoppable(
  file: string,
  args: readonly string[],
  options: StoppableOptions,
): Promise<StoppableResult> {
  const windows = process.platform === 'win32';
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      env: options.env,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      stdio: 'inherit',
      // A detached child leads a new process group on POSIX systems.
      detached: !windows,
    });
    let stopped = false;
    let stopping: Promise<void> | undefined;
    // While the unit runs, a cancelled job's signals reach this process, not the unit's group.
    const forward = (signal: NodeJS.Signals) => () => {
      if (child.pid !== undefined && !windows) {
        signalGroup(child.pid, signal);
      }
    };
    const onInt = forward('SIGINT');
    const onTerm = forward('SIGTERM');
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);

    const stop = async (pid: number): Promise<void> => {
      if (windows) {
        await new Promise<void>((done) => {
          spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
            .on('exit', () => done())
            .on('error', () => done());
        });
        return;
      }
      signalGroup(pid, 'SIGTERM');
      const deadline = Date.now() + (options.graceMs ?? STOP_GRACE_MS);
      while (groupAlive(pid) && Date.now() < deadline) {
        await sleep(100);
      }
      signalGroup(pid, 'SIGKILL');
    };

    const timer = setTimeout(
      () => {
        if (child.pid === undefined) {
          return;
        }
        stopped = true;
        stopping = stop(child.pid);
      },
      Math.max(0, options.timeoutMs),
    );

    const cleanUp = () => {
      clearTimeout(timer);
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
    };
    child.on('error', (error) => {
      cleanUp();
      reject(error);
    });
    child.on('exit', (code) => {
      cleanUp();
      // The shell can exit before the processes it started, so wait until the group is gone.
      void (stopping ?? Promise.resolve()).then(() => resolve({ code: code ?? 1, stopped }));
    });
  });
}
