# The entire incident laboratory in a browser

**Live:** <https://harrisong.github.io/incident-graph/lab/>

Three independent PostgreSQL engines, twelve fault schedules, SQL investigation, pg_dump, restore, evidence scoring, and recovery all execute on the visitor's device. GitHub Pages serves static files; it does not host a database or execute an investigation.

## Try the experiment

1. Choose **Backup from a stale replica**, seed `7`, and click **Start experiment**.
2. Advance with **Next step**. Seven rows are committed and replayed, replication pauses, and the primary commits two additional rows.
3. Finish the schedule. Primary SQL has nine rows; replica and restored SQL each have seven.
4. In **SQL workbench**, run `SELECT version();` or `SELECT * FROM incident_status;` on each database. The engine identifies itself as PostgreSQL compiled for WebAssembly; `native_physical_standby` is false because these are independent instances with application-log delivery.
5. In **Evidence**, query the event store and select the lag, backup position, and primary watermark observations. Expand attributes to inspect the actual values.
6. In **Recovery**, test `rebuild_backup → wait_for_replica`. It fails. Test `wait_for_replica → rebuild_backup`; the restored rows then agree with the primary.
7. Submit a cause, affected components, explanation, selected citations, and ordered plan in **Diagnosis**. Alternatively, run the explicitly fixture-aware reference investigator.
8. Download the actual `.sql` dump and the JSON report. Each graded attempt is retained independently in IndexedDB, including failed diagnoses. Reload the page and replay a seed from the local history.

## Run locally

Build tooling requires Node.js 22.12+ and npm. Running the built app requires only a modern browser and static HTTP/HTTPS hosting.

```bash
npm ci --prefix browser
npm run build --prefix browser

# Optional: put the recorded benchmark viewer alongside the live browser lab.
python3 -m incident_bench export --reports evaluation/reports --output build/site
python3 -m http.server 8080 --directory build/site
```

Open <http://localhost:8080/lab/>. The regular `python3 -m incident_bench serve` command also serves `/lab/` once the browser build exists in the checkout.

The Compose dashboard image includes the same static build at `/lab/`. Docker only serves these browser assets; the visitor's three PostgreSQL/WASM engines still execute locally in the browser.

For development, `npm run dev --prefix browser` starts Vite. Production output is `build/site/lab/`; its relative assets also work below a GitHub Pages project prefix. No API keys, Docker, Java, PostgreSQL installation, or database network ports are needed by the browser lab.

## Architecture

```text
Browser main thread
  UI / step controls / SQL editor / evidence selection / recovery plan
  IndexedDB: independently saved complete run reports
  Service Worker: versioned static-asset cache
             │ typed request/reply messages
             ▼
Single dedicated Web Worker
  deterministic scheduler + investigation tools + private causal facts
  ├── PGlite primary engine   [incident schema | recovery schema]
  ├── PGlite replica engine   [incident schema | recovery schema]
  └── PGlite restored engine  [incident schema | recovery schema]
             │
       WebAssembly pg_dump → SQL artifact → PostgreSQL restore transaction
```

- **PGlite 0.6.3** supplies real PostgreSQL, its parser/planner/executor, catalogs, transactions, constraints, and virtual filesystem. The pinned build reports PostgreSQL 19.0; the app reads the version from SQL at runtime.
- **PGlite Tools 0.5.3** supplies the actual WebAssembly `pg_dump` binary. Its output header supplies the recorded pg_dump version.
- **TypeScript** schedules application-level failures and executes SQL mutations. Java-compatible seeded workload generation preserves the familiar seed-7 nine-row example.
- **Vite** bundles the app, worker, Wasm, filesystem data, and dependency licenses. The lockfile pins dependencies. A source SHA-256 covering browser code/configuration and lockfile is embedded in generated reports.

One worker serializes incoming commands because each PGlite engine has a single exclusive connection. Three independent engine instances provide separate SQL catalogs, tables, and transaction state. The worker owns all database capabilities; the UI handles controls and presentation. An explicit stop/reset operation terminates the worker and releases the active experiment.

## What is real, and what is modeled?

| Capability | Browser implementation |
| --- | --- |
| PostgreSQL instances | Three independently instantiated PostgreSQL/WASM engines |
| SQL and transactions | Actual PostgreSQL execution, catalogs, constraints, and role permissions |
| Backup | Actual pg_dump of the experiment's accounts table, plus a SHA-256 of the returned SQL bytes |
| Full restore | Execute that SQL in a transaction in the third engine; reconcile SQL counts, sums, and MD5 row fingerprints |
| Partial restore | Import only two of three checksummed row segments into PostgreSQL |
| Replication | Ordered application-log replay through SQL into the independent replica engine |
| Network partition | Disabled delivery in the worker-local replication scheduler |
| WAL corruption | Damage a CRC32-protected application-log payload stored in PostgreSQL, not PostgreSQL's internal WAL |
| Early acknowledgement / crash | Application force markers and SQL reconstruction from the forced prefix; not a browser/OS power-loss test |
| Storage exhaustion | Explicit application-log record limit; not filling browser storage |
| Duplicate delivery | Actual repeated SQL payment effects reconciled against a unique-message ledger |
| Lost update | Two prescribed reads followed by two blind SQL UPDATEs; no multi-connection concurrency claim |
| Metrics and logs | Events stored in a real PostgreSQL JSONB table; bounded query-language subsets compile into local SQL |
| Recovery isolation | Fresh `recovery` schemas in all three engines, preserving original `incident` tables and evidence |

