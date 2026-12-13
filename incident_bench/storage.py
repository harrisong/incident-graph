"""Append-only run files are the source of truth; PostgreSQL is an optional query index."""
import json
import os
from pathlib import Path
import uuid


def write_json(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with temporary.open("w") as output:
            json.dump(value, output, indent=2, sort_keys=True, allow_nan=False)
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def index_postgres(report: dict, dsn: str) -> None:
    try:
        import psycopg
        from psycopg.types.json import Jsonb
    except ImportError:
        raise RuntimeError("Install the postgres extra: pip install -e '.[postgres]'") from None
    with psycopg.connect(dsn, connect_timeout=5) as connection:
        connection.execute("""CREATE TABLE IF NOT EXISTS benchmark_runs (
            run_id UUID PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL,
            scenario TEXT NOT NULL, seed BIGINT NOT NULL, agent TEXT NOT NULL,
            grounded_success BOOLEAN NOT NULL, report JSONB NOT NULL)""")
        connection.execute("""INSERT INTO benchmark_runs
            (run_id, created_at, scenario, seed, agent, grounded_success, report)
            VALUES (%s, %s, %s, %s, %s, %s, %s) ON CONFLICT (run_id) DO NOTHING""",
            (report["run_id"], report["created_at"], report["scenario"], report["seed"], report["agent"],
             report["scores"]["grounded_success"], Jsonb(report)))
