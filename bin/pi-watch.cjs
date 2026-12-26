#!/usr/bin/env node
"use strict";

// Ultra-lightweight, zero-polling reactive wakeup watcher for Antigravity
// background tasks (`run_command(..., WaitMsBeforeAsync: 500)`).
//
// Uses OS kernel fs.watch (~0% CPU, ~15-20 MB RSS, zero external deps) on
// ~/.pi/fleet/runs/ and ~/.pi/fleet/boards/<board>.jsonl. Exits cleanly with
// a compact JSON summary the exact millisecond a target Pi worker finishes
// (writes state.json or its PID exits) OR posts @coordinator / @all on the
// shared board — waking the coordinator natively via Antigravity's reactive
// messaging without ever blocking regular conversation behind pi_wait.

const {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  watch,
} = require("node:fs");
const { homedir } = require("node:os");
const { join } = require("node:path");
const {
  evaluateWatchCompletion,
  parseSubagentCliArgs,
} = require("./pi-subagent-policy.cjs");

function getFleetHome(override) {
  return override || process.env.PI_FLEET_HOME || join(homedir(), ".pi", "fleet");
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function readJsonSafe(p) {
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function readPidSafe(p) {
  if (!existsSync(p)) return 0;
  try {
    const n = Number(readFileSync(p, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function scanLatestAgentRuns(runsDir, sinceMs) {
  // Returns Map<agentId, { runId, agentDir, stateDoc, stateMtimeMs, alive, mtimeMs }>
  const latest = new Map();
  if (!existsSync(runsDir)) return latest;
  let runNames;
  try {
    runNames = readdirSync(runsDir);
  } catch {
    return latest;
  }
  const recentRuns = [];
  for (const name of runNames) {
    const full = join(runsDir, name);
    try {
      const st = statSync(full);
      if (st.isDirectory()) recentRuns.push({ name, full, mtimeMs: st.mtimeMs });
    } catch {
      /* ignore */
    }
  }
  // Newest runs first; only need to inspect the top 48 runs for O(1) low-CPU checks
  recentRuns.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const run of recentRuns.slice(0, 48)) {
    // Stop scanning ancient runs once we've passed sinceMs by > 1h and have no missing targets
    const agentsDir = join(run.full, "agents");
    if (!existsSync(agentsDir)) continue;
    let aids;
    try {
      aids = readdirSync(agentsDir);
    } catch {
      continue;
    }
    for (const aid of aids) {
      if (latest.has(aid)) continue;
      const aDir = join(agentsDir, aid);
      const statePath = join(aDir, "state.json");
      const agentPath = join(aDir, "agent.json");
      if (!existsSync(statePath) && !existsSync(agentPath)) continue;
      const stateDoc = readJsonSafe(statePath);
      let stateMtimeMs = 0;
      if (stateDoc) {
        try { stateMtimeMs = statSync(statePath).mtimeMs; } catch { /* ignore */ }
      }
      const pid = readPidSafe(join(aDir, "pi.pid"));
      const alive = !stateDoc && isPidAlive(pid);
      let dirMtimeMs = run.mtimeMs;
      try { dirMtimeMs = statSync(agentPath).mtimeMs; } catch { /* ignore */ }
      // Ignore ancient settled runs from prior hours if watching fresh targets
      if (stateDoc && sinceMs > 0 && stateMtimeMs < sinceMs && dirMtimeMs < sinceMs) continue;
      latest.set(aid, {
        agentId: aid,
        runId: run.name,
        agentDir: aDir,
        stateDoc,
        stateMtimeMs,
        alive,
        pid,
      });
    }
  }
  return latest;
}

function readNewBoardAlerts(boardFile, sinceOffset) {
  if (!boardFile || !existsSync(boardFile)) return { alerts: [], nextOffset: sinceOffset };
  let size = 0;
  try {
    size = statSync(boardFile).size;
  } catch {
    return { alerts: [], nextOffset: sinceOffset };
  }
  if (size <= sinceOffset) return { alerts: [], nextOffset: sinceOffset };
  const len = Math.min(size - sinceOffset, 128 * 1024);
  const start = size - len;
  const buf = Buffer.allocUnsafe(len);
  let fd;
  try {
    fd = openSync(boardFile, "r");
    let total = 0;
    while (total < len) {
      const n = readSync(fd, buf, total, len - total, start + total);
      if (n <= 0) break;
      total += n;
    }
  } catch {
    return { alerts: [], nextOffset: sinceOffset };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
  const text = buf.toString("utf8");
  const lastNl = text.lastIndexOf("\n");
  if (lastNl === -1) return { alerts: [], nextOffset: sinceOffset };
  const lines = text.slice(0, lastNl).split(/\r?\n/);
  const alerts = [];
  for (const raw of lines) {
    if (!raw.trim()) continue;
    let ev;
    try { ev = JSON.parse(raw); } catch { continue; }
    if (!ev || typeof ev !== "object" || typeof ev.message !== "string") continue;
    const sender = String(ev.sender || "").toLowerCase();
    if (sender === "coordinator") continue;
    const mentions = Array.isArray(ev.mentions) ? ev.mentions.map((m) => String(m).toLowerCase()) : [];
    if (mentions.includes("coordinator") || mentions.includes("all")) {
      alerts.push({
        id: ev.id,
        ts: ev.ts,
        sender: ev.sender,
        mentions: ev.mentions,
        message: ev.message.slice(0, 600),
      });
    }
  }
  const nextOffset = start + Buffer.byteLength(text.slice(0, lastNl + 1), "utf8");
  return { alerts, nextOffset };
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
  const boardFile = opts.boardId ? join(boardsDir, `${opts.boardId}.jsonl`) : "";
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
