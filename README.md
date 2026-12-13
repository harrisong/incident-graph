# Incident Graph

[![Reproduce benchmark](https://github.com/harrisong/incident-graph/actions/workflows/ci.yml/badge.svg)](https://github.com/harrisong/incident-graph/actions/workflows/ci.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Explore the benchmark dashboard](https://harrisong.github.io/incident-graph/) · [Recorded experiments](evaluation/reports/README.md) · [Architecture](docs/architecture.md)

**Can an AI agent diagnose a distributed-system failure—and prove it?**

Incident Graph is an open-source benchmark for investigating **replication, transactional durability, backup consistency, and recovery**. It injects deterministic faults into a Java laboratory, gives investigators bounded access to telemetry, and evaluates their diagnoses against private causal facts and an independently replayed recovery plan.

The first release is a working stateful-systems benchmark: **12 scenarios, a model-agnostic investigation interface, evidence scoring, executable recovery checks, and published successful and failed runs.**

## Quick start

Requirements: **Python 3.11+ and JDK 21**. The core has no third-party runtime dependencies. Run these commands from this source checkout:

```bash
git clone https://github.com/harrisong/incident-graph.git
cd incident-graph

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

GitHub Actions rebuilds and deploys this static dashboard on every push to `main`. Running new investigations uses the CLI or Docker lab; browsing published evidence needs no backend.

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

## Fault laboratory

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
| `disk-full` | Exhaust bounded WAL capacity | Rejected write retried after storage expansion |
| `ack-before-durability` | Acknowledge an unforced tail, then simulate a crash | Acknowledged data survives; future acks are durable |

The lab is a **single-JVM, deterministically scheduled model of distributed components**. WAL and snapshot files are real; network partitions, capacity, crash loss, and concurrency schedules are controlled simulations. It is not a database implementation, a consensus protocol, or a production-agent leaderboard. Seeds vary workload size, values, and timestamps within known scenario templates. [Consistency model and limitations →](docs/consistency-model.md)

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
docker compose -f infrastructure/docker-compose.yml run --rm benchmark
```

| Service | URL |
| --- | --- |
| Prometheus | http://localhost:9090 |
| Jaeger | http://localhost:16686 |
| Loki HTTP API | http://localhost:3100 |

The Java lab emits OTLP/HTTP JSON logs and trace spans. Prometheus scrapes `/metrics`. Telemetry carries run IDs and evidence IDs. Immutable, per-run evidence is queried through the lab API; collector ingestion timing cannot change a benchmark answer. [Architecture →](docs/architecture.md)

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
