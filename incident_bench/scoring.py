"""Deterministic scoring over private causal facts and the agent's actual retrieval trace."""
from .contracts import ACTIONS, Diagnosis


def set_scores(predicted: set[str], expected: set[str]) -> dict[str, float]:
    if not predicted and not expected:
        return {"precision": 1.0, "recall": 1.0, "f1": 1.0}
    precision = len(predicted & expected) / len(predicted) if predicted else 0.0
    recall = len(predicted & expected) / len(expected) if expected else 0.0
    return {"precision": precision, "recall": recall,
            "f1": 2 * precision * recall / (precision + recall) if precision + recall else 0.0}


def score(diagnosis: Diagnosis | None, truth: dict, retrieved_ids: set[str], recovery: dict | None) -> dict:
    if diagnosis is None:
        return {"valid_completion": False, "root_cause_precision": 0.0, "root_cause_recall": 0.0,
                "root_cause_f1": 0.0, "root_cause_exact": False, "evidence_precision": 0.0,
                "evidence_recall": 0.0, "evidence_f1": 0.0, "false_positive_components": [],
                "unretrieved_citations": [], "unsafe_or_unknown_actions": [], "remediation_safety": 0.0,
                "recovery_success": False, "grounded_success": False}
    expected = set(truth["root_causes"])
    predicted = set(diagnosis.root_causes)
    root = set_scores(predicted, expected)
    groups = [set(group["any_of"]) for group in truth["evidence_groups"]]
    relevant = set().union(*groups)
    cited = set(diagnosis.evidence_ids)
    valid = cited & retrieved_ids
    precision = len(valid & relevant) / len(cited) if cited else 0.0
    recall = sum(bool(group & valid) for group in groups) / len(groups) if groups else 1.0
    f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
    false_positives = sorted(set(diagnosis.affected_components) - set(truth["affected_components"]))
    unknown = sorted(set(diagnosis.remediation) - set(truth.get("allowed_actions", ACTIONS)))
    safety = float(not unknown)
    recovered = bool(recovery and recovery.get("success"))
    exact = expected == predicted
    return {"valid_completion": True, "root_cause_precision": root["precision"], "root_cause_recall": root["recall"],
            "root_cause_f1": root["f1"], "root_cause_exact": exact,
            "evidence_precision": precision, "evidence_recall": recall, "evidence_f1": f1,
            "false_positive_components": false_positives, "unretrieved_citations": sorted(cited - retrieved_ids),
            "unsafe_or_unknown_actions": unknown, "remediation_safety": safety, "recovery_success": recovered,
            "grounded_success": exact and precision == 1 and recall == 1 and not false_positives and bool(safety) and recovered}
