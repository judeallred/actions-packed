# Contributing

Thanks for helping. Issues and pull requests are welcome. Everyone taking part is expected to follow
the [code of conduct](CODE_OF_CONDUCT.md).

For anything larger than a small fix, open an issue first so we can agree on the approach. Planned
work and the project's direction live in Beads (`.beads/`): run `bd ready` to see what is unblocked,
or read `.beads/issues.jsonl` on GitHub.

## Setup

You need Node.js 24 and pnpm (the version is pinned in `package.json`).

```sh
pnpm install
pnpm run check   # lint, type-check, test, and build: everything CI runs
```

## Layout

| Path                                         | What it is                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------- |
| `src/pack.ts`                                | The packing algorithm. Pure, deterministic, and the heart of the project.       |
| `src/timings.ts`                             | Timing records, percentiles, and estimate resolution.                           |
| `src/history.ts`                             | Reads timing records from earlier runs through a narrow client interface.       |
| `src/units.ts`                               | Unit discovery and name validation.                                             |
| `src/plan.ts`, `src/run.ts`, `src/report.ts` | Mode logic, kept separate from the `*-step.ts` entry points so it is testable.  |
| `src/process.ts`                             | Runs a unit in its own process group so the time budget can stop it as a whole. |
| `src/main.ts`                                | The entry point. Dispatches on the `mode` input.                                |
| `action.yml`, `dist/`                        | The action and its committed bundle, one for every mode.                        |
| `test/`                                      | Vitest tests, including randomized invariant checks of the packer.              |

## Pull requests

- Run `pnpm run build` and commit `dist`. CI checks they match the source.
- Add or update tests with every behavior change. Changes to `src/pack.ts` should keep the
  randomized invariant test passing.
- Record user-facing changes in `CHANGELOG.md`.
- Planned work lives in Beads (`.beads/`); `bd ready` lists what is unblocked.

## Changing the planner

Planner changes are judged by replay, not by intuition. `pnpm run bench` plans each recorded run from
the runs before it and bills the plan against what actually happened. Without arguments it replays
deterministic synthetic runs; pass a JSON file of your own runs (`[{ "id", "units": { name: seconds },
"overhead" }]`, oldest first) to replay those. `test/bench.test.ts` runs the same replay across
several seeds and fails if the planner does worse than the previous one or drifts far from the
oracle. Include the bench output before and after in your pull request.

## Versioning

Actions Packed follows [Semantic Versioning](https://semver.org/). The public API is the action's
inputs, outputs, and the matrix entry shape, plus the timing artifact format that plan mode reads back.

- A change that breaks a workflow that pins a major version such as `@v2` needs a new major version.
- New inputs and outputs with backward-compatible defaults are minor versions.
- Planner improvements that change which groups are chosen, without changing the API, are minor
  versions, because layouts are expected to change as history changes anyway.
- The timing record keeps `version: 1` while changes are additive; plan mode must keep reading records
  written by every release of the current major version. Older releases of the same major version
  read newer records too, when a plan step is pinned behind its run steps, so new fields must be
  optional and a unit's `outcome` stays `success` or `failure`: 3.0.0 rejects a record with any
  other outcome.

## Releasing

1. Move the `Unreleased` entries in `CHANGELOG.md` under the new version and date, and set
   `version` in `package.json`.
2. Run `pnpm run check`, commit, and push to `main`. Wait for CI and the self-test to pass.
3. Tag the release commit with a signed tag and push it:
   `git tag -s vX.Y.Z -m vX.Y.Z && git push origin vX.Y.Z`.
4. Draft a GitHub release from the tag, with the changelog entry as notes. Tick **Publish this
   Action to the GitHub Marketplace** (categories: Continuous integration, Utilities), and publish.
5. The release workflow moves the major tag (`vX`) to the new release.
