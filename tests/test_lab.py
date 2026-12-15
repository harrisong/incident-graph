import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from incident_bench.agents import ObserveAgent, RulesAgent
from incident_bench.client import DiagnosticClient, LabError, request_json
from incident_bench.evaluation import canonical_hash, run_one
from incident_bench.dashboard import load_catalog
from incident_bench.observability import ObservabilityConfig
from incident_bench.runtime import ROOT, local_lab
from incident_bench.tools import BudgetExceeded, TOOL_DESCRIPTIONS, ToolSession


class LabIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory(prefix="incident-graph-", dir="/tmp/opencode" if Path("/tmp/opencode").exists() else None)
        cls.directory = Path(cls.temporary.name)
        cls.context = local_lab(cls.directory / "lab")
        cls.client = cls.context.__enter__()

    @classmethod
    def tearDownClass(cls):
        cls.context.__exit__(None, None, None)
        cls.temporary.cleanup()

    def fixture(self, scenario="replica-lag-backup", seed=7):
        created = self.client.create(scenario, seed)
        return created, DiagnosticClient(self.client.base_url, created["run_id"])

    def test_java_storage_integrity_and_crash_boundaries(self):
        classes = self.directory / "test-classes"
        classes.mkdir(exist_ok=True)
        subprocess.run(["javac", "--release", "21", "-cp", str(ROOT / "build/simulator.jar"), "-d", str(classes),
                        str(ROOT / "simulator/src/test/java/dev/incidentgraph/SimulatorChecks.java")], check=True)
        subprocess.run(["java", "-cp", f"{classes}:{ROOT / 'build/simulator.jar'}", "dev.incidentgraph.SimulatorChecks",
                        str(self.directory / "java-storage")], check=True)

    def test_all_faults_violate_state_invariants_and_control_does_not(self):
        scenarios = self.client.scenarios()
        self.assertEqual(len(scenarios), 12)
        for scenario in scenarios:
            with self.subTest(scenario=scenario):
                created, diagnostic = self.fixture(scenario)
                truth = self.client.truth(created["run_id"])
                invariants = truth["initial_invariants"]
                self.assertEqual(all(invariants.values()), scenario == "healthy-control")
                observations = {o["id"] for name in TOOL_DESCRIPTIONS for o in diagnostic.query(name, {"limit": 100})["observations"]}
                self.assertEqual(len(truth["evidence_groups"]), 3)
                for group in truth["evidence_groups"]:
                    self.assertTrue(set(group["any_of"]) <= observations)

    def test_dashboard_catalog_matches_executable_scenarios_and_reference_recovery(self):
        scenarios = load_catalog()["scenarios"]
        self.assertEqual({s["id"] for s in scenarios}, set(self.client.scenarios()))
        for scenario in scenarios:
            with self.subTest(scenario=scenario["id"]):
                created, _ = self.fixture(scenario["id"])
                self.assertTrue(self.client.recover(created["run_id"], scenario["recovery"])["success"])

    def test_ingestion_failure_is_persisted_with_no_agent_retrieval_credit(self):
        from unittest.mock import patch
        with patch("incident_bench.observability.ObservabilityClient.prepare", side_effect=LabError("Telemetry ingestion incomplete")):
            report = run_one(self.client, "disk-full", 7, RulesAgent(), observability=ObservabilityConfig(),
                             output=self.directory / "ingestion-error", environment={"test": True})
        self.assertEqual(report["tool_backend"], "observability")
        self.assertEqual(report["telemetry_setup"]["status"], "incomplete")
        self.assertEqual(report["retrieved_ids"], [])
        self.assertEqual(report["measurements"]["tool_calls"], 0)
        self.assertFalse(report["scores"]["valid_completion"])
        self.assertEqual(report["error"]["type"], "LabError")

    def test_rules_agent_evidence_and_recovery_across_templates_and_seeds(self):
        for scenario in self.client.scenarios():
            for seed in (19, 41):
                with self.subTest(scenario=scenario, seed=seed):
                    report = run_one(self.client, scenario, seed, RulesAgent(), output=self.directory / "reports", environment={"test": True})
                    self.assertIsNone(report["error"])
                    self.assertTrue(report["scores"]["grounded_success"])
                    self.assertTrue(all(report["recovery"]["invariants"].values()))
                    self.assertEqual(report["measurements"]["tool_calls"], 5)

    def test_recovery_requires_correct_order_and_state_repair(self):
        cases = [
            ("replica-lag-backup", ["rebuild_backup", "wait_for_replica"]),
            ("network-partition", ["wait_for_replica", "heal_replication_link"]),
            ("delayed-manifest", ["restore_all_segments", "publish_verified_manifest"]),
            ("disk-full", ["retry_rejected_write", "expand_storage"]),
            ("ack-before-durability", ["enforce_durable_ack"]),
            ("ack-before-durability", ["replay_client_journal", "enforce_durable_ack"]),
        ]
        for scenario, actions in cases:
            with self.subTest(scenario=scenario, actions=actions):
                created, _ = self.fixture(scenario)
                self.assertFalse(self.client.recover(created["run_id"], actions)["success"])

    def test_recovery_is_isolated_and_unsafe_actions_rejected(self):
        created, diagnostic = self.fixture()
        before = diagnostic.query("inspect_backups", {})
        truth_before = self.client.truth(created["run_id"])
        good = self.client.recover(created["run_id"], ["wait_for_replica", "rebuild_backup"])
        self.assertTrue(good["success"])
        self.assertFalse(self.client.recover(created["run_id"], ["observe"])["success"])
        rejected = self.client.recover(created["run_id"], ["delete_wal"])
        self.assertFalse(rejected["success"])
        self.assertIn("Rejected action", rejected["errors"][0])
        self.assertEqual(before, diagnostic.query("inspect_backups", {}))
        self.assertEqual(truth_before, self.client.truth(created["run_id"]))

    def test_ground_truth_creation_and_recovery_require_evaluator_credential(self):
        created, diagnostic = self.fixture()
        base = f"{self.client.base_url}/v1/runs/{created['run_id']}"
        for url, body in ((base + "/truth", None), (base + "/recover", {"actions": ["observe"]}),
                          (self.client.base_url + "/v1/runs", {"scenario": "healthy-control"})):
            with self.subTest(url=url), self.assertRaisesRegex(LabError, "HTTP 403"):
                request_json(url, body)
        self.assertFalse(hasattr(diagnostic, "truth"))
        self.assertNotIn("seed", created["incident"])
        self.assertNotIn("scenario", created["incident"])
        self.assertNotIn("root_causes", json.dumps(diagnostic.query("query_logs", {})))

    def test_same_seed_has_identical_fixture_and_other_seed_varies(self):
        def digest(seed):
            created, diagnostic = self.fixture(seed=seed)
            observations = [o for name in TOOL_DESCRIPTIONS for o in diagnostic.query(name, {})["observations"]]
            return canonical_hash({"truth": self.client.truth(created["run_id"]), "observations": observations})
        self.assertEqual(digest(7), digest(7))
        self.assertNotEqual(digest(7), digest(19))

    def test_pagination_filtering_and_argument_validation(self):
        _, diagnostic = self.fixture()
        all_logs = diagnostic.query("query_logs", {})
        first = diagnostic.query("query_logs", {"limit": 2})
        second = diagnostic.query("query_logs", {"limit": 2, "cursor": first["next_cursor"]})
        self.assertEqual(first["observations"] + second["observations"], all_logs["observations"][:4])
        self.assertTrue(all(o["component"] == "primary" for o in diagnostic.query("query_logs", {"component": "primary"})["observations"]))
        for arguments in ({"limit": -1}, {"cursor": -1}, {"limit": 101}, {"limit": True}, {"component": 3}, {"scenario": "x"}):
            with self.subTest(arguments=arguments), self.assertRaisesRegex(LabError, "HTTP 400"):
                diagnostic.query("query_logs", arguments)

    def test_tool_budget_counts_failed_queries(self):
        _, diagnostic = self.fixture()
        tools = ToolSession(diagnostic, max_calls=1)
        with self.assertRaises(ValueError):
            tools.call("ground_truth", {})
        self.assertEqual(len(tools.calls), 1)
        with self.assertRaises(BudgetExceeded):
            tools.call("inspect_metrics", {})

    def test_timeout_and_budget_failure_are_persisted(self):
        report = run_one(self.client, "wal-corruption", 7, RulesAgent(), max_calls=1,
                         output=self.directory / "failed", environment={"test": True})
        self.assertIsNone(report["diagnosis"])
        self.assertEqual(report["error"]["type"], "BudgetExceeded")
        self.assertFalse(report["scores"]["grounded_success"])
        self.assertTrue((self.directory / "failed" / f"{report['run_id']}.json").exists())

    def test_always_healthy_baseline_fails_incidents_and_lacks_control_evidence(self):
        for scenario in ("healthy-control", "replica-lag-backup"):
            with self.subTest(scenario=scenario):
                report = run_one(self.client, scenario, 7, ObserveAgent(), output=self.directory / "negative", environment={"test": True})
                self.assertEqual(report["scores"]["root_cause_exact"], scenario == "healthy-control")
                self.assertFalse(report["scores"]["grounded_success"])
                self.assertEqual(report["scores"]["evidence_f1"], 0)
