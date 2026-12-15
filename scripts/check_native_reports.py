"""Assert every Java scenario was investigated through the actual product APIs."""
import argparse
import json
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("reports", type=Path)
    args = parser.parse_args()
    reports = [json.loads(path.read_text()) for path in args.reports.glob("*.json") if path.name != "summary.json"]
    reports = [report for report in reports if "ground_truth" in report]
    assert len(reports) == 12, f"Expected all 12 scenarios, found {len(reports)}"
    assert len({r["scenario"] for r in reports}) == 12
    paths = {"query_prometheus": "/api/v1/query", "query_loki": "/loki/api/v1/query_range", "query_jaeger": "/api/traces/"}
    for report in reports:
        assert report["tool_backend"] == "observability"
        assert report["telemetry_setup"]["status"] == "ready"
        assert report["scores"]["grounded_success"], report["scenario"]
        assert {call["tool"] for call in report["tool_trace"]} == set(paths)
        for call in report["tool_trace"]:
            result = call["result"]
            assert result["source"]["path"].startswith(paths[call["tool"]])
            assert result["native_response"]["data"]
            assert result["observations"]
    print("Verified all 12 scenarios: native Prometheus, Loki, Jaeger requests, evidence, and successful recovery")


if __name__ == "__main__":
    main()
