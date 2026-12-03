# Carpool

**Carpool your CI jobs.** Carpool packs short units of CI work, such as test suites, workspaces, or
shards, onto shared runners so you pay for fewer billed minutes, without making your slowest job
any slower.

[![CI](https://github.com/judeallred/carpool-action/actions/workflows/ci.yml/badge.svg)](https://github.com/judeallred/carpool-action/actions/workflows/ci.yml)
[![Self-test](https://github.com/judeallred/carpool-action/actions/workflows/self-test.yml/badge.svg)](https://github.com/judeallred/carpool-action/actions/workflows/self-test.yml)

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

1. **`carpool-action/plan`** resolves the list of units, reads how long each took in recent runs,
   packs them into groups, and outputs a matrix.
2. **`carpool-action/run`** runs one group's units one after another, records each unit's time,
   and uploads the timings as a small artifact. The next plan reads them.

Because timings come from real runs, the plan adapts as suites are added, removed, or get faster or
slower. A unit with no history yet is planned from an optional seed file or a default estimate, and
gets real timings after its first run.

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
        uses: judeallred/carpool-action/plan@v1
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

Pin to a full commit SHA rather than a tag for supply-chain safety, and let Dependabot update it.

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
| `history-branches`    | the default branch           | Branches to read history from.                                                                      |
| `history-runs`        | `5`                          | How many recent runs to read.                                                                       |
| `token`               | `github.token`               | Needs `actions: read`.                                                                              |
| `granularity-seconds` | `60`                         | Billing increment.                                                                                  |
| `overhead-seconds`    | `20`                         | Fixed setup time per job.                                                                           |
| `headroom-seconds`    | `10`                         | Margin kept below each billing boundary.                                                            |
| `max-group-seconds`   | `0` (the longest unit alone) | Cap on a group's duration, setup included.                                                          |
| `max-groups`          | `0` (no limit)               | Cap on the number of groups.                                                                        |
| `percentile`          | `75`                         | Which percentile of recorded times to plan with.                                                    |
| `default-seconds`     | `90`                         | Estimate for a unit with no history or seed.                                                        |

Outputs: `matrix`, `group-count`, `billed-increments`, `baseline-billed-increments`, `units`, and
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

- **`overhead-seconds`** is the biggest lever on accuracy. Measure it as a job's total time minus
  its units' time.
- **`granularity-seconds`** is `60` for GitHub-hosted runners and most third-party runners. Check
  your provider.
- **`max-group-seconds`** defaults to the longest single unit plus setup, so carpooling never
  lengthens your slowest job. Raise it to save more at the cost of wall time; lower it for faster
  feedback.
- **`headroom-seconds`** keeps groups away from minute boundaries so normal variance does not tip
  one into an extra billed minute.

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
