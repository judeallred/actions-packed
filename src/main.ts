import * as core from '@actions/core';
import { describeError } from './inputs.js';
import { planStep } from './plan-step.js';
import { reportStep } from './report-step.js';
import { runStep } from './run-step.js';

/**
 * One action, three modes: `plan` packs units into a matrix, `run` runs one group of it, and
 * `report` finds units that failed and then passed across a run's attempts.
 */
async function main(): Promise<void> {
  const mode = core.getInput('mode') || 'plan';
  if (mode === 'plan') {
    await planStep();
  } else if (mode === 'run') {
    await runStep();
  } else if (mode === 'report') {
    await reportStep();
  } else {
    throw new Error(`mode must be plan, run, or report, not "${mode}"`);
  }
}

main().catch((error: unknown) => core.setFailed(describeError(error)));
