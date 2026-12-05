# Actions Carpool

[![CI](https://github.com/judeallred/carpool-action/actions/workflows/ci.yml/badge.svg)](https://github.com/judeallred/carpool-action/actions/workflows/ci.yml)
[![Self-test](https://github.com/judeallred/carpool-action/actions/workflows/self-test.yml/badge.svg)](https://github.com/judeallred/carpool-action/actions/workflows/self-test.yml)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/judeallred/carpool-action/badge)](https://securityscorecards.dev/viewer/?uri=github.com/judeallred/carpool-action)

We have more CI than ever. That's amazing!

Actions bill by the minute, so your 61-second jobs cost you 97% more than they need to. Got a bunch
of 90-second jobs? Each one costs 33% more than it needs to.

Carpool fixes this automatically. It collects statistics on your runs and packs your CI work
together so that each job ends closer to the minute mark, and your run as a whole finishes no slower
than it would have.

Free money. Drop-in victory. Let's carpool.

## Why

Most CI providers bill each job rounded **up** to a whole minute, and every job pays a fixed setup
cost (checkout, install, cache restore) before it does any work. A matrix of short jobs therefore
pays for a lot of time nobody used:

| Layout                 | Jobs | Each job                   | Billed            |
| ---------------------- | ---- | -------------------------- | ----------------- |
| One 70 s suite per job | 2    | 20 s setup + 70 s = 90 s   | 2 + 2 = **4 min** |
| Both suites in one job | 1    | 20 s setup + 140 s = 160 s | **3 min**         |

Test-splitting tools balance work across a fixed number of shards so they finish at the same time.
That optimizes wall time, not the bill: they will happily produce two 90-second jobs. Carpool
minimizes the billed total instead, accounting for rounding and per-job setup, and caps how long any
group may run so the pull request does not wait longer.

## How it works

Carpool is two actions that share a timing history:

1. **`judeallred/carpool-action`** (the plan action) resolves the list of units, reads how long each took in recent runs,
   packs them into groups, and outputs a matrix.
2. **`judeallred/carpool-action/run`** runs one group's units one after another, records each unit's time,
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
default unit plus setup, so the first run carpools little or nothing. That is deliberately safe.
The plan reads the run's own branch as well as the default branch, so the next run on a pull
request already plans from real timings. A `seed-file` gives the first run a better start.

## Usage

```yaml
jobs:
  plan:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      actions: read # to read timings from earlier runs
    outputs:
      matrix: ${{ steps.plan.outputs.matrix }}
    steps:
      - uses: actions/checkout@v7
      - id: plan
        uses: judeallred/carpool-action@v1
        with:
          package-json: package.json
          script-prefix: "test:integration:" # each such script is a unit
          exclude: "snapshot-*"

  test:
    needs: plan
    name: test (${{ matrix.name }})
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix: ${{ fromJSON(needs.plan.outputs.matrix) }}
    steps:
      - uses: actions/checkout@v7
      # ...install dependencies...
      - uses: judeallred/carpool-action/run@v1
        with:
          group: ${{ matrix.group }}
          units: ${{ matrix.units }}
          planned-seconds: ${{ matrix.estimate }}
          command: pnpm run test:integration:{unit}
```

If a branch protection rule requires specific job names, require an aggregating job that `needs`
the matrix instead, because group names change as the plan adapts.

`@v1` follows the latest 1.x release. Pin a full commit SHA instead if you want to review every
update, and let Dependabot propose them.

## See what it saves you

Every plan's job summary leads with the savings Carpool has actually measured in recent runs. For
example:

> ## 🚗 Carpool saved 106 billed minutes over the last 5 runs (31%)
>
> Those runs billed 235 billed minutes. One job per unit would have billed 341 billed minutes.
>
> At this workflow's pace (612 runs in the last 30 days), that is about **12,973 billed minutes a
> month**, about $103.78.

The comparison uses the same unit times and setup per job, so it measures packing, not a lucky
fast run. Carpooled jobs are billed from their real durations in the jobs API. Set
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
| `pool`                | `default`                    | Separates this carpool's timings from others in the workflow. Must match `run`.                     |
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

| Input                 | Default   | Description                                                                          |
| --------------------- | --------- | ------------------------------------------------------------------------------------ |
| `units`               | required  | Usually `matrix.units`.                                                              |
| `command`             | required  | Run once per unit. `{unit}` becomes the unit name, also exported as `CARPOOL_UNIT`.  |
| `group`               | job name  | Usually `matrix.group`. Names the timing artifact.                                   |
| `pool`                | `default` | Must match `plan`.                                                                   |
| `shell`               | `bash`    | `bash` (with `pipefail`) or `sh`.                                                    |
| `working-directory`   |           | Where commands run.                                                                  |
| `fail-fast`           | `false`   | Stop at the first failure instead of running the rest.                               |
| `upload-timings`      | `true`    | Upload timings for future plans.                                                     |
| `retention-days`      | `7`       | How long to keep the timing artifact.                                                |
| `planned-seconds`     | `0`       | Usually `matrix.estimate`; enables a warning when the group bills more than planned. |
| `overhead-seconds`    | `20`      | Same as `plan`.                                                                      |
| `granularity-seconds` | `60`      | Same as `plan`.                                                                      |

Outputs: `failed` and `total-seconds`. A failed unit does not stop the rest by default; the job
fails at the end with an error annotation naming every unit that failed.

## Tuning

- **Setup time** matters as much as packing, and is learned automatically. Set `overhead-seconds`
  close to reality anyway, because it is used until three jobs have been measured.
- **`granularity-seconds`** is `60` for GitHub-hosted runners and most third-party runners. Check
  your provider.
- **`max-group-seconds`** defaults to the slowest unit's typical time plus setup, so carpooling
  does not lengthen your slowest job in a typical run. In an unusually slow run, a packed group can
  run longer than the slowest unit alone. Raise the cap to save more at the cost of wall time;
  lower it for faster feedback.

## Organizations that allow only listed actions

If your organization restricts third-party actions, a workflow that references Carpool fails with
`startup_failure`. Ask an owner to allow `judeallred/carpool-action@*`, or vendor the actions: copy
`action.yml`, `dist/`, `run/`, and `LICENSE` into your repository (for example under `.github/actions/carpool/`)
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
