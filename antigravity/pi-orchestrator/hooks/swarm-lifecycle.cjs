#!/usr/bin/env node
"use strict";

// Antigravity lifecycle hook for Pi Swarm Studio & multi-session councils:
//  - PreInvocation:
//      1. On invocationNum === 0: persists workspacePaths[0] -> active-workspace.json,
//         and re-registers a previously `"finished"` conversation when reassigned by the user.
//      2. On EVERY active invocation (0, 1, 2, ...): performs a <0.2ms statSync check against
//         this conversation's monotonic byte cursor and injects any unread non-silent
//         @<handle>/@all board messages in compact wire format via injectSteps (identical to
//         Pi's board.ts turn_end steering — zero standing watchers needed during active work
//         or normal builds!).
//  - PostToolUse (call_mcp_tool):
//      Registers/refreshes active swarm board presence when calling Pi MCP tools; sets
//      turn_needs_watch ONLY when launching Pi workers (pi_spawn/pi_resume), never for
//      ordinary run_command builds.
//  - Stop:
//      1. If `fullyIdle === true`, marks presence `state: "finished"` so `@all` never wakes
//         completed sessions.
//      2. Only nudges ONCE if the turn actually spawned Pi workers without an active watcher
//         (never nags on ordinary builds/tests/launches).
//
// Always exits 0 and emits strict protojson ({}, injectSteps, or Stop decision).

const { createHash } = require("node:crypto");
const { existsSync, statSync } = require("node:fs");
const { homedir } = require("node:os");
const { join, resolve } = require("node:path");

const MAX_STDIN_BYTES = 1024 * 1024;

