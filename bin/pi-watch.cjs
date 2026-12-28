#!/usr/bin/env node
"use strict";

// Ultra-lightweight, zero-polling reactive wakeup watcher for Antigravity
// background tasks (`run_command(..., WaitMsBeforeAsync: 500)`).
//
// Uses OS kernel fs.watch (~0% CPU, ~21 MiB private commit, zero external deps)
// on ~/.pi/fleet/runs/ and ~/.pi/fleet/boards/<board>.jsonl via the shared
// pi-board-core.cjs and pi-fleet-store.cjs modules. Supports:
//  - Multi-session council handles (`--self <handle>`, `--mention <h1,h2>`, `--no-all`)
//  - Per-conversation monotonic persisted board cursors (via ANTIGRAVITY_CONVERSATION_ID
//    or `--cursor <name>`), eliminating dropped gap messages across re-arms
//  - Combined worker settlement + board alert reporting in the same tick (no double turns)
//  - Filtering redundant `brief`/`result` board chatter from already-watched `--ids`
//  - Exit-time progress hints (`elapsed_s`, `last_tool`) for `still_running` workers

const { existsSync, statSync, watch } = require("node:fs");
const { join } = require("node:path");
const {
  filterBoardEntries,
  getBoardFilePath,
  readBoardRange,
} = require("./pi-board-core.cjs");
const {
  getFleetHome,
  isPidAlive,
  peekRunningEventsTail,
  readBoardCursor,
  readPresence,
  scanLatestAgentRuns,
  writeBoardCursorMonotonic,
  writePresence,
} = require("./pi-fleet-store.cjs");
const {
  evaluateWatchCompletion,
  parseSubagentCliArgs,
} = require("./pi-subagent-policy.cjs");

const WATCHED_WORKER_SKIP_KINDS = new Set(["brief", "result"]);

