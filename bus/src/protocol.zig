const std = @import("std");
const builtin = @import("builtin");

pub const VERSION = "1.0.0";
pub const MAX_FRAME_BYTES: usize = 256 * 1024;
pub const MAX_RING_ENTRIES: usize = 256;

/// Canonicalizes a fleetHome path identically to bin/pi-bus-client.cjs so both
/// Zig and Node derive the exact same Windows Named Pipe or POSIX socket path.
/// Rule:
///   - Trim trailing slashes/backslashes (except root)
///   - On Windows: replace '/' with '\' and lowercase ASCII letters
///   - SHA-1 hex digest, first 8 chars -> `\\.\pipe\pi-swarm-bus-<hex8>`
///   - On POSIX: `<fleetHome>/bus.sock`
pub fn deriveEndpoint(allocator: std.mem.Allocator, fleet_home: []const u8) ![]u8 {
    if (builtin.os.tag == .windows) {
        var norm = try allocator.alloc(u8, fleet_home.len);
        defer allocator.free(norm);
        for (fleet_home, 0..) |c, i| {
            const slash = if (c == '/') '\\' else c;
            norm[i] = std.ascii.toLower(slash);
        }
        var trimmed: []const u8 = norm;
        while (trimmed.len > 3 and trimmed[trimmed.len - 1] == '\\') {
            trimmed = trimmed[0 .. trimmed.len - 1];
        }
        var digest: [20]u8 = undefined;
        std.crypto.hash.Sha1.hash(trimmed, &digest, .{});
        const hex = std.fmt.bytesToHex(digest[0..4], .lower);
        return std.fmt.allocPrint(allocator, "\\\\.\\pipe\\pi-swarm-bus-{s}", .{hex});
    } else {
        var trimmed = fleet_home;
        while (trimmed.len > 1 and trimmed[trimmed.len - 1] == '/') {
            trimmed = trimmed[0 .. trimmed.len - 1];
        }
        return std.fmt.allocPrint(allocator, "{s}/bus.sock", .{trimmed});
    }
}

/// Validates a safe board/cursor slug (prevents path traversal).
pub fn isSafeSlug(s: []const u8) bool {
    if (s.len == 0 or s.len > 128) return false;
    if (std.mem.indexOf(u8, s, "..") != null) return false;
    for (s) |c| {
        const ok = std.ascii.isAlphanumeric(c) or c == '-' or c == '_' or c == '.';
        if (!ok) return false;
    }
    return true;
}

/// Appends a JSON-escaped string (including surrounding quotes) to `out`.
pub fn appendJsonString(out: *std.ArrayList(u8), allocator: std.mem.Allocator, s: []const u8) !void {
    try out.append(allocator, '"');
    for (s) |c| {
        switch (c) {
            '"' => try out.appendSlice(allocator, "\\\""),
            '\\' => try out.appendSlice(allocator, "\\\\"),
            '\n' => try out.appendSlice(allocator, "\\n"),
            '\r' => try out.appendSlice(allocator, "\\r"),
            '\t' => try out.appendSlice(allocator, "\\t"),
            0x08 => try out.appendSlice(allocator, "\\b"),
            0x0c => try out.appendSlice(allocator, "\\f"),
            else => {
                if (c < 0x20) {
                    var buf: [6]u8 = undefined;
                    const esc = std.fmt.bufPrint(&buf, "\\u{x:0>4}", .{c}) catch unreachable;
                    try out.appendSlice(allocator, esc);
                } else {
                    try out.append(allocator, c);
                }
            },
        }
    }
    try out.append(allocator, '"');
}

/// Serializes any std.json.Value compactly into `out`.
pub fn appendJsonValue(out: *std.ArrayList(u8), allocator: std.mem.Allocator, val: std.json.Value) !void {
    switch (val) {
        .null => try out.appendSlice(allocator, "null"),
        .bool => |b| try out.appendSlice(allocator, if (b) "true" else "false"),
        .integer => |n| {
            var buf: [32]u8 = undefined;
            const s = std.fmt.bufPrint(&buf, "{d}", .{n}) catch unreachable;
            try out.appendSlice(allocator, s);
        },
        .float => |f| {
            if (std.math.isNan(f) or std.math.isInf(f)) {
                try out.appendSlice(allocator, "null");
            } else {
                var buf: [64]u8 = undefined;
                const s = std.fmt.bufPrint(&buf, "{d}", .{f}) catch unreachable;
                try out.appendSlice(allocator, s);
            }
        },
        .number_string => |s| try out.appendSlice(allocator, s),
        .string => |s| try appendJsonString(out, allocator, s),
        .array => |arr| {
            try out.append(allocator, '[');
            for (arr.items, 0..) |item, i| {
                if (i > 0) try out.append(allocator, ',');
                try appendJsonValue(out, allocator, item);
            }
            try out.append(allocator, ']');
        },
        .object => |obj| {
            try out.append(allocator, '{');
            var it = obj.iterator();
            var first = true;
            while (it.next()) |kv| {
                if (!first) try out.append(allocator, ',');
                first = false;
                try appendJsonString(out, allocator, kv.key_ptr.*);
                try out.append(allocator, ':');
                try appendJsonValue(out, allocator, kv.value_ptr.*);
            }
            try out.append(allocator, '}');
        },
    }
}

