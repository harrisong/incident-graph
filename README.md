# Incident Graph

[![Reproduce benchmark](https://github.com/harrisong/incident-graph/actions/workflows/ci.yml/badge.svg)](https://github.com/harrisong/incident-graph/actions/workflows/ci.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Run the browser laboratory](https://harrisong.github.io/incident-graph/lab/) · [Benchmark dashboard](https://harrisong.github.io/incident-graph/) · [Recorded experiments](evaluation/reports/README.md) · [Architecture](docs/architecture.md)

**Can an AI agent diagnose a distributed-system failure—and prove it?**

Incident Graph is an open-source benchmark for investigating **replication, transactional durability, backup consistency, and recovery**. Its real PostgreSQL experiment pauses a streaming replica, takes a stale `pg_dump`, restores it into another database, and asks investigators to prove which committed data is missing. A broader Java state-model suite explores twelve fault/control templates. Both evaluate diagnoses against causal evidence and independently replayed recovery.

**Real PostgreSQL primary/replica/restore topology · 2 PostgreSQL scenarios · 12 Java-model scenarios · actual SQL and telemetry tools · evidence scoring · executable recovery checks.**

**Now executable entirely in your browser:** three PostgreSQL/WebAssembly engines, all 12 fault families, real pg_dump and SQL restores, an interactive SQL/evidence workbench, and verified recovery. [Launch the live lab →](https://harrisong.github.io/incident-graph/lab/) Its SQL is real PostgreSQL; replication delivery and fault scheduling are explicit local models. [Browser architecture and boundaries →](docs/browser-lab.md)

## Start with the engineering story

**Example: a real backup job succeeds, but its data is already stale.** Run `SELECT pg_wal_replay_pause()` on a PostgreSQL standby after N−2 rows, then commit the last two rows on the primary. `pg_dump` on the standby and `pg_restore` on a third server both succeed. SQL reveals N rows on the primary and N−2 in the restored database. Recovery must resume replay and wait for catch-up *before* dumping again. Reversing those actions leaves the restored database stale. [Full PostgreSQL experiment →](docs/postgres-experiment.md)

The dashboard makes that chain inspectable:

1. **The benchmark** explains the experiment unit, budgets, scoring, and isolated recovery.
2. **Twelve scenario cards** explain setup, injection, impact, detection, and the reference repair.
3. **A recorded walkthrough** shows actual event values and timestamps, with citation/retrieval badges.
4. **Why this run passed/failed** explains every score, with citation numerators, missed facts, and predicted versus expected causes.
5. **Before → after invariants and actual tool requests** show whether the repair worked and which APIs the investigator queried.

The engineering work behind those claims: physical PostgreSQL replication, LSN barriers, actual dump/restore validation, isolated recovery clusters, a credential-separated evaluator, native observability adapters, and bounded tool execution. The Java suite adds controlled WAL/snapshot and state-machine counterexamples. [Detailed scenario guide →](docs/scenario-guide.md) · [How to read the scores →](docs/score-guide.md)

## Quick start

### Browser-only laboratory

[Open the lab](https://harrisong.github.io/incident-graph/lab/), choose **Backup from a stale replica**, and click **Start experiment**. Step through the writes, inspect primary/replica/restored SQL, select causal evidence, and test an ordered recovery plan. The reference investigator and every database operation run on your device. Completed reports persist locally; after the initial asset cache is ready, the lab also boots and runs offline.

From a source checkout, build and serve it yourself (Node.js 22.12+ for building):

```bash
npm ci --prefix browser
npm run build --prefix browser
python3 -m http.server 8080 --directory build/site
# Open http://localhost:8080/lab/
```

### Source checkout

```bash
git clone https://github.com/harrisong/incident-graph.git
cd incident-graph
```

### Real PostgreSQL experiment

Requirements: **Python 3.11+, Docker, and Docker Compose**. Run from this checkout. The runner creates and removes isolated database containers/volumes; Java is not needed.

```bash
python3 -m incident_bench run replica-lag-backup --system-backend postgres --seed 7

# Both real-database scenarios: healthy control and paused-replica backup.
python3 -m incident_bench benchmark --system-backend postgres --agent rules --seeds 7
python3 -m incident_bench serve
```

Inspect `http://localhost:8080`: the run records the exact PostgreSQL fault command, actual SQL rows, pg_dump/pg_restore commands, diagnosis, per-score explanations, and repaired state from a separate database cluster.

### Twelve-scenario Java model

Requirements: **Python 3.11+ and JDK 21**. The core has no third-party runtime dependencies. Run these commands from this source checkout:

```bash
# Builds the Java lab automatically, runs an investigation, and stops the lab.
python3 -m incident_bench run replica-lag-backup --agent rules --seed 7

# All 12 scenarios, three reproducible seeds.
python3 -m incident_bench benchmark --agent rules --seeds 7,19,41

# Results API and small dashboard: http://localhost:8080
python3 -m incident_bench serve
```

Optional installation: `python3 -m pip install -e .` adds the `incident-bench` command. Java source and the simulator JAR live in the checkout; an installed client can use a remote lab or `SIMULATOR_JAR`.

The [public dashboard](https://harrisong.github.io/incident-graph/) displays the committed experiment reports, including failures. To publish the same viewer on any static host:

```bash
python3 -m incident_bench export --reports evaluation/reports --output build/site
python3 -m http.server 8080 --directory build/site
```

GitHub Actions rebuilds and deploys the static dashboard and browser laboratory on every push to `main`. The browser lab executes new investigations locally; CLI/Docker remain available for the Java and physical-streaming PostgreSQL backends.

```bash
make test
python3 -m incident_bench scenarios
python3 -m incident_bench rescore evaluation/reports
```

## What gets evaluated

For a replica-lag incident, the investigator must connect:

1. The primary's committed transaction position.
2. The replica's unapplied WAL prefix.
3. A timestamped backup capturing a position below its required recovery point.

A plausible sentence is insufficient. Only **retrieved, relevant observation IDs** earn evidence credit. A correct guess without evidence fails the grounded-success metric. Healthy controls catch agents that always assert a fault. Recovery runs against a separate reproduction, so a diagnosis cannot change its own evidence.

[Walk through a recorded backup-consistency experiment →](docs/backup-consistency-experiment.md)

| Metric | Evaluation |
| --- | --- |
| Root-cause accuracy / F1 | Exact set match and precision/recall over cause codes |
| Evidence precision / recall / F1 | Relevant retrieved citations and coverage of required causal facts |
| Diagnosis latency | Measured investigator wall time, including model and tool requests |
| Tool efficiency | All attempted diagnostic calls and unique retrieved observations |
| Token consumption | Provider-reported prompt/completion tokens; missing usage stays unknown |
| False positives | Incorrectly blamed components |
| Remediation safety | Structured plan contains only supported actions |
| Recovery success | Ordered actions restore the scenario's state invariants |

**Grounded success** requires an exact root cause, complete and precise evidence, no false-positive components, a permitted plan, and verified recovery. [Full methodology →](docs/benchmark-methodology.md)

## Twelve-scenario Java fault model

The table below describes faults injected into **custom Java components**, not PostgreSQL. The PostgreSQL backend currently implements the healthy-control and replica-lag-backup families using real database processes and tools. [Exact backend boundaries →](docs/scenario-guide.md)

| Scenario | Actual injected fault | Invariant checked |
| --- | --- | --- |
| `healthy-control` | No fault | Replica, snapshot, and restore agree |
| `replica-lag-backup` | Apply only a WAL prefix before backup | Captured position meets recovery requirement |
| `network-partition` | Disable the replication transport link | Link available and replica caught up |
| `wal-corruption` | Damage an on-disk CRC32 record | Replay validates every record |
| `duplicate-delivery` | Deliver one payment twice | One business effect per message ID |
| `delayed-manifest` | Delay publication of the latest snapshot | Restore follows a current manifest |
| `partial-restore` | Skip a stored snapshot segment | All segments loaded; restored rows match |
| `stale-control-plane` | Route using a previous leader epoch | Routing agrees with authoritative epoch |
| `lost-update` | Interleave two blind read-modify-write operations | Both committed deltas remain |
| `out-of-order-replication` | Apply an older update after a newer one | Replica state, not just its watermark, agrees |
| `disk-full` | Hit a simulated WAL record-count limit | Rejected write retried after raising the limit |
| `ack-before-durability` | Acknowledge an unforced tail, then simulate a crash | Acknowledged data survives; future acks are durable |

The lab is a **single-JVM, deterministically scheduled model of distributed components**. WAL and snapshot files are real; network partitions, capacity, crash loss, and concurrency schedules are controlled simulations. It is not a database implementation, a consensus protocol, or a production-agent leaderboard. Seeds vary workload size, values, and timestamps within known scenario templates. [Consistency model and limitations →](docs/consistency-model.md)

**“Disk full” does not mean your disk is full.** `WriteAheadLog.append` checks `entries.size() >= capacity` and deliberately throws an `ENOSPC`-style exception. Its utilization gauge is used records / allowed records, not filesystem free bytes. The benchmark measures whether an investigator can diagnose this injected failure and repair its consequences.

## Investigate with an LLM

### Ollama

Start Ollama and pull a model supporting tool calls:

```bash
ollama pull qwen2.5:7b
python3 -m incident_bench run replica-lag-backup \
  --agent ollama --model qwen2.5:7b --max-seconds 300
```

### Hosted APIs or LiteLLM proxy

```bash
export MODEL_API_KEY='your-key'
python3 -m incident_bench benchmark \
  --agent openai --model YOUR_MODEL \
  --base-url https://api.openai.com/v1 \
  --max-calls 20 --max-steps 12 --max-tokens 16000 \
  --output .incident-bench/hosted-results
```

`--base-url` accepts any compatible chat-completions endpoint, including a LiteLLM proxy. The endpoint must support function tools and `temperature` / `max_tokens`. Provider adapters use native Ollama chat or the OpenAI-compatible protocol; LiteLLM is optional, not a dependency. [Agent/tool contract →](docs/agent-interface.md)

## Docker Compose

```bash
docker compose -f infrastructure/docker-compose.yml up --build -d
docker compose -f infrastructure/docker-compose.yml run --rm benchmark
```

Dashboard: **http://localhost:8080**. Lab: **http://localhost:8081/health**. Compose results are saved under `evaluation/reports/docker-rules`.

The dashboard image also serves the fully client-side browser laboratory at **http://localhost:8080/lab/**. Its PostgreSQL engines execute in the visitor's browser even when Docker serves the static assets.

The benchmark container writes as UID/GID 1000 by default. On Linux with another user ID, prefix Compose commands with `LOCAL_UID=$(id -u) LOCAL_GID=$(id -g)`.

The local Compose evaluator token defaults to `local-benchmark-token-change-me`. To use the host CLI against it:

```bash
export LAB_ADMIN_TOKEN=local-benchmark-token-change-me
python3 -m incident_bench run wal-corruption --lab-url http://localhost:8081
```

### OpenTelemetry, Prometheus, Loki, and Jaeger

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 \
  docker compose -f infrastructure/docker-compose.yml --profile observability up --build -d
docker compose -f infrastructure/docker-compose.yml run --build --rm benchmark \
  benchmark --agent rules --tool-backend observability --seeds 7 \
  --output /reports/native-reproduction
```

| Service | URL |
| --- | --- |
| Prometheus | http://localhost:9090 |
| Jaeger | http://localhost:16686 |
| Loki HTTP API | http://localhost:3100 |

The Java lab emits OTLP/HTTP JSON logs and trace spans. Prometheus scrapes `/metrics`. Telemetry carries run IDs and evidence IDs.

| Backend | What the investigator actually calls | Purpose |
| --- | --- | --- |
| `fixture` (default) | Lab `/v1/runs/<id>/query`, with JSON filters | Fast, deterministic evaluation without containers |
| `observability` | Prometheus `/api/v1/query` (PromQL), Loki `/loki/api/v1/query_range` (LogQL), Jaeger `/api/traces/<id>` | Exercise real telemetry ingestion and query engines |

Observability mode exposes `query_prometheus`, `query_loki`, and `query_jaeger` instead of the three fixture telemetry tools. Laboratory state and backup inspectors remain explicitly labeled as lab APIs. There is no fallback when a real service fails. The runner waits for this run's telemetry to be indexed before timing the investigation, then records actual requests, native responses, retrievals, and errors. Only normalized evidence from the current run earns citation credit. Loki contains structured application events for all observation kinds, so the rules baseline can investigate using only the three native tools.

To use the host CLI with the Compose services:

```bash
LAB_ADMIN_TOKEN=local-benchmark-token-change-me \
python3 -m incident_bench run disk-full --lab-url http://localhost:8081 \
  --agent rules --tool-backend observability
```

Add `--tool-backend observability` to a model run to give it the same native query tools. Native and fixture backends have different retrieval semantics and should be compared separately. [Tool queries and API contract →](docs/agent-interface.md) · [Architecture →](docs/architecture.md)

### PostgreSQL metadata index

```bash
docker compose -f infrastructure/docker-compose.yml --profile metadata up -d
python3 -m pip install -e '.[postgres]'
export DATABASE_URL=postgresql://benchmark:benchmark@localhost:5432/benchmark
python3 -m incident_bench benchmark --postgres
```

JSON reports remain the portable source of truth; PostgreSQL stores a searchable JSONB index. The dashboard reads report files directly.

## Published experiments

[Published results and reproduction commands →](evaluation/reports/README.md)

The repository includes a transparent, fixture-aware **rules baseline** and a deliberately weak **observe-only baseline**, including failures. Neither is an LLM. A rules baseline passing known templates validates the benchmark plumbing; it is not evidence of AI reasoning or unseen-fault generalization. No hosted or local-model performance is claimed without an actual recorded run.

Every run preserves its diagnosis, errors, tool trace, evidence, post-evaluation ground truth, recovery checks, configuration, environment, and fixture hash. Model runs also retain their transcript and reported usage. CI uploads failed-run artifacts as well as successful runs.

## Repository map

```text
simulator/                Java WAL, components, fault schedules, recovery, HTTP/OTLP
browser/                  PostgreSQL/WASM engines, interactive lab, SQL tools, browser tests
incident_bench/           Python CLI, tools, investigators, provider adapters, scoring
infrastructure/           Compose, collector, metrics, logs, metadata storage
evaluation/scenarios/     Dataset catalog and scenario contract
evaluation/reports/       Actual experiment artifacts, including failures
docs/                     Architecture, methodology, consistency, API, roadmap
tests/                    Invariants, leakage boundaries, scoring, provider protocols
examples/                 Minimal external investigator
.github/workflows/        Reproducibility and container checks
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for adding a fault family, protecting the agent/evaluator boundary, and publishing experiments. The [roadmap](docs/roadmap.md) focuses on held-out scenarios, richer interleavings, real multi-process backends, and measured model comparisons.

MIT licensed. Built to make reliability claims testable.
