const std = @import("std");
const protocol = @import("protocol.zig");

/// Tiny loopback-only (127.0.0.1:0) authenticated HTTP + Server-Sent Events (SSE)
/// bridge inside `pi-busd` serving BOTH:
///   1. Local Pi Swarm Studio UI real-time SSE (`GET /events`)
///   2. Remote SSH workers over `-R <port>:127.0.0.1:<port>` (`POST /board/post`,
///      `GET /board/read`, `GET /events`) — unifying multi-host swarms on one board!
///
/// Security:
///   - Binds strictly to 127.0.0.1 (ephemeral OS-assigned port, written to bus.json)
///   - Requires `Authorization: Bearer <32-hex>` OR `?token=<32-hex>`
///   - Caps concurrent SSE subscribers to MAX_SSE_CLIENTS (64) and POST body to 64 KiB
pub const MAX_SSE_CLIENTS: usize = 64;
pub const MAX_HTTP_BODY_BYTES: usize = 64 * 1024;

pub const HttpHandlerResp = struct {
    status: u16,
    body: []u8,
};

pub const BoardPostFn = *const fn (ctx: ?*anyopaque, body: []const u8) HttpHandlerResp;
pub const BoardReadFn = *const fn (ctx: ?*anyopaque, board_id: []const u8, since_offset: u64, limit: usize) HttpHandlerResp;

