#!/usr/bin/env node
"use strict";

// Permanent thin stdio JSON-RPC host shell for the Antigravity pi-orchestrator
// MCP plugin (and any other stdio MCP client).
//
// Keeps the host stdio pipe alive permanently while atomically hot-swapping
// bin/pi-mcp.cjs (and its policy/store/router modules) in-process whenever
// files update on disk and inFlightCalls === 0 — even while detached Pi
// workers are actively running! Emits MCP `notifications/tools/list_changed`
// after every clean swap, and rolls back atomically if a file is half-saved.

const { existsSync, statSync } = require("node:fs");
const { homedir } = require("node:os");
const { dirname, join, resolve } = require("node:path");

const MAX_JSONRPC_LINE_BYTES = 4 * 1024 * 1024;
const HOT_SWAP_MODULES = [
  "pi-mcp.cjs",
  "pi-mcp-policy.cjs",
  "pi-board-core.cjs",
  "pi-bus-client.cjs",
  "pi-remote-ssh.cjs",
  "pi-fleet-store.cjs",
  "pi-subagent-policy.cjs",
  "pi-subagent.cjs",
  "pi-router.cjs",
  "pi-router-policy.cjs",
  "pi-router-features.cjs",
];

function resolvePiMcpPath(customMcpPath) {
  const candidates = [
    customMcpPath || null,
    process.env.PI_BIN_DIR ? join(process.env.PI_BIN_DIR, "pi-mcp.cjs") : null,
    join(homedir(), ".local", "bin", "pi-mcp.cjs"),
    resolve(__dirname, "..", "..", "bin", "pi-mcp.cjs"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function createHotSwapServer(options = {}) {
  const mcpPath = resolvePiMcpPath(options.mcpPath);
  if (!mcpPath) {
    throw new Error(
      "pi-orchestrator: could not locate pi-mcp.cjs in ~/.local/bin or pi-config/bin; rerun install.ps1 / install.sh.",
    );
  }
  const binDir = dirname(mcpPath);
  const watchedFiles = HOT_SWAP_MODULES.map((name) => join(binDir, name));

  const snapshotMtimes = () => {
    const map = new Map();
    for (const fp of watchedFiles) {
      try {
        map.set(fp, statSync(fp).mtimeMs);
      } catch {
        /* ignore optional file */
      }
    }
    return map;
  };

  let loadedMtimes = snapshotMtimes();
  let lastSwapFailAt = 0;
  const swapBackoffMs = Number.isInteger(options.swapBackoffMs) ? options.swapBackoffMs : 5_000;
  const checkIntervalMs = Number.isInteger(options.checkIntervalMs) ? options.checkIntervalMs : 3_000;

  const stdin = options.stdin || process.stdin;
  const stdout = options.stdout || process.stdout;
  let closed = false;
  let stdinEnded = false;
  let buffer = Buffer.alloc(0);
  let serverReqSeq = 0;
  const pendingRequests = new Set();
  const pendingClientReqs = new Map();

  const writeResponse = (obj) => {
    if (closed || !obj) return;
    try {
      stdout.write(`${JSON.stringify(obj)}\n`);
    } catch {
      /* broken pipe */
    }
  };

  const sendClientRequest = (method, params = {}, timeoutMs = 2500) => {
    if (closed) return Promise.reject(new Error("MCP server closed"));
    const reqId = `srv-${++serverReqSeq}`;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        pendingClientReqs.delete(reqId);
        rejectReq(new Error(`Client request "${method}" timed out`));
      }, timeoutMs);
      timer.unref?.();
      pendingClientReqs.set(reqId, {
        resolve: (val) => { clearTimeout(timer); resolveReq(val); },
        reject: (err) => { clearTimeout(timer); rejectReq(err); },
      });
      writeResponse({ jsonrpc: "2.0", id: reqId, method, params });
    });
  };

  let mcpMod = require(mcpPath);
  let policyMod = require(join(binDir, "pi-mcp-policy.cjs"));
  let dispatcher = mcpMod.createMcpDispatcher({ ...options, sendClientRequest });
  let swapCount = 0;

  const isDiskNewer = () => {
    for (const fp of watchedFiles) {
      try {
        const cur = statSync(fp).mtimeMs;
        const prev = loadedMtimes.get(fp) || 0;
        if (cur > prev + 1) return true;
      } catch {
        /* ignore */
      }
    }
    return false;
  };

  const tryHotSwapIfIdle = (emitNotification = true) => {
    if (closed || pendingRequests.size > 0) return false;
    if (!isDiskNewer()) return false;
    if (Date.now() - lastSwapFailAt < swapBackoffMs) return false;

    const savedCache = new Map();
    const resolvedTargets = [];
    for (const fp of watchedFiles) {
      try {
        const key = require.resolve(fp);
        resolvedTargets.push(key);
        if (require.cache[key]) savedCache.set(key, require.cache[key]);
      } catch {
        /* ignore */
      }
    }

    try {
      const prevSession = typeof dispatcher.exportSessionState === "function"
        ? dispatcher.exportSessionState()
        : {};
      for (const key of resolvedTargets) delete require.cache[key];
      const nextMcpMod = require(mcpPath);
      const nextPolicyMod = require(join(binDir, "pi-mcp-policy.cjs"));
      const nextDispatcher = nextMcpMod.createMcpDispatcher({
        ...options,
        sendClientRequest,
        initialSessionState: prevSession,
      });

      const oldDispatcher = dispatcher;
      mcpMod = nextMcpMod;
      policyMod = nextPolicyMod;
      dispatcher = nextDispatcher;
      loadedMtimes = snapshotMtimes();
      swapCount += 1;
      void oldDispatcher.shutdown({ preserveWorkers: true }).catch(() => {});
      if (emitNotification) {
        writeResponse({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      }
      return true;
    } catch (err) {
      // Atomic rollback: restore previous require.cache entries and keep serving!
      for (const key of resolvedTargets) delete require.cache[key];
      for (const [key, entry] of savedCache.entries()) require.cache[key] = entry;
      lastSwapFailAt = Date.now();
      try {
        process.stderr.write(
          `[pi-orchestrator] hot-swap rolled back (${err instanceof Error ? err.message : String(err)}); keeping current server live\n`,
        );
      } catch {
        /* ignore */
      }
      return false;
    }
  };

  const swapTimer = checkIntervalMs > 0
    ? setInterval(() => { tryHotSwapIfIdle(true); }, checkIntervalMs)
    : null;
  swapTimer?.unref?.();

  const exitPromise = new Promise((resolveExit) => {
    const finalize = async () => {
      if (closed) return;
      closed = true;
      if (swapTimer) clearInterval(swapTimer);
      for (const [, p] of pendingClientReqs) p.reject(new Error("MCP server closed"));
      pendingClientReqs.clear();
      await dispatcher.shutdown({ preserveWorkers: Boolean(options.preserveWorkersOnExit) });
      resolveExit(0);
    };

    const maybeFinishAfterDrain = () => {
      if (stdinEnded && pendingRequests.size === 0 && !closed) {
        void finalize();
      }
    };

    const processLine = async (line) => {
      const trimmed = typeof line === "string" ? line.trim() : "";
      if (trimmed.startsWith("{") && pendingClientReqs.size > 0) {
        try {
          const maybeResp = JSON.parse(trimmed);
          if (maybeResp && typeof maybeResp === "object" && !maybeResp.method && maybeResp.id !== undefined && pendingClientReqs.has(maybeResp.id)) {
            const pending = pendingClientReqs.get(maybeResp.id);
            pendingClientReqs.delete(maybeResp.id);
            if (maybeResp.error) pending.reject(new Error(maybeResp.error.message || "Client error"));
            else pending.resolve(maybeResp.result);
            return;
          }
        } catch {
          /* fall through */
        }
      }
      const parsed = policyMod.parseJsonRpcLine(line);
      if (!parsed.ok) {
        if (!parsed.ignore) {
          writeResponse({
            jsonrpc: "2.0",
            id: parsed.id,
            error: { code: parsed.code, message: parsed.error },
          });
        }
        return;
      }
      try {
        const resp = await dispatcher.handleJsonRpcMessage(parsed.message);
        if (resp) writeResponse(resp);
      } catch (err) {
        if (!parsed.message.isNotification) {
          writeResponse({
            jsonrpc: "2.0",
            id: parsed.message.id,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          });
        }
      }
    };

    stdin.on("data", (chunk) => {
      const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (buffer.length + bufChunk.length > MAX_JSONRPC_LINE_BYTES) {
        buffer = Buffer.alloc(0);
        writeResponse({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Input buffer exceeded maximum byte limit" },
        });
        return;
      }
      buffer = buffer.length > 0 ? Buffer.concat([buffer, bufChunk]) : bufChunk;
      let nl = buffer.indexOf(0x0a);
      while (nl !== -1) {
        const line = buffer.subarray(0, nl).toString("utf8").replace(/\r$/, "");
        buffer = buffer.subarray(nl + 1);
        // Attempt idle hot-swap right before dispatching the next request
        if (pendingRequests.size === 0) tryHotSwapIfIdle(true);
        const task = processLine(line).finally(() => {
          pendingRequests.delete(task);
          maybeFinishAfterDrain();
        });
        pendingRequests.add(task);
        nl = buffer.indexOf(0x0a);
      }
    });

    const onEnd = () => {
      if (buffer.length > 0) {
        const trailing = buffer.toString("utf8").replace(/\r$/, "");
        buffer = Buffer.alloc(0);
        if (trailing.trim().length > 0) {
          if (pendingRequests.size === 0) tryHotSwapIfIdle(true);
          const task = processLine(trailing).finally(() => {
            pendingRequests.delete(task);
            maybeFinishAfterDrain();
          });
          pendingRequests.add(task);
        }
      }
      stdinEnded = true;
      maybeFinishAfterDrain();
    };

    stdin.once("end", onEnd);
    stdin.once("close", onEnd);
    stdin.once("error", () => { void finalize(); });
    if (!options.stdin) {
      process.once("SIGINT", () => { void finalize(); });
      process.once("SIGTERM", () => { void finalize(); });
    }
  });

  return {
    exitPromise,
    tryHotSwapIfIdle,
    getSwapCount: () => swapCount,
  };
}

if (require.main === module) {
  try {
    const srv = createHotSwapServer({ preserveWorkersOnExit: true });
    srv.exitPromise.then((code) => process.exit(code));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}

module.exports = { createHotSwapServer, resolvePiMcpPath };
