"""Opt-in database integration checks; run with INCIDENT_POSTGRES_TEST=1."""
import os
from pathlib import Path
import tempfile
import unittest

from incident_bench.agents import RulesAgent
from incident_bench.evaluation import run_one
from incident_bench.postgres_lab import PostgresLab


@unittest.skipUnless(os.getenv("INCIDENT_POSTGRES_TEST") == "1", "requires opt-in Docker PostgreSQL integration")
class PostgresIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.context = PostgresLab()
        cls.lab = cls.context.__enter__()
        cls.temporary = tempfile.TemporaryDirectory(prefix="incident-pg-", dir="/tmp/opencode" if Path("/tmp/opencode").exists() else None)

    @classmethod
    def tearDownClass(cls):
        cls.context.__exit__(None, None, None)
        cls.temporary.cleanup()

    def test_real_postgres_fault_and_healthy_control_with_isolated_recovery(self):
        for scenario in ("replica-lag-backup", "healthy-control"):
            with self.subTest(scenario=scenario):
                report = run_one(self.lab, scenario, 7, RulesAgent(), output=Path(self.temporary.name))
                self.assertIsNone(report["error"])
                self.assertTrue(report["scores"]["grounded_success"])
                self.assertEqual(report["system_backend"], "postgres")
                self.assertEqual(report["environment"]["simulator"]["postgres_version"], "17.4")
                states = {o["component"]: o["attributes"] for o in report["observations"] if o["kind"] == "database"}
                gap = 2 if scenario == "replica-lag-backup" else 0
                self.assertEqual(states["primary"]["row_count"] - states["restore"]["row_count"], gap)
                self.assertEqual(states["primary"]["row_count"] - states["replica"]["row_count"], gap)
                self.assertEqual(states["replica"]["replay_paused"], bool(gap))
                self.assertNotIn(self.lab.project, report["recovery"]["isolation"])
                # Recovery did not touch the original investigated database cluster.
                self.assertEqual(self.lab._state("replica"), states["replica"])
                self.assertTrue(all(report["recovery"]["invariants"].values()))

    def test_wrong_order_leaves_real_restored_database_stale(self):
        created = self.lab.create("replica-lag-backup", 19)
        result = self.lab.recover(created["run_id"], ["rebuild_backup", "wait_for_replica"])
        self.assertFalse(result["success"])
        self.assertTrue(result["invariants"]["replica_matches_primary"])
        self.assertFalse(result["invariants"]["restore_matches_primary"])

    def test_investigator_role_cannot_write_or_resume_replay(self):
        self.lab.create("replica-lag-backup", 7)
        with self.assertRaisesRegex(RuntimeError, "permission denied"):
            self.lab._sql("primary", "INSERT INTO public.accounts VALUES (999, 10)", investigator=True)
        with self.assertRaisesRegex(RuntimeError, "permission denied"):
            self.lab._sql("replica", "SELECT pg_wal_replay_resume()", investigator=True)
