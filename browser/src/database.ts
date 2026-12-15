import { PGlite } from '@electric-sql/pglite';
import postgresUrl from '@electric-sql/pglite/pglite.wasm?url';
import initdbUrl from '@electric-sql/pglite/initdb.wasm?url';
import dataUrl from '@electric-sql/pglite/pglite.data?url';
import { pgDump } from '@electric-sql/pglite-tools/pg_dump';
import type { SqlCommand, Target } from './types';
import { errorMessage } from './util';

export const TARGETS: Target[] = ['primary', 'replica', 'restored'];

function statusView(schema: string): string {
  return `CREATE VIEW ${schema}.incident_status AS SELECT
    count(*)::integer AS row_count, coalesce(sum(balance),0)::bigint AS balance_sum,
    md5(coalesce(string_agg(id || ':' || balance::text, ',' ORDER BY id),'')) AS fingerprint,
    (SELECT applied_position FROM ${schema}.checkpoint WHERE id=1) AS applied_position,
    coalesce((SELECT max(position) FROM ${schema}.transaction_log),0) AS log_position,
    coalesce((SELECT max(position) FROM ${schema}.transaction_log WHERE forced),0) AS durable_position,
    pg_is_in_recovery() AS native_physical_standby FROM ${schema}.accounts;
    GRANT SELECT ON ${schema}.incident_status TO investigator;`;
}

