package dev.incidentgraph;

import java.net.URI;
import java.net.http.*;
import java.time.*;
import java.util.*;

import static dev.incidentgraph.Json.map;

/** OTLP/HTTP JSON export. Local evidence is authoritative even if the collector is down. */
public final class Telemetry {
    private final String endpoint = System.getenv("OTEL_EXPORTER_OTLP_ENDPOINT");
    private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();

    public void export(String runId, List<Map<String, Object>> observations) {
        if (endpoint == null || endpoint.isBlank()) return;
        Thread.startVirtualThread(() -> {
            try {
                String traceId = runId.replace("-", "");
                var logs = new ArrayList<Object>();
                var spans = new ArrayList<Object>();
                long now = Instant.now().toEpochMilli() * 1_000_000;
                int index = 0;
                for (var event : observations) {
                    long start = now + index++ * 1_000_000L;
                    String spanId = String.format("%016x", index);
                    var attributes = List.of(attribute("evidence.id", event.get("id")), attribute("benchmark.run_id", runId),
                        attribute("simulation.timestamp", event.get("timestamp")), attribute("evidence.attributes", Json.write(event.get("attributes"))),
                        attribute("evidence.observation", Json.write(event)));
                    var resource = map("attributes", List.of(attribute("service.name", "incident-lab-" + event.get("component"))));
                    logs.add(map("resource", resource, "scopeLogs", List.of(map("scope", map("name", "incident-graph"),
                        "logRecords", List.of(map("timeUnixNano", Long.toString(start), "severityNumber", 9,
                            "body", map("stringValue", Json.write(map("benchmark_run_id", runId, "observation", event))),
                            "attributes", attributes, "traceId", traceId, "spanId", spanId))))));
                    if (event.get("kind").equals("trace")) {
                        var data = Json.object(Json.write(event.get("attributes")));
                        long duration = ((Number) data.getOrDefault("duration_ms", 1)).longValue();
                        spans.add(map("resource", resource, "scopeSpans", List.of(map("scope", map("name", "incident-graph"),
                            "spans", List.of(map("traceId", traceId, "spanId", spanId, "name", event.get("message"), "kind", 2,
                                "startTimeUnixNano", Long.toString(start), "endTimeUnixNano", Long.toString(start + duration * 1_000_000),
                                "attributes", attributes, "status", map("code", "ERROR".equals(data.get("status")) ? 2 : 1)))))));
                    }
                }
                send("/v1/logs", map("resourceLogs", logs));
                send("/v1/traces", map("resourceSpans", spans));
            } catch (Exception e) {
                System.err.println("Telemetry export failed: " + e.getClass().getSimpleName());
            }
        });
    }

    private static Map<String, Object> attribute(String key, Object value) {
        return map("key", key, "value", map("stringValue", String.valueOf(value)));
    }

    private void send(String path, Object body) throws Exception {
        var request = HttpRequest.newBuilder(URI.create(endpoint.replaceAll("/$", "") + path))
            .timeout(Duration.ofSeconds(5)).header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString(Json.write(body))).build();
        var response = client.send(request, HttpResponse.BodyHandlers.discarding());
        if (response.statusCode() >= 300) throw new IllegalStateException("Collector returned " + response.statusCode());
    }
}
