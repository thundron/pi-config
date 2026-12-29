const std = @import("std");
const builtin = @import("builtin");

/// Cross-platform full-duplex local IPC transport:
///   - Windows: Named Pipe (`\\.\pipe\pi-swarm-bus-<hash8>`) opened with
///     `FILE_FLAG_OVERLAPPED` + `PIPE_REJECT_REMOTE_CLIENTS` so concurrent
///     read + write threads never deadlock, and `FILE_FLAG_FIRST_PIPE_INSTANCE`
///     guarantees atomic single-winner daemon startup.
///   - POSIX: Unix domain stream socket (`<fleetHome>/bus.sock`, mode `0600`).
pub const Connection = struct {
    handle: if (builtin.os.tag == .windows) WinHandle else std.Io.net.Stream,
    io: std.Io,
    write_mu: std.Io.Mutex = .init,
    closed: std.atomic.Value(bool) = .init(false),

    const WinHandle = if (builtin.os.tag == .windows) std.os.windows.HANDLE else void;

    pub fn close(self: *Connection) void {
        if (self.closed.swap(true, .acq_rel)) return;
        if (builtin.os.tag == .windows) {
            _ = win.CancelIoEx(self.handle, null);
            _ = win.DisconnectNamedPipe(self.handle);
            _ = win.CloseHandle(self.handle);
        } else {
            self.handle.close(self.io);
        }
    }

    pub fn readSome(self: *Connection, buf: []u8) !usize {
        if (self.closed.load(.acquire)) return 0;
        if (builtin.os.tag == .windows) {
            return winReadOverlapped(self.handle, buf);
        } else {
            var r = self.handle.reader(self.io, &.{});
            var iov = [_][]u8{buf};
            const n = r.interface.readVec(&iov) catch |err| switch (err) {
                error.EndOfStream => return 0,
                else => return err,
            };
            return n;
        }
    }

    pub fn writeAll(self: *Connection, data: []const u8) !void {
        if (self.closed.load(.acquire)) return error.BrokenPipe;
        try self.write_mu.lock(self.io);
        defer self.write_mu.unlock(self.io);
        if (self.closed.load(.acquire)) return error.BrokenPipe;
        if (builtin.os.tag == .windows) {
            try winWriteAllOverlapped(self.handle, data);
        } else {
            var w = self.handle.writer(self.io, &.{});
            try w.interface.writeAll(data);
        }
    }

    pub fn writeLine(self: *Connection, json_line: []const u8) !void {
        if (self.closed.load(.acquire)) return error.BrokenPipe;
        try self.write_mu.lock(self.io);
        defer self.write_mu.unlock(self.io);
        if (self.closed.load(.acquire)) return error.BrokenPipe;
        if (builtin.os.tag == .windows) {
            try winWriteAllOverlapped(self.handle, json_line);
            if (json_line.len == 0 or json_line[json_line.len - 1] != '\n') {
                try winWriteAllOverlapped(self.handle, "\n");
            }
        } else {
            var w = self.handle.writer(self.io, &.{});
            try w.interface.writeAll(json_line);
            if (json_line.len == 0 or json_line[json_line.len - 1] != '\n') {
                try w.interface.writeAll("\n");
            }
        }
    }
};

