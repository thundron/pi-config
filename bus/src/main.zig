const std = @import("std");
const builtin = @import("builtin");
const broker_mod = @import("broker.zig");
const ipc = @import("ipc.zig");
const protocol = @import("protocol.zig");
const sse = @import("sse.zig");
const wal = @import("wal.zig");

const ShutdownCtx = struct {
    listener: *ipc.Listener,
};

fn triggerListenerStop(ctx_ptr: ?*anyopaque) void {
    const ptr = ctx_ptr orelse return;
    const ctx: *ShutdownCtx = @ptrCast(@alignCast(ptr));
    ctx.listener.stop();
}

fn onHttpBoardPost(ctx_ptr: ?*anyopaque, body: []const u8) sse.HttpHandlerResp {
    const b: *broker_mod.Broker = @ptrCast(@alignCast(ctx_ptr.?));
    return b.httpBoardPost(body);
}

fn onHttpBoardRead(ctx_ptr: ?*anyopaque, board_id: []const u8, since_offset: u64, limit: usize) sse.HttpHandlerResp {
    const b: *broker_mod.Broker = @ptrCast(@alignCast(ctx_ptr.?));
    return b.httpBoardRead(board_id, since_offset, limit);
}

const ClientThreadArgs = struct {
    broker: *broker_mod.Broker,
    conn: ipc.Connection,
};

fn clientThreadMain(args: ClientThreadArgs) void {
    args.broker.serveClient(args.conn);
}

fn resolveFleetHome(allocator: std.mem.Allocator, environ: *std.process.Environ.Map, explicit: ?[]const u8) ![]u8 {
    if (explicit) |e| {
        if (e.len > 0) return allocator.dupe(u8, e);
    }
    if (environ.get("PI_FLEET_HOME")) |v| {
        if (v.len > 0) return allocator.dupe(u8, v);
    }
    const home = environ.get("USERPROFILE") orelse environ.get("HOME") orelse ".";
    return std.fs.path.join(allocator, &.{ home, ".pi", "fleet" });
}

fn generateRandomHexToken(io: std.Io, out_hex: *[32]u8) void {
    var raw: [16]u8 = undefined;
    io.random(&raw);
    const hex = std.fmt.bytesToHex(raw, .lower);
    @memcpy(out_hex, &hex);
}

fn runOneShotCommand(allocator: std.mem.Allocator, io: std.Io, endpoint: []const u8, payload: []const u8) ![]u8 {
    var conn = try ipc.connect(allocator, io, endpoint);
    defer conn.close();
    try conn.writeLine(payload);

    var line: std.ArrayList(u8) = .empty;
    errdefer line.deinit(allocator);
    var buf: [4096]u8 = undefined;
    while (true) {
        const n = try conn.readSome(&buf);
        if (n == 0) break;
        if (std.mem.indexOfScalar(u8, buf[0..n], '\n')) |nl| {
            try line.appendSlice(allocator, buf[0..nl]);
            break;
        }
        try line.appendSlice(allocator, buf[0..n]);
        if (line.items.len > protocol.MAX_FRAME_BYTES) break;
    }
    return line.toOwnedSlice(allocator);
}

fn writeStdout(io: std.Io, text: []const u8) void {
    const f = std.Io.File.stdout();
    var w = f.writer(io, &.{});
    w.interface.writeAll(text) catch {};
}

fn writeStderr(io: std.Io, text: []const u8) void {
    const f = std.Io.File.stderr();
    var w = f.writer(io, &.{});
    w.interface.writeAll(text) catch {};
}

