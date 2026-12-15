# A real PostgreSQL incident: a successful backup with missing committed data

This backend runs **PostgreSQL 17.4**, not the Java state model. It starts three actual database servers in a private Docker network:

```text
client INSERTs → PostgreSQL primary → physical WAL streaming → PostgreSQL replica
                                                              │ pg_dump
                                                              ▼
                                                    custom-format archive
                                                              │ pg_restore
                                                              ▼
                                                    PostgreSQL restore target
```

## Reproduce

Requirements: Python 3.11+, Docker, and Docker Compose. Java is not required for this backend. Run from the repository checkout:

```bash
python3 -m incident_bench run replica-lag-backup \
  --system-backend postgres --agent rules --seed 7

python3 -m incident_bench benchmark --system-backend postgres \
  --agent rules --seeds 7 --output .incident-bench/postgres-rules

python3 -m incident_bench benchmark --system-backend postgres \
  --agent observe --seeds 7 --output .incident-bench/postgres-observe

python3 -m incident_bench serve --reports .incident-bench --port 8090
```

The PostgreSQL batch includes **two scenarios**: `healthy-control` and `replica-lag-backup`. The other ten families currently belong to the separate Java-model suite. Each context owns a uniquely named Compose project and its volumes, which are removed at the end. It publishes no database ports and does not connect to an existing database. Local trust authentication is confined to this disposable lab network.

Use `--agent ollama --model ...` or `--agent openai --model ...` with the same system backend to investigate with a model. Published rules/observe results validate the experiment; they are not model-reasoning results.

## Exact fault injection

1. Create `accounts(id integer PRIMARY KEY, balance bigint NOT NULL)` on the primary.
2. Insert a seeded prefix of N−2 rows. Wait until `pg_last_wal_replay_lsn()` on the replica reaches the primary's `pg_current_wal_flush_lsn()`.
3. On the **replica**, execute:

   ```sql
   SELECT pg_wal_replay_pause();
   SELECT pg_get_wal_replay_pause_state(); -- wait for 'paused'
   ```

4. Insert the last two rows on the **primary**, with `fsync=on` and `synchronous_commit=on`. These writes commit normally while the standby's replay remains paused.
5. Execute `pg_dump -U postgres -d incident --format=custom --schema=public --no-owner --no-acl` against the **replica**.
6. Stream the actual archive into `pg_restore --exit-on-error` on the third server.

**The fault target is PostgreSQL's standby WAL replay process.** Streaming can continue receiving WAL while applying it is paused. This experiment injects replay lag, not a network partition or disk-capacity failure.

The failure is observable in SQL: the primary has N rows, the replica N−2, and the restored database N−2. `pg_dump` and `pg_restore` both succeed. A backup job's exit code therefore cannot establish that the primary's acknowledged data is recoverable.

The healthy control uses the same workload and dump/restore commands, leaves replay running, and waits for the final LSN before the dump. All three row sets must agree.

## Real diagnostic tools

`query_postgres(target)` executes a fixed, public SQL diagnostic view via **psql**, as the SELECT-only `investigator` role, on `primary`, `replica`, or `restored`:

```sql
SELECT * FROM public.incident_status;
```

The view calculates:

- `row_count`: actual rows in `accounts`.
- `balance_sum`: actual sum of balances.
- `data_fingerprint`: MD5 of the ordered ID/value contents, for accidental divergence detection.
- `is_replica`: PostgreSQL's `pg_is_in_recovery()` result.
- `replay_paused`: PostgreSQL's replay-pause state, when running as a standby.

The complete view SQL is recorded in `execution.state_view_sql`. This is a bounded diagnostic query, not an unrestricted SQL agent benchmark. Every investigation call executes SQL again; if its diagnostic state differs from the initial capture, the run errors rather than attributing old evidence to changed state.

`inspect_pg_backup` exposes the actual archive's byte count and SHA-256, source replay LSN, primary committed LSN, and successful restore status. The evaluator retains workload, injection, dump, restore, and recovery commands. Tools receive no evaluator credential or expected cause.

## What gets scored

The fault run expects `replication_lag` and three causal facts:

1. Primary SQL establishes the complete committed row set.
2. Replica SQL shows paused replay and the missing tail.
3. Restored SQL shows that the real backup omits that same tail.

The investigator must retrieve and cite all three SQL observations. A rules baseline compares the actual row fingerprints; the observe-only baseline queries the primary and supplies no citations. The shared scorer evaluates cause correctness, evidence coverage, false blame, permitted actions, and recovery. [Score definitions →](score-guide.md)

## Recovery is a second database experiment

The evaluator starts a **different three-server Compose project**, recreates the same seeded failure, and applies the submitted actions:

| Action | PostgreSQL implementation |
| --- | --- |
| `observe` | Leave the databases unchanged |
| `wait_for_replica` | Execute `pg_wal_replay_resume()` and wait until replay reaches the primary flush LSN |
| `rebuild_backup` | Execute a fresh `pg_dump` from the replica and validate it by `pg_restore` into the independent restore target |

Final invariants require replay running, matching primary/replica row fingerprints, matching primary/restored fingerprints, and equal primary/restored row counts. Rebuilding the backup *before* resuming replay leaves the restored database stale and fails.

The original investigated databases are untouched by recovery. Its report includes both the original evidence and the recovery cluster's final SQL state and executed commands.

## Dashboard and reproducibility

The featured walkthrough prefers a recorded **Real PostgreSQL** run. It displays the exact pause command, actual row counts/fingerprints, three causal facts, citation badges, all score explanations, and before/after recovery checks. Use the **System** filter to select PostgreSQL or Java-model runs. Comparison buttons select the same system and tool backend.

Reports identify `system_backend: "postgres"`, `tool_backend: "postgres"`, dataset `postgres-v0.1`, PostgreSQL version, image digest, durability settings, SQL, archive hash, measurements, diagnosis, and post-evaluation truth. The seed reproduces the workload and fault schedule. Wall-clock timestamps, WAL LSNs, dump bytes and timing depend on real database execution; identical fixture hashes across repeated PostgreSQL runs are not promised. Offline `rescore` verifies each saved artifact's own hash and score calculation.

Implementation: [`postgres_lab.py`](../incident_bench/postgres_lab.py), [`postgres-lab.yml`](../infrastructure/postgres-lab.yml). This experiment tests real PostgreSQL replication/backup consistency under a deliberate administrative replay pause; it does not claim to reproduce spontaneous PostgreSQL corruption or validate all twelve modeled families against PostgreSQL.
