# Changelog

All notable changes are recorded here. The project follows [Semantic Versioning](https://semver.org/).

## Unreleased

## 3.1.0 - 2026-12-17

### Added

- `mode: report` reads the timings every attempt of the current run uploaded and outputs
  `flaky-units`, which failed on an earlier attempt and passed on a later one, and `failed-units`,
  which failed, or were skipped, on the latest attempt that recorded them. Units are matched by
  name, so a unit that a re-plan moved to another group is still found. The job summary links each
  failure to its job. With `group-jobs`, one pattern per line, it also lists packed jobs that failed
  or hit `timeout-minutes` without uploading timings, and outputs how many jobs the patterns
  matched. Needs `actions: read`, and `checks: read` to tell a timeout from a cancellation.
- `time-budget-seconds` for `mode: run`. When the budget runs out, the running unit and every
  process it started are stopped, it fails and is marked out of time, the rest are skipped, and the
  step reports and uploads timings as usual before failing. Set it under the job's
  `timeout-minutes` so a slow group fails with a report instead of being killed silently. A job
  cancelled while a unit runs ends without reporting the unit as failed.
- Run mode's `skipped` output.
- The plan's `excluded-units` output, and a line in the plan summary, list every unit `exclude`
  left out. The plan warns about an `exclude` pattern that matches no unit.
- The plan's `pool-runs-last-30-days` output.
- Timing records carry the run attempt, the workflow job ID, and the units that were skipped, and
  mark a unit stopped by the time budget with `timedOut`. All four are optional, and a stopped
  unit's outcome stays `failure`, so plan steps of every 3.x release still read records written by
  this one, and this one reads theirs.
- The plan warns when `exclude` removes a name that could never be a unit, and leaves it out of
  `excluded-units`.

### Changed

- Run mode annotates each failed unit as soon as it fails, instead of all of them at the end, so
  the annotations survive a job killed by its timeout.

### Fixed

- The monthly savings projection counts only runs that ran the pool. It scales the workflow's run
  count by the share of recent runs that have this pool's timings, and the summary says how many
  runs that is. Previously it counted every run of the workflow, including runs that skipped the
  pool, were cancelled before it, or failed before it.

## 3.0.0 - 2026-12-14

### Changed

- **Breaking:** Actions Packed is one action. The run action at `judeallred/actions-packed/run` is
  gone; use `judeallred/actions-packed@v3` with `mode: run` and the same inputs. Plan mode is the
  default, so plan steps only change the version. An organization that allows only listed actions
  now needs a single entry, `judeallred/actions-packed@*`, because a subdirectory action needed its
  own entry.
- Timing artifacts and records are unchanged, so history recorded by 2.x carries over.

## 2.0.0 - 2026-12-07

### Changed

- The project is Actions Packed, at `judeallred/actions-packed@v2` and
  `judeallred/actions-packed/run@v2`. GitHub redirects the old repository path, but update your
  workflows to the new one.
- **Breaking:** the run action exports the unit name as `ACTIONS_PACKED_UNIT`.
- **Breaking:** timing artifacts are named `actions-packed-timings-*`. Timings recorded by 1.x are
  not read, so the first run after upgrading plans from defaults, and the run after it from real
  timings again.
- Summaries, annotations, and the Marketplace listing use the new name.

## 1.1.1 - 2026-12-05

### Fixed

- History scans back past recent runs that have no timings, such as a busy default branch from
  before the action was adopted, until it finds the configured number of runs that do. Previously it
  read only the latest few runs, which could leave a plan with almost no history.
- A job that ran a single unit counts the same on both sides of the savings comparison, so a run
  that did not pack shows exactly zero saved rather than a phantom difference.
- The savings headline says no minutes have been saved yet, instead of showing negative minutes
  or money, while history builds up.
- "measured over 1 runs" reads "1 run".

## 1.1.0 - 2026-12-05

### Added

- The plan summary leads with measured savings: billed minutes saved over recent runs against one
  job per unit, as a share and projected over a month at the workflow's real run rate. Packed
  jobs are billed from their real durations in the jobs API.
- `price-per-minute` input to show savings in money.
- `saved-increments`, `saved-increments-per-run`, `saved-share`, `projected-monthly-saved-increments`
  and `runs-measured` outputs.
- Each run job's summary says how its group bills against its units run alone.

## 1.0.1 - 2026-12-04

### Changed

- The release workflow points the major tag at the release commit rather than the release tag.
- `glob` under `@actions/artifact` is overridden to a patched release.

## 1.0.0 - 2026-12-04

First public release.

### Plan action (`judeallred/actions-packed`)

- Resolves units from a list or from `package.json` scripts with a prefix, with `*` exclusions, and
  rejects any unit name that could change the meaning of a shell command.
- Reads timing history from the run action's artifacts in recent runs of the same workflow, on the
  default branch and the run's own branch, using only `actions: read`. Every history failure is a
  warning, never a failed build.
- Fits a noise model from history (a typical time and spread per unit, shrunk toward a prior when
  samples are few, plus a run-wide speed factor) and packs units into groups that minimize the
  expected number of billed increments. The result is never expected to bill more than one unit
  per job.
- Learns setup time per job from the jobs API once three jobs have been measured; `overhead-seconds`
  is the fallback.
- Caps each group at the slowest unit's typical time plus setup by default, so a typical run is no
  slower.
- Outputs a `strategy.matrix`, typical and expected billing, the setup time used, and a job summary.

### Run action (`judeallred/actions-packed/run`)

- Runs a group's units one after another, keeps going after a failure, and fails at the end with an
  annotation naming every failed unit.
- Uploads a small timing artifact, including the runner name, for future plans.
- Warns when a group bills more increments than planned.

### Project

- `pnpm run bench` replays planners against recorded or synthetic runs, with a regression test.
- CI covers lint, type-check, tests, bundle freshness, actionlint, CodeQL, dependency review, and
  OpenSSF Scorecard. A self-test workflow runs both actions end to end.
