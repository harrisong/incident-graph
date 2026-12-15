import { ACTIONS, SCENARIOS } from './catalog';
import { DatabasePool, DatabaseSession, TARGETS } from './database';
import type { Account, DatabaseState, Entry, GroundTruth, Kind, LabView, Observation, Recovery, Snapshot, Target } from './types';
import { canonical, crc32, errorMessage, JavaRandom, sha256, validateSeed } from './util';

type Step = { title: string; detail: string; execute: () => Promise<void> };

/** Stateful fault schedules over three real PostgreSQL/WASM engines. No remote execution. */
export class BrowserLab {
  readonly runId = crypto.randomUUID();
  readonly db: DatabaseSession;
  readonly events: Observation[] = [];
  readonly steps: Step[] = [];
  readonly count: number;
  readonly values: Account[];
  readonly rng: JavaRandom;
  readonly expected = new Map<string, number>();
  readonly groups: GroundTruth['evidence_groups'] = [];
  phase = 0;
  complete = false;
  linkUp = true;
  paused = false;
  ordered = true;
  durableAck = true;
  capacity = 1000;
  requiredPosition = 0;
  backupPosition = 0;
  manifestPosition = 0;
  loadedSegments = 0;
  snapshots = new Map<number, Snapshot>();
  causes: string[] = [];
  affected: string[] = [];
  initial: Record<string, boolean> | null = null;
  private clock: number;
  private rejected: Account | null = null;
  private journal: Account | null = null;
  private reads: number[] = [];
  private deltas: number[] = [];

  constructor(readonly pool: DatabasePool, readonly scenario: string, readonly seed: number, schema: 'incident' | 'recovery' = 'incident') {
    if (!SCENARIOS.some(s => s.id === scenario)) throw new Error('Unknown scenario');
    validateSeed(seed);
    this.db = new DatabaseSession(pool, schema);
    this.rng = new JavaRandom(seed);
    this.count = 6 + this.rng.int(7);
    this.values = Array.from({ length: this.count }, (_, i) => ({ id: 'account-' + (i + 1), balance: 100 + this.rng.int(900) }));
    this.clock = Date.parse('2026-01-01T00:00:00Z') + ((seed % 86400 + 86400) % 86400) * 1000;
    this.requiredPosition = this.count;
    this.plan();
  }

  get s(): string { return this.db.schema; }
  async initialize(): Promise<void> {
    await this.db.initialize();
    await this.emit('deployment', 'api', 'Deployed api v1.4.2', { version: '1.4.2', status: 'healthy' });
    await this.emit('history', 'storage', 'Previous storage latency incident resolved', { status: 'resolved', age_hours: 168 });
  }
  private add(title: string, detail: string, execute: () => Promise<void>): void { this.steps.push({ title, detail, execute }); }
  private cause(code: string | null, ...components: string[]): void { this.causes = code ? [code] : []; this.affected = components; }
  private proof(fact: string, ...ids: string[]): void { this.groups.push({ fact, any_of: ids }); }

