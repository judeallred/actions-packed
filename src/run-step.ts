import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DefaultArtifactClient } from '@actions/artifact';
import * as core from '@actions/core';
import { exec } from '@actions/exec';
import { booleanInput, describeError, numberInput } from './inputs.js';
import { timingArtifactName } from './naming.js';
import { exitForSignal, runStoppable } from './process.js';
import { driftWarning, failureMessage, runSummary, runUnits } from './run.js';
import type { TimingRecord } from './timings.js';
import { parseList } from './units.js';

/** The step's environment without unset entries, which exec's env option does not accept. */
function inheritedEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

/** Run mode: run one group's units in order, record their timings, and report every failure. */
export async function runStep(): Promise<void> {
  const units = parseList(core.getInput('units', { required: true }));
  const command = core.getInput('command', { required: true });
  const pool = core.getInput('pool') || 'default';
  const group = core.getInput('group') || process.env.GITHUB_JOB || 'group';
  const shell = core.getInput('shell') || 'bash';
  const workingDirectory = core.getInput('working-directory') || undefined;
  const shellArgs =
    shell === 'bash' ? ['--noprofile', '--norc', '-eo', 'pipefail', '-c'] : ['-e', '-c'];
  const budgetSeconds = numberInput('time-budget-seconds', 0);

  const result = await runUnits(
    { units, command, failFast: booleanInput('fail-fast', false), budgetSeconds },
    {
      execute: async (line, env, timeLimitMs) => {
        const options = {
          env: { ...inheritedEnv(), ...env },
          ...(workingDirectory ? { cwd: workingDirectory } : {}),
        };
        if (timeLimitMs === undefined) {
          const code = await exec(shell, [...shellArgs, line], {
            ...options,
            ignoreReturnCode: true,
          });
          return { code, stopped: false };
        }
        // With a budget, the unit runs in its own process group so it can be stopped as a whole.
        core.info(`[command]${shell} ${[...shellArgs, line].join(' ')}`);
        const result = await runStoppable(shell, [...shellArgs, line], {
          ...options,
          timeoutMs: timeLimitMs,
        });
        if (result.abandoned) {
          core.warning(
            `Some processes of ${env.ACTIONS_PACKED_UNIT} could not be confirmed stopped, so they may still be running.`,
            { title: 'Actions Packed unit stop' },
          );
        }
        return result;
      },
      now: () => performance.now(),
      startGroup: (name) => core.startGroup(name),
      endGroup: () => core.endGroup(),
      unitFailed: (timing) =>
        core.error(failureMessage(timing, budgetSeconds), {
          title: timing.timedOut ? 'Actions Packed unit out of time' : 'Actions Packed unit failed',
        }),
    },
  );

  if (result.interrupted) {
    // The job is being cancelled. Report nothing, so a cancellation is not recorded as a failure.
    core.info(`Received ${result.interrupted} while a unit ran, so stopping without reporting.`);
    exitForSignal(result.interrupted);
  }

  const warning = driftWarning({
    totalSeconds: result.totalSeconds,
    overheadSeconds: numberInput('overhead-seconds', 20),
    plannedSeconds: numberInput('planned-seconds', 0),
    granularitySeconds: numberInput('granularity-seconds', 60, 1),
  });
  if (warning) {
    core.warning(warning, { title: 'Actions Packed group ran long' });
  }

  if (booleanInput('upload-timings', true)) {
    const runner = process.env.RUNNER_NAME;
    const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
    const job = process.env.GITHUB_JOB;
    const record: TimingRecord = {
      version: 1,
      pool,
      group,
      units: result.timings,
      ...(runner ? { runner } : {}),
      ...(Number.isInteger(attempt) && attempt >= 1 ? { attempt } : {}),
      ...(job ? { job } : {}),
      ...(result.skipped.length > 0 ? { skipped: result.skipped } : {}),
    };
    const directory = await mkdtemp(join(tmpdir(), 'actions-packed-'));
    const file = join(directory, 'timings.json');
    await writeFile(file, `${JSON.stringify(record, null, 2)}\n`);
    const name = timingArtifactName(pool, group, process.env.GITHUB_RUN_ATTEMPT ?? '1');
    try {
      await new DefaultArtifactClient().uploadArtifact(name, [file], directory, {
        retentionDays: numberInput('retention-days', 7, 1),
      });
    } catch (error) {
      core.warning(`Could not upload timings: ${describeError(error)}`, {
        title: 'Actions Packed timings',
      });
    }
  }

  core.setOutput('failed', result.failed.join(' '));
  core.setOutput('skipped', result.skipped.join(' '));
  core.setOutput('total-seconds', result.totalSeconds);
  await core.summary
    .addRaw(
      runSummary(result, group, {
        overheadSeconds: numberInput('overhead-seconds', 20),
        granularitySeconds: numberInput('granularity-seconds', 60, 1),
      }),
    )
    .write();

  if (result.outOfTime) {
    const parts = [
      ...(result.failed.length > 0 ? [`failed: ${result.failed.join(', ')}`] : []),
      ...(result.skipped.length > 0 ? [`skipped: ${result.skipped.join(', ')}`] : []),
    ];
    core.setFailed(
      `The time budget of ${budgetSeconds} s ran out before every unit finished (${parts.join('; ')}).`,
    );
  } else if (result.failed.length > 0) {
    core.setFailed(
      `${result.failed.length} of ${units.length} units failed: ${result.failed.join(', ')}`,
    );
  }
}