pub const Callbacks = struct {
    ctx: ?*anyopaque = null,
    on_board_post: ?BoardPostFn = null,
    on_board_read: ?BoardReadFn = null,
};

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
    callbacks: Callbacks = .{},
    stopped: std.atomic.Value(bool) = .init(false),
    clients_mu: std.Io.Mutex = .init,
    clients: std.ArrayList(*SseClient) = .empty,
    thread: ?std.Thread = null,

    pub fn start(allocator: std.mem.Allocator, io: std.Io, token: []const u8, callbacks: Callbacks) !*SseServer {
        const addr: std.Io.net.IpAddress = .{ .ip4 = std.Io.net.Ip4Address.loopback(0) };
        const srv = try addr.listen(io, .{ .kernel_backlog = 64, .reuse_address = true });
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
            .callbacks = callbacks,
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

    fn writeJsonResponse(self: *SseServer, stream: std.Io.net.Stream, status: u16, body: []const u8) void {
        const status_text: []const u8 = switch (status) {
            200 => "OK",
            400 => "Bad Request",
            403 => "Forbidden",
            404 => "Not Found",
            405 => "Method Not Allowed",
            413 => "Payload Too Large",
            500 => "Internal Server Error",
            503 => "Service Unavailable",
            else => "Error",
        };
        var hdr_buf: [320]u8 = undefined;
        const hdr = std.fmt.bufPrint(
            &hdr_buf,
            "HTTP/1.1 {d} {s}\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Authorization, Content-Type\r\nContent-Length: {d}\r\nConnection: close\r\n\r\n",
            .{ status, status_text, body.len },
        ) catch return;
        var w = stream.writer(self.io, &.{});
        w.interface.writeAll(hdr) catch {};
        w.interface.writeAll(body) catch {};
    }

    fn handleHttpConn(self: *SseServer, stream: std.Io.net.Stream) void {
        var req_buf: std.ArrayList(u8) = .empty;
        defer req_buf.deinit(self.allocator);

        var r = stream.reader(self.io, &.{});
        var tmp: [4096]u8 = undefined;
        var header_end: ?usize = null;

        // Read until "\r\n\r\n" (max 16 KiB headers)
        while (req_buf.items.len < 16 * 1024) {
            var iov = [_][]u8{&tmp};
            const n = r.interface.readVec(&iov) catch {
                stream.close(self.io);
                return;
            };
            if (n == 0) break;
            req_buf.appendSlice(self.allocator, tmp[0..n]) catch {
                stream.close(self.io);
                return;
            };
            if (std.mem.indexOf(u8, req_buf.items, "\r\n\r\n")) |idx| {
                header_end = idx + 4;
                break;
            }
        }

        const hdr_end = header_end orelse {
            stream.close(self.io);
            return;
        };
        const headers_block = req_buf.items[0 .. hdr_end - 4];
        const first_nl = std.mem.indexOfScalar(u8, headers_block, '\n') orelse headers_block.len;
        const req_line = std.mem.trim(u8, headers_block[0..first_nl], " \r\t");

        var parts = std.mem.splitScalar(u8, req_line, ' ');
        const method = parts.next() orelse "";
        const target = parts.next() orelse "";

        if (std.mem.eql(u8, method, "OPTIONS")) {
            var w = stream.writer(self.io, &.{});
            w.interface.writeAll(
                "HTTP/1.1 204 No Content\r\n" ++
                    "Access-Control-Allow-Origin: *\r\n" ++
                    "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n" ++
                    "Access-Control-Allow-Headers: Authorization, Content-Type\r\n" ++
                    "Content-Length: 0\r\n" ++
                    "Connection: close\r\n\r\n",
            ) catch {};
            stream.close(self.io);
            return;
        }

        const q_idx = std.mem.indexOfScalar(u8, target, '?');
        const path = if (q_idx) |qi| target[0..qi] else target;
        const query = if (q_idx) |qi| target[qi + 1 ..] else "";

        if (std.mem.eql(u8, method, "GET") and std.mem.eql(u8, path, "/health")) {
            self.writeJsonResponse(stream, 200, "{\"ok\":true,\"service\":\"pi-busd\",\"version\":\"" ++ protocol.VERSION ++ "\"}\n");
            stream.close(self.io);
            return;
        }

        // Authenticate via `Authorization: Bearer <token>` OR `?token=<token>`
        const auth_tok = extractBearerToken(headers_block) orelse queryParam(query, "token") orelse "";
        if (!std.mem.eql(u8, auth_tok, self.token)) {
            self.writeJsonResponse(stream, 403, "{\"ok\":false,\"error\":\"forbidden\"}\n");
            stream.close(self.io);
            return;
        }

        // 1. POST /board/post (remote SSH worker -> unified local WAL + pub/sub + SSE)
        if (std.mem.eql(u8, method, "POST") and std.mem.eql(u8, path, "/board/post")) {
            const content_len = extractContentLength(headers_block) orelse 0;
            if (content_len > MAX_HTTP_BODY_BYTES) {
                self.writeJsonResponse(stream, 413, "{\"ok\":false,\"error\":\"payload_too_large\"}\n");
                stream.close(self.io);
                return;
            }
            const total_needed = hdr_end + content_len;
            while (req_buf.items.len < total_needed) {
                var iov = [_][]u8{&tmp};
                const n = r.interface.readVec(&iov) catch break;
                if (n == 0) break;
                const take = @min(n, total_needed - req_buf.items.len);
                req_buf.appendSlice(self.allocator, tmp[0..take]) catch break;
            }
            const body = req_buf.items[hdr_end..@min(req_buf.items.len, total_needed)];
            if (self.callbacks.on_board_post) |cb| {
                const resp = cb(self.callbacks.ctx, body);
                defer self.allocator.free(resp.body);
                self.writeJsonResponse(stream, resp.status, resp.body);
            } else {
                self.writeJsonResponse(stream, 503, "{\"ok\":false,\"error\":\"board_post_unconfigured\"}\n");
            }
            stream.close(self.io);
            return;
        }

        // 2. GET /board/read?board=<slug>&since_offset=<N>&limit=<L>
        if (std.mem.eql(u8, method, "GET") and std.mem.eql(u8, path, "/board/read")) {
            const board_id = queryParam(query, "board") orelse "";
            if (!protocol.isSafeSlug(board_id)) {
                self.writeJsonResponse(stream, 400, "{\"ok\":false,\"error\":\"invalid_board_id\"}\n");
                stream.close(self.io);
                return;
            }
            const since_str = queryParam(query, "since_offset") orelse "0";
            const since_offset = std.fmt.parseInt(u64, since_str, 10) catch 0;
            const limit_str = queryParam(query, "limit") orelse "100";
            const limit = @min(@as(usize, 500), @max(@as(usize, 1), std.fmt.parseInt(usize, limit_str, 10) catch 100));
            if (self.callbacks.on_board_read) |cb| {
                const resp = cb(self.callbacks.ctx, board_id, since_offset, limit);
                defer self.allocator.free(resp.body);
                self.writeJsonResponse(stream, resp.status, resp.body);
            } else {
                self.writeJsonResponse(stream, 503, "{\"ok\":false,\"error\":\"board_read_unconfigured\"}\n");
            }
            stream.close(self.io);
            return;
        }

        // 3. GET /events?board=<slug> (persistent SSE push for UI + remote SSH workers)
        if (!std.mem.eql(u8, method, "GET") or !std.mem.eql(u8, path, "/events")) {
            self.writeJsonResponse(stream, 404, "{\"ok\":false,\"error\":\"not_found\"}\n");
            stream.close(self.io);
            return;
        }

        self.clients_mu.lock(self.io) catch {
            stream.close(self.io);
            return;
        };
        defer self.clients_mu.unlock(self.io);

        if (self.clients.items.len >= MAX_SSE_CLIENTS) {
            self.writeJsonResponse(stream, 503, "{\"ok\":false,\"error\":\"sse_limit_reached\"}\n");
            stream.close(self.io);
            return;
        }

        var w = stream.writer(self.io, &.{});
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

fn extractHeaderValue(headers_block: []const u8, want_name: []const u8) ?[]const u8 {
    var lines = std.mem.splitScalar(u8, headers_block, '\n');
    _ = lines.next(); // request line
    while (lines.next()) |raw_line| {
        const line = std.mem.trim(u8, raw_line, " \r\t");
        const colon = std.mem.indexOfScalar(u8, line, ':') orelse continue;
        const name = std.mem.trim(u8, line[0..colon], " \t");
        if (std.ascii.eqlIgnoreCase(name, want_name)) {
            return std.mem.trim(u8, line[colon + 1 ..], " \t");
        }
    }
    return null;
}

fn extractBearerToken(headers_block: []const u8) ?[]const u8 {
    const val = extractHeaderValue(headers_block, "authorization") orelse return null;
    if (val.len < 7) return null;
    if (!std.ascii.eqlIgnoreCase(val[0..7], "bearer ")) return null;
    return std.mem.trim(u8, val[7..], " \t");
}

fn extractContentLength(headers_block: []const u8) ?usize {
    const val = extractHeaderValue(headers_block, "content-length") orelse return null;
    return std.fmt.parseInt(usize, val, 10) catch null;
}

test "queryParam extracts token and board" {
    try std.testing.expectEqualStrings("abc123", queryParam("token=abc123&board=victory", "token").?);
    try std.testing.expectEqualStrings("victory", queryParam("token=abc123&board=victory", "board").?);
    try std.testing.expectEqual(@as(?[]const u8, null), queryParam("token=abc123", "missing"));
}

test "extractBearerToken and extractContentLength parse HTTP headers" {
    const hdrs = "POST /board/post HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer deadbeef01\r\nContent-Length: 42";
    try std.testing.expectEqualStrings("deadbeef01", extractBearerToken(hdrs).?);
    try std.testing.expectEqual(@as(?usize, 42), extractContentLength(hdrs));
}