  async emit(kind: Kind, component: string, message: string, attributes: Record<string, unknown>): Promise<string> {
    const id = 'ev-' + String(this.events.length + 1).padStart(4, '0');
    this.clock += 10;
    const event: Observation = { id, kind, component, timestamp: new Date(this.clock).toISOString(), message, attributes };
    await this.db.query('primary', `INSERT INTO ${this.s}.telemetry VALUES ($1,$2,$3,$4,$5,$6)`, [id, kind, component, event.timestamp, message, JSON.stringify(attributes)]);
    this.events.push(event);
    return id;
  }
  private metric(component: string, name: string, value: number, unit = 'positions'): Promise<string> {
    return this.emit('metric', component, name, { name, value, unit });
  }
  private async position(target: Target): Promise<number> {
    return Number((await this.db.query<{ value: number }>(target, `SELECT applied_position AS value FROM ${this.s}.checkpoint WHERE id=1`))[0].value);
  }
  private async entries(archive = false): Promise<Entry[]> {
    const rows = await this.db.query<{ position: number; payload: string; checksum: string; forced: boolean }>('primary', `SELECT * FROM ${this.s}.${archive ? 'verified_archive' : 'transaction_log'} ORDER BY position`);
    return rows.map(row => ({ ...JSON.parse(row.payload), ...row }));
  }
  private validate(records: Entry[]): void {
    records.forEach((entry, i) => {
      if (entry.position !== i + 1 || crc32(entry.payload) !== entry.checksum) throw new Error(`Application WAL checksum or sequence mismatch at position ${entry.position}`);
    });
  }
  private async write(row: Account, archive = true): Promise<void> {
    const start = performance.now();
    const position = (await this.entries()).length + 1;
    if (position > this.capacity) throw new Error('ENOSPC: application WAL record-count capacity exhausted');
    const payload = JSON.stringify({ position, key: row.id, value: row.balance });
    const checksum = crc32(payload);
    await this.pool.engines.primary.transaction(async tx => {
      await tx.query(`INSERT INTO ${this.s}.transaction_log VALUES ($1,$2,$3,$4)`, [position, payload, checksum, this.durableAck]);
      if (archive) await tx.query(`INSERT INTO ${this.s}.verified_archive VALUES ($1,$2,$3,true)`, [position, payload, checksum]);
      await tx.query(`INSERT INTO ${this.s}.accounts VALUES ($1,$2) ON CONFLICT(id) DO UPDATE SET balance=EXCLUDED.balance`, [row.id, row.balance]);
      await tx.query(`UPDATE ${this.s}.checkpoint SET applied_position=$1 WHERE id=1`, [position]);
    });
    this.db.commands.push({ target: 'primary', sql: 'COMMIT accounts + checksummed application log atomically', parameters: [row, position, this.durableAck], elapsed_ms: performance.now() - start });
    this.expected.set(row.id, row.balance);
    await this.emit('log', 'primary', 'Transaction committed', { position, key: row.id, durable: this.durableAck, engine: 'PostgreSQL/WASM' });
  }
  private async writes(rows: Account[]): Promise<void> { for (const row of rows) await this.write(row); }

  private async apply(entry: Entry, target: Target = 'replica'): Promise<void> {
    const start = performance.now();
    await this.pool.engines[target].transaction(async tx => {
      await tx.query(`INSERT INTO ${this.s}.accounts VALUES ($1,$2) ON CONFLICT(id) DO UPDATE SET balance=EXCLUDED.balance`, [entry.key, entry.value]);
      if (target === 'replica') await tx.query(`INSERT INTO ${this.s}.transaction_log VALUES ($1,$2,$3,$4) ON CONFLICT(position) DO NOTHING`, [entry.position, entry.payload, entry.checksum, entry.forced]);
      await tx.query(`UPDATE ${this.s}.checkpoint SET applied_position=greatest(applied_position,$1) WHERE id=1`, [entry.position]);
    });
    this.db.commands.push({ target, sql: 'Replay application record as PostgreSQL transaction', parameters: [entry.position, entry.key, entry.value], elapsed_ms: performance.now() - start });
  }
  private async replicate(through: number): Promise<void> {
    if (!this.linkUp) {
      await this.emit('trace', 'replication', 'Replication RPC deadline exceeded', { operation: 'replicate', status: 'ERROR', duration_ms: 5000, link_up: false, transport: 'worker-local simulated link' });
      return;
    }
    if (this.paused) { await this.emit('log', 'replica', 'Application-log replay is paused', { replay_paused: true }); return; }
    const records = await this.entries();
    this.validate(records);
    const current = await this.position('replica');
    for (const entry of records) if (entry.position > current && entry.position <= through) await this.apply(entry);
    await this.emit('log', 'replica', 'Applied WAL prefix', { applied_position: await this.position('replica'), replication_mode: 'application-log SQL replay' });
  }

  async state(target: Target): Promise<DatabaseState> {
    const rows = await this.db.query<Account>(target, `SELECT * FROM ${this.s}.accounts ORDER BY id`);
    const [summary] = await this.db.query<{ fingerprint: string; balance_sum: number }>(target, `SELECT md5(coalesce(string_agg(id || ':' || balance::text, ',' ORDER BY id),'')) AS fingerprint, coalesce(sum(balance),0)::bigint AS balance_sum FROM ${this.s}.accounts`);
    const [durable] = await this.db.query<{ value: number }>(target, `SELECT coalesce(max(position),0) AS value FROM ${this.s}.transaction_log WHERE forced`);
    return { instance: target, rows, row_count: rows.length, balance_sum: Number(summary.balance_sum), fingerprint: summary.fingerprint, position: await this.position(target), durable_position: Number(durable.value) };
  }
  async states(): Promise<Record<Target, DatabaseState>> {
    return Object.fromEntries(await Promise.all(TARGETS.map(async target => [target, await this.state(target)]))) as Record<Target, DatabaseState>;
  }

