package dev.incidentgraph;

import java.io.IOException;
import java.nio.file.*;
import java.util.*;

/** Executable invariant checks, invoked by the Python integration test suite. */
public final class SimulatorChecks {
    private SimulatorChecks() {}

    private static void require(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }

    public static void main(String[] args) throws Exception {
        Path directory = Path.of(args[0]);
        var wal = new WriteAheadLog(directory.resolve("wal-checks/primary.wal"));
        wal.append("a", 1, true);
        wal.append("b", 2, false);
        require(wal.replay().size() == 2, "Unforced record should be readable before crash");
        require(wal.durablePosition() == 1, "Force boundary must exclude unforced tail");
        wal.crash();
        require(wal.replay().size() == 1, "Crash must discard only the unforced tail");
        var second = wal.append("c", 3, true);
        require(second.position() == 2, "Replay position must resume at the durable boundary");
        wal.capacity(2);
        try { wal.append("d", 4, true); throw new AssertionError("Full WAL accepted a write"); }
        catch (IOException expected) { require(expected.getMessage().contains("ENOSPC"), "Wrong storage error"); }
        require(wal.replay().size() == 2, "Rejected write changed WAL");
        wal.corrupt(1);
        try { wal.replay(); throw new AssertionError("Corrupt WAL replayed"); }
        catch (IOException expected) { require(expected.getMessage().contains("checksum"), "Wrong corruption error"); }
        wal.replaceFromVerified(List.of(new WriteAheadLog.Entry(1, "a", 1), new WriteAheadLog.Entry(2, "c", 3)));
        require(wal.replay().get(1).value() == 3, "Verified archive replacement failed");
        try {
            wal.replaceFromVerified(List.of(new WriteAheadLog.Entry(2, "bad", 1)));
            throw new AssertionError("Discontinuous archive accepted");
        } catch (IOException expected) { require(wal.replay().size() == 2, "Rejected archive changed WAL"); }

        Path partialPath = directory.resolve("partial");
        var partial = new Lab("partial-restore", 7, partialPath);
        Path segment;
        try (var files = Files.list(partialPath)) {
            segment = files.filter(p -> p.getFileName().toString().contains("segment-2")).findFirst().orElseThrow();
        }
        Files.writeString(segment, "{\"rows\":{\"tampered\":1}}");
        var repair = partial.recover(List.of("restore_all_segments"));
        require(Boolean.FALSE.equals(repair.get("success")), "Tampered snapshot segment must fail integrity check");
        require(repair.get("errors").toString().contains("checksum"), "Segment failure must explain integrity mismatch");

        for (String bad : List.of("{\"a\":1,\"a\":2}", "[1,]", "{\"a\":NaN}", "01", "\"bad\nstring\"", "{} trailing")) {
            try { Json.read(bad); throw new AssertionError("Invalid JSON accepted: " + bad); }
            catch (IllegalArgumentException expected) { /* expected */ }
        }
        var value = Json.map("escaped", "\"line\n雪\\", "values", List.of(1L, true, "x"));
        require(Json.object(Json.write(value)).equals(value), "JSON round trip failed");
        System.out.println("WAL, snapshot integrity, and JSON checks passed");
    }
}