pub fn main(init: std.process.Init) !void {
    const allocator = init.gpa;
    const io = init.io;

    var cmd: []const u8 = "serve";
    var explicit_fleet: ?[]const u8 = null;
    var enable_sse = true;

    var arg_it = try std.process.Args.Iterator.initAllocator(init.minimal.args, allocator);
    defer arg_it.deinit();
    _ = arg_it.next(); // argv[0]

    var first_pos = true;
    while (arg_it.next()) |arg| {
        if (std.mem.eql(u8, arg, "--fleet-home")) {
            explicit_fleet = arg_it.next();
        } else if (std.mem.eql(u8, arg, "--no-sse")) {
            enable_sse = false;
        } else if (std.mem.eql(u8, arg, "--version") or std.mem.eql(u8, arg, "-v")) {
            cmd = "version";
        } else if (first_pos and arg.len > 0 and arg[0] != '-') {
            cmd = arg;
            first_pos = false;
        }
    }

    if (std.mem.eql(u8, cmd, "version")) {
        writeStdout(io, "pi-busd " ++ protocol.VERSION ++ "\n");
        return;
    }

    const fleet_home = try resolveFleetHome(allocator, init.environ_map, explicit_fleet);
    defer allocator.free(fleet_home);
    const endpoint = try protocol.deriveEndpoint(allocator, fleet_home);
    defer allocator.free(endpoint);

    if (std.mem.eql(u8, cmd, "endpoint")) {
        writeStdout(io, endpoint);
        writeStdout(io, "\n");
        return;
    }

    if (std.mem.eql(u8, cmd, "ping")) {
        const res = runOneShotCommand(allocator, io, endpoint, "{\"type\":\"ping\",\"req_id\":\"cli\"}") catch {
            writeStderr(io, "{\"ok\":false,\"error\":\"not_running\"}\n");
            std.process.exit(1);
        };
        defer allocator.free(res);
        writeStdout(io, res);
        writeStdout(io, "\n");
        return;
    }

    if (std.mem.eql(u8, cmd, "shutdown")) {
        const res = runOneShotCommand(allocator, io, endpoint, "{\"type\":\"shutdown_for_upgrade\",\"req_id\":\"cli\"}") catch {
            writeStdout(io, "{\"ok\":true,\"already_stopped\":true}\n");
            return;
        };
        defer allocator.free(res);
        writeStdout(io, res);
        writeStdout(io, "\n");
        return;
    }

    if (!std.mem.eql(u8, cmd, "serve")) {
        writeStderr(io, "Usage: pi-busd [serve|ping|shutdown|endpoint|version] [--fleet-home <dir>] [--no-sse]\n");
        std.process.exit(2);
    }

    try wal.ensureFleetDirs(allocator, io, fleet_home);

    var listener = ipc.Listener.bind(allocator, io, endpoint) catch |err| switch (err) {
        error.AlreadyRunning => {
            // Atomic single-winner: another pi-busd already owns this fleet_home.
            writeStdout(io, "{\"ok\":true,\"already_running\":true}\n");
            return;
        },
        else => return err,
    };
    defer listener.deinit();

    const broker = try broker_mod.Broker.init(allocator, io, fleet_home, endpoint);
    defer broker.deinit();

    var sctx = ShutdownCtx{ .listener = &listener };
    broker.on_shutdown = triggerListenerStop;
    broker.on_shutdown_ctx = &sctx;

    var token_hex: [32]u8 = undefined;
    generateRandomHexToken(io, &token_hex);

    var sse_srv: ?*sse.SseServer = null;
    if (enable_sse) {
        sse_srv = sse.SseServer.start(allocator, io, &token_hex, .{
            .ctx = broker,
            .on_board_post = onHttpBoardPost,
            .on_board_read = onHttpBoardRead,
        }) catch null;
        broker.sse_server = sse_srv;
    }
    defer if (sse_srv) |s| s.stop();

    broker.hydrateExistingBoards();

    // Publish atomic bus.json discovery metadata for Node/UI clients.
    const meta_path = try wal.busMetaPath(allocator, fleet_home);
    defer allocator.free(meta_path);
    {
        var meta: std.ArrayList(u8) = .empty;
        defer meta.deinit(allocator);
        try meta.appendSlice(allocator, "{\"pid\":");
        var nbuf: [64]u8 = undefined;
        try meta.appendSlice(allocator, std.fmt.bufPrint(&nbuf, "{d}", .{broker.pid}) catch unreachable);
        try meta.appendSlice(allocator, ",\"version\":\"");
        try meta.appendSlice(allocator, protocol.VERSION);
        try meta.appendSlice(allocator, "\",\"endpoint\":");
        try protocol.appendJsonString(&meta, allocator, endpoint);
        if (sse_srv) |s| {
            var ubuf: [96]u8 = undefined;
            const sse_origin = std.fmt.bufPrint(&ubuf, "http://127.0.0.1:{d}", .{s.port}) catch unreachable;
            try meta.appendSlice(allocator, ",\"sse_origin\":");
            try protocol.appendJsonString(&meta, allocator, sse_origin);
            try meta.appendSlice(allocator, ",\"sse_port\":");
            try meta.appendSlice(allocator, std.fmt.bufPrint(&nbuf, "{d}", .{s.port}) catch unreachable);
            try meta.appendSlice(allocator, ",\"auth_token\":");
            try protocol.appendJsonString(&meta, allocator, &token_hex);
        }
        var ts_buf: [32]u8 = undefined;
        try meta.appendSlice(allocator, ",\"started_at\":");
        try protocol.appendJsonString(&meta, allocator, protocol.formatIsoUtc(&ts_buf, broker.started_ms));
        try meta.appendSlice(allocator, "}\n");
        try wal.writeAtomicFile(allocator, io, meta_path, meta.items, @intCast(broker.pid));
    }
    defer std.Io.Dir.deleteFileAbsolute(io, meta_path) catch {};

    // Accept loop: one lightweight detached thread per IPC connection (~256 KiB stack).
    while (!broker.shutdown_requested.load(.acquire)) {
        const conn = listener.accept() catch |err| switch (err) {
            error.ListenerClosed => break,
            else => {
                if (broker.shutdown_requested.load(.acquire)) break;
                continue;
            },
        };
        const th = std.Thread.spawn(.{ .stack_size = 256 * 1024 }, clientThreadMain, .{ClientThreadArgs{
            .broker = broker,
            .conn = conn,
        }}) catch {
            var c = conn;
            c.close();
            continue;
        };
        th.detach();
    }
}

test {
    _ = @import("protocol.zig");
    _ = @import("wal.zig");
    _ = @import("sse.zig");
    _ = @import("broker.zig");
}
