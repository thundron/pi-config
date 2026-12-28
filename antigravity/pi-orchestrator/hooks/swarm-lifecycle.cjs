#!/usr/bin/env node
"use strict";

// Antigravity lifecycle hook for Pi Swarm Studio & multi-session councils:
//  - PreInvocation (invocationNum === 0):
//      1. Persists workspacePaths[0] -> ~/.pi/fleet/active-workspace.json so Pi Swarm UI
//         always defaults to the currently focused Antigravity project.
//      2. If this conversation previously finished a council/swarm task (`state === "finished"`)
//         and the user just re-assigned it (`lastUserInput` changed), automatically flips it
//         back to `state: "active"` and surfaces any unread @<handle>/@all board messages.
//  - PostToolUse (call_mcp_tool):
//      Automatically registers/refreshes active swarm board presence when calling Pi MCP tools.
//  - Stop:
//      1. If `fullyIdle === true`, marks presence `state: "finished"` so `@all` never wakes
//         completed sessions.
//      2. If `fullyIdle === false` (parked on background builds/GPU/SSH/workers) AND registered
//         on a board with NO live `pi-watch.cjs` watcher AND `!continuationActive`, nudges ONCE
//         with `decision: "continue"` to arm `pi-watch.cjs` so council alerts wake the session.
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
  const fleetHome = store.getFleetHome();
  const ev = String(payload.hookEventName || "");
  const convId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
  const workspaces = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const primaryWs = typeof workspaces[0] === "string" && workspaces[0].trim()
    ? workspaces[0].trim()
    : (typeof payload.cwd === "string" ? payload.cwd.trim() : "");

  // ── 1. PreInvocation ───────────────────────────────────────────────────────
  if (ev === "PreInvocation") {
    // Fast path: mid-turn model invocations do zero disk work.
    if (payload.invocationNum !== 0) {
      process.stdout.write("{}\n");
      return;
    }
    if (primaryWs) store.writeActiveWorkspace(fleetHome, primaryWs, convId);
    if (!convId) {
      process.stdout.write("{}\n");
      return;
    }
    const pres = store.readPresence(fleetHome, convId);
    const inputHash = hashText(payload.lastUserInput || "");
    if (!pres || !pres.board_id) {
      process.stdout.write("{}\n");
      return;
    }
    const origin = buildAntigravityOrigin(payload, pres.origin);
    const userReassigned = pres.state === "finished" && Boolean(payload.lastUserInput) && inputHash !== pres.last_user_input_hash;
    if (userReassigned) {
      const handle = (pres.handle || "coordinator").toLowerCase();
      store.writePresence(fleetHome, convId, {
        state: "active",
        fully_idle: false,
        turn_needs_watch: false,
        workspace: primaryWs || pres.workspace,
        last_user_input_hash: inputHash,
        origin,
      });
      // Check for unread board posts addressed to this handle or @all since its saved cursor
      const bFile = boardCore.getBoardFilePath(fleetHome, pres.board_id);
      const cursorKey = `${pres.board_id}--${handle}--${convId}`;
      const saved = store.readBoardCursor(fleetHome, cursorKey);
      if (saved && existsSync(bFile)) {
        const size = statSync(bFile).size;
        const startOff = saved.offset > size ? 0 : saved.offset;
        const range = boardCore.readBoardRange(bFile, startOff);
        const filtered = boardCore.filterBoardEntries(range.entries, {
          mentions: [handle],
          includeAll: true,
          excludeSilent: true,
          excludeSender: handle,
          limit: 16,
        });
        if (filtered.entries.length > 0) {
          const allPresence = store.listPresence(fleetHome, 32);
          const originByHandle = new Map();
          for (const p of allPresence) {
            const hKey = String(p.handle || "").toLowerCase();
            if (hKey && p.origin && p.origin.deep_link && !originByHandle.has(hKey)) {
              originByHandle.set(hKey, p.origin);
            }
          }
          const linkedSenders = [...new Set(filtered.entries.map((e) => String(e.sender || "").trim()).filter(Boolean))]
            .map((s) => {
              const o = originByHandle.get(s.toLowerCase());
              return o && o.deep_link ? `[@${s}](${o.deep_link})` : `\`@${s}\``;
            })
            .join(", ");
          const msg = `[pi-swarm] Re-registered as active on board "${pres.board_id}" (handle: @${handle}). ${filtered.entries.length} unread @${handle}/@all post(s) arrived while idle (since offset ${startOff}) — call pi_board_read(board_id="${pres.board_id}", since_offset=${startOff}) if relevant.`;
          const userMd = `**Pi Swarm:** Re-registered on \`${pres.board_id}\` as \`@${handle}\` — ${filtered.entries.length} unread post(s) from ${linkedSenders || "board"}.`;
          process.stdout.write(`${JSON.stringify({
            injectSteps: [{ systemMessage: { systemMessage: msg, metadata: { user_markdown: userMd } } }],
          })}\n`);
          return;
        }
      }
    } else if (pres.state !== "finished") {
      store.writePresence(fleetHome, convId, {
        turn_needs_watch: false,
        workspace: primaryWs || pres.workspace,
        origin,
        ...(inputHash !== pres.last_user_input_hash ? { last_user_input_hash: inputHash } : {}),
      });
    }
    process.stdout.write("{}\n");
    return;
  }

  // ── 2. PostToolUse (call_mcp_tool on pi-orchestrator_pi | run_command) ─────
  if (ev === "PostToolUse") {
    const tc = payload.toolCall || {};
    const toolName = String(tc.name || "");
    const args = tc.args || {};
    if (convId && toolName === "run_command") {
      const pres = store.readPresence(fleetHome, convId);
      if (pres && pres.board_id) {
        const cmd = String(args.CommandLine || args.commandLine || "");
        const isDaemon = Boolean(args.IsDaemon || args.isDaemon);
        if (!isDaemon && !cmd.includes("pi-watch.cjs")) {
          store.writePresence(fleetHome, convId, { state: "active", turn_needs_watch: true });
        }
      }
      process.stdout.write("{}\n");
      return;
    }
    if (args.ServerName === "pi-orchestrator_pi" && convId) {
      const tn = String(args.ToolName || "");
      const ta = args.Arguments || {};
      if (tn === "pi_spawn" || tn === "pi_board_post" || tn === "pi_board_read" || tn === "pi_resume") {
        const pres = store.readPresence(fleetHome, convId);
        const boardId = deriveSlug(ta.cwd || primaryWs || (pres && pres.workspace), ta.board_id || (pres && pres.board_id));
        const sender = tn === "pi_board_post" && typeof ta.sender === "string" && ta.sender.trim()
          ? ta.sender.trim().toLowerCase()
          : (pres && pres.handle) || "coordinator";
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
    // Only nudge if this turn launched non-daemon work (pi_spawn / pi_resume / non-daemon run_command)
    // and no live pi-watch.cjs watcher is armed — so long-lived dev-server daemons never cause repeat nags!
    const watcherAlive = Number.isInteger(pres.watcher_pid) && pres.watcher_pid > 0 && store.isPidAlive(pres.watcher_pid);
    if (
      !watcherAlive
      && pres.state === "active"
      && pres.turn_needs_watch === true
      && payload.terminationReason === "NO_TOOL_CALL"
      && !payload.continuationActive
    ) {
      const handle = pres.handle || "coordinator";
      const reason =
        `You are parking with background task(s) still running while active on board "${pres.board_id}" without an active pi-watch.cjs board watcher. ` +
        `Launch \`node "$env:USERPROFILE\\.local\\bin\\pi-watch.cjs" --board ${pres.board_id} --self ${handle}\` (WaitMsBeforeAsync: 500) before ending your turn so @${handle}/@all alerts wake you immediately (or ignore if intentionally not listening).`;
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
