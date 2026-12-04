import { readFile } from 'node:fs/promises';
import * as core from '@actions/core';
import { context } from '@actions/github';
import { currentWorkflowFile, githubHistoryClient } from './github-history.js';
import { loadHistory } from './history.js';
import { booleanInput, describeError, numberInput } from './inputs.js';
import type { RunSample } from './model.js';
import { buildPlan, planSummary } from './plan.js';
import { overheadSamples, parseSeed, runSamples } from './timings.js';
import { parseList, resolveUnits } from './units.js';

async function main(): Promise<void> {
  const units = await resolveUnits({
    units: core.getInput('units'),
    packageJson: core.getInput('package-json'),
    scriptPrefix: core.getInput('script-prefix'),
    exclude: core.getInput('exclude'),
  });

  const seedFile = core.getInput('seed-file');
  const seed = seedFile ? parseSeed(await readFile(seedFile, 'utf8')) : new Map<string, number>();

  const pool = core.getInput('pool') || 'default';
  let runs: RunSample[] = [];
  let overheads: number[] = [];
  if (booleanInput('history', true)) {
    const token = core.getInput('token');
    const branches = parseList(core.getInput('history-branches'));
    if (branches.length === 0) {
      // The default branch, plus this run's own branch so a pull request learns from its own runs.
      const defaultBranch = context.payload.repository?.default_branch;
      const ownBranch = process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME;
      for (const branch of [defaultBranch, ownBranch]) {
        if (typeof branch === 'string' && branch.length > 0 && !branches.includes(branch)) {
          branches.push(branch);
        }
      }
    }
    try {
      const history = await loadHistory(githubHistoryClient(token, context.repo), {
        workflow:
          core.getInput('history-workflow') || currentWorkflowFile(process.env.GITHUB_WORKFLOW_REF),
        branches,
        runs: numberInput('history-runs', 5, 1),
        pool,
        excludeRunId: context.runId,
        concurrency: 8,
      });
      for (const warning of history.warnings) {
        core.warning(warning, { title: 'Carpool history' });
      }
      runs = runSamples(history.records);
      overheads = overheadSamples(history.records, history.jobs);
      core.info(
        `Read ${history.records.length} timing records from ${history.runsRead} runs on ${branches.join(', ')}, and ${overheads.length} job setup times.`,
      );
    } catch (error) {
      core.warning(`Planning without history: ${describeError(error)}`, {
        title: 'Carpool history',
      });
    }
  }

  const granularitySeconds = numberInput('granularity-seconds', 60, 1);
  const plan = buildPlan(units, runs, seed, overheads, {
    granularitySeconds,
    overheadSeconds: numberInput('overhead-seconds', 20),
    headroomSeconds: numberInput('headroom-seconds', 0),
    maxGroupSeconds: numberInput('max-group-seconds', 0),
    maxGroups: numberInput('max-groups', 0),
    defaultSeconds: numberInput('default-seconds', 90),
    runFactor: booleanInput('plan-for-slow-runs', false),
  });

  core.setOutput('matrix', JSON.stringify(plan.matrix));
  core.setOutput('group-count', plan.result.groups.length);
  core.setOutput('billed-increments', plan.result.billedIncrements);
  core.setOutput('expected-billed-increments', plan.result.expectedIncrements.toFixed(2));
  core.setOutput('baseline-billed-increments', plan.result.baselineBilledIncrements);
  core.setOutput('overhead-seconds', Math.round(plan.overheadSeconds));
  core.setOutput('units', units.join(' '));
  core.setOutput(
    'units-without-history',
    plan.model.units
      .filter((unit) => unit.source !== 'history')
      .map((unit) => unit.name)
      .join(' '),
  );

  const summary = planSummary(plan, granularitySeconds);
  core.info(summary);
  await core.summary.addRaw(summary).write();
}

main().catch((error: unknown) => core.setFailed(describeError(error)));
