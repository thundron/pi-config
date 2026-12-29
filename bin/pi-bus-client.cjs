"use strict";

// Zero-dependency Node.js client for the Zig `pi-busd` local event-bus sidecar.
//
// Design invariants:
//   - Derives the exact same PI_FLEET_HOME-scoped Windows Named Pipe / POSIX
//     Unix socket endpoint as `bus/src/protocol.zig` (`deriveEndpoint`).
//   - Lazy single-winner detached auto-start (`ensureBusStarted`) when `pi-busd`
//     is installed, with 100% graceful null/fallback return if unavailable.
//   - Persistent auto-reconnecting duplex client (`createBusConnection`) for
//     long-lived workers (`pi-subagent.cjs`) and subscribers (`pi-watch.cjs`).
//   - Fast bounded one-shot request helper (`busRequest`) for `pi-mcp.cjs`,
//     `board.ts`, and `swarm-lifecycle.cjs` (<1ms snapshot/publish/inbox_pull).

const { spawn } = require("node:child_process");
const { createHash, randomBytes } = require("node:crypto");
const { existsSync, readFileSync } = require("node:fs");
const { createConnection } = require("node:net");
const { homedir } = require("node:os");
const { join, resolve } = require("node:path");

const DEFAULT_REQ_TIMEOUT_MS = 1_500;
const CONNECT_TIMEOUT_MS = 400;
const AUTO_START_RETRY_MS = 500;

function isBusDisabled() {
  const v = String(process.env.PI_BUS_DISABLE || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function getDefaultFleetHome(override) {
  return override || process.env.PI_FLEET_HOME || join(homedir(), ".pi", "fleet");
}

function deriveBusEndpoint(fleetHome) {
  const fh = getDefaultFleetHome(fleetHome);
  if (process.platform === "win32") {
    let norm = String(fh).replace(/\//g, "\\").toLowerCase();
    while (norm.length > 3 && norm.endsWith("\\")) norm = norm.slice(0, -1);
    const hex8 = createHash("sha1").update(norm).digest("hex").slice(0, 8);
    return `\\\\.\\pipe\\pi-swarm-bus-${hex8}`;
  }
  let trimmed = String(fh);
  while (trimmed.length > 1 && trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  return `${trimmed}/bus.sock`;
}

function resolveBusBinary(explicitPath) {
  const exe = process.platform === "win32" ? "pi-busd.exe" : "pi-busd";
  const candidates = [
    explicitPath || null,
    process.env.PI_BUSD_BIN || null,
    process.env.PI_BIN_DIR ? join(process.env.PI_BIN_DIR, exe) : null,
    join(homedir(), ".local", "bin", exe),
    resolve(__dirname, "..", "bus", "zig-out", "bin", exe),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function readBusMeta(fleetHome) {
  const fh = getDefaultFleetHome(fleetHome);
  const p = join(fh, "bus.json");
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function connectRaw(endpoint, timeoutMs = CONNECT_TIMEOUT_MS) {
  return new Promise((resolveConn) => {
    let settled = false;
    const done = (sock) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveConn(sock);
    };
    const sock = createConnection(endpoint);
    const timer = setTimeout(() => {
      try { sock.destroy(); } catch { /* ignore */ }
      done(null);
    }, timeoutMs);
    timer.unref?.();
    sock.once("connect", () => done(sock));
    sock.once("error", () => {
      try { sock.destroy(); } catch { /* ignore */ }
      done(null);
    });
  });
}

function spawnBusDaemonDetached(fleetHome, opts = {}) {
  const bin = resolveBusBinary(opts.binPath);
  if (!bin) return false;
  const fh = getDefaultFleetHome(fleetHome);
  const args = ["serve", "--fleet-home", fh];
  if (opts.noSse) args.push("--no-sse");
  try {
    const child = spawn(bin, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, PI_FLEET_HOME: fh },
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function connectOrStart(fleetHome, opts = {}) {
  if (isBusDisabled()) return null;
  const endpoint = opts.endpoint || deriveBusEndpoint(fleetHome);
  let sock = await connectRaw(endpoint, opts.connectTimeoutMs || CONNECT_TIMEOUT_MS);
  if (sock) return sock;
  if (opts.autoStart === false) return null;

  if (!spawnBusDaemonDetached(fleetHome, opts)) return null;
  const deadline = Date.now() + (opts.startTimeoutMs || AUTO_START_RETRY_MS);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 35));
    sock = await connectRaw(endpoint, 150);
    if (sock) return sock;
  }
  return null;
}

/**
 * One-shot NDJSON request/response over the bus socket.
 * Returns `{ ok: true, response }` or `{ ok: false, error, unavailable?: true }`.
 */
async function busRequest(fleetHome, payload, opts = {}) {
  if (isBusDisabled()) return { ok: false, unavailable: true, error: "bus_disabled" };
  const sock = await connectOrStart(fleetHome, opts);
  if (!sock) return { ok: false, unavailable: true, error: "bus_unavailable" };

  const reqId = payload.req_id || `r-${randomBytes(4).toString("hex")}`;
  const frame = { ...payload, req_id: reqId };
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_REQ_TIMEOUT_MS;

  return new Promise((resolveReq) => {
    let settled = false;
    let buf = "";
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      resolveReq(res);
    };
    const timer = setTimeout(() => finish({ ok: false, error: "bus_timeout" }), timeoutMs);
    timer.unref?.();

    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          let parsed = null;
          try { parsed = JSON.parse(line); } catch { parsed = null; }
          if (parsed && (!parsed.req_id || parsed.req_id === reqId)) {
            finish({ ok: parsed.ok !== false && parsed.type !== "error", response: parsed, error: parsed.error });
            return;
          }
        }
        nl = buf.indexOf("\n");
      }
    });
    sock.once("error", (err) => finish({ ok: false, error: err && err.message ? err.message : "socket_error" }));
    sock.once("close", () => finish({ ok: false, error: "socket_closed" }));

    try {
      sock.write(`${JSON.stringify(frame)}\n`);
    } catch (err) {
      finish({ ok: false, error: err && err.message ? err.message : "write_failed" });
    }
  });
}

