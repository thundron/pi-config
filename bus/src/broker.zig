const std = @import("std");
const ipc = @import("ipc.zig");
const protocol = @import("protocol.zig");
const sse = @import("sse.zig");
const wal = @import("wal.zig");

/// Core in-memory broker state for `pi-busd`:
///   - Connected IPC clients (`clients`)
///   - Live worker registry with kernel-EOF disconnect detection (`workers`)
///   - Bounded per-board ring buffers + monotonic seq + active locks (`boards`)
///   - Session presence map (`presence`)
///   - Muxed worker RPC correlation (`pending_rpcs`)
///   - Optional loopback SSE push bridge (`sse_server`)
pub const Subscription = struct {
    board_id: []u8,
    self_handle: []u8,
    mentions: std.ArrayList([]u8) = .empty,
    watched_ids: std.ArrayList([]u8) = .empty,
    include_all: bool = true,
    include_status: bool = false,
    suppress_worker_progress: bool = true, // mode="all" default

    pub fn deinit(self: *Subscription, allocator: std.mem.Allocator) void {
        allocator.free(self.board_id);
        allocator.free(self.self_handle);
        for (self.mentions.items) |m| allocator.free(m);
        self.mentions.deinit(allocator);
        for (self.watched_ids.items) |w| allocator.free(w);
        self.watched_ids.deinit(allocator);
    }
};

pub const ClientSession = struct {
    id: u64,
    conn: ipc.Connection,
    role: []u8,
    agent_id: ?[]u8 = null,
    board_id: ?[]u8 = null,
    handle: ?[]u8 = null,
    sub: ?Subscription = null,

    pub fn deinitFields(self: *ClientSession, allocator: std.mem.Allocator) void {
        allocator.free(self.role);
        if (self.agent_id) |a| allocator.free(a);
        if (self.board_id) |b| allocator.free(b);
        if (self.handle) |h| allocator.free(h);
        if (self.sub) |*s| s.deinit(allocator);
    }
};

pub const LiveWorker = struct {
    client_id: u64,
    id: []u8,
    run_id: []u8,
    board_id: []u8,
    owner: []u8,
    thread: []u8,
    role: []u8,
    status: []u8,
    cwd: []u8,
    host: []u8,
    model: []u8,
    last_tool: []u8,
    allow_write_json: []u8,
    pid: i64 = 0,
    turns: i64 = 0,
    tool_calls: i64 = 0,
    cost_usd: f64 = 0,
    streaming: bool = false,
    started_ms: i64 = 0,
    updated_ms: i64 = 0,

    pub fn deinit(self: *LiveWorker, allocator: std.mem.Allocator) void {
        allocator.free(self.id);
        allocator.free(self.run_id);
        allocator.free(self.board_id);
        allocator.free(self.owner);
        allocator.free(self.thread);
        allocator.free(self.role);
        allocator.free(self.status);
        allocator.free(self.cwd);
        allocator.free(self.host);
        allocator.free(self.model);
        allocator.free(self.last_tool);
        allocator.free(self.allow_write_json);
    }
};

pub const LockEntry = struct {
    resource: []u8,
    holder: []u8,
    ts: []u8,
    seq: i64,

    pub fn deinit(self: *LockEntry, allocator: std.mem.Allocator) void {
        allocator.free(self.resource);
        allocator.free(self.holder);
        allocator.free(self.ts);
    }
};

pub const BoardState = struct {
    board_id: []u8,
    max_seq: i64 = 0,
    file_size: u64 = 0,
    ring: std.ArrayList([]u8) = .empty,
    locks: std.StringHashMap(LockEntry),

    pub fn init(allocator: std.mem.Allocator, board_id: []const u8) !BoardState {
        return .{
            .board_id = try allocator.dupe(u8, board_id),
            .locks = std.StringHashMap(LockEntry).init(allocator),
        };
    }

    pub fn deinit(self: *BoardState, allocator: std.mem.Allocator) void {
        allocator.free(self.board_id);
        for (self.ring.items) |l| allocator.free(l);
        self.ring.deinit(allocator);
        var it = self.locks.iterator();
        while (it.next()) |kv| {
            allocator.free(kv.key_ptr.*);
            kv.value_ptr.deinit(allocator);
        }
        self.locks.deinit();
    }

    pub fn pushRing(self: *BoardState, allocator: std.mem.Allocator, line: []const u8) !void {
        const dup = try allocator.dupe(u8, line);
        if (self.ring.items.len >= protocol.MAX_RING_ENTRIES) {
            allocator.free(self.ring.orderedRemove(0));
        }
        try self.ring.append(allocator, dup);
    }
};

pub const PresenceEntry = struct {
    session_id: []u8,
    handle: []u8,
    board_id: []u8,
    state: []u8,
    workspace: []u8,
    updated_ms: i64,

    pub fn deinit(self: *PresenceEntry, allocator: std.mem.Allocator) void {
        allocator.free(self.session_id);
        allocator.free(self.handle);
        allocator.free(self.board_id);
        allocator.free(self.state);
        allocator.free(self.workspace);
    }
};

pub const PendingRpc = struct {
    caller_client_id: u64,
    target_agent_id: []u8,
};

