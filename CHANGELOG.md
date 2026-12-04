# Changelog

All notable changes are recorded here. The project follows [Semantic Versioning](https://semver.org/).

## Unreleased

### Changed

- The planner minimizes expected billed increments under a fitted noise model (a typical time and
  spread per unit, plus a run-wide speed factor) instead of planning from a 75th-percentile point
  estimate with fixed headroom. In replays of real CI runs it bills less and comes within about 7%
  of a planner that knows each run's timings in advance.
- Setup time per job is learned from the jobs API once three jobs have been measured;
  `overhead-seconds` is the fallback.
- History is read from the run's own branch as well as the default branch by default.
- Artifacts are downloaded concurrently across runs.
- `headroom-seconds` defaults to `0`.

### Added

- `plan-for-slow-runs` input, and `expected-billed-increments` and `overhead-seconds` outputs.
- `pnpm run bench`: replays planners against recorded or synthetic runs, with a regression test.

### Removed

- The `percentile` input.

### Added

- `plan` action: resolves units from a list or `package.json` scripts, reads timing history from
  earlier runs, and packs units into groups that minimize billed increments under a duration cap.
- `run` action: runs a group's units one after another, keeps going after a failure, records
  timings as an artifact, and warns when a group bills more than planned.
