"""Build the Java 21 simulator without Maven or external Java dependencies."""
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]


def build() -> Path:
    sources = sorted((ROOT / "simulator/src/main/java").rglob("*.java"))
    output = ROOT / "build/classes"
    output.mkdir(parents=True, exist_ok=True)
    subprocess.run(["javac", "--release", "21", "-Xlint:all", "-d", str(output),
                    *map(str, sources)], check=True)
    jar = ROOT / "build/simulator.jar"
    subprocess.run(["jar", "--create", "--file", str(jar), "--main-class",
                    "dev.incidentgraph.Server", "-C", str(output), "."], check=True)
    return jar


if __name__ == "__main__":
    print(build())