async function dumpDatabase(pg: PGlite, args: string[]): Promise<File> {
  try { return await pgDump({ pg, args }); }
  finally {
    // pg_dump uses the engine's single connection and can leave its read-only snapshot open.
    // End that transaction before the next replication write or experiment reset.
    await pg.exec('ROLLBACK; RESET ALL; RESET ROLE;');
  }
}
export class DatabasePool {
  readonly engines = {} as Record<Target, PGlite>;
  version = '';
  dumpVersion = '';
  async boot(progress: (message: string) => void): Promise<void> {
    progress('Downloading and compiling PostgreSQL WebAssembly…');
    const fetchBytes = async (url: string) => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Could not download PostgreSQL asset: HTTP ${response.status}`);
      return response;
    };
    const [pgliteWasmModule, initdbWasmModule, fsBundle] = await Promise.all([
      fetchBytes(postgresUrl).then(r => r.arrayBuffer()).then(bytes => WebAssembly.compile(bytes)),
      fetchBytes(initdbUrl).then(r => r.arrayBuffer()).then(bytes => WebAssembly.compile(bytes)),
      fetchBytes(dataUrl).then(r => r.blob()),
    ]);
    for (const target of TARGETS) {
      progress(`Starting ${target} PostgreSQL engine (${TARGETS.indexOf(target) + 1}/3)…`);
      const pg = await PGlite.create({ pgliteWasmModule, initdbWasmModule, fsBundle });
      this.engines[target] = pg;
      await pg.exec('CREATE ROLE investigator NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;');
    }
    this.version = (await this.engines.primary.query<{ version: string }>('SELECT version()')).rows[0].version;
    // Load pg_dump's own WASM before reporting ready; subsequent experiments can run offline.
    progress('Preparing WebAssembly pg_dump…');
    const warmupDump = await dumpDatabase(this.engines.replica, ['--schema=public', '--no-owner', '--no-acl']);
    this.dumpVersion = (await warmupDump.text()).match(/Dumped by pg_dump version ([^\r\n]+)/)?.[1] || 'unknown';
  }
  async close(): Promise<void> {
    for (const pg of Object.values(this.engines)) if (!pg.closed) await pg.close();
  }
}

export class DatabaseSession {
  commands: SqlCommand[] = [];
  constructor(readonly pool: DatabasePool, readonly schema: 'incident' | 'recovery') {}

  async query<T = Record<string, unknown>>(target: Target, sql: string, parameters: unknown[] = []): Promise<T[]> {
    const start = performance.now();
    const command: SqlCommand = { target, sql, parameters, elapsed_ms: 0 };
    this.commands.push(command);
    try { return (await this.pool.engines[target].query<T>(sql, parameters)).rows; }
    catch (error) { command.error = errorMessage(error); throw error; }
    finally { command.elapsed_ms = Math.round((performance.now() - start) * 1000) / 1000; }
  }
  async exec(target: Target, sql: string): Promise<void> {
    const start = performance.now();
    const command: SqlCommand = { target, sql, parameters: [], elapsed_ms: 0 };
    this.commands.push(command);
    try { await this.pool.engines[target].exec(sql); }
    catch (error) { command.error = errorMessage(error); throw error; }
    finally { command.elapsed_ms = Math.round((performance.now() - start) * 1000) / 1000; }
  }
  async initialize(): Promise<void> {
    const s = this.schema;
    for (const target of TARGETS) await this.exec(target, `
      DROP SCHEMA IF EXISTS ${s} CASCADE; CREATE SCHEMA ${s};
      CREATE TABLE ${s}.accounts (id text PRIMARY KEY, balance bigint NOT NULL);
      CREATE TABLE ${s}.transaction_log (position integer PRIMARY KEY, payload text NOT NULL, checksum text NOT NULL, forced boolean NOT NULL);
      CREATE TABLE ${s}.verified_archive (LIKE ${s}.transaction_log INCLUDING ALL);
      CREATE TABLE ${s}.checkpoint (id integer PRIMARY KEY CHECK(id=1), applied_position integer NOT NULL DEFAULT 0);
      INSERT INTO ${s}.checkpoint VALUES (1,0);
      CREATE TABLE ${s}.payment_ledger (message_id text PRIMARY KEY, amount bigint NOT NULL);
      CREATE TABLE ${s}.payment_effects (delivery integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, message_id text NOT NULL, amount bigint NOT NULL);
      CREATE TABLE ${s}.business_ledger (tx_id integer PRIMARY KEY, delta bigint NOT NULL);
      CREATE TABLE ${s}.balance (id integer PRIMARY KEY, amount bigint NOT NULL); INSERT INTO ${s}.balance VALUES (1,100);
      CREATE TABLE ${s}.routing (name text PRIMARY KEY, leader text NOT NULL, epoch integer NOT NULL);
      INSERT INTO ${s}.routing VALUES ('authoritative','primary',2),('cache','primary',2);
      CREATE TABLE ${s}.telemetry (id text PRIMARY KEY, kind text NOT NULL, component text NOT NULL, timestamp text NOT NULL, message text NOT NULL, attributes jsonb NOT NULL);
      ${statusView(s)}
      GRANT USAGE ON SCHEMA ${s} TO investigator;
      GRANT SELECT ON ALL TABLES IN SCHEMA ${s} TO investigator;
    `);
  }
  async dump(): Promise<string> {
    const start = performance.now();
    const args = [`--table=${this.schema}.accounts`, '--no-owner', '--no-acl'];
    const dump = await dumpDatabase(this.pool.engines.replica, args);
    this.commands.push({ target: 'replica', sql: 'pg_dump (WebAssembly) ' + args.join(' '), parameters: [], elapsed_ms: performance.now() - start });
    return dump.text();
  }
  async restore(sql: string): Promise<void> {
    const pg = this.pool.engines.restored;
    const start = performance.now();
    await pg.transaction(async tx => {
      await tx.exec(`DROP TABLE ${this.schema}.accounts CASCADE;`);
      await tx.exec(sql);
      await tx.exec(statusView(this.schema));
      await tx.exec(`GRANT SELECT ON ${this.schema}.accounts TO investigator;`);
    });
    this.commands.push({ target: 'restored', sql: 'Restore pg_dump SQL in transaction', parameters: [sql], elapsed_ms: performance.now() - start });
  }
  async readOnly(target: Target, sql: string): Promise<{ rows: Record<string, unknown>[]; fields: string[]; truncated: boolean }> {
    const input = sql.trim().replace(/;\s*$/, '');
    if (input.length > 12000 || !/^(select|with)\b/i.test(input)) throw new Error('The investigation console accepts SELECT and read-only WITH queries.');
    const start = performance.now();
    let result;
    try {
      result = await this.pool.engines[target].transaction(async tx => {
        await tx.exec(`SET TRANSACTION READ ONLY; SET LOCAL ROLE investigator; SET LOCAL search_path = ${this.schema}, pg_catalog; SET LOCAL statement_timeout = '1500ms';`);
        const queried = await tx.query<Record<string, unknown>>(`SELECT * FROM (${input}) AS browser_query LIMIT 201`);
        await tx.rollback();
        return queried;
      });
    } finally {
      this.commands.push({ target, sql: input, parameters: [], elapsed_ms: performance.now() - start });
    }
    return { rows: result.rows.slice(0, 200), fields: result.fields.map(f => f.name), truncated: result.rows.length > 200 };
  }
}
