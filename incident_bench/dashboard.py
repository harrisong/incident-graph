from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
from pathlib import Path
import re
from urllib.parse import unquote
from uuid import UUID

from .storage import write_json

REPORT_COLUMNS = ("run_id", "created_at", "scenario", "seed", "agent", "scores", "measurements", "error")


def report_row(report: dict) -> dict:
    return {**{key: report[key] for key in REPORT_COLUMNS}, "tool_backend": report.get("tool_backend", "fixture"),
            "system_backend": report.get("system_backend", "java-model")}


def load_catalog() -> dict:
    return json.loads(Path(__file__).with_name("scenarios.json").read_text())


def load_reports(directory: Path) -> list[dict]:
    reports = []
    for path in directory.rglob("*.json"):
        try:
            report = json.loads(path.read_text())
            if isinstance(report, dict) and "run_id" in report and "ground_truth" in report:
                reports.append(report)
        except (OSError, ValueError):
            continue
    return sorted(reports, key=lambda r: r["created_at"], reverse=True)


def browser_asset(path: str, directory: Path | None = None) -> Path | None:
    root = (directory or Path(__file__).resolve().parents[1] / "build/site/lab").resolve()
    if not path.startswith("/lab/"):
        return None
    asset = (root / unquote(path[len("/lab/"):])).resolve()
    if not asset.is_relative_to(root):
        return None
    if asset.is_dir():
        asset = (asset / "index.html").resolve()
    return asset if asset.is_relative_to(root) and asset.is_file() else None


def export_dashboard(directory: Path, output: Path) -> int:
    """Export the same viewer and complete run reports for a static host such as GitHub Pages."""
    if output.resolve().is_relative_to(directory.resolve()):
        raise ValueError("Export output must be outside the source reports directory")
    reports = load_reports(directory)
    if not reports:
        raise ValueError("No run reports found to publish")
    seen = set()
    for report in reports:
        run_id = report["run_id"]
        if str(UUID(run_id)) != run_id or run_id in seen:
            raise ValueError("Published run IDs must be unique canonical UUIDs")
        seen.add(run_id)
    output.mkdir(parents=True, exist_ok=True)
    for report in reports:
        write_json(output / "data" / f"{report['run_id']}.json", report)
    write_json(output / "data/runs.json", {"runs": [report_row(report) for report in reports]})
    write_json(output / "data/catalog.json", load_catalog())
    for asset in ("dashboard.js", "dashboard.css"):
        (output / asset).write_bytes(Path(__file__).with_name(asset).read_bytes())
    html = Path(__file__).with_name("dashboard.html").read_text()
    (output / "index.html").write_text(html.replace('data-report-mode="live"', 'data-report-mode="static"'))
    (output / ".nojekyll").write_text("")
    return len(reports)


def serve(directory: Path, host: str, port: int) -> None:
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            path = self.path.split("?", 1)[0]
            if path in ("/", "/index.html"):
                self.send_body(200, Path(__file__).with_name("dashboard.html").read_bytes(), "text/html; charset=utf-8")
            elif path == "/lab":
                self.send_response(302)
                self.send_header("Location", "/lab/")
                self.end_headers()
            elif path.startswith("/lab/"):
                asset = browser_asset(path)
                if asset:
                    self.send_body(200, asset.read_bytes(), mimetypes.guess_type(asset.name)[0] or "application/octet-stream")
                else:
                    self.send_json(404, {"error": "Browser asset not found. Build it with: npm ci --prefix browser && npm run build --prefix browser"})
            elif path == "/api/runs":
                rows = [report_row(r) for r in load_reports(directory)]
                self.send_json(200, {"runs": rows})
            elif path == "/api/catalog":
                self.send_json(200, load_catalog())
            elif path in ("/dashboard.js", "/dashboard.css"):
                content_type = "text/javascript" if path.endswith(".js") else "text/css"
                self.send_body(200, Path(__file__).with_name(path[1:]).read_bytes(), content_type + "; charset=utf-8")
            elif re.fullmatch(r"/api/runs/[0-9a-f-]{36}", path):
                run = next((r for r in load_reports(directory) if r["run_id"] == path.rsplit("/", 1)[1]), None)
                self.send_json(200 if run else 404, run or {"error": "Run not found"})
            else:
                self.send_json(404, {"error": "Not found"})

        def send_json(self, status: int, value) -> None:
            self.send_body(status, json.dumps(value).encode(), "application/json")

        def send_body(self, status: int, content: bytes, content_type: str) -> None:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(content)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(content)

    server = ThreadingHTTPServer((host, port), Handler)
    print(f"Benchmark dashboard: http://{host}:{port} · reports: {directory.resolve()}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
