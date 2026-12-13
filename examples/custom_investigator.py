"""Run from the repository root: python3 -m examples.custom_investigator.

A deliberately incomplete investigator shows how failed evidence coverage is scored.
"""
from pathlib import Path

from incident_bench.contracts import Diagnosis
from incident_bench.evaluation import run_one
from incident_bench.runtime import local_lab


class MetricsOnlyInvestigator:
    name = "example-metrics-only"
    usage = {"input_tokens": 0, "output_tokens": 0}

    def investigate(self, incident, tools):
        result = tools.call("inspect_metrics", {"component": "replication"})
        lag = next(o for o in result["observations"] if o["attributes"]["name"] == "replication_lag_positions")
        return Diagnosis(
            summary=f"Replica is behind by {lag['attributes']['value']} positions; backup evidence has not been inspected.",
            root_causes=["replication_lag"], affected_components=["replica"],
            evidence_ids=[lag["id"]], remediation=["wait_for_replica"],
        )


if __name__ == "__main__":
    with local_lab() as client:
        report = run_one(client, "replica-lag-backup", 7, MetricsOnlyInvestigator(),
                         output=Path(".incident-bench/example-results"))
        print(report["scores"])
        print(report["recovery"])
