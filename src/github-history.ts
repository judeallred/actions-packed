import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DefaultArtifactClient } from '@actions/artifact';
import { getOctokit } from '@actions/github';
import type { HistoryClient } from './history.js';
import type { ReportClient } from './report.js';

export interface Repository {
  readonly owner: string;
  readonly repo: string;
}

/** History and reports backed by the GitHub REST API and the artifact service. Needs `actions: read`. */
export function githubHistoryClient(
  token: string,
  repository: Repository,
): HistoryClient & ReportClient {
  const octokit = getOctokit(token);
  const artifacts = new DefaultArtifactClient();
  const findBy = (workflowRunId: number) => ({
    token,
    workflowRunId,
    repositoryOwner: repository.owner,
    repositoryName: repository.repo,
  });

  return {
    async listRuns(workflow, branch, limit) {
      const response = await octokit.rest.actions.listWorkflowRuns({
        ...repository,
        workflow_id: workflow,
        branch,
        status: 'completed',
        per_page: Math.min(100, Math.max(1, limit)),
      });
      return response.data.workflow_runs.map((run) => ({
        id: run.id,
        createdAt: Date.parse(run.created_at),
      }));
    },

    async countRecentRuns(workflow, days) {
      const since = new Date(Date.now() - days * 86_400_000).toISOString();
      const response = await octokit.rest.actions.listWorkflowRuns({
        ...repository,
        workflow_id: workflow,
        created: `>=${since}`,
        per_page: 1,
      });
      return response.data.total_count;
    },

    async listJobs(runId) {
      const jobs = await octokit.paginate(octokit.rest.actions.listJobsForWorkflowRun, {
        ...repository,
        run_id: runId,
        filter: 'latest',
        per_page: 100,
      });
      return jobs.flatMap((job) =>
        job.runner_name && job.started_at && job.completed_at
          ? [
              {
                runner: job.runner_name,
                seconds: (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000,
              },
            ]
          : [],
      );
    },

    async listAttemptJobs(runId, attempt) {
      const jobs = await octokit.paginate(octokit.rest.actions.listJobsForWorkflowRunAttempt, {
        ...repository,
        run_id: runId,
        attempt_number: attempt,
        per_page: 100,
      });
      return jobs.map((job) => ({
        id: job.id,
        name: job.name,
        url: job.html_url ?? '',
        attempt: job.run_attempt ?? attempt,
        ...(job.runner_name ? { runner: job.runner_name } : {}),
        status: job.status,
        conclusion: job.conclusion,
      }));
    },

    async jobTimedOut(jobId) {
      const annotations = await octokit.paginate(octokit.rest.checks.listAnnotations, {
        ...repository,
        check_run_id: jobId,
        per_page: 100,
      });
      return annotations.some((annotation) =>
        /exceeded the maximum execution time/i.test(annotation.message ?? ''),
      );
    },

    async listArtifacts(runId) {
      const response = await artifacts.listArtifacts({ findBy: findBy(runId) });
      return response.artifacts.map(({ id, name }) => ({ id, name }));
    },

    async readArtifact(runId, artifactId) {
      const directory = await mkdtemp(join(tmpdir(), 'actions-packed-'));
      try {
        const { downloadPath } = await artifacts.downloadArtifact(artifactId, {
          path: directory,
          findBy: findBy(runId),
        });
        const root = downloadPath ?? directory;
        const files = (await readdir(root)).filter((name) => name.endsWith('.json'));
        return Promise.all(files.map((name) => readFile(join(root, name), 'utf8')));
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}

/**
 * The workflow file to read history from. Inside a reusable workflow this is still the caller,
 * because GITHUB_WORKFLOW_REF names the workflow the run was started from.
 */
export function currentWorkflowFile(workflowRef: string | undefined): string {
  const path = workflowRef?.split('@')[0] ?? '';
  const file = path.split('/').pop() ?? '';
  if (!/\.ya?ml$/.test(file)) {
    throw new Error(
      `Could not work out the workflow file from GITHUB_WORKFLOW_REF (${String(workflowRef)}). Set history-workflow.`,
    );
  }
  return file;
}
