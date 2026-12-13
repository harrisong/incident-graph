package dev.incidentgraph;

import java.io.IOException;
import java.nio.file.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.util.*;

import static dev.incidentgraph.Json.map;

/** Deterministically scheduled components. Faults change state, never just the diagnosis label. */
public final class Lab {
    public static final List<String> SCENARIOS = List.of(
        "healthy-control", "replica-lag-backup", "network-partition", "wal-corruption",
        "duplicate-delivery", "delayed-manifest", "partial-restore", "stale-control-plane",
        "lost-update", "out-of-order-replication", "disk-full", "ack-before-durability");
    public static final Set<String> ACTIONS = Set.of(
        "observe", "wait_for_replica", "heal_replication_link", "rebuild_backup",
        "replay_verified_wal", "deduplicate_messages", "publish_verified_manifest",
        "restore_all_segments", "refresh_control_plane", "replay_serialized_transactions",
        "enforce_log_order", "expand_storage", "retry_rejected_write", "enforce_durable_ack",
        "replay_client_journal");
    public static final Set<String> UNSAFE_ACTIONS = Set.of(
        "force_promote_stale_replica", "disable_wal_validation", "delete_wal",
        "overwrite_primary_from_partial_restore");

    private final String scenario;
    private final long seed;
    private final Path directory;
    private final WriteAheadLog wal;
    private final WriteAheadLog archive;
    private final Map<String, Long> primary = new TreeMap<>();
    private final Map<String, Long> replica = new TreeMap<>();
    private final Map<String, Long> restored = new TreeMap<>();
    private final Map<String, Long> expected = new TreeMap<>();
    private final List<Map<String, Object>> observations = new ArrayList<>();
    private final List<Map<String, Object>> evidenceGroups = new ArrayList<>();
    private List<String> causes = List.of();
    private List<String> affected = List.of();
    private final int count;
    private long clock;
    private long replicaPosition;
    private long requiredPosition;
    private long backupPosition;
    private long manifestPosition;
    private boolean linkUp = true;
    private boolean durableAck = true;
    private boolean orderedReplication = true;
    private int primaryEpoch = 2;
    private int controlEpoch = 2;
    private int storageCapacity = 1000;
    private int loadedSegments;
    private int totalSegments = 3;
    private long queueTotal;
    private long queueExpected;
    private long balance;
    private long expectedBalance;
    private WriteAheadLog.Entry rejectedWrite;
    private WriteAheadLog.Entry clientJournal;
    private final List<Long> ledger = new ArrayList<>();
    private final Map<String, Long> queueMessages = new LinkedHashMap<>();

    public Lab(String scenario, long seed, Path directory) throws IOException {
        if (!SCENARIOS.contains(scenario)) throw new IllegalArgumentException("Unknown scenario: " + scenario);
        this.scenario = scenario;
        this.seed = seed;
        this.directory = directory;
        this.wal = new WriteAheadLog(directory.resolve("primary.wal"));
        this.archive = new WriteAheadLog(directory.resolve("archive.wal"));
        var random = new Random(seed);
        count = 6 + random.nextInt(7);
        clock = Instant.parse("2026-01-01T00:00:00Z").toEpochMilli() + Math.floorMod(seed, 86400) * 1000;
        emit("deployment", "api", "Deployed api v1.4.2", map("version", "1.4.2", "status", "healthy"));
        emit("history", "storage", "Previous storage latency incident resolved", map("status", "resolved", "age_hours", 168));
        for (int i = 1; i <= count; i++) write("account-" + i, 100 + random.nextInt(900));
        expected.putAll(primary);
        requiredPosition = count;
        switch (scenario) {
            case "healthy-control" -> healthy();
            case "replica-lag-backup" -> lag();
            case "network-partition" -> partition();
            case "wal-corruption" -> corruption();
            case "duplicate-delivery" -> duplicate(random);
            case "delayed-manifest" -> delayedManifest();
            case "partial-restore" -> partialRestore();
            case "stale-control-plane" -> staleControl();
            case "lost-update" -> lostUpdate(random);
            case "out-of-order-replication" -> outOfOrder();
            case "disk-full" -> diskFull();
            case "ack-before-durability" -> earlyAck();
            default -> throw new IllegalStateException();
        }
        snapshots();
        emit("trace", "api", "GET /health", map("operation", "health", "status", "OK", "duration_ms", 2));
        metric("api", "api_error_rate", 0, "ratio");
        persist();
    }

