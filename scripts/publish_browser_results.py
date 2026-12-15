"""Copy actual Playwright-exported browser reports after independent Python verification.

Usage: python3 scripts/publish_browser_results.py browser/test-results evaluation/reports/browser-postgres
"""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from incident_bench.contracts import Diagnosis
from incident_bench.dashboard import load_reports
from incident_bench.evaluation import canonical_hash, summarize
from incident_bench.scoring import score
from incident_bench.storage import write_json


def main():
    source, output = map(Path, sys.argv[1:])
    reports = load_reports(source)
    if not reports or any(r.get("system_backend") != "browser-postgres" for r in reports):
        raise ValueError("Expected browser-generated run reports")
    if output.exists() and any(output.glob("*.json")):
        raise ValueError("Choose a fresh output directory to preserve the previous experiment")
    for report in reports:
        diagnosis = Diagnosis.parse(report["diagnosis"]) if report["diagnosis"] else None
        if report["fixture_sha256"] != canonical_hash({"observations": report["observations"], "truth": report["ground_truth"]}):
            raise ValueError("Fixture hash mismatch: " + report["run_id"])
        if report["scores"] != score(diagnosis, report["ground_truth"], set(report["retrieved_ids"]), report["recovery"]):
            raise ValueError("Score mismatch: " + report["run_id"])
    for report in reports:
        write_json(output / f"{report['run_id']}.json", report)
    summary = summarize(reports)
    summary["experiment"] = "Chromium browser validation: 12 scenario reference runs, manual positive/negative controls, and repeat-seed reproducibility checks. Not a model comparison."
    summary["environment"] = reports[0]["environment"]
    write_json(output / "summary.json", summary)
    print(json.dumps({"reports": len(reports), "failed_runs": summary["failed_runs"], "output": str(output)}, indent=2))


if __name__ == "__main__":
    main()
