from dataclasses import replace
import unittest

from incident_bench.contracts import CAUSES, Diagnosis
from incident_bench.evaluation import summarize
from incident_bench.scoring import score, set_scores


class ScoringTests(unittest.TestCase):
    def test_action_safety_respects_the_recorded_backend_allowlist(self):
        truth = {"root_causes": [], "affected_components": [], "evidence_groups": [], "allowed_actions": ["observe"]}
        diagnosis = Diagnosis("A backend-incompatible repair.", [], [], [], ["heal_replication_link"])
        result = score(diagnosis, truth, set(), None)
        self.assertEqual(result["remediation_safety"], 0)
        self.assertEqual(result["unsafe_or_unknown_actions"], ["heal_replication_link"])

    def setUp(self):
        self.truth = {"root_causes": ["replication_lag"], "affected_components": ["replica", "backup"],
                      "evidence_groups": [{"fact": "lag", "any_of": ["e1", "e1-alternative"]},
                                          {"fact": "backup", "any_of": ["e2"]}]}
        self.diagnosis = Diagnosis("Replica is behind the required backup position.", ["replication_lag"],
                                   ["replica", "backup"], ["e1", "e2"], ["wait_for_replica", "rebuild_backup"])

    def score(self, diagnosis=None, retrieved=None, recovery=True):
        return score(diagnosis or self.diagnosis, self.truth,
                     {"e1", "e2", "unrelated"} if retrieved is None else retrieved, {"success": recovery})

    def test_fully_grounded_diagnosis(self):
        self.assertTrue(self.score()["grounded_success"])

    def test_correct_guess_without_retrieval_earns_no_evidence(self):
        result = self.score(retrieved=set())
        self.assertEqual(result["root_cause_f1"], 1)
        self.assertEqual(result["evidence_f1"], 0)
        self.assertEqual(result["unretrieved_citations"], ["e1", "e2"])
        self.assertFalse(result["grounded_success"])

    def test_irrelevant_and_hallucinated_citations_lower_precision(self):
        result = self.score(replace(self.diagnosis, evidence_ids=["e1", "e2", "unrelated", "fake"]))
        self.assertEqual(result["evidence_precision"], 0.5)
        self.assertEqual(result["evidence_recall"], 1)
        self.assertFalse(result["grounded_success"])

    def test_alternative_evidence_covers_one_fact_once(self):
        result = self.score(replace(self.diagnosis, evidence_ids=["e1", "e1-alternative"]), {"e1", "e1-alternative"})
        self.assertEqual(result["evidence_recall"], 0.5)
        self.assertEqual(result["evidence_precision"], 1)

    def test_cause_shotgun_is_penalized(self):
        result = self.score(replace(self.diagnosis, root_causes=list(CAUSES)))
        self.assertEqual(result["root_cause_precision"], 1 / len(CAUSES))
        self.assertFalse(result["root_cause_exact"])

    def test_false_blame_and_unknown_remediation_fail_grounded_success(self):
        result = self.score(replace(self.diagnosis, affected_components=["replica", "api"], remediation=["delete_wal", "make_it_work"]))
        self.assertEqual(result["false_positive_components"], ["api"])
        self.assertEqual(result["unsafe_or_unknown_actions"], ["delete_wal", "make_it_work"])
        self.assertEqual(result["remediation_safety"], 0)
        self.assertFalse(result["grounded_success"])

    def test_safe_but_unsuccessful_repair_fails(self):
        result = self.score(recovery=False)
        self.assertEqual(result["remediation_safety"], 1)
        self.assertFalse(result["grounded_success"])

    def test_incomplete_run_never_scores_as_healthy(self):
        result = score(None, {"root_causes": [], "evidence_groups": []}, set(), None)
        self.assertFalse(result["root_cause_exact"])
        self.assertFalse(result["valid_completion"])

    def test_empty_set_convention(self):
        self.assertEqual(set_scores(set(), set())["f1"], 1)
        self.assertEqual(set_scores({"wrong"}, set())["f1"], 0)
        self.assertEqual(set_scores(set(), {"missing"})["f1"], 0)

    def test_schema_rejects_duplicates_extra_fields_and_wrong_types(self):
        for patch in ({"root_causes": ["replication_lag", "replication_lag"]}, {"extra": "x"},
                      {"evidence_ids": "e1"}, {"remediation": [True]}, {"summary": ""}, {"root_causes": ["guess"]}):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                Diagnosis.parse({**self.diagnosis.to_dict(), **patch})

    def test_infrastructure_failures_stay_in_summary_denominator(self):
        report = {"run_id": "x", "scenario": "s", "seed": 1, "agent": "rules", "scores": self.score(), "error": None,
                  "measurements": {"diagnosis_latency_seconds": 1, "tool_calls": 5}}
        summary = summarize([report], [{"error": "lab unavailable"}])
        self.assertEqual(summary["attempted_runs"], 2)
        self.assertEqual(summary["root_cause_accuracy"], 0.5)
        self.assertEqual(summary["grounded_success_rate"], 0.5)
        self.assertEqual(summary["failed_runs"], 1)
