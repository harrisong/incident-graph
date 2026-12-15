"""Native, read-only observability queries. No fallback to the fixture evidence API."""
from dataclasses import dataclass
import json
import math
import time
from urllib.parse import urlencode, urlsplit

from .client import DiagnosticClient, LabError, request_json


NATIVE_TOOLS = {
    "query_prometheus": {
        "description": 'Execute PromQL against Prometheus /api/v1/query. Use $RUN_ID in selectors, e.g. {__name__=~"incident_lab_.+",benchmark_run_id="$RUN_ID"}. Raw run-labelled samples carry evidence IDs; aggregates may not. Returns native data and normalized observations.',
        "properties": {"query": {"type": "string", "description": "PromQL instant query; $RUN_ID is replaced with this run ID."}},
    },
    "query_loki": {
        "description": 'Execute LogQL against Loki /loki/api/v1/query_range. Example: {service_name=~"incident-lab-.+"} | benchmark_run_id="$RUN_ID". JSON log bodies contain timestamped evidence, including application state and backup events. Refine with |= "text". Returns native streams and observations.',
        "properties": {
            "query": {"type": "string", "description": "LogQL log query scoped to $RUN_ID; metric queries do not produce citations."},
            "limit": {"type": "integer", "minimum": 1, "maximum": 1000},
        },
    },
    "query_jaeger": {
        "description": "Retrieve this run's trace from Jaeger /api/traces/<trace-id>. Optionally filter spans by exact service name, e.g. incident-lab-replication. Returns native spans, durations, status tags, and evidence observations.",
        "properties": {"service": {"type": "string", "description": "Exact Jaeger service name; omit for all spans."}},
    },
}


@dataclass(frozen=True)
class ObservabilityConfig:
    prometheus_url: str = "http://localhost:9090"
    loki_url: str = "http://localhost:3100"
    jaeger_url: str = "http://localhost:16686"
    ready_timeout: float = 30

    def __post_init__(self):
        for url in (self.prometheus_url, self.loki_url, self.jaeger_url):
            parts = urlsplit(url)
            if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
                raise ValueError("Observability URLs must be HTTP(S) service URLs without credentials, query, or fragment")