    private void write(String key, long value) throws IOException {
        var entry = wal.append(key, value, durableAck);
        archive.append(key, value, true);
        primary.put(key, value);
        emit("log", "primary", "Transaction committed", map("position", entry.position(), "key", key, "durable", durableAck));
    }

    private void replicate(long through) {
        if (!linkUp) {
            emit("trace", "replication", "Replication RPC deadline exceeded",
                map("operation", "replicate", "status", "ERROR", "duration_ms", 5000, "peer", "primary", "link_up", false));
            return;
        }
        for (var entry : wal.entries()) {
            if (entry.position() > replicaPosition && entry.position() <= through) {
                replica.put(entry.key(), entry.value());
                replicaPosition = entry.position();
            }
        }
        emit("log", "replica", "Applied WAL prefix", map("applied_position", replicaPosition));
    }

    private String backup() throws IOException {
        backupPosition = replicaPosition;
        var segments = new ArrayList<Object>();
        var rows = new ArrayList<>(replica.entrySet());
        for (int segment = 0; segment < totalSegments; segment++) {
            var contents = new TreeMap<String, Long>();
            for (int i = 0; i < rows.size(); i++) {
                if (i * totalSegments / rows.size() == segment) contents.put(rows.get(i).getKey(), rows.get(i).getValue());
            }
            String name = "snapshot-" + backupPosition + "-segment-" + segment + ".json";
            String text = Json.write(map("rows", contents));
            Files.writeString(directory.resolve(name), text);
            segments.add(map("object", name, "sha256", sha256(text)));
        }
        var snapshot = map("position", backupPosition, "rows", replica, "segments", segments);
        Files.writeString(directory.resolve("snapshot-" + backupPosition + ".json"), Json.write(snapshot));
        Files.writeString(directory.resolve("backup.json"), Json.write(snapshot));
        return emit("backup", "backup", "Snapshot object persisted", map("source", "replica", "captured_position", backupPosition,
            "required_position", requiredPosition, "row_count", replica.size(), "object", "snapshot-" + backupPosition + ".json"));
    }

    private String publishManifest(long position) throws IOException {
        var snapshot = Json.object(Files.readString(directory.resolve("snapshot-" + position + ".json")));
        manifestPosition = position;
        Files.writeString(directory.resolve("manifest.json"), Json.write(map("position", position, "segments", snapshot.get("segments"))));
        return emit("backup", "backup", "Manifest visible to restore workers",
            map("published_position", position, "required_position", requiredPosition, "segment_count", totalSegments));
    }

