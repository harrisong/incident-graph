# Agent and API contract

## Implement an investigator

An investigator implements `investigate(incident: dict, tools: ToolSession) -> Diagnosis`. The runner owns experiment creation, deadlines, private truth, evaluation, artifact persistence, and recovery. See [`examples/custom_investigator.py`](../examples/custom_investigator.py).

The public diagnosis has exactly five fields:

```json
{
  "summary": "Explain the causal chain using observed positions, times, and state.",
  "root_causes": ["replication_lag"],
  "affected_components": ["replica", "backup"],
  "evidence_ids": ["ev-0013", "ev-0014", "ev-0015"],
  "remediation": ["wait_for_replica", "rebuild_backup"]
}
```

The IDs above illustrate the format; query the run for its actual evidence. The complete schema and vocabulary live in `incident_bench/contracts.py`. A healthy diagnosis has empty root causes and affected components, supported by healthy-state evidence.

## Diagnostic tools

| Tool | Observation kind |
| --- | --- |
| `query_logs` | `log` |
| `inspect_metrics` | `metric` |
| `retrieve_traces` | `trace` |
| `inspect_database` | `database` |
| `inspect_backups` | `backup` |
| `review_deployments` | `deployment` |
| `historical_incidents` | `history` |

Each accepts optional `component` (exact match), `query` (case-insensitive JSON substring), `limit` (1–100, default 50), and `cursor` (offset, default 0). Responses contain `observations`, `total`, and `next_cursor` (`null` at the end). Results are stable within a run.

Each observation includes an ID, kind, component, simulated timestamp, message, and typed attributes. IDs are local to a run. Historical incidents and deployments include unrelated healthy/resolved events to discourage automatic blame.

### HTTP example

```bash
export LAB_ADMIN_TOKEN=local-benchmark-token-change-me
curl -s http://localhost:8081/v1/runs \
  -H "X-Admin-Token: $LAB_ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"scenario":"replica-lag-backup","seed":7}'

# Use the returned run_id. No evaluator credential is sent to this endpoint.
curl -s http://localhost:8081/v1/runs/RUN_ID/query \
  -H 'Content-Type: application/json' \
  -d '{"tool":"inspect_backups","arguments":{"limit":50}}'
```

## Laboratory endpoints

| Method | Path | Access |
| --- | --- | --- |
| GET | `/health` | Version, Java runtime and JAR hash |
| GET | `/metrics` | Prometheus operational metrics |
| GET | `/v1/scenarios` | Evaluator token |
| POST | `/v1/runs` | Evaluator token; body `{scenario, seed}` |
| GET | `/v1/runs/<id>/incident` | Random run ID |
| POST | `/v1/runs/<id>/query` | Random run ID; bounded diagnostic query |
| GET | `/v1/runs/<id>/truth` | Evaluator token; never an agent tool |
| POST | `/v1/runs/<id>/recover` | Evaluator token; body `{actions: [...]}` |

The admin header is `X-Admin-Token`; the server requires `LAB_ADMIN_TOKEN` of at least 16 characters. The local runner generates a random credential for its JVM. Compose uses the explicitly documented local-development default. A random run ID grants read access to that run's synthetic telemetry. There is no tenant/RBAC layer.

The server returns 400 for invalid arguments, 403 for absent/incorrect evaluator credentials, 404 for unknown runs/routes, and 409 when the 1,000-resident-run limit is reached. JSON request bodies are bounded to 64 KiB.

## Model adapters

`--agent ollama` uses `/api/chat` with native tool-call argument objects. `--agent openai` uses `/chat/completions` and stringified function arguments. Both expose the same seven tools plus `submit_diagnosis`. A model finishes by submitting a valid diagnosis as the only tool call in that turn. Invalid schemas are returned as tool errors and can be corrected within the remaining turn budget.

Model settings:

| Setting | Default |
| --- | --- |
| `--max-calls` | 20 attempted diagnostic calls |
| `--max-seconds` | 120 seconds of investigator wall time |
| `--max-steps` | 12 model turns |
| `--max-tokens` | 16,000 cumulative reported input/output tokens |
| Per-response output ceiling | 2,048 tokens |
| Temperature | 0 |

Use `MODEL_NAME`, `MODEL_BASE_URL`, and `MODEL_API_KEY` to configure the CLI. `OPENAI_API_KEY` is accepted as a fallback. The model receives synthetic benchmark telemetry. Provider authorization headers are not serialized into reports. Provider errors retain their HTTP status but omit the provider's raw error body. If usage is missing from any response, aggregate report usage is unknown (`null`).

Adapters have protocol-level tests using scripted responses and share the actual diagnostic HTTP client. Published baseline experiments do not demonstrate a particular LLM's compatibility or performance; record a real model run before making that claim.

## Results API

`python3 -m incident_bench serve --reports DIRECTORY` serves:

- `/`: static dashboard.
- `/api/runs`: concise completed-run rows, including incorrect and errored runs.
- `/api/runs/<uuid>`: full persisted report, including post-evaluation truth and replay checks.

The dashboard displays run reports, not infrastructure-only setup failures. Those remain in the batch's `summary.json`, whose denominator is authoritative for a published batch. A dashboard covering several directories aggregates the reports currently in view; it is not a cross-model significance test.

## Static publication

`python3 -m incident_bench export --reports evaluation/reports --output build/site` exports the same dashboard, a concise `data/runs.json` index, and one complete `data/<uuid>.json` per report. It retains failed runs and post-evaluation evidence. Relative URLs support a GitHub Pages project subpath. The published site is read-only; new benchmark executions still use the lab and CLI.

The repository's Pages workflow verifies recorded hashes/scores and export tests before deployment. Configure GitHub Pages with **GitHub Actions** as its build source. Public dashboard: <https://harrisong.github.io/incident-graph/>.