function readNewBoardAlerts(boardFile, sinceOffset, filterOpts) {
  const range = readBoardRange(boardFile, sinceOffset);
  const filtered = filterBoardEntries(range.entries, {
    mentions: filterOpts.mentions,
    includeAll: filterOpts.includeAll,
    excludeSender: filterOpts.selfHandle,
    skipKindsForSenders: filterOpts.watchedSenders && filterOpts.watchedSenders.size > 0
      ? { senders: filterOpts.watchedSenders, kinds: WATCHED_WORKER_SKIP_KINDS }
      : null,
    limit: 32,
  });
  const alerts = filtered.entries.map((ev) => ({
    id: ev.id,
    seq: ev.seq,
    kind: ev.kind,
    ts: ev.ts,
    sender: ev.sender,
    mentions: ev.mentions,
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
  const boardFile = opts.boardId ? getBoardFilePath(fleetHome, opts.boardId) : "";

  const selfHandle = (opts.self || "coordinator").toLowerCase();
  const targetMentions = Array.isArray(opts.mentions) && opts.mentions.length > 0
    ? opts.mentions
    : [selfHandle];
  const convId = (process.env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  const cursorKey = opts.boardId
    ? (opts.cursor || (convId ? `${opts.boardId}--${selfHandle}--${convId}` : `${opts.boardId}--${selfHandle}`))
    : "";

  // Default sinceMs looks back 15s so workers that finished between pi_spawn and watch start are caught immediately
  const sinceMs = opts.sinceMs !== undefined ? opts.sinceMs : (Date.now() - 15_000);
  let boardOffset = boardFile ? resolveInitialBoardOffset(fleetHome, boardFile, cursorKey, opts) : 0;

  let duplicateWatcherPid = 0;
  if (convId && opts.boardId) {
    const prevPres = readPresence(fleetHome, convId);
    if (
      prevPres
      && Number.isInteger(prevPres.watcher_pid)
      && prevPres.watcher_pid > 0
      && prevPres.watcher_pid !== process.pid
      && isPidAlive(prevPres.watcher_pid)
    ) {
      duplicateWatcherPid = prevPres.watcher_pid;
    }
    writePresence(fleetHome, convId, {
      board_id: opts.boardId,
      handle: selfHandle,
      state: "active",
      watcher_pid: process.pid,
      watcher_board_only: opts.ids.length === 0,
    });
  }

  return new Promise((resolveExit) => {
    let finished = false;
    const watchers = [];
    const watchedDirs = new Set();
    let checkTimer = null;
    let debounceTimer = null;

    // Initial scan: if --ids omitted AND --board omitted, auto-discover all currently running workers
    let targetIds = [...opts.ids];
    if (targetIds.length === 0 && !boardFile) {
      const initial = scanLatestAgentRuns(runsDir, 0);
      for (const [aid, entry] of initial.entries()) {
        if (entry.alive) targetIds.push(aid);
      }
    }
    const watchedSenders = new Set(targetIds.map((id) => id.toLowerCase()));

    const persistCursor = () => {
      if (!boardFile || opts.noCursor || !cursorKey) return;
      let fileSize = 0;
      try { fileSize = existsSync(boardFile) ? statSync(boardFile).size : 0; } catch { fileSize = 0; }
      writeBoardCursorMonotonic(fleetHome, cursorKey, boardOffset, fileSize);
    };

    const cleanup = () => {
      if (checkTimer) clearInterval(checkTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
      for (const w of watchers) {
        try { w.close(); } catch { /* ignore */ }
      }
      watchers.length = 0;
      persistCursor();
      if (convId && opts.boardId) {
        const curPres = readPresence(fleetHome, convId);
        if (!curPres || curPres.watcher_pid === process.pid) {
          writePresence(fleetHome, convId, { watcher_pid: 0 });
        }
      }
    };

    const finishWith = (payload) => {
      if (finished) return;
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

    const runCheck = () => {
      if (finished) return;

      // Lazily attach fs.watch if runsDir or boardsDir was created after startup
      if (!watchedDirs.has(runsDir) && existsSync(runsDir)) watchDirOnce(runsDir, true);
      if (boardFile && !watchedDirs.has(boardsDir) && existsSync(boardsDir)) watchDirOnce(boardsDir);

      // 1. Evaluate board alerts (without returning early so simultaneous worker settlements are included!)
      let boardAlerts = [];
      if (boardFile) {
        let fileSize = 0;
        try { fileSize = existsSync(boardFile) ? statSync(boardFile).size : 0; } catch { fileSize = 0; }
        if (boardOffset > fileSize) boardOffset = 0;
        const { alerts, nextOffset } = readNewBoardAlerts(boardFile, boardOffset, {
          selfHandle,
          mentions: targetMentions,
          includeAll: opts.includeAll !== false,
          watchedSenders,
        });
        boardOffset = nextOffset;
        boardAlerts = alerts;
      }

      // 2. If no target workers exist and no board is watched, exit idle immediately
      if (targetIds.length === 0 && !boardFile) {
        finishWith({ outcome: "idle", settled: [], pending: [] });
        return;
      }

      // 3. Evaluate target workers (if any)
      const settledIds = [];
      const settledSummaries = [];
      const stillRunningRaw = [];
      if (targetIds.length > 0) {
        const latest = scanLatestAgentRuns(runsDir, sinceMs);
        for (const id of targetIds) {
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

      const verdict = evaluateWatchCompletion(targetIds, settledIds, opts.mode);
      const workersDone = targetIds.length > 0 && verdict.done;
      const hasAlerts = boardAlerts.length > 0;

      if (workersDone || hasAlerts) {
        const stillRunning = stillRunningRaw.map((item) => (
          item.agentDir ? enrichRunningEntry(item) : item
        ));
        if (workersDone) {
          finishWith({
            outcome: "settled",
            mode: opts.mode,
            settled: settledSummaries,
            still_running: stillRunning,
            ...(boardFile ? { board_id: opts.boardId, board_next_offset: boardOffset } : {}),
            ...(hasAlerts ? { board_messages: boardAlerts } : {}),
            ...(duplicateWatcherPid ? { duplicate_watcher_pid: duplicateWatcherPid } : {}),
          });
        } else {
          finishWith({
            outcome: "board_message",
            board_id: opts.boardId,
            self: selfHandle,
            board_next_offset: boardOffset,
            board_messages: boardAlerts,
            watching: targetIds,
            ...(settledSummaries.length > 0 ? { settled: settledSummaries } : {}),
            ...(stillRunning.length > 0 ? { still_running: stillRunning } : {}),
            ...(duplicateWatcherPid ? { duplicate_watcher_pid: duplicateWatcherPid } : {}),
          });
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
      "Usage: node pi-watch.cjs [--ids a,b] [--mode any|all] [--board id] [--self handle] [--mention h1,h2] [--board-offset n|eof] [--cursor name] [--no-cursor] [--no-all] [--since-ms ms]\n",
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