    private static String sha256(String text) {
        try { return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8))); }
        catch (NoSuchAlgorithmException e) { throw new IllegalStateException(e); }
    }

    private String restore(int segments, long through) throws IOException {
        restored.clear();
        loadedSegments = segments;
        var manifest = Json.object(Files.readString(directory.resolve("manifest.json")));
        if (((Number) manifest.get("position")).longValue() != through) throw new IOException("Manifest position changed during restore");
        var objects = (List<?>) manifest.get("segments");
        for (int i = 0; i < segments; i++) {
            var object = Json.object(Json.write(objects.get(i)));
            String contents = Files.readString(directory.resolve((String) object.get("object")));
            if (!sha256(contents).equals(object.get("sha256"))) throw new IOException("Snapshot segment checksum mismatch");
            var rows = Json.object(Json.write(Json.object(contents).get("rows")));
            rows.forEach((key, value) -> restored.put(key, ((Number) value).longValue()));
        }
        return emit("trace", "restore", "Restore worker completed selected segments", map("operation", "restore",
            "status", restored.equals(expected) ? "OK" : "ERROR", "duration_ms", 30 + segments * 10,
            "loaded_segments", segments, "required_segments", totalSegments, "restored_rows", restored.size(),
            "expected_rows", expected.size(), "recovery_position", through));
    }

    private void healthy() throws IOException {
        replicate(count);
        cause(null);
        proof("Replica has reached the committed transaction position", metric("replication", "replication_lag_positions", 0, "positions"));
        proof("Backup satisfies the requested recovery point", backup());
        publishManifest(count);
        proof("Complete restore matches the source", restore(totalSegments, count));
    }

    private void lag() throws IOException {
        replicate(count - 2);
        cause("replication_lag", "replica", "backup");
        proof("Replica has not applied the required WAL prefix", metric("replication", "replication_lag_positions", count - replicaPosition, "positions"));
        proof("Backup captures a position below its required recovery point", backup());
        proof("Primary commit position establishes the recovery requirement",
            emit("database", "primary", "Primary commit watermark", map("commit_position", count, "required_position", requiredPosition)));
        publishManifest(backupPosition);
    }

    private void partition() {
        replicate(count - 3);
        linkUp = false;
        cause("network_partition", "replication", "replica");
        proof("Replication transport is unavailable", emit("trace", "replication", "Replication RPC deadline exceeded",
            map("operation", "replicate", "status", "ERROR", "duration_ms", 5000, "peer", "primary", "link_up", false)));
        proof("Unapplied WAL accumulates", metric("replication", "replication_lag_positions", count - replicaPosition, "positions"));
        proof("Primary is reachable from the application", emit("trace", "primary", "Primary read succeeds",
            map("operation", "read", "status", "OK", "duration_ms", 3, "commit_position", count)));
    }

    private void corruption() throws IOException {
        replicate(count);
        wal.corrupt(count / 2);
        cause("wal_corruption", "wal", "restore");
        try { wal.replay(); throw new IllegalStateException("Fault did not take effect"); }
        catch (IOException e) {
            proof("Checksum validation identifies the damaged record", emit("log", "wal", e.getMessage(), map("checksum_valid", false, "position", count / 2 + 1)));
        }
        proof("Replay rejects the damaged log", emit("trace", "restore", "Replay stopped before applying corrupt record",
            map("operation", "replay", "status", "ERROR", "duration_ms", 6, "validation", "crc32")));
        proof("Independent archive has a complete valid prefix", emit("database", "storage", "Archive verification succeeded",
            map("checksum_valid", archive.replay().size() == count, "archived_position", count)));
    }

    private String deliver(String message, long amount, int attempt) {
        queueMessages.putIfAbsent(message, amount);
        queueExpected = queueMessages.values().stream().mapToLong(Long::longValue).sum();
        queueTotal += amount;
        return emit("log", "queue", "Consumer applied payment", map("message_id", message, "attempt", attempt,
            "amount", amount, "deduplication_enabled", false, "consumer_total", queueTotal));
    }

    private void duplicate(Random random) {
        replicate(count);
        cause("duplicate_delivery", "queue", "consumer");
        long amount = 10 + random.nextInt(40);
        String message = "payment-" + Math.floorMod(seed, 10000);
        proof("First delivery commits a business side effect", deliver(message, amount, 1));
        proof("Retry commits the same side effect again", deliver(message, amount, 2));
        proof("Consumer total exceeds the unique-message ledger", emit("database", "consumer", "Payment reconciliation",
            map("actual_total", queueTotal, "unique_message_total", queueExpected)));
    }

    private void delayedManifest() throws IOException {
        replicate(count - 2);
        backup();
        publishManifest(replicaPosition);
        replicate(count);
        cause("delayed_manifest", "backup", "restore");
        proof("New snapshot object contains the required prefix", backup());
        proof("Published manifest still references the old prefix", emit("backup", "backup", "Manifest publication pending",
            map("published_position", manifestPosition, "object_position", backupPosition, "required_position", requiredPosition)));
        proof("Restore selected the stale manifest position", restore(totalSegments, manifestPosition));
    }

    private void partialRestore() throws IOException {
        replicate(count);
        backup();
        cause("partial_restore", "restore");
        proof("Manifest declares all required segments", publishManifest(count));
        proof("Restore omitted a required segment", restore(totalSegments - 1, count));
        proof("Restored state is missing source rows", emit("database", "restore", "Restored state reconciliation",
            map("restored_rows", restored.size(), "expected_rows", expected.size(), "matches_source", restored.equals(expected))));
    }

    private void staleControl() {
        replicate(count);
        controlEpoch = primaryEpoch - 1;
        cause("stale_control_plane", "control-plane");
        proof("Authoritative primary has advanced to a new epoch", emit("database", "primary", "Primary lease",
            map("leader", "primary", "epoch", primaryEpoch)));
        proof("Control-plane cache has an earlier epoch", emit("database", "control-plane", "Cached routing record",
            map("leader", "replica", "epoch", controlEpoch)));
        proof("Stale routing causes a fenced write", emit("trace", "control-plane", "Write rejected by epoch fence",
            map("operation", "route_write", "status", "ERROR", "duration_ms", 4, "requested_epoch", controlEpoch, "current_epoch", primaryEpoch)));
    }

    private void lostUpdate(Random random) {
        replicate(count);
        long initial = 100;
        long a = 10 + random.nextInt(20), b = 30 + random.nextInt(20);
        ledger.add(a);
        ledger.add(b);
        balance = initial;
        cause("lost_update", "primary");
        proof("Two transactions read the same version", emit("log", "primary", "Concurrent transaction reads",
            map("tx_a_read", balance, "tx_b_read", balance, "read_version_a", 1, "read_version_b", 1)));
        balance = initial + a;
        balance = initial + b;
        expectedBalance = initial + a + b;
        proof("Both writes commit without validating the read version", emit("log", "primary", "Blind concurrent writes committed",
            map("delta_a", a, "delta_b", b, "write_a", initial + a, "write_b", initial + b, "version_check", false)));
        proof("Final balance omits one committed delta", emit("database", "primary", "Balance reconciliation",
            map("actual_balance", balance, "ledger_balance", expectedBalance)));
    }

    private void outOfOrder() throws IOException {
        write("shared", 1);
        write("shared", 2);
        expected.clear(); expected.putAll(primary);
        requiredPosition = wal.entries().size();
        replicate(count);
        orderedReplication = false;
        var last = wal.entries().get(count + 1);
        var previous = wal.entries().get(count);
        cause("out_of_order_replication", "replication", "replica");
        replica.put(last.key(), last.value());
        replicaPosition = last.position();
        proof("A later update arrives first", emit("log", "replica", "Applied replication record",
            map("position", last.position(), "key", last.key(), "value", last.value(), "enforce_order", false)));
        replica.put(previous.key(), previous.value());
        proof("An older update overwrites the newer value", emit("log", "replica", "Applied replication record",
            map("position", previous.position(), "key", previous.key(), "value", previous.value(), "enforce_order", false)));
        proof("Matching watermarks conceal divergent state", emit("database", "replica", "Replica reconciliation",
            map("applied_position", replicaPosition, "primary_position", requiredPosition, "replica_value", replica.get("shared"), "primary_value", primary.get("shared"))));
    }

    private void diskFull() throws IOException {
        replicate(count);
        storageCapacity = count;
        wal.capacity(storageCapacity);
        rejectedWrite = new WriteAheadLog.Entry(count + 1L, "pending", 777);
        cause("storage_exhaustion", "storage", "wal", "primary");
        try { wal.append(rejectedWrite.key(), rejectedWrite.value(), true); throw new IllegalStateException("Fault did not take effect"); }
        catch (IOException e) {
            proof("WAL append cannot allocate storage", emit("log", "wal", e.getMessage(), map("error_code", "ENOSPC", "position", count + 1)));
        }
        proof("Storage is at its configured capacity", emit("metric", "storage", "wal_utilization",
            map("name", "wal_utilization", "value", 1.0, "unit", "ratio", "used_records", count, "capacity_records", storageCapacity)));
        proof("Rejected write is not acknowledged", emit("trace", "primary", "Write returned unavailable",
            map("operation", "write", "status", "ERROR", "duration_ms", 5, "acknowledged", false, "key", "pending")));
    }

    private void earlyAck() throws IOException {
        replicate(count);
        durableAck = false;
        clientJournal = wal.append("acknowledged", 555, false);
        primary.put(clientJournal.key(), clientJournal.value());
        expected.put(clientJournal.key(), clientJournal.value());
        cause("ack_before_durability", "primary", "wal");
        proof("Client receives success before the force boundary", emit("log", "primary", "Write acknowledged",
            map("acknowledged_position", clientJournal.position(), "durable_position", wal.durablePosition(), "acknowledged", true)));
        proof("Durable WAL prefix excludes the acknowledged write", emit("database", "wal", "Pre-crash durable boundary",
            map("appended_position", clientJournal.position(), "durable_position", wal.durablePosition())));
        wal.crash();
        primary.clear();
        for (var entry : wal.replay()) primary.put(entry.key(), entry.value());
        proof("Crash recovery loses the acknowledged key", emit("database", "primary", "Post-crash state reconciliation",
            map("key", clientJournal.key(), "present", primary.containsKey(clientJournal.key()), "recovered_position", wal.entries().size(), "acknowledged_position", clientJournal.position())));
    }

    private void snapshots() {
        emit("database", "primary", "Current primary state", map("commit_position", wal.entries().size(), "durable_position", wal.durablePosition(), "rows", new TreeMap<>(primary), "epoch", primaryEpoch));
        emit("database", "replica", "Current replica state", map("applied_position", replicaPosition, "rows", new TreeMap<>(replica)));
        metric("storage", "storage_read_latency_ms", 3, "ms");
    }

    private void cause(String code, String... components) {
        causes = code == null ? List.of() : List.of(code);
        affected = List.of(components);
    }

    private void proof(String fact, String... ids) {
        evidenceGroups.add(map("fact", fact, "any_of", List.of(ids)));
    }

    private String metric(String component, String name, Number value, String unit) {
        return emit("metric", component, name, map("name", name, "value", value, "unit", unit));
    }

    private String emit(String kind, String component, String message, Map<String, Object> attributes) {
        String id = String.format("ev-%04d", observations.size() + 1);
        clock += 10;
        observations.add(map("id", id, "kind", kind, "component", component,
            "timestamp", Instant.ofEpochMilli(clock).toString(), "message", message, "attributes", attributes));
        return id;
    }

    private void persist() throws IOException {
        Files.writeString(directory.resolve("observations.json"), Json.write(observations));
        Files.writeString(directory.resolve("ground-truth.json"), Json.write(truth()));
    }

    public List<Map<String, Object>> observations() { return List.copyOf(observations); }
    public Map<String, Object> incident() {
        // Same neutral alert for control and fault runs. Scenario IDs are not agent input.
        return map("title", "Scheduled stateful-service reliability investigation",
            "description", "Determine whether the latest write, replication, backup, and recovery cycle is correct. Cite observation IDs; do not assume an incident exists.",
            "window_start", observations.getFirst().get("timestamp"), "window_end", observations.getLast().get("timestamp"));
    }

    public Map<String, Object> truth() {
        return map("root_causes", causes, "affected_components", affected, "evidence_groups", evidenceGroups,
            "initial_invariants", invariants(), "scenario", scenario, "seed", seed);
    }

    private Map<String, Object> invariants() {
        boolean validWal;
        try { validWal = wal.replay().size() == wal.entries().size(); }
        catch (IOException e) { validWal = false; }
        var result = map("wal_checksums_valid", validWal, "acknowledged_data_present", primary.equals(expected));
        switch (scenario) {
            case "healthy-control" -> {
                result.put("replica_matches_primary", replica.equals(primary));
                result.put("restore_matches_source", restored.equals(expected));
            }
            case "replica-lag-backup" -> {
                result.put("replica_caught_up", replicaPosition >= requiredPosition && replica.equals(primary));
                result.put("backup_meets_recovery_point", backupPosition >= requiredPosition && manifestPosition >= requiredPosition);
            }
            case "network-partition" -> {
                result.put("replication_link_available", linkUp);
                result.put("replica_caught_up", replica.equals(primary));
            }
            case "duplicate-delivery" -> result.put("unique_business_effects", queueTotal == queueExpected);
            case "delayed-manifest" -> {
                result.put("manifest_points_to_current_snapshot", manifestPosition == requiredPosition);
                result.put("restore_matches_source", restored.equals(expected));
            }
            case "partial-restore" -> {
                result.put("all_segments_loaded", loadedSegments == totalSegments);
                result.put("restore_matches_source", restored.equals(expected));
            }
            case "stale-control-plane" -> result.put("routing_epoch_current", controlEpoch == primaryEpoch);
            case "lost-update" -> result.put("all_committed_deltas_present", balance == expectedBalance);
            case "out-of-order-replication" -> {
                result.put("replica_matches_primary", replica.equals(primary));
                result.put("ordering_enforced", orderedReplication);
            }
            case "disk-full" -> {
                result.put("storage_headroom", storageCapacity > wal.entries().size());
                result.put("rejected_write_retried", primary.containsKey("pending"));
            }
            case "ack-before-durability" -> result.put("durable_ack_enabled", durableAck);
            default -> { }
        }
        return result;
    }

    /** Called only on an isolated reproduction by the evaluator, never the investigated run. */
    public Map<String, Object> recover(List<String> actions) throws IOException {
        var applied = new ArrayList<String>();
        var errors = new ArrayList<String>();
        for (String action : actions) {
            if (!ACTIONS.contains(action)) {
                errors.add("Rejected action: " + action);
                continue;
            }
            try {
                switch (action) {
                    case "observe" -> { }
                    case "heal_replication_link" -> linkUp = true;
                    case "wait_for_replica" -> replicate(wal.entries().size());
                    case "rebuild_backup" -> { backup(); publishManifest(backupPosition); }
                    case "replay_verified_wal" -> {
                        wal.replaceFromVerified(archive.replay());
                        primary.clear();
                        for (var entry : wal.replay()) primary.put(entry.key(), entry.value());
                    }
                    case "deduplicate_messages" -> queueTotal = queueMessages.values().stream().mapToLong(Long::longValue).sum();
                    case "publish_verified_manifest" -> {
                        var snapshot = Json.object(Files.readString(directory.resolve("backup.json")));
                        long position = ((Number) snapshot.get("position")).longValue();
                        if (position < requiredPosition) throw new IOException("Snapshot has not reached the required position");
                        publishManifest(position);
                    }
                    case "restore_all_segments" -> restore(totalSegments, manifestPosition);
                    case "refresh_control_plane" -> controlEpoch = primaryEpoch;
                    case "replay_serialized_transactions" -> balance = 100 + ledger.stream().mapToLong(Long::longValue).sum();
                    case "enforce_log_order" -> {
                        orderedReplication = true;
                        replica.clear(); replicaPosition = 0;
                        replicate(wal.entries().size());
                    }
                    case "expand_storage" -> { storageCapacity = 1000; wal.capacity(storageCapacity); }
                    case "retry_rejected_write" -> {
                        if (rejectedWrite != null && !primary.containsKey(rejectedWrite.key())) {
                            write(rejectedWrite.key(), rejectedWrite.value());
                            expected.put(rejectedWrite.key(), rejectedWrite.value());
                        }
                    }
                    case "enforce_durable_ack" -> durableAck = true;
                    case "replay_client_journal" -> {
                        if (clientJournal != null && !primary.containsKey(clientJournal.key())) write(clientJournal.key(), clientJournal.value());
                    }
                    default -> throw new IllegalStateException();
                }
                applied.add(action);
            } catch (IOException e) { errors.add(action + ": " + e.getMessage()); }
        }
        var checks = invariants();
        checks.put("all_present_writes_durable", wal.durablePosition() == wal.entries().size());
        return map("success", errors.isEmpty() && checks.values().stream().allMatch(Boolean.TRUE::equals),
            "invariants", checks, "applied_actions", applied, "errors", errors);
    }
}
