# Changelog

All notable changes are recorded here. The project follows [Semantic Versioning](https://semver.org/).

## Unreleased

## 1.1.2 - 2026-12-07

### Changed

- The action is named Actions Packed on GitHub Marketplace. Workflows are unaffected: keep using
  `judeallred/carpool-action@v1` and `judeallred/carpool-action/run@v1`.

## 1.1.1 - 2026-12-05

### Fixed

- History scans back past recent runs that have no timings, such as a busy default branch from
  before Carpool was adopted, until it finds the configured number of runs that do. Previously it
  read only the latest few runs, which could leave a plan with almost no history.
- A job that ran a single unit counts the same on both sides of the savings comparison, so a run
  that did not carpool shows exactly zero saved rather than a phantom difference.
- The savings headline says Carpool has not saved minutes yet, instead of showing negative minutes
  or money, while history builds up.
- "measured over 1 runs" reads "1 run".

## 1.1.0 - 2026-12-05

### Changed

- The action is named Matrix Carpool on GitHub Marketplace. Workflows are unaffected: keep using
  `judeallred/carpool-action@v1` and `judeallred/carpool-action/run@v1`.

### Added

- The plan summary leads with measured savings: billed minutes saved over recent runs against one
  job per unit, as a share and projected over a month at the workflow's real run rate. Carpooled
  jobs are billed from their real durations in the jobs API.
- `price-per-minute` input to show savings in money.
- `saved-increments`, `saved-increments-per-run`, `saved-share`, `projected-monthly-saved-increments`
  and `runs-measured` outputs.
- Each run job's summary says how its group bills against its units run alone.

## 1.0.1 - 2026-12-04

### Changed

- The action is named Actions Carpool, because GitHub Marketplace names cannot match an existing
  GitHub account, and `carpool` is one. Workflows are unaffected: keep using
  `judeallred/carpool-action@v1` and `judeallred/carpool-action/run@v1`.
- The release workflow points the major tag at the release commit rather than the release tag.
- `glob` under `@actions/artifact` is overridden to a patched release.

## 1.0.0 - 2026-12-04

First public release.

### Plan action (`judeallred/carpool-action`)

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

### Run action (`judeallred/carpool-action/run`)

- Runs a group's units one after another, keeps going after a failure, and fails at the end with an
  annotation naming every failed unit.
- Uploads a small timing artifact, including the runner name, for future plans.
- Warns when a group bills more increments than planned.

### Project

- `pnpm run bench` replays planners against recorded or synthetic runs, with a regression test.
- CI covers lint, type-check, tests, bundle freshness, actionlint, CodeQL, dependency review, and
  OpenSSF Scorecard. A self-test workflow runs both actions end to end.