pub const Listener = struct {
    allocator: std.mem.Allocator,
    io: std.Io,
    endpoint: []u8,
    stopped: std.atomic.Value(bool) = .init(false),
    win_pipe_w: if (builtin.os.tag == .windows) [:0]u16 else void,
    win_pending: if (builtin.os.tag == .windows) std.atomic.Value(?std.os.windows.HANDLE) else void,
    win_first_handle: if (builtin.os.tag == .windows) ?std.os.windows.HANDLE else void,
    posix_server: if (builtin.os.tag != .windows) std.Io.net.Server else void,

    pub fn bind(allocator: std.mem.Allocator, io: std.Io, endpoint: []const u8) !Listener {
        const ep_copy = try allocator.dupe(u8, endpoint);
        errdefer allocator.free(ep_copy);

        if (builtin.os.tag == .windows) {
            const pipe_w = try std.unicode.utf8ToUtf16LeAllocZ(allocator, endpoint);
            errdefer allocator.free(pipe_w);
            // First instance uses FILE_FLAG_FIRST_PIPE_INSTANCE so concurrent
            // auto-spawners fail atomically with error.AlreadyRunning!
            const first = winCreatePipeInstance(pipe_w, true) catch |err| {
                return err;
            };
            return .{
                .allocator = allocator,
                .io = io,
                .endpoint = ep_copy,
                .win_pipe_w = pipe_w,
                .win_pending = .init(null),
                .win_first_handle = first,
                .posix_server = {},
            };
        } else {
            // Probe if an active daemon is already listening before removing a stale socket file.
            const ua = try std.Io.net.UnixAddress.init(endpoint);
            if (ua.connect(io)) |probe| {
                probe.close(io);
                return error.AlreadyRunning;
            } else |_| {
                std.Io.Dir.deleteFileAbsolute(io, endpoint) catch {};
            }
            const srv = try ua.listen(io, .{ .kernel_backlog = 64 });
            // Restrict socket permissions to owner-only (0600) where supported.
            if (builtin.os.tag != .windows) {
                const c_path = try allocator.dupeSentinel(u8, endpoint, 0);
                defer allocator.free(c_path);
                _ = std.posix.system.chmod(c_path, 0o600);
            }
            return .{
                .allocator = allocator,
                .io = io,
                .endpoint = ep_copy,
                .win_pipe_w = {},
                .win_pending = {},
                .win_first_handle = {},
                .posix_server = srv,
            };
        }
    }

    pub fn accept(self: *Listener) !Connection {
        if (self.stopped.load(.acquire)) return error.ListenerClosed;
        if (builtin.os.tag == .windows) {
            const h = if (self.win_first_handle) |first| blk: {
                self.win_first_handle = null;
                break :blk first;
            } else try winCreatePipeInstance(self.win_pipe_w, false);

            self.win_pending.store(h, .release);
            defer self.win_pending.store(null, .release);

            winConnectNamedPipeOverlapped(h) catch |err| {
                _ = win.CloseHandle(h);
                if (self.stopped.load(.acquire)) return error.ListenerClosed;
                return err;
            };
            if (self.stopped.load(.acquire)) {
                _ = win.DisconnectNamedPipe(h);
                _ = win.CloseHandle(h);
                return error.ListenerClosed;
            }
            return .{ .handle = h, .io = self.io };
        } else {
            const stream = self.posix_server.accept(self.io) catch |err| {
                if (self.stopped.load(.acquire)) return error.ListenerClosed;
                return err;
            };
            return .{ .handle = stream, .io = self.io };
        }
    }

    pub fn stop(self: *Listener) void {
        if (self.stopped.swap(true, .acq_rel)) return;
        if (builtin.os.tag == .windows) {
            if (self.win_first_handle) |h| {
                self.win_first_handle = null;
                _ = win.CloseHandle(h);
            }
            if (self.win_pending.load(.acquire)) |h| {
                _ = win.CancelIoEx(h, null);
                // Nudge ConnectNamedPipe by briefly connecting if still waiting.
                const nudge = win.CreateFileW(
                    self.win_pipe_w.ptr,
                    win.GENERIC_READ | win.GENERIC_WRITE,
                    0,
                    null,
                    win.OPEN_EXISTING,
                    0,
                    null,
                );
                if (nudge != std.os.windows.INVALID_HANDLE_VALUE) {
                    _ = win.CloseHandle(nudge);
                }
            }
        } else {
            self.posix_server.deinit(self.io);
            std.Io.Dir.deleteFileAbsolute(self.io, self.endpoint) catch {};
        }
    }

    pub fn deinit(self: *Listener) void {
        self.stop();
        if (builtin.os.tag == .windows) {
            self.allocator.free(self.win_pipe_w);
        }
        self.allocator.free(self.endpoint);
    }
};

pub fn connect(allocator: std.mem.Allocator, io: std.Io, endpoint: []const u8) !Connection {
    if (builtin.os.tag == .windows) {
        const pipe_w = try std.unicode.utf8ToUtf16LeAllocZ(allocator, endpoint);
        defer allocator.free(pipe_w);
        const h = win.CreateFileW(
            pipe_w.ptr,
            win.GENERIC_READ | win.GENERIC_WRITE,
            0,
            null,
            win.OPEN_EXISTING,
            win.FILE_FLAG_OVERLAPPED,
            null,
        );
        if (h == std.os.windows.INVALID_HANDLE_VALUE) {
            return error.ConnectionRefused;
        }
        return .{ .handle = h, .io = io };
    } else {
        const ua = try std.Io.net.UnixAddress.init(endpoint);
        const stream = try ua.connect(io);
        return .{ .handle = stream, .io = io };
    }
}

pub fn currentPid() u32 {
    if (builtin.os.tag == .windows) {
        return win.GetCurrentProcessId();
    } else {
        return @intCast(std.posix.system.getpid());
    }
}

