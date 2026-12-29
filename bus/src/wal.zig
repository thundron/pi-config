const std = @import("std");
const protocol = @import("protocol.zig");

/// Durable Write-Ahead Log (WAL) operations on `<fleetHome>/`:
///   - `boards/<slug>.jsonl` (append-only, compatible 1:1 with pi-board-core.cjs)
///   - `cursors/<key>.json` (atomic monotonic cursor updates)
///   - `bus.json` (atomic discovery metadata for clients and UI SSE bridge)
pub const BoardFileStats = struct {
    max_seq: i64 = 0,
    file_size: u64 = 0,
    tail_lines: std.ArrayList([]u8) = .empty,

    pub fn deinit(self: *BoardFileStats, allocator: std.mem.Allocator) void {
        for (self.tail_lines.items) |l| allocator.free(l);
        self.tail_lines.deinit(allocator);
    }
};

pub fn ensureFleetDirs(allocator: std.mem.Allocator, io: std.Io, fleet_home: []const u8) !void {
    const subdirs = [_][]const u8{ "", "boards", "cursors", "presence", "runs", "swarms" };
    for (subdirs) |sub| {
        const p = if (sub.len == 0)
            try allocator.dupe(u8, fleet_home)
        else
            try std.fs.path.join(allocator, &.{ fleet_home, sub });
        defer allocator.free(p);
        std.Io.Dir.cwd().createDirPath(io, p) catch {};
    }
}

pub fn boardFilePath(allocator: std.mem.Allocator, fleet_home: []const u8, board_id: []const u8) ![]u8 {
    if (!protocol.isSafeSlug(board_id)) return error.InvalidBoardId;
    const fname = try std.fmt.allocPrint(allocator, "{s}.jsonl", .{board_id});
    defer allocator.free(fname);
    return std.fs.path.join(allocator, &.{ fleet_home, "boards", fname });
}

pub fn cursorFilePath(allocator: std.mem.Allocator, fleet_home: []const u8, cursor_key: []const u8) ![]u8 {
    if (!protocol.isSafeSlug(cursor_key)) return error.InvalidCursorKey;
    const fname = try std.fmt.allocPrint(allocator, "{s}.json", .{cursor_key});
    defer allocator.free(fname);
    return std.fs.path.join(allocator, &.{ fleet_home, "cursors", fname });
}

pub fn busMetaPath(allocator: std.mem.Allocator, fleet_home: []const u8) ![]u8 {
    return std.fs.path.join(allocator, &.{ fleet_home, "bus.json" });
}

/// Reads an existing board JSONL file to recover the highest `seq`, file size,
/// and the last `max_keep` lines so a restarted `pi-busd` hydrates in < 20ms.
pub fn hydrateBoardFile(
    allocator: std.mem.Allocator,
    io: std.Io,
    file_path: []const u8,
    max_keep: usize,
) !BoardFileStats {
    var stats: BoardFileStats = .{};
    errdefer stats.deinit(allocator);

    const f = std.Io.Dir.openFileAbsolute(io, file_path, .{ .mode = .read_only }) catch |err| switch (err) {
        error.FileNotFound => return stats,
        else => return err,
    };
    defer f.close(io);

    const st = try f.stat(io);
    stats.file_size = st.size;
    if (st.size == 0) return stats;

    // Read up to last 2 MiB for hydration (always covers >256 entries and max seq).
    const max_read: u64 = 2 * 1024 * 1024;
    const start_off: u64 = if (st.size > max_read) st.size - max_read else 0;
    const to_read: usize = @intCast(st.size - start_off);
    const buf = try allocator.alloc(u8, to_read);
    defer allocator.free(buf);

    const n = try f.readPositionalAll(io, buf, start_off);
    var slice = buf[0..n];
    if (start_off > 0) {
        if (std.mem.indexOfScalar(u8, slice, '\n')) |nl| {
            slice = slice[nl + 1 ..];
        } else {
            return stats;
        }
    }

    var it = std.mem.splitScalar(u8, slice, '\n');
    while (it.next()) |raw_line| {
        const line = std.mem.trim(u8, raw_line, " \t\r");
        if (line.len == 0 or line[0] != '{') continue;
        if (extractSeqFast(line)) |s| {
            if (s > stats.max_seq) stats.max_seq = s;
        }
        const dup = try allocator.dupe(u8, line);
        if (stats.tail_lines.items.len >= max_keep and max_keep > 0) {
            allocator.free(stats.tail_lines.orderedRemove(0));
        }
        if (max_keep > 0) {
            try stats.tail_lines.append(allocator, dup);
        } else {
            allocator.free(dup);
        }
    }
    return stats;
}

