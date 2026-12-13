import json
import unittest
from unittest.mock import patch

from incident_bench.contracts import Diagnosis
from incident_bench.providers import ModelAgent, ModelConfig
from incident_bench.tools import BudgetExceeded, ToolSession


class FakeDiagnosticClient:
    def query(self, name, arguments, timeout=30):
        return {"observations": [{"id": "ev-1", "kind": "metric", "component": "replication",
                                  "attributes": {"value": 0}}], "total": 1, "next_cursor": None}


class ProviderTests(unittest.TestCase):
    diagnosis = Diagnosis("No inconsistency observed.", [], [], ["ev-1"], ["observe"]).to_dict()

    def session(self):
        return ToolSession(FakeDiagnosticClient())

    def test_openai_tool_loop_and_reported_usage(self):
        responses = [
            {"choices": [{"message": {"role": "assistant", "content": None, "tool_calls": [
                {"id": "call_1", "type": "function", "function": {"name": "inspect_metrics", "arguments": "{}"}}]}}],
             "usage": {"prompt_tokens": 10, "completion_tokens": 5}},
            {"choices": [{"message": {"role": "assistant", "content": None, "tool_calls": [
                {"id": "call_2", "type": "function", "function": {"name": "submit_diagnosis", "arguments": json.dumps(self.diagnosis)}}]}}],
             "usage": {"prompt_tokens": 20, "completion_tokens": 8}},
        ]
        agent = ModelAgent(ModelConfig("openai", "test", "https://example.invalid/v1", "secret"))
        with patch("incident_bench.providers.request_json", side_effect=responses) as transport:
            tools = self.session()
            result = agent.investigate({"title": "investigate"}, tools)
        self.assertEqual(result.evidence_ids, ["ev-1"])
        self.assertEqual(agent.usage, {"input_tokens": 30, "output_tokens": 13})
        self.assertEqual(len(tools.calls), 1)
        self.assertEqual(transport.call_args_list[1].args[1]["messages"][3]["tool_call_id"], "call_1")
        self.assertNotIn("secret", json.dumps(agent.transcript))

    def test_ollama_native_argument_objects(self):
        responses = [
            {"message": {"role": "assistant", "content": "", "tool_calls": [
                {"function": {"name": "inspect_metrics", "arguments": {}}}]}, "prompt_eval_count": 10, "eval_count": 4},
            {"message": {"role": "assistant", "content": "", "tool_calls": [
                {"function": {"name": "submit_diagnosis", "arguments": self.diagnosis}}]}, "prompt_eval_count": 20, "eval_count": 6},
        ]
        agent = ModelAgent(ModelConfig("ollama", "test", "http://localhost:11434"))
        with patch("incident_bench.providers.request_json", side_effect=responses) as transport:
            self.assertEqual(agent.investigate({}, self.session()).summary, self.diagnosis["summary"])
        self.assertTrue(transport.call_args.args[0].endswith("/api/chat"))
        self.assertEqual(transport.call_args.args[1]["messages"][3]["tool_name"], "inspect_metrics")
        self.assertEqual(agent.usage["output_tokens"], 10)

    def test_missing_provider_usage_is_not_reported_as_zero(self):
        response = {"message": {"role": "assistant", "tool_calls": [
            {"function": {"name": "submit_diagnosis", "arguments": self.diagnosis}}]}}
        agent = ModelAgent(ModelConfig("ollama", "test", "http://example.invalid"))
        with patch("incident_bench.providers.request_json", return_value=response):
            agent.investigate({}, self.session())
        self.assertFalse(agent.usage_reported)

    def test_model_without_tool_calls_stops_at_turn_limit(self):
        agent = ModelAgent(ModelConfig("ollama", "test", "http://example.invalid", max_steps=2))
        response = {"message": {"role": "assistant", "content": "I think it is fine."}}
        with patch("incident_bench.providers.request_json", return_value=response) as transport:
            with self.assertRaises(BudgetExceeded):
                agent.investigate({}, self.session())
        self.assertEqual(transport.call_count, 2)

    def test_reported_token_budget_is_enforced(self):
        agent = ModelAgent(ModelConfig("ollama", "test", "http://example.invalid", max_tokens=10))
        response = {"message": {"role": "assistant", "content": ""}, "prompt_eval_count": 12, "eval_count": 1}
        with patch("incident_bench.providers.request_json", return_value=response), self.assertRaises(BudgetExceeded):
            agent.investigate({}, self.session())

    def test_model_cannot_call_private_evaluator_tools(self):
        agent = ModelAgent(ModelConfig("ollama", "test", "http://example.invalid", max_steps=1))
        response = {"message": {"role": "assistant", "content": "", "tool_calls": [
            {"function": {"name": "ground_truth", "arguments": {}}}]}}
        session = self.session()
        with patch("incident_bench.providers.request_json", return_value=response), self.assertRaises(BudgetExceeded):
            agent.investigate({}, session)
        self.assertEqual(session.calls[0]["error"], "Unknown diagnostic tool")
        self.assertEqual(session.observations, {})
