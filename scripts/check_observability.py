"""Verify a completed Compose run reached the dashboard, Prometheus, Loki, and Jaeger.

Run after a container benchmark with the observability profile enabled.
"""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import urlopen


def get(url):
    with urlopen(url, timeout=15) as response:
        return json.load(response)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--reports", type=Path, default=Path("evaluation/reports/container-validation"))
    args = parser.parse_args()
    reports = []
    for path in sorted(args.reports.glob("*.json")):
        report = json.loads(path.read_text())
        if "ground_truth" in report:
            reports.append(report)
    if not reports:
        raise SystemExit("No completed reports found")
    run_id = reports[0]["run_id"]
    dashboard = get("http://localhost:8080/api/runs")
    dashboard_ids = {r["run_id"] for r in dashboard["runs"]}
    assert all(r["run_id"] in dashboard_ids for r in reports), "Dashboard is missing run reports"
    traces = get(f"http://localhost:16686/api/traces/{run_id.replace('-', '')}")["data"]
    assert traces and traces[0]["spans"], "Jaeger did not receive the run's trace spans"
    log_query = '{service_name=~"incident-lab-.+"} | benchmark_run_id="' + run_id + '"'
    logs = get("http://localhost:3100/loki/api/v1/query_range?" + urlencode({"query": log_query, "limit": 100}))["data"]["result"]
    assert logs, "Loki did not receive the run's evidence logs"
    metrics = get("http://localhost:9090/api/v1/query?" + urlencode({"query": "incident_lab_runs_total"}))["data"]["result"]
    assert metrics and float(metrics[0]["value"][1]) >= len(reports), "Prometheus did not scrape the completed runs"
    result = {"validated_at": datetime.now(timezone.utc).isoformat(), "checked_run_id": run_id,
              "batch_reports_visible": len(reports), "jaeger_spans": len(traces[0]["spans"]),
              "loki_streams": len(logs), "prometheus_run_counter": float(metrics[0]["value"][1]),
              "simulator": get("http://localhost:8081/health"), "all_checks_passed": True}
    (args.reports / "integration-checks.json").write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