// ─── Windows Named Pipe Win32 bindings (overlapped full-duplex) ─────────────

const win = if (builtin.os.tag == .windows) struct {
    const W = std.os.windows;
    const HANDLE = W.HANDLE;
    const DWORD = W.DWORD;
    const BOOL = c_int;
    const LPCWSTR = W.LPCWSTR;
    const LPVOID = ?*anyopaque;
    const LPCVOID = ?*const anyopaque;

    const PIPE_ACCESS_DUPLEX: DWORD = 0x00000003;
    const FILE_FLAG_FIRST_PIPE_INSTANCE: DWORD = 0x00080000;
    const FILE_FLAG_OVERLAPPED: DWORD = 0x40000000;
    const PIPE_TYPE_BYTE: DWORD = 0x00000000;
    const PIPE_READMODE_BYTE: DWORD = 0x00000000;
    const PIPE_WAIT: DWORD = 0x00000000;
    const PIPE_REJECT_REMOTE_CLIENTS: DWORD = 0x00000008;
    const PIPE_UNLIMITED_INSTANCES: DWORD = 255;

    const GENERIC_READ: DWORD = 0x80000000;
    const GENERIC_WRITE: DWORD = 0x40000000;
    const OPEN_EXISTING: DWORD = 3;

    const ERROR_ACCESS_DENIED: DWORD = 5;
    const ERROR_BROKEN_PIPE: DWORD = 109;
    const ERROR_PIPE_BUSY: DWORD = 231;
    const ERROR_NO_DATA: DWORD = 232;
    const ERROR_PIPE_CONNECTED: DWORD = 535;
    const ERROR_OPERATION_ABORTED: DWORD = 995;
    const ERROR_IO_PENDING: DWORD = 997;

    const OVERLAPPED = extern struct {
        Internal: usize = 0,
        InternalHigh: usize = 0,
        Offset: DWORD = 0,
        OffsetHigh: DWORD = 0,
        hEvent: ?HANDLE = null,
    };

    extern "kernel32" fn CreateNamedPipeW(
        lpName: LPCWSTR,
        dwOpenMode: DWORD,
        dwPipeMode: DWORD,
        nMaxInstances: DWORD,
        nOutBufferSize: DWORD,
        nInBufferSize: DWORD,
        nDefaultTimeOut: DWORD,
        lpSecurityAttributes: LPVOID,
    ) callconv(.winapi) HANDLE;

    extern "kernel32" fn ConnectNamedPipe(
        hNamedPipe: HANDLE,
        lpOverlapped: ?*OVERLAPPED,
    ) callconv(.winapi) BOOL;

    extern "kernel32" fn DisconnectNamedPipe(hNamedPipe: HANDLE) callconv(.winapi) BOOL;

    extern "kernel32" fn CreateFileW(
        lpFileName: LPCWSTR,
        dwDesiredAccess: DWORD,
        dwShareMode: DWORD,
        lpSecurityAttributes: LPVOID,
        dwCreationDisposition: DWORD,
        dwFlagsAndAttributes: DWORD,
        hTemplateFile: ?HANDLE,
    ) callconv(.winapi) HANDLE;

    extern "kernel32" fn ReadFile(
        hFile: HANDLE,
        lpBuffer: [*]u8,
        nNumberOfBytesToRead: DWORD,
        lpNumberOfBytesRead: ?*DWORD,
        lpOverlapped: ?*OVERLAPPED,
    ) callconv(.winapi) BOOL;

    extern "kernel32" fn WriteFile(
        hFile: HANDLE,
        lpBuffer: [*]const u8,
        nNumberOfBytesToWrite: DWORD,
        lpNumberOfBytesWritten: ?*DWORD,
        lpOverlapped: ?*OVERLAPPED,
    ) callconv(.winapi) BOOL;

    extern "kernel32" fn GetOverlappedResult(
        hFile: HANDLE,
        lpOverlapped: *OVERLAPPED,
        lpNumberOfBytesTransferred: *DWORD,
        bWait: BOOL,
    ) callconv(.winapi) BOOL;

    extern "kernel32" fn CreateEventW(
        lpEventAttributes: LPVOID,
        bManualReset: BOOL,
        bInitialState: BOOL,
        lpName: ?LPCWSTR,
    ) callconv(.winapi) ?HANDLE;

    extern "kernel32" fn CancelIoEx(
        hFile: HANDLE,
        lpOverlapped: ?*OVERLAPPED,
    ) callconv(.winapi) BOOL;

    extern "kernel32" fn CloseHandle(hObject: HANDLE) callconv(.winapi) BOOL;
    extern "kernel32" fn GetLastError() callconv(.winapi) DWORD;
    extern "kernel32" fn GetCurrentProcessId() callconv(.winapi) DWORD;
} else struct {};

