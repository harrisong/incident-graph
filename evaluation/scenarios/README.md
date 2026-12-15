# Dataset catalog · stateful-v0.1

[How each fault actually happens →](../../docs/scenario-guide.md) · [Dashboard scenario explanations →](../../incident_bench/scenarios.json) · [Score guide →](../../docs/score-guide.md)

The executable scenario catalog is `Lab.SCENARIOS` in the Java simulator. List it with:

```bash
python3 -m incident_bench scenarios
```

Ground truth is generated from executed state transitions and written under `.incident-bench/lab/<run-id>/ground-truth.json` by the local lab (under `/data` in Compose). It is not a static label file used by the investigator. Completed reports include this truth for audit and offline rescoring.

| Family | Causal evidence required | Valid reference recovery sequence |
| --- | --- | --- |
| Healthy control | Zero lag, sufficient snapshot, complete restore | `observe` |
| Replica-lag backup | Lag, captured/required positions, primary watermark | `wait_for_replica`, `rebuild_backup` |
| Network partition | Failed replication link, lag, available primary | `heal_replication_link`, `wait_for_replica` |
| WAL corruption | Damaged record position, rejected replay, valid archive | `replay_verified_wal` |
| Duplicate delivery | First delivery, same-ID retry, doubled side effect | `deduplicate_messages` |
| Delayed manifest | New snapshot, stale manifest, old restore position | `publish_verified_manifest`, `restore_all_segments` |
| Partial restore | Declared segments, loaded segments, missing rows | `restore_all_segments` |
| Stale control plane | Authoritative epoch, cached epoch, fenced write | `refresh_control_plane` |
| Lost update | Shared read version, blind writes, missing delta | `replay_serialized_transactions` |
| Out-of-order replication | Newer apply, older overwrite, divergent state | `enforce_log_order` |
| Storage exhaustion | Failed append, full capacity, unacknowledged request | `expand_storage`, `retry_rejected_write` |
| Early acknowledgement | Client ack, force boundary, lost post-crash key | `enforce_durable_ack`, `replay_client_journal` |

This table is public developer documentation. It is not sent as a per-run hint to investigators. The public action vocabulary defines semantics, not an incident-specific answer. Rules baseline authors can read this catalog; their results are explicitly fixture-aware.

Default development seeds: `7,19,41`. Seed values span signed 64-bit integers. These are variations within templates, not a held-out test split.
