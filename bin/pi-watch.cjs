#!/usr/bin/env node
"use strict";

// Ultra-lightweight, zero-polling reactive wakeup watcher for Antigravity
// background tasks (`run_command(..., WaitMsBeforeAsync: 500)`).
//
// Uses OS kernel fs.watch (~0% CPU, ~21 MiB private commit, zero external deps)
// on ~/.pi/fleet/runs/ and ~/.pi/fleet/boards/<board>.jsonl via the shared
// pi-board-core.cjs and pi-fleet-store.cjs modules. Exits cleanly with a
// compact JSON summary the exact millisecond a target Pi worker finishes
// (writes state.json or its PID exits) OR posts @coordinator / @all on the
// shared board.

const { existsSync, statSync, watch } = require("node:fs");
const { join } = require("node:path");
const {
  filterBoardEntries,
  getBoardFilePath,
  readBoardRange,
} = require("./pi-board-core.cjs");
const {
  getFleetHome,
  scanLatestAgentRuns,
} = require("./pi-fleet-store.cjs");
const {
  evaluateWatchCompletion,
  parseSubagentCliArgs,
} = require("./pi-subagent-policy.cjs");

function readNewBoardAlerts(boardFile, sinceOffset) {
  const range = readBoardRange(boardFile, sinceOffset);
  const filtered = filterBoardEntries(range.entries, {
    mention: "coordinator",
    excludeSender: "coordinator",
    limit: 32,
  });
  const alerts = filtered.entries.map((ev) => ({
    id: ev.id,
    seq: ev.seq,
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

function runWatchParsed(parsed) {
  const { opts } = parsed;
  const fleetHome = getFleetHome(opts.fleetHome);
  const runsDir = join(fleetHome, "runs");
  const boardsDir = join(fleetHome, "boards");
  const boardFile = opts.boardId ? getBoardFilePath(fleetHome, opts.boardId) : "";
  // Default sinceMs looks back 15s so workers that finished between pi_spawn and watch start are caught immediately
  const sinceMs = opts.sinceMs !== undefined ? opts.sinceMs : (Date.now() - 15_000);
  let boardOffset = opts.boardOffset !== undefined
    ? opts.boardOffset
    : (boardFile && existsSync(boardFile) ? statSync(boardFile).size : 0);

  return new Promise((resolveExit) => {
    let finished = false;
    const watchers = [];
    const watchedDirs = new Set();
    let checkTimer = null;
    let debounceTimer = null;

    // Initial scan: if --ids omitted, auto-discover all currently running workers
    let targetIds = [...opts.ids];
    if (targetIds.length === 0) {
      const initial = scanLatestAgentRuns(runsDir, 0);
      for (const [aid, entry] of initial.entries()) {
        if (entry.alive) targetIds.push(aid);
      }
    }

    const cleanup = () => {
      if (checkTimer) clearInterval(checkTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
      for (const w of watchers) {
        try { w.close(); } catch { /* ignore */ }
      }
      watchers.length = 0;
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

      // 1. Check board alerts first
      if (boardFile) {
        const { alerts, nextOffset } = readNewBoardAlerts(boardFile, boardOffset);
        boardOffset = nextOffset;
        if (alerts.length > 0) {
          finishWith({
            outcome: "board_message",
            board_id: opts.boardId,
            board_next_offset: boardOffset,
            board_messages: alerts,
            watching: targetIds,
          });
          return;
        }
      }

      // 2. If no target workers exist and no board is watched, exit idle immediately
      if (targetIds.length === 0 && !boardFile) {
        finishWith({ outcome: "idle", settled: [], pending: [] });
        return;
      }

      // 3. Inspect target workers
      const latest = scanLatestAgentRuns(runsDir, sinceMs);
      const settledIds = [];
      const settledSummaries = [];
      const stillRunning = [];

      for (const id of targetIds) {
        const entry = latest.get(id);
        if (!entry) {
          stillRunning.push({ agent_id: id, status: "starting" });
          continue;
        }
        watchDirOnce(entry.agentDir);
        if (entry.stateDoc || !entry.alive) {
          settledIds.push(id);
          settledSummaries.push(summarizeRunEntry(entry));
        } else {
          stillRunning.push({ agent_id: id, run_id: entry.runId, status: "running", pid: entry.pid });
        }
      }

      const verdict = evaluateWatchCompletion(targetIds, settledIds, opts.mode);
      if (targetIds.length > 0 && verdict.done) {
        finishWith({
          outcome: "settled",
          mode: opts.mode,
          settled: settledSummaries,
          still_running: stillRunning,
          board_id: opts.boardId || undefined,
          board_next_offset: boardFile ? boardOffset : undefined,
        });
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
      "Usage: node pi-watch.cjs [--ids a,b] [--mode any|all] [--board id] [--board-offset n] [--since-ms ms]\n",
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
