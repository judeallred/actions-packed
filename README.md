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
        uses: judeallred/actions-packed@v3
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
      - uses: judeallred/actions-packed@v3
        with:
          mode: run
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
  uses: judeallred/actions-packed@v3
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

`@v3` follows the latest 3.x release. Pin a full commit SHA instead if you want to review every
update, and let Dependabot propose them. If your organization allows only listed actions, see
[Organizations that allow only listed actions](#organizations-that-allow-only-listed-actions).

## How it works

Actions Packed is one action with modes that share a timing history:

1. **`mode: plan`** (the default) resolves the list of units, reads how long each took in recent
   runs, packs them into groups, and outputs a matrix.
2. **`mode: run`** runs one group's units one after another, records each unit's time, and uploads
   the timings as a small artifact. The next plan reads them.
3. **`mode: report`** (optional) reads the timings every attempt of the current run uploaded, and
   names the units that failed and then passed on a re-run. See [Find flaky units](#find-flaky-units).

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
> At this workflow's pace (612 runs in the last 30 days, about 551 of which ran this pool: 18 of the
> last 20 checked did), that is about **11,680 billed minutes a month**, about $93.44.

The comparison uses the same unit times and setup per job, so it measures packing, not a lucky
fast run. The monthly projection counts only the runs that ran this pool: a run can skip the
pool's jobs behind an `if:`, be cancelled before they start, or fail before them. The plan
estimates that share from the recent runs it checks for timings, at least 20 where there are that
many, leaving out runs from before the pool's first recorded timings. Packed jobs are billed from their real durations in the jobs API. Set
`price-per-minute` to see money as well as minutes. Each run job's summary also says what its own
group saved, and the plan outputs the figures (`saved-increments`, `saved-share`,
`projected-monthly-saved-increments`, `pool-runs-last-30-days`, and more) for a pull request
comment or a badge.

## Inputs

Inputs for every mode:

| Input                 | Default   | Description                                                                                 |
| --------------------- | --------- | ------------------------------------------------------------------------------------------- |
| `mode`                | `plan`    | `plan`, `run`, or `report`.                                                                 |
| `units`               |           | Plan: units to pack. Run: required, usually `matrix.units`.                                 |
| `pool`                | `default` | Separates this pool's timings from others in the workflow. Use the same in every mode.      |
| `granularity-seconds` | `60`      | Billing increment. Use the same in plan and run.                                            |
| `overhead-seconds`    | `20`      | Setup time per job, used until three jobs have been measured. Use the same in plan and run. |

### `mode: plan`

| Input                | Default                      | Description                                                                                         |
| -------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------- |
| `package-json`       |                              | A `package.json` whose scripts define units.                                                        |
| `script-prefix`      |                              | With `package-json`: each script starting with this prefix is a unit named by the rest of its name. |
| `exclude`            |                              | Names or `*` globs to leave out. A glob also leaves out units added later.                          |
| `seed-file`          |                              | JSON of `{ "unit": seconds }` for units with no history.                                            |
| `history`            | `true`                       | Read timings from earlier runs.                                                                     |
| `history-workflow`   | the current workflow         | Workflow file to read history from.                                                                 |
| `history-branches`   | default and current branch   | Branches to read history from.                                                                      |
| `history-runs`       | `5`                          | How many recent runs to read.                                                                       |
| `token`              | `github.token`               | Needs `actions: read`.                                                                              |
| `headroom-seconds`   | `0`                          | Extra seconds added to every group. The noise model makes this rarely needed.                       |
| `max-group-seconds`  | `0` (the slowest unit alone) | Cap on a group's typical duration, setup included.                                                  |
| `max-groups`         | `0` (no limit)               | Cap on the number of groups.                                                                        |
| `plan-for-slow-runs` | `false`                      | Also plan for whole runs running slow.                                                              |
| `price-per-minute`   | `0`                          | Price of a billed minute, to show savings in money.                                                 |
| `default-seconds`    | `90`                         | Estimate for a unit with no history or seed.                                                        |

Outputs: `matrix`, `group-count`, `billed-increments` (typical run),
`expected-billed-increments`, `baseline-billed-increments`, `overhead-seconds`, `units`,
`units-without-history`, and `excluded-units`. Each matrix entry has `group`, `name`, `units`, and
`estimate`.

`exclude` matches names when the plan runs, so a glob such as `shard:*` also leaves out a unit added
later, such as a new `shard:c`. Nothing else runs that unit, and nothing fails. The plan summary and
the `excluded-units` output list every unit `exclude` left out, and the plan warns about a pattern
that matches no unit, such as one left behind by a renamed unit. Name units exactly when a new unit
must never be left out silently.

### `mode: run`

| Input                 | Default    | Description                                                                                |
| --------------------- | ---------- | ------------------------------------------------------------------------------------------ |
| `command`             | required   | Run once per unit. `{unit}` becomes the unit name, also exported as `ACTIONS_PACKED_UNIT`. |
| `group`               | job name   | Usually `matrix.group`. Names the timing artifact.                                         |
| `shell`               | `bash`     | `bash` (with `pipefail`) or `sh`.                                                          |
| `working-directory`   |            | Where commands run.                                                                        |
| `fail-fast`           | `false`    | Stop at the first failure instead of running the rest.                                     |
| `upload-timings`      | `true`     | Upload timings for future plans.                                                           |
| `retention-days`      | `7`        | How long to keep the timing artifact.                                                      |
| `planned-seconds`     | `0`        | Usually `matrix.estimate`; enables a warning when the group bills more than planned.       |
| `time-budget-seconds` | `0` (none) | Seconds the group may spend running units. See [Timeouts](#timeouts-and-the-time-budget).  |

Outputs: `failed`, `skipped`, and `total-seconds`. A failed unit does not stop the rest by default.
Each failure gets an error annotation as soon as the unit fails, and the job fails at the end.

### `mode: report`

| Input        | Default        | Description                                                                                 |
| ------------ | -------------- | ------------------------------------------------------------------------------------------- |
| `group-jobs` |                | Names or `*` globs of the packed jobs, **one per line**, to list ones that left no timings. |
| `token`      | `github.token` | Needs `actions: read`, and `checks: read` with `group-jobs`.                                |

Outputs: `flaky-units`, `failed-units`, `jobs-without-timings`, and `group-jobs-matched`.

## Timeouts and the time budget

A packed job's `timeout-minutes` covers the whole group, not each unit: setup, every unit, and the
timing upload. When the runner kills a job for its timeout, run mode writes no summary and uploads
no timing artifact. Units that had already failed keep their annotations, because each failure is
annotated as it happens, but nothing names the unit that was running. GitHub reports such a job as
`cancelled`, not `failure`.

A group is planned to run about as long as the slowest unit does alone, so a unit that runs
several times its usual length, for example while its tests wait out their own timeouts, can push
the group past a `timeout-minutes` that the unit alone would have stayed under. Give packed jobs
room: a `timeout-minutes` of about twice the slowest unit's usual time plus setup is a reasonable
start.

`time-budget-seconds` turns that kill into an ordinary failure report. The budget counts from the
first unit's start. When it runs out, run mode stops the running unit, together with every process
it started, such as a test runner's workers: SIGTERM to the unit's process group, then SIGKILL 5
seconds later. That unit fails and is marked out of time, the units after it are skipped, and the
step writes its annotations, summary, timing artifact, and outputs as usual before failing. A unit
is not started with less than a second of the budget left; it is skipped instead. The timing
record lists skipped units, so report mode does not count them as passed. Set the budget to the
job's `timeout-minutes` less its setup time and a minute to spare for the upload:

```yaml
test:
  timeout-minutes: 15
  steps:
    # ...checkout and install take about 2 minutes...
    - uses: judeallred/actions-packed@v3
      with:
        mode: run
        time-budget-seconds: 720 # 15 minutes, less 2 of setup and 1 to report
        # ...the other run inputs...
```

A process that moves itself into a new session or process group, such as a daemon, escapes the
stop. When the unit's processes cannot be confirmed gone a few seconds after SIGKILL, run mode
warns and reports anyway rather than waiting for the job's timeout. The budget can be at most
2147483 seconds, about 24 days, the longest a timer can hold.

Running each unit in its own process group means the signals the runner sends when the job is
cancelled reach run mode, not the unit. Run mode passes them on, stops the unit, and then ends as
the signal would have ended it, without recording, annotating, or uploading anything, so a
cancellation is never reported as a failure. On Windows, the unit's process tree is stopped with
`taskkill` on timeout, and cancellation is left to the runner.

The plan does not suggest a `timeout-minutes` per group. A matrix entry's keys become part of the
default job name, so adding one would rename existing jobs.

## Find flaky units

A unit that fails and then passes when the run is re-run is flaky. In a packed matrix that is hard
to see from the job list: a job's name may not show every unit, and "Re-run all jobs" plans again,
so the unit may land in a differently named group. Report mode reads the timings that every
attempt of the current run uploaded and matches units by name, never by group or job:

- **`flaky-units`**: units that failed on an earlier attempt and passed on a later one.
- **`failed-units`**: units that failed on the latest attempt that recorded them, or that the time
  budget or `fail-fast` skipped there. After "Re-run failed jobs", a unit whose group passed the
  first time keeps that result.

The job summary tables both, with a link to the job each failure ran in, and each flaky unit gets a
warning annotation. Run it in a final job:

```yaml
jobs:
  # plan: ...
  # test: ...
  report:
    needs: test
    if: ${{ !cancelled() }}
    runs-on: ubuntu-latest
    permissions:
      actions: read # reads this run's timings and jobs
      checks: read # tells a job that timed out from one that was cancelled
    steps:
      - id: report
        uses: judeallred/actions-packed@v3
        with:
          mode: report
          group-jobs: | # the packed jobs' names, one pattern per line
            test *
```

It needs no checkout. Use the same `pool` as the plan and run steps.

A job killed by its `timeout-minutes` uploads no timings, so its units are unknown. With
`group-jobs` set, report mode also lists packed jobs, in any attempt, that failed or timed out
without a timing artifact. Each line of `group-jobs` is one pattern, because job names hold spaces
and commas: a matrix job without a `name:` is called something like `test (01, a + b, a b, 120)`,
which `test (*)` matches. In a reusable workflow, each job's name starts with the calling job's
name and `/`, such as `ci / test 01`, so the pattern must match that too. The
`group-jobs-matched` output counts the jobs the patterns matched, and report mode warns when they
match none.

A job that hit its timeout ends `cancelled`, not `failure`, and so do jobs cancelled for other
reasons: a run cancelled by hand or by workflow-level `concurrency`, a job replaced through
job-level `concurrency`, and the other jobs of a matrix whose `fail-fast` stopped it. Report mode
tells them apart by GitHub's annotation on a job that exceeded its maximum execution time, which
it reads from the job's check run with `checks: read`. Without that permission, it lists every
cancelled packed job as "cancelled: timeout or run cancelled", and warns once.

A job is matched to its timings by runner name. On self-hosted runners, which run many jobs, a link
can point to the attempt instead of the job, and when a persistent runner ran two packed jobs in
one attempt, one job's record can hide that the other uploaded none.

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
`startup_failure`. Ask an owner to allow `judeallred/actions-packed@*`; every mode is the same
action, so that one entry covers them. Or vendor it: copy `action.yml`, `dist/`, and `LICENSE` into
your repository (for example under `.github/actions/actions-packed/`) and reference it by path. Make
sure your `.gitignore` does not exclude its `dist/` directory.

## Benchmark

`pnpm run bench` replays planners against recorded runs: each run is planned from the runs before
it and billed against what actually happened. With no arguments it uses deterministic synthetic
runs; pass a JSON file of your own runs to replay those. `test/bench.test.ts` runs the same replay
as a regression gate, so a planner change must not do worse than the previous planner or drift far
from the oracle.

## Security

Unit names reach a shell command, so both modes accept only names made of letters, digits, and
`. _ : @ / + = -`, starting with a letter or digit. Anything else fails the plan before it runs.
History and report mode are read-only, need only `actions: read`, and every failure to read them
degrades to a warning rather than failing your build. See [SECURITY.md](SECURITY.md).

## Project direction

Goals, plans, and open work are tracked with [Beads](https://github.com/gastownhall/beads) in
[`.beads/`](.beads). Run `bd ready` to see what is unblocked, or read
[`.beads/issues.jsonl`](.beads/issues.jsonl) on GitHub.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). `pnpm run check` runs everything CI runs.

## License

[MIT](LICENSE)