pub const Broker = struct {
    allocator: std.mem.Allocator,
    io: std.Io,
    fleet_home: []u8,
    endpoint: []u8,
    started_ms: i64,
    pid: u32,
    sse_server: ?*sse.SseServer = null,
    shutdown_requested: std.atomic.Value(bool) = .init(false),
    on_shutdown: ?*const fn (?*anyopaque) void = null,
    on_shutdown_ctx: ?*anyopaque = null,

    mu: std.Io.Mutex = .init,
    next_client_id: u64 = 1,
    clients: std.AutoHashMap(u64, *ClientSession),
    workers: std.StringHashMap(LiveWorker),
    boards: std.StringHashMap(BoardState),
    presence: std.StringHashMap(PresenceEntry),
    pending_rpcs: std.StringHashMap(PendingRpc),

    pub fn init(
        allocator: std.mem.Allocator,
        io: std.Io,
        fleet_home: []const u8,
        endpoint: []const u8,
    ) !*Broker {
        const self = try allocator.create(Broker);
        self.* = .{
            .allocator = allocator,
            .io = io,
            .fleet_home = try allocator.dupe(u8, fleet_home),
            .endpoint = try allocator.dupe(u8, endpoint),
            .started_ms = nowMs(io),
            .pid = ipc.currentPid(),
            .clients = std.AutoHashMap(u64, *ClientSession).init(allocator),
            .workers = std.StringHashMap(LiveWorker).init(allocator),
            .boards = std.StringHashMap(BoardState).init(allocator),
            .presence = std.StringHashMap(PresenceEntry).init(allocator),
            .pending_rpcs = std.StringHashMap(PendingRpc).init(allocator),
        };
        return self;
    }

    pub fn deinit(self: *Broker) void {
        self.mu.lock(self.io) catch {};
        var cit = self.clients.valueIterator();
        while (cit.next()) |c_ptr| {
            c_ptr.*.conn.close();
        }
        self.clients.deinit();

        var wit = self.workers.iterator();
        while (wit.next()) |kv| {
            self.allocator.free(kv.key_ptr.*);
            kv.value_ptr.deinit(self.allocator);
        }
        self.workers.deinit();

        var bit = self.boards.iterator();
        while (bit.next()) |kv| {
            self.allocator.free(kv.key_ptr.*);
            kv.value_ptr.deinit(self.allocator);
        }
        self.boards.deinit();

        var pit = self.presence.iterator();
        while (pit.next()) |kv| {
            self.allocator.free(kv.key_ptr.*);
            kv.value_ptr.deinit(self.allocator);
        }
        self.presence.deinit();

        var rit = self.pending_rpcs.iterator();
        while (rit.next()) |kv| {
            self.allocator.free(kv.key_ptr.*);
            self.allocator.free(kv.value_ptr.target_agent_id);
        }
        self.pending_rpcs.deinit();
        self.mu.unlock(self.io);

        self.allocator.free(self.fleet_home);
        self.allocator.free(self.endpoint);
        self.allocator.destroy(self);
    }

    /// Cold-start hydrates existing `boards/*.jsonl` files in `<fleetHome>/boards/`
    /// so `seq`, active locks, and recent ring entries survive broker restarts.
    pub fn hydrateExistingBoards(self: *Broker) void {
        const boards_dir_path = std.fs.path.join(self.allocator, &.{ self.fleet_home, "boards" }) catch return;
        defer self.allocator.free(boards_dir_path);
        var dir = std.Io.Dir.openDirAbsolute(self.io, boards_dir_path, .{ .iterate = true }) catch return;
        defer dir.close(self.io);

        var it = dir.iterate();
        while (it.next(self.io) catch null) |ent| {
            if (ent.kind != .file) continue;
            if (!std.mem.endsWith(u8, ent.name, ".jsonl")) continue;
            const slug = ent.name[0 .. ent.name.len - ".jsonl".len];
            if (!protocol.isSafeSlug(slug)) continue;
            self.mu.lock(self.io) catch continue;
            _ = self.ensureBoardLocked(slug) catch {};
            self.mu.unlock(self.io);
        }
    }

    fn ensureBoardLocked(self: *Broker, board_id: []const u8) !*BoardState {
        if (self.boards.getPtr(board_id)) |existing| {
            // If an external disk writer appended directly, refresh file_size & max_seq.
            if (wal.boardFilePath(self.allocator, self.fleet_home, board_id)) |fp| {
                defer self.allocator.free(fp);
                if (std.Io.Dir.openFileAbsolute(self.io, fp, .{ .mode = .read_only })) |f| {
                    defer f.close(self.io);
                    if (f.stat(self.io)) |st| {
                        if (st.size > existing.file_size) {
                            if (wal.hydrateBoardFile(self.allocator, self.io, fp, protocol.MAX_RING_ENTRIES)) |hs_val| {
                                var hs = hs_val;
                                defer hs.deinit(self.allocator);
                                if (hs.max_seq > existing.max_seq) existing.max_seq = hs.max_seq;
                                existing.file_size = hs.file_size;
                                for (existing.ring.items) |old| self.allocator.free(old);
                                existing.ring.clearRetainingCapacity();
                                for (hs.tail_lines.items) |line| {
                                    existing.pushRing(self.allocator, line) catch {};
                                    self.applyLockFromRawLine(existing, line);
                                }
                            } else |_| {}
                        }
                    } else |_| {}
                } else |_| {}
            } else |_| {}
            return existing;
        }

        var bs = try BoardState.init(self.allocator, board_id);
        errdefer bs.deinit(self.allocator);

        if (wal.boardFilePath(self.allocator, self.fleet_home, board_id)) |fp| {
            defer self.allocator.free(fp);
            if (wal.hydrateBoardFile(self.allocator, self.io, fp, protocol.MAX_RING_ENTRIES)) |hs_val| {
                var hs = hs_val;
                defer hs.deinit(self.allocator);
                bs.max_seq = hs.max_seq;
                bs.file_size = hs.file_size;
                for (hs.tail_lines.items) |line| {
                    bs.pushRing(self.allocator, line) catch {};
                    self.applyLockFromRawLine(&bs, line);
                }
            } else |_| {}
        } else |_| {}

        const key = try self.allocator.dupe(u8, board_id);
        errdefer self.allocator.free(key);
        try self.boards.put(key, bs);
        return self.boards.getPtr(board_id).?;
    }

    fn applyLockFromRawLine(self: *Broker, bs: *BoardState, raw_line: []const u8) void {
        if (std.mem.indexOf(u8, raw_line, "\"lock\"") == null) return;
        const parsed = std.json.parseFromSlice(std.json.Value, self.allocator, raw_line, .{}) catch return;
        defer parsed.deinit();
        if (parsed.value != .object) return;
        const obj = parsed.value.object;
        const facts_val = obj.get("facts") orelse return;
        if (facts_val != .object) return;
        const lock_val = facts_val.object.get("lock") orelse return;
        if (lock_val != .object) return;
        const resource = protocol.getJsonString(lock_val.object, "resource") orelse return;
        const action = protocol.getJsonString(lock_val.object, "action") orelse return;
        const sender = protocol.getJsonString(obj, "sender") orelse "unknown";
        const ts = protocol.getJsonString(obj, "ts") orelse "";
        const seq = protocol.getJsonInt(obj, "seq") orelse bs.max_seq;
        self.applyLockUpdate(bs, resource, action, sender, ts, seq);
    }

    fn applyLockUpdate(
        self: *Broker,
        bs: *BoardState,
        resource: []const u8,
        action: []const u8,
        holder: []const u8,
        ts: []const u8,
        seq: i64,
    ) void {
        if (resource.len == 0) return;
        if (std.ascii.eqlIgnoreCase(action, "claim")) {
            if (bs.locks.fetchRemove(resource)) |old| {
                self.allocator.free(old.key);
                var v = old.value;
                v.deinit(self.allocator);
            }
            const k = self.allocator.dupe(u8, resource) catch return;
            const entry = LockEntry{
                .resource = self.allocator.dupe(u8, resource) catch {
                    self.allocator.free(k);
                    return;
                },
                .holder = self.allocator.dupe(u8, holder) catch {
                    self.allocator.free(k);
                    return;
                },
                .ts = self.allocator.dupe(u8, ts) catch {
                    self.allocator.free(k);
                    return;
                },
                .seq = seq,
            };
            bs.locks.put(k, entry) catch {
                self.allocator.free(k);
                var v = entry;
                v.deinit(self.allocator);
            };
        } else if (std.ascii.eqlIgnoreCase(action, "release") or std.ascii.eqlIgnoreCase(action, "free")) {
            if (bs.locks.fetchRemove(resource)) |old| {
                self.allocator.free(old.key);
                var v = old.value;
                v.deinit(self.allocator);
            }
        }
    }

    /// Registers a newly accepted IPC connection and runs its reader loop.
    pub fn serveClient(self: *Broker, conn: ipc.Connection) void {
        const client = self.allocator.create(ClientSession) catch {
            var c = conn;
            c.close();
            return;
        };
        const default_role = self.allocator.dupe(u8, "anon") catch {
            self.allocator.destroy(client);
            var c = conn;
            c.close();
            return;
        };

        self.mu.lock(self.io) catch {
            self.allocator.free(default_role);
            self.allocator.destroy(client);
            var c = conn;
            c.close();
            return;
        };
        const cid = self.next_client_id;
        self.next_client_id += 1;
        client.* = .{
            .id = cid,
            .conn = conn,
            .role = default_role,
        };
        self.clients.put(cid, client) catch {
            self.mu.unlock(self.io);
            client.deinitFields(self.allocator);
            client.conn.close();
            self.allocator.destroy(client);
            return;
        };
        self.mu.unlock(self.io);

        defer self.handleClientDisconnect(client);

        // Read NDJSON frames up to MAX_FRAME_BYTES.
        var line_buf: std.ArrayList(u8) = .empty;
        defer line_buf.deinit(self.allocator);
        var chunk: [8192]u8 = undefined;

        while (!self.shutdown_requested.load(.acquire)) {
            const n = client.conn.readSome(&chunk) catch break;
            if (n == 0) break; // OS kernel EOF!
            const data = chunk[0..n];
            var start: usize = 0;
            while (start < data.len) {
                if (std.mem.indexOfScalarPos(u8, data, start, '\n')) |nl| {
                    const seg = data[start..nl];
                    if (line_buf.items.len + seg.len <= protocol.MAX_FRAME_BYTES) {
                        line_buf.appendSlice(self.allocator, seg) catch break;
                        const trimmed = std.mem.trim(u8, line_buf.items, " \t\r");
                        if (trimmed.len > 0) {
                            self.handleMessage(client, trimmed);
                        }
                    }
                    line_buf.clearRetainingCapacity();
                    start = nl + 1;
                } else {
                    const seg = data[start..];
                    if (line_buf.items.len + seg.len <= protocol.MAX_FRAME_BYTES) {
                        line_buf.appendSlice(self.allocator, seg) catch break;
                    } else {
                        // Drop oversized malformed frame safely.
                        line_buf.clearRetainingCapacity();
                    }
                    break;
                }
            }
        }
    }

    fn handleClientDisconnect(self: *Broker, client: *ClientSession) void {
        var settled_event: ?[]u8 = null;
        var settled_board: ?[]u8 = null;
        var failed_rpcs: std.ArrayList(struct { caller: *ClientSession, msg: []u8 }) = .empty;
        defer {
            for (failed_rpcs.items) |item| self.allocator.free(item.msg);
            failed_rpcs.deinit(self.allocator);
            if (settled_event) |se| self.allocator.free(se);
            if (settled_board) |sb| self.allocator.free(sb);
        }

        var notify_targets: std.ArrayList(*ClientSession) = .empty;
        defer notify_targets.deinit(self.allocator);

        self.mu.lock(self.io) catch {};
        _ = self.clients.remove(client.id);

        if (client.agent_id) |aid| {
            // Only remove worker if this client still owns the worker entry.
            if (self.workers.get(aid)) |w| {
                if (w.client_id == client.id) {
                    if (self.workers.fetchRemove(aid)) |removed| {
                        var lw = removed.value;
                        settled_board = self.allocator.dupe(u8, lw.board_id) catch null;
                        settled_event = buildWorkerEventJson(
                            self.allocator,
                            "worker_settled",
                            lw.id,
                            lw.run_id,
                            lw.board_id,
                            lw.owner,
                            lw.thread,
                            "disconnected",
                            lw.turns,
                            lw.tool_calls,
                            lw.cost_usd,
                            lw.last_tool,
                        ) catch null;

                        // Collect subscribers watching this board.
                        var cit = self.clients.valueIterator();
                        while (cit.next()) |other_ptr| {
                            const other = other_ptr.*;
                            if (other.sub) |sub| {
                                if (sub.board_id.len == 0 or std.mem.eql(u8, sub.board_id, lw.board_id)) {
                                    notify_targets.append(self.allocator, other) catch {};
                                }
                            }
                        }

                        self.allocator.free(removed.key);
                        lw.deinit(self.allocator);
                    }
                }
            }

            // Fail any pending RPCs targeting this disconnected worker.
            var dead_keys: std.ArrayList([]const u8) = .empty;
            defer dead_keys.deinit(self.allocator);
            var rit = self.pending_rpcs.iterator();
            while (rit.next()) |kv| {
                if (std.mem.eql(u8, kv.value_ptr.target_agent_id, aid)) {
                    dead_keys.append(self.allocator, kv.key_ptr.*) catch {};
                }
            }
            for (dead_keys.items) |rk| {
                if (self.pending_rpcs.fetchRemove(rk)) |rem| {
                    if (self.clients.get(rem.value.caller_client_id)) |caller| {
                        if (std.fmt.allocPrint(
                            self.allocator,
                            "{{\"type\":\"rpc_res\",\"req_id\":\"{s}\",\"ok\":false,\"error\":\"worker disconnected\"}}",
                            .{rem.key},
                        )) |msg| {
                            failed_rpcs.append(self.allocator, .{ .caller = caller, .msg = msg }) catch self.allocator.free(msg);
                        } else |_| {}
                    }
                    self.allocator.free(rem.key);
                    self.allocator.free(rem.value.target_agent_id);
                }
            }
        }
        self.mu.unlock(self.io);

        // Broadcast outside lock so slow pipes never stall the broker mutex.
        if (settled_event) |ev| {
            for (notify_targets.items) |target| {
                target.conn.writeLine(ev) catch {};
            }
            if (self.sse_server) |s| {
                s.broadcast("worker_settled", settled_board, ev);
            }
        }
        for (failed_rpcs.items) |item| {
            item.caller.conn.writeLine(item.msg) catch {};
        }

        client.conn.close();
        client.deinitFields(self.allocator);
        self.allocator.destroy(client);
    }

    fn handleMessage(self: *Broker, client: *ClientSession, raw_line: []const u8) void {
        const parsed = std.json.parseFromSlice(std.json.Value, self.allocator, raw_line, .{}) catch {
            client.conn.writeLine("{\"type\":\"error\",\"error\":\"invalid_json\"}") catch {};
            return;
        };
        defer parsed.deinit();
        if (parsed.value != .object) return;
        const obj = parsed.value.object;
        const msg_type = protocol.getJsonString(obj, "type") orelse return;
        const req_id = protocol.getJsonString(obj, "req_id");

        if (std.mem.eql(u8, msg_type, "ping")) {
            self.handlePing(client, req_id);
        } else if (std.mem.eql(u8, msg_type, "hello")) {
            self.handleHello(client, obj, req_id);
        } else if (std.mem.eql(u8, msg_type, "publish")) {
            self.handlePublish(client, obj, req_id);
        } else if (std.mem.eql(u8, msg_type, "subscribe")) {
            self.handleSubscribe(client, obj, req_id);
        } else if (std.mem.eql(u8, msg_type, "worker_update")) {
            self.handleWorkerUpdate(client, obj);
        } else if (std.mem.eql(u8, msg_type, "rpc_req")) {
            self.handleRpcReq(client, obj);
        } else if (std.mem.eql(u8, msg_type, "rpc_res")) {
            self.handleRpcRes(obj);
        } else if (std.mem.eql(u8, msg_type, "snapshot")) {
            self.handleSnapshot(client, obj, req_id);
        } else if (std.mem.eql(u8, msg_type, "inbox_pull")) {
            self.handleInboxPull(client, obj, req_id);
        } else if (std.mem.eql(u8, msg_type, "presence_update")) {
            self.handlePresenceUpdate(client, obj, req_id);
        } else if (std.mem.eql(u8, msg_type, "shutdown_for_upgrade")) {
            self.handleShutdownForUpgrade(client, req_id);
        } else {
            self.sendError(client, req_id, "unknown_type");
        }
    }

    fn sendError(self: *Broker, client: *ClientSession, req_id: ?[]const u8, err_msg: []const u8) void {
        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(self.allocator);
        out.appendSlice(self.allocator, "{\"type\":\"error\"") catch return;
        if (req_id) |rid| {
            out.appendSlice(self.allocator, ",\"req_id\":") catch return;
            protocol.appendJsonString(&out, self.allocator, rid) catch return;
        }
        out.appendSlice(self.allocator, ",\"ok\":false,\"error\":") catch return;
        protocol.appendJsonString(&out, self.allocator, err_msg) catch return;
        out.append(self.allocator, '}') catch return;
        client.conn.writeLine(out.items) catch {};
    }

    fn handlePing(self: *Broker, client: *ClientSession, req_id: ?[]const u8) void {
        self.mu.lock(self.io) catch return;
        const n_clients = self.clients.count();
        const n_workers = self.workers.count();
        const n_boards = self.boards.count();
        self.mu.unlock(self.io);

        const uptime_ms = @max(0, nowMs(self.io) - self.started_ms);
        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(self.allocator);
        out.appendSlice(self.allocator, "{\"type\":\"pong\",\"ok\":true") catch return;
        if (req_id) |rid| {
            out.appendSlice(self.allocator, ",\"req_id\":") catch return;
            protocol.appendJsonString(&out, self.allocator, rid) catch return;
        }
        var buf: [256]u8 = undefined;
        const tail = std.fmt.bufPrint(
            &buf,
            ",\"pid\":{d},\"version\":\"{s}\",\"uptime_ms\":{d},\"clients\":{d},\"workers\":{d},\"boards\":{d}}}",
            .{ self.pid, protocol.VERSION, uptime_ms, n_clients, n_workers, n_boards },
        ) catch return;
        out.appendSlice(self.allocator, tail) catch return;
        client.conn.writeLine(out.items) catch {};
    }

    fn handleHello(self: *Broker, client: *ClientSession, obj: std.json.ObjectMap, req_id: ?[]const u8) void {
        const role = protocol.getJsonString(obj, "role") orelse "client";
        const aid = protocol.getJsonString(obj, "id");
        const board_id = protocol.getJsonString(obj, "board_id") orelse "";
        const handle = protocol.getJsonString(obj, "handle");
        const session_id = protocol.getJsonString(obj, "session_id");
        const now = nowMs(self.io);

        var worker_ev: ?[]u8 = null;
        var notify_targets: std.ArrayList(*ClientSession) = .empty;
        defer {
            if (worker_ev) |ev| self.allocator.free(ev);
            notify_targets.deinit(self.allocator);
        }

        self.mu.lock(self.io) catch return;

        self.allocator.free(client.role);
        client.role = self.allocator.dupe(u8, role) catch self.allocator.dupe(u8, "client") catch unreachable;
        if (board_id.len > 0) {
            if (client.board_id) |old| self.allocator.free(old);
            client.board_id = self.allocator.dupe(u8, board_id) catch null;
        }
        if (handle) |h| {
            if (client.handle) |old| self.allocator.free(old);
            client.handle = self.allocator.dupe(u8, h) catch null;
        }

        if (std.mem.eql(u8, role, "worker")) {
            if (aid) |worker_id| {
                if (client.agent_id) |old| self.allocator.free(old);
                client.agent_id = self.allocator.dupe(u8, worker_id) catch null;

                const run_id = protocol.getJsonString(obj, "run_id") orelse "";
                const owner = protocol.getJsonString(obj, "owner") orelse "coordinator";
                const thread = protocol.getJsonString(obj, "thread") orelse "";
                const wrole = protocol.getJsonString(obj, "worker_role") orelse "worker";
                const cwd = protocol.getJsonString(obj, "cwd") orelse "";
                const host = protocol.getJsonString(obj, "host") orelse "";
                const model = protocol.getJsonString(obj, "model") orelse "";
                const wpid = protocol.getJsonInt(obj, "pid") orelse 0;

                var aw_buf: std.ArrayList(u8) = .empty;
                defer aw_buf.deinit(self.allocator);
                if (obj.get("allow_write")) |aw_val| {
                    protocol.appendJsonValue(&aw_buf, self.allocator, aw_val) catch {};
                }
                const aw_str = if (aw_buf.items.len > 0) aw_buf.items else "[]";

                if (self.workers.fetchRemove(worker_id)) |old| {
                    self.allocator.free(old.key);
                    var v = old.value;
                    v.deinit(self.allocator);
                }
                const k = self.allocator.dupe(u8, worker_id) catch {
                    self.mu.unlock(self.io);
                    return;
                };
                const lw = LiveWorker{
                    .client_id = client.id,
                    .id = self.allocator.dupe(u8, worker_id) catch &.{},
                    .run_id = self.allocator.dupe(u8, run_id) catch &.{},
                    .board_id = self.allocator.dupe(u8, board_id) catch &.{},
                    .owner = self.allocator.dupe(u8, owner) catch &.{},
                    .thread = self.allocator.dupe(u8, thread) catch &.{},
                    .role = self.allocator.dupe(u8, wrole) catch &.{},
                    .status = self.allocator.dupe(u8, "running") catch &.{},
                    .cwd = self.allocator.dupe(u8, cwd) catch &.{},
                    .host = self.allocator.dupe(u8, host) catch &.{},
                    .model = self.allocator.dupe(u8, model) catch &.{},
                    .last_tool = self.allocator.dupe(u8, "") catch &.{},
                    .allow_write_json = self.allocator.dupe(u8, aw_str) catch &.{},
                    .pid = wpid,
                    .started_ms = now,
                    .updated_ms = now,
                };
                self.workers.put(k, lw) catch {};

                worker_ev = buildWorkerEventJson(
                    self.allocator,
                    "worker_online",
                    worker_id,
                    run_id,
                    board_id,
                    owner,
                    thread,
                    "running",
                    0,
                    0,
                    0,
                    "",
                ) catch null;

                var cit = self.clients.valueIterator();
                while (cit.next()) |other_ptr| {
                    const other = other_ptr.*;
                    if (other.id == client.id) continue;
                    if (other.sub) |sub| {
                        if (sub.board_id.len == 0 or std.mem.eql(u8, sub.board_id, board_id)) {
                            notify_targets.append(self.allocator, other) catch {};
                        }
                    }
                }
            }
        } else if (session_id) |sid| {
            self.upsertPresenceLocked(
                sid,
                handle orelse "coordinator",
                board_id,
                protocol.getJsonString(obj, "state") orelse "active",
                protocol.getJsonString(obj, "workspace") orelse "",
                now,
            );
        }

        // Reply welcome
        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(self.allocator);
        out.appendSlice(self.allocator, "{\"type\":\"welcome\",\"ok\":true") catch {
            self.mu.unlock(self.io);
            return;
        };
        if (req_id) |rid| {
            out.appendSlice(self.allocator, ",\"req_id\":") catch {};
            protocol.appendJsonString(&out, self.allocator, rid) catch {};
        }
        var buf: [160]u8 = undefined;
        const tail = std.fmt.bufPrint(&buf, ",\"bus_pid\":{d},\"version\":\"{s}\",\"client_id\":{d}}}", .{
            self.pid,
            protocol.VERSION,
            client.id,
        }) catch {
            self.mu.unlock(self.io);
            return;
        };
        out.appendSlice(self.allocator, tail) catch {};
        self.mu.unlock(self.io);

        client.conn.writeLine(out.items) catch {};
        if (worker_ev) |ev| {
            for (notify_targets.items) |t| t.conn.writeLine(ev) catch {};
            if (self.sse_server) |s| s.broadcast("worker_online", if (board_id.len > 0) board_id else null, ev);
        }
    }

    fn handleWorkerUpdate(self: *Broker, client: *ClientSession, obj: std.json.ObjectMap) void {
        const aid = protocol.getJsonString(obj, "id") orelse client.agent_id orelse return;
        const now = nowMs(self.io);
        var ev_json: ?[]u8 = null;
        var board_copy: ?[]u8 = null;
        var notify_targets: std.ArrayList(*ClientSession) = .empty;
        defer {
            if (ev_json) |e| self.allocator.free(e);
            if (board_copy) |b| self.allocator.free(b);
            notify_targets.deinit(self.allocator);
        }

        self.mu.lock(self.io) catch return;
        if (self.workers.getPtr(aid)) |w| {
            if (protocol.getJsonInt(obj, "turns")) |t| w.turns = t;
            if (protocol.getJsonInt(obj, "tool_calls")) |tc| w.tool_calls = tc;
            if (protocol.getJsonFloat(obj, "cost_usd")) |c| w.cost_usd = c;
            if (protocol.getJsonBool(obj, "streaming")) |st| w.streaming = st;
            if (protocol.getJsonString(obj, "last_tool")) |lt| {
                if (self.allocator.dupe(u8, lt)) |next| {
                    self.allocator.free(w.last_tool);
                    w.last_tool = next;
                } else |_| {}
            }
            if (protocol.getJsonString(obj, "status")) |st| {
                if (self.allocator.dupe(u8, st)) |next| {
                    self.allocator.free(w.status);
                    w.status = next;
                } else |_| {}
            }
            w.updated_ms = now;
            const is_terminal = !std.mem.eql(u8, w.status, "running") and !std.mem.eql(u8, w.status, "idle");
            const ev_type = if (is_terminal) "worker_settled" else "worker_update";
            board_copy = self.allocator.dupe(u8, w.board_id) catch null;
            ev_json = buildWorkerEventJson(
                self.allocator,
                ev_type,
                w.id,
                w.run_id,
                w.board_id,
                w.owner,
                w.thread,
                w.status,
                w.turns,
                w.tool_calls,
                w.cost_usd,
                w.last_tool,
            ) catch null;

            var cit = self.clients.valueIterator();
            while (cit.next()) |other_ptr| {
                const other = other_ptr.*;
                if (other.id == client.id) continue;
                if (other.sub) |sub| {
                    if (sub.board_id.len == 0 or std.mem.eql(u8, sub.board_id, w.board_id)) {
                        notify_targets.append(self.allocator, other) catch {};
                    }
                }
            }
        }
        self.mu.unlock(self.io);

        if (ev_json) |ev| {
            for (notify_targets.items) |t| t.conn.writeLine(ev) catch {};
            if (self.sse_server) |s| {
                const sse_name = if (std.mem.indexOf(u8, ev, "\"worker_settled\"") != null) "worker_settled" else "worker_update";
                s.broadcast(sse_name, board_copy, ev);
            }
        }
    }

    fn handlePublish(self: *Broker, client: *ClientSession, obj: std.json.ObjectMap, req_id: ?[]const u8) void {
        const res = self.publishObject(obj) catch |err| {
            self.sendError(client, req_id, @errorName(err));
            return;
        };
        var ack: std.ArrayList(u8) = .empty;
        defer ack.deinit(self.allocator);
        ack.appendSlice(self.allocator, "{\"type\":\"ack\",\"ok\":true") catch return;
        if (req_id) |rid| {
            ack.appendSlice(self.allocator, ",\"req_id\":") catch return;
            protocol.appendJsonString(&ack, self.allocator, rid) catch return;
        }
        var abuf: [96]u8 = undefined;
        const ameta = std.fmt.bufPrint(&abuf, ",\"seq\":{d},\"offset\":{d}}}", .{ res.seq, res.offset }) catch return;
        ack.appendSlice(self.allocator, ameta) catch return;
        client.conn.writeLine(ack.items) catch {};
    }

    pub const PublishResult = struct {
        seq: i64,
        offset: u64,
    };

    pub fn publishObject(self: *Broker, obj: std.json.ObjectMap) !PublishResult {
        const board_id = protocol.getJsonString(obj, "board_id") orelse return error.missing_board_id;
        if (!protocol.isSafeSlug(board_id)) return error.invalid_board_id;
        const entry_val = obj.get("entry") orelse return error.missing_entry;
        if (entry_val != .object) return error.entry_must_be_object;
        const eobj = entry_val.object;
        const sender = protocol.getJsonString(eobj, "sender") orelse "coordinator";
        const kind = protocol.getJsonString(eobj, "kind") orelse "message";
        const message = protocol.getJsonString(eobj, "message") orelse "";
        const silent = protocol.getJsonBool(eobj, "silent") orelse std.ascii.eqlIgnoreCase(kind, "status");
        const now = nowMs(self.io);
        var ts_buf: [32]u8 = undefined;
        const ts = protocol.getJsonString(eobj, "ts") orelse protocol.formatIsoUtc(&ts_buf, now);

        var mentions_list: std.ArrayList([]const u8) = .empty;
        defer mentions_list.deinit(self.allocator);
        if (eobj.get("mentions")) |mv| {
            if (mv == .array) {
                for (mv.array.items) |item| {
                    if (item == .string) mentions_list.append(self.allocator, item.string) catch {};
                }
            }
        }

        var entry_line: std.ArrayList(u8) = .empty;
        defer entry_line.deinit(self.allocator);
        var notify_targets: std.ArrayList(*ClientSession) = .empty;
        defer notify_targets.deinit(self.allocator);
        var direct_workers: std.ArrayList(*ClientSession) = .empty;
        defer direct_workers.deinit(self.allocator);

        self.mu.lock(self.io) catch return error.lock_failed;
        const bs = self.ensureBoardLocked(board_id) catch {
            self.mu.unlock(self.io);
            return error.board_init_failed;
        };
        const seq = bs.max_seq + 1;

        entry_line.append(self.allocator, '{') catch {
            self.mu.unlock(self.io);
            return error.out_of_memory;
        };
        var first = true;
        var has_seq = false;
        var has_ts = false;
        var it = eobj.iterator();
        while (it.next()) |kv| {
            if (std.mem.eql(u8, kv.key_ptr.*, "seq")) {
                has_seq = true;
                if (!first) entry_line.append(self.allocator, ',') catch {};
                first = false;
                var sbuf: [48]u8 = undefined;
                const sstr = std.fmt.bufPrint(&sbuf, "\"seq\":{d}", .{seq}) catch "";
                entry_line.appendSlice(self.allocator, sstr) catch {};
                continue;
            }
            if (std.mem.eql(u8, kv.key_ptr.*, "ts")) has_ts = true;
            if (!first) entry_line.append(self.allocator, ',') catch {};
            first = false;
            protocol.appendJsonString(&entry_line, self.allocator, kv.key_ptr.*) catch {};
            entry_line.append(self.allocator, ':') catch {};
            protocol.appendJsonValue(&entry_line, self.allocator, kv.value_ptr.*) catch {};
        }
        if (!has_seq) {
            if (!first) entry_line.append(self.allocator, ',') catch {};
            first = false;
            var sbuf: [48]u8 = undefined;
            const sstr = std.fmt.bufPrint(&sbuf, "\"seq\":{d}", .{seq}) catch "";
            entry_line.appendSlice(self.allocator, sstr) catch {};
        }
        if (!has_ts) {
            if (!first) entry_line.append(self.allocator, ',') catch {};
            entry_line.appendSlice(self.allocator, "\"ts\":") catch {};
            protocol.appendJsonString(&entry_line, self.allocator, ts) catch {};
        }
        entry_line.append(self.allocator, '}') catch {};

        const new_offset = wal.appendBoardLine(self.allocator, self.io, self.fleet_home, board_id, entry_line.items) catch {
            self.mu.unlock(self.io);
            return error.wal_append_failed;
        };
        bs.max_seq = seq;
        bs.file_size = new_offset;
        bs.pushRing(self.allocator, entry_line.items) catch {};

        if (eobj.get("facts")) |fv| {
            if (fv == .object) {
                if (fv.object.get("lock")) |lv| {
                    if (lv == .object) {
                        const res_name = protocol.getJsonString(lv.object, "resource") orelse "";
                        const act = protocol.getJsonString(lv.object, "action") orelse "";
                        self.applyLockUpdate(bs, res_name, act, sender, ts, seq);
                    }
                }
            }
        }

        const urgent = protocol.isUrgentEntry(kind, message, sender);

        var cit = self.clients.valueIterator();
        while (cit.next()) |other_ptr| {
            const other = other_ptr.*;
            if (other.sub) |*sub| {
                if (matchesSubscription(sub, board_id, sender, kind, silent, urgent, mentions_list.items)) {
                    notify_targets.append(self.allocator, other) catch {};
                }
            }
            if (std.mem.eql(u8, other.role, "worker")) {
                if (other.agent_id) |waid| {
                    if (!std.ascii.eqlIgnoreCase(sender, waid)) {
                        const direct_hit = listContainsIgnoreCase(mentions_list.items, waid);
                        const all_hit = !silent and listContainsIgnoreCase(mentions_list.items, "all");
                        if (direct_hit or all_hit or urgent) {
                            if (other.board_id == null or std.mem.eql(u8, other.board_id.?, board_id)) {
                                direct_workers.append(self.allocator, other) catch {};
                            }
                        }
                    }
                }
            }
        }
        self.mu.unlock(self.io);

        var ev_out: std.ArrayList(u8) = .empty;
        defer ev_out.deinit(self.allocator);
        ev_out.appendSlice(self.allocator, "{\"type\":\"event\",\"board_id\":") catch return .{ .seq = seq, .offset = new_offset };
        protocol.appendJsonString(&ev_out, self.allocator, board_id) catch return .{ .seq = seq, .offset = new_offset };
        var obuf: [96]u8 = undefined;
        const meta = std.fmt.bufPrint(&obuf, ",\"seq\":{d},\"offset\":{d},\"urgent\":{s},\"entry\":", .{
            seq,
            new_offset,
            if (urgent) "true" else "false",
        }) catch return .{ .seq = seq, .offset = new_offset };
        ev_out.appendSlice(self.allocator, meta) catch return .{ .seq = seq, .offset = new_offset };
        ev_out.appendSlice(self.allocator, entry_line.items) catch return .{ .seq = seq, .offset = new_offset };
        ev_out.append(self.allocator, '}') catch return .{ .seq = seq, .offset = new_offset };

        for (notify_targets.items) |t| t.conn.writeLine(ev_out.items) catch {};
        for (direct_workers.items) |w| w.conn.writeLine(ev_out.items) catch {};
        if (self.sse_server) |s| s.broadcast("board_event", board_id, ev_out.items);

        return .{ .seq = seq, .offset = new_offset };
    }

    pub fn httpBoardPost(self: *Broker, body: []const u8) sse.HttpHandlerResp {
        const parsed = std.json.parseFromSlice(std.json.Value, self.allocator, body, .{}) catch {
            return .{ .status = 400, .body = self.allocator.dupe(u8, "{\"ok\":false,\"error\":\"invalid_json\"}\n") catch &.{} };
        };
        defer parsed.deinit();
        if (parsed.value != .object) {
            return .{ .status = 400, .body = self.allocator.dupe(u8, "{\"ok\":false,\"error\":\"expected_object\"}\n") catch &.{} };
        }
        const res = self.publishObject(parsed.value.object) catch |err| {
            const msg = std.fmt.allocPrint(self.allocator, "{{\"ok\":false,\"error\":\"{s}\"}}\n", .{@errorName(err)}) catch return .{ .status = 500, .body = &.{} };
            return .{ .status = 400, .body = msg };
        };
        const out = std.fmt.allocPrint(self.allocator, "{{\"ok\":true,\"seq\":{d},\"offset\":{d}}}\n", .{ res.seq, res.offset }) catch return .{ .status = 500, .body = &.{} };
        return .{ .status = 200, .body = out };
    }

    pub fn httpBoardRead(self: *Broker, board_id: []const u8, since_offset: u64, limit: usize) sse.HttpHandlerResp {
        var range = wal.readBoardRange(self.allocator, self.io, self.fleet_home, board_id, since_offset) catch {
            return .{ .status = 500, .body = self.allocator.dupe(u8, "{\"ok\":false,\"error\":\"read_failed\"}\n") catch &.{} };
        };
        defer range.deinit(self.allocator);

        var out: std.ArrayList(u8) = .empty;
        errdefer out.deinit(self.allocator);
        out.appendSlice(self.allocator, "{\"ok\":true,\"board_id\":") catch return .{ .status = 500, .body = &.{} };
        protocol.appendJsonString(&out, self.allocator, board_id) catch return .{ .status = 500, .body = &.{} };
        var obuf: [96]u8 = undefined;
        const start_idx: usize = if (range.lines.items.len > limit) range.lines.items.len - limit else 0;
        const truncated = start_idx > 0;
        const meta = std.fmt.bufPrint(&obuf, ",\"next_offset\":{d},\"truncated\":{s},\"entries\":[", .{
            range.next_offset,
            if (truncated) "true" else "false",
        }) catch return .{ .status = 500, .body = &.{} };
        out.appendSlice(self.allocator, meta) catch return .{ .status = 500, .body = &.{} };
        for (range.lines.items[start_idx..], 0..) |line, idx| {
            if (idx > 0) out.append(self.allocator, ',') catch return .{ .status = 500, .body = &.{} };
            out.appendSlice(self.allocator, line) catch return .{ .status = 500, .body = &.{} };
        }
        out.appendSlice(self.allocator, "]}\n") catch return .{ .status = 500, .body = &.{} };
        return .{ .status = 200, .body = out.toOwnedSlice(self.allocator) catch &.{} };
    }

    fn handleSubscribe(self: *Broker, client: *ClientSession, obj: std.json.ObjectMap, req_id: ?[]const u8) void {
        const board_id = protocol.getJsonString(obj, "board_id") orelse "";
        const self_handle = protocol.getJsonString(obj, "self") orelse "";
        const include_all = protocol.getJsonBool(obj, "include_all") orelse true;
        const include_status = protocol.getJsonBool(obj, "include_status") orelse false;
        const mode = protocol.getJsonString(obj, "mode") orelse "all";
        const suppress_worker_progress = !std.ascii.eqlIgnoreCase(mode, "any");

        var sub = Subscription{
            .board_id = self.allocator.dupe(u8, board_id) catch return,
            .self_handle = self.allocator.dupe(u8, self_handle) catch return,
            .include_all = include_all,
            .include_status = include_status,
            .suppress_worker_progress = suppress_worker_progress,
        };
        if (obj.get("mentions")) |mv| {
            if (mv == .array) {
                for (mv.array.items) |item| {
                    if (item == .string) {
                        sub.mentions.append(self.allocator, self.allocator.dupe(u8, item.string) catch continue) catch {};
                    }
                }
            }
        }
        if (obj.get("watched_ids")) |wv| {
            if (wv == .array) {
                for (wv.array.items) |item| {
                    if (item == .string) {
                        sub.watched_ids.append(self.allocator, self.allocator.dupe(u8, item.string) catch continue) catch {};
                    }
                }
            }
        }

        self.mu.lock(self.io) catch {
            sub.deinit(self.allocator);
            return;
        };
        if (client.sub) |*old| old.deinit(self.allocator);
        client.sub = sub;
        var cur_offset: u64 = 0;
        if (board_id.len > 0 and protocol.isSafeSlug(board_id)) {
            if (self.ensureBoardLocked(board_id)) |bs| {
                cur_offset = bs.file_size;
            } else |_| {}
        }
        self.mu.unlock(self.io);

        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(self.allocator);
        out.appendSlice(self.allocator, "{\"type\":\"subscribed\",\"ok\":true") catch return;
        if (req_id) |rid| {
            out.appendSlice(self.allocator, ",\"req_id\":") catch return;
            protocol.appendJsonString(&out, self.allocator, rid) catch return;
        }
        var buf: [64]u8 = undefined;
        const tail = std.fmt.bufPrint(&buf, ",\"offset\":{d}}}", .{cur_offset}) catch return;
        out.appendSlice(self.allocator, tail) catch return;
        client.conn.writeLine(out.items) catch {};
    }

    fn handleRpcReq(self: *Broker, client: *ClientSession, obj: std.json.ObjectMap) void {
        const req_id = protocol.getJsonString(obj, "req_id") orelse {
            self.sendError(client, null, "missing_req_id");
            return;
        };
        const target_id = protocol.getJsonString(obj, "target") orelse {
            self.sendError(client, req_id, "missing_target");
            return;
        };
        const cmd = protocol.getJsonString(obj, "cmd") orelse {
            self.sendError(client, req_id, "missing_cmd");
            return;
        };

        var target_client: ?*ClientSession = null;
        self.mu.lock(self.io) catch return;
        if (self.workers.get(target_id)) |w| {
            if (self.clients.get(w.client_id)) |tc| {
                target_client = tc;
                const rk = self.allocator.dupe(u8, req_id) catch null;
                const tk = self.allocator.dupe(u8, target_id) catch null;
                if (rk != null and tk != null) {
                    if (self.pending_rpcs.fetchRemove(req_id)) |old| {
                        self.allocator.free(old.key);
                        self.allocator.free(old.value.target_agent_id);
                    }
                    self.pending_rpcs.put(rk.?, .{
                        .caller_client_id = client.id,
                        .target_agent_id = tk.?,
                    }) catch {
                        self.allocator.free(rk.?);
                        self.allocator.free(tk.?);
                    };
                }
            }
        }
        self.mu.unlock(self.io);

        const tc = target_client orelse {
            var err_out: std.ArrayList(u8) = .empty;
            defer err_out.deinit(self.allocator);
            err_out.appendSlice(self.allocator, "{\"type\":\"rpc_res\",\"req_id\":") catch return;
            protocol.appendJsonString(&err_out, self.allocator, req_id) catch return;
            err_out.appendSlice(self.allocator, ",\"ok\":false,\"error\":\"worker_not_connected\"}") catch return;
            client.conn.writeLine(err_out.items) catch {};
            return;
        };

        // Forward rpc_fwd to the live worker over its existing duplex socket!
        var fwd: std.ArrayList(u8) = .empty;
        defer fwd.deinit(self.allocator);
        fwd.appendSlice(self.allocator, "{\"type\":\"rpc_fwd\",\"req_id\":") catch return;
        protocol.appendJsonString(&fwd, self.allocator, req_id) catch return;
        fwd.appendSlice(self.allocator, ",\"cmd\":") catch return;
        protocol.appendJsonString(&fwd, self.allocator, cmd) catch return;
        if (obj.get("payload")) |pv| {
            fwd.appendSlice(self.allocator, ",\"payload\":") catch return;
            protocol.appendJsonValue(&fwd, self.allocator, pv) catch return;
        }
        fwd.append(self.allocator, '}') catch return;

        tc.conn.writeLine(fwd.items) catch {
            self.mu.lock(self.io) catch {};
            if (self.pending_rpcs.fetchRemove(req_id)) |old| {
                self.allocator.free(old.key);
                self.allocator.free(old.value.target_agent_id);
            }
            self.mu.unlock(self.io);
            var err_out: std.ArrayList(u8) = .empty;
            defer err_out.deinit(self.allocator);
            err_out.appendSlice(self.allocator, "{\"type\":\"rpc_res\",\"req_id\":") catch return;
            protocol.appendJsonString(&err_out, self.allocator, req_id) catch return;
            err_out.appendSlice(self.allocator, ",\"ok\":false,\"error\":\"worker_write_failed\"}") catch return;
            client.conn.writeLine(err_out.items) catch {};
        };
    }

    fn handleRpcRes(self: *Broker, obj: std.json.ObjectMap) void {
        const req_id = protocol.getJsonString(obj, "req_id") orelse return;
        var caller: ?*ClientSession = null;
        self.mu.lock(self.io) catch return;
        if (self.pending_rpcs.fetchRemove(req_id)) |rem| {
            caller = self.clients.get(rem.value.caller_client_id);
            self.allocator.free(rem.key);
            self.allocator.free(rem.value.target_agent_id);
        }
        self.mu.unlock(self.io);

        if (caller) |c| {
            var out: std.ArrayList(u8) = .empty;
            defer out.deinit(self.allocator);
            protocol.appendJsonValue(&out, self.allocator, .{ .object = obj }) catch return;
            c.conn.writeLine(out.items) catch {};
        }
    }

    fn handleSnapshot(self: *Broker, client: *ClientSession, obj: std.json.ObjectMap, req_id: ?[]const u8) void {
        const board_filter = protocol.getJsonString(obj, "board_id");
        const include_recent = protocol.getJsonBool(obj, "include_recent") orelse false;

        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(self.allocator);

        self.mu.lock(self.io) catch return;
        out.appendSlice(self.allocator, "{\"type\":\"snapshot_res\",\"ok\":true") catch {
            self.mu.unlock(self.io);
            return;
        };
        if (req_id) |rid| {
            out.appendSlice(self.allocator, ",\"req_id\":") catch {};
            protocol.appendJsonString(&out, self.allocator, rid) catch {};
        }
        // Workers
        out.appendSlice(self.allocator, ",\"workers\":[") catch {};
        var first = true;
        var wit = self.workers.valueIterator();
        while (wit.next()) |w| {
            if (board_filter) |bf| {
                if (bf.len > 0 and !std.mem.eql(u8, w.board_id, bf)) continue;
            }
            if (!first) out.append(self.allocator, ',') catch {};
            first = false;
            out.appendSlice(self.allocator, "{\"id\":") catch {};
            protocol.appendJsonString(&out, self.allocator, w.id) catch {};
            out.appendSlice(self.allocator, ",\"run_id\":") catch {};
            protocol.appendJsonString(&out, self.allocator, w.run_id) catch {};
            out.appendSlice(self.allocator, ",\"board_id\":") catch {};
            protocol.appendJsonString(&out, self.allocator, w.board_id) catch {};
            out.appendSlice(self.allocator, ",\"owner\":") catch {};
            protocol.appendJsonString(&out, self.allocator, w.owner) catch {};
            out.appendSlice(self.allocator, ",\"thread\":") catch {};
            protocol.appendJsonString(&out, self.allocator, w.thread) catch {};
            out.appendSlice(self.allocator, ",\"role\":") catch {};
            protocol.appendJsonString(&out, self.allocator, w.role) catch {};
            out.appendSlice(self.allocator, ",\"status\":") catch {};
            protocol.appendJsonString(&out, self.allocator, w.status) catch {};
            out.appendSlice(self.allocator, ",\"cwd\":") catch {};
            protocol.appendJsonString(&out, self.allocator, w.cwd) catch {};
            if (w.host.len > 0) {
                out.appendSlice(self.allocator, ",\"host\":") catch {};
                protocol.appendJsonString(&out, self.allocator, w.host) catch {};
            }
            out.appendSlice(self.allocator, ",\"model\":") catch {};
            protocol.appendJsonString(&out, self.allocator, w.model) catch {};
            out.appendSlice(self.allocator, ",\"last_tool\":") catch {};
            protocol.appendJsonString(&out, self.allocator, w.last_tool) catch {};
            out.appendSlice(self.allocator, ",\"allow_write\":") catch {};
            out.appendSlice(self.allocator, if (w.allow_write_json.len > 0) w.allow_write_json else "[]") catch {};
            var nbuf: [200]u8 = undefined;
            const nums = std.fmt.bufPrint(
                &nbuf,
                ",\"pid\":{d},\"turns\":{d},\"tool_calls\":{d},\"cost_usd\":{d:.6},\"streaming\":{s},\"started_ms\":{d},\"updated_ms\":{d}}}",
                .{
                    w.pid,
                    w.turns,
                    w.tool_calls,
                    w.cost_usd,
                    if (w.streaming) "true" else "false",
                    w.started_ms,
                    w.updated_ms,
                },
            ) catch "";
            out.appendSlice(self.allocator, nums) catch {};
        }
        out.appendSlice(self.allocator, "],\"boards\":[") catch {};

        // Boards + locks (+ optional recent ring)
        first = true;
        var bit = self.boards.valueIterator();
        while (bit.next()) |bs| {
            if (board_filter) |bf| {
                if (bf.len > 0 and !std.mem.eql(u8, bs.board_id, bf)) continue;
            }
            if (!first) out.append(self.allocator, ',') catch {};
            first = false;
            out.appendSlice(self.allocator, "{\"board_id\":") catch {};
            protocol.appendJsonString(&out, self.allocator, bs.board_id) catch {};
            var bbuf: [96]u8 = undefined;
            const bnums = std.fmt.bufPrint(&bbuf, ",\"seq\":{d},\"size\":{d},\"locks\":[", .{ bs.max_seq, bs.file_size }) catch "";
            out.appendSlice(self.allocator, bnums) catch {};
            var lfirst = true;
            var lit = bs.locks.valueIterator();
            while (lit.next()) |lk| {
                if (!lfirst) out.append(self.allocator, ',') catch {};
                lfirst = false;
                out.appendSlice(self.allocator, "{\"resource\":") catch {};
                protocol.appendJsonString(&out, self.allocator, lk.resource) catch {};
                out.appendSlice(self.allocator, ",\"holder\":") catch {};
                protocol.appendJsonString(&out, self.allocator, lk.holder) catch {};
                out.appendSlice(self.allocator, ",\"ts\":") catch {};
                protocol.appendJsonString(&out, self.allocator, lk.ts) catch {};
                var sbuf: [48]u8 = undefined;
                const sstr = std.fmt.bufPrint(&sbuf, ",\"seq\":{d}}}", .{lk.seq}) catch "";
                out.appendSlice(self.allocator, sstr) catch {};
            }
            out.append(self.allocator, ']') catch {};
            if (include_recent) {
                out.appendSlice(self.allocator, ",\"recent\":[") catch {};
                for (bs.ring.items, 0..) |line, idx| {
                    if (idx > 0) out.append(self.allocator, ',') catch {};
                    out.appendSlice(self.allocator, line) catch {};
                }
                out.append(self.allocator, ']') catch {};
            }
            out.append(self.allocator, '}') catch {};
        }

        // Presence
        out.appendSlice(self.allocator, "],\"presence\":[") catch {};
        first = true;
        var pit = self.presence.valueIterator();
        while (pit.next()) |p| {
            if (!first) out.append(self.allocator, ',') catch {};
            first = false;
            out.appendSlice(self.allocator, "{\"session_id\":") catch {};
            protocol.appendJsonString(&out, self.allocator, p.session_id) catch {};
            out.appendSlice(self.allocator, ",\"handle\":") catch {};
            protocol.appendJsonString(&out, self.allocator, p.handle) catch {};
            out.appendSlice(self.allocator, ",\"board_id\":") catch {};
            protocol.appendJsonString(&out, self.allocator, p.board_id) catch {};
            out.appendSlice(self.allocator, ",\"state\":") catch {};
            protocol.appendJsonString(&out, self.allocator, p.state) catch {};
            out.appendSlice(self.allocator, ",\"workspace\":") catch {};
            protocol.appendJsonString(&out, self.allocator, p.workspace) catch {};
            var pbuf: [48]u8 = undefined;
            const pnum = std.fmt.bufPrint(&pbuf, ",\"updated_ms\":{d}}}", .{p.updated_ms}) catch "";
            out.appendSlice(self.allocator, pnum) catch {};
        }
        out.appendSlice(self.allocator, "]}") catch {};
        self.mu.unlock(self.io);

        client.conn.writeLine(out.items) catch {};
    }

    fn handleInboxPull(self: *Broker, client: *ClientSession, obj: std.json.ObjectMap, req_id: ?[]const u8) void {
        const board_id = protocol.getJsonString(obj, "board_id") orelse {
            self.sendError(client, req_id, "missing_board_id");
            return;
        };
        const cursor_key = protocol.getJsonString(obj, "cursor_key") orelse {
            self.sendError(client, req_id, "missing_cursor_key");
            return;
        };
        if (!protocol.isSafeSlug(board_id) or !protocol.isSafeSlug(cursor_key)) {
            self.sendError(client, req_id, "invalid_slug");
            return;
        }
        const now = nowMs(self.io);

        self.mu.lock(self.io) catch return;
        const bs = self.ensureBoardLocked(board_id) catch {
            self.mu.unlock(self.io);
            self.sendError(client, req_id, "board_init_failed");
            return;
        };
        const saved = wal.readCursorOffset(self.allocator, self.io, self.fleet_home, cursor_key);
        if (saved == null) {
            _ = wal.writeCursorMonotonic(self.allocator, self.io, self.fleet_home, cursor_key, bs.file_size, bs.file_size, now) catch {};
            const off = bs.file_size;
            self.mu.unlock(self.io);
            var out: std.ArrayList(u8) = .empty;
            defer out.deinit(self.allocator);
            out.appendSlice(self.allocator, "{\"type\":\"inbox_res\",\"ok\":true") catch return;
            if (req_id) |rid| {
                out.appendSlice(self.allocator, ",\"req_id\":") catch return;
                protocol.appendJsonString(&out, self.allocator, rid) catch return;
            }
            var obuf: [96]u8 = undefined;
            const tail = std.fmt.bufPrint(&obuf, ",\"initialized\":true,\"next_offset\":{d},\"entries\":[]}}", .{off}) catch return;
            out.appendSlice(self.allocator, tail) catch return;
            client.conn.writeLine(out.items) catch {};
            return;
        }

        const start_off = if (saved.? > bs.file_size) 0 else saved.?;
        if (bs.file_size <= start_off) {
            self.mu.unlock(self.io);
            var out: std.ArrayList(u8) = .empty;
            defer out.deinit(self.allocator);
            out.appendSlice(self.allocator, "{\"type\":\"inbox_res\",\"ok\":true") catch return;
            if (req_id) |rid| {
                out.appendSlice(self.allocator, ",\"req_id\":") catch return;
                protocol.appendJsonString(&out, self.allocator, rid) catch return;
            }
            var obuf: [96]u8 = undefined;
            const tail = std.fmt.bufPrint(&obuf, ",\"next_offset\":{d},\"entries\":[]}}", .{start_off}) catch return;
            out.appendSlice(self.allocator, tail) catch return;
            client.conn.writeLine(out.items) catch {};
            return;
        }

        var range = wal.readBoardRange(self.allocator, self.io, self.fleet_home, board_id, start_off) catch {
            self.mu.unlock(self.io);
            self.sendError(client, req_id, "read_failed");
            return;
        };
        defer range.deinit(self.allocator);

        const next_off = wal.writeCursorMonotonic(self.allocator, self.io, self.fleet_home, cursor_key, range.next_offset, range.file_size, now) catch range.next_offset;
        self.mu.unlock(self.io);

        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(self.allocator);
        out.appendSlice(self.allocator, "{\"type\":\"inbox_res\",\"ok\":true") catch return;
        if (req_id) |rid| {
            out.appendSlice(self.allocator, ",\"req_id\":") catch return;
            protocol.appendJsonString(&out, self.allocator, rid) catch return;
        }
        var obuf: [96]u8 = undefined;
        const head = std.fmt.bufPrint(&obuf, ",\"start_offset\":{d},\"next_offset\":{d},\"entries\":[", .{ start_off, next_off }) catch return;
        out.appendSlice(self.allocator, head) catch return;
        for (range.lines.items, 0..) |line, i| {
            if (i > 0) out.append(self.allocator, ',') catch return;
            out.appendSlice(self.allocator, line) catch return;
        }
        out.appendSlice(self.allocator, "]}") catch return;
        client.conn.writeLine(out.items) catch {};
    }

    fn handlePresenceUpdate(self: *Broker, client: *ClientSession, obj: std.json.ObjectMap, req_id: ?[]const u8) void {
        const sid = protocol.getJsonString(obj, "session_id") orelse {
            self.sendError(client, req_id, "missing_session_id");
            return;
        };
        const handle = protocol.getJsonString(obj, "handle") orelse "coordinator";
        const board_id = protocol.getJsonString(obj, "board_id") orelse "";
        const state = protocol.getJsonString(obj, "state") orelse "active";
        const workspace = protocol.getJsonString(obj, "workspace") orelse "";
        const now = nowMs(self.io);

        self.mu.lock(self.io) catch return;
        self.upsertPresenceLocked(sid, handle, board_id, state, workspace, now);
        self.mu.unlock(self.io);

        if (req_id) |rid| {
            var out: std.ArrayList(u8) = .empty;
            defer out.deinit(self.allocator);
            out.appendSlice(self.allocator, "{\"type\":\"ack\",\"ok\":true,\"req_id\":") catch return;
            protocol.appendJsonString(&out, self.allocator, rid) catch return;
            out.append(self.allocator, '}') catch return;
            client.conn.writeLine(out.items) catch {};
        }
        if (self.sse_server) |s| {
            s.broadcast("presence_update", if (board_id.len > 0) board_id else null, "{\"type\":\"presence_update\"}");
        }
    }

    fn upsertPresenceLocked(
        self: *Broker,
        session_id: []const u8,
        handle: []const u8,
        board_id: []const u8,
        state: []const u8,
        workspace: []const u8,
        now: i64,
    ) void {
        if (self.presence.fetchRemove(session_id)) |old| {
            self.allocator.free(old.key);
            var v = old.value;
            v.deinit(self.allocator);
        }
        const k = self.allocator.dupe(u8, session_id) catch return;
        const p = PresenceEntry{
            .session_id = self.allocator.dupe(u8, session_id) catch &.{},
            .handle = self.allocator.dupe(u8, handle) catch &.{},
            .board_id = self.allocator.dupe(u8, board_id) catch &.{},
            .state = self.allocator.dupe(u8, state) catch &.{},
            .workspace = self.allocator.dupe(u8, workspace) catch &.{},
            .updated_ms = now,
        };
        self.presence.put(k, p) catch {
            self.allocator.free(k);
            var v = p;
            v.deinit(self.allocator);
        };
    }

    fn handleShutdownForUpgrade(self: *Broker, client: *ClientSession, req_id: ?[]const u8) void {
        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(self.allocator);
        out.appendSlice(self.allocator, "{\"type\":\"ack\",\"ok\":true,\"shutting_down\":true") catch return;
        if (req_id) |rid| {
            out.appendSlice(self.allocator, ",\"req_id\":") catch return;
            protocol.appendJsonString(&out, self.allocator, rid) catch return;
        }
        out.append(self.allocator, '}') catch return;
        client.conn.writeLine(out.items) catch {};
        self.shutdown_requested.store(true, .release);
        if (self.on_shutdown) |cb| cb(self.on_shutdown_ctx);
    }
};

