"""Real PostgreSQL streaming replication, pg_dump/pg_restore, and isolated repair replay.

Every context owns a unique Compose project and three private database volumes.
No ports are published. SQL diagnostics execute as a SELECT-only investigator role.
"""
from datetime import datetime, timezone
import hashlib
import json
import random
import subprocess
import time
from uuid import uuid4

from .runtime import ROOT

STATE_QUERY = "SELECT * FROM public.incident_status"
STATE_VIEW = """CREATE VIEW public.incident_status AS
SELECT count(*)::int AS row_count, coalesce(sum(balance), 0)::bigint AS balance_sum,
       md5(coalesce(string_agg(id::text || ':' || balance::text, ',' ORDER BY id), '')) AS data_fingerprint,
       pg_is_in_recovery() AS is_replica,
       CASE WHEN pg_is_in_recovery() THEN pg_is_wal_replay_paused() ELSE false END AS replay_paused
FROM public.accounts"""


class PostgresLab:
    backend = "postgres"

    def __init__(self):
        self.project = "incident-pg-" + uuid4().hex[:12]
        self.compose = ["docker", "compose", "-f", str(ROOT / "infrastructure/postgres-lab.yml"), "-p", self.project]
        self.run_id = None
        self.commands = []
        self._observations = []
        self.dump = b""

    def __enter__(self):
        try:
            self._run(self.compose + ["up", "-d", "--wait", "--wait-timeout", "90"], timeout=120)
            self._wait(lambda: self._scalar("replica", "SELECT pg_is_in_recovery()") == "t", "streaming standby readiness")
            return self
        except Exception as error:
            logs = self._run(self.compose + ["logs", "--no-color", "--tail", "15"]).decode(errors="replace")
            self.__exit__(None, None, None)
            raise RuntimeError(str(error) + "\n" + logs[-5000:]) from error

    def __exit__(self, *_):
        self._run(self.compose + ["down", "--volumes", "--remove-orphans"], timeout=90)

    @staticmethod
    def _run(command: list[str], *, data: bytes | None = None, timeout: float = 30) -> bytes:
        result = subprocess.run(command, input=data, capture_output=True, timeout=max(0.01, timeout))
        if result.returncode:
            raise RuntimeError("PostgreSQL lab command failed: " + result.stderr.decode(errors="replace")[-1800:])
        return result.stdout

    def _command(self, target: str, executable: str, *arguments: str) -> list[str]:
        return self.compose + ["exec", "-T", target, executable, *arguments]

    def _sql(self, target: str, query: str, *, investigator: bool = False, timeout: float = 15) -> str:
        command = self._command(target, "psql", "-X", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-U",
                                "investigator" if investigator else "postgres", "-d", "incident", "-c", query)
        result = self._run(command, timeout=timeout).decode().strip()
        self.commands.append({"target": target, "executable": "psql", "sql": query, "role": "investigator" if investigator else "postgres"})
        return result

    def _scalar(self, target: str, query: str) -> str:
        return self._sql(target, query)

    def _wait(self, condition, description: str, timeout: float = 30):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if condition():
                return
            time.sleep(0.1)
        raise RuntimeError("Timed out waiting for " + description)

    def _barrier(self):
        lsn = self._scalar("primary", "SELECT pg_current_wal_flush_lsn()")
        self._wait(lambda: self._scalar("replica", f"SELECT pg_last_wal_replay_lsn() >= '{lsn}'::pg_lsn") == "t", "replica WAL replay")
        return lsn

    def _state(self, target: str, timeout: float = 15) -> dict:
        result = self._sql(target, "SELECT row_to_json(s) FROM (" + STATE_QUERY + ") s", investigator=True, timeout=timeout)
        return json.loads(result)

    @staticmethod
    def _event(target: str, state: dict) -> dict:
        return {"id": "pg-" + target, "kind": "database", "component": "restore" if target == "restored" else target,
                "timestamp": datetime.now(timezone.utc).isoformat(), "message": "PostgreSQL " + target + " state",
                "attributes": state}

    def _backup_restore(self):
        command = ["pg_dump", "-U", "postgres", "-d", "incident", "--format=custom", "--schema=public", "--no-owner", "--no-acl"]
        self.dump = self._run(self._command("replica", *command))
        self.commands.append({"target": "replica", "executable": "pg_dump", "arguments": command[1:], "bytes": len(self.dump)})
        self._sql("restored", "DROP SCHEMA public CASCADE;")
        self._run(self._command("restored", "pg_restore", "-U", "postgres", "-d", "incident", "--exit-on-error", "--no-owner", "--no-acl"), data=self.dump)
        self.commands.append({"target": "restored", "executable": "pg_restore", "arguments": ["-U", "postgres", "-d", "incident", "--exit-on-error", "--no-owner", "--no-acl"]})
        self._sql("restored", "GRANT USAGE ON SCHEMA public TO investigator; GRANT SELECT ON ALL TABLES IN SCHEMA public TO investigator;")

    def health(self) -> dict:
        return {"status": "ok", "system_backend": "postgres", "dataset_version": "postgres-v0.1",
                "postgres_version": self._scalar("primary", "SHOW server_version"), "image": "postgres:17.4-alpine",
                "image_digest": self._run(["docker", "image", "inspect", "postgres:17.4-alpine", "--format", "{{index .RepoDigests 0}}"]).decode().strip(),
                "compose_sha256": hashlib.sha256((ROOT / "infrastructure/postgres-lab.yml").read_bytes()).hexdigest(),
                "init_script_sha256": hashlib.sha256((ROOT / "infrastructure/postgres-init.sh").read_bytes()).hexdigest(),
                "primary_fsync": self._scalar("primary", "SHOW fsync"),
                "primary_synchronous_commit": self._scalar("primary", "SHOW synchronous_commit"),
                "topology": "primary → physical streaming replica → pg_dump → independent restored PostgreSQL"}

    def scenarios(self) -> list[str]:
        return ["healthy-control", "replica-lag-backup"]

    def create(self, scenario: str, seed: int) -> dict:
        if scenario not in self.scenarios():
            raise ValueError("PostgreSQL backend currently supports healthy-control and replica-lag-backup")
        self.scenario, self.seed, self.run_id = scenario, seed, str(uuid4())
        self.commands = []
        self._sql("replica", "SELECT pg_wal_replay_resume()")
        self._barrier()
        rng = random.Random(seed)
        count = rng.randint(6, 12)
        values = [(i, rng.randint(100, 999)) for i in range(1, count + 1)]
        self._sql("primary", "DROP SCHEMA public CASCADE; CREATE SCHEMA public; CREATE TABLE public.accounts (id integer PRIMARY KEY, balance bigint NOT NULL); " + STATE_VIEW + "; GRANT USAGE ON SCHEMA public TO investigator; GRANT SELECT ON ALL TABLES IN SCHEMA public TO investigator;")
        prefix = ",".join(f"({i},{balance})" for i, balance in values[:-2])
        tail = ",".join(f"({i},{balance})" for i, balance in values[-2:])
        self._sql("primary", "INSERT INTO public.accounts VALUES " + prefix)
        self._barrier()
        if scenario == "replica-lag-backup":
            self._sql("replica", "SELECT pg_wal_replay_pause()")
            self._wait(lambda: self._scalar("replica", "SELECT pg_get_wal_replay_pause_state()") == "paused", "WAL replay pause")
        self._sql("primary", "INSERT INTO public.accounts VALUES " + tail)
        committed_lsn = self._scalar("primary", "SELECT pg_current_wal_flush_lsn()")
        if scenario == "healthy-control":
            self._barrier()
        replica_lsn = self._scalar("replica", "SELECT pg_last_wal_replay_lsn()")
        self._backup_restore()
        self._observations = [self._event(target, self._state(target)) for target in ("primary", "replica", "restored")]
        self._backup = {"id": "pg-backup", "kind": "backup", "component": "backup", "timestamp": datetime.now(timezone.utc).isoformat(),
                        "message": "Real pg_dump restored into independent PostgreSQL",
                        "attributes": {"source": "replica", "format": "PostgreSQL custom archive", "bytes": len(self.dump),
                                       "sha256": hashlib.sha256(self.dump).hexdigest(), "committed_lsn": committed_lsn,
                                       "replica_replay_lsn_at_backup": replica_lsn, "restore_exit_code": 0}}
        self._observations.append(self._backup)
        self._initial = self._invariants()
        self._execution = {
            "system_backend": "postgres", "title": "Real PostgreSQL: " + ("backup from a paused replica" if scenario == "replica-lag-backup" else "healthy replication and restore"),
            "setup": f"Three PostgreSQL 17.4 servers: primary, physical streaming replica, and an independent restore target. Insert {count - 2} account rows and wait for replica replay.",
            "injection": ("Execute SELECT pg_wal_replay_pause() on the replica and wait until PostgreSQL reports paused. Commit two more rows on the primary. Run pg_dump against the paused replica, then pg_restore into the third server." if scenario == "replica-lag-backup" else "Leave replay running. Commit two more rows, wait for the replay LSN to reach the primary flush LSN, then pg_dump the replica and pg_restore into the third server."),
            "impact": f"Primary: {self._observations[0]['attributes']['row_count']} rows. Replica: {self._observations[1]['attributes']['row_count']} rows. Restored database: {self._observations[2]['attributes']['row_count']} rows.",
            "lesson": "A successful pg_dump and pg_restore do not prove that all acknowledged primary transactions are present.",
            "fault_target": "PostgreSQL standby WAL replay process", "fault_command": "SELECT pg_wal_replay_pause()" if scenario == "replica-lag-backup" else "None (healthy control)",
            "state_view_sql": STATE_VIEW, "commands": list(self.commands), "compose_project": self.project,
        }
        return {"run_id": self.run_id, "system_backend": "postgres", "execution": self._execution,
                "incident": {"title": "PostgreSQL replication and backup reliability investigation",
                             "description": "Use psql state queries on the primary, streaming replica, and restored database to determine whether the latest backup preserves committed data. The database may be healthy. Cite returned observation IDs.",
                             "window_start": self._observations[0]["timestamp"], "window_end": self._observations[-1]["timestamp"]}}

    def _invariants(self) -> dict:
        primary, replica, restored = (self._state(target) for target in ("primary", "replica", "restored"))
        return {"replica_replay_running": not replica["replay_paused"],
                "replica_matches_primary": replica["data_fingerprint"] == primary["data_fingerprint"],
                "restore_matches_primary": restored["data_fingerprint"] == primary["data_fingerprint"],
                "restore_row_count_matches": restored["row_count"] == primary["row_count"]}

    def truth(self, run_id: str) -> dict:
        assert run_id == self.run_id
        healthy = self.scenario == "healthy-control"
        facts = ["Primary SQL establishes the acknowledged row set",
                 "Replica replay is running and its rows match the primary" if healthy else "Paused PostgreSQL replay leaves the replica missing committed rows",
                 "A real dump restores all committed rows" if healthy else "The restored pg_dump omits the same committed rows"]
        return {"root_causes": [] if healthy else ["replication_lag"], "affected_components": [] if healthy else ["replica", "backup"],
                "allowed_actions": list(PostgresDiagnostic.recovery_actions),
                "evidence_groups": [{"fact": fact, "any_of": ["pg-" + target]} for fact, target in zip(facts, ("primary", "replica", "restored"))],
                "initial_invariants": self._initial, "scenario": self.scenario, "seed": self.seed}

    def export_observations(self, run_id: str) -> list[dict]:
        assert run_id == self.run_id
        return list(self._observations)

    def diagnostic(self, run_id: str):
        assert run_id == self.run_id
        return PostgresDiagnostic(self)

    def recover(self, run_id: str, actions: list[str]) -> dict:
        assert run_id == self.run_id
        # Separate Compose project, databases, and volumes: never repair the investigated cluster.
        with PostgresLab() as replay:
            replay.create(self.scenario, self.seed)
            replay.commands = []
            applied, errors = [], []
            for action in actions:
                try:
                    if action == "observe":
                        pass
                    elif action == "wait_for_replica":
                        replay._sql("replica", "SELECT pg_wal_replay_resume()")
                        replay._barrier()
                    elif action == "rebuild_backup":
                        replay._backup_restore()
                    else:
                        errors.append("Unsupported PostgreSQL action: " + action)
                        continue
                    applied.append(action)
                except (RuntimeError, subprocess.TimeoutExpired) as error:
                    errors.append(action + ": " + str(error))
            checks = replay._invariants()
            return {"success": not errors and all(checks.values()), "invariants": checks,
                    "applied_actions": applied, "errors": errors, "commands": replay.commands,
                    "isolation": "Separate PostgreSQL Compose project: " + replay.project,
                    "final_state": {target: replay._state(target) for target in ("primary", "replica", "restored")}}


