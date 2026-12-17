// Runs a group with a time budget the way run mode does, logging each event, so a test can send
// this process the signal a cancelled job's step receives and check what it did.
import { appendFileSync } from 'node:fs';
import { exitForSignal, runStoppable } from '../../src/process.js';
import { runUnits } from '../../src/run.js';

const [log = '', pidFile = '', spawnTree = ''] = process.argv.slice(2);
const env = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);
const result = await runUnits(
  {
    units: ['first', 'stuck', 'after'],
    command: `if [ {unit} = stuck ]; then node ${JSON.stringify(spawnTree)} ${JSON.stringify(pidFile)}; fi`,
    failFast: false,
    budgetSeconds: 60,
  },
  {
    execute: (line, unitEnv, limit) =>
      runStoppable('bash', ['-c', line], {
        env: { ...env, ...unitEnv },
        timeoutMs: limit ?? 60_000,
        graceMs: 1_000,
      }),
    now: () => performance.now(),
    startGroup: (name) => appendFileSync(log, `start ${name}\n`),
    endGroup: () => {},
    unitFailed: (timing) => appendFileSync(log, `failed ${timing.name}\n`),
  },
);
if (result.interrupted) {
  appendFileSync(log, `interrupted ${result.interrupted}\n`);
  exitForSignal(result.interrupted);
}
appendFileSync(log, 'finished\n');