/**
 * Persistent, auto-reconnecting duplex bus client for workers (`pi-subagent.cjs`)
 * and real-time subscribers (`pi-watch.cjs`, `pi-mcp.cjs`).
 */
function createBusConnection(opts = {}) {
  const fleetHome = getDefaultFleetHome(opts.fleetHome);
  const endpoint = opts.endpoint || deriveBusEndpoint(fleetHome);
  const autoStart = opts.autoStart !== false;
  const reconnect = opts.reconnect !== false;
  const onMessage = typeof opts.onMessage === "function" ? opts.onMessage : () => {};
  const onConnect = typeof opts.onConnect === "function" ? opts.onConnect : () => {};
  const onDisconnect = typeof opts.onDisconnect === "function" ? opts.onDisconnect : () => {};

  let sock = null;
  let closed = false;
  let connecting = false;
  let backoffMs = 100;
  let reconnectTimer = null;
  let buf = "";
  const pending = new Map();

  const rejectAllPending = (reason) => {
    for (const [, p] of pending.entries()) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: reason });
    }
    pending.clear();
  };

  const scheduleReconnect = () => {
    if (closed || !reconnect || reconnectTimer) return;
    const delay = backoffMs;
    backoffMs = Math.min(2_000, Math.round(backoffMs * 1.6));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delay);
    reconnectTimer.unref?.();
  };

  const connect = async () => {
    if (closed || connecting || sock || isBusDisabled()) return Boolean(sock);
    connecting = true;
    try {
      const s = await connectOrStart(fleetHome, {
        endpoint,
        autoStart,
        binPath: opts.binPath,
        noSse: opts.noSse,
      });
      if (!s || closed) {
        if (s) try { s.destroy(); } catch { /* ignore */ }
        scheduleReconnect();
        return false;
      }
      sock = s;
      backoffMs = 100;
      buf = "";
      sock.setEncoding("utf8");
      sock.on("data", (chunk) => {
        buf += chunk;
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            let msg = null;
            try { msg = JSON.parse(line); } catch { msg = null; }
            if (msg && typeof msg === "object") {
              if (msg.req_id && pending.has(msg.req_id)) {
                const entry = pending.get(msg.req_id);
                pending.delete(msg.req_id);
                clearTimeout(entry.timer);
                entry.resolve({ ok: msg.ok !== false && msg.type !== "error", response: msg, error: msg.error });
              } else {
                try { onMessage(msg); } catch { /* isolate callback */ }
              }
            }
          }
          nl = buf.indexOf("\n");
        }
        if (buf.length > 512 * 1024) buf = "";
      });
      sock.once("close", () => {
        if (sock === s) sock = null;
        rejectAllPending("disconnected");
        try { onDisconnect(); } catch { /* ignore */ }
        scheduleReconnect();
      });
      sock.once("error", () => {
        /* close follows */
      });
      try { onConnect(api); } catch { /* ignore */ }
      return true;
    } finally {
      connecting = false;
    }
  };

  const send = (obj) => {
    if (closed || !sock || sock.destroyed || !sock.writable) return false;
    try {
      sock.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const request = (obj, timeoutMs = DEFAULT_REQ_TIMEOUT_MS) => {
    if (closed || !sock || sock.destroyed || !sock.writable) {
      return Promise.resolve({ ok: false, error: "not_connected" });
    }
    const reqId = obj.req_id || `c-${randomBytes(4).toString("hex")}`;
    const frame = { ...obj, req_id: reqId };
    return new Promise((resolveReq) => {
      const timer = setTimeout(() => {
        pending.delete(reqId);
        resolveReq({ ok: false, error: "bus_timeout" });
      }, timeoutMs);
      timer.unref?.();
      pending.set(reqId, { resolve: resolveReq, timer });
      if (!send(frame)) {
        clearTimeout(timer);
        pending.delete(reqId);
        resolveReq({ ok: false, error: "write_failed" });
      }
    });
  };

  const close = () => {
    if (closed) return;
    closed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    rejectAllPending("closed");
    if (sock) {
      try { sock.destroy(); } catch { /* ignore */ }
      sock = null;
    }
  };

  const api = {
    endpoint,
    fleetHome,
    connect,
    send,
    request,
    close,
    isConnected: () => Boolean(sock && !sock.destroyed && sock.writable),
  };
  return api;
}

module.exports = {
  busRequest,
  connectOrStart,
  createBusConnection,
  deriveBusEndpoint,
  getDefaultFleetHome,
  isBusDisabled,
  readBusMeta,
  resolveBusBinary,
  spawnBusDaemonDetached,
};