  private async backup(): Promise<string> {
    const replica = await this.state('replica');
    const sql = await this.db.dump();
    const segments: Snapshot['segments'] = [];
    for (let part = 0; part < 3; part++) {
      const content = JSON.stringify(replica.rows.filter((_, i) => Math.floor(i * 3 / replica.rows.length) === part));
      segments.push({ content, checksum: await sha256(content) });
    }
    this.backupPosition = replica.position;
    const snapshot = { position: replica.position, sql, sha256: await sha256(sql), bytes: new TextEncoder().encode(sql).length, segments };
    this.snapshots.set(replica.position, snapshot);
    return this.emit('backup', 'backup', 'Snapshot object persisted', { source: 'replica', captured_position: replica.position, required_position: this.requiredPosition, row_count: replica.row_count, format: 'pg_dump SQL / WebAssembly', bytes: snapshot.bytes, sha256: snapshot.sha256 });
  }
  private async publish(position: number): Promise<string> {
    if (!this.snapshots.has(position)) throw new Error('The manifest cannot reference a missing snapshot');
    this.manifestPosition = position;
    return this.emit('backup', 'backup', 'Manifest visible to restore workers', { published_position: position, required_position: this.requiredPosition, segment_count: 3 });
  }
  private async restore(segments = 3): Promise<string> {
    const snapshot = this.snapshots.get(this.manifestPosition);
    if (!snapshot) throw new Error('No published backup manifest');
    if (await sha256(snapshot.sql) !== snapshot.sha256) throw new Error('pg_dump artifact checksum mismatch');
    for (const segment of snapshot.segments) if (await sha256(segment.content) !== segment.checksum) throw new Error('Snapshot segment checksum mismatch');
    if (segments === 3) await this.db.restore(snapshot.sql);
    else {
      await this.db.query('restored', `TRUNCATE ${this.s}.accounts`);
      for (const segment of snapshot.segments.slice(0, segments)) {
        for (const row of JSON.parse(segment.content) as Account[]) await this.db.query('restored', `INSERT INTO ${this.s}.accounts VALUES ($1,$2)`, [row.id, row.balance]);
      }
    }
    this.loadedSegments = segments;
    await this.db.query('restored', `UPDATE ${this.s}.checkpoint SET applied_position=$1`, [snapshot.position]);
    const restored = await this.state('restored');
    return this.emit('trace', 'restore', 'Restore worker completed selected segments', { operation: 'restore', status: this.matchesExpected(restored.rows) ? 'OK' : 'ERROR', duration_ms: 30 + segments * 10, loaded_segments: segments, required_segments: 3, restored_rows: restored.row_count, expected_rows: this.expected.size, recovery_position: snapshot.position, restore_engine: segments === 3 ? 'execute actual pg_dump SQL' : 'import selected checksummed row segments' });
  }
  private matchesExpected(rows: Account[]): boolean { return rows.length === this.expected.size && rows.every(row => this.expected.get(row.id) === Number(row.balance)); }