/// Fast scanner for `"seq":<int>` inside a board JSONL line without full DOM alloc.
pub fn extractSeqFast(line: []const u8) ?i64 {
    const needle = "\"seq\":";
    const pos = std.mem.indexOf(u8, line, needle) orelse return null;
    var i = pos + needle.len;
    while (i < line.len and (line[i] == ' ' or line[i] == '\t')) : (i += 1) {}
    const start = i;
    while (i < line.len and std.ascii.isDigit(line[i])) : (i += 1) {}
    if (i == start) return null;
    return std.fmt.parseInt(i64, line[start..i], 10) catch null;
}

/// Appends one NDJSON line durably to `<fleetHome>/boards/<board_id>.jsonl` and
/// returns the new file size (byte offset after the written line).
pub fn appendBoardLine(
    allocator: std.mem.Allocator,
    io: std.Io,
    fleet_home: []const u8,
    board_id: []const u8,
    line_no_nl: []const u8,
) !u64 {
    const boards_dir = try std.fs.path.join(allocator, &.{ fleet_home, "boards" });
    defer allocator.free(boards_dir);
    std.Io.Dir.cwd().createDirPath(io, boards_dir) catch {};

    const path = try boardFilePath(allocator, fleet_home, board_id);
    defer allocator.free(path);

    const f = std.Io.Dir.openFileAbsolute(io, path, .{ .mode = .read_write }) catch |err| switch (err) {
        error.FileNotFound => try std.Io.Dir.createFileAbsolute(io, path, .{ .read = true, .truncate = false }),
        else => return err,
    };
    defer f.close(io);

    const st = try f.stat(io);
    const start_off = st.size;

    var out = try allocator.alloc(u8, line_no_nl.len + 1);
    defer allocator.free(out);
    @memcpy(out[0..line_no_nl.len], line_no_nl);
    out[line_no_nl.len] = '\n';

    try f.writePositionalAll(io, out, start_off);
    return start_off + out.len;
}

/// Reads unread lines from `<fleetHome>/boards/<board_id>.jsonl` starting at `since_offset`
/// (bounded to 256 KiB per pull, matching pi-board-core.cjs).
pub const BoardRangeResult = struct {
    lines: std.ArrayList([]u8) = .empty,
    next_offset: u64 = 0,
    file_size: u64 = 0,

    pub fn deinit(self: *BoardRangeResult, allocator: std.mem.Allocator) void {
        for (self.lines.items) |l| allocator.free(l);
        self.lines.deinit(allocator);
    }
};

pub fn readBoardRange(
    allocator: std.mem.Allocator,
    io: std.Io,
    fleet_home: []const u8,
    board_id: []const u8,
    since_offset: u64,
) !BoardRangeResult {
    var res: BoardRangeResult = .{ .next_offset = since_offset };
    errdefer res.deinit(allocator);

    const path = try boardFilePath(allocator, fleet_home, board_id);
    defer allocator.free(path);

    const f = std.Io.Dir.openFileAbsolute(io, path, .{ .mode = .read_only }) catch |err| switch (err) {
        error.FileNotFound => return res,
        else => return err,
    };
    defer f.close(io);

    const st = try f.stat(io);
    res.file_size = st.size;
    const effective_start: u64 = if (since_offset > st.size) 0 else since_offset;
    if (st.size <= effective_start) {
        res.next_offset = effective_start;
        return res;
    }

    const max_win: u64 = 256 * 1024;
    const unread = st.size - effective_start;
    const read_start = if (unread > max_win) st.size - max_win else effective_start;
    const dropped_head = read_start > effective_start;
    const to_read: usize = @intCast(st.size - read_start);

    const buf = try allocator.alloc(u8, to_read);
    defer allocator.free(buf);
    const n = try f.readPositionalAll(io, buf, read_start);
    const view = buf[0..n];

    var pos: usize = 0;
    if (dropped_head) {
        const nl = std.mem.indexOfScalar(u8, view, '\n') orelse {
            res.next_offset = read_start + n;
            return res;
        };
        pos = nl + 1;
    }
    const last_nl = std.mem.lastIndexOfScalar(u8, view, '\n') orelse {
        res.next_offset = read_start + pos;
        return res;
    };
    if (last_nl < pos) {
        res.next_offset = read_start + pos;
        return res;
    }

    var cursor = pos;
    while (cursor <= last_nl) {
        const nl = std.mem.indexOfScalarPos(u8, view, cursor, '\n') orelse break;
        var end = nl;
        if (end > cursor and view[end - 1] == '\r') end -= 1;
        const line = std.mem.trim(u8, view[cursor..end], " \t");
        cursor = nl + 1;
        if (line.len > 0 and line[0] == '{') {
            try res.lines.append(allocator, try allocator.dupe(u8, line));
        }
    }
    res.next_offset = read_start + last_nl + 1;
    return res;
}

