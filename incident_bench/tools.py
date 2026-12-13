import time
from dataclasses import dataclass, field

from .client import DiagnosticClient

TOOL_DESCRIPTIONS = {
    "query_logs": "Search application, WAL, replication and queue logs.",
    "inspect_metrics": "Inspect replication lag, storage utilization and service health metrics.",
    "retrieve_traces": "Retrieve RPC, restore and write spans including errors and durations.",
    "inspect_database": "Read primary, replica, control-plane and restored-state snapshots.",
    "inspect_backups": "Inspect snapshot object and published manifest metadata.",
    "review_deployments": "Review recent deployment events.",
    "historical_incidents": "Retrieve historical incident observations, which may be unrelated.",
}
QUERY_SCHEMA = {
    "type": "object", "additionalProperties": False,
    "properties": {
        "component": {"type": "string", "description": "Exact component name; omit for all components."},
        "query": {"type": "string", "description": "Case-insensitive substring over the observation JSON."},
        "limit": {"type": "integer", "minimum": 1, "maximum": 100},
        "cursor": {"type": "integer", "minimum": 0, "maximum": 100000},
    },
}


def tool_schemas() -> list[dict]:
    return [{"type": "function", "function": {"name": name, "description": description, "parameters": QUERY_SCHEMA}}
            for name, description in TOOL_DESCRIPTIONS.items()]


class BudgetExceeded(RuntimeError):
    pass


@dataclass
class ToolSession:
    client: DiagnosticClient
    max_calls: int = 20
    max_seconds: float = 120
    started: float = field(default_factory=time.monotonic)
    calls: list[dict] = field(default_factory=list)
    observations: dict[str, dict] = field(default_factory=dict)

    @property
    def remaining_seconds(self) -> float:
        return self.max_seconds - (time.monotonic() - self.started)

    def check_time(self) -> None:
        if self.remaining_seconds <= 0:
            raise BudgetExceeded("Investigation wall-clock budget exhausted")

    def call(self, name: str, arguments: dict) -> dict:
        self.check_time()
        if len(self.calls) >= self.max_calls:
            raise BudgetExceeded("Investigation tool-call budget exhausted")
        start = time.monotonic()
        entry = {"tool": name, "arguments": arguments}
        self.calls.append(entry)  # Invalid and failed calls also consume the budget.
        try:
            if name not in TOOL_DESCRIPTIONS:
                raise ValueError("Unknown diagnostic tool")
            if not isinstance(arguments, dict) or set(arguments) - set(QUERY_SCHEMA["properties"]):
                raise ValueError("Invalid diagnostic arguments")
            for key in ("component", "query"):
                if key in arguments and (not isinstance(arguments[key], str) or len(arguments[key]) > 1024):
                    raise ValueError(f"Invalid {key}")
            for key, lo, hi in (("limit", 1, 100), ("cursor", 0, 100000)):
                if key in arguments and (type(arguments[key]) is not int or not lo <= arguments[key] <= hi):
                    raise ValueError(f"Invalid {key}")
            result = self.client.query(name, arguments, timeout=min(30, self.remaining_seconds))
            self.check_time()
            for observation in result["observations"]:
                self.observations[observation["id"]] = observation
            entry["result"] = result
            return result
        except Exception as error:
            entry["error"] = str(error)
            raise
        finally:
            entry["latency_ms"] = round((time.monotonic() - start) * 1000, 3)