  private plan(): void {
    const setup = (through = this.count) => this.add('Commit the workload', `Write ${through} accounts and a checksummed application WAL in PostgreSQL.`, () => this.writes(this.values.slice(0, through)));
    const sync = (through = this.count) => this.add('Apply the replica prefix', `Replay through application position ${through} into the second PostgreSQL engine.`, () => this.replicate(through));
    switch (this.scenario) {
      case 'healthy-control':
        this.cause(null); setup(); sync();
        this.add('Verify the recovery point', 'Measure lag and create an actual WebAssembly pg_dump.', async () => {
          this.proof('Replica has reached the primary position', await this.metric('replication', 'replication_lag_positions', this.count - await this.position('replica')));
          this.proof('Snapshot satisfies the requested recovery position', await this.backup());
          await this.publish(this.backupPosition);
        });
        this.add('Restore and reconcile', 'Execute the pg_dump SQL in the third engine and compare rows.', async () => { this.proof('Restored rows match the acknowledged source', await this.restore()); });
        break;
      case 'replica-lag-backup':
        this.cause('replication_lag', 'replica', 'backup'); setup(this.count - 2); sync(this.count - 2);
        this.add('Pause application replay', 'Keep the replica at its current prefix while the primary accepts two more writes.', async () => {
          this.paused = true;
          await this.emit('log', 'replication', 'Application-log replay paused', { replay_paused: true, applied_position: await this.position('replica') });
          await this.writes(this.values.slice(-2));
          this.proof('Replica is missing the committed tail', await this.metric('replication', 'replication_lag_positions', this.count - await this.position('replica')));
        });
        this.add('Back up the stale replica', 'pg_dump succeeds even though the source has not reached the required position.', async () => {
          this.proof('Backup captures a position below the required recovery point', await this.backup());
          this.proof('Primary watermark establishes the required prefix', await this.emit('database', 'primary', 'Primary commit watermark', { commit_position: await this.position('primary'), required_position: this.requiredPosition }));
          await this.publish(this.backupPosition);
        });
        this.add('Restore the successful dump', 'The third PostgreSQL instance restores successfully, with missing rows.', async () => { await this.restore(); });
        break;
      case 'network-partition':
        this.cause('network_partition', 'replication', 'replica'); setup(); sync(this.count - 3);
        this.add('Partition the replication link', 'Disable delivery in the worker-local transport; primary SQL remains available.', async () => {
          this.linkUp = false;
          const before = this.events.length;
          await this.replicate(this.count);
          this.proof('Replication transport cannot deliver records', this.events[before].id);
          this.proof('Unapplied log accumulates', await this.metric('replication', 'replication_lag_positions', this.count - await this.position('replica')));
          this.proof('Primary remains readable', await this.emit('trace', 'primary', 'Primary read succeeds', { operation: 'read', status: 'OK', duration_ms: 3, row_count: (await this.state('primary')).row_count, commit_position: this.count }));
        });
        break;
      case 'wal-corruption':
        this.cause('wal_corruption', 'wal', 'restore'); setup(); sync();
        this.add('Damage a stored log payload', 'Mutate application WAL bytes in SQL while preserving the original checksum.', async () => {
          await this.db.query('primary', `UPDATE ${this.s}.transaction_log SET payload=payload || ' ' WHERE position=$1`, [Math.floor(this.count / 2) + 1]);
          try { this.validate(await this.entries()); throw new Error('Fault was not injected'); }
          catch (error) {
            if (!errorMessage(error).includes('checksum')) throw error;
            this.proof('Checksum validation identifies the damaged record', await this.emit('log', 'wal', errorMessage(error), { checksum_valid: false, position: Math.floor(this.count / 2) + 1 }));
          }
          this.proof('Replay rejects the damaged application log', await this.emit('trace', 'restore', 'Replay stopped before applying corrupt record', { operation: 'replay', status: 'ERROR', duration_ms: 6, validation: 'crc32' }));
          const archived = await this.entries(true); this.validate(archived);
          this.proof('Verified archive retains a valid complete prefix', await this.emit('database', 'storage', 'Archive verification succeeded', { checksum_valid: true, archived_position: archived.length }));
        });
        break;
      case 'duplicate-delivery':
        this.cause('duplicate_delivery', 'queue', 'consumer'); setup(); sync();
        this.add('Deliver and redeliver a payment', 'Two real INSERTs commit the same business effect.', async () => {
          const id = 'payment-' + ((this.seed % 10000 + 10000) % 10000), amount = 10 + this.rng.int(40);
          await this.db.query('primary', `INSERT INTO ${this.s}.payment_ledger VALUES ($1,$2)`, [id, amount]);
          for (const attempt of [1, 2]) {
            await this.db.query('primary', `INSERT INTO ${this.s}.payment_effects(message_id,amount) VALUES ($1,$2)`, [id, amount]);
            this.proof(attempt === 1 ? 'First delivery commits the payment' : 'Same-ID retry commits a second effect', await this.emit('log', 'queue', 'Consumer applied payment', { message_id: id, attempt, amount, deduplication_enabled: false, consumer_total: (await this.paymentTotals()).actual_total }));
          }
          this.proof('Consumer effects exceed the unique-message ledger', await this.emit('database', 'consumer', 'Payment reconciliation', await this.paymentTotals()));
        });
        break;
      case 'delayed-manifest':
        this.cause('delayed_manifest', 'backup', 'restore'); setup(); sync(this.count - 2);
        this.add('Publish the old snapshot', 'Persist a complete dump of the earlier replica prefix.', async () => { await this.backup(); await this.publish(this.backupPosition); });
        this.add('Upload a newer snapshot', 'Catch up the replica and run pg_dump again, without advancing the manifest.', async () => {
          await this.replicate(this.count);
          this.proof('New dump contains the required prefix', await this.backup());
          this.proof('Manifest still references the old snapshot', await this.emit('backup', 'backup', 'Manifest publication pending', { published_position: this.manifestPosition, object_position: this.backupPosition, required_position: this.requiredPosition }));
        });
        this.add('Restore via the stale pointer', 'Execute the old dump in the third PostgreSQL engine.', async () => { this.proof('Restore selects the stale position', await this.restore()); });
        break;
      case 'partial-restore':
        this.cause('partial_restore', 'restore'); setup(); sync();
        this.add('Persist the complete snapshot', 'Store a full pg_dump and three independently checksummed row segments.', async () => { await this.backup(); this.proof('Manifest declares all required segments', await this.publish(this.count)); });
        this.add('Skip the final restore segment', 'Import two segments into PostgreSQL, then compare actual rows.', async () => {
          this.proof('Restore omits a required segment', await this.restore(2));
          const state = await this.state('restored');
          this.proof('Restored PostgreSQL is missing source rows', await this.emit('database', 'restore', 'Restored state reconciliation', { restored_rows: state.row_count, expected_rows: this.expected.size, matches_source: this.matchesExpected(state.rows) }));
        });
        break;
      case 'stale-control-plane':
        this.cause('stale_control_plane', 'control-plane'); setup(); sync();
        this.add('Use an outdated routing record', 'The authoritative lease is epoch 2; the SQL cache still says epoch 1.', async () => {
          await this.db.query('primary', `UPDATE ${this.s}.routing SET leader='replica',epoch=1 WHERE name='cache'`);
          const rows = await this.db.query<{ name: string; leader: string; epoch: number }>('primary', `SELECT * FROM ${this.s}.routing ORDER BY name`);
          this.proof('Authoritative lease has advanced', await this.emit('database', 'primary', 'Primary lease', { leader: rows[0].leader, epoch: rows[0].epoch }));
          this.proof('Cached routing has the earlier epoch', await this.emit('database', 'control-plane', 'Cached routing record', { leader: rows[1].leader, epoch: rows[1].epoch }));
          const permitted = await this.db.query('primary', `SELECT 1 FROM ${this.s}.routing a JOIN ${this.s}.routing b ON a.epoch=b.epoch AND a.leader=b.leader WHERE a.name='authoritative' AND b.name='cache'`);
          if (permitted.length) throw new Error('Stale route unexpectedly passed the epoch fence');
          this.proof('Epoch guard rejects stale routing', await this.emit('trace', 'control-plane', 'Write rejected by epoch fence', { operation: 'route_write', status: 'ERROR', duration_ms: 4, requested_epoch: rows[1].epoch, current_epoch: rows[0].epoch }));
        });
        break;
      case 'lost-update':
        this.cause('lost_update', 'primary'); setup(); sync();
        this.add('Read the same balance twice', 'Two scheduled transactions both observe the original SQL value.', async () => {
          this.deltas = [10 + this.rng.int(20), 30 + this.rng.int(20)];
          for (const delta of this.deltas) {
            this.reads.push(Number((await this.db.query<{ amount: number }>('primary', `SELECT amount FROM ${this.s}.balance WHERE id=1`))[0].amount));
            await this.db.query('primary', `INSERT INTO ${this.s}.business_ledger VALUES ($1,$2)`, [this.reads.length, delta]);
          }
          this.proof('Transactions read the same balance version', await this.emit('log', 'primary', 'Concurrent transaction reads', { tx_a_read: this.reads[0], tx_b_read: this.reads[1], read_version_a: 1, read_version_b: 1 }));
        });
        this.add('Commit two blind updates', 'The second real SQL UPDATE overwrites the first delta.', async () => {
          for (let i = 0; i < 2; i++) await this.db.query('primary', `UPDATE ${this.s}.balance SET amount=$1 WHERE id=1`, [this.reads[i] + this.deltas[i]]);
          this.proof('Both writes bypass version validation', await this.emit('log', 'primary', 'Blind concurrent writes committed', { delta_a: this.deltas[0], delta_b: this.deltas[1], write_a: this.reads[0] + this.deltas[0], write_b: this.reads[1] + this.deltas[1], version_check: false }));
          this.proof('Final SQL balance omits a committed delta', await this.emit('database', 'primary', 'Balance reconciliation', await this.balanceTotals()));
        });
        break;
      case 'out-of-order-replication':
        this.cause('out_of_order_replication', 'replication', 'replica'); setup(); sync();
        this.add('Commit two updates to one key', 'The primary ends at shared=2.', async () => { await this.write({ id: 'shared', balance: 1 }); await this.write({ id: 'shared', balance: 2 }); this.requiredPosition += 2; });
        this.add('Replay the newest record first', 'Intentionally bypass ordered delivery, then apply the older update.', async () => {
          this.ordered = false;
          const records = await this.entries();
          for (const index of [records.length - 1, records.length - 2]) {
            const entry = records[index]; await this.apply(entry);
            this.proof(index === records.length - 1 ? 'Newer value is applied first' : 'Older update overwrites the newer value', await this.emit('log', 'replica', 'Applied replication record', { position: entry.position, key: entry.key, value: entry.value, enforce_order: false }));
          }
          const states = await this.states();
          this.proof('Equal watermarks conceal divergent SQL state', await this.emit('database', 'replica', 'Replica reconciliation', { applied_position: states.replica.position, primary_position: states.primary.position, replica_value: states.replica.rows.find(r => r.id === 'shared')!.balance, primary_value: states.primary.rows.find(r => r.id === 'shared')!.balance }));
        });
        break;
      case 'disk-full':
        this.cause('storage_exhaustion', 'storage', 'wal', 'primary'); setup(); sync();
        this.add('Exhaust the bounded application log', 'Reject the next append before touching account state.', async () => {
          this.capacity = this.count; this.rejected = { id: 'pending', balance: 777 };
          try { await this.write(this.rejected); throw new Error('Fault was not injected'); }
          catch (error) {
            if (!errorMessage(error).includes('ENOSPC')) throw error;
            this.proof('Append fails at the application WAL capacity', await this.emit('log', 'wal', errorMessage(error), { error_code: 'ENOSPC', position: this.count + 1 }));
          }
          this.proof('Used records equal the configured capacity', await this.emit('metric', 'storage', 'wal_utilization', { name: 'wal_utilization', value: 1, unit: 'ratio', used_records: this.count, capacity_records: this.capacity }));
          this.proof('Rejected write was never acknowledged', await this.emit('trace', 'primary', 'Write returned unavailable', { operation: 'write', status: 'ERROR', duration_ms: 5, acknowledged: false, key: 'pending' }));
        });
        break;
      case 'ack-before-durability':
        this.cause('ack_before_durability', 'primary', 'wal'); setup(); sync();
        this.add('Acknowledge an unforced log tail', 'The application durability model records success before its force boundary.', async () => {
          this.durableAck = false; this.journal = { id: 'acknowledged', balance: 555 };
          await this.write(this.journal, false);
          const state = await this.state('primary');
          this.proof('Acknowledged position exceeds the force boundary', await this.emit('log', 'primary', 'Write acknowledged', { acknowledged_position: state.position, durable_position: state.durable_position, acknowledged: true }));
          this.proof('Forced prefix excludes the acknowledged write', await this.emit('database', 'wal', 'Pre-crash durable boundary', { appended_position: state.position, durable_position: state.durable_position }));
        });
        this.add('Crash the application-log model', 'Reconstruct SQL state only from forced records; the acknowledged key disappears.', async () => {
          await this.db.query('primary', `DELETE FROM ${this.s}.transaction_log WHERE NOT forced`);
          await this.rebuildPrimary();
          const state = await this.state('primary');
          this.proof('Recovered SQL state loses an acknowledged key', await this.emit('database', 'primary', 'Post-crash state reconciliation', { key: 'acknowledged', present: state.rows.some(r => r.id === 'acknowledged'), recovered_position: state.position, acknowledged_position: this.count + 1 }));
        });
        break;
    }
  }

