#!/usr/bin/env node
"use strict";

// Host-agnostic, zero-polling Swarm Board & Worker Subscription Engine.
//
// Uses OS kernel fs.watch (~0% CPU, ~21 MiB private commit, zero external deps)
// on ~/.pi/fleet/runs/ and ~/.pi/fleet/boards/<board>.jsonl via the shared
// pi-board-core.cjs and pi-fleet-store.cjs modules.
//
// Two delivery transports over the exact same subscription engine:
//  - `--once` (default): exits after emitting the first coalesced event JSON
//    (adapter for shell-exit hosts such as Antigravity or Claude Code).
//  - `--stream`: stays alive continuously and emits one NDJSON event per line
//    with zero re-arms (adapter for VS Code, Cursor, Eclipse, OpenCode, Pi CLI,
//    or any persistent frontend/daemon).
//
// Noise & spam elimination built into the protocol core:
//  - Excludes `kind: "status"` and `silent: true` entries by default (`--include-status` to opt in)
//  - In `--mode all`, suppresses watched-worker `brief`, `result`, and routine `message`
//    progress updates while still waking immediately on `kind: "blocker"` / `[BLOCKED]`
//  - Coalesces non-urgent board bursts (`--coalesce-ms`, default 1500 ms; 0 ms for blockers/settlements)
//  - Generic session identity (`--session-id`, `PI_SWARM_SESSION_ID`, or host env adapters)
//    with monotonic persisted byte cursors eliminating dropped gap messages

const { existsSync, statSync, watch } = require("node:fs");
const { join } = require("node:path");
let createBusConnection = null;
try { ({ createBusConnection } = require("./pi-bus-client.cjs")); } catch { createBusConnection = null; }
const {
  filterBoardEntries,
  getBoardFilePath,
  isUrgentBoardEntry,
  readBoardRange,
} = require("./pi-board-core.cjs");
const {
  getFleetHome,
  isPidAlive,
  peekRunningEventsTail,
  readBoardCursor,
  readPresence,
  readSwarmMembers,
  resolveHostSessionEnv,
  scanLatestAgentRuns,
  writeBoardCursorMonotonic,
  writePresence,
} = require("./pi-fleet-store.cjs");
const {
  evaluateWatchCompletion,
  parseSubagentCliArgs,
} = require("./pi-subagent-policy.cjs");

const WATCHED_ANY_SKIP_KINDS = new Set(["brief", "result"]);
const WATCHED_ALL_SKIP_KINDS = new Set(["brief", "result", "message", "handoff"]);

function readNewBoardAlerts(boardFile, sinceOffset, filterOpts) {
  const range = readBoardRange(boardFile, sinceOffset);
  const skipKinds = filterOpts.suppressWorkerProgress ? WATCHED_ALL_SKIP_KINDS : WATCHED_ANY_SKIP_KINDS;
  const filtered = filterBoardEntries(range.entries, {
    mentions: filterOpts.mentions,
    includeAll: filterOpts.includeAll,
    excludeSilent: !filterOpts.includeStatus,
    excludeSender: filterOpts.selfHandle,
    skipKindsForSenders: filterOpts.watchedSenders && filterOpts.watchedSenders.size > 0
      ? { senders: filterOpts.watchedSenders, kinds: skipKinds }
      : null,
    keepUrgentForSkippedSenders: true,
    limit: 32,
  });
  const alerts = filtered.entries.map((ev) => ({
    id: ev.id,
    seq: ev.seq,
    kind: ev.kind,
    ts: ev.ts,
    sender: ev.sender,
    mentions: ev.mentions,
    ...(ev.facts ? { facts: ev.facts } : {}),
    message: ev.message.slice(0, 600),
  }));
  return { alerts, nextOffset: range.nextOffset };
}

