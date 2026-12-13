# Architecture

```mermaid
flowchart LR
    CLI[Python experiment runner] -->|scenario + seed / evaluator token| LAB[Java deterministic lab]
    LAB --> WAL[Primary WAL + verified archive]
    LAB --> COMP[Replica / queue / control plane]
    LAB --> SNAP[Snapshot segments + manifest]
    AGENT[Rules / Ollama / hosted model] -->|bounded read-only tools| API[Diagnostic API]
    API --> LAB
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

The immutable run evidence API is the benchmark's canonical data plane. Loki, Prometheus, and Jaeger provide operational visibility; investigators do not query those products directly in v0.1. This prevents asynchronous collection delays from turning fixed fixtures into different tasks.

OTLP export is best-effort and asynchronous. Collector unavailability does not fail a local experiment. Exported resource names use `incident-lab-<component>`, with `benchmark.run_id` and `evidence.id` attributes. Jaeger spans from a run share its trace ID; they represent modeled operations, not cross-process distributed tracing. Export timestamps are anchored to collection wall time for UI visibility; `simulation.timestamp` retains fixture time. Event attributes retain modeled operation durations and error statuses.

Prometheus exposes the most recently created run's gauges and the process's cumulative run counter. It is an operational view, not a multi-run historical dataset. Use report files for cross-run comparisons.

## Results plane

The runner stores each report atomically. Successful diagnoses, wrong diagnoses, timeouts, malformed completions, and provider errors are retained. A batch summary includes setup/infrastructure failures in its denominator. PostgreSQL indexing happens after file persistence and cannot destroy a completed report.

The small standard-library HTTP dashboard serves `/api/runs` and `/api/runs/<uuid>`. It reads local report files and is deliberately read-only. Ground truth in these completed reports is post-evaluation disclosure, not an investigation tool.