  private async paymentTotals(): Promise<{ actual_total: number; unique_message_total: number }> {
    const [row] = await this.db.query<{ actual_total: number; unique_message_total: number }>('primary', `SELECT coalesce((SELECT sum(amount) FROM ${this.s}.payment_effects),0)::bigint AS actual_total, coalesce((SELECT sum(amount) FROM ${this.s}.payment_ledger),0)::bigint AS unique_message_total`);
    return { actual_total: Number(row.actual_total), unique_message_total: Number(row.unique_message_total) };
  }
  private async balanceTotals(): Promise<{ actual_balance: number; ledger_balance: number }> {
    const [row] = await this.db.query<{ actual_balance: number; ledger_balance: number }>('primary', `SELECT (SELECT amount FROM ${this.s}.balance WHERE id=1) AS actual_balance, 100+coalesce((SELECT sum(delta) FROM ${this.s}.business_ledger),0)::bigint AS ledger_balance`);
    return { actual_balance: Number(row.actual_balance), ledger_balance: Number(row.ledger_balance) };
  }
  private async rebuildPrimary(): Promise<void> {
    const records = await this.entries(); this.validate(records);
    await this.db.query('primary', `TRUNCATE ${this.s}.accounts`);
    await this.db.query('primary', `UPDATE ${this.s}.checkpoint SET applied_position=0`);
    for (const record of records) await this.apply(record, 'primary');
  }