function summarizeRunEntry(entry) {
  const st = entry.stateDoc;
  if (!st) {
    return {
      agent_id: entry.agentId,
      run_id: entry.runId,
      status: entry.alive ? "running" : "stopped",
    };
  }
  return {
    agent_id: st.id || entry.agentId,
    run_id: st.run_id || entry.runId,
    status: st.status || "done",
    turns: st.turns || 0,
    tool_calls: st.tool_calls || 0,
    wall_s: st.wall_ms ? Math.round(st.wall_ms / 1000) : 0,
    cost_usd: st.cost_usd || 0,
    error: st.error || undefined,
    result_preview: typeof st.result === "string" ? st.result.slice(0, 500) : undefined,
  };
}

function enrichRunningEntry(entry) {
  let elapsedS = 0;
  try {
    const startMs = statSync(join(entry.agentDir, "agent.json")).mtimeMs;
    elapsedS = Math.max(0, Math.round((Date.now() - startMs) / 1000));
  } catch { /* ignore */ }
  const peek = peekRunningEventsTail(join(entry.agentDir, "events.jsonl"));
  return {
    agent_id: entry.agentId,
    run_id: entry.runId,
    status: "running",
    pid: entry.pid,
    elapsed_s: elapsedS,
    ...(peek.lastTool ? { last_tool: peek.lastTool } : {}),
  };
}

function resolveInitialBoardOffset(fleetHome, boardFile, cursorKey, opts) {
  let fileSize = 0;
  if (boardFile && existsSync(boardFile)) {
    try { fileSize = statSync(boardFile).size; } catch { fileSize = 0; }
  }
  if (opts.boardOffset === "eof") {
    if (!opts.noCursor && cursorKey) writeBoardCursorMonotonic(fleetHome, cursorKey, fileSize, fileSize);
    return fileSize;
  }
  if (typeof opts.boardOffset === "number") {
    return opts.boardOffset;
  }
  if (!opts.noCursor && cursorKey) {
    const saved = readBoardCursor(fleetHome, cursorKey);
    if (saved) {
      return saved.offset > fileSize ? 0 : saved.offset;
    }
    writeBoardCursorMonotonic(fleetHome, cursorKey, fileSize, fileSize);
    return fileSize;
  }
  return fileSize;
}

