import * as core from '@actions/core';
import { describeError } from './inputs.js';
import { planStep } from './plan-step.js';
import { runStep } from './run-step.js';

/** One action, two modes: `plan` packs units into a matrix, `run` runs one group of it. */
async function main(): Promise<void> {
  const mode = core.getInput('mode') || 'plan';
  if (mode === 'plan') {
    await planStep();
  } else if (mode === 'run') {
    await runStep();
  } else {
    throw new Error(`mode must be plan or run, not "${mode}"`);
  }
}

main().catch((error: unknown) => core.setFailed(describeError(error)));
