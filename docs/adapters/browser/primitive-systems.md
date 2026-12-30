# Primitive Systems

**Mode**: 🌐 Public · **Domain**: `primitivesystems.dev`

Check whether a TypeScript background job fits, then estimate its cost before you deploy a worker. Both commands read the public MCP endpoint without a browser, account or project key. They can't submit jobs or reserve credit.

## Check a report worker

```bash
opencli primitive-systems limits -f json
```

Check `runtime`, `internet` and `native_dependencies` first. If the report needs an external database and `internet` is false, fetch a bounded input in your app or use a worker with network access. Compare that input with `input_bytes`, the JSON return value with `output_bytes` and a separate file with `artifact_bytes`.

`timeout_seconds` applies to each attempt. `max_attempts` counts the first launch too. `project_concurrency` and `project_backlog` are ceilings for active attempts and unfinished runs, respectively. Running jobs count toward the backlog. These figures say nothing about currently available slots.

## Estimate a batch with retries

Suppose 270 reports finish in 600 seconds each and 30 take an extra 20-second retry. Use the same timeout and launch cap for both groups.

```bash
opencli primitive-systems estimate 600 --job-timeout 600 --max-attempts 2 --runs 270
opencli primitive-systems estimate 600,20 --job-timeout 600 --max-attempts 2 --runs 30
```

| Argument | Meaning |
| --- | --- |
| `seconds` | Comma-separated elapsed seconds per attempt in one run, including launch time. Each value must be a positive integer up to the configured timeout plus 60 seconds. |
| `--job-timeout` | Configured seconds per attempt, 1–3600. |
| `--max-attempts` | Configured launch cap, 1–3. Include retries the job allows even if they never occur. |
| `--runs` | Number of runs with the same attempt durations, 1–1000000. Defaults to 1. |

Add `total_usd_before_credits_and_tax` from each group. With a 60-second minimum per launch, the retry group has 660 `billed_seconds_per_run`. At $0.0001 per second the estimates are $16.20 and $1.98, or **$18.18** in total.

`charge_usd_per_run` reflects the supplied durations. `hold_usd_per_run` is the balance required to start one run under the configured policy. In this example both groups require $0.132 per submission. Keep that hold separate from the estimated charge.

The estimator sends only numeric workload parameters to `https://primitivesystems.dev/mcp`. Use hypothetical durations and counts. It never reads a project, code or job payload.