class ObservabilityClient(DiagnosticClient):
    backend = "observability"

    def __init__(self, base_url: str, run_id: str, config: ObservabilityConfig, window_start: float):
        super().__init__(base_url, run_id)
        self.config = config
        self.window_start = window_start

    def query(self, tool: str, arguments: dict, timeout: float = 30) -> dict:
        if tool not in NATIVE_TOOLS:
            # These are explicitly laboratory state inspectors, not SQL / cloud APIs.
            if tool not in ("inspect_database", "inspect_backups", "review_deployments", "historical_incidents"):
                raise ValueError("Fixture telemetry tools are disabled in observability mode")
            return super().query(tool, arguments, timeout)
        spec = NATIVE_TOOLS[tool]
        if not isinstance(arguments, dict) or set(arguments) - set(spec["properties"]):
            raise ValueError("Invalid diagnostic arguments")
        for key in ("query", "service"):
            if key in arguments and (not isinstance(arguments[key], str) or not 1 <= len(arguments[key]) <= 4096):
                raise ValueError(f"Invalid {key}")
        if tool != "query_jaeger" and "query" not in arguments:
            raise ValueError("query is required")
        limit = arguments.get("limit", 1000)
        if type(limit) is not int or not 1 <= limit <= 1000:
            raise ValueError("limit must be 1..1000")
        query = arguments.get("query", "").replace("$RUN_ID", self.run_id)
        observations = []
        if tool == "query_prometheus":
            path = "/api/v1/query"
            params = {"query": query}
            native = request_json(self.config.prometheus_url.rstrip("/") + path + "?" + urlencode(params), timeout=timeout)
            self._success(native)
            if native.get("data", {}).get("resultType") == "vector":
                for sample in native["data"]["result"]:
                    labels = sample.get("metric", {})
                    if labels.get("benchmark_run_id") != self.run_id or not labels.get("evidence_id"):
                        continue
                    # Only unmodified raw gauges are citation-bearing. PromQL arithmetic drops __name__.
                    name = labels.get("__name__", "")
                    if not name.startswith("incident_lab_"):
                        continue
                    value = float(sample["value"][1])
                    if not math.isfinite(value):
                        continue
                    observations.append({"id": labels["evidence_id"], "kind": "metric", "component": labels["component"],
                                         "timestamp": labels["simulation_timestamp"], "message": name.removeprefix("incident_lab_"),
                                         "attributes": {"name": name.removeprefix("incident_lab_"), "value": value, "unit": labels["unit"]}})
        elif tool == "query_loki":
            path = "/loki/api/v1/query_range"
            params = {"query": query, "start": str(int(self.window_start * 1e9)),
                      "end": str(time.time_ns()), "direction": "forward", "limit": limit}
            native = request_json(self.config.loki_url.rstrip("/") + path + "?" + urlencode(params), timeout=timeout)
            self._success(native)
            if native.get("data", {}).get("resultType") == "streams":
                for stream in native["data"]["result"]:
                    for item in stream["values"]:
                        try:
                            event = json.loads(item[1])
                        except (ValueError, TypeError):
                            continue
                        if isinstance(event, dict) and event.get("benchmark_run_id") == self.run_id:
                            observations.append(event.get("observation"))
        else:
            path = "/api/traces/" + self.run_id.replace("-", "")
            params = {"service": arguments.get("service")}
            native = request_json(self.config.jaeger_url.rstrip("/") + path, timeout=timeout)
            for trace in native.get("data") or []:
                if trace.get("traceID") != self.run_id.replace("-", ""):
                    continue
                for span in trace.get("spans", []):
                    service = trace.get("processes", {}).get(span.get("processID"), {}).get("serviceName")
                    if arguments.get("service") and service != arguments["service"]:
                        continue
                    tags = {tag["key"]: tag.get("value") for tag in span.get("tags", [])}
                    if tags.get("benchmark.run_id") == self.run_id and "evidence.observation" in tags:
                        observations.append(json.loads(tags["evidence.observation"]))
        unique = {o["id"]: o for o in observations if isinstance(o, dict) and
                  all(k in o for k in ("id", "kind", "component", "timestamp", "message", "attributes"))}
        return {"observations": list(unique.values()), "total": len(unique), "next_cursor": None,
                "source": {"backend": tool.removeprefix("query_"), "path": path, "parameters": params},
                "native_response": native,
                "limit_reached": tool == "query_loki" and sum(len(s.get("values", [])) for s in native.get("data", {}).get("result", []) if isinstance(s, dict)) >= limit}

    @staticmethod
    def _success(response: dict) -> None:
        if response.get("status") != "success":
            raise LabError("Observability query failed: " + str(response.get("errorType", "unknown error")))

    def prepare(self, expected: dict) -> dict:
        """Wait for ingestion before timing an investigation; never hand setup evidence to an agent."""
        started = time.monotonic()
        deadline = started + self.config.ready_timeout
        counts = {}
        pending = {
            "query_prometheus": ({"query": '{__name__=~"incident_lab_.+",benchmark_run_id="$RUN_ID"}'}, expected["metrics"]),
            "query_loki": ({"query": '{service_name=~"incident-lab-.+"} | benchmark_run_id="$RUN_ID"'}, expected["observations"]),
            "query_jaeger": ({}, expected["traces"]),
        }
        attempts = 0
        while pending and time.monotonic() < deadline:
            for name, (arguments, count) in list(pending.items()):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                attempts += 1
                try:
                    response = self.query(name, arguments, timeout=min(2, remaining))
                    counts[name] = response["total"]
                    if counts[name] >= count:
                        del pending[name]
                except LabError:
                    pass  # A not-yet-indexed Jaeger trace returns 404.
            if pending:
                time.sleep(min(0.25, max(0, deadline - time.monotonic())))
        if pending:
            raise LabError("Telemetry ingestion incomplete: " + ", ".join(f"{name}={counts.get(name, 0)}/{count}" for name, (_, count) in pending.items()))
        return {"status": "ready", "seconds": time.monotonic() - started, "requests": attempts, "observations_per_tool": counts}