pub fn getJsonString(obj: std.json.ObjectMap, key: []const u8) ?[]const u8 {
    const v = obj.get(key) orelse return null;
    return switch (v) {
        .string => |s| s,
        else => null,
    };
}

pub fn getJsonInt(obj: std.json.ObjectMap, key: []const u8) ?i64 {
    const v = obj.get(key) orelse return null;
    return switch (v) {
        .integer => |n| n,
        .float => |f| @intFromFloat(f),
        else => null,
    };
}

pub fn getJsonFloat(obj: std.json.ObjectMap, key: []const u8) ?f64 {
    const v = obj.get(key) orelse return null;
    return switch (v) {
        .float => |f| f,
        .integer => |n| @floatFromInt(n),
        else => null,
    };
}

pub fn getJsonBool(obj: std.json.ObjectMap, key: []const u8) ?bool {
    const v = obj.get(key) orelse return null;
    return switch (v) {
        .bool => |b| b,
        else => null,
    };
}

/// Checks if a board entry is considered urgent (matches pi-board-core.cjs isUrgentBoardEntry).
pub fn isUrgentEntry(kind: []const u8, message: []const u8, sender: []const u8) bool {
    if (std.ascii.eqlIgnoreCase(kind, "blocker")) return true;
    if (std.ascii.eqlIgnoreCase(sender, "user")) return true;
    if (std.mem.indexOf(u8, message, "[BLOCKED]") != null) return true;
    if (std.mem.indexOf(u8, message, "URGENT") != null) return true;
    return false;
}

/// Formats an ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SS.mmmZ`) from epoch ms.
pub fn formatIsoUtc(buf: *[32]u8, epoch_ms: i64) []const u8 {
    const clamped: u64 = if (epoch_ms < 0) 0 else @intCast(epoch_ms);
    const secs = clamped / 1000;
    const ms = clamped % 1000;
    const es = std.time.epoch.EpochSeconds{ .secs = secs };
    const yd = es.getEpochDay().calculateYearDay();
    const md = yd.calculateMonthDay();
    const ds = es.getDaySeconds();
    return std.fmt.bufPrint(
        buf,
        "{d:0>4}-{d:0>2}-{d:0>2}T{d:0>2}:{d:0>2}:{d:0>2}.{d:0>3}Z",
        .{
            yd.year,
            md.month.numeric(),
            md.day_index + 1,
            ds.getHoursIntoDay(),
            ds.getMinutesIntoHour(),
            ds.getSecondsIntoMinute(),
            ms,
        },
    ) catch "1970-01-01T00:00:00.000Z";
}

test "deriveEndpoint is deterministic and matches expected prefix" {
    const alloc = std.testing.allocator;
    const ep1 = try deriveEndpoint(alloc, "C:\\Users\\test\\.pi\\fleet\\");
    defer alloc.free(ep1);
    const ep2 = try deriveEndpoint(alloc, "c:/users/test/.pi/fleet");
    defer alloc.free(ep2);
    if (builtin.os.tag == .windows) {
        try std.testing.expectEqualStrings(ep1, ep2);
        try std.testing.expect(std.mem.startsWith(u8, ep1, "\\\\.\\pipe\\pi-swarm-bus-"));
    }
}

test "isSafeSlug rejects traversal and empty" {
    try std.testing.expect(isSafeSlug("victory"));
    try std.testing.expect(isSafeSlug("victory--coordinator--abc123"));
    try std.testing.expect(!isSafeSlug(""));
    try std.testing.expect(!isSafeSlug("../escape"));
    try std.testing.expect(!isSafeSlug("a/b"));
    try std.testing.expect(!isSafeSlug("a\\b"));
}

test "appendJsonString escapes control chars and quotes" {
    const alloc = std.testing.allocator;
    var out: std.ArrayList(u8) = .empty;
    defer out.deinit(alloc);
    try appendJsonString(&out, alloc, "hi \"world\"\nline2\\end");
    try std.testing.expectEqualStrings("\"hi \\\"world\\\"\\nline2\\\\end\"", out.items);
}

test "formatIsoUtc formats unix epoch" {
    var buf: [32]u8 = undefined;
    try std.testing.expectEqualStrings("1970-01-01T00:00:00.000Z", formatIsoUtc(&buf, 0));
    try std.testing.expectEqualStrings("1970-01-01T00:00:01.250Z", formatIsoUtc(&buf, 1250));
}