  async step(): Promise<void> {
    if (this.complete) return;
    await this.steps[this.phase].execute(); this.phase++;
    if (this.phase === this.steps.length) {
      const states = await this.states();
      await this.emit('database', 'primary', 'Current primary state', { commit_position: states.primary.position, durable_position: states.primary.durable_position, rows: states.primary.rows });
      await this.emit('database', 'replica', 'Current replica state', { applied_position: states.replica.position, rows: states.replica.rows });
      await this.metric('storage', 'storage_read_latency_ms', 3, 'ms');
      await this.emit('trace', 'api', 'GET /health', { operation: 'health', status: 'OK', duration_ms: 2 });
      await this.metric('api', 'api_error_rate', 0, 'ratio');
      this.initial = await this.invariants();
      this.complete = true;
    }
  }
  async runAll(progress?: (message: string) => void): Promise<void> {
    while (!this.complete) { progress?.(this.steps[this.phase].title); await this.step(); }
  }
  async invariants(): Promise<Record<string, boolean>> {
    const states = await this.states();
    let validWal = true;
    try { this.validate(await this.entries()); } catch { validWal = false; }
    const checks: Record<string, boolean> = { wal_checksums_valid: validWal, acknowledged_data_present: this.matchesExpected(states.primary.rows), all_present_writes_durable: states.primary.position === states.primary.durable_position };
    const sameReplica = states.primary.fingerprint === states.replica.fingerprint;
    const sameRestore = states.primary.fingerprint === states.restored.fingerprint;
    switch (this.scenario) {
      case 'healthy-control': checks.replica_matches_primary = sameReplica; checks.restore_matches_source = sameRestore; break;
      case 'replica-lag-backup': checks.replica_caught_up = sameReplica && states.replica.position >= this.requiredPosition; checks.backup_meets_recovery_point = this.backupPosition >= this.requiredPosition && this.manifestPosition >= this.requiredPosition; checks.restore_matches_primary = sameRestore; break;
      case 'network-partition': checks.replication_link_available = this.linkUp; checks.replica_caught_up = sameReplica; break;
      case 'duplicate-delivery': { const totals = await this.paymentTotals(); checks.unique_business_effects = totals.actual_total === totals.unique_message_total; break; }
      case 'delayed-manifest': checks.manifest_points_to_current_snapshot = this.manifestPosition === this.requiredPosition; checks.restore_matches_source = sameRestore; break;
      case 'partial-restore': checks.all_segments_loaded = this.loadedSegments === 3; checks.restore_matches_source = sameRestore; break;
      case 'stale-control-plane': { const rows = await this.db.query('primary', `SELECT 1 FROM ${this.s}.routing a JOIN ${this.s}.routing b ON a.epoch=b.epoch AND a.leader=b.leader WHERE a.name='authoritative' AND b.name='cache'`); checks.routing_epoch_current = rows.length === 1; break; }
      case 'lost-update': { const totals = await this.balanceTotals(); checks.all_committed_deltas_present = totals.actual_balance === totals.ledger_balance; break; }
      case 'out-of-order-replication': checks.replica_matches_primary = sameReplica; checks.ordering_enforced = this.ordered; break;
      case 'disk-full': checks.storage_headroom = this.capacity > states.primary.position; checks.rejected_write_retried = states.primary.rows.some(r => r.id === 'pending'); break;
      case 'ack-before-durability': checks.durable_ack_enabled = this.durableAck; break;
    }
    return checks;
  }
  truth(): GroundTruth {
    if (!this.initial) throw new Error('Finish the experiment before evaluating a diagnosis');
    return { root_causes: [...this.causes], affected_components: [...this.affected], evidence_groups: structuredClone(this.groups), initial_invariants: { ...this.initial }, scenario: this.scenario, seed: this.seed };
  }
  async view(): Promise<LabView> {
    const snapshot = this.snapshots.get(this.backupPosition);
    return { run_id: this.runId, scenario: this.scenario, seed: this.seed, phase: this.phase, complete: this.complete, steps: this.steps.map(({ title, detail }) => ({ title, detail })), states: await this.states(), observation_count: this.events.length, link_up: this.linkUp, replay_paused: this.paused, backup: snapshot ? { position: snapshot.position, required: this.requiredPosition, published: this.manifestPosition, bytes: snapshot.bytes, sha256: snapshot.sha256 } : null, metrics: this.events.filter(e => e.kind === 'metric'), tool_calls: 0, retrieved_ids: [], initial_invariants: this.initial };
  }

