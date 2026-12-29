#!/usr/bin/env node
"use strict";

// Zero-dependency stdio MCP server exposing Pi's guardian-enforced subagent
// runtime, Bayesian IRT router, lock-free byte-offset shared swarm board,
// warm --session continuation, and opt-in live --mode rpc persistent workers
// to Antigravity (and any other MCP host).
//
// Protocol framing: newline-delimited JSON-RPC 2.0 on stdin/stdout (identical
// to @modelcontextprotocol/sdk StdioServerTransport). Diagnostics go strictly
// to stderr so stdout never corrupts MCP framing.

const { execFile, spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} = require("node:fs");
const { homedir } = require("node:os");
const { dirname, extname, isAbsolute, join, relative, resolve } = require("node:path");
const { fileURLToPath } = require("node:url");
const {
  checkBoardStyleHint,
  computeActiveLocks,
  formatBoardEntryCompact,
  getBoardFilePath,
  readBoardRange,
} = require("./pi-board-core.cjs");
const {
  busRequest,
  connectOrStart: connectOrStartBus,
  readBusMeta,
} = require("./pi-bus-client.cjs");
const { collectRemoteGitSummary } = require("./pi-remote-ssh.cjs");
const {
  compressStaleFleetFiles,
  ensureSessionDecompressed,
  ensureSwarmRecord: ensureSwarmRecordOnDisk,
  findDiskRunsForAgent,
  getAgentDir,
  getFleetHome,
  listDiskBoards,
  listDiskRuns,
  listLiveWorkersFromDisk,
  listPresence,
  readActiveWorkspace,
  readBoardCursor,
  readJsonSafe,
  readPresence,
  readSwarmMembers: readSwarmMembersOnDisk,
  readSwarmPlan: readSwarmPlanOnDisk,
  readTailFileBounded,
  readUiPrefs,
  readWorkerEventsRange,
  resolveHostSessionEnv,
  sendWorkerIpcCommand,
  upsertSwarmMember: upsertSwarmMemberOnDisk,
  upsertSwarmPlan: upsertSwarmPlanOnDisk,
  writeBoardCursorMonotonic,
  writePresence,
  writeUiPrefs,
} = require("./pi-fleet-store.cjs");
const {
  DEFAULT_BOARD_READ_LIMIT,
  MAX_BOARD_READ_LIMIT,
  MAX_CONCURRENT_AGENTS,
  MAX_CONTEXT_FILE_BYTES,
  MAX_CONTEXT_SOURCE_BYTES,
  MAX_JSONRPC_LINE_BYTES,
  MAX_RESULT_CHARS,
  MAX_TOTAL_CONTEXT_BYTES,
  MAX_UI_BOARD_READ_LIMIT,
  UI_RESOURCE_MIME,
  UI_RESOURCE_URI,
  buildRpcSendCommand,
  buildSubagentCliArgsFromSpawn,
  deriveSwarmSlug,
  evaluateBoardAutoWake,
  extractBoardMentions,
  extractImagePathsFromText,
  extractTaskTitle,
  filterBoardEntries,
  formatContextSlice,
  hasBinaryNulByte,
  negotiateProtocolVersion,
  parseJsonRpcLine,
  truncateResultText,
  validateAllowWriteOverlap,
  validateBoardPostArgs,
  validateBoardReadArgs,
  validatePiResumeArgs,
  validatePiSendInputArgs,
  validatePiSpawnArgs,
  validatePiWaitArgs,
  validateSafeIdentifier,
  validateUiActionArgs,
  validateUiBoardTailArgs,
} = require("./pi-mcp-policy.cjs");
const { loadModelRouting } = require("./pi-subagent.cjs");
const { routeTask } = require("./pi-router.cjs");
const { formatSubagentModelsTable } = require("./pi-subagent-policy.cjs");

const SERVER_NAME = "pi-orchestrator";
const SERVER_VERSION = "1.12.0";
const MAX_DIFF_PATCH_CHARS = 48_000;
const MAX_IMAGE_PREVIEW_BYTES = 512 * 1024;
const CONTEXT_CHUNK_BYTES = 64 * 1024;
const MAX_EVENT_RING = 20;
const MAX_STDOUT_BUFFER_BYTES = MAX_JSONRPC_LINE_BYTES;
const GIT_DIFF_TIMEOUT_MS = 5_000;
const RPC_ACK_TIMEOUT_MS = 30_000;
const BOARD_POLL_FALLBACK_MS = 500;
const GLOB_META_RE = /[*?[]/;

function killPidTreeAsync(pid) {
  return new Promise((resolveKill) => {
    if (!Number.isInteger(pid) || pid <= 0) {
      resolveKill();
      return;
    }
    if (process.platform === "win32") {
      execFile(
        "taskkill",
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 5_000 },
        () => resolveKill(),
      );
      return;
    }
    try { process.kill(-pid, "SIGTERM"); resolveKill(); return; } catch { /* fall through */ }
    try { process.kill(pid, "SIGTERM"); } catch { /* already exited */ }
    resolveKill();
  });
}

function killProcessTreeAsync(child) {
  return new Promise((resolveKill) => {
    if (!child || !child.pid || child.exitCode !== null) {
      resolveKill();
      return;
    }
    if (process.platform === "win32") {
      execFile(
        "taskkill",
        ["/PID", String(child.pid), "/T", "/F"],
        { windowsHide: true, timeout: 5_000 },
        (err) => {
          if (err) {
            try {
              child.kill("SIGTERM");
            } catch {
              /* already exited */
            }
          }
          resolveKill();
        },
      );
      return;
    }
    try {
      process.kill(-child.pid, "SIGTERM");
      resolveKill();
      return;
    } catch {
      /* fall through */
    }
    try {
      child.kill("SIGTERM");
    } catch {
      /* already exited */
    }
    resolveKill();
  });
}

