# Actions Packed

[![CI](https://github.com/judeallred/actions-packed/actions/workflows/ci.yml/badge.svg)](https://github.com/judeallred/actions-packed/actions/workflows/ci.yml)
[![Self-test](https://github.com/judeallred/actions-packed/actions/workflows/self-test.yml/badge.svg)](https://github.com/judeallred/actions-packed/actions/workflows/self-test.yml)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/judeallred/actions-packed/badge)](https://securityscorecards.dev/viewer/?uri=github.com/judeallred/actions-packed)

**Your GitHub Actions, packed.**

## What packing means

GitHub Actions, and most runner providers, bill every job rounded **up** to a whole minute, and
every job spends its first stretch on setup: checkout, install, cache restore. A 61-second job bills
two minutes, 97% more than the work needed. A 90-second job bills two minutes, 33% more. Spread a
test suite across a matrix of short jobs and a large share of the bill pays for time nobody used.

Packing puts several short pieces of work on one runner, one after another, so they share a single
setup and the job ends close to a minute mark instead of just past one:

| Layout                 | Jobs | Each job                   | Billed            |
| ---------------------- | ---- | -------------------------- | ----------------- |
| One 70 s suite per job | 2    | 20 s setup + 70 s = 90 s   | 2 + 2 = **4 min** |
| Both suites in one job | 1    | 20 s setup + 140 s = 160 s | **3 min**         |

Doing that by hand works for a week. Then suites are added, removed, get faster or slower, and the
groups drift past minute marks or quietly drop a suite. Actions Packed does it automatically: it
learns how long each piece of work takes from your recent runs and repacks the matrix on every run,
choosing the layout that bills the fewest minutes while finishing no later than your slowest job
would have on its own.

It is not a test splitter. Splitters balance work across a fixed number of shards so they finish
together, which optimizes wall time and will happily produce two 90-second jobs. Actions Packed
minimizes the billed total, accounting for rounding and per-job setup, and caps how long any group
may run so your pull request does not wait longer.

## Quick start

You need a matrix of short jobs that each run one piece of work, such as a test suite, a package,
or a shard. Actions Packed calls each piece a **unit**.

### 1. Name your units

The easiest way is `package.json` scripts that share a prefix: `test:integration:offer`,
`test:integration:vault`, and so on each become a unit (`offer`, `vault`). New scripts are picked
up automatically. Anything else works too; see [Units that are not npm scripts](#units-that-are-not-npm-scripts).

### 2. Add a plan job and turn your matrix job into a packed job

Copy this into your workflow and change the three marked lines:

```yaml
jobs:
  plan:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      actions: read # reads timings from earlier runs
    outputs:
      matrix: ${{ steps.plan.outputs.matrix }}
    steps:
      - uses: actions/checkout@v7
      - id: plan
        uses: judeallred/actions-packed@v2
        with:
          package-json: package.json # 1. where your scripts live
          script-prefix: "test:integration:" # 2. the prefix your unit scripts share

  test:
    needs: plan
    name: test ${{ matrix.group }}
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix: ${{ fromJSON(needs.plan.outputs.matrix) }}
    steps:
      - uses: actions/checkout@v7
      # ...set up and install dependencies, as your job does today...
      - uses: judeallred/actions-packed/run@v2
        with:
          group: ${{ matrix.group }}
          units: ${{ matrix.units }}
          planned-seconds: ${{ matrix.estimate }}
          command: npm run test:integration:{unit} # 3. how to run one unit
```

### 3. Push, and run it twice

The first run has no history, so every unit runs alone, exactly as fast as before. From the next run
on, Actions Packed packs units using their real timings, and the plan job's summary leads with the billed
minutes it saved. Add `price-per-minute: "0.008"` (your runner's price) to the plan step to see
money as well.

That is the whole setup. Setup time per job, each unit's speed, and how much runs vary are all
learned from history.

### Units that are not npm scripts

List them yourself, and use any command:

```yaml
- id: plan
  uses: judeallred/actions-packed@v2
  with:
    units: |
      api
      worker
      web
# ...and in the run step:
#   command: make test-{unit}
```

### If branch protection requires job names

Group names change as the plan adapts, so require one job that checks the whole matrix instead.
Add it under `jobs:`, next to `plan` and `test`, and require `tests-passed`:

```yaml
jobs:
  # plan: ...
  # test: ...
  tests-passed:
    needs: test
    if: always()
    runs-on: ubuntu-latest
    steps:
      - run: test "${{ needs.test.result }}" = success
```

### Pinning

`@v2` follows the latest 2.x release. Pin a full commit SHA instead if you want to review every
update, and let Dependabot propose them. If your organization allows only listed actions, see
[Organizations that allow only listed actions](#organizations-that-allow-only-listed-actions).

## How it works

Actions Packed is two actions that share a timing history:

1. **`judeallred/actions-packed`** (the plan action) resolves the list of units, reads how long each took in recent runs,
   packs them into groups, and outputs a matrix.
2. **`judeallred/actions-packed/run`** runs one group's units one after another, records each unit's time,
   and uploads the timings as a small artifact. The next plan reads them.

Because timings come from real runs, the plan adapts as suites are added, removed, or get faster or
slower.

### Planning for noise

CI run times are noisy: the same suite can take 46 s in one run and 120 s in the next, and a busy
runner fleet slows every job at once. A plan built from single estimates packs groups right up to a
billing boundary, and noise then tips them over it. So the planner fits a small noise model from
history and minimizes the **expected** number of billed minutes:

- Each unit gets a **typical time** and a **spread**. Units that vary more get wider spreads, and a
  unit with few samples leans on a default spread, so one lucky run cannot convince the planner it
  never varies.
- Each run gets a **run-wide speed factor**, so a slowdown shared by every unit is not mistaken for
  each unit being noisy. By default it is reported but not planned for; `plan-for-slow-runs: true`
  plans for it too.
- **Setup time** per job is learned from the jobs API: job duration minus the time spent in units.
  `overhead-seconds` is only the fallback until three jobs have been measured.

The search starts from best-fit layouts at many capacities and improves each with moves and swaps
between groups, so it does no worse than one unit per job and, in replays of real CI runs, comes
within about 7% of a planner that knows each run's timings in advance.

### Cold start

With no history, every unit gets `default-seconds` and a wide spread, and the automatic cap is one
default unit plus setup, so the first run packs little or nothing. That is deliberately safe.
The plan reads the run's own branch as well as the default branch, so the next run on a pull
request already plans from real timings. A `seed-file` gives the first run a better start.

## See what it saves you

Every plan's job summary leads with the savings Actions Packed has actually measured in recent runs. For
example:

> ## 📦 Actions Packed saved 106 billed minutes over the last 5 runs (31%)
>
> Those runs billed 235 minutes; one job per unit would have billed 341.
>
> At this workflow's pace (612 runs in the last 30 days), that is about **12,973 billed minutes a
> month**, about $103.78.

The comparison uses the same unit times and setup per job, so it measures packing, not a lucky
fast run. Packed jobs are billed from their real durations in the jobs API. Set
`price-per-minute` to see money as well as minutes. Each run job's summary also says what its own
group saved, and the plan outputs the figures (`saved-increments`, `saved-share`,
`projected-monthly-saved-increments`, and more) for a pull request comment or a badge.

## Inputs

### `plan`

| Input                 | Default                      | Description                                                                                         |
| --------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------- |
| `units`               |                              | Units, separated by spaces, commas, or newlines.                                                    |
| `package-json`        |                              | A `package.json` whose scripts define units.                                                        |
| `script-prefix`       |                              | With `package-json`: each script starting with this prefix is a unit named by the rest of its name. |
| `exclude`             |                              | Names or `*` globs to leave out.                                                                    |
| `seed-file`           |                              | JSON of `{ "unit": seconds }` for units with no history.                                            |
| `pool`                | `default`                    | Separates this pool's timings from others in the workflow. Must match `run`.                        |
| `history`             | `true`                       | Read timings from earlier runs.                                                                     |
| `history-workflow`    | the current workflow         | Workflow file to read history from.                                                                 |
| `history-branches`    | default and current branch   | Branches to read history from.                                                                      |
| `history-runs`        | `5`                          | How many recent runs to read.                                                                       |
| `token`               | `github.token`               | Needs `actions: read`.                                                                              |
| `granularity-seconds` | `60`                         | Billing increment.                                                                                  |
| `overhead-seconds`    | `20`                         | Setup time per job, used until three jobs have been measured.                                       |
| `headroom-seconds`    | `0`                          | Extra seconds added to every group. The noise model makes this rarely needed.                       |
| `max-group-seconds`   | `0` (the slowest unit alone) | Cap on a group's typical duration, setup included.                                                  |
| `max-groups`          | `0` (no limit)               | Cap on the number of groups.                                                                        |
| `plan-for-slow-runs`  | `false`                      | Also plan for whole runs running slow.                                                              |
| `price-per-minute`    | `0`                          | Price of a billed minute, to show savings in money.                                                 |
| `default-seconds`     | `90`                         | Estimate for a unit with no history or seed.                                                        |

Outputs: `matrix`, `group-count`, `billed-increments` (typical run),
`expected-billed-increments`, `baseline-billed-increments`, `overhead-seconds`, `units`, and
`units-without-history`. Each matrix entry has `group`, `name`, `units`, and `estimate`.

### `run`

| Input                 | Default   | Description                                                                                |
| --------------------- | --------- | ------------------------------------------------------------------------------------------ |
| `units`               | required  | Usually `matrix.units`.                                                                    |
| `command`             | required  | Run once per unit. `{unit}` becomes the unit name, also exported as `ACTIONS_PACKED_UNIT`. |
| `group`               | job name  | Usually `matrix.group`. Names the timing artifact.                                         |
| `pool`                | `default` | Must match `plan`.                                                                         |
| `shell`               | `bash`    | `bash` (with `pipefail`) or `sh`.                                                          |
| `working-directory`   |           | Where commands run.                                                                        |
| `fail-fast`           | `false`   | Stop at the first failure instead of running the rest.                                     |
| `upload-timings`      | `true`    | Upload timings for future plans.                                                           |
| `retention-days`      | `7`       | How long to keep the timing artifact.                                                      |
| `planned-seconds`     | `0`       | Usually `matrix.estimate`; enables a warning when the group bills more than planned.       |
| `overhead-seconds`    | `20`      | Same as `plan`.                                                                            |
| `granularity-seconds` | `60`      | Same as `plan`.                                                                            |

Outputs: `failed` and `total-seconds`. A failed unit does not stop the rest by default; the job
fails at the end with an error annotation naming every unit that failed.

## Tuning

- **Setup time** matters as much as packing, and is learned automatically. Set `overhead-seconds`
  close to reality anyway, because it is used until three jobs have been measured.
- **`granularity-seconds`** is `60` for GitHub-hosted runners and most third-party runners. Check
  your provider.
- **`max-group-seconds`** defaults to the slowest unit's typical time plus setup, so packing
  does not lengthen your slowest job in a typical run. In an unusually slow run, a packed group can
  run longer than the slowest unit alone. Raise the cap to save more at the cost of wall time;
  lower it for faster feedback.

## Organizations that allow only listed actions

If your organization restricts third-party actions, a workflow that references Actions Packed fails with
`startup_failure`. Ask an owner to allow `judeallred/actions-packed@*`, or vendor the actions: copy
`action.yml`, `dist/`, `run/`, and `LICENSE` into your repository (for example under `.github/actions/actions-packed/`)
and reference them by path. Make sure your `.gitignore` does not exclude their `dist/` directories.

## Benchmark

`pnpm run bench` replays planners against recorded runs: each run is planned from the runs before
it and billed against what actually happened. With no arguments it uses deterministic synthetic
runs; pass a JSON file of your own runs to replay those. `test/bench.test.ts` runs the same replay
as a regression gate, so a planner change must not do worse than the previous planner or drift far
from the oracle.

## Security

Unit names reach a shell command, so both actions accept only names made of letters, digits, and
`. _ : @ / + = -`, starting with a letter or digit. Anything else fails the plan before it runs.
History is read-only, needs only `actions: read`, and every history failure degrades to a warning
rather than failing your build. See [SECURITY.md](SECURITY.md).

## Project direction

Goals, plans, and open work are tracked with [Beads](https://github.com/gastownhall/beads) in
[`.beads/`](.beads). Run `bd ready` to see what is unblocked, or read
[`.beads/issues.jsonl`](.beads/issues.jsonl) on GitHub.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). `pnpm run check` runs everything CI runs.

## License

[MIT](LICENSE)