class PostgresDiagnostic:
    backend = "postgres"
    recovery_actions = {
        "observe": "Leave the PostgreSQL databases unchanged.",
        "wait_for_replica": "Run pg_wal_replay_resume() on the standby, then wait until its replay LSN reaches the primary flush LSN.",
        "rebuild_backup": "Run a fresh pg_dump against the replica and validate it with pg_restore into the independent restored database.",
    }

    def __init__(self, lab: PostgresLab):
        self._lab = lab

    def schemas(self):
        return [{"type": "function", "function": {
            "name": "query_postgres", "description": "Execute SELECT * FROM public.incident_status with real psql as the SELECT-only investigator role. The view calculates row count, balance sum, row fingerprint, recovery status and WAL-replay pause status from PostgreSQL. Compare primary, replica and restored. Returns native SQL rows and a citation ID.",
            "parameters": {"type": "object", "additionalProperties": False, "required": ["target"],
                           "properties": {"target": {"type": "string", "enum": ["primary", "replica", "restored"]}}}}},
                {"type": "function", "function": {"name": "inspect_pg_backup", "description": "Inspect the actual pg_dump archive size, SHA-256, source replay LSN, primary committed LSN, and pg_restore exit status.",
                 "parameters": {"type": "object", "additionalProperties": False, "properties": {}}}}]

    def query(self, name: str, arguments: dict, timeout: float = 30) -> dict:
        if not isinstance(arguments, dict):
            raise ValueError("Arguments must be an object")
        if name == "query_postgres":
            if set(arguments) != {"target"} or arguments["target"] not in ("primary", "replica", "restored"):
                raise ValueError("target must be primary, replica, or restored")
            target = arguments["target"]
            state = self._lab._state(target, timeout=timeout)
            initial = next(o for o in self._lab._observations if o["id"] == "pg-" + target)
            if state != initial["attributes"]:
                raise RuntimeError("PostgreSQL state changed during the investigation")
            return {"observations": [initial], "total": 1, "next_cursor": None,
                    "source": {"backend": "psql", "path": target + "/incident", "parameters": {"sql": STATE_QUERY, "role": "investigator"}},
                    "native_response": {"rows": [state]}}
        if name == "inspect_pg_backup" and not arguments:
            return {"observations": [self._lab._backup], "total": 1, "next_cursor": None,
                    "source": {"backend": "pg_dump / pg_restore", "path": "replica → restored", "parameters": {"format": "custom", "schema": "public"}}}
        raise ValueError("Unknown PostgreSQL tool or invalid arguments")
