# Recorded experiments

## Browser PostgreSQL/WASM validation

[17 browser-generated reports](browser-postgres/summary.json) were captured from actual Chromium execution: all twelve fault families with reference investigations, one manual passing and one deliberately citation-free failing diagnosis, and three same/different-seed reproducibility runs. **16 grounded passes, 1 retained failure.** All 17 fixture hashes and scores were independently checked by the Python evaluator.

The engines report PostgreSQL 19.0 via PGlite 0.6.3; pg_dump executes as WebAssembly via PGlite Tools 0.5.3. Each report records the actual version strings, browser user agent, browser-source SHA-256, SQL commands, citations, and recovery invariants. This is the explicitly labeled `browser-postgres` backend: real SQL and dump/restore, with application-log replication and controlled fault schedules. It is a browser validation batch, not a model comparison or a physical-streaming PostgreSQL benchmark.

```bash
npm ci --prefix browser
npm run build --prefix browser
npm exec --prefix browser -- playwright install chromium
npm test --prefix browser
python3 -m incident_bench rescore browser/test-results
# Use a fresh destination to preserve previous experiments:
python3 scripts/publish_browser_results.py browser/test-results .incident-bench/browser-reproduction
```

The suite also verifies offline boot with networking disabled, SQL read-only behavior, incomplete and incorrectly ordered recovery, report persistence/import, and mobile-width layout. [Run the live laboratory](https://harrisong.github.io/incident-graph/lab/) · [Exact browser architecture](../../docs/browser-lab.md)

These are **actual executions**, with commands, timestamps, runtime metadata, and evidence saved in each report. The original Java-model collection contains 85 runs (48 passes, 37 failures). New experiments below exercise real PostgreSQL databases and native observability query engines. No LLM results are claimed.

## Real PostgreSQL: the main incident walkthrough

The [recorded paused-replica run](postgres-rules/b2c8f36e-0c34-4f7d-a7c1-f2dd1bfd60b6.json) executed against PostgreSQL 17.4 with seed 7:

| Actual SQL state | Before repair | After isolated repair |
| --- | ---: | ---: |
| Primary account rows | 8 | 8 |
| Streaming-replica account rows | 6 | 8 |
| Restored-database account rows | 6 | 8 |
| Replica replay paused | true | false |
| Primary/restored data fingerprints agree | false | true |

The injected command was `SELECT pg_wal_replay_pause()` on the actual PostgreSQL standby. Two subsequent primary inserts committed successfully. `pg_dump` and `pg_restore` succeeded but produced a stale restored row set. The repair used a **separate three-server Compose project**, resumed replay, waited for the flush LSN, and rebuilt/restored the dump. All four final invariants passed.

[Fault run summary](postgres-rules/summary.json) · [Healthy-control summary](postgres-control/summary.json) · [Observe-only comparison](postgres-observe/summary.json) · [Complete experiment explanation](../../docs/postgres-experiment.md)

```bash
python3 -m incident_bench run replica-lag-backup --system-backend postgres \
  --agent rules --seed 7 --output .incident-bench/pg-reproduction/fault
python3 -m incident_bench run healthy-control --system-backend postgres \
  --agent rules --seed 7 --output .incident-bench/pg-reproduction/control
python3 -m incident_bench benchmark --system-backend postgres \
  --agent observe --seeds 7 --output .incident-bench/pg-reproduction/observe
```

PostgreSQL currently supports these two families. Its real LSNs, timestamps and archive hashes vary across executions; seeded row values and the intended fault schedule are reproducible. Its `postgres-v0.1` reports are labelled separately from the Java-model dataset. The investigator uses actual psql queries of a fixed diagnostic view; it is a fixture-aware baseline, not unrestricted SQL reasoning.

## Native observability tools over the Java model

| Investigator / backend | Runs | Exact cause | Evidence F1 | Grounded success | Diagnostic calls per run |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Rules / native product APIs](native-observability/summary.json) | 12 | 100% | 1.00 | 100% | 3 |
| [Observe / native Prometheus](native-observe/summary.json) | 12 | 8.33% | 0.00 | 0% | 1 |

All twelve Java scenarios at seed 7 were queried through actual Prometheus, Loki, and Jaeger containers. Reports preserve executed PromQL/LogQL, Jaeger trace requests, native responses, ingestion readiness, retrieved IDs, and recovery results. These are real query engines over **modeled incident telemetry**; they do not turn Java component maps into a real database. The three-call rules baseline retrieves every application observation through Loki, so call counts are not directly comparable with the five-call fixture baseline.

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 \
  docker compose -f infrastructure/docker-compose.yml --profile observability up --build -d
LAB_ADMIN_TOKEN=local-benchmark-token-change-me \
python3 -m incident_bench benchmark --lab-url http://localhost:8081 \
  --agent rules --tool-backend observability --seeds 7 \
  --output .incident-bench/native-reproduction
python3 scripts/check_native_reports.py .incident-bench/native-reproduction
```

## Original Java fixture baseline results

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