/// Reads monotonic cursor offset from `<fleetHome>/cursors/<cursor_key>.json`.
pub fn readCursorOffset(allocator: std.mem.Allocator, io: std.Io, fleet_home: []const u8, cursor_key: []const u8) ?u64 {
    const path = cursorFilePath(allocator, fleet_home, cursor_key) catch return null;
    defer allocator.free(path);
    const f = std.Io.Dir.openFileAbsolute(io, path, .{ .mode = .read_only }) catch return null;
    defer f.close(io);
    var buf: [2048]u8 = undefined;
    const n = f.readPositionalAll(io, &buf, 0) catch return null;
    const parsed = std.json.parseFromSlice(std.json.Value, allocator, buf[0..n], .{}) catch return null;
    defer parsed.deinit();
    if (parsed.value != .object) return null;
    const off = protocol.getJsonInt(parsed.value.object, "offset") orelse return null;
    return if (off < 0) 0 else @intCast(off);
}

/// Atomically writes monotonic cursor JSON matching pi-fleet-store.cjs format.
pub fn writeCursorMonotonic(
    allocator: std.mem.Allocator,
    io: std.Io,
    fleet_home: []const u8,
    cursor_key: []const u8,
    new_offset: u64,
    file_size: u64,
    now_ms: i64,
) !u64 {
    const cursors_dir = try std.fs.path.join(allocator, &.{ fleet_home, "cursors" });
    defer allocator.free(cursors_dir);
    std.Io.Dir.cwd().createDirPath(io, cursors_dir) catch {};

    const prev = readCursorOffset(allocator, io, fleet_home, cursor_key);
    const effective: u64 = if (prev) |p| blk: {
        if (p <= file_size and p > new_offset) break :blk p;
        break :blk new_offset;
    } else new_offset;

    const path = try cursorFilePath(allocator, fleet_home, cursor_key);
    defer allocator.free(path);
    const tmp_path = try std.fmt.allocPrint(allocator, "{s}.tmp.{d}", .{ path, now_ms });
    defer allocator.free(tmp_path);

    var ts_buf: [32]u8 = undefined;
    const ts = protocol.formatIsoUtc(&ts_buf, now_ms);
    const content = try std.fmt.allocPrint(
        allocator,
        "{{\"offset\":{d},\"updated_at\":\"{s}\"}}\n",
        .{ effective, ts },
    );
    defer allocator.free(content);

    const tf = try std.Io.Dir.createFileAbsolute(io, tmp_path, .{ .truncate = true });
    defer tf.close(io);
    try tf.writePositionalAll(io, content, 0);
    std.Io.Dir.renameAbsolute(tmp_path, path, io) catch {
        // Fallback overwrite on Windows if target locked momentarily.
        const df = try std.Io.Dir.createFileAbsolute(io, path, .{ .truncate = true });
        defer df.close(io);
        try df.writePositionalAll(io, content, 0);
        std.Io.Dir.deleteFileAbsolute(io, tmp_path) catch {};
    };
    return effective;
}

pub fn writeAtomicFile(
    allocator: std.mem.Allocator,
    io: std.Io,
    path: []const u8,
    content: []const u8,
    nonce: u64,
) !void {
    const tmp_path = try std.fmt.allocPrint(allocator, "{s}.tmp.{d}", .{ path, nonce });
    defer allocator.free(tmp_path);
    {
        const tf = try std.Io.Dir.createFileAbsolute(io, tmp_path, .{ .truncate = true });
        defer tf.close(io);
        try tf.writePositionalAll(io, content, 0);
    }
    std.Io.Dir.renameAbsolute(tmp_path, path, io) catch {
        const df = try std.Io.Dir.createFileAbsolute(io, path, .{ .truncate = true });
        defer df.close(io);
        try df.writePositionalAll(io, content, 0);
        std.Io.Dir.deleteFileAbsolute(io, tmp_path) catch {};
    };
}

test "extractSeqFast parses seq cleanly" {
    try std.testing.expectEqual(@as(?i64, 308), extractSeqFast("{\"id\":\"abc\",\"seq\":308,\"sender\":\"w1\"}"));
    try std.testing.expectEqual(@as(?i64, 42), extractSeqFast("{\"seq\": 42}"));
    try std.testing.expectEqual(@as(?i64, null), extractSeqFast("{\"id\":\"abc\"}"));
}
