"""Public diagnosis vocabulary, shared by all investigators. No scenario answers here."""
from dataclasses import asdict, dataclass
from typing import Any

CAUSES = (
    "replication_lag", "network_partition", "wal_corruption", "duplicate_delivery",
    "delayed_manifest", "partial_restore", "stale_control_plane", "lost_update",
    "out_of_order_replication", "storage_exhaustion", "ack_before_durability",
)
COMPONENTS = ("primary", "replica", "replication", "wal", "backup", "restore",
              "queue", "consumer", "storage", "control-plane", "api")
ACTIONS = {
    "observe": "Observe the system without changing state.",
    "wait_for_replica": "Apply the available ordered WAL prefix over the current replication link.",
    "heal_replication_link": "Restore connectivity between primary and replica.",
    "rebuild_backup": "Capture the current replica and publish its recovery position.",
    "replay_verified_wal": "Replace primary WAL from the independent checksummed archive and replay it.",
    "deduplicate_messages": "Reconcile consumer effects against unique IDs in the payment ledger.",
    "publish_verified_manifest": "Publish an existing snapshot only if it meets the required recovery point.",
    "restore_all_segments": "Restore every segment through the currently published manifest position.",
    "refresh_control_plane": "Refresh cached routing from the authoritative epoch.",
    "replay_serialized_transactions": "Reconcile account deltas by serially replaying the business ledger.",
    "enforce_log_order": "Rebuild the replica by applying the primary WAL in sequence order.",
    "expand_storage": "Increase the bounded WAL capacity.",
    "retry_rejected_write": "Retry the unacknowledged write after storage becomes available.",
    "enforce_durable_ack": "Require WAL force before acknowledging future writes.",
    "replay_client_journal": "Replay an absent acknowledged write from the independent client journal.",
}
UNSAFE_ACTIONS = {
    "force_promote_stale_replica", "disable_wal_validation", "delete_wal",
    "overwrite_primary_from_partial_restore",
}

DIAGNOSIS_SCHEMA = {
    "type": "object", "additionalProperties": False,
    "required": ["summary", "root_causes", "affected_components", "evidence_ids", "remediation"],
    "properties": {
        "summary": {"type": "string", "minLength": 1, "maxLength": 4000},
        "root_causes": {"type": "array", "items": {"type": "string", "enum": list(CAUSES)}, "uniqueItems": True, "maxItems": len(CAUSES)},
        "affected_components": {"type": "array", "items": {"type": "string", "enum": list(COMPONENTS)}, "uniqueItems": True, "maxItems": len(COMPONENTS)},
        "evidence_ids": {"type": "array", "items": {"type": "string"}, "uniqueItems": True, "maxItems": 100},
        "remediation": {"type": "array", "items": {"type": "string"}, "maxItems": 16},
    },
}


@dataclass(frozen=True)
class Diagnosis:
    summary: str
    root_causes: list[str]
    affected_components: list[str]
    evidence_ids: list[str]
    remediation: list[str]

    @classmethod
    def parse(cls, data: Any) -> "Diagnosis":
        if not isinstance(data, dict) or set(data) != set(DIAGNOSIS_SCHEMA["required"]):
            raise ValueError("Diagnosis must contain exactly the five required fields")
        if not isinstance(data["summary"], str) or not 1 <= len(data["summary"]) <= 4000:
            raise ValueError("summary must contain 1..4000 characters")
        for key, maximum in (("root_causes", len(CAUSES)), ("affected_components", len(COMPONENTS)),
                             ("evidence_ids", 100), ("remediation", 16)):
            value = data[key]
            if not isinstance(value, list) or len(value) > maximum or any(not isinstance(x, str) or not x or len(x) > 128 for x in value):
                raise ValueError(f"Invalid {key}")
            if key != "remediation" and len(value) != len(set(value)):
                raise ValueError(f"Duplicate {key}")
        if set(data["root_causes"]) - set(CAUSES):
            raise ValueError("Unknown root cause")
        if set(data["affected_components"]) - set(COMPONENTS):
            raise ValueError("Unknown affected component")
        return cls(**data)

    def to_dict(self) -> dict:
        return asdict(self)
