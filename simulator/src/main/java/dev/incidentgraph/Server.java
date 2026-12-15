package dev.incidentgraph;

import com.sun.net.httpserver.*;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.MessageDigest;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicLong;

import static dev.incidentgraph.Json.map;

public final class Server {
    private record Run(Lab lab, String scenario, long seed) {}
    private final Map<String, Run> runs = new ConcurrentHashMap<>();
    private final String adminToken;
    private final Path data;
    private final Telemetry telemetry = new Telemetry();
    private final AtomicLong created = new AtomicLong();
    private final Map<String, Object> runtime;
    private static final Map<String, String> TOOL_KINDS = Map.of(
        "query_logs", "log", "inspect_metrics", "metric", "retrieve_traces", "trace",
        "inspect_database", "database", "inspect_backups", "backup", "review_deployments", "deployment", "historical_incidents", "history");

    private Server(String adminToken, Path data) throws Exception {
        this.adminToken = adminToken;
        this.data = data;
        Path artifact = Path.of(Server.class.getProtectionDomain().getCodeSource().getLocation().toURI());
        String hash = Files.isRegularFile(artifact)
            ? HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(Files.readAllBytes(artifact))) : "classes-directory";
        runtime = map("status", "ok", "version", "0.1.0", "dataset_version", "stateful-v0.1",
            "java_version", System.getProperty("java.version"), "java_vendor", System.getProperty("java.vendor"), "jar_sha256", hash);
    }

    public static void main(String[] args) throws Exception {
        int port = Integer.parseInt(System.getenv().getOrDefault("LAB_PORT", "8081"));
        String bind = System.getenv().getOrDefault("LAB_BIND", "127.0.0.1");
        String token = System.getenv("LAB_ADMIN_TOKEN");
        if (token == null || token.length() < 16) throw new IllegalArgumentException("LAB_ADMIN_TOKEN must contain at least 16 characters");
        Path data = Path.of(System.getenv().getOrDefault("LAB_DATA_DIR", ".incident-bench/lab"));
        Files.createDirectories(data);
        var app = new Server(token, data);
        var server = HttpServer.create(new InetSocketAddress(bind, port), 32);
        server.createContext("/", app::handle);
        server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
        Runtime.getRuntime().addShutdownHook(new Thread(() -> server.stop(0)));
        server.start();
        System.out.println("Incident Graph lab listening on " + bind + ":" + server.getAddress().getPort());
    }

    private void handle(HttpExchange exchange) throws IOException {
        try {
            route(exchange);
        } catch (IllegalArgumentException e) {
            respond(exchange, 400, map("error", e.getMessage() == null ? "Invalid request" : e.getMessage()));
        } catch (Exception e) {
            System.err.println("Request failed: " + e);
            respond(exchange, 500, map("error", "Simulator operation failed"));
        } finally { exchange.close(); }
    }

    private void route(HttpExchange exchange) throws IOException {
        String path = exchange.getRequestURI().getPath();
        String method = exchange.getRequestMethod();
        if (method.equals("GET") && path.equals("/health")) {
            respond(exchange, 200, runtime); return;
        }
        if (method.equals("GET") && path.equals("/metrics")) {
            var text = new StringBuilder("# TYPE incident_lab_runs_total counter\nincident_lab_runs_total " + created.get() + "\n");
            for (var entry : new TreeMap<>(runs).entrySet()) {
                for (var event : entry.getValue().lab.observations()) {
                    if (!event.get("kind").equals("metric")) continue;
                    var attr = Json.object(Json.write(event.get("attributes")));
                    text.append("incident_lab_").append(attr.get("name")).append("{component=\"")
                        .append(event.get("component")).append("\",benchmark_run_id=\"").append(entry.getKey())
                        .append("\",evidence_id=\"").append(event.get("id"))
                        .append("\",simulation_timestamp=\"").append(event.get("timestamp"))
                        .append("\",unit=\"").append(attr.get("unit"))
                        .append("\"} ").append(attr.get("value")).append('\n');
                }
            }
            byte[] bytes = text.toString().getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/plain; version=0.0.4");
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes); return;
        }
        if (method.equals("GET") && path.equals("/v1/scenarios")) {
            if (!authorized(exchange)) return;
            respond(exchange, 200, map("scenarios", Lab.SCENARIOS)); return;
        }
        if (method.equals("POST") && path.equals("/v1/runs")) {
            if (!authorized(exchange)) return;
            var body = body(exchange);
            String scenario = string(body, "scenario");
            long seed = integer(body.getOrDefault("seed", 7L), "seed");
            String id = UUID.randomUUID().toString();
            // Keep a bounded resident set; artifacts remain on disk for replay/audit.
            synchronized (runs) {
                if (runs.size() >= 1000) {
                    respond(exchange, 409, map("error", "Resident run limit reached; restart the lab for a new batch")); return;
                }
                Lab lab = new Lab(scenario, seed, data.resolve(id));
                runs.put(id, new Run(lab, scenario, seed));
                created.incrementAndGet();
                telemetry.export(id, lab.observations());
                respond(exchange, 201, map("run_id", id, "incident", lab.incident(), "telemetry", map(
                    "observations", lab.observations().size(),
                    "metrics", lab.observations().stream().filter(e -> e.get("kind").equals("metric")).count(),
                    "traces", lab.observations().stream().filter(e -> e.get("kind").equals("trace")).count())));
            }
            return;
        }
        String[] parts = path.split("/");
        if (parts.length == 5 && parts[1].equals("v1") && parts[2].equals("runs")) {
            Run run = runs.get(parts[3]);
            if (run == null) { respond(exchange, 404, map("error", "Run not found")); return; }
            String operation = parts[4];
            if (method.equals("GET") && operation.equals("incident")) { respond(exchange, 200, run.lab.incident()); return; }
            if (method.equals("GET") && operation.equals("truth")) {
                if (authorized(exchange)) respond(exchange, 200, run.lab.truth());
                return;
            }
            if (method.equals("POST") && operation.equals("query")) {
                var body = body(exchange);
                String kind = TOOL_KINDS.get(string(body, "tool"));
                if (kind == null) throw new IllegalArgumentException("Unknown diagnostic tool");
                var filters = body.containsKey("arguments") ? asObject(body.get("arguments")) : Map.<String, Object>of();
                for (String key : filters.keySet()) {
                    if (!Set.of("component", "query", "limit", "cursor").contains(key)) throw new IllegalArgumentException("Unknown query argument: " + key);
                }
                String component = optionalString(filters, "component");
                String query = optionalString(filters, "query").toLowerCase(Locale.ROOT);
                long limitValue = integer(filters.getOrDefault("limit", 50L), "limit");
                long cursorValue = integer(filters.getOrDefault("cursor", 0L), "cursor");
                if (limitValue < 1 || limitValue > 100 || cursorValue < 0 || cursorValue > 100000)
                    throw new IllegalArgumentException("limit must be 1..100; cursor must be 0..100000");
                int limit = (int) limitValue, cursor = (int) cursorValue;
                var matches = run.lab.observations().stream().filter(e -> e.get("kind").equals(kind))
                    .filter(e -> component.isEmpty() || e.get("component").equals(component))
                    .filter(e -> query.isEmpty() || Json.write(e).toLowerCase(Locale.ROOT).contains(query)).toList();
                int start = Math.min(cursor, matches.size()), end = Math.min(start + limit, matches.size());
                respond(exchange, 200, map("observations", matches.subList(start, end), "total", matches.size(),
                    "next_cursor", end < matches.size() ? end : null)); return;
            }
            if (method.equals("POST") && operation.equals("recover")) {
                if (!authorized(exchange)) return;
                Object input = body(exchange).get("actions");
                if (!(input instanceof List<?> list) || list.size() > 16 || list.stream().anyMatch(a -> !(a instanceof String)))
                    throw new IllegalArgumentException("actions must be an array of at most 16 strings");
                var actions = new ArrayList<String>();
                list.forEach(a -> actions.add((String) a));
                Path recovery = data.resolve("recovery-" + UUID.randomUUID());
                Lab isolated = new Lab(run.scenario, run.seed, recovery);
                Map<String, Object> result = isolated.recover(actions);
                Files.writeString(recovery.resolve("recovery.json"), Json.write(result));
                respond(exchange, 200, result); return;
            }
        }
        respond(exchange, 404, map("error", "Endpoint not found"));
    }

    private boolean authorized(HttpExchange exchange) throws IOException {
        String supplied = exchange.getRequestHeaders().getFirst("X-Admin-Token");
        if (supplied != null && MessageDigest.isEqual(supplied.getBytes(StandardCharsets.UTF_8), adminToken.getBytes(StandardCharsets.UTF_8))) return true;
        respond(exchange, 403, map("error", "Evaluator authentication required")); return false;
    }

    private static Map<String, Object> body(HttpExchange exchange) throws IOException {
        byte[] bytes = exchange.getRequestBody().readNBytes(65537);
        if (bytes.length > 65536) throw new IllegalArgumentException("Request body exceeds 64 KiB");
        return Json.object(new String(bytes, StandardCharsets.UTF_8));
    }

    private static Map<String, Object> asObject(Object value) {
        if (!(value instanceof Map<?, ?>)) throw new IllegalArgumentException("arguments must be an object");
        return Json.object(Json.write(value));
    }

    private static String string(Map<String, Object> body, String key) {
        if (!(body.get(key) instanceof String s) || s.isBlank()) throw new IllegalArgumentException(key + " must be a nonempty string");
        return s;
    }

    private static String optionalString(Map<String, Object> body, String key) {
        if (!body.containsKey(key)) return "";
        if (!(body.get(key) instanceof String s)) throw new IllegalArgumentException(key + " must be a string");
        return s;
    }

    private static long integer(Object value, String key) {
        if (!(value instanceof Long || value instanceof Integer)) throw new IllegalArgumentException(key + " must be an integer");
        return ((Number) value).longValue();
    }

    private static void respond(HttpExchange exchange, int status, Object body) throws IOException {
        byte[] bytes = Json.write(body).getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        exchange.getResponseHeaders().set("Cache-Control", "no-store");
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
    }
}