fn buildWorkerEventJson(
    allocator: std.mem.Allocator,
    ev_type: []const u8,
    agent_id: []const u8,
    run_id: []const u8,
    board_id: []const u8,
    owner: []const u8,
    thread: []const u8,
    status: []const u8,
    turns: i64,
    tool_calls: i64,
    cost_usd: f64,
    last_tool: []const u8,
) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(allocator);
    try out.appendSlice(allocator, "{\"type\":");
    try protocol.appendJsonString(&out, allocator, ev_type);
    try out.appendSlice(allocator, ",\"agent_id\":");
    try protocol.appendJsonString(&out, allocator, agent_id);
    try out.appendSlice(allocator, ",\"run_id\":");
    try protocol.appendJsonString(&out, allocator, run_id);
    try out.appendSlice(allocator, ",\"board_id\":");
    try protocol.appendJsonString(&out, allocator, board_id);
    try out.appendSlice(allocator, ",\"owner\":");
    try protocol.appendJsonString(&out, allocator, owner);
    try out.appendSlice(allocator, ",\"thread\":");
    try protocol.appendJsonString(&out, allocator, thread);
    try out.appendSlice(allocator, ",\"status\":");
    try protocol.appendJsonString(&out, allocator, status);
    try out.appendSlice(allocator, ",\"last_tool\":");
    try protocol.appendJsonString(&out, allocator, last_tool);
    var nbuf: [128]u8 = undefined;
    const tail = std.fmt.bufPrint(&nbuf, ",\"turns\":{d},\"tool_calls\":{d},\"cost_usd\":{d:.6}}}", .{
        turns,
        tool_calls,
        cost_usd,
    }) catch unreachable;
    try out.appendSlice(allocator, tail);
    return out.toOwnedSlice(allocator);
}

