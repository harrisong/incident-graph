# What the twelve scenarios actually do

For the real PostgreSQL primary/replica/dump/restore experiment, start with [the PostgreSQL walkthrough](postgres-experiment.md). It implements healthy-control and replica-lag-backup using actual database processes. This document describes the separate twelve-template Java model.

These are **eleven injected fault schedules and one healthy control** in a single-JVM stateful laboratory. They are not twelve incidents discovered on your laptop. The lab executes each schedule, emits observations, and tests whether an investigator can connect the resulting evidence to the cause and an effective repair.

The machine-readable dashboard explanations live in [`incident_bench/scenarios.json`](../incident_bench/scenarios.json). Executable injections are the corresponding methods in [`Lab.java`](../simulator/src/main/java/dev/incidentgraph/Lab.java). Tests verify that all catalog scenarios exist in the lab and that their reference plans actually recover them.

`N` below is the number of seeded initial writes. Each run supplies its actual positions, values, row counts, and timestamps.

| Scenario / method | What happens, in order | What the investigator must distinguish |
| --- | --- | --- |
| `healthy-control` / `healthy` | Commit N → replay N → snapshot N → publish N → restore all three segments | Evidence of correct operation, rather than automatically asserting a fault |
| `replica-lag-backup` / `lag` | Commit N → apply N−2 → snapshot and publish N−2 | Backup success versus a backup that actually meets its required position |
| `network-partition` / `partition` | Apply N−3 → disable modeled link → failed replication RPC, lag=3, successful primary read | Replication-path failure versus an unavailable primary |
| `wal-corruption` / `corruption` | Commit N → overwrite a stored WAL checksum → reject replay → verify independent archive | Corrupted recovery input versus a healthy alternative recovery source |
| `duplicate-delivery` / `duplicate` | Deliver payment → redeliver same ID → add the amount twice | Transport retries versus exactly-once business effects |
| `delayed-manifest` / `delayedManifest` | Publish N−2 → persist newer snapshot N → restore via old manifest | Fresh object storage versus stale publication metadata |
| `partial-restore` / `partialRestore` | Persist three correct segments → publish all three → restore only two | Correct backup versus incomplete restore execution |
| `stale-control-plane` / `staleControl` | Authoritative epoch=2 → route with epoch=1 → fenced write | Stale routing versus failed storage or incorrect fencing |
| `lost-update` / `lostUpdate` | Read 100 twice → write 100+A → write 100+B → lose A | Successful individual commits versus correct transaction isolation |
| `out-of-order-replication` / `outOfOrder` | Apply shared=2 at N+2 → apply shared=1 at N+1 → retain watermark N+2 | Matching watermarks versus actually matching replica values |
| `disk-full` / `diskFull` | Limit WAL to N records → reject record N+1 → leave request unacknowledged | A modeled capacity failure requiring both capacity repair and retry |
| `ack-before-durability` / `earlyAck` | Append N+1 without force → acknowledge → truncate unforced tail → replay N | Client-observed success versus durable, recoverable data |

## “Disk full” is a simulated capacity limit

The actual condition in `WriteAheadLog.append` is:

```java
if (entries.size() >= capacity)
    throw new IOException("ENOSPC: WAL capacity exhausted");
```

The scenario sets `capacity` to N when the log already contains N records. The next append fails before a filesystem write is attempted. The `wal_utilization` gauge is `used_records / capacity_records = 1`, not disk-used bytes / disk-total bytes. There is no host disk-space probe in this scenario.

The three facts are:

1. The WAL rejects the next append with the injected `ENOSPC` error.
2. The modeled record capacity is exhausted.
3. The write span reports `acknowledged=false` for key `pending`.

Recovery raises the record limit and retries the rejected write. The evaluator checks `storage_headroom`, `rejected_write_retried`, WAL integrity, acknowledged-data preservation, and final durability. Raising the limit alone is insufficient.

Using Prometheus changes **where the investigator queries this gauge**, not what the gauge measures. This is still simulated application capacity exported to a real Prometheus server. A real filesystem-exhaustion experiment would need an isolated, size-limited filesystem and an actual kernel write failure; that is a different backend.

## What is real, and what is modeled?

| Layer | Implemented behavior |
| --- | --- |
| WAL and snapshots | Actual files, CRC32 validation, `FileChannel.force`, SHA-256 segment checks, replay and restore |
| Fault scheduling | Deterministic Java methods mutate modeled replication, routing, queue, and transaction state |
| Crash loss | Deliberate truncation to the last explicit force boundary, rather than killing the OS |
| Transport partition | Disabled modeled link, rather than a firewall rule or broken network socket |
| Storage capacity | Record-count bound, rather than filling the host disk |
| Observability backend | Actual OTLP ingestion, Prometheus scrapes/PromQL, Loki LogQL, and Jaeger HTTP queries |
| Fixture backend | Stable per-run JSON evidence queries directly against the lab |
| Recovery | Ordered actions executed on a fresh reproduction, followed by state checks |

## How this appears on the dashboard

The scenario card explains the intended failure mechanism. A **recorded walkthrough** then shows the actual run: three required facts with supporting observations, the investigator's citations, each score's explanation, and the before/after recovery invariant table. Expand the tool trace for executed PromQL, LogQL, or Jaeger requests and their native responses.

The investigator never receives these scenario cards or post-evaluation facts as per-run hints. It starts with the same neutral reliability-check alert. The fixture-aware rules baseline is explicitly permitted to know the public templates; its success validates the benchmark's mechanisms rather than demonstrating unseen-incident reasoning.
