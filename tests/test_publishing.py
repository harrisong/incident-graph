import json
from pathlib import Path
import tempfile
import unittest

from incident_bench.dashboard import browser_asset, export_dashboard


class PublishingTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / "reports"
        self.source.mkdir()
        self.report = {
            "run_id": "2531231d-9963-468b-88bd-6e74f80a7872", "created_at": "2026-12-13T00:00:00Z",
            "scenario": "wal-corruption", "seed": 7, "agent": "rules", "scores": {"grounded_success": False},
            "measurements": {"tool_calls": 1}, "error": {"type": "BudgetExceeded"},
            "ground_truth": {"root_causes": ["wal_corruption"]}, "tool_trace": [{"tool": "inspect_metrics"}],
        }
        (self.source / "failed.json").write_text(json.dumps(self.report))
        (self.source / "summary.json").write_text(json.dumps({"attempted_runs": 1}))

    def test_export_retains_failures_and_full_evidence_without_a_backend(self):
        output = self.root / "site/incident-graph"
        self.assertEqual(export_dashboard(self.source, output), 1)
        index = json.loads((output / "data/runs.json").read_text())
        self.assertEqual(index["runs"][0]["error"], self.report["error"])
        exported = json.loads((output / "data" / f"{self.report['run_id']}.json").read_text())
        self.assertEqual(exported, self.report)
        self.assertIn('data-report-mode="static"', (output / "index.html").read_text())
        self.assertTrue((output / ".nojekyll").exists())
        self.assertEqual(index["runs"][0]["tool_backend"], "fixture")
        catalog = json.loads((output / "data/catalog.json").read_text())
        self.assertEqual(len(catalog["scenarios"]), 12)
        for asset in ("dashboard.js", "dashboard.css"):
            self.assertTrue((output / asset).is_file())
            self.assertIn('./' + asset, (output / "index.html").read_text())

    def test_export_rejects_path_like_ids_before_writing_reports(self):
        self.report["run_id"] = "../../outside"
        (self.source / "failed.json").write_text(json.dumps(self.report))
        with self.assertRaises(ValueError):
            export_dashboard(self.source, self.root / "site")
        self.assertFalse((self.root / "site").exists())

    def test_export_does_not_recursively_ingest_its_own_output(self):
        with self.assertRaises(ValueError):
            export_dashboard(self.source, self.source / "site")

    def test_export_rejects_ambiguous_duplicate_run_ids(self):
        (self.source / "duplicate.json").write_text(json.dumps(self.report))
        with self.assertRaises(ValueError):
            export_dashboard(self.source, self.root / "site")

    def test_browser_static_route_stays_inside_its_build_directory(self):
        root = self.root / "lab"
        root.mkdir()
        (root / "index.html").write_text("browser lab")
        outside = self.root / "private.json"
        outside.write_text("not public")
        self.assertEqual(browser_asset("/lab/", root), root / "index.html")
        self.assertIsNone(browser_asset("/lab/../private.json", root))
        self.assertIsNone(browser_asset("/lab/%2e%2e/private.json", root))
        self.assertIsNone(browser_asset("/lab/missing.wasm", root))
