"""The diagnostic client has no evaluator credential or ground-truth method."""
import json
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


class LabError(RuntimeError):
    pass


def request_json(url: str, body: dict | None = None, *, headers: dict | None = None, timeout: float = 30) -> dict:
    request = Request(url, data=None if body is None else json.dumps(body, allow_nan=False).encode(),
                      headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urlopen(request, timeout=max(0.01, timeout)) as response:
            raw = response.read(4 * 1024 * 1024 + 1)
            if len(raw) > 4 * 1024 * 1024:
                raise LabError("Response exceeds 4 MiB")
            result = json.loads(raw)
            if not isinstance(result, dict):
                raise LabError("Expected JSON object response")
            return result
    except HTTPError as error:
        # Provider bodies may contain credentials or request contents; retain only status.
        raise LabError(f"HTTP {error.code} from {request.host}") from None
    except (URLError, TimeoutError) as error:
        raise LabError(f"Request to {request.host} failed: {type(error).__name__}") from None


class DiagnosticClient:
    def __init__(self, base_url: str, run_id: str):
        self.base_url = base_url.rstrip("/")
        self.run_id = run_id

    def incident(self) -> dict:
        return request_json(f"{self.base_url}/v1/runs/{self.run_id}/incident")

    def query(self, tool: str, arguments: dict, timeout: float = 30) -> dict:
        return request_json(f"{self.base_url}/v1/runs/{self.run_id}/query",
                            {"tool": tool, "arguments": arguments}, timeout=timeout)


class EvaluatorClient:
    def __init__(self, base_url: str, admin_token: str):
        self.base_url = base_url.rstrip("/")
        self._headers = {"X-Admin-Token": admin_token}

    def scenarios(self) -> list[str]:
        return request_json(f"{self.base_url}/v1/scenarios", headers=self._headers)["scenarios"]

    def create(self, scenario: str, seed: int) -> dict:
        return request_json(f"{self.base_url}/v1/runs", {"scenario": scenario, "seed": seed}, headers=self._headers)

    def truth(self, run_id: str) -> dict:
        return request_json(f"{self.base_url}/v1/runs/{run_id}/truth", headers=self._headers)

    def recover(self, run_id: str, actions: list[str]) -> dict:
        return request_json(f"{self.base_url}/v1/runs/{run_id}/recover", {"actions": actions}, headers=self._headers)