fn winCreatePipeInstance(pipe_w: [:0]const u16, first_instance: bool) !std.os.windows.HANDLE {
    var open_mode: win.DWORD = win.PIPE_ACCESS_DUPLEX | win.FILE_FLAG_OVERLAPPED;
    if (first_instance) open_mode |= win.FILE_FLAG_FIRST_PIPE_INSTANCE;
    const pipe_mode: win.DWORD = win.PIPE_TYPE_BYTE | win.PIPE_READMODE_BYTE | win.PIPE_WAIT | win.PIPE_REJECT_REMOTE_CLIENTS;
    const h = win.CreateNamedPipeW(
        pipe_w.ptr,
        open_mode,
        pipe_mode,
        win.PIPE_UNLIMITED_INSTANCES,
        64 * 1024,
        64 * 1024,
        0,
        null,
    );
    if (h == std.os.windows.INVALID_HANDLE_VALUE) {
        const err = win.GetLastError();
        if (first_instance and err == win.ERROR_ACCESS_DENIED) {
            return error.AlreadyRunning;
        }
        return error.PipeCreateFailed;
    }
    return h;
}

fn winConnectNamedPipeOverlapped(h: std.os.windows.HANDLE) !void {
    const ev = win.CreateEventW(null, 1, 0, null) orelse return error.EventCreateFailed;
    defer _ = win.CloseHandle(ev);
    var ov: win.OVERLAPPED = .{ .hEvent = ev };
    if (win.ConnectNamedPipe(h, &ov) != 0) return;
    const err = win.GetLastError();
    if (err == win.ERROR_PIPE_CONNECTED) return;
    if (err != win.ERROR_IO_PENDING) return error.PipeConnectFailed;
    var transferred: win.DWORD = 0;
    if (win.GetOverlappedResult(h, &ov, &transferred, 1) == 0) {
        return error.PipeConnectFailed;
    }
}

fn winReadOverlapped(h: std.os.windows.HANDLE, buf: []u8) !usize {
    if (buf.len == 0) return 0;
    const ev = win.CreateEventW(null, 1, 0, null) orelse return error.EventCreateFailed;
    defer _ = win.CloseHandle(ev);
    var ov: win.OVERLAPPED = .{ .hEvent = ev };
    var n: win.DWORD = 0;
    const to_read: win.DWORD = @intCast(@min(buf.len, 64 * 1024));
    if (win.ReadFile(h, buf.ptr, to_read, &n, &ov) != 0) {
        return @intCast(n);
    }
    const err = win.GetLastError();
    if (err == win.ERROR_BROKEN_PIPE or err == win.ERROR_NO_DATA or err == win.ERROR_OPERATION_ABORTED) {
        return 0;
    }
    if (err != win.ERROR_IO_PENDING) return error.ReadFailed;
    if (win.GetOverlappedResult(h, &ov, &n, 1) == 0) {
        const err2 = win.GetLastError();
        if (err2 == win.ERROR_BROKEN_PIPE or err2 == win.ERROR_NO_DATA or err2 == win.ERROR_OPERATION_ABORTED) {
            return 0;
        }
        return error.ReadFailed;
    }
    return @intCast(n);
}

fn winWriteAllOverlapped(h: std.os.windows.HANDLE, data: []const u8) !void {
    if (data.len == 0) return;
    const ev = win.CreateEventW(null, 1, 0, null) orelse return error.EventCreateFailed;
    defer _ = win.CloseHandle(ev);
    var offset: usize = 0;
    while (offset < data.len) {
        var ov: win.OVERLAPPED = .{ .hEvent = ev };
        var written: win.DWORD = 0;
        const chunk: win.DWORD = @intCast(@min(data.len - offset, 64 * 1024));
        if (win.WriteFile(h, data[offset..].ptr, chunk, &written, &ov) == 0) {
            const err = win.GetLastError();
            if (err != win.ERROR_IO_PENDING) return error.BrokenPipe;
            if (win.GetOverlappedResult(h, &ov, &written, 1) == 0) return error.BrokenPipe;
        }
        if (written == 0) return error.BrokenPipe;
        offset += @intCast(written);
    }
}
