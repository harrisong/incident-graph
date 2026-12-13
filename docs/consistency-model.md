# Consistency, durability, and recovery model

## Commit and replication

The primary assigns strictly increasing WAL positions to single-key writes. A normal write appends a CRC32-protected record, forces the log, then updates the primary map. An independent durable archive is populated during the normal workload. Replica application normally consumes an ordered prefix of this WAL.

There is one primary and one asynchronous replica. A replica can be available while stale. A replica watermark is necessary but insufficient to establish state agreement: the out-of-order scenario intentionally produces equal watermarks and unequal values. There is no quorum, Raft/Paxos, leader election, MVCC, or linearizability claim.

## Backup correctness

The recovery requirement is an explicit WAL position, not “whatever the replica currently has.” Backup captures the replica's current state into three JSON segments, computes SHA-256 for each, and stores a snapshot metadata object identified by its position. Publishing the manifest is a separate state transition.

For a backup at `B` with required position `R`, correctness requires `B >= R`. A new complete object is insufficient if the published manifest still points to an older snapshot. Restore reads the actual manifest and stored segment files, validates their checksums, and reconstructs the key/value map. It must load every required segment and match the expected source state.

`partial-restore` omits the final segment, while `delayed-manifest` restores a complete but stale snapshot. The distinction is visible in segment counts, positions, and row reconciliation—not only in an exception message.

## Durability fault

Normal appends call `FileChannel.force(true)`. The early-ack fault appends without forcing, records a client success, then truncates the WAL to its last explicit force boundary in a deterministic crash simulation. This models allowed crash loss; it does not test a filesystem, a hardware power-loss event, or the operating system's page-cache behavior.

The independent client journal retains the intended acknowledged transaction. Recovery must enable durable acknowledgements and replay the missing transaction. A policy change alone does not recreate lost data. Replaying first and only then enabling the policy leaves the replay unforced and fails the final durability invariant. The journal is an explicit assumption; irretrievable data cannot be recovered by an agent.

CRC32 detects accidental WAL damage, not adversarial modifications. Recovery from corruption uses the independently persisted, validated archive. Backup segment integrity uses SHA-256; neither checksum is a substitute for replication or durable storage.

## Other stateful fault models

- **Network partition**: a disabled modeled replication link; primary reads remain available. No host firewall or real socket partition is injected.
- **Queue**: at-least-once delivery, with no deduplication in the faulty consumer. Reconciliation against the unique-message ledger repairs duplicated effects.
- **Control plane**: cached routing carries an old epoch. A fencing check rejects its write. This models stale distributed state, not lease timing or leader election.
- **Lost update**: a prescribed `read A, read B, write A, write B` schedule using a shared starting version. Serial business-ledger replay repairs the aggregate. This is a deterministic isolation counterexample rather than concurrent-thread stress testing.
- **Storage exhaustion**: a bounded number of WAL records, producing an `ENOSPC`-style rejection without filling the host disk. The rejected write was never acknowledged and can be retried after expanding capacity.

## Recovery invariants

All recoveries validate the primary WAL and preservation of acknowledged data. Additional checks depend on the fault: replication state agreement, backup position, manifest freshness, complete restoration, unique business effects, current routing epoch, committed deltas, storage headroom, or durable acknowledgements. The recovery endpoint executes the proposed actions **in order** and reports every invariant and action error.

A permitted action is not guaranteed appropriate for every scenario. Restoring from a valid but stale archive, for example, can fail the acknowledged-data invariant. Unsupported/destructive actions are recorded as rejected and cannot count as successful recovery.

The first release evaluates final-state repair of a deterministic incident. It does not prove future liveness under arbitrary schedules, recurring-fault prevention, performance at scale, or operational safety in a real database.
