# Release roadmap

## v0.1 · implemented

- Java primary/replica state model, checksummed WAL, force boundary, snapshot segments, manifests, and restore validation.
- Twelve deterministic fault/control templates with causal facts and state invariants.
- Seven bounded diagnostic tools and structured diagnoses.
- Rules, observe-only, Ollama, and OpenAI-compatible investigators.
- Retrieval-aware evidence scoring, false-blame tracking, structured-plan safety, and isolated recovery replay.
- CLI, small read-only dashboard/API, JSON reports, optional PostgreSQL index.
- Docker Compose with OTLP Collector, Prometheus, Loki, and Jaeger.
- Invariant/contract tests, CI reproducibility checks, and successful/failed baseline artifacts.

## Next: evaluation quality

1. Measure pinned local and hosted model versions with the same budgets and hardware notes. Publish every failed run and repeat stochastic trials.
2. Add held-out incident families and opaque service/entity names. Separate development templates from evaluation templates.
3. Add multi-fault incidents, no-fault workloads with alarming but benign logs, and telemetry gaps.
4. Define claim-level evidence assertions (entity, time, position, relation) rather than relying only on citation overlap.
5. Add confidence intervals and stratified per-family summaries when there are enough genuinely independent tasks.

## Next: richer distributed execution

1. Introduce separate primary/replica processes behind the current diagnostic contract; inject real transport partitions with a proxy.
2. Add a scheduler exploring multiple concurrent histories and model-checking small consistency invariants.
3. Add real PostgreSQL replication/backup fixtures as a separate backend with explicit software-version and recovery semantics.
4. Instrument actual component RPC propagation with OpenTelemetry SDKs. Keep deterministic fixture snapshots for reproducibility.
5. Evaluate repeated recovery workloads and recurring-fault prevention, not only one-time final-state repair.

## Public-release work requiring real external activity

Publish the repository, tag an immutable release, run named-model experiments, record a demonstration, and invite external reproductions. These are release activities; baseline artifacts and a local implementation do not establish external adoption or contributors.
