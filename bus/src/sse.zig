const std = @import("std");
const protocol = @import("protocol.zig");

/// Tiny loopback-only (127.0.0.1:0) authenticated HTTP Server-Sent Events (SSE)
/// broadcaster for real-time Pi Swarm Studio UI updates (zero polling lag).
///
/// Security:
///   - Binds strictly to 127.0.0.1 (ephemeral OS-assigned port, written to bus.json)
///   - Requires `?token=<32-hex>` matching the per-boot random auth token
///   - Caps concurrent SSE subscribers to MAX_SSE_CLIENTS (32)
pub const MAX_SSE_CLIENTS: usize = 32;

const SseClient = struct {
    stream: std.Io.net.Stream,
    io: std.Io,
    board_filter: ?[]u8,
    alive: std.atomic.Value(bool) = .init(true),
    write_mu: std.Io.Mutex = .init,

    fn sendFrame(self: *SseClient, event_name: []const u8, payload_json: []const u8) bool {
        if (!self.alive.load(.acquire)) return false;
        self.write_mu.lock(self.io) catch return false;
        defer self.write_mu.unlock(self.io);
        if (!self.alive.load(.acquire)) return false;

        var w = self.stream.writer(self.io, &.{});
        w.interface.writeAll("event: ") catch {
            self.alive.store(false, .release);
            return false;
        };
        w.interface.writeAll(event_name) catch {
            self.alive.store(false, .release);
            return false;
        };
        w.interface.writeAll("\ndata: ") catch {
            self.alive.store(false, .release);
            return false;
        };
        w.interface.writeAll(payload_json) catch {
            self.alive.store(false, .release);
            return false;
        };
        w.interface.writeAll("\n\n") catch {
            self.alive.store(false, .release);
            return false;
        };
        return true;
    }

    fn close(self: *SseClient) void {
        if (!self.alive.swap(false, .acq_rel)) return;
        self.stream.close(self.io);
    }
};

