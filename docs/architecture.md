# Architecture

The project also has a [fully browser-local implementation](browser-lab.md): three PostgreSQL/WASM engines, fault scheduling and evaluation in a Web Worker, SQL/telemetry controls, pg_dump/restore, and offline static hosting. It uses an explicitly labeled application-log replication model. The architecture below describes the server-backed Java and native PostgreSQL implementations.

## Real PostgreSQL backend

`--system-backend postgres` uses `incident_bench/postgres_lab.py` and `infrastructure/postgres-lab.yml` to start a PostgreSQL primary, physical streaming standby, and independent restore target. The fault executes `pg_wal_replay_pause()` on the standby before more primary commits. Actual `pg_dump` / `pg_restore` operations then expose a stale restored row set. A SELECT-only role runs `psql` diagnostics. Recovery uses a separately provisioned three-server Compose project. Reports record SQL, fault commands, database version/image digest, archive metadata, and initial/final data fingerprints. [Full experiment →](postgres-experiment.md)

This backend currently covers healthy-control and replica-lag-backup. Real LSNs, timestamps, dump bytes, and process timings vary across executions. The shared evidence scorer and dashboard label this dataset `postgres-v0.1`, distinct from the twelve-template deterministic Java model below.

## Java state-model backend

```mermaid
flowchart LR
    CLI[Python experiment runner] -->|scenario + seed / evaluator token| LAB[Java deterministic lab]
    LAB --> WAL[Primary WAL + verified archive]
    LAB --> COMP[Replica / queue / control plane]
    LAB --> SNAP[Snapshot segments + manifest]
    AGENT[Rules / Ollama / hosted model] -->|bounded read-only tools| API[Diagnostic API]
    API --> LAB
    AGENT -->|observability backend / PromQL| PROM
    AGENT -->|observability backend / LogQL| LOKI
    AGENT -->|observability backend / trace API| JAEGER
    CLI --> EVAL[Evidence scorer]
    EVAL -->|private causal facts| LAB
    EVAL -->|ordered action plan| REPLAY[Isolated lab reproduction]
    EVAL --> REPORT[JSON experiment reports]
    REPORT --> DASH[Results API + dashboard]
    REPORT -. optional index .-> PG[(PostgreSQL)]
    LAB -->|OTLP HTTP JSON| OTEL[OpenTelemetry Collector]
    OTEL --> LOKI[Loki]
    OTEL --> JAEGER[Jaeger]
    PROM[Prometheus] -->|scrape| LAB
```

## Laboratory

`simulator/src/main/java/dev/incidentgraph` contains:

- **`WriteAheadLog`**: position-ordered JSONL records, CRC32 validation, explicit `FileChannel.force(true)`, bounded record capacity, deterministic crash truncation, and verified archive replacement.
- **`Lab`**: primary/replica maps, replay scheduling, snapshot object storage, checksummed snapshot segments, manifest publication, restore workers, an at-least-once payment queue, epoch-based routing, and controlled transaction interleavings. Fault methods change these components' state. Recovery evaluates actual resulting state.
- **`Server`**: Java HTTP server on virtual threads, capability-style random run IDs for read-only evidence, and evaluator-authenticated creation, truth, and recovery endpoints.
- **`Telemetry`**: OTLP/HTTP JSON export. The core intentionally avoids a Maven dependency graph; it implements the wire protocol rather than using the OpenTelemetry Java SDK.
- **`Json`**: dependency-free JSON codec for this restricted API, with strict request field validation at the API boundary.

Every experiment creates an independent directory containing the primary WAL, independent archive, snapshot segments when applicable, observations, and ground truth. Recovery uses another directory and reconstructs the same pre-remediation state from scenario + seed. The HTTP resident run index is in-memory and bounded at 1,000 runs; restart the lab for another batch. Artifact directories persist, but existing run IDs are not reloaded into the HTTP index after restart.

## Reproducibility boundary

Workload generation uses Java's seeded PRNG. Simulated event time advances in fixed increments, independent of wall time. A canonical SHA-256 covers the complete observation set and private truth. Event IDs are scoped to each run; seed-dependent workload sizes move event positions, so hardcoding one run's IDs does not generalize across seeds.

JVM execution, LLM inference, HTTP, filesystem timing, and random run IDs are not deterministic. Those are measured or recorded separately. JSON documents are canonicalized before hashing. The running server's Java version and JAR hash are recorded, including when the evaluator runs remotely.

## Agent/evaluator boundary

The runner creates the run using an evaluator credential, then constructs a separate `DiagnosticClient` without that credential. The agent receives a neutral incident description and seven diagnostic tools. It does not receive a scenario ID, seed, initial invariant names, expected cause, accepted citations, recovery result, or evaluator token.

Private truth endpoints require the evaluator token. The token is not sent to model providers or written to reports. Models cannot issue arbitrary HTTP requests or execute code. All tool calls pass through Python's allowlist, argument checks, pagination, deadline, and call budget.

This is a cooperative benchmark interface, not an OS sandbox for adversarial Python agents: a custom in-process agent has the host program's filesystem/process access. A multi-tenant untrusted-agent deployment would require separate processes/containers and network isolation.

## Telemetry and investigation

The immutable run evidence API is the canonical fixture data plane. `--tool-backend fixture` reads it directly. `--tool-backend observability` replaces the three telemetry tools with native PromQL, LogQL, and Jaeger HTTP queries. The runner checks ingestion counts for the current run before starting the diagnosis timer. Readiness observations are discarded and never earn retrieval credit. A readiness timeout is persisted as an incomplete run; there is no fallback to fixture telemetry.

`incident_bench/observability.py` records the product API path, substituted query parameters, native response, and normalized current-run observations. Loki JSON bodies contain application observations of every kind; Jaeger spans retain their observation in a tag; Prometheus raw gauges carry run/evidence/component/time/unit labels. Unlabelled aggregates and other-run samples cannot supply citation IDs. Native response sizes, HTTP deadlines, and tool-call budgets remain bounded. The native tools can expose broader telemetry than a single fixture-kind query; backend choice must be included in comparisons.

OTLP export is best-effort and asynchronous. Collector unavailability does not fail a local experiment. Exported resource names use `incident-lab-<component>`, with `benchmark.run_id` and `evidence.id` attributes. Jaeger spans from a run share its trace ID; they represent modeled operations, not cross-process distributed tracing. Export timestamps are anchored to collection wall time for UI visibility; `simulation.timestamp` retains fixture time. Event attributes retain modeled operation durations and error statuses.

Prometheus exposes immutable gauges labelled by run ID and evidence ID for the bounded resident run set (up to 1,000 runs), plus the process's cumulative run counter. Keeping resident runs visible avoids losing a fast run between scrapes. This is laboratory cardinality, not a production metric-label recommendation. Restarting the lab clears the resident set. Use saved report files for durable cross-run comparisons.

## Results plane

The runner stores each report atomically. Successful diagnoses, wrong diagnoses, timeouts, malformed completions, and provider errors are retained. A batch summary includes setup/infrastructure failures in its denominator. PostgreSQL indexing happens after file persistence and cannot destroy a completed report.

The standard-library HTTP dashboard serves `/api/catalog`, `/api/runs`, and `/api/runs/<uuid>`. It reads local report files and is read-only. The catalog explains each injected mechanism; run details render causal evidence, score calculations, ordered recovery and before/after state checks. Ground truth in these completed reports is post-evaluation disclosure, not an investigation tool. Static export copies the same JS/CSS viewer, catalog, index and complete reports for deployment under a project subpath.
