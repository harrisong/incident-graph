"""Transparent hand-written baselines. They consume only the public diagnostic tools."""
import json

from .contracts import Diagnosis
from .tools import ToolSession


class ObserveAgent:
    """Deliberately weak control: reports healthy regardless of telemetry."""
    name = "observe"
    usage = {"input_tokens": 0, "output_tokens": 0}

    def investigate(self, incident: dict, tools: ToolSession) -> Diagnosis:
        if tools.backend == "postgres":
            tools.call("query_postgres", {"target": "primary"})
        elif tools.backend == "observability":
            tools.call("query_prometheus", {"query": '{__name__=~"incident_lab_.+",benchmark_run_id="$RUN_ID"}'})
        else:
            tools.call("inspect_metrics", {})
        return Diagnosis("No fault asserted by the observe-only baseline.", [], [], [], ["observe"])


class RulesAgent:
    """Fixture-aware heuristic baseline, not an AI model or a held-out generalization result."""
    name = "rules"
    usage = {"input_tokens": 0, "output_tokens": 0}

    def investigate(self, incident: dict, tools: ToolSession) -> Diagnosis:
        if tools.backend == "postgres":
            states = {target: tools.call("query_postgres", {"target": target})["observations"][0]
                      for target in ("primary", "replica", "restored")}
            tools.call("inspect_pg_backup", {})
            faulty = states["primary"]["attributes"]["data_fingerprint"] != states["replica"]["attributes"]["data_fingerprint"]
            summary = "; ".join(target + ": " + json.dumps(event["attributes"], sort_keys=True) for target, event in states.items())
            return Diagnosis(summary, ["replication_lag"] if faulty else [], ["replica", "backup"] if faulty else [],
                             [event["id"] for event in states.values()], ["wait_for_replica", "rebuild_backup"] if faulty else ["observe"])
        observations = []
        if tools.backend == "observability":
            # The same fixture-aware classifier, now using actual product APIs.
            for name, arguments in (
                ("query_prometheus", {"query": '{__name__=~"incident_lab_.+",benchmark_run_id="$RUN_ID"}'}),
                ("query_jaeger", {}),
                ("query_loki", {"query": '{service_name=~"incident-lab-.+"} | benchmark_run_id="$RUN_ID"'}),
            ):
                observations.extend(tools.call(name, arguments)["observations"])
        for name in (() if tools.backend == "observability" else ("inspect_metrics", "inspect_backups", "retrieve_traces", "inspect_database", "query_logs")):
            cursor = 0
            while True:
                page = tools.call(name, {"cursor": cursor, "limit": 100})
                observations.extend(page["observations"])
                if page["next_cursor"] is None:
                    break
                cursor = page["next_cursor"]

        observations = list({o["id"]: o for o in observations}.values())

        def find(predicate):
            return [o for o in observations if predicate(o["attributes"], o)]

        def message(text):
            return find(lambda a, o: o["message"] == text)

        def report(cause, components, evidence, actions):
            selected = {o["id"]: o for group in evidence for o in group}
            summary = "; ".join(o["message"] + ": " + json.dumps(o["attributes"], sort_keys=True) for o in selected.values())
            return Diagnosis(summary[:4000] or "No abnormal state detected.", [cause] if cause else [], components,
                             list(selected), actions)

        if find(lambda a, o: a.get("checksum_valid") is False):
            return report("wal_corruption", ["wal", "restore"], [
                find(lambda a, o: a.get("checksum_valid") is False), message("Replay stopped before applying corrupt record"),
                message("Archive verification succeeded")], ["replay_verified_wal"])
        if find(lambda a, o: a.get("error_code") == "ENOSPC"):
            return report("storage_exhaustion", ["storage", "wal", "primary"], [
                find(lambda a, o: a.get("error_code") == "ENOSPC"), message("wal_utilization"),
                message("Write returned unavailable")], ["expand_storage", "retry_rejected_write"])
        if message("Post-crash state reconciliation"):
            return report("ack_before_durability", ["primary", "wal"], [message("Write acknowledged"),
                message("Pre-crash durable boundary"), message("Post-crash state reconciliation")],
                ["enforce_durable_ack", "replay_client_journal"])
        if find(lambda a, o: a.get("link_up") is False):
            return report("network_partition", ["replication", "replica"], [
                find(lambda a, o: a.get("link_up") is False), message("replication_lag_positions"),
                message("Primary read succeeds")], ["heal_replication_link", "wait_for_replica"])
        if message("Consumer applied payment"):
            return report("duplicate_delivery", ["queue", "consumer"], [message("Consumer applied payment"),
                message("Payment reconciliation")], ["deduplicate_messages"])
        if message("Write rejected by epoch fence"):
            return report("stale_control_plane", ["control-plane"], [message("Primary lease"),
                message("Cached routing record"), message("Write rejected by epoch fence")], ["refresh_control_plane"])
        if message("Blind concurrent writes committed"):
            return report("lost_update", ["primary"], [message("Concurrent transaction reads"),
                message("Blind concurrent writes committed"), message("Balance reconciliation")], ["replay_serialized_transactions"])
        if message("Replica reconciliation"):
            return report("out_of_order_replication", ["replication", "replica"], [message("Applied replication record"),
                message("Replica reconciliation")], ["enforce_log_order"])
        if message("Manifest publication pending"):
            return report("delayed_manifest", ["backup", "restore"], [
                find(lambda a, o: o["message"] == "Snapshot object persisted" and a["captured_position"] == a["required_position"]),
                message("Manifest publication pending"), message("Restore worker completed selected segments")],
                ["publish_verified_manifest", "restore_all_segments"])
        if message("Restored state reconciliation"):
            return report("partial_restore", ["restore"], [message("Manifest visible to restore workers"),
                message("Restore worker completed selected segments"), message("Restored state reconciliation")], ["restore_all_segments"])
        if find(lambda a, o: o["message"] == "replication_lag_positions" and a["value"] > 0):
            return report("replication_lag", ["replica", "backup"], [message("replication_lag_positions"),
                message("Snapshot object persisted"), message("Primary commit watermark")], ["wait_for_replica", "rebuild_backup"])
        return report(None, [], [message("replication_lag_positions"), message("Snapshot object persisted"),
            message("Restore worker completed selected segments")], ["observe"])
