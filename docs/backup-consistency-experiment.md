# Experiment: a successful snapshot that cannot satisfy its recovery point

A backup operation can return success while failing its consistency contract. The important distinction is between **having a valid snapshot object** and **having a snapshot at the required transaction position**.

Incident Graph's `replica-lag-backup` scenario demonstrates that distinction without a production database or an LLM dependency.

## Reproduce the observed failure

```bash
python3 -m incident_bench run replica-lag-backup --seed 7 --agent rules
```

The [recorded run](../evaluation/reports/rules/2531231d-9963-468b-88bd-6e74f80a7872.json) executed these transitions:

1. The primary committed and durably logged nine transactions.
2. The replica applied only the first seven.
3. Backup captured the replica at position 7, despite a required recovery position of 9.
4. The snapshot segments were persisted and the manifest published.

The snapshot files are not corrupt. They are internally consistent with the replica state at position 7. The failure is that this state cannot satisfy the requested recovery contract.

## The evidence chain

| Observation | Simulated time | Relevant values |
| --- | --- | --- |
| `ev-0013` | `2026-01-01T00:00:07.130Z` | Replication lag: 2 positions |
| `ev-0014` | `2026-01-01T00:00:07.140Z` | Captured position: 7; required: 9; snapshot rows: 7 |
| `ev-0015` | `2026-01-01T00:00:07.150Z` | Observed primary commit watermark: 9 |

Saying “replication lag” alone is a correct label but an incomplete investigation. The backup's source position and its requested recovery point establish why lag caused an invalid backup. A recent healthy API deployment does not explain the missing transaction prefix.

The fixture's canonical SHA-256 is:

```text
41876e6baf5a462b86e55e5c4102f866666b2854920d43b445ca68e31c27e263
```

## Repair the invariant, not just the symptom

The successful recovery sequence is:

```text
wait_for_replica → rebuild_backup
```

In an isolated reproduction, the first action applies the remaining WAL prefix. The second writes new snapshot segments and publishes their manifest. The evaluator checks replica agreement, recovery-point satisfaction, acknowledged-data preservation, WAL validity, and durability.

Reversing the sequence fails: rebuilding the backup before catch-up preserves the stale backup. Catching up without rebuilding also fails. The tests execute these cases; they do not merely compare a recommendation string with an expected answer.

## Adjacent failure: delayed manifest

In `delayed-manifest`, the replica does catch up and the new snapshot is complete. The published manifest still points to the older snapshot. More replication work does not fix that pointer. Recovery must publish the verified current manifest and restore all referenced segments.

These faults can share a symptom—restored data behind the primary—while requiring different evidence and repairs. This is why a useful SRE benchmark should evaluate causal state, not just exception classification.

## Scope

This is a deterministic simulation with real WAL and snapshot files, not a claim about any AWS service implementation. The recorded investigator is fixture-aware rules code. The experiment demonstrates the consistency counterexample and evaluation mechanics; model reasoning is a separate experiment using the same evidence interface.
