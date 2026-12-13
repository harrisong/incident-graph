# Recorded experiments

These are **actual executions**, recorded on 2026-12-13. The repository contains **85 run reports: 48 grounded successes and 37 failures**, including one deliberately exhausted tool budget. No LLM results are claimed.

## Baseline results

The primary comparison uses all 12 templates and seeds `7,19,41`:

| Investigator | Runs | Exact cause | Evidence macro F1 | Recovery | Grounded success | Mean calls | Median / p95 diagnosis |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| [Fixture-aware rules](rules/summary.json) | 36 | 100% | 1.00 | 100% | 100% | 5 | 6.54 / 18.33 ms |
| [Observe-only control](observe/summary.json) | 36 | 8.33% | 0.00 | 8.33% | 0% | 1 | 1.77 / 4.52 ms |

The rules baseline is a hand-written classifier using known telemetry patterns. Its result validates fault generation, tools, scoring, and recovery plumbing; it does not demonstrate AI capability or generalization. The observe-only baseline calls metrics but submits no evidence and assumes health. It correctly labels the three healthy controls yet fails grounded success on all 36 runs.

Latency is measured Python investigator wall time, including diagnostic HTTP requests but excluding JVM startup, scenario construction, scoring, and recovery. These are single-host development measurements with normal background/container activity, not controlled throughput or model inference measurements. All baseline token counts are zero because no model is invoked.

## Additional validation runs

| Experiment | Runs | Outcome |
| --- | ---: | --- |
| [Container integration](container-validation/summary.json) | 12 | Rules baseline, seed 7: all grounded passes; PostgreSQL indexing and telemetry stack exercised |
| [Budget exhaustion](budget-exhaustion/summary.json) | 1 | `wal-corruption`, seed 7, rules agent with one tool call: incomplete diagnosis, zero scores, persisted `BudgetExceeded` |

The container batch predates the addition of the explicit `errored_runs` summary field; its per-run artifacts and scores use the same schema and rescore correctly. Its raw runtime and source fingerprints are retained as executed.

## Reproduce

Use fresh output directories to avoid mixing experiments:

```bash
python3 -m incident_bench benchmark --agent rules --seeds 7,19,41 \
  --output .incident-bench/reproduction/rules
python3 -m incident_bench benchmark --agent observe --seeds 7,19,41 \
  --output .incident-bench/reproduction/observe
python3 scripts/check_baselines.py .incident-bench/reproduction

# Expected exit code: 1. This is a deliberate incomplete-run experiment.
python3 -m incident_bench run wal-corruption --agent rules --max-calls 1 \
  --output .incident-bench/reproduction/budget-exhaustion

# Offline consistency check of the committed artifacts.
python3 -m incident_bench rescore evaluation/reports
```

Container experiment:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 \
  docker compose -f infrastructure/docker-compose.yml --profile observability --profile metadata up --build -d --wait
docker compose -f infrastructure/docker-compose.yml run --build --rm --no-deps benchmark \
  benchmark --agent rules --seeds 7 --postgres --output /reports/reproduction-container
python3 scripts/check_observability.py --reports evaluation/reports/reproduction-container
```

For a host UID other than 1000, set `LOCAL_UID` and `LOCAL_GID` as described in the root README.

## Audit trail

Each UUID-named JSON file contains the diagnosis, scores, initial ground-truth facts, full immutable observations, actual tool retrievals, recovery checks, errors, and environment fingerprints. `summary.json` contains the batch denominator and per-run outcome index. A fixture hash excludes wall-clock measurements and random run IDs. All repeated scenario/seed fixtures match across the recorded investigators and host/container runtimes.

Host baseline environment: Python 3.12.3, Ubuntu OpenJDK 21.0.13.1, Linux/WSL2 x86-64. Container environments are recorded separately in their reports. JAR hashes differ across builds; canonical fixture content is identical for the same scenario/seed. The complete [scoring methodology](../../docs/benchmark-methodology.md) documents empty-set conventions, failure accounting, and limitations.
