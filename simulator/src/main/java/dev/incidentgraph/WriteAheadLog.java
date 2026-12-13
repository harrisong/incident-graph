package dev.incidentgraph;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import java.util.zip.CRC32;

/** Checksummed, ordered WAL with explicit force boundary and deterministic crash simulation. */
public final class WriteAheadLog {
    public record Entry(long position, String key, long value) {
        public Map<String, Object> payload() { return Json.map("position", position, "key", key, "value", value); }
    }

    private final Path path;
    private final List<Entry> entries = new ArrayList<>();
    private long durablePosition;
    private int capacity = Integer.MAX_VALUE;

    public WriteAheadLog(Path path) throws IOException {
        this.path = path;
        Files.createDirectories(path.getParent());
        Files.writeString(path, "", StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING);
    }

    public synchronized Entry append(String key, long value, boolean force) throws IOException {
        if (entries.size() >= capacity) throw new IOException("ENOSPC: WAL capacity exhausted");
        var entry = new Entry(entries.size() + 1L, key, value);
        byte[] data = encode(entry).getBytes(StandardCharsets.UTF_8);
        try (var channel = FileChannel.open(path, StandardOpenOption.WRITE, StandardOpenOption.APPEND)) {
            var buffer = ByteBuffer.wrap(data);
            while (buffer.hasRemaining()) channel.write(buffer);
            if (force) channel.force(true);
        }
        entries.add(entry);
        if (force) durablePosition = entry.position();
        return entry;
    }

    private static long checksum(String payload) {
        var crc = new CRC32();
        crc.update(payload.getBytes(StandardCharsets.UTF_8));
        return crc.getValue();
    }

    private static String encode(Entry entry) {
        return Json.write(Json.map("payload", entry.payload(), "crc32", checksum(Json.write(entry.payload())))) + "\n";
    }

    public synchronized List<Entry> replay() throws IOException {
        var result = new ArrayList<Entry>();
        for (String line : Files.readAllLines(path, StandardCharsets.UTF_8)) {
            try {
                var envelope = Json.object(line);
                var payload = Json.object(Json.write(envelope.get("payload")));
                if (((Number) envelope.get("crc32")).longValue() != checksum(Json.write(payload)))
                    throw new IOException("WAL checksum mismatch at position " + (result.size() + 1));
                long position = ((Number) payload.get("position")).longValue();
                if (position != result.size() + 1L) throw new IOException("WAL sequence discontinuity");
                result.add(new Entry(position, (String) payload.get("key"), ((Number) payload.get("value")).longValue()));
            } catch (IllegalArgumentException | ClassCastException | NullPointerException e) {
                throw new IOException("Malformed WAL at position " + (result.size() + 1), e);
            }
        }
        return result;
    }

    public synchronized void corrupt(int index) throws IOException {
        var lines = Files.readAllLines(path);
        var envelope = Json.object(lines.get(index));
        envelope.put("crc32", -1);
        lines.set(index, Json.write(envelope));
        Files.write(path, lines);
    }

    public synchronized void crash() throws IOException {
        entries.removeIf(e -> e.position() > durablePosition);
        rewrite(entries);
    }

    public synchronized void replaceFromVerified(List<Entry> verified) throws IOException {
        for (int i = 0; i < verified.size(); i++) {
            if (verified.get(i).position() != i + 1L) throw new IOException("Invalid verified sequence");
        }
        entries.clear();
        entries.addAll(verified);
        durablePosition = entries.size();
        rewrite(entries);
    }

    private void rewrite(List<Entry> records) throws IOException {
        var text = new StringBuilder();
        records.forEach(e -> text.append(encode(e)));
        Files.writeString(path, text, StandardOpenOption.TRUNCATE_EXISTING);
        try (var channel = FileChannel.open(path, StandardOpenOption.WRITE)) { channel.force(true); }
    }

    public synchronized List<Entry> entries() { return List.copyOf(entries); }
    public synchronized long durablePosition() { return durablePosition; }
    public synchronized void capacity(int count) { capacity = count; }
}
