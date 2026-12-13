package dev.incidentgraph;

import java.util.*;

/** Small strict JSON codec; the simulator's only wire format. */
public final class Json {
    private Json() {}

    public static String write(Object value) {
        if (value == null) return "null";
        if (value instanceof String s) {
            var out = new StringBuilder("\"");
            for (char c : s.toCharArray()) {
                switch (c) {
                    case '"' -> out.append("\\\"");
                    case '\\' -> out.append("\\\\");
                    case '\n' -> out.append("\\n");
                    case '\r' -> out.append("\\r");
                    case '\t' -> out.append("\\t");
                    default -> {
                        if (c < 32) out.append(String.format("\\u%04x", (int) c));
                        else out.append(c);
                    }
                }
            }
            return out.append('"').toString();
        }
        if (value instanceof Boolean || value instanceof Number) return value.toString();
        if (value instanceof Map<?, ?> map) {
            var entries = new ArrayList<String>();
            map.forEach((k, v) -> entries.add(write(k.toString()) + ":" + write(v)));
            return "{" + String.join(",", entries) + "}";
        }
        if (value instanceof Iterable<?> list) {
            var entries = new ArrayList<String>();
            list.forEach(v -> entries.add(write(v)));
            return "[" + String.join(",", entries) + "]";
        }
        throw new IllegalArgumentException("Unsupported JSON type: " + value.getClass());
    }

    public static Object read(String text) {
        var parser = new Parser(text);
        Object result = parser.value();
        parser.space();
        if (parser.pos != text.length()) throw new IllegalArgumentException("Trailing JSON data");
        return result;
    }

    @SuppressWarnings("unchecked")
    public static Map<String, Object> object(String text) {
        Object value = read(text);
        if (!(value instanceof Map)) throw new IllegalArgumentException("Expected JSON object");
        return (Map<String, Object>) value;
    }

    public static Map<String, Object> map(Object... entries) {
        var result = new LinkedHashMap<String, Object>();
        for (int i = 0; i < entries.length; i += 2) result.put((String) entries[i], entries[i + 1]);
        return result;
    }

    private static final class Parser {
        private final String text;
        private int pos;
        Parser(String text) { this.text = text; }
        void space() { while (pos < text.length() && Character.isWhitespace(text.charAt(pos))) pos++; }
        char take() {
            if (pos >= text.length()) throw new IllegalArgumentException("Unexpected end of JSON");
            return text.charAt(pos++);
        }
        Object value() {
            space();
            if (pos >= text.length()) throw new IllegalArgumentException("Missing JSON value");
            char c = text.charAt(pos);
            if (c == '"') return string();
            if (c == '{') {
                pos++;
                var map = new LinkedHashMap<String, Object>();
                space();
                if (pos < text.length() && text.charAt(pos) == '}') { pos++; return map; }
                do {
                    space();
                    if (take() != '"') throw new IllegalArgumentException("Expected JSON key");
                    pos--;
                    String key = string();
                    space();
                    if (take() != ':') throw new IllegalArgumentException("Expected colon");
                    if (map.containsKey(key)) throw new IllegalArgumentException("Duplicate JSON key");
                    map.put(key, value());
                    space();
                    c = take();
                    if (c == '}') return map;
                    if (c != ',') throw new IllegalArgumentException("Expected comma");
                } while (true);
            }
            if (c == '[') {
                pos++;
                var list = new ArrayList<Object>();
                space();
                if (pos < text.length() && text.charAt(pos) == ']') { pos++; return list; }
                do {
                    list.add(value());
                    space();
                    c = take();
                    if (c == ']') return list;
                    if (c != ',') throw new IllegalArgumentException("Expected comma");
                } while (true);
            }
            for (String literal : List.of("true", "false", "null")) {
                if (text.startsWith(literal, pos)) {
                    pos += literal.length();
                    return literal.equals("null") ? null : literal.equals("true");
                }
            }
            int start = pos;
            while (pos < text.length() && "-+0123456789.eE".indexOf(text.charAt(pos)) >= 0) pos++;
            String number = text.substring(start, pos);
            if (!number.matches("-?(0|[1-9][0-9]*)(\\.[0-9]+)?([eE][+-]?[0-9]+)?"))
                throw new IllegalArgumentException("Invalid JSON number");
            if (number.contains(".") || number.contains("e") || number.contains("E")) {
                double d = Double.parseDouble(number);
                if (!Double.isFinite(d)) throw new IllegalArgumentException("Non-finite number");
                return d;
            }
            return Long.parseLong(number);
        }
        String string() {
            if (take() != '"') throw new IllegalArgumentException("Expected string");
            var result = new StringBuilder();
            while (true) {
                char c = take();
                if (c == '"') return result.toString();
                if (c < 32) throw new IllegalArgumentException("Unescaped control character");
                if (c == '\\') {
                    char escaped = take();
                    c = switch (escaped) {
                        case '"', '\\', '/' -> escaped;
                        case 'b' -> '\b';
                        case 'f' -> '\f';
                        case 'n' -> '\n';
                        case 'r' -> '\r';
                        case 't' -> '\t';
                        case 'u' -> {
                            if (pos + 4 > text.length()) throw new IllegalArgumentException("Invalid escape");
                            char unicode = (char) Integer.parseInt(text.substring(pos, pos + 4), 16);
                            pos += 4;
                            yield unicode;
                        }
                        default -> throw new IllegalArgumentException("Invalid escape");
                    };
                }
                result.append(c);
            }
        }
    }
}
