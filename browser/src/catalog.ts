import type { Scenario } from './types';

export const SCENARIOS: Scenario[] = [
  { id: 'healthy-control', name: 'Healthy control', category: 'Consistency', description: 'Prove that the replica, backup, and restored database agree.', mechanism: 'Commit a seeded workload, apply its complete log, run WebAssembly pg_dump, and execute that dump in the third PostgreSQL engine.' },
  { id: 'replica-lag-backup', name: 'Backup from a stale replica', category: 'Replication', description: 'A successful backup is missing acknowledged transactions.', mechanism: 'Pause application-log replay, commit two more rows, then pg_dump the stale replica and restore the resulting SQL into the third engine.' },
  { id: 'network-partition', name: 'Replication link partition', category: 'Availability', description: 'Writes succeed while replication falls behind.', mechanism: 'Disable the worker-local replication transport before the last three committed records can reach the second PostgreSQL engine.' },
  { id: 'wal-corruption', name: 'Corrupted application WAL', category: 'Integrity', description: 'Replay rejects a checksummed transaction record.', mechanism: 'Modify a persisted application-log payload in PostgreSQL without changing its checksum. PostgreSQL itself remains intact; the log validator must refuse the damaged record.' },
  { id: 'duplicate-delivery', name: 'Duplicate payment delivery', category: 'Idempotency', description: 'A retried message commits its business effect twice.', mechanism: 'Execute two real INSERTs into the payment-effects table for the same message ID, then compare the total with a unique-message ledger.' },
  { id: 'delayed-manifest', name: 'Delayed backup manifest', category: 'Backup', description: 'A fresh snapshot exists, but restore follows an old pointer.', mechanism: 'Produce two real pg_dump artifacts. Keep the manifest pointed at the old one and execute the old SQL against the restore engine.' },
  { id: 'partial-restore', name: 'Incomplete segment restore', category: 'Recovery', description: 'The recovery watermark looks current, but rows are missing.', mechanism: 'Capture three checksummed row segments and a real pg_dump. Import only two segments into PostgreSQL, then compare actual SQL row fingerprints.' },
  { id: 'stale-control-plane', name: 'Stale routing epoch', category: 'Control plane', description: 'An old routing record sends a write to the wrong epoch.', mechanism: 'Store an outdated leader epoch in the control-plane SQL table. A guarded write rejects the stale routing record before applying a business effect.' },
  { id: 'lost-update', name: 'Lost concurrent update', category: 'Isolation', description: 'Two accepted deltas produce only one balance update.', mechanism: 'Schedule two reads of the same SQL balance, followed by two blind UPDATEs. The final PostgreSQL row fails reconciliation with the committed business ledger.' },
  { id: 'out-of-order-replication', name: 'Out-of-order log replay', category: 'Ordering', description: 'Equal watermarks conceal different account values.', mechanism: 'Apply a newer log record to the replica before an older update to the same key. Both SQL transactions commit; the last stale UPDATE wins.' },
  { id: 'disk-full', name: 'Application WAL capacity', category: 'Storage', description: 'A write is rejected before acknowledgement.', mechanism: 'Enforce a record-count capacity on the application WAL stored in PostgreSQL. This is a bounded-capacity fault, not exhaustion of your browser storage.' },
  { id: 'ack-before-durability', name: 'Acknowledgement before force', category: 'Durability', description: 'The client receives success for a write lost on modeled crash.', mechanism: 'Mark the application-log tail unforced, then rebuild primary SQL state from its forced prefix. Repair must replay the missing client-journal entry and enable durable acknowledgements.' },
];

export const CAUSES = ['replication_lag', 'network_partition', 'wal_corruption', 'duplicate_delivery', 'delayed_manifest', 'partial_restore', 'stale_control_plane', 'lost_update', 'out_of_order_replication', 'storage_exhaustion', 'ack_before_durability'];
export const COMPONENTS = ['primary', 'replica', 'replication', 'wal', 'backup', 'restore', 'queue', 'consumer', 'storage', 'control-plane', 'api'];
export const ACTIONS: Record<string, string> = {
  observe: 'Observe without changing state',
  wait_for_replica: 'Resume replay and apply the available ordered log prefix',
  heal_replication_link: 'Restore the modeled replication transport',
  rebuild_backup: 'Run pg_dump on the current replica, publish it, and restore it',
  replay_verified_wal: 'Replace the damaged application log from its independent verified archive',
  deduplicate_messages: 'Reconcile payment effects against unique message IDs',
  publish_verified_manifest: 'Point the manifest at a snapshot meeting the required recovery position',
  restore_all_segments: 'Restore every segment referenced by the published manifest',
  refresh_control_plane: 'Refresh routing from the authoritative leader epoch',
  replay_serialized_transactions: 'Replay committed business deltas in order',
  enforce_log_order: 'Rebuild the replica from the ordered application log',
  expand_storage: 'Raise the application WAL record-count limit',
  retry_rejected_write: 'Retry the previously unacknowledged write',
  enforce_durable_ack: 'Require a force boundary before future acknowledgements',
  replay_client_journal: 'Replay an absent acknowledged write from the client journal',
};

export const SQL_PRESETS = [
  ['Current database state', 'SELECT * FROM incident_status;'],
  ['Account rows', 'SELECT * FROM accounts ORDER BY id;'],
  ['Actual PostgreSQL version', 'SELECT version(), current_database(), pg_is_in_recovery();'],
  ['Application WAL', 'SELECT position, payload, checksum, forced FROM transaction_log ORDER BY position;'],
  ['Payment effects', 'SELECT message_id, count(*) AS deliveries, sum(amount) AS total FROM payment_effects GROUP BY message_id;'],
  ['Business ledger', 'SELECT * FROM business_ledger ORDER BY tx_id;'],
  ['Control-plane state', 'SELECT * FROM routing ORDER BY name;'],
  ['Telemetry in PostgreSQL', 'SELECT id, kind, component, timestamp, message, attributes FROM telemetry ORDER BY id;'],
];