The Docker PostgreSQL backend remains the physical-streaming-replication and native pg_dump/pg_restore experiment. The browser backend is labeled **`browser-postgres` / `browser-v0.1`**. Its results are not interchangeable with the Java model or native PostgreSQL backend.

### Why explicitly clean up after pg_dump?

The Wasm tool shares its PGlite engine's single connection. It can leave a read-only snapshot and settings such as restrictions on non-system views. The adapter ends the snapshot and resets session settings in a `finally` block before the next replay write or SQL investigation. Browser tests caught both a rejected schema reset and an inaccessible diagnostic view before this cleanup was added.

## Investigation and scoring

The manual investigator has 20 diagnostic calls. Failed calls also consume the budget. The evidence tab's automatic query after scenario completion counts as a call. The reference investigator starts a separate bounded session and makes one broad SQL-backed event query; it is fixture-aware rules code, not an LLM. Its call count should not be compared with the native three-product investigator as though retrieval selectivity were identical.

Root-cause, citation, false-positive, structured-plan, and recovery scores follow the Python evaluator's definitions. A correct cause with no selected citations fails grounded success. Recovery actions execute in order against a fresh reproduction. All original database fingerprints are checked again after recovery.

Canonical complete telemetry rows earn citation IDs. Arbitrary SQL projections are exploratory: `SELECT * FROM accounts` helps investigate, but does not itself manufacture an accepted event reference. The telemetry table can be queried directly for complete canonical observations. Causal facts are disclosed in the graded report.

The SQL console runs SELECT/WITH queries under a SELECT-only role inside a rolled-back read-only transaction, with a 200-row result cap. PostgreSQL statement timeouts and a main-thread 10-second request deadline bound SQL work; exceeding the outer deadline terminates the worker. General experiment operations have a three-minute deadline.

### Local metric and log queries

```promql
incident_lab_replication_lag_positions{benchmark_run_id="$RUN_ID"} > 0
```

```logql
{service_name="incident-lab-backup"} | benchmark_run_id="$RUN_ID" |= "Snapshot object persisted"
```

The metric subset supports a metric name, label selectors, and an optional numeric comparison. The log subset supports stream selectors, metadata filters, substring filters, and regex filters. These compile into parameterized PostgreSQL queries over the event table. Regex execution uses PostgreSQL's regex engine; this is not a complete RE2/PromQL/LogQL implementation. Unsupported syntax fails explicitly. Native Prometheus, Loki, and Jaeger are exercised through the separate Docker backend.

## Persistence, offline use, and boundaries

Database instances live in worker memory. Reloading does not pretend the old SQL engines survived: the saved report can be inspected or its scenario/seed can be replayed. Each evaluation has a new report UUID plus a `source_run_id`, so a failed diagnosis is not overwritten by a later successful attempt.

The production Service Worker caches the versioned application, worker, Wasm, and filesystem assets. After **Offline cache ready**, a reload can boot three fresh engines and run pg_dump while offline. Chromium tests exercise this with networking disabled. Nothing is uploaded by a run; the only normal network requests fetch static app assets. Explicit source/documentation links navigate to GitHub.

The runtime downloads about 17 MB of uncompressed static assets on first use and requires enough memory for three PostgreSQL modules plus pg_dump. A desktop Chromium runtime and a 390px responsive viewport are tested; viewport tests do not establish low-memory mobile-device support. No cross-origin-isolation headers are required.

This is a transparent local learning/evaluation environment. Client-side code and selected fault schedules are visible, so it is not an adversarial hidden benchmark. A fixture SHA verifies report content consistency, not authenticity. Browser-report import validates the fixture hash and recomputed scores; a fresh seed replay is needed to re-execute recovery. The existing recorded benchmark viewer displays server-backend reports as well as published browser reports. Import inside the live laboratory accepts its own browser report format.

## Reproduce the checks

```bash
npm ci --prefix browser
npm run build --prefix browser
npm exec --prefix browser -- playwright install chromium
npm test --prefix browser
python3 -m incident_bench rescore browser/test-results
```

The browser suite executes all twelve fault families and their successful recovery plans, incorrect recovery orderings, policy-only repairs, SQL reads and rejected writes, row limits, local query parsers, failed diagnoses, report hash validation, IndexedDB reloads, offline boot, responsive layout, and same-seed fixture/dump reproducibility. It exports actual reports; the Python evaluator independently re-scores those artifacts.

Source map: `browser/src/database.ts` owns the engines and dump adapter; `lab.ts` implements stateful schedules and invariant checks; `investigation.ts` provides bounded tools, scoring, and the reference investigator; `worker.ts` serializes commands; `main.ts` renders the laboratory; `persistence.ts` saves completed reports.
