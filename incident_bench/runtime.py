"""Own and clean up a local JVM. External Compose deployments use the same client contract."""
from contextlib import contextmanager
import os
from pathlib import Path
import queue
import re
import secrets
import subprocess
import sys
import threading

from .client import EvaluatorClient

ROOT = Path(__file__).resolve().parents[1]


@contextmanager
def local_lab(data_dir: Path | None = None):
    jar = Path(os.environ.get("SIMULATOR_JAR", ROOT / "build/simulator.jar")).resolve()
    sources = list((ROOT / "simulator/src/main/java").rglob("*.java"))
    if not jar.exists() or (sources and max(p.stat().st_mtime for p in sources) > jar.stat().st_mtime):
        if "SIMULATOR_JAR" in os.environ or not (ROOT / "scripts/build.py").exists():
            raise RuntimeError("Build the simulator from a source checkout and set SIMULATOR_JAR")
        subprocess.run([sys.executable, str(ROOT / "scripts/build.py")], check=True, stdout=subprocess.DEVNULL)
    directory = (data_dir or Path(".incident-bench/lab")).resolve()
    directory.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(32)
    env = {**os.environ, "LAB_ADMIN_TOKEN": token, "LAB_DATA_DIR": str(directory), "LAB_PORT": "0", "LAB_BIND": "127.0.0.1"}
    with (directory / "server.log").open("a") as log:
        process = subprocess.Popen(["java", "-jar", str(jar)], env=env, stdout=subprocess.PIPE, stderr=log, text=True)
        try:
            ready: queue.Queue[str] = queue.Queue()
            thread = threading.Thread(target=lambda: ready.put(process.stdout.readline()), daemon=True)
            thread.start()
            try:
                line = ready.get(timeout=20)
            except queue.Empty:
                raise RuntimeError(f"Lab startup timed out; see {directory / 'server.log'}") from None
            match = re.search(r"listening on 127\.0\.0\.1:(\d+)", line)
            if not match:
                raise RuntimeError(f"Lab failed to start; see {directory / 'server.log'}")
            yield EvaluatorClient(f"http://127.0.0.1:{match[1]}", token)
        finally:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            if process.stdout:
                process.stdout.close()