fn listContainsIgnoreCase(list: []const []const u8, needle: []const u8) bool {
    for (list) |item| {
        if (std.ascii.eqlIgnoreCase(item, needle)) return true;
    }
    return false;
}

fn listOwnedContainsIgnoreCase(list: []const []u8, needle: []const u8) bool {
    for (list) |item| {
        if (std.ascii.eqlIgnoreCase(item, needle)) return true;
    }
    return false;
}

pub fn matchesSubscription(
    sub: *const Subscription,
    board_id: []const u8,
    sender: []const u8,
    kind: []const u8,
    silent: bool,
    urgent: bool,
    mentions: []const []const u8,
) bool {
    if (sub.board_id.len > 0 and !std.mem.eql(u8, sub.board_id, board_id)) return false;
    if (sub.self_handle.len > 0 and std.ascii.eqlIgnoreCase(sub.self_handle, sender)) return false;
    if (silent and !sub.include_status and !urgent) return false;

    // Watched-worker chatter suppression (matches pi-watch.cjs --mode all vs --mode any)
    if (sub.watched_ids.items.len > 0 and listOwnedContainsIgnoreCase(sub.watched_ids.items, sender)) {
        if (!urgent) {
            if (std.ascii.eqlIgnoreCase(kind, "brief") or std.ascii.eqlIgnoreCase(kind, "result")) {
                return false;
            }
            if (sub.suppress_worker_progress and
                (std.ascii.eqlIgnoreCase(kind, "message") or std.ascii.eqlIgnoreCase(kind, "handoff")))
            {
                return false;
            }
        }
    }

    if (sub.mentions.items.len == 0) return true;
    if (sub.include_all and listContainsIgnoreCase(mentions, "all")) return true;
    for (sub.mentions.items) |want| {
        if (listContainsIgnoreCase(mentions, want)) return true;
    }
    return false;
}

