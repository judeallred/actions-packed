import { readFile } from 'node:fs/promises';
import * as core from '@actions/core';
import { context } from '@actions/github';
import { currentWorkflowFile, githubHistoryClient } from './github-history.js';
import { loadHistory } from './history.js';
import { booleanInput, describeError, numberInput } from './inputs.js';
import type { RunSample } from './model.js';
import { buildPlan, planSummary } from './plan.js';
import { measureSavings, type PoolRuns, type SavingsReport, savingsHeadline } from './savings.js';
import {
  type JobDuration,
  overheadSamples,
  parseSeed,
  type RunRecord,
  runSamples,
} from './timings.js';
import { parseList, resolveUnits } from './units.js';

/** Plan mode: resolve units, read history, pack them, and output a matrix. */
export async function planStep(): Promise<void> {
  const { units, excluded, unsafeExcluded, unmatchedExcludes } = await resolveUnits({
    units: core.getInput('units'),
    packageJson: core.getInput('package-json'),
    scriptPrefix: core.getInput('script-prefix'),
    exclude: core.getInput('exclude'),
  });
  if (unsafeExcluded.length > 0) {
    core.warning(
      `exclude left out ${unsafeExcluded.length} name${unsafeExcluded.length === 1 ? '' : 's'} that could never be units, such as ${JSON.stringify(unsafeExcluded[0])}. They are not listed in excluded-units.`,
      { title: 'Actions Packed exclude' },
    );
  }
  for (const pattern of unmatchedExcludes) {
    core.warning(
      `The exclude pattern ${JSON.stringify(pattern)} matches no unit. Remove it if the unit it named is gone.`,
      { title: 'Actions Packed exclude' },
    );
  }

  const seedFile = core.getInput('seed-file');
  const seed = seedFile ? parseSeed(await readFile(seedFile, 'utf8')) : new Map<string, number>();

  const pool = core.getInput('pool') || 'default';
  let runs: RunSample[] = [];
  let overheads: number[] = [];
  let records: RunRecord[] = [];
  let jobs = new Map<number, JobDuration[]>();
  let runsLast30Days: number | undefined;
  let poolRuns: PoolRuns | undefined;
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
      const client = githubHistoryClient(token, context.repo);
      const workflow =
        core.getInput('history-workflow') || currentWorkflowFile(process.env.GITHUB_WORKFLOW_REF);
      const history = await loadHistory(client, {
        workflow,
        branches,
        runs: numberInput('history-runs', 5, 1),
        pool,
        excludeRunId: context.runId,
        concurrency: 8,
      });
      for (const warning of history.warnings) {
        core.warning(warning, { title: 'Actions Packed history' });
      }
      runs = runSamples(history.records);
      overheads = overheadSamples(history.records, history.jobs);
      records = history.records;
      jobs = history.jobs;
      poolRuns = history.poolRuns;
      try {
        runsLast30Days = await client.countRecentRuns(workflow, 30);
      } catch (error) {
        core.info(`Could not count recent runs, so no monthly projection: ${describeError(error)}`);
      }
      core.info(
        `Read ${history.records.length} timing records from ${history.runsRead} runs on ${branches.join(', ')}, and ${overheads.length} job setup times.`,
      );
    } catch (error) {
      core.warning(`Planning without history: ${describeError(error)}`, {
        title: 'Actions Packed history',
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
  core.setOutput('excluded-units', excluded.join(' '));
  core.setOutput(
    'units-without-history',
    plan.model.units
      .filter((unit) => unit.source !== 'history')
      .map((unit) => unit.name)
      .join(' '),
  );

  const savings: SavingsReport | undefined = measureSavings(
    records,
    jobs,
    plan.overheadSeconds,
    granularitySeconds,
    runsLast30Days,
    poolRuns,
  );
  if (savings) {
    core.setOutput('saved-increments', savings.saved);
    core.setOutput('saved-increments-per-run', savings.savedPerRun.toFixed(1));
    core.setOutput('saved-share', savings.savedShare.toFixed(3));
    core.setOutput('runs-measured', savings.runs.length);
    if (savings.projectedMonthly !== undefined) {
      core.setOutput('projected-monthly-saved-increments', Math.round(savings.projectedMonthly));
    }
    if (savings.poolRunsLast30Days !== undefined) {
      core.setOutput('pool-runs-last-30-days', savings.poolRunsLast30Days);
    }
  }
  const expectedSaved = plan.result.baselineExpectedIncrements - plan.result.expectedIncrements;
  const headline = savingsHeadline(
    savings,
    {
      saved: expectedSaved,
      share:
        plan.result.baselineExpectedIncrements > 0
          ? expectedSaved / plan.result.baselineExpectedIncrements
          : 0,
    },
    granularitySeconds,
    numberInput('price-per-minute', 0) * (granularitySeconds / 60),
  );
  const summary = `${headline}\n${planSummary(plan, granularitySeconds, { excluded, unmatchedExcludes })}`;
  core.info(summary);
  await core.summary.addRaw(summary).write();
}
