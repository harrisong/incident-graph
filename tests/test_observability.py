import json
import time
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from incident_bench.client import LabError
from incident_bench.observability import ObservabilityClient, ObservabilityConfig
from incident_bench.tools import BudgetExceeded, ToolSession


class ObservabilityTests(unittest.TestCase):
    run_id = "2531231d-9963-468b-88bd-6e74f80a7872"
    event = {"id": "ev-0013", "kind": "log", "component": "wal", "timestamp": "2026-01-01T00:00:07Z",
             "message": "ENOSPC: WAL capacity exhausted", "attributes": {"error_code": "ENOSPC"}}

    def setUp(self):
        self.client = ObservabilityClient("http://lab.invalid", self.run_id, ObservabilityConfig(ready_timeout=0.01), time.time() - 5)
        self.session = ToolSession(self.client)

    def test_logql_reaches_native_endpoint_and_other_run_cannot_earn_citation_credit(self):
        native = {"status": "success", "data": {"resultType": "streams", "result": [{"stream": {"service_name": "incident-lab-wal"}, "values": [
            ["1", json.dumps({"benchmark_run_id": self.run_id, "observation": self.event})],
            ["2", json.dumps({"benchmark_run_id": "other-run", "observation": {**self.event, "id": "ev-9999"}})],
        ]}]}}
        query = '{service_name="incident-lab-wal"} | benchmark_run_id="$RUN_ID" |= "ENOSPC"'
        with patch("incident_bench.observability.request_json", return_value=native) as request:
            result = self.session.call("query_loki", {"query": query})
        url = urlsplit(request.call_args.args[0])
        self.assertEqual(url.path, "/loki/api/v1/query_range")
        self.assertEqual(parse_qs(url.query)["query"], [query.replace("$RUN_ID", self.run_id)])
        self.assertEqual(result["observations"], [self.event])
        self.assertEqual(set(self.session.observations), {self.event["id"]})
        self.assertEqual(result["native_response"], native)

    def test_promql_aggregates_and_other_runs_do_not_create_citations(self):
        labels = {"__name__": "incident_lab_wal_utilization", "benchmark_run_id": self.run_id,
                  "evidence_id": "ev-0014", "component": "storage", "simulation_timestamp": "2026-01-01T00:00:07Z", "unit": "ratio"}
        native = {"status": "success", "data": {"resultType": "vector", "result": [
            {"metric": labels, "value": [1, "1"]},
            {"metric": {**labels, "benchmark_run_id": "other-run", "evidence_id": "ev-9999"}, "value": [1, "1"]},
            {"metric": {}, "value": [1, "123"]},
        ]}}
        with patch("incident_bench.observability.request_json", return_value=native):
            result = self.session.call("query_prometheus", {"query": 'incident_lab_wal_utilization{benchmark_run_id="$RUN_ID"}'})
        self.assertEqual(result["total"], 1)
        self.assertEqual(result["observations"][0]["attributes"]["value"], 1)
        self.assertEqual(set(self.session.observations), {"ev-0014"})

    def test_jaeger_filters_service_and_keeps_actual_trace_response(self):
        span = {"processID": "p1", "tags": [{"key": "benchmark.run_id", "value": self.run_id},
                                               {"key": "evidence.observation", "value": json.dumps(self.event)}]}
        native = {"data": [{"traceID": self.run_id.replace("-", ""), "spans": [span], "processes": {"p1": {"serviceName": "incident-lab-wal"}}}]}
        with patch("incident_bench.observability.request_json", return_value=native) as request:
            self.assertEqual(self.session.call("query_jaeger", {"service": "incident-lab-primary"})["total"], 0)
            self.assertEqual(self.session.call("query_jaeger", {"service": "incident-lab-wal"})["observations"], [self.event])
        self.assertTrue(request.call_args.args[0].endswith("/api/traces/" + self.run_id.replace("-", "")))

    def test_native_mode_has_no_silent_fixture_telemetry_fallback(self):
        names = {schema["function"]["name"] for schema in self.session.schemas()}
        self.assertTrue({"query_loki", "query_prometheus", "query_jaeger", "inspect_database"} <= names)
        self.assertFalse({"query_logs", "inspect_metrics", "retrieve_traces"} & names)
        with self.assertRaisesRegex(ValueError, "Unknown diagnostic tool"):
            self.session.call("query_logs", {})
        with patch("incident_bench.observability.request_json", side_effect=LabError("HTTP 503")) as request:
            with self.assertRaises(LabError):
                self.session.call("query_loki", {"query": '{}'})
        self.assertEqual(request.call_count, 1)
        self.assertIn("error", self.session.calls[-1])
        self.assertFalse(self.session.observations)

    def test_native_arguments_and_failed_calls_respect_budget(self):
        self.session.max_calls = 1
        with self.assertRaisesRegex(ValueError, "query is required"):
            self.session.call("query_prometheus", {})
        with self.assertRaises(BudgetExceeded):
            self.session.call("query_prometheus", {"query": "up"})

    def test_readiness_is_separate_and_does_not_count_as_agent_retrieval(self):
        with patch.object(self.client, "query", return_value={"total": 3, "observations": [self.event]}):
            result = self.client.prepare({"metrics": 3, "traces": 1, "observations": 3})
        self.assertEqual(result["status"], "ready")
        self.assertEqual(result["requests"], 3)
        self.assertFalse(self.session.observations)
        self.assertFalse(self.session.calls)

    def test_missing_ingestion_is_an_error_not_a_successful_empty_result(self):
        with patch.object(self.client, "query", return_value={"total": 0}), self.assertRaisesRegex(LabError, "Telemetry ingestion incomplete"):
            self.client.prepare({"metrics": 3, "traces": 1, "observations": 3})
