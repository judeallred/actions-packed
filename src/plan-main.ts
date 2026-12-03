import { readFile } from 'node:fs/promises';
import * as core from '@actions/core';
import { context } from '@actions/github';
import { currentWorkflowFile, githubHistoryClient } from './github-history.js';
import { loadHistory } from './history.js';
import { booleanInput, describeError, numberInput } from './inputs.js';
import { buildPlan, planSummary } from './plan.js';
import { collectSamples, parseSeed } from './timings.js';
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
  let samples = new Map<string, number[]>();
  if (booleanInput('history', true)) {
    const token = core.getInput('token');
    const branches = parseList(core.getInput('history-branches'));
    const defaultBranch = context.payload.repository?.default_branch;
    if (branches.length === 0 && typeof defaultBranch === 'string') {
      branches.push(defaultBranch);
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
      samples = collectSamples(history.records);
      core.info(
        `Read ${history.records.length} timing records from ${history.runsRead} runs on ${branches.join(', ')}.`,
      );
    } catch (error) {
      core.warning(`Planning without history: ${describeError(error)}`, {
        title: 'Carpool history',
      });
    }
  }

  const granularitySeconds = numberInput('granularity-seconds', 60, 1);
  const plan = buildPlan(units, samples, seed, {
    granularitySeconds,
    overheadSeconds: numberInput('overhead-seconds', 20),
    headroomSeconds: numberInput('headroom-seconds', 10),
    maxGroupSeconds: numberInput('max-group-seconds', 0),
    maxGroups: numberInput('max-groups', 0),
    percentile: numberInput('percentile', 75),
    defaultSeconds: numberInput('default-seconds', 90),
  });

  core.setOutput('matrix', JSON.stringify(plan.matrix));
  core.setOutput('group-count', plan.result.groups.length);
  core.setOutput('billed-increments', plan.result.billedIncrements);
  core.setOutput('baseline-billed-increments', plan.result.baselineBilledIncrements);
  core.setOutput('units', units.join(' '));
  core.setOutput(
    'units-without-history',
    plan.estimates
      .filter((estimate) => estimate.source !== 'history')
      .map((estimate) => estimate.name)
      .join(' '),
  );

  const summary = planSummary(plan, granularitySeconds);
  core.info(summary);
  await core.summary.addRaw(summary).write();
}

main().catch((error: unknown) => core.setFailed(describeError(error)));
