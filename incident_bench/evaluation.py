from datetime import datetime, timezone
import hashlib
import json
import math
import os
import platform
from pathlib import Path
import statistics
import subprocess
import time

from . import __version__
from .client import DiagnosticClient, EvaluatorClient, request_json
from .contracts import Diagnosis
from .observability import ObservabilityClient, ObservabilityConfig
from .runtime import ROOT
from .scoring import score
from .storage import write_json
from .tools import TOOL_DESCRIPTIONS, ToolSession


def canonical_hash(value) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def source_hash() -> str:
    digest = hashlib.sha256()
    paths = sorted([*(ROOT / "simulator/src").rglob("*.java"), *(ROOT / "incident_bench").glob("*.py")])
    for path in paths:
        digest.update(str(path.relative_to(ROOT)).encode() + b"\0" + path.read_bytes())
    return digest.hexdigest()


def provenance(client: EvaluatorClient | None = None) -> dict:
    try:
        java = subprocess.run(["java", "-version"], capture_output=True, text=True, check=False)
        java_version = (java.stderr or java.stdout).splitlines()[0]
    except (OSError, IndexError):
        java_version = None
    jar = Path(os.environ.get("SIMULATOR_JAR", ROOT / "build/simulator.jar"))
    simulator = client.health() if client and hasattr(client, "health") else request_json(client.base_url + "/health") if client else None
    return {"benchmark_version": __version__, "dataset_version": (simulator or {}).get("dataset_version", "stateful-v0.1"),
            "source_sha256": source_hash(), "python": platform.python_version(), "platform": platform.platform(),
            "local_java": java_version, "simulator": simulator,
            "local_jar_sha256": hashlib.sha256(jar.read_bytes()).hexdigest() if jar.exists() else None}


def run_one(client: EvaluatorClient, scenario: str, seed: int, agent, *,
            output: Path, max_calls: int = 20, max_seconds: float = 120, environment: dict | None = None,
            observability: ObservabilityConfig | None = None) -> dict:
    # Creation failures are experiment failures too; the batch layer records them.
    window_start = time.time() - 5
    created = client.create(scenario, seed)
    run_id = created["run_id"]
    diagnostic = client.diagnostic(run_id) if hasattr(client, "diagnostic") else DiagnosticClient(client.base_url, run_id)
    investigator_client = ObservabilityClient(client.base_url, run_id, observability, window_start) if observability else diagnostic
    tools = ToolSession(investigator_client, max_calls=max_calls, max_seconds=max_seconds)
    diagnosis = None
    error = None
    started = None
    telemetry_setup = None
    try:
        if observability:
            telemetry_setup = {"status": "incomplete"}
            telemetry_setup = investigator_client.prepare(created["telemetry"])
        started = tools.started = time.monotonic()
        diagnosis = Diagnosis.parse(agent.investigate(created["incident"], tools).to_dict())
        tools.check_time()
    except Exception as failure:
        diagnosis = None
        error = {"type": type(failure).__name__, "message": str(failure)[:1000]}
    elapsed = time.monotonic() - started if started is not None else 0
    truth = client.truth(run_id)
    recovery = None
    if diagnosis is not None:
        try:
            recovery = client.recover(run_id, diagnosis.remediation)
        except Exception as failure:
            error = {"type": type(failure).__name__, "message": "Recovery failed: " + str(failure)[:900]}
    # Evaluator-only export, performed after the investigation timer stops. Never added to retrieved IDs.
    observations = client.export_observations(run_id) if hasattr(client, "export_observations") else []
    for name in (() if hasattr(client, "export_observations") else TOOL_DESCRIPTIONS):
        cursor = 0
        while True:
            page = diagnostic.query(name, {"cursor": cursor, "limit": 100})
            observations.extend(page["observations"])
            if page["next_cursor"] is None:
                break
            cursor = page["next_cursor"]
    observations.sort(key=lambda o: o["id"])
    config = getattr(agent, "config", None)
    report = {
        "schema_version": 1, "run_id": run_id, "created_at": datetime.now(timezone.utc).isoformat(),
        "scenario": scenario, "seed": seed, "agent": agent.name, "incident": created["incident"],
        "system_backend": created.get("system_backend", "java-model"), "execution": created.get("execution"),
        "tool_backend": tools.backend, "telemetry_setup": telemetry_setup,
        "agent_config": ({"provider": config.provider, "model": config.model, "max_steps": config.max_steps,
                          "max_tokens": config.max_tokens, "max_output_tokens": config.max_output_tokens,
                          "temperature": config.temperature} if config else {}),
        "budgets": {"max_tool_calls": max_calls, "max_seconds": max_seconds},
        "diagnosis": diagnosis.to_dict() if diagnosis else None, "error": error,
        "scores": score(diagnosis, truth, set(tools.observations), recovery), "recovery": recovery,
        "measurements": {"diagnosis_latency_seconds": elapsed, "tool_calls": len(tools.calls),
                         "retrieved_observations": len(tools.observations),
                         "token_usage": agent.usage if getattr(agent, "usage_reported", True) else None},
        "retrieved_ids": sorted(tools.observations), "tool_trace": tools.calls,
        "model_transcript": getattr(agent, "transcript", []), "observations": observations,
        "ground_truth": truth, "fixture_sha256": canonical_hash({"observations": observations, "truth": truth}),
        "environment": environment or provenance(client),
    }
    write_json(output / f"{run_id}.json", report)
    return report


def summarize(reports: list[dict], failed_runs: list[dict] | None = None) -> dict:
    failures = failed_runs or []
    count = len(reports) + len(failures)
    def mean_score(key):
        return sum(float(r["scores"][key]) for r in reports) / count if count else 0.0
    latencies = sorted(r["measurements"]["diagnosis_latency_seconds"] for r in reports)
    return {"schema_version": 1, "attempted_runs": count, "completed_reports": len(reports),
            "failed_runs": count - sum(r["scores"]["grounded_success"] for r in reports),
            "errored_runs": len(failures) + sum(r["error"] is not None for r in reports),
            "root_cause_accuracy": mean_score("root_cause_exact"), "root_cause_macro_f1": mean_score("root_cause_f1"),
            "evidence_macro_f1": mean_score("evidence_f1"), "grounded_success_rate": mean_score("grounded_success"),
            "recovery_success_rate": mean_score("recovery_success"), "remediation_safety_rate": mean_score("remediation_safety"),
            "false_positive_components": sum(len(r["scores"]["false_positive_components"]) for r in reports),
            "median_diagnosis_seconds": statistics.median(latencies) if latencies else None,
            "p95_diagnosis_seconds": latencies[max(0, math.ceil(0.95 * len(latencies)) - 1)] if latencies else None,
            "mean_tool_calls": statistics.mean(r["measurements"]["tool_calls"] for r in reports) if reports else None,
            "runs": [{"run_id": r["run_id"], "scenario": r["scenario"], "seed": r["seed"], "agent": r["agent"],
                      "scores": r["scores"], "measurements": r["measurements"], "error": r["error"]} for r in reports],
            "infrastructure_failures": failures}