pub const SseServer = struct {
    allocator: std.mem.Allocator,
    io: std.Io,
    server: std.Io.net.Server,
    port: u16,
    token: []u8,
    stopped: std.atomic.Value(bool) = .init(false),
    clients_mu: std.Io.Mutex = .init,
    clients: std.ArrayList(*SseClient) = .empty,
    thread: ?std.Thread = null,

    pub fn start(allocator: std.mem.Allocator, io: std.Io, token: []const u8) !*SseServer {
        const addr: std.Io.net.IpAddress = .{ .ip4 = std.Io.net.Ip4Address.loopback(0) };
        const srv = try addr.listen(io, .{ .kernel_backlog = 32, .reuse_address = true });
        errdefer {
            var s = srv;
            s.deinit(io);
        }
        const bound_port = srv.socket.address.getPort();
        const self = try allocator.create(SseServer);
        errdefer allocator.destroy(self);
        const tok_copy = try allocator.dupe(u8, token);
        errdefer allocator.free(tok_copy);

        self.* = .{
            .allocator = allocator,
            .io = io,
            .server = srv,
            .port = bound_port,
            .token = tok_copy,
        };
        self.thread = try std.Thread.spawn(.{ .stack_size = 256 * 1024 }, acceptLoop, .{self});
        return self;
    }

    pub fn broadcast(self: *SseServer, event_name: []const u8, board_id: ?[]const u8, payload_json: []const u8) void {
        if (self.stopped.load(.acquire)) return;
        self.clients_mu.lock(self.io) catch return;
        defer self.clients_mu.unlock(self.io);

        var i: usize = 0;
        while (i < self.clients.items.len) {
            const c = self.clients.items[i];
            const matches = if (c.board_filter) |bf|
                (if (board_id) |bid| std.mem.eql(u8, bf, bid) else true)
            else
                true;
            if (matches) {
                if (!c.sendFrame(event_name, payload_json)) {
                    c.close();
                    if (c.board_filter) |bf| self.allocator.free(bf);
                    self.allocator.destroy(c);
                    _ = self.clients.swapRemove(i);
                    continue;
                }
            }
            i += 1;
        }
    }

    pub fn stop(self: *SseServer) void {
        if (self.stopped.swap(true, .acq_rel)) return;
        self.server.deinit(self.io);
        self.clients_mu.lock(self.io) catch {};
        for (self.clients.items) |c| {
            c.close();
            if (c.board_filter) |bf| self.allocator.free(bf);
            self.allocator.destroy(c);
        }
        self.clients.deinit(self.allocator);
        self.clients_mu.unlock(self.io);
        if (self.thread) |t| {
            t.detach();
            self.thread = null;
        }
        self.allocator.free(self.token);
        self.allocator.destroy(self);
    }

    fn acceptLoop(self: *SseServer) void {
        while (!self.stopped.load(.acquire)) {
            const stream = self.server.accept(self.io) catch {
                if (self.stopped.load(.acquire)) break;
                continue;
            };
            self.handleHttpConn(stream);
        }
    }

    fn handleHttpConn(self: *SseServer, stream: std.Io.net.Stream) void {
        var req_buf: [2048]u8 = undefined;
        var r = stream.reader(self.io, &.{});
        var iov = [_][]u8{&req_buf};
        const n = r.interface.readVec(&iov) catch {
            stream.close(self.io);
            return;
        };
        if (n == 0) {
            stream.close(self.io);
            return;
        }
        const req = req_buf[0..n];
        const first_nl = std.mem.indexOfScalar(u8, req, '\n') orelse req.len;
        const req_line = std.mem.trim(u8, req[0..first_nl], " \r\t");

        var parts = std.mem.splitScalar(u8, req_line, ' ');
        const method = parts.next() orelse "";
        const target = parts.next() orelse "";

        var w = stream.writer(self.io, &.{});

        if (std.mem.eql(u8, method, "OPTIONS")) {
            w.interface.writeAll(
                "HTTP/1.1 204 No Content\r\n" ++
                    "Access-Control-Allow-Origin: *\r\n" ++
                    "Access-Control-Allow-Methods: GET, OPTIONS\r\n" ++
                    "Access-Control-Allow-Headers: *\r\n" ++
                    "Content-Length: 0\r\n" ++
                    "Connection: close\r\n\r\n",
            ) catch {};
            stream.close(self.io);
            return;
        }

        if (!std.mem.eql(u8, method, "GET")) {
            w.interface.writeAll("HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n") catch {};
            stream.close(self.io);
            return;
        }

        // Split path and query string
        const q_idx = std.mem.indexOfScalar(u8, target, '?');
        const path = if (q_idx) |qi| target[0..qi] else target;
        const query = if (q_idx) |qi| target[qi + 1 ..] else "";

        if (std.mem.eql(u8, path, "/health")) {
            const body = "{\"ok\":true,\"service\":\"pi-busd\",\"version\":\"" ++ protocol.VERSION ++ "\"}\n";
            var hdr_buf: [256]u8 = undefined;
            const hdr = std.fmt.bufPrint(
                &hdr_buf,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: {d}\r\nConnection: close\r\n\r\n",
                .{body.len},
            ) catch return;
            w.interface.writeAll(hdr) catch {};
            w.interface.writeAll(body) catch {};
            stream.close(self.io);
            return;
        }

        if (!std.mem.eql(u8, path, "/events")) {
            w.interface.writeAll("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n") catch {};
            stream.close(self.io);
            return;
        }

        const tok = queryParam(query, "token") orelse "";
        if (!std.mem.eql(u8, tok, self.token)) {
            w.interface.writeAll("HTTP/1.1 403 Forbidden\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\nConnection: close\r\n\r\n") catch {};
            stream.close(self.io);
            return;
        }

        self.clients_mu.lock(self.io) catch {
            stream.close(self.io);
            return;
        };
        defer self.clients_mu.unlock(self.io);

        if (self.clients.items.len >= MAX_SSE_CLIENTS) {
            w.interface.writeAll("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n") catch {};
            stream.close(self.io);
            return;
        }

        w.interface.writeAll(
            "HTTP/1.1 200 OK\r\n" ++
                "Content-Type: text/event-stream\r\n" ++
                "Cache-Control: no-cache\r\n" ++
                "Connection: keep-alive\r\n" ++
                "Access-Control-Allow-Origin: *\r\n\r\n" ++
                "event: connected\ndata: {\"ok\":true}\n\n",
        ) catch {
            stream.close(self.io);
            return;
        };

        const board_param = queryParam(query, "board");
        const board_filter: ?[]u8 = if (board_param) |bp|
            (if (bp.len > 0 and protocol.isSafeSlug(bp)) self.allocator.dupe(u8, bp) catch null else null)
        else
            null;

        const client = self.allocator.create(SseClient) catch {
            if (board_filter) |bf| self.allocator.free(bf);
            stream.close(self.io);
            return;
        };
        client.* = .{
            .stream = stream,
            .io = self.io,
            .board_filter = board_filter,
        };
        self.clients.append(self.allocator, client) catch {
            if (board_filter) |bf| self.allocator.free(bf);
            self.allocator.destroy(client);
            stream.close(self.io);
            return;
        };
    }
};

fn queryParam(query: []const u8, key: []const u8) ?[]const u8 {
    var it = std.mem.splitScalar(u8, query, '&');
    while (it.next()) |pair| {
        const eq = std.mem.indexOfScalar(u8, pair, '=') orelse continue;
        if (std.mem.eql(u8, pair[0..eq], key)) {
            return pair[eq + 1 ..];
        }
    }
    return null;
}

test "queryParam extracts token and board" {
    try std.testing.expectEqualStrings("abc123", queryParam("token=abc123&board=victory", "token").?);
    try std.testing.expectEqualStrings("victory", queryParam("token=abc123&board=victory", "board").?);
    try std.testing.expectEqual(@as(?[]const u8, null), queryParam("token=abc123", "missing"));
}