function execGitAsync(args, cwd) {
  return new Promise((resolveGit) => {
    execFile(
      "git",
      args,
      {
        cwd,
        encoding: "utf8",
        timeout: GIT_DIFF_TIMEOUT_MS,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
      (err, stdout) => {
        if (err) resolveGit(null);
        else resolveGit(stdout || "");
      },
    );
  });
}

function resolveUiAppHtmlPath(customPath) {
  const candidates = [
    customPath || null,
    process.env.PI_ORCHESTRATOR_APP_HTML || null,
    join(homedir(), ".gemini", "config", "plugins", "pi-orchestrator", "dist", "app.html"),
    resolve(__dirname, "..", "antigravity", "pi-orchestrator", "dist", "app.html"),
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function loadImageArtifacts(paths, maxCount = 4) {
  const out = [];
  for (const rawPath of paths) {
    if (out.length >= maxCount) break;
    if (!existsSync(rawPath)) continue;
    try {
      const st = statSync(rawPath);
      if (!st.isFile() || st.size === 0 || st.size > MAX_IMAGE_PREVIEW_BYTES) continue;
      const ext = extname(rawPath).toLowerCase();
      const mime = ext === ".png" ? "image/png" : (ext === ".webp" ? "image/webp" : "image/jpeg");
      const dataUrl = `data:${mime};base64,${readFileSync(rawPath).toString("base64")}`;
      out.push({ path: rawPath, bytes: st.size, dataUrl });
    } catch {
      /* ignore unreadable image */
    }
  }
  return out;
}

async function collectScopedGitSummary(rec, includePatch = false) {
  // Skip git diff attribution when a worker never executed a single turn or tool (e.g., auth_error / immediate spawn error).
  if ((rec.turns || 0) === 0 && (rec.toolCalls || 0) === 0 && rec.status !== "running" && rec.status !== "idle") {
    return undefined;
  }
  if (rec.host) {
    return collectRemoteGitSummary({
      host: rec.host,
      remoteCwd: rec.remoteCwd || rec.cwd,
      allowWrite: rec.allowWrite,
      includePatch: Boolean(includePatch || rec.returnPatch),
      maxPatchChars: MAX_DIFF_PATCH_CHARS,
    });
  }
  const targetCwd = rec.worktree || rec.cwd;
  if (!targetCwd || !existsSync(targetCwd)) return undefined;

  const isIsolatedWorktree = Boolean(rec.worktree);
  const concreteScopes = [];
  if (!isIsolatedWorktree && Array.isArray(rec.allowWrite) && rec.allowWrite.length > 0) {
    for (const p of rec.allowWrite) {
      if (!GLOB_META_RE.test(p)) concreteScopes.push(p);
    }
    // If allow_write only had globs in a shared tree, avoid mixing unrelated workers' diffs.
    if (concreteScopes.length === 0) return undefined;
  } else if (!isIsolatedWorktree && rec.role !== "worker") {
    return undefined;
  }

  const pathArgs = concreteScopes.length > 0 ? ["--", ...concreteScopes] : [];
  const tasks = [
    execGitAsync(["diff", "--stat", "HEAD", ...pathArgs], targetCwd),
    execGitAsync(["status", "--porcelain", ...pathArgs], targetCwd),
  ];
  if (includePatch) {
    tasks.push(execGitAsync(["diff", "HEAD", ...pathArgs], targetCwd));
  }
  const [statOut, statusOut, patchOut] = await Promise.all(tasks);
  if (statOut === null && statusOut === null) return undefined;

  const filesChanged = [];
  if (statusOut) {
    for (const raw of statusOut.split(/\r?\n/)) {
      if (raw.length < 4) continue;
      filesChanged.push(raw.slice(3).trim());
    }
  }
  const patchText = typeof patchOut === "string" && patchOut.trim()
    ? (patchOut.length > MAX_DIFF_PATCH_CHARS ? `${patchOut.slice(0, MAX_DIFF_PATCH_CHARS)}\n... [diff truncated]` : patchOut)
    : undefined;
  return {
    cwd: targetCwd,
    scoped_paths: concreteScopes.length > 0 ? concreteScopes : undefined,
    files_changed: filesChanged,
    diff_stat: (statOut || "").trim() || undefined,
    ...(includePatch && patchText ? { diff_patch: patchText } : {}),
  };
}

function readContextSliceBounded(absPath, startLine, endLine, maxOutputBytes) {
  let fd;
  try {
    fd = openSync(absPath, "r");
    const chunkBuf = Buffer.allocUnsafe(CONTEXT_CHUNK_BYTES);
    let totalScanned = 0;
    let firstChunk = true;
    let pending = "";
    let lineNo = 0;
    const from = startLine !== undefined ? startLine : 1;
    const to = endLine !== undefined ? endLine : Number.MAX_SAFE_INTEGER;
    const keptLines = [];
    let keptBytes = 0;
    let truncated = false;

    while (totalScanned < MAX_CONTEXT_SOURCE_BYTES) {
      const toRead = Math.min(CONTEXT_CHUNK_BYTES, MAX_CONTEXT_SOURCE_BYTES - totalScanned);
      const n = readSync(fd, chunkBuf, 0, toRead, null);
      if (n <= 0) break;
      const slice = chunkBuf.subarray(0, n);
      if (firstChunk) {
        firstChunk = false;
        if (hasBinaryNulByte(slice)) {
          return { ok: false, error: `binary file rejected (contains NUL byte): ${absPath}` };
        }
      }
      totalScanned += n;
      pending += slice.toString("utf8");

      let nl = pending.indexOf("\n");
      while (nl !== -1) {
        lineNo += 1;
        let line = pending.slice(0, nl);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        pending = pending.slice(nl + 1);
        if (lineNo >= from && lineNo <= to) {
          const numbered = `${lineNo}: ${line}`;
          const addBytes = Buffer.byteLength(numbered, "utf8") + (keptLines.length > 0 ? 1 : 0);
          if (keptBytes + addBytes > maxOutputBytes) {
            truncated = true;
            return {
              ok: true,
              text: keptLines.join("\n"),
              from,
              to: Math.min(lineNo - 1, to),
              truncated,
            };
          }
          keptLines.push(numbered);
          keptBytes += addBytes;
        }
        if (lineNo >= to) {
          return { ok: true, text: keptLines.join("\n"), from, to: lineNo, truncated };
        }
        nl = pending.indexOf("\n");
      }
    }

    if (pending.length > 0) {
      lineNo += 1;
      let line = pending;
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (lineNo >= from && lineNo <= to) {
        const numbered = `${lineNo}: ${line}`;
        const addBytes = Buffer.byteLength(numbered, "utf8") + (keptLines.length > 0 ? 1 : 0);
        if (keptBytes + addBytes <= maxOutputBytes) {
          keptLines.push(numbered);
        } else {
          truncated = true;
        }
      }
    }

    if (totalScanned >= MAX_CONTEXT_SOURCE_BYTES && lineNo < to) {
      truncated = true;
    }

    return {
      ok: true,
      text: keptLines.join("\n"),
      from,
      to: Math.min(lineNo, to),
      truncated,
    };
  } catch (err) {
    return { ok: false, error: `failed reading context_file ${absPath}: ${err.message}` };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function buildInstructionWithContextPack(baseInstruction, contextFiles, baseCwd) {
  if (!contextFiles || contextFiles.length === 0) {
    return { ok: true, instruction: baseInstruction, attachedFiles: [] };
  }
  const sections = [];
  const attachedFiles = [];
  let totalBytes = 0;

  for (const item of contextFiles) {
    const absPath = isAbsolute(item.path) ? resolve(item.path) : resolve(baseCwd, item.path);
    if (!existsSync(absPath)) {
      return { ok: false, error: `context_files entry does not exist: ${item.path}` };
    }
    let st;
    try {
      st = statSync(absPath);
    } catch (err) {
      return { ok: false, error: `cannot stat context_file ${item.path}: ${err.message}` };
    }
    if (!st.isFile()) {
      return { ok: false, error: `context_files entry is not a regular file: ${item.path}` };
    }
    const remaining = MAX_TOTAL_CONTEXT_BYTES - totalBytes;
    if (remaining <= 0) {
      return {
        ok: false,
        error: `context_files total size exceeds ${MAX_TOTAL_CONTEXT_BYTES} bytes limit`,
      };
    }
    const maxForFile = Math.min(MAX_CONTEXT_FILE_BYTES, remaining);
    const sliced = readContextSliceBounded(absPath, item.startLine, item.endLine, maxForFile);
    if (!sliced.ok) return sliced;

    const rel = relative(baseCwd, absPath);
    const label = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.replace(/\\/g, "/") : absPath;
    const suffix = sliced.truncated ? "\n... [truncated]" : "";
    const formatted = `<context_file path="${label}" lines="${sliced.from}-${sliced.to}">\n${sliced.text}${suffix}\n</context_file>`;
    totalBytes += Buffer.byteLength(formatted, "utf8");
    sections.push(formatted);
    attachedFiles.push(label);
  }

  const combined = [
    "<context_pack>",
    "Pre-loaded reference slices from the coordinator (avoid re-reading these ranges unless needed):",
    ...sections,
    "</context_pack>",
    "",
    baseInstruction,
  ].join("\n");
  return { ok: true, instruction: combined, attachedFiles };
}

const TOOL_DEFINITIONS = [
  {
    name: "pi_spawn",
    description:
      "Spawn a non-blocking, guardian-enforced Pi subagent (external Codex/Anthropic quota with Bayesian IRT routing, role enforcement, Windows-aware allow_write overlap guard, optional deny_commands, warm session persistence, shared swarm board, or opt-in persistent --mode rpc bidirectional worker).",
    inputSchema: {
      type: "object",
      required: ["instruction"],
      properties: {
        instruction: { type: "string", description: "Clear task brief including owned files, invariants, and done criteria." },
        id: { type: "string", description: "Optional short label (1-64 chars: A-Za-z0-9._-)." },
        role: { type: "string", enum: ["explorer", "worker", "awaiter"], description: "explorer (read-only), worker (edit/write/bash), or awaiter (read/bash)." },
        cwd: { type: "string", description: "Working directory (defaults to MCP server cwd)." },
        host: { type: "string", description: 'Optional SSH host alias (e.g. "annaclara") to run the Pi RPC worker remotely over ssh -o BatchMode=yes with an automatic -R board relay tunnel.' },
        remote_cwd: { type: "string", description: "Working directory on the remote SSH host (requires host; e.g. C:\\Users\\annac\\development\\Victory)." },
        sync_head: { type: "boolean", description: "When host is set, stream local git HEAD via git bundle over SSH into remote_cwd before starting the worker." },
        sync_dirty: { type: "boolean", description: "When host and sync_head are set, also apply the coordinator's local uncommitted diff to remote_cwd." },
        return_patch: { type: "boolean", description: "When host is set, collect git.diff_stat and git.patch over SSH in pi_result on settlement (defaults to true for remote workers)." },
        resource_lock: { type: "string", description: 'Optional shared resource lock name (e.g. "gpu" or "annaclara-gpu") auto-claimed on spawn and auto-released on settlement.' },
        model: { type: "string", description: 'Model spec ("auto", "gpt-6.2-sol:medium", "anthropic/claude-opus-5-5:high", etc.; default: "auto").' },
        provider: { type: "string", description: "Optional provider override (e.g. openai-codex, anthropic)." },
        thinking: { type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
        allow_write: { type: "array", items: { type: "string" }, description: "Guardian write allowlist (files/dirs/globs). Overlap with other active workers in the same tree is rejected." },
        deny_commands: { type: "array", items: { type: "string" }, description: 'Optional command prefixes forbidden inside this worker via guardian execpolicy (e.g. ["cargo", "rustc", "victory.exe"]).' },
        no_commit: { type: "boolean", description: "Forbid git commit inside the worker (recommended for coordinator-managed commits)." },
        persist_session: { type: "boolean", description: "Persist the worker's Pi session file so pi_resume can continue warmly (default: true)." },
        persistent: { type: "boolean", description: "Run as a live long-lived Pi --mode rpc worker supporting pi_send_input (steer/follow_up/prompt) and pi_close (default: false)." },
        worktree_root: { type: "string", description: "Optional root dir for an ephemeral git worktree." },
        parent_ref: { type: "string", description: "Git ref to branch ephemeral worktree from (default: HEAD)." },
        retain_worktree: { type: "boolean", description: "Keep ephemeral worktree after exit." },
        verify_cmd: { type: "string", description: "Optional verification command run after worker exit (enables verified cascades)." },
        timeout_ms: { type: "integer", description: "Optional soft idle-aware timeout in ms (1000..86400000). OMIT BY DEFAULT: built-in 5-min silence/stall watchdog catches truly hung workers while actively progressing workers run freely for as long as the task needs with zero artificial wall-clock ceiling." },
        max_turns: { type: "integer", description: "Optional runaway turn cap (1..100000). OMIT BY DEFAULT so complex tasks can finish without interruption; prefer max_error_streak + budget_usd to catch loops (guardian nudges wrap-up 2 turns before any explicit cap)." },
        max_error_streak: { type: "integer", description: "Consecutive tool-error circuit breaker (1..50)." },
        budget_usd: { type: "number", description: "Max USD cost budget (0.001..1000)." },
        skip_recon: { type: "boolean", description: "Skip router Channel-4 recon check when brief is already scoped." },
        fallback_on_abstain: { type: "boolean", description: "Run safest eligible arm instead of abstaining." },
        board_id: { type: "string", description: "Optional shared swarm board ID. Enables board_post/board_read and automatic turn_end @self/@all inbox push." },
        owner: { type: "string", description: 'Parent session handle that owns this worker (default: "coordinator" or PI_SWARM_HANDLE). Side sessions (e.g. "side-shader-100") pass their handle so briefs, progress, blockers, and [done] results address @<owner> instead of spamming @coordinator.' },
        thread: { type: "string", description: "Optional human-readable thread/workstream name for grouping workers in the Pi Swarm Overview & Hive graph." },
        context_files: {
          type: "array",
          description: "Optional pre-sliced files to inline into the worker prompt (chunk-read, binary-safe, max 12 files / 128 KiB).",
          items: {
            type: "object",
            required: ["path"],
            properties: {
              path: { type: "string" },
              start_line: { type: "integer", minimum: 1 },
              end_line: { type: "integer", minimum: 1 },
            },
          },
        },
      },
    },
  },
  {
    name: "pi_resume",
    description:
      "Continue a previously settled one-shot Pi worker warmly by reusing its persisted Pi session file (--session) with the same role, model, allow_write, deny_commands, and board_id.",
    inputSchema: {
      type: "object",
      required: ["agent_id", "instruction"],
      properties: {
        agent_id: { type: "string", description: "Previously spawned agent_id with a persisted session file." },
        instruction: { type: "string", description: "Follow-up task or revision brief." },
        board_id: { type: "string", description: "Optional board_id to disambiguate disk-persisted runs after MCP restart." },
        cwd: { type: "string", description: "Optional workspace path to disambiguate disk-persisted runs." },
        run_id: { type: "string", description: "Optional exact run_id to resume from disk." },
        timeout_ms: { type: "integer", description: "Optional soft idle-aware timeout in ms (omit by default — 5-min silence watchdog handles true hangs while active work runs freely)." },
        max_turns: { type: "integer", description: "Optional turn cap (omit by default; guardian nudges wrap-up 2 turns before any explicit cap)." },
        max_error_streak: { type: "integer" },
        budget_usd: { type: "number" },
        context_files: {
          type: "array",
          items: {
            type: "object",
            required: ["path"],
            properties: {
              path: { type: "string" },
              start_line: { type: "integer", minimum: 1 },
              end_line: { type: "integer", minimum: 1 },
            },
          },
        },
      },
    },
  },
  {
    name: "pi_send_input",
    description:
      "Send a live mid-flight steer, follow_up, or new prompt to ANY Pi worker (steers running workers mid-generation over RPC stdin, prompts idle persistent workers, or automatically revives dormant settled workers on their cached --session).",
    inputSchema: {
      type: "object",
      required: ["agent_id", "message"],
      properties: {
        agent_id: { type: "string" },
        message: { type: "string" },
        behavior: { type: "string", enum: ["steer", "follow_up", "prompt"], description: 'Delivery behavior when worker is streaming ("steer" default, "follow_up", or "prompt"). When idle or dormant, starts a new turn.' },
      },
    },
  },
  {
    name: "pi_close",
    description: 'Gracefully stop a running or idle Pi worker by sending close/EOF over stdin (flushes session/OAuth/bash children), or pass "all" to close all active workers.',
    inputSchema: {
      type: "object",
      required: ["agent_id"],
      properties: {
        agent_id: { type: "string" },
      },
    },
  },
  {
    name: "pi_wait",
    description:
      'Synchronous wait for one or more Pi subagents (max 120000 ms). IMPORTANT: prefer launching non-blocking `node ~/.local/bin/pi-watch.cjs --ids ... --mode any --board ...` via run_command(WaitMsBeforeAsync: 500) and ending your turn so regular conversation is NEVER blocked; use pi_wait only for brief <=10s checks.',
    inputSchema: {
      type: "object",
      properties: {
        agent_ids: { type: "array", items: { type: "string" }, description: "Specific agent IDs to wait for (omit to wait for all currently running agents)." },
        mode: { type: "string", enum: ["any", "all"], description: '"any" returns as soon as one target settles (default); "all" waits for every target.' },
        timeout_ms: { type: "integer", minimum: 100, maximum: 120000, description: "Max wait per call in ms (default 60000, max 120000)." },
        board_id: { type: "string", description: "Optional shared board ID to watch; wakes immediately when a worker posts @coordinator or @all." },
        board_since_offset: { type: "integer", minimum: 0, description: "Byte cursor for board_id wakeup (default: current board EOF when omitted, or explicit byte offset)." },
      },
    },
  },
  {
    name: "pi_status",
    description: "Inspect live status, telemetry (turns, tool_calls, cost_usd, last_tool, wall_ms), and recent events for one Pi subagent.",
    inputSchema: {
      type: "object",
      required: ["agent_id"],
      properties: {
        agent_id: { type: "string" },
        board_id: { type: "string", description: "Optional board_id to disambiguate disk-persisted runs after MCP restart." },
        cwd: { type: "string", description: "Optional workspace path to disambiguate disk-persisted runs." },
        run_id: { type: "string", description: "Optional exact run_id to inspect from disk." },
      },
    },
  },
  {
    name: "pi_list",
    description: "List all Pi subagents spawned in this MCP server session with their status, mode, role, model, turns, cost, and elapsed time.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: 'Optional filter (e.g. "running", "idle", "done", "error", "aborted").' },
      },
    },
  },
  {
    name: "pi_result",
    description: "Retrieve the bounded output, telemetry, session_file, and scoped async git diff --stat of a Pi subagent.",
    inputSchema: {
      type: "object",
      required: ["agent_id"],
      properties: {
        agent_id: { type: "string" },
        max_chars: { type: "integer", minimum: 256, maximum: 262144, description: "Optional max chars to return (default 65536)." },
        board_id: { type: "string", description: "Optional board_id to disambiguate disk-persisted runs after MCP restart." },
        cwd: { type: "string", description: "Optional workspace path to disambiguate disk-persisted runs." },
        run_id: { type: "string", description: "Optional exact run_id to retrieve from disk." },
      },
    },
  },
  {
    name: "pi_abort",
    description: 'Terminate a running Pi subagent asynchronously (or pass agent_id: "all" to terminate every running subagent cleanly).',
    inputSchema: {
      type: "object",
      required: ["agent_id"],
      properties: {
        agent_id: { type: "string" },
      },
    },
  },
  {
    name: "pi_board_post",
    description: "Lock-free O(1) append of a message to a shared swarm board readable by all participants sharing board_id. Write terse, space-separated telegraphic English (no greetings, no markdown headers, no snake_case word-gluing, no V-WIRE text prefixes) and put machine facts (sha, files, tests, metrics, lock) in 'facts'. Use kind='status' (or silent=true) for informational FYIs so parked watchers are not woken unnecessarily; use kind='blocker' for urgent interrupts. Owner/coordinator/user 'message' posts mentioning a dormant settled @worker automatically revive its cached --session (0 MiB idle RAM).",
    inputSchema: {
      type: "object",
      required: ["board_id", "message"],
      properties: {
        board_id: { type: "string" },
        sender: { type: "string", description: 'Sender handle (default: "coordinator").' },
        message: { type: "string", description: "Concise, space-separated telegraphic update (keep full English for user replies; omit greetings, headers, and protocol prefixes here)." },
        kind: { type: "string", enum: ["message", "status", "blocker", "handoff"], description: 'Message semantics: "message" (default), "status" (informational FYI, never wakes watchers), "blocker" (urgent interrupt), "handoff". Auto-inferred from [BLOCKED]/[HANDOFF]/lock tokens if omitted.' },
        silent: { type: "boolean", description: "If true, records the post on the board & UI without waking parked watchers or auto-waking dormant workers (automatically true when kind='status')." },
        facts: {
          type: "object",
          description: "Optional structured machine metadata rendered compactly for agents and as visual chips/lock state in UIs.",
          properties: {
            sha: { type: "string", description: "Short or full commit SHA." },
            tests: { type: "string", description: 'Concise test result (e.g. "1388/1388 pass").' },
            files: { type: "array", items: { type: "string" }, description: 'Relevant file[:line] references (max 16, e.g. ["alu.rs:3470"]).' },
            metrics: { type: "object", description: "Up to 16 scalar key-value metrics (string/number/boolean)." },
            lock: {
              type: "object",
              required: ["resource", "action"],
              properties: {
                resource: { type: "string", description: 'Shared resource ID (e.g. "gpu", "remote_9600").' },
                action: { type: "string", enum: ["claim", "release"] },
              },
            },
          },
        },
      },
    },
  },
  {
    name: "pi_board_read",
    description: "O(Δ) byte-offset read of a shared swarm board starting from since_offset (returns next_offset). Matches @all when filtering by mention. Pass format='compact' for token-efficient single-line wire output (saves ~40-60% read tokens).",
    inputSchema: {
      type: "object",
      required: ["board_id"],
      properties: {
        board_id: { type: "string" },
        since_offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: MAX_BOARD_READ_LIMIT, description: `Max entries (default ${DEFAULT_BOARD_READ_LIMIT}).` },
        mention: { type: "string" },
        format: { type: "string", enum: ["json", "compact"], description: 'Output format: "json" (default, full structured entries) or "compact" (dense space-separated one-line-per-entry wire text + structuredContent).' },
      },
    },
  },
  {
    name: "pi_route",
    description: "Preview Pi's Bayesian IRT model routing decision for a task brief without spawning a worker.",
    inputSchema: {
      type: "object",
      required: ["instruction"],
      properties: {
        instruction: { type: "string" },
        role: { type: "string", enum: ["explorer", "worker", "awaiter"] },
        cwd: { type: "string" },
        verify_cmd: { type: "string" },
        provider: { type: "string" },
        thinking: { type: "string" },
        budget_usd: { type: "number" },
        skip_recon: { type: "boolean" },
      },
    },
  },
  {
    name: "pi_models",
    description: "List available Pi models and task-routing tiers configured in pi-config.",
    inputSchema: {
      type: "object",
      properties: {
        filter: { type: "string", description: "Optional provider/model substring filter." },
      },
    },
  },
  {
    name: "pi_open_ui",
    title: "Pi Swarm",
    description:
      "ONLY call when the user explicitly asks to open or show the Pi Swarm UI (calling this tool steals side-pane focus; users can already open Pi Swarm anytime from the left sidebar or side-pane '+' menu).",
    inputSchema: {
      type: "object",
      properties: {
        board_id: { type: "string", description: "Optional shared board ID to focus initially." },
        cwd: { type: "string", description: "Optional workspace path to focus initially." },
        agent_id: { type: "string", description: "Optional worker agent_id to inspect initially." },
        title: { type: "string", description: "Optional human-readable swarm/sprint title for the Overview header." },
        goal: { type: "string", description: "Optional 1-2 line sprint goal shown in the Overview GOAL card." },
      },
    },
    _meta: {
      ui: { resourceUri: UI_RESOURCE_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Pi Swarm", hideFloatingComposer: true },
          { type: "global", title: "Pi Swarm" },
        ],
      },
    },
  },
  {
    name: "pi_ui_snapshot",
    title: "Pi Swarm snapshot",
    description: "App-only: fetch live session agents, recent disk runs, boards, ownership locks, and cost KPIs.",
    inputSchema: {
      type: "object",
      properties: {
        include_disk_runs: { type: "boolean" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "pi_ui_worker_detail",
    title: "Pi Swarm worker detail",
    description: "App-only: fetch incremental worker events.jsonl tail, stderr, result, instruction, scoped git diff patch, and image artifact previews.",
    inputSchema: {
      type: "object",
      required: ["agent_id"],
      properties: {
        agent_id: { type: "string" },
        run_id: { type: "string" },
        events_offset: { type: "integer", minimum: 0 },
        include_diff: { type: "boolean" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "pi_ui_board_tail",
    title: "Pi Swarm board tail",
    description: "App-only: incremental byte-offset tail of a shared board (UI limit up to 500 per page).",
    inputSchema: {
      type: "object",
      required: ["board_id"],
      properties: {
        board_id: { type: "string" },
        since_offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: MAX_UI_BOARD_READ_LIMIT },
        mention: { type: "string" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "pi_ui_action",
    title: "Pi Swarm control action",
    description: "App-only: execute a user control action from the Pi Swarm UI (board_post, send_input, resume, abort, abort_all, close, close_all, set_workspace).",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["board_post", "send_input", "resume", "abort", "abort_all", "close", "close_all", "set_workspace"] },
        agent_id: { type: "string" },
        board_id: { type: "string" },
        workspace: { type: "string" },
        sender: { type: "string" },
        message: { type: "string" },
        instruction: { type: "string" },
        behavior: { type: "string", enum: ["steer", "follow_up", "prompt"] },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
];

function createMcpDispatcher(options = {}) {
  const fleetHome = options.fleetHome || getFleetHome();
  const agentDir = options.agentDir || getAgentDir();
  const uiAppHtmlPath = options.uiAppHtmlPath || undefined;
  const spawnChildFn = options.spawnChildFn || defaultSpawnSubagentProcess;
  const useBus = options.enableBus === true || (options.enableBus !== false && spawnChildFn === defaultSpawnSubagentProcess);
  const sendClientRequest = typeof options.sendClientRequest === "function" ? options.sendClientRequest : null;
  if (useBus) {
    // Non-blocking warm-up so Zig `pi-busd` is already listening before first UI/board call.
    void connectOrStartBus(fleetHome, { autoStart: true }).then((s) => { if (s) s.destroy(); }).catch(() => {});
  }
  const watchedServerFiles = [
    __filename,
    join(__dirname, "pi-mcp-policy.cjs"),
    join(__dirname, "pi-board-core.cjs"),
    join(__dirname, "pi-fleet-store.cjs"),
  ];
  const loadedServerMtimes = new Map();
  for (const fp of watchedServerFiles) {
    try { loadedServerMtimes.set(fp, statSync(fp).mtimeMs); } catch { /* ignore */ }
  }
  function isServerStale() {
    for (const [fp, prevMs] of loadedServerMtimes.entries()) {
      try {
        if (statSync(fp).mtimeMs > prevMs + 1) return true;
      } catch { /* ignore */ }
    }
    return false;
  }
  const envMaxRaw = process.env.PI_MAX_CONCURRENT_AGENTS;
  const parsedEnvMax = envMaxRaw !== undefined && envMaxRaw.trim() !== "" ? Number(envMaxRaw) : NaN;
  const maxConcurrentAgents = Number.isInteger(options.maxConcurrentAgents) && options.maxConcurrentAgents >= 0
    ? options.maxConcurrentAgents
    : (Number.isInteger(parsedEnvMax) && parsedEnvMax >= 0 ? parsedEnvMax : MAX_CONCURRENT_AGENTS);
  const agents = new Map();
  const boardSeqCounters = new Map();
  const initState = options.initialSessionState && typeof options.initialSessionState === "object"
    ? options.initialSessionState
    : {};
  const swarmMeta = {
    title: typeof initState.swarmTitle === "string" ? initState.swarmTitle : "",
    goal: typeof initState.swarmGoal === "string" ? initState.swarmGoal : "",
  };
  let clientSupportsRoots = Boolean(initState.clientSupportsRoots);
  let mcpClientName = typeof initState.mcpClientName === "string" ? initState.mcpClientName : "";
  let hostWorkspaceRoots = Array.isArray(initState.hostWorkspaceRoots) ? [...initState.hostWorkspaceRoots] : [];
  let seqCounter = 0;

  function getMcpBoardCursorKey(boardId) {
    const env = resolveHostSessionEnv(process.env);
    const handle = env.handle || "coordinator";
    return env.sessionId ? `${boardId}--${handle}--${env.sessionId}` : `${boardId}--${handle}`;
  }

  function exportSessionState() {
    return {
      mcpClientName,
      clientSupportsRoots,
      hostWorkspaceRoots: [...hostWorkspaceRoots],
      swarmTitle: swarmMeta.title,
      swarmGoal: swarmMeta.goal,
    };
  }

  // Lazy bounded background compression of stale (>48h) mcp-sessions & dead-PID events.jsonl:
  // initial 15s pass + periodic 10-min idle sweep (15 files/tick) smoothly drains backlog at ~0% CPU.
  const runStaleCompressionPass = () => {
    const liveSessions = new Set();
    for (const r of agents.values()) {
      if ((r.status === "running" || r.status === "idle") && r.sessionFile) liveSessions.add(r.sessionFile);
    }
    try { compressStaleFleetFiles(fleetHome, liveSessions, 15); } catch { /* best-effort */ }
  };
  const gcTimer = setTimeout(runStaleCompressionPass, 15_000);
  gcTimer.unref?.();
  const gcInterval = setInterval(runStaleCompressionPass, 10 * 60_000);
  gcInterval.unref?.();

  function activeSlotSummary() {
    const now = Date.now();
    const out = [];
    for (const rec of agents.values()) {
      if (rec.status === "running" || rec.status === "idle") {
        out.push({
          agent_id: rec.id,
          board_id: rec.boardId || undefined,
          role: rec.role,
          status: rec.status,
          elapsed_s: Math.max(0, Math.round((now - rec.startedAt) / 1000)),
        });
      }
    }
    return out;
  }

  function parseRootUriToPath(uri) {
    if (typeof uri !== "string" || !uri.trim()) return "";
    const trimmed = uri.trim();
    if (trimmed.startsWith("file://")) {
      try {
        return fileURLToPath(trimmed);
      } catch {
        return "";
      }
    }
    return isAbsolute(trimmed) ? trimmed : "";
  }

  async function refreshHostRoots() {
    if (!clientSupportsRoots || !sendClientRequest) return;
    try {
      const res = await sendClientRequest("roots/list", {}, 2500);
      const rawRoots = Array.isArray(res && res.roots) ? res.roots : [];
      const paths = [];
      for (const r of rawRoots) {
        const p = parseRootUriToPath(r && r.uri);
        if (p && !paths.includes(p)) paths.push(p);
      }
      hostWorkspaceRoots = paths;
    } catch {
      /* host does not answer roots/list */
    }
  }

  // Bind shared per-workspace swarm store to fleetHome
  const ensureSwarmRecord = (swarmId, cwd) => ensureSwarmRecordOnDisk(fleetHome, swarmId, cwd);
  const readSwarmMembers = (swarmId) => readSwarmMembersOnDisk(fleetHome, swarmId);
  const upsertSwarmMember = (swarmId, rec) => upsertSwarmMemberOnDisk(fleetHome, swarmId, rec);
  const readSwarmPlan = (swarmId) => readSwarmPlanOnDisk(fleetHome, swarmId);
  const upsertSwarmPlan = (swarmId, patch) => upsertSwarmPlanOnDisk(fleetHome, swarmId, patch, swarmMeta);

  function nextBoardSeq(boardId, boardFile) {
    let cur = boardSeqCounters.get(boardId);
    if (cur === undefined) {
      cur = 0;
      if (existsSync(boardFile)) {
        const range = readBoardRange(boardFile, 0);
        for (const e of range.entries) {
          if (typeof e.seq === "number" && e.seq > cur) cur = e.seq;
          else cur += 1;
        }
      }
    }
    const next = cur + 1;
    boardSeqCounters.set(boardId, next);
    return next;
  }

  function appendBoardEntry(boardId, { sender, message, kind = "message", silent = false, facts = undefined }) {
    const boardFile = getBoardFilePath(fleetHome, boardId);
    mkdirSync(dirname(boardFile), { recursive: true });
    const seq = nextBoardSeq(boardId, boardFile);
    const isSilent = Boolean(silent || kind === "status");
    const entry = {
      id: `msg-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`,
      seq,
      ts: new Date().toISOString(),
      sender,
      kind,
      ...(isSilent ? { silent: true } : {}),
      ...(facts ? { facts } : {}),
      message,
      mentions: extractBoardMentions(message),
    };
    appendFileSync(boardFile, `${JSON.stringify(entry)}\n`, "utf8");
    let endOffset = 0;
    try { endOffset = statSync(boardFile).size; } catch { /* ignore */ }
    return { entry, boardFile, endOffset };
  }

  async function publishBoardEntryAsync(boardId, { sender, message, kind = "message", silent = false, facts = undefined }) {
    if (useBus) {
      const isSilent = Boolean(silent || kind === "status");
      const entry = {
        id: `msg-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`,
        ts: new Date().toISOString(),
        sender,
        kind,
        ...(isSilent ? { silent: true } : {}),
        ...(facts ? { facts } : {}),
        message,
        mentions: extractBoardMentions(message),
      };
      const res = await busRequest(fleetHome, { type: "publish", board_id: boardId, entry }, { timeoutMs: 800 });
      if (res.ok && res.response) {
        entry.seq = res.response.seq;
        boardSeqCounters.set(boardId, entry.seq);
        return {
          entry,
          boardFile: getBoardFilePath(fleetHome, boardId),
          endOffset: res.response.offset || 0,
          viaBus: true,
        };
      }
    }
    return appendBoardEntry(boardId, { sender, message, kind, silent, facts });
  }

  async function sendWorkerBusRpc(agentId, cmd, payload = undefined, timeoutMs = RPC_ACK_TIMEOUT_MS) {
    if (!useBus) return { ok: false, unavailable: true };
    const res = await busRequest(
      fleetHome,
      { type: "rpc_req", target: agentId, cmd, ...(payload !== undefined ? { payload } : {}) },
      { timeoutMs },
    );
    if (!res.ok) return { ok: false, error: res.error };
    const inner = res.response && res.response.response ? res.response.response : res.response;
    return { ok: true, response: inner };
  }

  function hasWorkerPostedSince(boardFile, agentId, ownerHandle, startOffset) {
    if (!boardFile || !existsSync(boardFile)) return false;
    const range = readBoardRange(boardFile, startOffset || 0);
    const me = String(agentId || "").toLowerCase();
    const ownerLow = String(ownerHandle || "coordinator").toLowerCase();
    for (const e of range.entries) {
      if (
        String(e.sender || "").toLowerCase() === me
        && Array.isArray(e.mentions)
        && (e.mentions.includes(ownerLow) || e.mentions.includes("coordinator"))
      ) {
        return true;
      }
    }
    return false;
  }

  function postWorkerBriefToBoard(boardId, agentId, spec) {
    if (!boardId) return 0;
    const owner = spec.owner || "coordinator";
    const title = extractTaskTitle(spec.instruction, agentId);
    const metaParts = [];
    if (spec.role) metaParts.push(spec.role);
    if (spec.thread && spec.thread !== boardId) metaParts.push(`thread: ${spec.thread}`);
    if (Array.isArray(spec.allowWrite) && spec.allowWrite.length > 0) {
      metaParts.push(`owns: ${spec.allowWrite.slice(0, 4).join(", ")}${spec.allowWrite.length > 4 ? "…" : ""}`);
    }
    const metaSuffix = metaParts.length > 0 ? ` (${metaParts.join(" · ")})` : "";
    const message = `@${agentId} ${title}${metaSuffix}`.slice(0, 1200);
    const { endOffset } = appendBoardEntry(boardId, { sender: owner, kind: "brief", message });
    return endOffset;
  }

  function postWorkerSettlementToBoard(rec) {
    if (!rec || !rec.boardId) return;
    upsertSwarmMember(rec.boardId, rec);
    if (rec.resourceLock && !rec._resourceLockReleased) {
      rec._resourceLockReleased = true;
      void publishBoardEntryAsync(rec.boardId, {
        sender: rec.id,
        kind: "status",
        silent: true,
        facts: { lock: { resource: rec.resourceLock, action: "release" } },
        message: `FREE ${rec.resourceLock} (${rec.status})`,
      }).catch(() => {});
    }
    const owner = rec.owner || "coordinator";
    const boardFile = getBoardFilePath(fleetHome, rec.boardId);
    if (hasWorkerPostedSince(boardFile, rec.id, owner, rec.boardStartOffset || 0)) return;
    const wallS = Math.max(0, Math.round(((rec.endedAt || Date.now()) - rec.startedAt) / 1000));
    const stats = `${rec.turns || 0}t · ${wallS}s${rec.costUsd ? ` · $${rec.costUsd.toFixed(2)}` : ""}`;
    const rawDetail = rec.error
      ? String(rec.error).replace(/\s+/g, " ").trim()
      : extractTaskTitle(rec.result || "", rec.taskTitle || rec.id);
    const detail = rawDetail ? ` — ${rawDetail.slice(0, 280)}` : "";
    const message = `@${owner} [${rec.status}] (${stats})${detail}`;
    appendBoardEntry(rec.boardId, { sender: rec.id, kind: "result", message });
  }

  function defaultSpawnSubagentProcess(cliArgs, opts) {
    const wrapperPath = join(__dirname, "pi-wrapper.cjs");
    const child = spawn(process.execPath, [wrapperPath, "subagent", ...cliArgs], {
      cwd: opts.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
      windowsHide: true,
      env: { ...opts.env, PI_DETACHED_IPC: "1" },
    });
    child._piDetached = true;
    child.unref?.();
    return child;
  }

  function getLiveDetachedDiskWorkers() {
    const memActive = new Set();
    for (const rec of agents.values()) {
      if (rec.status === "running" || rec.status === "idle") memActive.add(rec.id.toLowerCase());
    }
    return listLiveWorkersFromDisk(fleetHome).filter((w) => !memActive.has(w.agent_id.toLowerCase()));
  }

  function countActiveAgents() {
    let n = 0;
    for (const rec of agents.values()) {
      if (rec.status === "running" || rec.status === "idle") n += 1;
    }
    n += getLiveDetachedDiskWorkers().length;
    return n;
  }

  function activeWorkersForOverlap(excludeAgentId) {
    const out = [];
    const seen = new Set();
    for (const rec of agents.values()) {
      if (rec.id === excludeAgentId) continue;
      if (rec.status !== "running" && rec.status !== "idle") continue;
      seen.add(rec.id.toLowerCase());
      out.push({
        id: rec.id,
        role: rec.role,
        host: rec.host,
        cwd: rec.remoteCwd || rec.cwd,
        worktreeRoot: rec.worktreeRoot,
        allowWrite: rec.allowWrite || [],
      });
    }
    for (const w of getLiveDetachedDiskWorkers()) {
      if (w.agent_id === excludeAgentId || seen.has(w.agent_id.toLowerCase())) continue;
      out.push({
        id: w.agent_id,
        role: w.role,
        cwd: w.cwd || process.cwd(),
        worktreeRoot: w.worktree_root,
        allowWrite: w.allow_write || [],
      });
    }
    return out;
  }

  function summarizeAgent(rec, includeResult) {
    const now = Date.now();
    const out = {
      agent_id: rec.id,
      run_id: rec.runId,
      mode: "rpc",
      persistent: Boolean(rec.persistent) || undefined,
      status: rec.status,
      role: rec.role,
      model: rec.resolvedModel || rec.requestedModel,
      task_title: rec.taskTitle || rec.id,
      thread: rec.thread || rec.boardId || rec.role || "General",
      owner: rec.owner || undefined,
      host: rec.host || undefined,
      remote_cwd: rec.remoteCwd || undefined,
      resource_lock: rec.resourceLock || undefined,
      cwd: rec.cwd,
      repo_cwd: rec.cwd,
      board_id: rec.boardId,
      session_file: rec.sessionFile,
      events_path: rec.eventsPath || undefined,
      allow_write: rec.allowWrite && rec.allowWrite.length > 0 ? rec.allowWrite : undefined,
      deny_commands: rec.denyCommands && rec.denyCommands.length > 0 ? rec.denyCommands : undefined,
      no_commit: rec.noCommit || undefined,
      worktree: rec.worktree,
      branch: rec.branch,
      turns: rec.turns,
      tool_calls: rec.toolCalls,
      stream_chars: rec.streamChars || 0,
      partial_result: rec.partialResult || undefined,
      idle_ms: rec.status === "running" ? Math.max(0, now - (rec.lastActivityAt || rec.startedAt)) : undefined,
      cost_usd: Number(rec.costUsd.toFixed(6)),
      error_streak: rec.errorStreak,
      last_tool: rec.lastTool,
      started_at: new Date(rec.startedAt).toISOString(),
      ended_at: rec.endedAt ? new Date(rec.endedAt).toISOString() : undefined,
      elapsed_ms: Math.max(0, (rec.endedAt || now) - rec.startedAt),
      verify_ok: rec.verifyOk,
      route_decision: rec.routeDecision,
      error: rec.error,
    };
    if (includeResult) {
      const truncated = truncateResultText(rec.result || "", MAX_RESULT_CHARS);
      out.result = truncated.text;
      out.result_truncated = truncated.truncated;
    }
    return out;
  }

  // Unified RPC worker launcher for BOTH exit-on-idle (persistent=false) and keep-alive (persistent=true) workers.
  function launchWorker(agentId, spec, baseCwd, packedInstruction, sessionFile, options = {}) {
    const instDir = join(fleetHome, "mcp-instructions");
    mkdirSync(instDir, { recursive: true });
    const instFile = join(instDir, `${agentId}-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}.md`);
    writeFileSync(instFile, `${packedInstruction}\n`, "utf8");

    const cliArgs = buildSubagentCliArgsFromSpawn({ ...spec, id: agentId, cwd: baseCwd }, instFile, sessionFile);
    const childEnv = { ...process.env };
    let boardStartOffset = 0;
    if (spec.boardId) {
      const boardFile = getBoardFilePath(fleetHome, spec.boardId);
      mkdirSync(dirname(boardFile), { recursive: true });
      ensureSwarmRecord(spec.boardId, baseCwd);
      if (options.postBrief !== false) {
        boardStartOffset = postWorkerBriefToBoard(spec.boardId, agentId, spec);
      } else {
        try { boardStartOffset = existsSync(boardFile) ? statSync(boardFile).size : 0; } catch { boardStartOffset = 0; }
      }
      childEnv.PI_BOARD_FILE = boardFile;
      childEnv.PI_BOARD_AGENT_ID = agentId;
      childEnv.PI_BOARD_OWNER = spec.owner || "coordinator";
      childEnv.PI_BOARD_START_OFFSET = String(boardStartOffset);
      childEnv.PI_BOARD_ID = spec.boardId;
    } else {
      delete childEnv.PI_BOARD_FILE;
      delete childEnv.PI_BOARD_AGENT_ID;
      delete childEnv.PI_BOARD_OWNER;
      delete childEnv.PI_BOARD_START_OFFSET;
      delete childEnv.PI_BOARD_ID;
    }
    childEnv.PI_REPO_CWD = baseCwd;
    if (spec.thread) childEnv.PI_THREAD = spec.thread;
    else delete childEnv.PI_THREAD;

    const child = spawnChildFn(cliArgs, { cwd: baseCwd, env: childEnv });
    if (child.stdin) {
      child.stdin.on("error", () => { /* child exited before stdin write */ });
    }

    let resolveTurn;
    const makeTurnPromise = () => new Promise((res) => { resolveTurn = res; });
    const pendingAck = new Map();
    let rpcReqSeq = 0;

    const rec = {
      id: agentId,
      detached: Boolean(child && child._piDetached),
      ipcEndpoint: undefined,
      persistent: Boolean(spec.persistent),
      runId: undefined,
      status: "running",
      role: spec.role,
      taskTitle: extractTaskTitle(spec.instruction, agentId),
      thread: spec.thread || spec.role || "General",
      owner: spec.owner || "coordinator",
      requestedModel: spec.model,
      resolvedModel: undefined,
      provider: spec.provider,
      thinking: spec.thinking,
      cwd: baseCwd,
      host: spec.host,
      remoteCwd: spec.remoteCwd,
      returnPatch: Boolean(spec.returnPatch),
      resourceLock: spec.resourceLock,
      worktreeRoot: spec.worktreeRoot,
      parentRef: spec.parentRef,
      retainWorktree: spec.retainWorktree,
      noCommit: spec.noCommit,
      allowWrite: spec.allowWrite || [],
      denyCommands: spec.denyCommands || [],
      boardId: spec.boardId,
      boardStartOffset,
      sessionFile,
      worktree: undefined,
      branch: undefined,
      eventsPath: undefined,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      endedAt: undefined,
      turns: 0,
      toolCalls: 0,
      streamChars: 0,
      partialResult: false,
      costUsd: 0,
      errorStreak: 0,
      lastTool: undefined,
      verifyOk: undefined,
      routeDecision: undefined,
      result: "",
      error: undefined,
      stderrTail: "",
      recentEvents: [],
      child,
      instFile,
      completion: makeTurnPromise(),
      resolveDone: (v) => resolveTurn(v),
      rpc: {
        writeLine(obj) {
          if (!child.stdin || child.stdin.destroyed || child.exitCode !== null) return false;
          try {
            child.stdin.write(`${JSON.stringify(obj)}\n`, "utf8");
            return true;
          } catch {
            return false;
          }
        },
        sendCommand(obj, timeoutMs = RPC_ACK_TIMEOUT_MS) {
          const reqId = obj.id || `rpc-${++rpcReqSeq}`;
          const payload = { ...obj, id: reqId };
          return new Promise((resolveAck) => {
            const timer = setTimeout(() => {
              pendingAck.delete(reqId);
              resolveAck({ success: false, error: `RPC command "${payload.type}" timed out after ${timeoutMs}ms` });
            }, timeoutMs);
            pendingAck.set(reqId, (resp) => {
              clearTimeout(timer);
              resolveAck(resp);
            });
            if (!rec.rpc.writeLine(payload)) {
              clearTimeout(timer);
              pendingAck.delete(reqId);
              resolveAck({ success: false, error: "Worker stdin is not writable" });
            }
          });
        },
        beginTurn() {
          rec.status = "running";
          rec.endedAt = undefined;
          rec.lastActivityAt = Date.now();
          rec.completion = makeTurnPromise();
          rec.resolveDone = (v) => resolveTurn(v);
        },
        closeGracefully() {
          if (child.exitCode !== null) return;
          rec.rpc.writeLine({ type: "close" });
          try { child.stdin?.end(); } catch { /* ignore */ }
          setTimeout(() => {
            if (child.exitCode === null) void killProcessTreeAsync(child);
          }, 5_000).unref?.();
        },
      },
    };

    const pushEvent = (ev) => {
      rec.recentEvents.push(ev);
      if (rec.recentEvents.length > MAX_EVENT_RING) rec.recentEvents.shift();
    };

    let stdoutBuf = "";
    const handleEventLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!ev || typeof ev !== "object") return;
      if (ev.type === "rpc_response" && ev.response && typeof ev.response === "object") {
        const cb = typeof ev.response.id === "string" ? pendingAck.get(ev.response.id) : undefined;
        if (cb) {
          pendingAck.delete(ev.response.id);
          cb(ev.response);
        }
        return;
      }
      if (ev.type === "agent_settled") {
        rec.lastActivityAt = Date.now();
        if (typeof ev.turns === "number") rec.turns = ev.turns;
        if (typeof ev.tool_calls === "number") rec.toolCalls = ev.tool_calls;
        if (typeof ev.cost_usd === "number") rec.costUsd = ev.cost_usd;
        if (typeof ev.result === "string" && ev.result) rec.result = ev.result;
        if (typeof ev.session_file === "string") rec.sessionFile = ev.session_file;
        pushEvent({ type: "agent_settled", aborted: Boolean(ev.aborted), ts: Date.now() });
        if (rec.persistent && rec.status === "running") {
          rec.status = "idle";
          rec.endedAt = Date.now();
          postWorkerSettlementToBoard(rec);
          rec.resolveDone(rec);
        }
        return;
      }
      if (ev.type === "start") {
        rec.lastActivityAt = Date.now();
        rec.runId = ev.run_id || rec.runId;
        rec.resolvedModel = ev.model || rec.resolvedModel;
        rec.eventsPath = ev.events_path || rec.eventsPath;
        rec.ipcEndpoint = ev.ipc_endpoint || rec.ipcEndpoint;
        rec.worktree = ev.worktree || rec.worktree;
        pushEvent({ type: "start", model: rec.resolvedModel, ts: Date.now() });
      } else if (ev.type === "stream") {
        rec.lastActivityAt = Date.now();
        if (typeof ev.stream_chars === "number") rec.streamChars = ev.stream_chars;
      } else if (ev.type === "turn") {
        rec.lastActivityAt = Date.now();
        if (typeof ev.turn === "number") rec.turns = ev.turn;
        if (typeof ev.tool_calls === "number") rec.toolCalls = ev.tool_calls;
        if (typeof ev.cost_usd === "number") rec.costUsd = ev.cost_usd;
      } else if (ev.type === "tool_start") {
        rec.lastActivityAt = Date.now();
        if (typeof ev.tool_calls === "number") rec.toolCalls = ev.tool_calls;
        rec.lastTool = ev.detail ? `${ev.tool}: ${String(ev.detail).slice(0, 100)}` : ev.tool;
      } else if (ev.type === "tool_end") {
        rec.lastActivityAt = Date.now();
        if (typeof ev.error_streak === "number") rec.errorStreak = ev.error_streak;
      } else if (ev.type === "stage" || ev.type === "verify") {
        rec.lastActivityAt = Date.now();
        pushEvent(ev);
      } else if (ev.type === "result") {
        rec.lastActivityAt = Date.now();
        rec.runId = ev.run_id || rec.runId;
        rec.status = typeof ev.status === "string" ? ev.status : rec.status;
        if (ev.model) {
          rec.resolvedModel = [
            ev.provider ? `${ev.provider}/${ev.model}` : ev.model,
            ev.thinking ? `:${ev.thinking}` : "",
          ].join("");
        }
        rec.worktree = ev.worktree || rec.worktree;
        rec.branch = ev.branch || rec.branch;
        if (typeof ev.session_file === "string") rec.sessionFile = ev.session_file;
        if (typeof ev.turns === "number") rec.turns = ev.turns;
        if (typeof ev.tool_calls === "number") rec.toolCalls = ev.tool_calls;
        if (typeof ev.stream_chars === "number") rec.streamChars = ev.stream_chars;
        if (typeof ev.partial_result === "boolean") rec.partialResult = ev.partial_result;
        if (typeof ev.cost_usd === "number") rec.costUsd = ev.cost_usd;
        if (typeof ev.verify_ok === "boolean") rec.verifyOk = ev.verify_ok;
        if (typeof ev.route_decision === "string") rec.routeDecision = ev.route_decision;
        if (typeof ev.result === "string") rec.result = ev.result;
        if (typeof ev.error === "string") rec.error = ev.error;
        if (!rec.error && typeof ev.reason === "string") rec.error = ev.reason;
      }
    };

    if (child.stdout) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk;
        let nl = stdoutBuf.indexOf("\n");
        while (nl !== -1) {
          handleEventLine(stdoutBuf.slice(0, nl));
          stdoutBuf = stdoutBuf.slice(nl + 1);
          nl = stdoutBuf.indexOf("\n");
        }
        if (stdoutBuf.length > MAX_STDOUT_BUFFER_BYTES) stdoutBuf = "";
      });
    }

    if (child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        rec.stderrTail = (rec.stderrTail + chunk).slice(-4096);
      });
    }

    let finalized = false;
    const finalize = (code, errMsg) => {
      if (finalized) return;
      finalized = true;
      for (const [reqId, cb] of pendingAck.entries()) {
        pendingAck.delete(reqId);
        cb({ success: false, error: errMsg || `worker exited with code ${code ?? "null"}` });
      }
      if (stdoutBuf.trim()) handleEventLine(stdoutBuf);
      stdoutBuf = "";
      rec.endedAt = Date.now();
      try {
        unlinkSync(instFile);
      } catch {
        /* best-effort cleanup */
      }
      if (rec.status === "running" || rec.status === "idle") {
        if (errMsg) {
          rec.status = "error";
          rec.error = errMsg;
        } else if (code === 0) {
          rec.status = "done";
        } else {
          rec.status = "error";
          rec.error = rec.stderrTail.trim() || `subagent exited with code ${code ?? "null"}`;
        }
      }
      postWorkerSettlementToBoard(rec);
      rec.resolveDone(rec);
    };

    child.once("error", (err) => finalize(1, `failed to spawn pi subagent: ${err.message}`));
    child.once("close", (code) => finalize(code, undefined));

    agents.set(agentId, rec);
    if (spec.boardId) {
      upsertSwarmMember(spec.boardId, rec);
      upsertSwarmPlan(spec.boardId, { agentId, taskTitle: rec.taskTitle, thread: rec.thread });
      if (spec.resourceLock) {
        void publishBoardEntryAsync(spec.boardId, {
          sender: agentId,
          kind: "status",
          silent: true,
          facts: { lock: { resource: spec.resourceLock, action: "claim" } },
          message: `CLAIM ${spec.resourceLock}${spec.host ? ` on ${spec.host}` : ""}`,
        }).catch(() => {});
      }
    }
    return rec;
  }

  function handlePiSpawn(rawArgs) {
    const checked = validatePiSpawnArgs(rawArgs, countActiveAgents(), maxConcurrentAgents);
    if (!checked.ok) {
      const isCap = typeof checked.error === "string" && checked.error.startsWith("Concurrency limit reached");
      return {
        isError: true,
        data: { error: checked.error, ...(isCap ? { active_agents_summary: activeSlotSummary() } : {}) },
      };
    }
    const baseCwd = resolve(checked.spec.cwd || process.cwd());
    if (!existsSync(baseCwd)) {
      return { isError: true, data: { error: `cwd does not exist: ${baseCwd}` } };
    }
    // Always bind every worker to the workspace's unified swarm board unless explicitly specified.
    const hostEnv = resolveHostSessionEnv(process.env);
    const resolvedOwner = checked.spec.owner || hostEnv.handle || "coordinator";
    const spec = {
      ...checked.spec,
      owner: resolvedOwner,
      boardId: deriveSwarmSlug(baseCwd, checked.spec.boardId),
    };

    const overlap = validateAllowWriteOverlap(
      {
        role: spec.role,
        host: spec.host,
        cwd: spec.remoteCwd || baseCwd,
        worktreeRoot: spec.worktreeRoot,
        allowWrite: spec.allowWrite,
      },
      activeWorkersForOverlap(undefined),
      { realpathSync, caseInsensitive: process.platform === "win32" },
    );
    if (!overlap.ok) {
      return { isError: true, data: { error: overlap.error, conflict_agent_id: overlap.conflictAgentId } };
    }

    const packed = buildInstructionWithContextPack(spec.instruction, spec.contextFiles, baseCwd);
    if (!packed.ok) {
      return { isError: true, data: { error: packed.error } };
    }

    seqCounter += 1;
    let agentId = spec.id || `pi-${seqCounter}`;
    if (agents.has(agentId)) {
      agentId = `${agentId}-${randomBytes(2).toString("hex")}`;
    }

    let sessionFile;
    if (spec.persistSession) {
      const sessDir = join(fleetHome, "mcp-sessions");
      mkdirSync(sessDir, { recursive: true });
      sessionFile = join(sessDir, `${agentId}-${Date.now().toString(36)}.jsonl`);
    }

    launchWorker(agentId, spec, baseCwd, packed.instruction, sessionFile);
    return {
      isError: false,
      data: {
        agent_id: agentId,
        mode: "rpc",
        persistent: Boolean(spec.persistent),
        status: "running",
        role: spec.role,
        model: spec.model,
        cwd: baseCwd,
        ...(spec.host ? { host: spec.host, remote_cwd: spec.remoteCwd || baseCwd } : {}),
        ...(spec.resourceLock ? { resource_lock: spec.resourceLock } : {}),
        board_id: spec.boardId,
        owner: spec.owner,
        session_file: sessionFile,
        context_files_attached: packed.attachedFiles,
        active_agents: countActiveAgents(),
        max_concurrent_agents: maxConcurrentAgents,
      },
    };
  }

  function resolveDiskCandidateForResume(agentId, rawArgs) {
    const filter = {
      boardId: typeof rawArgs?.board_id === "string" ? rawArgs.board_id.trim() : "",
      cwd: typeof rawArgs?.cwd === "string" ? rawArgs.cwd.trim() : "",
      runId: typeof rawArgs?.run_id === "string" ? rawArgs.run_id.trim() : "",
    };
    const matches = findDiskRunsForAgent(fleetHome, agentId, filter);
    if (matches.length === 0) return { ok: false, error: `Unknown agent_id "${agentId}"` };
    if (!filter.boardId && !filter.cwd && !filter.runId) {
      const distinctRepos = new Set(matches.map((m) => String(m.repoCwd || m.boardId || "").toLowerCase()).filter(Boolean));
      if (distinctRepos.size > 1) {
        const choices = matches.slice(0, 5).map((m) => ({
          run_id: m.runId,
          board_id: m.boardId,
          repo_cwd: m.repoCwd,
        }));
        return {
          ok: false,
          error: `Ambiguous agent_id "${agentId}" exists across multiple workspaces on disk; pass board_id, cwd, or run_id to disambiguate.`,
          candidates: choices,
        };
      }
    }
    const pick = matches[0];
    const st = pick.stateDoc || {};
    const ag = pick.agentDoc || {};
    const boardId = pick.boardId || deriveSwarmSlug(pick.repoCwd || ag.cwd || "", "");
    const members = boardId ? readSwarmMembers(boardId) : {};
    const mem = members[pick.agentId] || Object.values(members).find((m) => m && String(m.id || "").toLowerCase() === pick.agentId.toLowerCase()) || {};
    const sessionFile = st.session_file || mem.session_file;
    const cwd = pick.repoCwd || mem.cwd || ag.cwd;
    const role = st.role || ag.role || mem.role || "worker";
    if (role === "worker" && !pick.agentDoc && !mem.id) {
      return {
        ok: false,
        error: `Cannot safely resume worker "${pick.agentId}" from disk: guardrail metadata (agent.json/members.json) is missing; spawn fresh instead.`,
      };
    }
    const allowWrite = Array.isArray(ag.allowWrite) ? ag.allowWrite : (Array.isArray(mem.allow_write) ? mem.allow_write : []);
    const denyCommands = Array.isArray(ag.denyCommands) ? ag.denyCommands : (Array.isArray(mem.deny_commands) ? mem.deny_commands : []);
    const noCommit = ag.noCommit !== undefined ? Boolean(ag.noCommit) : (mem.no_commit !== undefined ? Boolean(mem.no_commit) : true);
    const worktreeRoot = ag.worktreeRoot || mem.worktree_root || undefined;
    const model = st.provider ? `${st.provider}/${st.model}` : (st.model || (ag.provider ? `${ag.provider}/${ag.model}` : ag.model) || mem.model || "auto");
    return {
      ok: true,
      rec: {
        id: pick.agentId,
        status: st.status || "stopped",
        persistent: false,
        sessionFile,
        cwd,
        host: ag.host || mem.host || undefined,
        remoteCwd: ag.remote_cwd || mem.remote_cwd || undefined,
        returnPatch: Boolean(ag.host || mem.host) && role === "worker",
        boardId,
        thread: st.thread || ag.thread || mem.thread || role,
        owner: mem.owner || "coordinator",
        role,
        resolvedModel: model,
        requestedModel: model,
        provider: st.provider || ag.provider || mem.provider,
        thinking: st.thinking || ag.thinking || mem.thinking,
        worktreeRoot,
        parentRef: mem.parent_ref,
        retainWorktree: Boolean(mem.retain_worktree),
        noCommit,
        allowWrite,
        denyCommands,
        fromDisk: true,
      },
    };
  }

  function handlePiResume(rawArgs) {
    const checked = validatePiResumeArgs(rawArgs, countActiveAgents(), maxConcurrentAgents);
    if (!checked.ok) {
      const isCap = typeof checked.error === "string" && checked.error.startsWith("Concurrency limit reached");
      return {
        isError: true,
        data: { error: checked.error, ...(isCap ? { active_agents_summary: activeSlotSummary() } : {}) },
      };
    }
    const { agentId, instruction, contextFiles, timeoutMs, maxTurns, maxErrorStreak, budgetUsd } = checked.spec;

    let prev = agents.get(agentId);
    if (!prev) {
      const disk = resolveDiskCandidateForResume(agentId, rawArgs);
      if (!disk.ok) return { isError: true, data: { error: disk.error, ...(disk.candidates ? { candidates: disk.candidates } : {}) } };
      prev = disk.rec;
    }
    if (prev.status === "running") {
      return { isError: true, data: { error: `Agent "${agentId}" is still running; use pi_send_input (RPC) or wait for it to settle.` } };
    }
    if (prev.persistent && prev.status === "idle") {
      return { isError: true, data: { error: `Agent "${agentId}" is a live idle RPC worker; use pi_send_input instead of pi_resume.` } };
    }
    if (!prev.sessionFile) {
      return { isError: true, data: { error: `Agent "${agentId}" was spawned with persist_session=false and cannot be resumed.` } };
    }
    const hasSession = ensureSessionDecompressed(prev.sessionFile);
    if (prev.fromDisk && !hasSession) {
      return { isError: true, data: { error: `Agent "${agentId}" session file is missing on disk: ${prev.sessionFile}` } };
    }
    if (!prev.cwd || !existsSync(prev.cwd)) {
      return { isError: true, data: { error: `Agent "${agentId}" cwd no longer exists: ${prev.cwd}` } };
    }

    const overlap = validateAllowWriteOverlap(
      {
        role: prev.role,
        cwd: prev.cwd,
        worktreeRoot: prev.worktreeRoot,
        allowWrite: prev.allowWrite,
      },
      activeWorkersForOverlap(agentId),
      { realpathSync, caseInsensitive: process.platform === "win32" },
    );
    if (!overlap.ok) {
      return { isError: true, data: { error: overlap.error, conflict_agent_id: overlap.conflictAgentId } };
    }

    const packed = buildInstructionWithContextPack(instruction, contextFiles, prev.cwd);
    if (!packed.ok) return { isError: true, data: { error: packed.error } };

    const resumedSpec = {
      instruction: packed.instruction,
      id: agentId,
      boardId: prev.boardId,
      thread: prev.thread,
      owner: prev.owner || "coordinator",
      role: prev.role,
      model: prev.resolvedModel || prev.requestedModel || "auto",
      provider: prev.provider,
      thinking: prev.thinking,
      cwd: prev.cwd,
      host: prev.host,
      remoteCwd: prev.remoteCwd,
      returnPatch: prev.returnPatch,
      resourceLock: prev.resourceLock,
      worktreeRoot: prev.worktreeRoot,
      parentRef: prev.parentRef,
      retainWorktree: prev.retainWorktree,
      noCommit: prev.noCommit,
      allowWrite: prev.allowWrite,
      denyCommands: prev.denyCommands,
      skipRecon: true,
      fallbackOnAbstain: true,
      timeoutMs,
      maxTurns,
      maxErrorStreak,
      budgetUsd,
    };

    launchWorker(agentId, resumedSpec, prev.cwd, packed.instruction, prev.sessionFile);
    return {
      isError: false,
      data: {
        agent_id: agentId,
        resumed: true,
        status: "running",
        session_file: prev.sessionFile,
        model: resumedSpec.model,
        active_agents: countActiveAgents(),
      },
    };
  }

  async function handlePiSendInput(rawArgs) {
    const checked = validatePiSendInputArgs(rawArgs);
    if (!checked.ok) return { isError: true, data: { error: checked.error } };
    const { agentId, message, behavior } = checked.spec;

    const rec = agents.get(agentId);
    // Live running or idle worker: deliver directly over unified RPC stdin!
    if (rec && (rec.status === "running" || rec.status === "idle") && rec.rpc) {
      const isStreaming = rec.status === "running";
      const cmd = buildRpcSendCommand(behavior, message, `send-${Date.now().toString(36)}`, isStreaming);
      if (!isStreaming) rec.rpc.beginTurn();
      const resp = await rec.rpc.sendCommand(cmd);
      if (!resp || !resp.success) {
        return {
          isError: true,
          data: { agent_id: agentId, error: (resp && resp.error) || "RPC command failed" },
        };
      }
      return {
        isError: false,
        data: {
          agent_id: agentId,
          status: rec.status,
          command: cmd.type,
          disposition: resp.data && resp.data.disposition ? resp.data.disposition : undefined,
        },
      };
    }

    // Try Zig `pi-busd` single muxed RPC router first (works even after hot-swap/restart!),
    // then fall back to per-worker local IPC socket.
    const liveDisk = getLiveDetachedDiskWorkers().find((w) => w.agent_id.toLowerCase() === agentId.toLowerCase());
    if (useBus) {
      const isStreaming = liveDisk ? liveDisk.status === "running" : true;
      const cmd = buildRpcSendCommand(behavior, message, `send-${Date.now().toString(36)}`, isStreaming);
      const busRpc = await sendWorkerBusRpc(agentId, cmd.type, cmd, RPC_ACK_TIMEOUT_MS);
      if (busRpc.ok && busRpc.response && busRpc.response.success !== false) {
        return {
          isError: false,
          data: {
            agent_id: agentId,
            status: liveDisk ? liveDisk.status : "running",
            command: cmd.type,
            bus_mux: true,
            disposition: busRpc.response.data && busRpc.response.data.disposition ? busRpc.response.data.disposition : undefined,
          },
        };
      }
    }
    if (liveDisk && liveDisk.ipc_endpoint) {
      const isStreaming = liveDisk.status === "running";
      const cmd = buildRpcSendCommand(behavior, message, `send-${Date.now().toString(36)}`, isStreaming);
      const ipcRes = await sendWorkerIpcCommand(liveDisk.ipc_endpoint, cmd, RPC_ACK_TIMEOUT_MS);
      if (!ipcRes.ok || !ipcRes.response || ipcRes.response.success === false) {
        return {
          isError: true,
          data: { agent_id: liveDisk.agent_id, error: (ipcRes.response && ipcRes.response.error) || ipcRes.error || "Detached worker IPC failed" },
        };
      }
      return {
        isError: false,
        data: {
          agent_id: liveDisk.agent_id,
          status: liveDisk.status,
          command: cmd.type,
          detached_ipc: true,
          disposition: ipcRes.response.data && ipcRes.response.data.disposition ? ipcRes.response.data.disposition : undefined,
        },
      };
    }

    // Dormant / settled worker (0 MiB idle RAM): seamlessly revive via cached --session!
    const activeBoards = listDiskBoards(fleetHome);
    let cand = rec
      ? { agentId: rec.id, status: rec.status, persistent: Boolean(rec.persistent), sessionFile: rec.sessionFile, liveRec: rec }
      : null;
    let boardId = (rec && rec.boardId) || "";
    if (!cand) {
      for (const b of activeBoards) {
        const found = collectWakeCandidates(b.board_id).find((c) => c.agentId.toLowerCase() === agentId.toLowerCase());
        if (found) {
          cand = found;
          boardId = b.board_id;
          break;
        }
      }
    }
    if (!cand) return { isError: true, data: { error: `Unknown agent_id "${agentId}"` } };
    if (!cand.sessionFile) {
      return { isError: true, data: { error: `Agent "${agentId}" is in status "${cand.status}" with no persisted session to resume.` } };
    }
    if (countActiveAgents() >= MAX_CONCURRENT_AGENTS) {
      return { isError: true, data: { error: `Concurrency limit reached (${MAX_CONCURRENT_AGENTS}/${MAX_CONCURRENT_AGENTS} active agents).` } };
    }
    const woken = wakeDormantMemberFromBoard(boardId || deriveSwarmSlug(process.cwd(), ""), cand, message);
    if (!woken.ok) return { isError: true, data: { error: woken.error } };
    return {
      isError: false,
      data: {
        agent_id: cand.agentId,
        status: "running",
        command: "session_resume",
        resumed: true,
      },
    };
  }

  async function handlePiClose(rawArgs) {
    const rawId = rawArgs && rawArgs.agent_id;
    if (rawId === "all") {
      const closed = [];
      for (const rec of agents.values()) {
        if (rec.rpc && (rec.status === "running" || rec.status === "idle")) {
          rec.rpc.closeGracefully();
          closed.push(rec.id);
        }
      }
      const diskCloses = [];
      for (const w of getLiveDetachedDiskWorkers()) {
        if (w.ipc_endpoint) {
          closed.push(w.agent_id);
          diskCloses.push(sendWorkerIpcCommand(w.ipc_endpoint, { type: "close" }, 3_000));
        }
      }
      if (diskCloses.length > 0) await Promise.all(diskCloses);
      return { isError: false, data: { closing: closed } };
    }
    const idCheck = validateSafeIdentifier(rawId, "agent_id");
    if (!idCheck.ok) return { isError: true, data: { error: idCheck.error } };
    const rec = agents.get(idCheck.value);
    if (rec) {
      if (!rec.rpc || (rec.status !== "running" && rec.status !== "idle")) {
        return { isError: false, data: { agent_id: rec.id, status: rec.status } };
      }
      rec.rpc.closeGracefully();
      return { isError: false, data: { agent_id: rec.id, status: "closing" } };
    }
    const busClose = await sendWorkerBusRpc(idCheck.value, "close", undefined, 2_000);
    if (busClose.ok) {
      return { isError: false, data: { agent_id: idCheck.value, status: "closing", bus_mux: true } };
    }
    const liveDisk = getLiveDetachedDiskWorkers().find((w) => w.agent_id.toLowerCase() === idCheck.value.toLowerCase());
    if (liveDisk && liveDisk.ipc_endpoint) {
      const ipcRes = await sendWorkerIpcCommand(liveDisk.ipc_endpoint, { type: "close" }, 3_000);
      if (!ipcRes.ok) return { isError: true, data: { error: ipcRes.error } };
      return { isError: false, data: { agent_id: liveDisk.agent_id, status: "closing", detached_ipc: true } };
    }
    return { isError: true, data: { error: `Unknown agent_id "${idCheck.value}"` } };
  }

  async function handlePiWait(rawArgs) {
    const checked = validatePiWaitArgs(rawArgs);
    if (!checked.ok) return { isError: true, data: { error: checked.error } };
    const { agentIds, mode, timeoutMs, boardId, boardSinceOffset } = checked.spec;

    let targets;
    if (agentIds) {
      targets = [];
      for (const id of agentIds) {
        const rec = agents.get(id);
        if (!rec) return { isError: true, data: { error: `Unknown agent_id "${id}"` } };
        targets.push(rec);
      }
    } else {
      targets = Array.from(agents.values()).filter((r) => r.status === "running");
      if (targets.length === 0 && !boardId) {
        return {
          isError: false,
          data: {
            outcome: "no_running_agents",
            waited_ms: 0,
            settled: Array.from(agents.values()).map((r) => summarizeAgent(r, false)),
            still_running: [],
          },
        };
      }
    }

    const waitStarted = Date.now();
    const alreadySettled = targets.filter((r) => r.status !== "running");
    const stillPending = targets.filter((r) => r.status === "running");

    let boardMessages;
    let boardNextOffset;
    let outcome = "settled";

    const needWait =
      (mode === "any" && alreadySettled.length === 0 && stillPending.length > 0) ||
      (mode === "all" && stillPending.length > 0) ||
      (targets.length === 0 && Boolean(boardId));

    // Resolve effective board cursor using the shared persistent monotonic disk cursor
    // (zero in-memory Map drift across server restarts or hot-swaps).
    const boardFile = boardId ? getBoardFilePath(fleetHome, boardId) : null;
    const cursorKey = boardId ? getMcpBoardCursorKey(boardId) : "";
    let effectiveBoardOffset = 0;
    if (boardFile) {
      let fileSize = 0;
      try { fileSize = existsSync(boardFile) ? statSync(boardFile).size : 0; } catch { fileSize = 0; }
      if (boardSinceOffset !== undefined) {
        effectiveBoardOffset = boardSinceOffset;
      } else {
        const saved = readBoardCursor(fleetHome, cursorKey);
        if (saved) {
          effectiveBoardOffset = saved.offset > fileSize ? 0 : saved.offset;
        } else {
          effectiveBoardOffset = fileSize;
          writeBoardCursorMonotonic(fleetHome, cursorKey, fileSize, fileSize);
        }
      }
      const pre = readBoardRange(boardFile, effectiveBoardOffset);
      if (pre.nextOffset > effectiveBoardOffset) {
        effectiveBoardOffset = pre.nextOffset;
        writeBoardCursorMonotonic(fleetHome, cursorKey, pre.nextOffset, fileSize);
      }
      const filtered = filterBoardEntries(pre.entries, { mention: "coordinator", limit: 16 });
      const fromWorkers = filtered.entries.filter((e) => e.sender.toLowerCase() !== "coordinator");
      if (fromWorkers.length > 0) {
        outcome = "board_message";
        boardMessages = fromWorkers;
        boardNextOffset = pre.nextOffset;
      }
    }

    if (needWait && outcome !== "board_message") {
      let timer;
      let watcher;
      let pollTimer;
      const cleanupWatchers = () => {
        if (timer) clearTimeout(timer);
        if (pollTimer) clearInterval(pollTimer);
        if (watcher) {
          try {
            watcher.close();
          } catch {
            /* ignore */
          }
        }
      };

      const racers = [
        new Promise((res) => {
          timer = setTimeout(() => res("timeout"), timeoutMs);
        }),
      ];

      if (stillPending.length > 0) {
        racers.push(
          mode === "any"
            ? Promise.race(stillPending.map((r) => r.completion)).then(() => "settled")
            : Promise.all(stillPending.map((r) => r.completion)).then(() => "settled"),
        );
      }

      if (boardFile) {
        racers.push(
          new Promise((resolveBoard) => {
            let curOffset = effectiveBoardOffset;
            const checkBoard = () => {
              const delta = readBoardRange(boardFile, curOffset);
              if (delta.nextOffset <= curOffset) return;
              curOffset = delta.nextOffset;
              let sz = delta.nextOffset;
              try { sz = existsSync(boardFile) ? statSync(boardFile).size : sz; } catch { /* ignore */ }
              writeBoardCursorMonotonic(fleetHome, cursorKey, delta.nextOffset, sz);
              const filtered = filterBoardEntries(delta.entries, { mention: "coordinator", limit: 16 });
              const fromWorkers = filtered.entries.filter((e) => e.sender.toLowerCase() !== "coordinator");
              if (fromWorkers.length > 0) {
                boardMessages = fromWorkers;
                boardNextOffset = delta.nextOffset;
                resolveBoard("board_message");
              }
            };
            const boardDir = dirname(boardFile);
            try {
              mkdirSync(boardDir, { recursive: true });
              watcher = watch(boardDir, () => checkBoard());
              watcher.on("error", () => { /* rely on poll fallback */ });
            } catch {
              /* rely on poll fallback */
            }
            pollTimer = setInterval(checkBoard, BOARD_POLL_FALLBACK_MS);
            pollTimer.unref?.();
          }),
        );
      }

      outcome = await Promise.race(racers);
      cleanupWatchers();
    }

    const settledRecs = targets.filter((r) => r.status !== "running");
    const settled = await Promise.all(
      settledRecs.map(async (r) => {
        const base = summarizeAgent(r, true);
        const gitSummary = await collectScopedGitSummary(r);
        if (gitSummary) base.git = gitSummary;
        return base;
      }),
    );
    const running = targets.filter((r) => r.status === "running").map((r) => summarizeAgent(r, false));
    return {
      isError: false,
      data: {
        outcome,
        waited_ms: Date.now() - waitStarted,
        settled,
        still_running: running,
        ...(boardMessages ? { board_id: boardId, board_messages: boardMessages, board_next_offset: boardNextOffset } : {}),
      },
    };
  }

  async function handlePiStatus(rawArgs) {
    const idCheck = validateSafeIdentifier(rawArgs && rawArgs.agent_id, "agent_id");
    if (!idCheck.ok) return { isError: true, data: { error: idCheck.error } };
    const rec = agents.get(idCheck.value);
    if (rec) {
      return {
        isError: false,
        data: {
          ...summarizeAgent(rec, false),
          events_path: rec.eventsPath,
          recent_events: rec.recentEvents,
        },
      };
    }
    // Try Zig `pi-busd` live status first, then fall back to per-worker IPC probe + disk.
    const busProbe = await sendWorkerBusRpc(idCheck.value, "status", undefined, 600);
    const liveDisk = getLiveDetachedDiskWorkers().find((w) => w.agent_id.toLowerCase() === idCheck.value.toLowerCase());
    if (busProbe.ok && busProbe.response && busProbe.response.success && busProbe.response.data) {
      const bm = busProbe.response.data;
      return {
        isError: false,
        data: {
          agent_id: bm.id || idCheck.value,
          run_id: bm.run_id || (liveDisk && liveDisk.run_id),
          bus_mux: true,
          status: bm.status || "running",
          role: liveDisk && liveDisk.role,
          owner: liveDisk && liveDisk.owner,
          model: liveDisk && liveDisk.model,
          cwd: liveDisk && liveDisk.cwd,
          repo_cwd: liveDisk && liveDisk.repo_cwd,
          board_id: liveDisk && liveDisk.board_id,
          turns: bm.turns ?? (liveDisk && liveDisk.turns) ?? 0,
          tool_calls: bm.tool_calls ?? (liveDisk && liveDisk.tool_calls) ?? 0,
          cost_usd: bm.cost_usd ?? (liveDisk && liveDisk.cost_usd) ?? 0,
          elapsed_ms: bm.wall_ms ?? (liveDisk ? Math.max(0, Date.now() - liveDisk.started_at_ms) : 0),
          last_tool: liveDisk && liveDisk.last_tool,
          events_path: liveDisk && liveDisk.events_path,
        },
      };
    }
    if (liveDisk) {
      let liveMeta = null;
      if (liveDisk.ipc_endpoint) {
        const probe = await sendWorkerIpcCommand(liveDisk.ipc_endpoint, { type: "status" }, 800);
        if (probe.ok && probe.response && probe.response.success && probe.response.data) {
          liveMeta = probe.response.data;
        }
      }
      return {
        isError: false,
        data: {
          agent_id: liveDisk.agent_id,
          run_id: liveDisk.run_id,
          detached_ipc: true,
          status: (liveMeta && liveMeta.status) || liveDisk.status,
          role: liveDisk.role,
          owner: liveDisk.owner,
          model: liveDisk.model,
          cwd: liveDisk.cwd,
          repo_cwd: liveDisk.repo_cwd,
          board_id: liveDisk.board_id,
          turns: (liveMeta && liveMeta.turns) ?? liveDisk.turns,
          tool_calls: (liveMeta && liveMeta.tool_calls) ?? liveDisk.tool_calls,
          cost_usd: (liveMeta && liveMeta.cost_usd) ?? liveDisk.cost_usd,
          elapsed_ms: (liveMeta && liveMeta.wall_ms) ?? Math.max(0, Date.now() - liveDisk.started_at_ms),
          last_tool: liveDisk.last_tool,
          events_path: liveDisk.events_path,
        },
      };
    }
    // Safe disk fallback after MCP server restart (explicitly tagged from_disk: true)
    const matches = findDiskRunsForAgent(fleetHome, idCheck.value, {
      boardId: typeof rawArgs?.board_id === "string" ? rawArgs.board_id.trim() : "",
      cwd: typeof rawArgs?.cwd === "string" ? rawArgs.cwd.trim() : "",
      runId: typeof rawArgs?.run_id === "string" ? rawArgs.run_id.trim() : "",
    });
    if (matches.length === 0) return { isError: true, data: { error: `Unknown agent_id "${idCheck.value}"` } };
    const pick = matches[0];
    const st = pick.stateDoc || {};
    const ag = pick.agentDoc || {};
    const otherWorkspaces = [...new Set(matches.slice(1).map((m) => m.repoCwd).filter((w) => w && w !== pick.repoCwd))];
    return {
      isError: false,
      data: {
        agent_id: pick.agentId,
        run_id: pick.runId,
        from_disk: true,
        status: st.status || "stopped",
        role: st.role || ag.role,
        model: st.provider ? `${st.provider}/${st.model}` : (st.model || ag.model),
        cwd: st.cwd || ag.cwd,
        repo_cwd: pick.repoCwd,
        board_id: pick.boardId,
        turns: st.turns || 0,
        tool_calls: st.tool_calls || 0,
        cost_usd: st.cost_usd || 0,
        elapsed_ms: st.wall_ms || 0,
        error: st.error,
        events_path: join(pick.agentDir, "events.jsonl"),
        ...(otherWorkspaces.length > 0 ? { other_workspaces: otherWorkspaces } : {}),
      },
    };
  }

  function handlePiList(rawArgs) {
    const filter = rawArgs && typeof rawArgs.status === "string" ? rawArgs.status.trim() : "";
    const list = [];
    for (const rec of agents.values()) {
      if (filter && rec.status !== filter) continue;
      list.push(summarizeAgent(rec, false));
    }
    for (const w of getLiveDetachedDiskWorkers()) {
      if (filter && w.status !== filter) continue;
      list.push({
        agent_id: w.agent_id,
        run_id: w.run_id,
        mode: w.mode,
        persistent: w.persistent,
        status: w.status,
        role: w.role,
        owner: w.owner,
        model: w.model,
        thread: w.thread,
        cwd: w.cwd,
        repo_cwd: w.repo_cwd,
        board_id: w.board_id,
        events_path: w.events_path,
        turns: w.turns,
        tool_calls: w.tool_calls,
        cost_usd: w.cost_usd,
        last_tool: w.last_tool,
        detached_ipc: true,
      });
    }
    return {
      isError: false,
      data: {
        active_agents: countActiveAgents(),
        max_concurrent_agents: maxConcurrentAgents,
        agents: list,
      },
    };
  }

  async function handlePiResult(rawArgs) {
    const idCheck = validateSafeIdentifier(rawArgs && rawArgs.agent_id, "agent_id");
    if (!idCheck.ok) return { isError: true, data: { error: idCheck.error } };
    const maxChars =
      rawArgs && typeof rawArgs.max_chars === "number" && Number.isInteger(rawArgs.max_chars) && rawArgs.max_chars >= 256
        ? Math.min(rawArgs.max_chars, 262_144)
        : MAX_RESULT_CHARS;
    const rec = agents.get(idCheck.value);
    if (rec) {
      const truncated = truncateResultText(rec.result || "", maxChars);
      const gitSummary = await collectScopedGitSummary(rec);
      return {
        isError: false,
        data: {
          ...summarizeAgent(rec, false),
          result: truncated.text,
          result_truncated: truncated.truncated,
          git: gitSummary,
          events_path: rec.eventsPath,
          stderr_tail: rec.stderrTail || undefined,
        },
      };
    }
    const matches = findDiskRunsForAgent(fleetHome, idCheck.value, {
      boardId: typeof rawArgs?.board_id === "string" ? rawArgs.board_id.trim() : "",
      cwd: typeof rawArgs?.cwd === "string" ? rawArgs.cwd.trim() : "",
      runId: typeof rawArgs?.run_id === "string" ? rawArgs.run_id.trim() : "",
    });
    if (matches.length === 0) return { isError: true, data: { error: `Unknown agent_id "${idCheck.value}"` } };
    const pick = matches[0];
    const st = pick.stateDoc || {};
    const ag = pick.agentDoc || {};
    const rawResult = readTailFileBounded(join(pick.agentDir, "result.md"), maxChars) || st.result || "";
    const truncated = truncateResultText(rawResult, maxChars);
    const stderrTail = readTailFileBounded(join(pick.agentDir, "stderr.log"), 4096);
    const otherWorkspaces = [...new Set(matches.slice(1).map((m) => m.repoCwd).filter((w) => w && w !== pick.repoCwd))];
    return {
      isError: false,
      data: {
        agent_id: pick.agentId,
        run_id: pick.runId,
        from_disk: true,
        status: st.status || "stopped",
        role: st.role || ag.role,
        model: st.provider ? `${st.provider}/${st.model}` : (st.model || ag.model),
        cwd: st.cwd || ag.cwd,
        repo_cwd: pick.repoCwd,
        board_id: pick.boardId,
        turns: st.turns || 0,
        tool_calls: st.tool_calls || 0,
        cost_usd: st.cost_usd || 0,
        elapsed_ms: st.wall_ms || 0,
        error: st.error,
        result: truncated.text,
        result_truncated: truncated.truncated,
        events_path: join(pick.agentDir, "events.jsonl"),
        stderr_tail: stderrTail || undefined,
        ...(otherWorkspaces.length > 0 ? { other_workspaces: otherWorkspaces } : {}),
      },
    };
  }

  async function handlePiAbort(rawArgs) {
    const rawId = rawArgs && rawArgs.agent_id;
    const persistAbortedState = (rec) => {
      try {
        if (!rec || !rec.eventsPath) return;
        const aDir = dirname(rec.eventsPath);
        const statePath = join(aDir, "state.json");
        if (existsSync(aDir) && !existsSync(statePath)) {
          writeFileSync(
            statePath,
            `${JSON.stringify({
              status: "aborted",
              id: rec.id,
              run_id: rec.runId,
              role: rec.role,
              host: rec.host,
              remote_cwd: rec.remoteCwd,
              cwd: rec.cwd,
              repo_cwd: rec.cwd,
              board_id: rec.boardId,
              thread: rec.thread,
              session_file: rec.sessionFile,
              wall_ms: Math.max(0, (rec.endedAt || Date.now()) - rec.startedAt),
              turns: rec.turns || 0,
              tool_calls: rec.toolCalls || 0,
              cost_usd: Number((rec.costUsd || 0).toFixed(6)),
              error: rec.error || "aborted by coordinator",
            }, null, 2)}\n`,
            "utf8",
          );
        }
      } catch { /* best-effort */ }
    };
    const abortDetached = async (w) => {
      const bRes = await sendWorkerBusRpc(w.agent_id, "abort", undefined, 1_500);
      if (bRes.ok) return;
      if (w.ipc_endpoint) {
        const res = await sendWorkerIpcCommand(w.ipc_endpoint, { type: "abort" }, 2_000);
        if (res.ok) return;
      }
      await killPidTreeAsync(w.supervisor_pid || w.pid);
    };
    if (rawId === "all") {
      const aborted = [];
      const kills = [];
      const abortedRecs = [];
      for (const rec of agents.values()) {
        if (rec.status === "running" || rec.status === "idle") {
          rec.status = "aborted";
          rec.endedAt = Date.now();
          rec.error = "aborted by coordinator";
          if (rec.boardId) upsertSwarmMember(rec.boardId, rec);
          kills.push(killProcessTreeAsync(rec.child));
          aborted.push(rec.id);
          abortedRecs.push(rec);
        }
      }
      for (const w of getLiveDetachedDiskWorkers()) {
        aborted.push(w.agent_id);
        kills.push(abortDetached(w));
      }
      await Promise.all(kills);
      for (const rec of abortedRecs) persistAbortedState(rec);
      return { isError: false, data: { aborted } };
    }
    const idCheck = validateSafeIdentifier(rawId, "agent_id");
    if (!idCheck.ok) return { isError: true, data: { error: idCheck.error } };
    const rec = agents.get(idCheck.value);
    if (rec) {
      if (rec.status === "running" || rec.status === "idle") {
        rec.status = "aborted";
        rec.endedAt = Date.now();
        rec.error = "aborted by coordinator";
        if (rec.boardId) upsertSwarmMember(rec.boardId, rec);
        await killProcessTreeAsync(rec.child);
        persistAbortedState(rec);
      }
      return { isError: false, data: { agent_id: rec.id, status: rec.status } };
    }
    const liveDisk = getLiveDetachedDiskWorkers().find((w) => w.agent_id.toLowerCase() === idCheck.value.toLowerCase());
    if (liveDisk) {
      await abortDetached(liveDisk);
      return { isError: false, data: { agent_id: liveDisk.agent_id, status: "aborted", detached_ipc: true } };
    }
    return { isError: true, data: { error: `Unknown agent_id "${idCheck.value}"` } };
  }

  function collectWakeCandidates(boardId) {
    const byId = new Map();
    const diskMembers = readSwarmMembers(boardId);
    for (const [id, m] of Object.entries(diskMembers)) {
      if (!m || typeof m !== "object") continue;
      byId.set(id.toLowerCase(), {
        agentId: m.agent_id || id,
        owner: m.owner || undefined,
        status: m.status || "done",
        persistent: m.mode === "rpc",
        sessionFile: m.session_file,
        memberDoc: m,
      });
    }
    for (const rec of agents.values()) {
      if (rec.boardId && rec.boardId !== boardId) continue;
      byId.set(rec.id.toLowerCase(), {
        agentId: rec.id,
        owner: rec.owner || undefined,
        status: rec.status,
        persistent: Boolean(rec.persistent),
        sessionFile: rec.sessionFile,
        liveRec: rec,
      });
    }
    return Array.from(byId.values());
  }

  function wakeDormantMemberFromBoard(boardId, cand, message, wakingSender = "coordinator") {
    const prev = cand.liveRec;
    const disk = cand.memberDoc;
    const role = (prev && prev.role) || (disk && disk.role) || "worker";
    const owner = (prev && prev.owner) || (disk && disk.owner) || (wakingSender && wakingSender !== "user" ? wakingSender : "coordinator");
    const cwd = (prev && prev.cwd) || (disk && disk.cwd) || process.cwd();
    const allowWrite = (prev && prev.allowWrite) || (disk && disk.allow_write) || [];
    const denyCommands = (prev && prev.denyCommands) || (disk && disk.deny_commands) || [];
    const worktreeRoot = (prev && prev.worktreeRoot) || (disk && disk.worktree_root) || undefined;
    const sessionFile = cand.sessionFile;
    if (sessionFile) ensureSessionDecompressed(sessionFile);
    if (!cwd || !existsSync(cwd)) {
      return { ok: false, error: `cwd no longer exists: ${cwd}` };
    }
    const overlap = validateAllowWriteOverlap(
      { role, cwd, worktreeRoot, allowWrite },
      activeWorkersForOverlap(cand.agentId),
      { realpathSync, caseInsensitive: process.platform === "win32" },
    );
    if (!overlap.ok) return { ok: false, error: overlap.error };

    const resumedSpec = {
      instruction: `[Board wakeup from @${wakingSender || "coordinator"}]\n${message}`,
      id: cand.agentId,
      boardId,
      thread: (prev && prev.thread) || (disk && disk.thread) || role,
      owner,
      role,
      model: (prev && (prev.resolvedModel || prev.requestedModel)) || (disk && disk.model) || "auto",
      provider: (prev && prev.provider) || (disk && disk.provider) || undefined,
      thinking: (prev && prev.thinking) || (disk && disk.thinking) || undefined,
      cwd,
      worktreeRoot,
      parentRef: (prev && prev.parentRef) || (disk && disk.parent_ref) || undefined,
      retainWorktree: Boolean((prev && prev.retainWorktree) || (disk && disk.retain_worktree)),
      noCommit: Boolean(prev ? prev.noCommit : (disk ? disk.no_commit : true)),
      allowWrite,
      denyCommands,
      skipRecon: true,
      fallbackOnAbstain: true,
      timeoutMs: undefined,
      maxTurns: undefined,
      maxErrorStreak: 6,
      budgetUsd: undefined,
    };
    // postBrief: false so the waking post itself stays the single board message (no duplicate brief noise).
    launchWorker(cand.agentId, resumedSpec, cwd, resumedSpec.instruction, sessionFile, { postBrief: false });
    return { ok: true, agentId: cand.agentId, mode: "resume" };
  }

  async function handlePiBoardPost(rawArgs) {
    const checked = validateBoardPostArgs(rawArgs);
    if (!checked.ok) return { isError: true, data: { error: checked.error } };
    const { boardId, sender, message, kind, silent, facts } = checked.spec;
    const { entry } = await publishBoardEntryAsync(boardId, { sender, message, kind, silent, facts });
    const styleHint = checkBoardStyleHint(message, facts);

    // Host-agnostic presence registration for non-Antigravity MCP clients (Cursor, Claude Code, VS Code, OpenCode, Pi)
    // when a per-session ID env var is available and no richer host hook already populated origin.
    const hostEnv = resolveHostSessionEnv(process.env);
    if (hostEnv.sessionId) {
      const prevPres = readPresence(fleetHome, hostEnv.sessionId);
      const clientName = (prevPres && prevPres.origin && prevPres.origin.client) || hostEnv.client || mcpClientName || "";
      writePresence(fleetHome, hostEnv.sessionId, {
        board_id: boardId,
        handle: sender.toLowerCase(),
        state: "active",
        ...(clientName ? { origin: { ...(prevPres && prevPres.origin ? prevPres.origin : {}), client: clientName, session_id: hostEnv.sessionId } } : {}),
      });
    }

    // Zero-RAM Dormant @mention Auto-Wake (coordinator/user/worker-owner non-silent message posts only).
    const candidates = collectWakeCandidates(boardId);
    const plan = evaluateBoardAutoWake(entry, candidates, countActiveAgents(), maxConcurrentAgents);
    const byId = new Map(candidates.map((c) => [c.agentId.toLowerCase(), c]));
    const autoWoken = [];
    const autoBlocked = [];

    for (const act of plan.actions) {
      const cand = byId.get(act.agentId.toLowerCase());
      if (!cand) continue;
      if (act.type === "send_input") {
        void handlePiSendInput({ agent_id: act.agentId, message, behavior: "prompt" }).catch(() => {});
        autoWoken.push({ agent_id: act.agentId, mode: "rpc_prompt" });
      } else if (act.type === "resume") {
        const res = wakeDormantMemberFromBoard(boardId, cand, message, sender);
        if (res.ok) {
          autoWoken.push({ agent_id: act.agentId, mode: "session_resume" });
        } else {
          autoBlocked.push({ agent_id: act.agentId, reason: res.error });
          appendBoardEntry(boardId, {
            sender: "system",
            kind: "system",
            message: `@${sender} Auto-wake blocked for @${act.agentId}: ${res.error}`,
          });
        }
      } else if (act.type === "blocked") {
        autoBlocked.push({ agent_id: act.agentId, reason: act.reason });
        appendBoardEntry(boardId, {
          sender: "system",
          kind: "system",
          message: `@${sender} Auto-wake skipped for @${act.agentId}: ${act.reason}`,
        });
      }
    }

    return {
      isError: false,
      data: {
        board_id: boardId,
        entry,
        ...(styleHint ? { style_hint: styleHint } : {}),
        ...(autoWoken.length > 0 ? { auto_woken: autoWoken } : {}),
        ...(autoBlocked.length > 0 ? { auto_wake_blocked: autoBlocked } : {}),
      },
    };
  }

  function handlePiBoardRead(rawArgs) {
    const checked = validateBoardReadArgs(rawArgs);
    if (!checked.ok) return { isError: true, data: { error: checked.error } };
    const { boardId, sinceOffset, limit, mention, format } = checked.spec;
    const boardFile = getBoardFilePath(fleetHome, boardId);
    const range = readBoardRange(boardFile, sinceOffset);
    let fileSize = range.nextOffset;
    try { fileSize = existsSync(boardFile) ? statSync(boardFile).size : fileSize; } catch { /* ignore */ }
    writeBoardCursorMonotonic(fleetHome, getMcpBoardCursorKey(boardId), range.nextOffset, fileSize);
    const filtered = filterBoardEntries(range.entries, { limit, mention });
    const payload = {
      board_id: boardId,
      next_offset: range.nextOffset,
      truncated: filtered.truncated,
      entries: filtered.entries,
    };
    if (format === "compact") {
      const header = `board=${boardId} next_offset=${range.nextOffset} count=${filtered.entries.length}${filtered.truncated ? " truncated=true" : ""}`;
      const body = filtered.entries.length > 0
        ? `${header}\n${filtered.entries.map(formatBoardEntryCompact).join("\n")}`
        : header;
      return {
        isError: false,
        text: body,
        structuredContent: { ...payload, format: "compact" },
        data: { ...payload, format: "compact", text: body },
      };
    }
    return {
      isError: false,
      data: payload,
    };
  }

  function handlePiRoute(rawArgs) {
    if (!rawArgs || typeof rawArgs !== "object" || typeof rawArgs.instruction !== "string" || !rawArgs.instruction.trim()) {
      return { isError: true, data: { error: "instruction must be a non-empty string" } };
    }
    const baseCwd = resolve(typeof rawArgs.cwd === "string" && rawArgs.cwd.trim() ? rawArgs.cwd.trim() : process.cwd());
    if (!existsSync(baseCwd)) {
      return { isError: true, data: { error: `cwd does not exist: ${baseCwd}` } };
    }
    const routing = loadModelRouting(agentDir);
    const res = routeTask({
      instruction: rawArgs.instruction.trim(),
      role: typeof rawArgs.role === "string" ? rawArgs.role : undefined,
      cwd: baseCwd,
      verifyCmd: typeof rawArgs.verify_cmd === "string" ? rawArgs.verify_cmd : undefined,
      provider: typeof rawArgs.provider === "string" ? rawArgs.provider : undefined,
      thinking: typeof rawArgs.thinking === "string" ? rawArgs.thinking : undefined,
      budgetUsd: typeof rawArgs.budget_usd === "number" ? rawArgs.budget_usd : undefined,
      skipReconCheck: Boolean(rawArgs.skip_recon),
      agentDir,
      fleetHome,
      routing,
    });
    const out = { ...res };
    delete out.phi;
    delete out.sfPhi;
    return { isError: false, data: out };
  }

  function handlePiModels(rawArgs) {
    const filter = rawArgs && typeof rawArgs.filter === "string" ? rawArgs.filter.trim() : undefined;
    const routing = loadModelRouting(agentDir);
    const store = readJsonSafe(join(agentDir, "models-store.json")) || {};
    return {
      isError: false,
      data: {
        table: formatSubagentModelsTable(routing, store, filter),
        routing,
      },
    };
  }

  function buildUiSnapshot(includeDiskRuns = true, busSnap = null) {
    const liveAgents = Array.from(agents.values()).map((r) => summarizeAgent(r, false));
    const liveById = new Map(liveAgents.map((a) => [String(a.agent_id || "").toLowerCase(), a]));
    if (busSnap && Array.isArray(busSnap.workers)) {
      for (const bw of busSnap.workers) {
        if (!bw || !bw.id) continue;
        const key = String(bw.id).toLowerCase();
        const existing = liveById.get(key);
        if (existing) {
          if (typeof bw.turns === "number" && bw.turns > (existing.turns || 0)) existing.turns = bw.turns;
          if (typeof bw.tool_calls === "number" && bw.tool_calls > (existing.tool_calls || 0)) existing.tool_calls = bw.tool_calls;
          if (typeof bw.cost_usd === "number" && bw.cost_usd > (existing.cost_usd || 0)) existing.cost_usd = bw.cost_usd;
          if (bw.last_tool) existing.last_tool = bw.last_tool;
          existing.bus_connected = true;
        } else {
          const item = {
            agent_id: bw.id,
            run_id: bw.run_id || "",
            mode: "rpc",
            status: bw.status || "running",
            role: bw.role || "worker",
            owner: bw.owner || "coordinator",
            ...(bw.host ? { host: bw.host } : {}),
            model: bw.model || "",
            task_title: bw.id,
            thread: bw.thread || bw.role || "General",
            cwd: bw.cwd || "",
            repo_cwd: bw.cwd || "",
            board_id: bw.board_id || "",
            allow_write: Array.isArray(bw.allow_write) && bw.allow_write.length > 0 ? bw.allow_write : undefined,
            started_at: new Date(bw.started_ms || Date.now()).toISOString(),
            updated_at: new Date(bw.updated_ms || Date.now()).toISOString(),
            elapsed_ms: Math.max(0, Date.now() - (bw.started_ms || Date.now())),
            turns: bw.turns || 0,
            tool_calls: bw.tool_calls || 0,
            cost_usd: bw.cost_usd || 0,
            last_tool: bw.last_tool || undefined,
            detached_ipc: true,
            bus_connected: true,
          };
          liveAgents.push(item);
          liveById.set(key, item);
        }
      }
    }
    for (const w of getLiveDetachedDiskWorkers()) {
      if (liveById.has(String(w.agent_id || "").toLowerCase())) continue;
      liveAgents.push({
        agent_id: w.agent_id,
        run_id: w.run_id,
        mode: w.mode,
        persistent: w.persistent,
        status: w.status,
        role: w.role,
        owner: w.owner,
        model: w.model,
        task_title: w.agent_id,
        thread: w.thread,
        cwd: w.cwd,
        repo_cwd: w.repo_cwd,
        board_id: w.board_id,
        session_file: w.session_file,
        events_path: w.events_path,
        allow_write: w.allow_write.length > 0 ? w.allow_write : undefined,
        deny_commands: w.deny_commands.length > 0 ? w.deny_commands : undefined,
        no_commit: w.no_commit || undefined,
        worktree: w.worktree,
        branch: w.branch,
        started_at: new Date(w.started_at_ms).toISOString(),
        updated_at: new Date().toISOString(),
        elapsed_ms: Math.max(0, Date.now() - w.started_at_ms),
        turns: w.turns,
        tool_calls: w.tool_calls,
        cost_usd: w.cost_usd,
        last_tool: w.last_tool,
        detached_ipc: true,
      });
    }
    let runningCount = 0;
    let idleCount = 0;
    let settledCount = 0;
    let errorCount = 0;
    let totalCostUsd = 0;
    let totalTurns = 0;
    let totalToolCalls = 0;
    const costByProvider = {};
    const ownership = [];

    for (const a of liveAgents) {
      if (a.status === "running") runningCount += 1;
      else if (a.status === "idle") idleCount += 1;
      else settledCount += 1;
      if (a.status === "error" || a.status === "timeout" || a.status === "stalled" || a.status === "verify_failed") {
        errorCount += 1;
      }
      totalCostUsd += a.cost_usd || 0;
      totalTurns += a.turns || 0;
      totalToolCalls += a.tool_calls || 0;
      const prov = typeof a.model === "string" && a.model.includes("/") ? a.model.split("/")[0] : "auto";
      costByProvider[prov] = Number(((costByProvider[prov] || 0) + (a.cost_usd || 0)).toFixed(6));
      if (a.allow_write || a.deny_commands || a.worktree) {
        ownership.push({
          agent_id: a.agent_id,
          status: a.status,
          role: a.role,
          cwd: a.cwd,
          repo_cwd: a.repo_cwd || a.cwd,
          worktree: a.worktree,
          branch: a.branch,
          allow_write: a.allow_write || [],
          deny_commands: a.deny_commands || [],
          no_commit: Boolean(a.no_commit),
        });
      }
    }

    const boards = listDiskBoards(fleetHome);
    const diskRuns = includeDiskRuns ? listDiskRuns(fleetHome) : [];
    const seenLive = new Set(liveAgents.map((a) => `${a.run_id || ""}::${a.agent_id}`));
    // Reverse liveAgents (Map insertion order is oldest-first) so newest-spawned wins same-ms tiebreaks.
    const mergedRecent = [...liveAgents].reverse();
    for (const run of diskRuns) {
      for (const da of run.agents) {
        const key = `${da.run_id || ""}::${da.agent_id}`;
        if (!seenLive.has(key)) mergedRecent.push(da);
      }
    }
    const isActiveStatus = (st) => st === "running" || st === "idle";
    const recencyMs = (a) => {
      const raw = a && (a.updated_at || a.ended_at || a.started_at);
      const t = raw ? Date.parse(raw) : 0;
      return Number.isFinite(t) ? t : 0;
    };
    // Active (running/idle) ALWAYS first, then newest runs descending — never bury live workers behind old history!
    mergedRecent.sort((a, b) => {
      const aAct = isActiveStatus(a.status) ? 1 : 0;
      const bAct = isActiveStatus(b.status) ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      return recencyMs(b) - recencyMs(a);
    });
    const activeRecent = mergedRecent.filter((a) => isActiveStatus(a.status));
    const settledRecent = mergedRecent.filter((a) => !isActiveStatus(a.status)).slice(0, 40);
    const recentAgents = [...activeRecent, ...settledRecent];

    const firstCwd = (recentAgents[0] && recentAgents[0].cwd) || "";
    const workspaceName = firstCwd
      ? String(firstCwd).replace(/[\\/]+$/, "").split(/[\\/]/).pop() || ""
      : "";
    const activeBoardId = boards[0] ? boards[0].board_id : deriveSwarmSlug(firstCwd, "");
    const activePlan = readSwarmPlan(activeBoardId);
    const activeMembers = readSwarmMembers(activeBoardId);
    const uiPrefs = readUiPrefs(fleetHome);
    const hostWorkspaces = [...hostWorkspaceRoots];
    const activeHookWs = readActiveWorkspace(fleetHome);
    if (activeHookWs && activeHookWs.workspace && !hostWorkspaces.includes(activeHookWs.workspace)) {
      hostWorkspaces.push(activeHookWs.workspace);
    }
    if (hostWorkspaces.length === 0) {
      // Only include process.cwd() as a host hint when it matches an existing known workspace/board.
      const procCwd = resolve(process.cwd()).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
      const knownPaths = new Set();
      for (const a of recentAgents) {
        const p = String(a.repo_cwd || a.cwd || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
        if (p) knownPaths.add(p);
      }
      for (const b of boards) {
        const p = String(b.repo_cwd || b.cwd || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
        if (p) knownPaths.add(p);
      }
      if (knownPaths.has(procCwd)) hostWorkspaces.push(resolve(process.cwd()));
    }
    const sessions = listPresence(fleetHome, 32);
    const serverStale = isServerStale();
    const busMeta = useBus ? readBusMeta(fleetHome) : null;
    const busInfo = busMeta && busMeta.sse_origin && busMeta.auth_token
      ? {
          connected: Boolean(busSnap),
          version: busMeta.version,
          pid: busMeta.pid,
          sse_origin: busMeta.sse_origin,
          sse_url: `${busMeta.sse_origin}/events?token=${encodeURIComponent(busMeta.auth_token)}`,
        }
      : (busSnap ? { connected: true } : undefined);
    return {
      ts: new Date().toISOString(),
      server_version: SERVER_VERSION,
      ...(serverStale ? { server_stale: true } : {}),
      ...(busInfo ? { bus: busInfo } : {}),
      ...(mcpClientName ? { mcp_client: mcpClientName } : {}),
      active_board_id: activeBoardId,
      host_workspaces: hostWorkspaces,
      ui_prefs: uiPrefs,
      sessions,
      meta: {
        title: (activePlan && activePlan.goal && activePlan.goal.title) || swarmMeta.title || workspaceName || "Pi Swarm",
        goal: (activePlan && activePlan.goal && activePlan.goal.line) || swarmMeta.goal || "",
      },
      plan: activePlan || undefined,
      members: activeMembers,
      kpis: {
        active: runningCount + idleCount,
        running: runningCount,
        idle: idleCount,
        settled: settledCount,
        errors: errorCount,
        max_concurrent: maxConcurrentAgents,
        total_cost_usd: Number(totalCostUsd.toFixed(6)),
        total_turns: totalTurns,
        total_tool_calls: totalToolCalls,
        cost_by_provider: costByProvider,
      },
      live_agents: liveAgents,
      recent_agents: recentAgents,
      ownership,
      boards,
      disk_runs: diskRuns,
    };
  }

  async function fetchBusSnapshotFast() {
    if (!useBus) return null;
    try {
      const r = await busRequest(fleetHome, { type: "snapshot" }, { autoStart: true, timeoutMs: 350 });
      return r.ok && r.response ? r.response : null;
    } catch {
      return null;
    }
  }

  async function handlePiOpenUi(rawArgs) {
    let planChanged = false;
    if (rawArgs && typeof rawArgs.title === "string" && rawArgs.title.trim()) {
      swarmMeta.title = rawArgs.title.trim();
      planChanged = true;
    }
    if (rawArgs && typeof rawArgs.goal === "string" && rawArgs.goal.trim()) {
      swarmMeta.goal = rawArgs.goal.trim();
      planChanged = true;
    }
    if (planChanged) {
      const targetBoardId = (rawArgs && typeof rawArgs.board_id === "string" && rawArgs.board_id.trim())
        || (listDiskBoards(fleetHome)[0] && listDiskBoards(fleetHome)[0].board_id)
        || "default";
      upsertSwarmPlan(targetBoardId, { title: swarmMeta.title, goal: swarmMeta.goal });
    }
    const busSnap = await fetchBusSnapshotFast();
    const snap = buildUiSnapshot(true, busSnap);
    const focusBoard = rawArgs && typeof rawArgs.board_id === "string" ? rawArgs.board_id.trim() : undefined;
    const focusCwd = rawArgs && typeof rawArgs.cwd === "string" ? rawArgs.cwd.trim() : undefined;
    const focusAgent = rawArgs && typeof rawArgs.agent_id === "string" ? rawArgs.agent_id.trim() : undefined;
    const text =
      `Pi Swarm UI ready — ${snap.kpis.active}/${snap.kpis.max_concurrent} active ` +
      `(${snap.kpis.running} running, ${snap.kpis.idle} idle RPC, ${snap.kpis.settled} settled, $${snap.kpis.total_cost_usd.toFixed(4)} total, ${snap.boards.length} board(s)).`;
    return {
      isError: false,
      text,
      structuredContent: {
        focus_board_id: focusBoard,
        focus_cwd: focusCwd,
        focus_agent_id: focusAgent,
        ...snap,
      },
    };
  }

  async function handlePiUiSnapshot(rawArgs) {
    const includeDisk = !(rawArgs && rawArgs.include_disk_runs === false);
    const busSnap = await fetchBusSnapshotFast();
    const snap = buildUiSnapshot(includeDisk, busSnap);
    return {
      isError: false,
      text: `${snap.live_agents.length} live agent(s), ${snap.boards.length} board(s)`,
      structuredContent: snap,
    };
  }

  async function handlePiUiWorkerDetail(rawArgs) {
    const idCheck = validateSafeIdentifier(rawArgs && rawArgs.agent_id, "agent_id");
    if (!idCheck.ok) return { isError: true, data: { error: idCheck.error } };
    const agentId = idCheck.value;
    const runId = rawArgs && typeof rawArgs.run_id === "string" ? rawArgs.run_id.trim() : "";
    const eventsOffset = rawArgs && Number.isInteger(rawArgs.events_offset) && rawArgs.events_offset >= 0 ? rawArgs.events_offset : 0;
    const includeDiff = Boolean(rawArgs && rawArgs.include_diff);

    const liveRec = agents.get(agentId);
    if (liveRec && (!runId || liveRec.runId === runId)) {
      const ev = readWorkerEventsRange(liveRec.eventsPath, eventsOffset);
      // Only spawn git.exe when the user is actually inspecting the Scoped Diff tab!
      const git = includeDiff ? await collectScopedGitSummary(liveRec, true) : undefined;
      const resultText = liveRec.result || liveRec.partialStreamText || ev.streamTail || "";
      const imgPaths = extractImagePathsFromText(resultText, 4);
      const artifacts = loadImageArtifacts(imgPaths, 4);
      const detail = {
        agent: summarizeAgent(liveRec, false),
        events: ev.items,
        next_events_offset: ev.nextOffset,
        stream_chars: liveRec.streamChars || ev.streamChars || 0,
        stream_tail: ev.streamTail || "",
        result: truncateResultText(resultText, MAX_RESULT_CHARS).text,
        partial_result: Boolean(liveRec.partialResult || (!liveRec.result && Boolean(liveRec.partialStreamText || ev.streamTail))),
        stderr_tail: liveRec.stderrTail || "",
        git,
        artifacts,
      };
      return { isError: false, text: `Detail for ${agentId}`, structuredContent: detail };
    }

    // Fallback to disk-persisted historical run
    if (runId) {
      const runCheck = validateSafeIdentifier(runId, "run_id");
      if (!runCheck.ok) return { isError: true, data: { error: runCheck.error } };
      const aDir = join(fleetHome, "runs", runCheck.value, "agents", agentId);
      if (existsSync(aDir)) {
        const stateDoc = readJsonSafe(join(aDir, "state.json")) || {};
        const agentDoc = readJsonSafe(join(aDir, "agent.json")) || {};
        const ev = readWorkerEventsRange(join(aDir, "events.jsonl"), eventsOffset);
        const resultText = readTailFileBounded(join(aDir, "result.md"), MAX_RESULT_CHARS) || stateDoc.result || ev.streamTail || "";
        const stderrTail = readTailFileBounded(join(aDir, "stderr.log"), 8192);
        const instruction = readTailFileBounded(join(aDir, "instruction.md"), 16384);
        const artifacts = loadImageArtifacts(extractImagePathsFromText(resultText, 4), 4);
        const detail = {
          agent: {
            agent_id: stateDoc.id || agentDoc.id || agentId,
            run_id: runCheck.value,
            mode: runCheck.value.startsWith("rpc-") ? "rpc" : "oneshot",
            status: stateDoc.status || "unknown",
            role: stateDoc.role || agentDoc.role,
            model: stateDoc.provider ? `${stateDoc.provider}/${stateDoc.model}` : (stateDoc.model || agentDoc.model),
            cwd: stateDoc.cwd || agentDoc.cwd,
            worktree: stateDoc.worktree || agentDoc.worktree,
            branch: stateDoc.branch || agentDoc.branch,
            session_file: stateDoc.session_file || undefined,
            events_path: join(aDir, "events.jsonl"),
            allow_write: agentDoc.allowWrite || [],
            turns: stateDoc.turns || 0,
            tool_calls: stateDoc.tool_calls || 0,
            stream_chars: stateDoc.stream_chars || ev.streamChars || 0,
            partial_result: Boolean(stateDoc.partial_result || (!stateDoc.result && Boolean(ev.streamTail))),
            cost_usd: stateDoc.cost_usd || 0,
            elapsed_ms: stateDoc.wall_ms || 0,
            error: stateDoc.error,
            from_disk: true,
          },
          events: ev.items,
          next_events_offset: ev.nextOffset,
          stream_chars: stateDoc.stream_chars || ev.streamChars || 0,
          stream_tail: ev.streamTail || "",
          result: resultText,
          partial_result: Boolean(stateDoc.partial_result || (!stateDoc.result && Boolean(ev.streamTail))),
          instruction,
          stderr_tail: stderrTail,
          artifacts,
        };
        return { isError: false, text: `Historical detail for ${agentId}`, structuredContent: detail };
      }
    }

    return { isError: true, data: { error: `Unknown agent_id "${agentId}"` } };
  }

  function handlePiUiBoardTail(rawArgs) {
    const checked = validateUiBoardTailArgs(rawArgs);
    if (!checked.ok) return { isError: true, data: { error: checked.error } };
    const { boardId, sinceOffset, limit, mention } = checked.spec;
    const boardFile = getBoardFilePath(fleetHome, boardId);
    const range = readBoardRange(boardFile, sinceOffset);
    const filtered = filterBoardEntries(range.entries, {
      limit,
      mention,
      maxLimit: MAX_UI_BOARD_READ_LIMIT,
    });
    const allImgs = [];
    for (const e of filtered.entries) {
      for (const p of extractImagePathsFromText(e.message, 4)) {
        if (allImgs.length < 4 && !allImgs.includes(p)) allImgs.push(p);
      }
    }
    const artifacts = loadImageArtifacts(allImgs, 4);
    const activeLocks = sinceOffset === 0 ? computeActiveLocks(range.entries) : undefined;
    return {
      isError: false,
      text: `${filtered.entries.length} board entry(ies)`,
      structuredContent: {
        board_id: boardId,
        next_offset: range.nextOffset,
        truncated: filtered.truncated,
        entries: filtered.entries,
        ...(activeLocks ? { active_locks: activeLocks } : {}),
        artifacts,
      },
    };
  }

  async function handlePiUiAction(rawArgs) {
    const checked = validateUiActionArgs(rawArgs);
    if (!checked.ok) return { isError: true, data: { error: checked.error } };
    const { action, params } = checked;
    if (action === "set_workspace") {
      const selectedWorkspace = typeof params.workspace === "string" ? params.workspace.trim() : "";
      const saved = writeUiPrefs(fleetHome, { selected_workspace: selectedWorkspace });
      return {
        isError: false,
        text: "Action set_workspace ok",
        structuredContent: { action, selected_workspace: selectedWorkspace, ui_prefs: saved },
      };
    }
    let res;
    if (action === "board_post") res = await handlePiBoardPost(params);
    else if (action === "send_input") res = await handlePiSendInput(params);
    else if (action === "resume") res = handlePiResume(params);
    else if (action === "abort") res = await handlePiAbort({ agent_id: params.agent_id });
    else if (action === "abort_all") res = await handlePiAbort({ agent_id: "all" });
    else if (action === "close") res = await handlePiClose({ agent_id: params.agent_id });
    else res = await handlePiClose({ agent_id: "all" });
    if (res.isError) return res;
    return {
      isError: false,
      text: `Action ${action} ok`,
      structuredContent: { action, ...res.data },
    };
  }

  async function dispatchToolCall(name, args) {
    switch (name) {
      case "pi_spawn": return handlePiSpawn(args);
      case "pi_resume": return handlePiResume(args);
      case "pi_send_input": return handlePiSendInput(args);
      case "pi_close": return handlePiClose(args);
      case "pi_wait": return handlePiWait(args);
      case "pi_status": return handlePiStatus(args);
      case "pi_list": return handlePiList(args);
      case "pi_result": return handlePiResult(args);
      case "pi_abort": return handlePiAbort(args);
      case "pi_board_post": return handlePiBoardPost(args);
      case "pi_board_read": return handlePiBoardRead(args);
      case "pi_route": return handlePiRoute(args);
      case "pi_models": return handlePiModels(args);
      case "pi_open_ui": return handlePiOpenUi(args);
      case "pi_ui_snapshot": return handlePiUiSnapshot(args);
      case "pi_ui_worker_detail": return handlePiUiWorkerDetail(args);
      case "pi_ui_board_tail": return handlePiUiBoardTail(args);
      case "pi_ui_action": return handlePiUiAction(args);
      default: return null;
    }
  }

  async function handleJsonRpcMessage(msg) {
    if (msg.isNotification) {
      if (msg.method === "notifications/initialized" || msg.method === "notifications/roots/list_changed") {
        void refreshHostRoots();
      }
      return null;
    }
    const { id, method, params } = msg;

    if (method === "initialize") {
      clientSupportsRoots = Boolean(params && params.capabilities && params.capabilities.roots);
      if (params && params.clientInfo && typeof params.clientInfo.name === "string" && params.clientInfo.name.trim()) {
        mcpClientName = params.clientInfo.name.trim();
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiateProtocolVersion(params.protocolVersion),
          capabilities: { tools: { listChanged: true }, resources: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      };
    }
    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (method === "resources/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: UI_RESOURCE_URI,
              name: "Pi Swarm UI",
              description: "Interactive Pi Swarm dashboard for Antigravity side pane and sidebar.",
              mimeType: UI_RESOURCE_MIME,
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        },
      };
    }
    if (method === "resources/read") {
      const uri = typeof params.uri === "string" ? params.uri : "";
      if (uri !== UI_RESOURCE_URI) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown resource URI: ${uri}` },
        };
      }
      const htmlPath = resolveUiAppHtmlPath(uiAppHtmlPath);
      if (!htmlPath) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: "Pi Swarm UI bundle dist/app.html not found; rerun install.ps1 / build-ui.mjs." },
        };
      }
      const html = readFileSync(htmlPath, "utf8");
      const busMeta = useBus ? readBusMeta(fleetHome) : null;
      const uiMeta = busMeta && typeof busMeta.sse_origin === "string" && /^http:\/\/127\.0\.0\.1:\d+$/.test(busMeta.sse_origin)
        ? { prefersBorder: false, csp: { connectDomains: [busMeta.sse_origin] } }
        : { prefersBorder: false };
      return {
        jsonrpc: "2.0",
        id,
        result: {
          contents: [
            {
              uri: UI_RESOURCE_URI,
              mimeType: UI_RESOURCE_MIME,
              text: html,
              _meta: { ui: uiMeta },
            },
          ],
        },
      };
    }
    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: TOOL_DEFINITIONS } };
    }
    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      const toolArgs = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
      const outcome = await dispatchToolCall(toolName, toolArgs);
      if (outcome === null) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` },
        };
      }
      const text = outcome.text !== undefined ? outcome.text : JSON.stringify(outcome.data, null, 2);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text }],
          ...(outcome.structuredContent !== undefined ? { structuredContent: outcome.structuredContent } : {}),
          ...(outcome.isError ? { isError: true } : {}),
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  async function shutdown(shutdownOpts = {}) {
    clearTimeout(gcTimer);
    clearInterval(gcInterval);
    const preserveWorkers = Boolean(shutdownOpts && shutdownOpts.preserveWorkers);
    const kills = [];
    const abortedRecs = [];
    for (const rec of agents.values()) {
      const keepAlive = preserveWorkers || Boolean(rec.detached);
      if (rec.status === "running" || rec.status === "idle") {
        if (keepAlive) {
          // Detach listeners and let detached OS workers keep running uninterrupted across hot-swaps/restarts!
          try { rec.child?.stdout?.removeAllListeners("data"); } catch { /* ignore */ }
          try { rec.child?.stderr?.removeAllListeners("data"); } catch { /* ignore */ }
          try { rec.child?.unref?.(); } catch { /* ignore */ }
          continue;
        }
        rec.status = "aborted";
        rec.error = "MCP server shutting down";
        rec.endedAt = Date.now();
        abortedRecs.push(rec);
        kills.push(killProcessTreeAsync(rec.child));
      }
      if (!keepAlive && rec.instFile) {
        try {
          unlinkSync(rec.instFile);
        } catch {
          /* ignore */
        }
      }
    }
    // 1. Terminate paid child streams FIRST so we never hang before kill.
    await Promise.all(kills);
    // 2. Fast (<1ms) state.json write for aborted workers so no orphaned_no_state runs linger.
    for (const rec of abortedRecs) {
      try {
        if (rec.boardId) upsertSwarmMember(rec.boardId, rec);
        if (rec.eventsPath) {
          const aDir = dirname(rec.eventsPath);
          const statePath = join(aDir, "state.json");
          if (existsSync(aDir) && !existsSync(statePath)) {
            writeFileSync(
              statePath,
              `${JSON.stringify({
                status: "aborted",
                id: rec.id,
                run_id: rec.runId,
                role: rec.role,
                cwd: rec.cwd,
                repo_cwd: rec.cwd,
                board_id: rec.boardId,
                thread: rec.thread,
                session_file: rec.sessionFile,
                wall_ms: Math.max(0, (rec.endedAt || Date.now()) - rec.startedAt),
                turns: rec.turns || 0,
                tool_calls: rec.toolCalls || 0,
                cost_usd: Number((rec.costUsd || 0).toFixed(6)),
                error: rec.error,
              }, null, 2)}\n`,
              "utf8",
            );
          }
        }
      } catch {
        /* best-effort fast shutdown persistence */
      }
    }
  }

  return { handleJsonRpcMessage, shutdown, agents, exportSessionState, isServerStale };
}

function runMcpServer(options = {}) {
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

  const dispatcher = createMcpDispatcher({ ...options, sendClientRequest });

  return new Promise((resolveExit) => {
    const finalize = async () => {
      if (closed) return;
      closed = true;
      for (const [, p] of pendingClientReqs) p.reject(new Error("MCP server closed"));
      pendingClientReqs.clear();
      await dispatcher.shutdown();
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
          /* fall through to parseJsonRpcLine */
        }
      }
      const parsed = parseJsonRpcLine(line);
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
}

if (require.main === module) {
  runMcpServer().then((code) => process.exit(code));
}

module.exports = {
  TOOL_DEFINITIONS,
  createMcpDispatcher,
  runMcpServer,
  readContextSliceBounded,
};