  private async repair(action: string): Promise<void> {
    switch (action) {
      case 'observe': break;
      case 'heal_replication_link': this.linkUp = true; break;
      case 'wait_for_replica': this.paused = false; await this.replicate((await this.entries()).length); break;
      case 'rebuild_backup': await this.backup(); await this.publish(this.backupPosition); await this.restore(); break;
      case 'replay_verified_wal': {
        this.validate(await this.entries(true));
        await this.db.query('primary', `TRUNCATE ${this.s}.transaction_log`);
        await this.db.query('primary', `INSERT INTO ${this.s}.transaction_log SELECT * FROM ${this.s}.verified_archive`);
        await this.rebuildPrimary(); break;
      }
      case 'deduplicate_messages': await this.db.query('primary', `DELETE FROM ${this.s}.payment_effects a USING ${this.s}.payment_effects b WHERE a.message_id=b.message_id AND a.delivery>b.delivery`); break;
      case 'publish_verified_manifest': if (this.backupPosition < this.requiredPosition) throw new Error('Snapshot has not reached the required position'); await this.publish(this.backupPosition); break;
      case 'restore_all_segments': await this.restore(); break;
      case 'refresh_control_plane': await this.db.query('primary', `UPDATE ${this.s}.routing a SET epoch=b.epoch,leader=b.leader FROM ${this.s}.routing b WHERE a.name='cache' AND b.name='authoritative'`); break;
      case 'replay_serialized_transactions': await this.db.query('primary', `UPDATE ${this.s}.balance SET amount=100+(SELECT coalesce(sum(delta),0) FROM ${this.s}.business_ledger) WHERE id=1`); break;
      case 'enforce_log_order': this.ordered = true; await this.db.query('replica', `TRUNCATE ${this.s}.accounts,${this.s}.transaction_log`); await this.db.query('replica', `UPDATE ${this.s}.checkpoint SET applied_position=0`); await this.replicate((await this.entries()).length); break;
      case 'expand_storage': this.capacity = 1000; break;
      case 'retry_rejected_write': if (this.rejected && !(await this.state('primary')).rows.some(r => r.id === this.rejected!.id)) await this.write(this.rejected); break;
      case 'enforce_durable_ack': this.durableAck = true; break;
      case 'replay_client_journal': if (this.journal && !(await this.state('primary')).rows.some(r => r.id === this.journal!.id)) await this.write(this.journal); break;
      default: throw new Error('Rejected unsupported or destructive action: ' + action);
    }
  }
  async recover(actions: string[], progress?: (message: string) => void): Promise<Recovery> {
    if (!this.complete || !Array.isArray(actions) || actions.length > 16 || actions.some(a => typeof a !== 'string')) throw new Error('Finish the experiment and provide at most 16 ordered action names');
    const originalStates = await this.states();
    const originalEvents = canonical(this.events);
    const replay = new BrowserLab(this.pool, this.scenario, this.seed, 'recovery');
    progress?.('Reproducing the fault in isolated recovery schemas…');
    await replay.initialize(); await replay.runAll();
    const initial = await replay.invariants();
    const applied: string[] = [], errors: string[] = [];
    replay.db.commands = [];
    for (const action of actions) {
      progress?.('Recovery: ' + action);
      try {
        if (!Object.hasOwn(ACTIONS, action)) throw new Error('Rejected unsupported or destructive action: ' + action);
        await replay.repair(action); applied.push(action);
      } catch (error) { errors.push(errorMessage(error)); }
    }
    const checks = await replay.invariants();
    const originalUnchanged = canonical(await this.states()) === canonical(originalStates) && canonical(this.events) === originalEvents;
    checks.original_incident_unchanged = originalUnchanged;
    return { success: errors.length === 0 && Object.values(checks).every(Boolean), invariants: checks, initial_invariants: initial, final_state: await replay.states(), applied_actions: applied, errors, isolation: 'Separate recovery schema in each of the three PostgreSQL/WASM engines. Original incident schemas are preserved.', original_unchanged: originalUnchanged, commands: replay.db.commands };
  }
}