function runWatchParsed(parsed) {
  const { opts } = parsed;
  const fleetHome = getFleetHome(opts.fleetHome);
  const runsDir = join(fleetHome, "runs");
  const boardsDir = join(fleetHome, "boards");

  const hostEnv = resolveHostSessionEnv(process.env);
  const sessionId = (opts.sessionId || hostEnv.sessionId || "").trim();
  const prevPres = sessionId ? readPresence(fleetHome, sessionId) : null;
  const boardId = opts.boardId || (prevPres && prevPres.board_id) || undefined;
  const boardFile = boardId ? getBoardFilePath(fleetHome, boardId) : "";
  const selfHandle = (opts.self || hostEnv.handle || (prevPres && prevPres.handle) || "coordinator").toLowerCase();
  const targetMentions = Array.isArray(opts.mentions) && opts.mentions.length > 0
    ? opts.mentions
    : [selfHandle];
  const cursorKey = boardId
    ? (opts.cursor || (sessionId ? `${boardId}--${selfHandle}--${sessionId}` : `${boardId}--${selfHandle}`))
    : "";
  const streamMode = Boolean(opts.stream);
  const coalesceMs = Number.isInteger(opts.coalesceMs) && opts.coalesceMs >= 0 ? opts.coalesceMs : 3500;

  // Default sinceMs looks back 15s so workers that finished between pi_spawn and watch start are caught immediately
  const sinceMs = opts.sinceMs !== undefined ? opts.sinceMs : (Date.now() - 15_000);
  let boardOffset = boardFile ? resolveInitialBoardOffset(fleetHome, boardFile, cursorKey, opts) : 0;

  // Initial scan: if --ids omitted, auto-discover currently running workers owned by this handle
  // on boardId (or all running workers when no board is active).
  let targetIds = [...opts.ids];
  if (targetIds.length === 0) {
    const initial = scanLatestAgentRuns(runsDir, 0);
    if (!boardFile) {
      for (const [aid, entry] of initial.entries()) {
        if (entry.alive) targetIds.push(aid);
      }
    } else if (boardId) {
      const members = readSwarmMembers(fleetHome, boardId);
      for (const [aid, entry] of initial.entries()) {
        if (!entry.alive) continue;
        const m = members[aid];
        const mOwner = (m && typeof m.owner === "string" && m.owner.trim() ? m.owner.trim() : "coordinator").toLowerCase();
        const mBoard = m && typeof m.board_id === "string" ? m.board_id : boardId;
        if (mBoard === boardId && mOwner === selfHandle) targetIds.push(aid);
      }
    }
  }

  let duplicateWatcherPid = 0;
  if (sessionId && boardId) {
    if (
      prevPres
      && Number.isInteger(prevPres.watcher_pid)
      && prevPres.watcher_pid > 0
      && prevPres.watcher_pid !== process.pid
      && isPidAlive(prevPres.watcher_pid)
    ) {
      duplicateWatcherPid = prevPres.watcher_pid;
    }
    writePresence(fleetHome, sessionId, {
      board_id: boardId,
      handle: selfHandle,
      state: "active",
      watcher_pid: process.pid,
      watcher_board_only: targetIds.length === 0,
      watcher_stream: streamMode || undefined,
      ...(hostEnv.client && !(prevPres && prevPres.origin && prevPres.origin.client)
        ? { origin: { ...(prevPres && prevPres.origin ? prevPres.origin : {}), client: hostEnv.client, session_id: sessionId } }
        : {}),
    });
  }

  return new Promise((resolveExit) => {
    let finished = false;
    const watchers = [];
    const watchedDirs = new Set();
    let checkTimer = null;
    let debounceTimer = null;
    let coalesceTimer = null;
    let busConn = null;
    let pendingAlerts = [];
    let wasSuperseded = false;
    const reportedSettledIds = new Set();

    const watchedSenders = new Set(targetIds.map((id) => id.toLowerCase()));
    const suppressWorkerProgress = opts.mode === "all" && !opts.wakeOnWorkerProgress;

    const persistCursor = () => {
      if (!boardFile || opts.noCursor || !cursorKey) return;
      let fileSize = 0;
      try { fileSize = existsSync(boardFile) ? statSync(boardFile).size : 0; } catch { fileSize = 0; }
      writeBoardCursorMonotonic(fleetHome, cursorKey, boardOffset, fileSize);
    };

    const onSignal = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolveExit(0);
    };

    const cleanup = () => {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      if (checkTimer) clearInterval(checkTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
      if (coalesceTimer) clearTimeout(coalesceTimer);
      if (busConn) {
        try { busConn.close(); } catch { /* ignore */ }
        busConn = null;
      }
      for (const w of watchers) {
        try { w.close(); } catch { /* ignore */ }
      }
      watchers.length = 0;
      persistCursor();
      if (sessionId && boardId) {
        const curPres = readPresence(fleetHome, sessionId);
        if (!curPres || curPres.watcher_pid === process.pid) {
          writePresence(fleetHome, sessionId, { watcher_pid: 0 });
        }
      }
    };

    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    const emitEvent = (payload) => {
      if (finished) return;
      persistCursor();
      if (streamMode) {
        process.stdout.write(`${JSON.stringify(payload)}\n`);
        return;
      }
      finished = true;
      cleanup();
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      resolveExit(0);
    };

    const watchDirOnce = (dirPath, recursive = false) => {
      if (!dirPath || watchedDirs.has(dirPath) || !existsSync(dirPath)) return;
      try {
        let w;
        if (recursive) {
          try {
            w = watch(dirPath, { persistent: true, recursive: true }, () => scheduleCheck());
          } catch {
            w = watch(dirPath, { persistent: true }, () => scheduleCheck());
          }
        } else {
          w = watch(dirPath, { persistent: true }, () => scheduleCheck());
        }
        w.on("error", () => { /* ignore transient Windows fs.watch error */ });
        watchers.push(w);
        watchedDirs.add(dirPath);
      } catch {
        /* ignore */
      }
    };

    const flushPendingBoardAlerts = (settledSummaries = [], stillRunning = []) => {
      if (coalesceTimer) {
        clearTimeout(coalesceTimer);
        coalesceTimer = null;
      }
      if (pendingAlerts.length === 0) return;
      const batch = pendingAlerts.slice(-32);
      pendingAlerts = [];
      emitEvent({
        outcome: "board_message",
        board_id: boardId,
        self: selfHandle,
        board_next_offset: boardOffset,
        board_messages: batch,
        watching: targetIds,
        ...(settledSummaries.length > 0 ? { settled: settledSummaries } : {}),
        ...(stillRunning.length > 0 ? { still_running: stillRunning } : {}),
        ...(duplicateWatcherPid ? { duplicate_watcher_pid: duplicateWatcherPid } : {}),
      });
    };

    const runCheck = (forceFlush = false) => {
      if (finished) return;

      // Lazily attach fs.watch if runsDir or boardsDir was created after startup
      if (!watchedDirs.has(runsDir) && existsSync(runsDir)) watchDirOnce(runsDir, true);
      if (boardFile && !watchedDirs.has(boardsDir) && existsSync(boardsDir)) watchDirOnce(boardsDir);

      // 1. Evaluate board alerts (without returning early so simultaneous worker settlements are included!)
      // If a newer watcher for the same session+board is actively running, yield board checks to it
      // so stale standing board-only watchers never steal the cursor or fire duplicate wakes.
      let supersededByNewerWatcher = false;
      if (boardFile && sessionId && boardId) {
        const curPres = readPresence(fleetHome, sessionId);
        if (
          curPres
          && curPres.board_id === boardId
          && Number.isInteger(curPres.watcher_pid)
          && curPres.watcher_pid > 0
          && curPres.watcher_pid !== process.pid
          && isPidAlive(curPres.watcher_pid)
        ) {
          supersededByNewerWatcher = true;
        }
      }

      if (supersededByNewerWatcher) {
        wasSuperseded = true;
      } else if (boardFile) {
        let fileSize = 0;
        try { fileSize = existsSync(boardFile) ? statSync(boardFile).size : 0; } catch { fileSize = 0; }
        if (wasSuperseded) {
          wasSuperseded = false;
          if (!opts.noCursor && cursorKey) {
            const savedCur = readBoardCursor(fleetHome, cursorKey);
            if (savedCur && savedCur.offset > boardOffset && savedCur.offset <= fileSize) {
              boardOffset = savedCur.offset;
            }
          }
        }
        if (boardOffset > fileSize) boardOffset = 0;
        const { alerts, nextOffset } = readNewBoardAlerts(boardFile, boardOffset, {
          selfHandle,
          mentions: targetMentions,
          includeAll: opts.includeAll !== false,
          includeStatus: Boolean(opts.includeStatus),
          suppressWorkerProgress,
          watchedSenders,
        });
        boardOffset = nextOffset;
        if (alerts.length > 0) {
          pendingAlerts.push(...alerts);
          if (pendingAlerts.length > 64) pendingAlerts = pendingAlerts.slice(-64);
        }
      }

      // 2. If no target workers exist and no board is watched, exit idle immediately
      if (targetIds.length === 0 && !boardFile) {
        emitEvent({ outcome: "idle", settled: [], pending: [] });
        return;
      }

      // 3. Evaluate target workers (if any)
      const activeTargetIds = streamMode
        ? targetIds.filter((id) => !reportedSettledIds.has(id))
        : targetIds;
      const settledIds = [];
      const settledSummaries = [];
      const stillRunningRaw = [];
      if (activeTargetIds.length > 0) {
        const latest = scanLatestAgentRuns(runsDir, sinceMs);
        for (const id of activeTargetIds) {
          const entry = latest.get(id);
          if (!entry) {
            stillRunningRaw.push({ agent_id: id, status: "starting" });
            continue;
          }
          watchDirOnce(entry.agentDir);
          if (entry.stateDoc || !entry.alive) {
            settledIds.push(id);
            settledSummaries.push(summarizeRunEntry(entry));
          } else {
            stillRunningRaw.push(entry);
          }
        }
      }

      const verdict = evaluateWatchCompletion(activeTargetIds, settledIds, opts.mode);
      const workersDone = activeTargetIds.length > 0 && verdict.done;
      const hasAlerts = pendingAlerts.length > 0;
      const hasUrgentAlert = hasAlerts && pendingAlerts.some(
        (ev) => isUrgentBoardEntry(ev) || String(ev.sender || "").toLowerCase() === "user",
      );

      if (workersDone) {
        if (coalesceTimer) {
          clearTimeout(coalesceTimer);
          coalesceTimer = null;
        }
        const stillRunning = stillRunningRaw.map((item) => (
          item.agentDir ? enrichRunningEntry(item) : item
        ));
        const batch = pendingAlerts.slice(-32);
        pendingAlerts = [];
        if (streamMode) {
          for (const id of settledIds) reportedSettledIds.add(id);
        }
        emitEvent({
          outcome: "settled",
          mode: opts.mode,
          settled: settledSummaries,
          still_running: stillRunning,
          ...(boardFile ? { board_id: boardId, board_next_offset: boardOffset } : {}),
          ...(batch.length > 0 ? { board_messages: batch } : {}),
          ...(duplicateWatcherPid ? { duplicate_watcher_pid: duplicateWatcherPid } : {}),
        });
        return;
      }

      if (hasAlerts) {
        const stillRunning = stillRunningRaw.map((item) => (
          item.agentDir ? enrichRunningEntry(item) : item
        ));
        if (forceFlush || hasUrgentAlert || coalesceMs === 0) {
          flushPendingBoardAlerts(settledSummaries, stillRunning);
        } else if (!coalesceTimer) {
          coalesceTimer = setTimeout(() => {
            coalesceTimer = null;
            runCheck(true);
          }, coalesceMs);
        }
      }
    };

    const scheduleCheck = () => {
      if (finished || debounceTimer) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        runCheck();
      }, 30);
    };

    // Primary real-time transport: Zig `pi-busd` socket subscription (<1ms push for
    // board events and kernel-EOF worker settlements; seamlessly falls back to fs.watch).
    if (createBusConnection) try {
      busConn = createBusConnection({
        fleetHome,
        autoStart: true,
        reconnect: true,
        onConnect: (c) => {
          c.send({
            type: "subscribe",
            board_id: boardId || "",
            self: selfHandle,
            mentions: targetMentions,
            watched_ids: targetIds,
            include_all: !opts.noAll,
            include_status: Boolean(opts.includeStatus),
            mode: opts.mode || "all",
          });
        },
        onMessage: (msg) => {
          if (finished || !msg || typeof msg !== "object") return;
          if (msg.type === "event" || msg.type === "worker_settled") {
            // Instant wakeup on urgent board event or worker kernel-EOF settlement!
            if (msg.urgent || msg.type === "worker_settled") {
              runCheck(Boolean(msg.urgent));
            } else {
              scheduleCheck();
            }
          }
        },
      });
      void busConn.connect();
    } catch {
      busConn = null;
    }

    // Attach kernel fs.watch on runsDir (recursive on Win/macOS = 1 kernel handle, instant subtree wakeup!) & boardsDir
    watchDirOnce(runsDir, true);
    if (boardFile) watchDirOnce(boardsDir);

    // Low-frequency 2.5s safety tick catches silent PID deaths or delayed dir creation at ~0.0% CPU
    checkTimer = setInterval(runCheck, 2_500);

    // Immediate first evaluation
    runCheck();
  });
}

async function main() {
  const parsed = parseSubagentCliArgs(["watch", ...process.argv.slice(2)]);
  if (parsed.action === "help") {
    process.stdout.write(
      "Usage: node pi-watch.cjs [--ids a,b] [--mode any|all] [--board id] [--self handle] [--mention h1,h2] [--board-offset n|eof] [--cursor name] [--no-cursor] [--no-all] [--include-status] [--wake-on-worker-progress] [--stream|--once] [--coalesce-ms ms] [--session-id id] [--since-ms ms]\n",
    );
    return 0;
  }
  if (parsed.action === "error") {
    process.stderr.write(`pi-watch: ${parsed.message}\n`);
    return 2;
  }
  return runWatchParsed(parsed);
}

if (require.main === module) {
  main().then((code) => process.exit(code));
}

module.exports = { runWatchParsed };
