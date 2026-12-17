import * as core from '@actions/core';
import { context } from '@actions/github';
import { githubHistoryClient } from './github-history.js';
import { lineListInput } from './inputs.js';
import { analyzeAttempts, loadReport, reportSummary } from './report.js';

/**
 * Report mode: read every attempt's timings for this run and pool, and report the units that
 * failed and then passed on a re-run, and the units that still fail.
 */
export async function reportStep(): Promise<void> {
  const pool = core.getInput('pool') || 'default';
  const attempt = Number(process.env.GITHUB_RUN_ATTEMPT ?? '1');
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error(
      `GITHUB_RUN_ATTEMPT is not an attempt number: ${String(process.env.GITHUB_RUN_ATTEMPT)}`,
    );
  }
  // One pattern per line: job names hold spaces and commas, such as `test (01, a + b)`.
  const jobPatterns = lineListInput('group-jobs');
  const client = githubHistoryClient(core.getInput('token'), context.repo);
  const data = await loadReport(client, {
    runId: context.runId,
    attempt,
    pool,
    jobPatterns,
    concurrency: 8,
  });
  for (const warning of data.warnings) {
    core.warning(warning, { title: 'Actions Packed report' });
  }
  const report = analyzeAttempts(data, {
    runUrl: `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`,
    attempt,
    jobPatterns,
  });

  for (const unit of report.flaky) {
    const failedOn = unit.attempts.filter((a) => a.outcome === 'failure').map((a) => a.attempt);
    core.warning(
      `${unit.name} failed on attempt ${failedOn.join(', ')} and passed on attempt ${unit.attempts[unit.attempts.length - 1]?.attempt}`,
      { title: 'Actions Packed flaky unit' },
    );
  }
  for (const { job, result } of report.unrecordedJobs) {
    core.warning(
      `${JSON.stringify(job.name)} (attempt ${job.attempt}) ${result} without uploading timings, so its units are unknown`,
      { title: 'Actions Packed job without timings' },
    );
  }
  if (jobPatterns.length > 0 && report.matchedJobs === 0) {
    core.warning(
      'group-jobs matches no job in this run, so jobs that left no timings cannot be found. Check the patterns against the job names, one pattern per line.',
      { title: 'Actions Packed report' },
    );
  }

  core.setOutput('flaky-units', report.flaky.map((unit) => unit.name).join(' '));
  core.setOutput('failed-units', report.failing.map((unit) => unit.name).join(' '));
  core.setOutput(
    'jobs-without-timings',
    JSON.stringify(report.unrecordedJobs.map(({ job }) => job.name)),
  );
  core.setOutput('group-jobs-matched', report.matchedJobs);
  const summary = reportSummary(report, pool);
  core.info(summary);
  await core.summary.addRaw(summary).write();
}