pub fn nowMs(io: std.Io) i64 {
    const ts = std.Io.Timestamp.now(io, .real);
    return @intCast(@divTrunc(ts.nanoseconds, std.time.ns_per_ms));
}

test "matchesSubscription suppresses watched worker handoff in mode=all but allows blocker" {
    const alloc = std.testing.allocator;
    var sub = Subscription{
        .board_id = try alloc.dupe(u8, "victory"),
        .self_handle = try alloc.dupe(u8, "coordinator"),
        .include_all = true,
        .include_status = false,
        .suppress_worker_progress = true,
    };
    defer sub.deinit(alloc);
    try sub.mentions.append(alloc, try alloc.dupe(u8, "coordinator"));
    try sub.watched_ids.append(alloc, try alloc.dupe(u8, "w1"));

    const m = [_][]const u8{"coordinator"};
    try std.testing.expect(!matchesSubscription(&sub, "victory", "w1", "handoff", false, false, &m));
    try std.testing.expect(!matchesSubscription(&sub, "victory", "w1", "message", false, false, &m));
    try std.testing.expect(matchesSubscription(&sub, "victory", "w1", "blocker", false, true, &m));
    try std.testing.expect(matchesSubscription(&sub, "victory", "peer-session", "message", false, false, &m));
    try std.testing.expect(!matchesSubscription(&sub, "victory", "coordinator", "message", false, false, &m));
    try std.testing.expect(!matchesSubscription(&sub, "victory", "peer-session", "status", true, false, &m));
}
