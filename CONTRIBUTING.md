# Contributing

Thanks for helping. Issues and pull requests are welcome.

## Setup

You need Node.js 24 and pnpm (the version is pinned in `package.json`).

```sh
pnpm install
pnpm run check   # lint, type-check, test, and build: everything CI runs
```

## Layout

| Path                        | What it is                                                                       |
| --------------------------- | -------------------------------------------------------------------------------- |
| `src/pack.ts`               | The packing algorithm. Pure, deterministic, and the heart of the project.        |
| `src/timings.ts`            | Timing records, percentiles, and estimate resolution.                            |
| `src/history.ts`            | Reads timing records from earlier runs through a narrow client interface.        |
| `src/units.ts`              | Unit discovery and name validation.                                              |
| `src/plan.ts`, `src/run.ts` | Action logic, kept separate from the `*-main.ts` entry points so it is testable. |
| `plan/`, `run/`             | The two actions: `action.yml` and the committed `dist/` bundle.                  |
| `test/`                     | Vitest tests, including randomized invariant checks of the packer.               |

## Pull requests

- Run `pnpm run build` and commit `plan/dist` and `run/dist`. CI checks they match the source.
- Add or update tests with every behavior change. Changes to `src/pack.ts` should keep the
  randomized invariant test passing.
- Record user-facing changes in `CHANGELOG.md`.
- Planned work lives in Beads (`.beads/`); `bd ready` lists what is unblocked.

## Releasing

Publish a GitHub release tagged `vX.Y.Z`. The release workflow moves the `vX` tag to it.