function resolveBinFile(filename) {
  const candidates = [
    process.env.PI_BIN_DIR ? join(process.env.PI_BIN_DIR, filename) : null,
    join(homedir(), ".local", "bin", filename),
    resolve(__dirname, "..", "..", "..", "bin", filename),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function readStdinBounded() {
  return new Promise((resolveRead) => {
    const chunks = [];
    let total = 0;
    let truncated = false;
    process.stdin.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (total + buf.length > MAX_STDIN_BYTES) {
        truncated = true;
        return;
      }
      chunks.push(buf);
      total += buf.length;
    });
    process.stdin.once("end", () => {
      resolveRead(truncated ? "" : Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.once("error", () => resolveRead(""));
  });
}

function hashText(s) {
  return createHash("sha1").update(String(s || "")).digest("hex").slice(0, 12);
}

function deriveSlug(cwd, explicit) {
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  const clean = String(cwd || "").trim().replace(/[\\/]+$/, "");
  const base = clean.split(/[\\/]/).pop() || "";
  return base.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 64) || "default";
}

function summarizeTitle(raw) {
  const firstLine = String(raw || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean) || "";
  if (!firstLine) return "";
  return firstLine.length > 56 ? `${firstLine.slice(0, 55)}…` : firstLine;
}

function buildAntigravityOrigin(payload, existingOrigin) {
  const convId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
  const defaultTranscript = convId
    ? join(homedir(), ".gemini", "antigravity", "brain", convId, ".system_generated", "logs", "transcript.jsonl")
    : "";
  const transcriptPath = typeof payload.transcriptPath === "string" && payload.transcriptPath.trim()
    ? payload.transcriptPath.trim()
    : (existingOrigin && existingOrigin.transcript_path)
      || (defaultTranscript && existsSync(defaultTranscript) ? defaultTranscript : undefined);
  const existingTitle = existingOrigin && typeof existingOrigin.session_title === "string" ? existingOrigin.session_title : "";
  const sessionTitle = existingTitle || summarizeTitle(payload.lastUserInput);
  return {
    client: "antigravity",
    session_id: convId || (existingOrigin && existingOrigin.session_id) || undefined,
    ...(sessionTitle ? { session_title: sessionTitle } : {}),
    ...(convId ? { deep_link: `conversation://${convId}` } : {}),
    ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
  };
}

async function main() {
  const raw = await readStdinBounded();
  if (!raw.trim()) {
    process.stdout.write("{}\n");
    return;
  }
  let payload;
  try { payload = JSON.parse(raw); } catch {
    process.stdout.write("{}\n");
    return;
  }
  const storePath = resolveBinFile("pi-fleet-store.cjs");
  const boardPath = resolveBinFile("pi-board-core.cjs");
  if (!storePath || !boardPath) {
    process.stdout.write("{}\n");
    return;
  }

  const store = require(storePath);
  const boardCore = require(boardPath);
  const busPath = resolveBinFile("pi-bus-client.cjs");
  const busClient = busPath ? require(busPath) : null;
  const fleetHome = store.getFleetHome();
  const ev = String(payload.hookEventName || "");
  const convId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
  const workspaces = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const primaryWs = typeof workspaces[0] === "string" && workspaces[0].trim()
    ? workspaces[0].trim()
    : (typeof payload.cwd === "string" ? payload.cwd.trim() : "");

  // ── 1. PreInvocation ───────────────────────────────────────────────────────
  if (ev === "PreInvocation") {
    const isTurnStart = payload.invocationNum === 0;
    if (isTurnStart && primaryWs) store.writeActiveWorkspace(fleetHome, primaryWs, convId);
    if (!convId) {
      process.stdout.write("{}\n");
      return;
    }
    const pres = store.readPresence(fleetHome, convId);
    if (!pres || !pres.board_id) {
      process.stdout.write("{}\n");
      return;
    }
    const handle = (pres.handle || "coordinator").toLowerCase();
    const inputHash = hashText(payload.lastUserInput || "");
    const userReassigned = isTurnStart && pres.state === "finished" && Boolean(payload.lastUserInput) && inputHash !== pres.last_user_input_hash;

    if (pres.state === "finished" && !userReassigned) {
      process.stdout.write("{}\n");
      return;
    }

    if (isTurnStart) {
      const origin = buildAntigravityOrigin(payload, pres.origin);
      store.writePresence(fleetHome, convId, {
        state: "active",
        fully_idle: false,
        turn_needs_watch: false,
        workspace: primaryWs || pres.workspace,
        origin,
        ...(inputHash !== pres.last_user_input_hash ? { last_user_input_hash: inputHash } : {}),
      });
    }

    // Active-turn continuous board inbox: fast-path via warm Zig `pi-busd` `inbox_pull`,
    // seamlessly falling back to <0.2ms statSync disk WAL if bus is not running.
    const bFile = boardCore.getBoardFilePath(fleetHome, pres.board_id);
    const cursorKey = `${pres.board_id}--${handle}--${convId}`;
    let pulledEntries = null;
    let pullStartOff = 0;
    let pullNextOff = 0;

    if (busClient) {
      try {
        const br = await busClient.busRequest(
          fleetHome,
          { type: "inbox_pull", board_id: pres.board_id, cursor_key: cursorKey },
          { autoStart: false, timeoutMs: 180 },
        );
        if (br && br.ok && br.response && Array.isArray(br.response.entries)) {
          pulledEntries = br.response.entries;
          pullStartOff = typeof br.response.start_offset === "number" ? br.response.start_offset : 0;
          pullNextOff = typeof br.response.next_offset === "number" ? br.response.next_offset : 0;
        }
      } catch {
        pulledEntries = null;
      }
    }

    if (pulledEntries === null && existsSync(bFile)) {
      let size = 0;
      try { size = statSync(bFile).size; } catch { size = 0; }
      const saved = store.readBoardCursor(fleetHome, cursorKey);
      if (!saved) {
        store.writeBoardCursorMonotonic(fleetHome, cursorKey, size, size);
      } else if (size > saved.offset || saved.offset > size) {
        pullStartOff = saved.offset > size ? 0 : saved.offset;
        const range = boardCore.readBoardRange(bFile, pullStartOff);
        pullNextOff = range.nextOffset;
        store.writeBoardCursorMonotonic(fleetHome, cursorKey, range.nextOffset, size);
        pulledEntries = range.entries;
      }
    }

    if (Array.isArray(pulledEntries) && pulledEntries.length > 0) {
      const filtered = boardCore.filterBoardEntries(pulledEntries, {
        mentions: [handle],
        includeAll: true,
        excludeSilent: true,
        excludeSender: handle,
        limit: 16,
      });
      const actionable = filtered.entries.filter((e) => e.kind !== "brief" && e.kind !== "result");
      if (actionable.length > 0) {
        const allPresence = store.listPresence(fleetHome, 32);
        const originByHandle = new Map();
        for (const p of allPresence) {
          const hKey = String(p.handle || "").toLowerCase();
          if (hKey && p.origin && p.origin.deep_link && !originByHandle.has(hKey)) {
            originByHandle.set(hKey, p.origin);
          }
        }
        const linkedSenders = [...new Set(actionable.map((e) => String(e.sender || "").trim()).filter(Boolean))]
          .map((s) => {
            const o = originByHandle.get(s.toLowerCase());
            return o && o.deep_link ? `[@${s}](${o.deep_link})` : `\`@${s}\``;
          })
          .join(", ");
        const compactLines = actionable.map((e) => boardCore.formatBoardEntryCompact(e)).join("\n");
        const header = userReassigned
          ? `[pi-swarm] Re-registered as active on board "${pres.board_id}" (handle: @${handle}). ${actionable.length} unread @${handle}/@all post(s) (offset ${pullStartOff}..${pullNextOff}):`
          : `<board_inbox board="${pres.board_id}" handle="@${handle}" next_offset="${pullNextOff}">`;
        const msg = userReassigned
          ? `${header}\n${compactLines}`
          : `${header}\n${compactLines}\n</board_inbox>`;
        const userMd = userReassigned
          ? `**Pi Swarm:** Re-registered on \`${pres.board_id}\` as \`@${handle}\` — synced ${actionable.length} queued update(s) from ${linkedSenders || "board"}.`
          : `**Pi Swarm synced (\`${pres.board_id}\`):** ${actionable.length} board update(s) from ${linkedSenders || "board"} into this turn.`;
        process.stdout.write(`${JSON.stringify({
          injectSteps: [{ systemMessage: { systemMessage: msg, metadata: { user_markdown: userMd } } }],
        })}\n`);
        return;
      }
    }
    process.stdout.write("{}\n");
    return;
  }

  // ── 2. PostToolUse (call_mcp_tool on pi-orchestrator_pi) ───────────────────
  if (ev === "PostToolUse") {
    const tc = payload.toolCall || {};
    const args = tc.args || {};
    if (args.ServerName === "pi-orchestrator_pi" && convId) {
      const tn = String(args.ToolName || "");
      const ta = args.Arguments || {};
      if (tn === "pi_spawn" || tn === "pi_board_post" || tn === "pi_resume") {
        const pres = store.readPresence(fleetHome, convId);
        const boardId = deriveSlug(ta.cwd || primaryWs || (pres && pres.workspace), ta.board_id || (pres && pres.board_id));
        const sender = tn === "pi_board_post" && typeof ta.sender === "string" && ta.sender.trim()
          ? ta.sender.trim().toLowerCase()
          : (tn === "pi_spawn" && typeof ta.owner === "string" && ta.owner.trim()
            ? ta.owner.trim().toLowerCase()
            : (pres && pres.handle) || "coordinator");
        const launchedWork = tn === "pi_spawn" || tn === "pi_resume";
        store.writePresence(fleetHome, convId, {
          board_id: boardId,
          handle: sender,
          workspace: ta.cwd || primaryWs || (pres && pres.workspace),
          state: "active",
          fully_idle: false,
          origin: buildAntigravityOrigin(payload, pres && pres.origin),
          ...(launchedWork ? { turn_needs_watch: true } : {}),
          last_tool_step: Number.isInteger(payload.stepIdx) ? payload.stepIdx : undefined,
        });
      }
    }
    process.stdout.write("{}\n");
    return;
  }

  // ── 3. Stop ────────────────────────────────────────────────────────────────
  if (ev === "Stop") {
    if (!convId) {
      process.stdout.write('{"decision":"allow"}\n');
      return;
    }
    const pres = store.readPresence(fleetHome, convId);
    if (!pres || !pres.board_id) {
      process.stdout.write('{"decision":"allow"}\n');
      return;
    }
    if (payload.fullyIdle === true) {
      // Only nudge if this turn spawned Pi workers (`turn_needs_watch`) and forgot to arm pi-watch.
      const watcherAlive = Number.isInteger(pres.watcher_pid) && pres.watcher_pid > 0 && store.isPidAlive(pres.watcher_pid);
      if (
        !watcherAlive
        && pres.state === "active"
        && pres.turn_needs_watch === true
        && payload.terminationReason === "NO_TOOL_CALL"
        && !payload.continuationActive
      ) {
        const reason =
          `You spawned Pi worker(s) on board "${pres.board_id}" without arming a watcher. ` +
          `Launch \`pi-watch\` (WaitMsBeforeAsync: 500) before ending your turn so you wake cleanly once the wave settles.`;
        store.writePresence(fleetHome, convId, { state: "waiting_bg", fully_idle: false, turn_needs_watch: false });
        process.stdout.write(`${JSON.stringify({ decision: "continue", reason })}\n`);
        return;
      }
      store.writePresence(fleetHome, convId, {
        state: "finished",
        fully_idle: true,
        turn_needs_watch: false,
        watcher_pid: 0,
      });
      process.stdout.write('{"decision":"allow"}\n');
      return;
    }
    // Background task(s) are still running (`fullyIdle === false`).
    // Never nag on ordinary shell builds/tests/launches — Antigravity wakes automatically when they
    // finish and PreInvocation delivers unread board messages seamlessly. Only nudge if this turn
    // spawned Pi workers (`pi_spawn`/`pi_resume`) without an active pi-watch watcher.
    const watcherAlive = Number.isInteger(pres.watcher_pid) && pres.watcher_pid > 0 && store.isPidAlive(pres.watcher_pid);
    if (
      !watcherAlive
      && pres.state === "active"
      && pres.turn_needs_watch === true
      && payload.terminationReason === "NO_TOOL_CALL"
      && !payload.continuationActive
    ) {
      const reason =
        `You spawned Pi worker(s) on board "${pres.board_id}" without an active pi-watch watcher. ` +
        `Launch \`pi-watch\` (WaitMsBeforeAsync: 500) before ending your turn so you wake when the wave settles.`;
      store.writePresence(fleetHome, convId, { state: "waiting_bg", fully_idle: false, turn_needs_watch: false });
      process.stdout.write(`${JSON.stringify({ decision: "continue", reason })}\n`);
      return;
    }
    store.writePresence(fleetHome, convId, { state: "waiting_bg", fully_idle: false, turn_needs_watch: false });
    process.stdout.write('{"decision":"allow"}\n');
    return;
  }

  process.stdout.write("{}\n");
}

main()
  .then(() => process.exit(0))
  .catch(() => {
    try { process.stdout.write("{}\n"); } catch { /* ignore */ }
    process.exit(0);
  });
