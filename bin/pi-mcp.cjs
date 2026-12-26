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
const { dirname, isAbsolute, join, relative, resolve } = require("node:path");
const {
  DEFAULT_BOARD_READ_LIMIT,
  MAX_BOARD_READ_LIMIT,
  MAX_CONCURRENT_AGENTS,
  MAX_CONTEXT_FILE_BYTES,
  MAX_CONTEXT_SOURCE_BYTES,
  MAX_JSONRPC_LINE_BYTES,
  MAX_RESULT_CHARS,
  MAX_TOTAL_CONTEXT_BYTES,
  buildRpcSendCommand,
  buildRpcWorkerArgv,
  buildSubagentCliArgsFromSpawn,
  extractBoardMentions,
  filterBoardEntries,
  formatContextSlice,
  hasBinaryNulByte,
  negotiateProtocolVersion,
  parseBoardBuffer,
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
} = require("./pi-mcp-policy.cjs");
const { loadModelRouting } = require("./pi-subagent.cjs");
const { parseArmKey, routeTask } = require("./pi-router.cjs");
const {
  evaluateLiveRunawayLimit,
  formatSubagentModelsTable,
  resolveSubagentCliModelAndThinking,
} = require("./pi-subagent-policy.cjs");

const SERVER_NAME = "pi-orchestrator";
const SERVER_VERSION = "1.1.0";
const MAX_BOARD_WINDOW_BYTES = 512 * 1024;
const CONTEXT_CHUNK_BYTES = 64 * 1024;
const MAX_EVENT_RING = 20;
const MAX_STDOUT_BUFFER_BYTES = MAX_JSONRPC_LINE_BYTES;
const GIT_DIFF_TIMEOUT_MS = 5_000;
const RPC_ACK_TIMEOUT_MS = 30_000;
const BOARD_POLL_FALLBACK_MS = 500;
const GLOB_META_RE = /[*?[]/;

function getAgentDir() {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function getFleetHome() {
  return process.env.PI_FLEET_HOME || join(homedir(), ".pi", "fleet");
}

function getBoardFilePath(fleetHome, boardId) {
  return join(fleetHome, "boards", `${boardId}.jsonl`);
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

function readBoardRange(boardFile, sinceOffset) {
  const requested = Number.isInteger(sinceOffset) && sinceOffset >= 0 ? sinceOffset : 0;
  if (!existsSync(boardFile)) return { entries: [], nextOffset: requested };
  let size = 0;
  try {
    size = statSync(boardFile).size;
  } catch {
    return { entries: [], nextOffset: requested };
  }
  if (size <= requested) return { entries: [], nextOffset: requested };

  const unread = size - requested;
  let readStart = requested;
  let droppedPartialHead = false;
  if (unread > MAX_BOARD_WINDOW_BYTES) {
    readStart = size - MAX_BOARD_WINDOW_BYTES;
    droppedPartialHead = true;
  }
  const bytesToRead = size - readStart;
  const buf = Buffer.allocUnsafe(bytesToRead);
  let fd;
  try {
    fd = openSync(boardFile, "r");
    let total = 0;
    while (total < bytesToRead) {
      const n = readSync(fd, buf, total, bytesToRead - total, readStart + total);
      if (n <= 0) break;
      total += n;
    }
    return parseBoardBuffer(buf.subarray(0, total), readStart, droppedPartialHead);
  } catch {
    return { entries: [], nextOffset: requested };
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

async function collectScopedGitSummary(rec) {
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
  const [statOut, statusOut] = await Promise.all([
    execGitAsync(["diff", "--stat", "HEAD", ...pathArgs], targetCwd),
    execGitAsync(["status", "--porcelain", ...pathArgs], targetCwd),
  ]);
  if (statOut === null && statusOut === null) return undefined;

  const filesChanged = [];
  if (statusOut) {
    for (const raw of statusOut.split(/\r?\n/)) {
      if (raw.length < 4) continue;
      filesChanged.push(raw.slice(3).trim());
    }
  }
  return {
    scoped_paths: concreteScopes.length > 0 ? concreteScopes : undefined,
    files_changed: filesChanged,
    diff_stat: (statOut || "").trim() || undefined,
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
        timeout_ms: { type: "integer", description: "Hard runtime timeout in ms (1000..86400000)." },
        max_turns: { type: "integer", description: "Runaway turn cap (1..500)." },
        max_error_streak: { type: "integer", description: "Consecutive tool-error circuit breaker (1..50)." },
        budget_usd: { type: "number", description: "Max USD cost budget (0.001..1000)." },
        skip_recon: { type: "boolean", description: "Skip router Channel-4 recon check when brief is already scoped." },
        fallback_on_abstain: { type: "boolean", description: "Run safest eligible arm instead of abstaining." },
        board_id: { type: "string", description: "Optional shared swarm board ID. Enables board_post/board_read and automatic turn_end @self/@all inbox push." },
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
        timeout_ms: { type: "integer" },
        max_turns: { type: "integer" },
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
      "Send a live mid-flight steer, follow_up, or new prompt directly to a persistent (--mode rpc) Pi worker without respawning it.",
    inputSchema: {
      type: "object",
      required: ["agent_id", "message"],
      properties: {
        agent_id: { type: "string" },
        message: { type: "string" },
        behavior: { type: "string", enum: ["steer", "follow_up", "prompt"], description: 'Delivery behavior when worker is streaming ("steer" default, "follow_up", or "prompt"). When idle, starts a new turn.' },
      },
    },
  },
  {
    name: "pi_close",
    description: 'Gracefully close a persistent (--mode rpc) Pi worker by closing stdin (flushes session/OAuth/bash children), or pass "all" to close all persistent workers.',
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
      'Wait (event-driven, zero polling) for one or more Pi subagents to settle (or become idle for persistent RPC workers), bounded by timeout_ms (default 60000, max 120000). Optionally pass board_id to wake immediately on @coordinator or @all board messages (outcome: "board_message").',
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
    description: "Lock-free O(1) append of a message (status, brief update, or @mention / @all) to a shared swarm board readable by all workers sharing board_id.",
    inputSchema: {
      type: "object",
      required: ["board_id", "message"],
      properties: {
        board_id: { type: "string" },
        sender: { type: "string", description: 'Sender label (default: "coordinator").' },
        message: { type: "string" },
      },
    },
  },
  {
    name: "pi_board_read",
    description: "O(Δ) byte-offset read of a shared swarm board starting from since_offset (returns next_offset). Matches @all when filtering by mention.",
    inputSchema: {
      type: "object",
      required: ["board_id"],
      properties: {
        board_id: { type: "string" },
        since_offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: MAX_BOARD_READ_LIMIT, description: `Max entries (default ${DEFAULT_BOARD_READ_LIMIT}).` },
        mention: { type: "string" },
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
];

function createMcpDispatcher(options = {}) {
  const fleetHome = options.fleetHome || getFleetHome();
  const agentDir = options.agentDir || getAgentDir();
  const spawnChildFn = options.spawnChildFn || defaultSpawnSubagentProcess;
  const spawnRpcChildFn = options.spawnRpcChildFn || defaultSpawnRpcProcess;
  const agents = new Map();
  let seqCounter = 0;

  function defaultSpawnSubagentProcess(cliArgs, opts) {
    const wrapperPath = join(__dirname, "pi-wrapper.cjs");
    return spawn(process.execPath, [wrapperPath, "subagent", ...cliArgs], {
      cwd: opts.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
      env: opts.env,
    });
  }

  function defaultSpawnRpcProcess(rpcArgv, opts) {
    const wrapperPath = join(__dirname, "pi-wrapper.cjs");
    return spawn(process.execPath, [wrapperPath, ...rpcArgv], {
      cwd: opts.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
      env: opts.env,
    });
  }

  function countActiveAgents() {
    let n = 0;
    for (const rec of agents.values()) {
      if (rec.status === "running" || rec.status === "idle") n += 1;
    }
    return n;
  }

  function activeWorkersForOverlap(excludeAgentId) {
    const out = [];
    for (const rec of agents.values()) {
      if (rec.id === excludeAgentId) continue;
      if (rec.status !== "running" && rec.status !== "idle") continue;
      out.push({
        id: rec.id,
        role: rec.role,
        cwd: rec.cwd,
        worktreeRoot: rec.worktreeRoot,
        allowWrite: rec.allowWrite || [],
      });
    }
    return out;
  }

  function summarizeAgent(rec, includeResult) {
    const now = Date.now();
    const out = {
      agent_id: rec.id,
      run_id: rec.runId,
      mode: rec.persistent ? "rpc" : "oneshot",
      status: rec.status,
      role: rec.role,
      model: rec.resolvedModel || rec.requestedModel,
      cwd: rec.cwd,
      board_id: rec.boardId,
      session_file: rec.sessionFile,
      worktree: rec.worktree,
      branch: rec.branch,
      turns: rec.turns,
      tool_calls: rec.toolCalls,
      cost_usd: Number(rec.costUsd.toFixed(6)),
      error_streak: rec.errorStreak,
      last_tool: rec.lastTool,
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

  function resolveModelForRpc(spec, baseCwd) {
    const routing = loadModelRouting(agentDir);
    if (spec.model.trim().toLowerCase() === "auto") {
      const routed = routeTask({
        instruction: spec.instruction,
        role: spec.role,
        cwd: baseCwd,
        verifyCmd: spec.verifyCmd,
        provider: spec.provider,
        thinking: spec.thinking,
        budgetUsd: spec.budgetUsd,
        skipReconCheck: spec.skipRecon,
        agentDir,
        fleetHome,
        routing,
      });
      const key =
        routed.decision === "direct"
          ? routed.selected
          : routed.decision === "cascade" && routed.cascade
            ? routed.cascade.stage1
            : (spec.fallbackOnAbstain ? routed.safestFallback : null);
      const parsed = parseArmKey(key);
      if (!parsed) {
        return {
          ok: false,
          error: `router returned ${routed.decision}: ${routed.reason || "no runnable arm"}`,
        };
      }
      return {
        ok: true,
        model: {
          provider: parsed.provider,
          model: parsed.model,
          thinking: spec.thinking || parsed.thinking,
        },
        routeDecision: routed.decision,
      };
    }

    const settings = readJsonSafe(join(agentDir, "settings.json"));
    const defaultProvider =
      settings && typeof settings.defaultProvider === "string" ? settings.defaultProvider : undefined;
    const roleDoc = spec.role ? readJsonSafe(join(agentDir, "roles", `${spec.role}.json`)) : undefined;
    const roleThinking = roleDoc && typeof roleDoc.thinking === "string" ? roleDoc.thinking : undefined;
    const resolved = resolveSubagentCliModelAndThinking({
      model: spec.model,
      provider: spec.provider,
      thinking: spec.thinking,
      roleThinking,
      defaultProvider,
    });
    if (resolved.error) return { ok: false, error: resolved.error };
    return { ok: true, model: resolved, routeDecision: undefined };
  }

  function launchOneShotWorker(agentId, spec, baseCwd, packedInstruction, sessionFile) {
    const instDir = join(fleetHome, "mcp-instructions");
    mkdirSync(instDir, { recursive: true });
    const instFile = join(instDir, `${agentId}-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}.md`);
    writeFileSync(instFile, `${packedInstruction}\n`, "utf8");

    const cliArgs = buildSubagentCliArgsFromSpawn({ ...spec, id: agentId, cwd: baseCwd }, instFile, sessionFile);
    const childEnv = { ...process.env };
    if (spec.boardId) {
      const boardFile = getBoardFilePath(fleetHome, spec.boardId);
      mkdirSync(dirname(boardFile), { recursive: true });
      childEnv.PI_BOARD_FILE = boardFile;
      childEnv.PI_BOARD_AGENT_ID = agentId;
    } else {
      delete childEnv.PI_BOARD_FILE;
      delete childEnv.PI_BOARD_AGENT_ID;
    }

    const child = spawnChildFn(cliArgs, { cwd: baseCwd, env: childEnv });

    let resolveTurn;
    const turnCompletion = new Promise((res) => {
      resolveTurn = res;
    });

    const rec = {
      id: agentId,
      persistent: false,
      runId: undefined,
      status: "running",
      role: spec.role,
      requestedModel: spec.model,
      resolvedModel: undefined,
      provider: spec.provider,
      thinking: spec.thinking,
      cwd: baseCwd,
      worktreeRoot: spec.worktreeRoot,
      parentRef: spec.parentRef,
      retainWorktree: spec.retainWorktree,
      noCommit: spec.noCommit,
      allowWrite: spec.allowWrite || [],
      denyCommands: spec.denyCommands || [],
      boardId: spec.boardId,
      sessionFile,
      worktree: undefined,
      branch: undefined,
      eventsPath: undefined,
      startedAt: Date.now(),
      endedAt: undefined,
      turns: 0,
      toolCalls: 0,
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
      completion: turnCompletion,
      resolveDone: resolveTurn,
      rpc: null,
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
      if (ev.type === "start") {
        rec.runId = ev.run_id || rec.runId;
        rec.resolvedModel = ev.model || rec.resolvedModel;
        rec.eventsPath = ev.events_path || rec.eventsPath;
        rec.worktree = ev.worktree || rec.worktree;
        pushEvent({ type: "start", model: rec.resolvedModel, ts: Date.now() });
      } else if (ev.type === "turn") {
        if (typeof ev.turn === "number") rec.turns = ev.turn;
        if (typeof ev.tool_calls === "number") rec.toolCalls = ev.tool_calls;
        if (typeof ev.cost_usd === "number") rec.costUsd = ev.cost_usd;
      } else if (ev.type === "tool_start") {
        if (typeof ev.tool_calls === "number") rec.toolCalls = ev.tool_calls;
        rec.lastTool = ev.detail ? `${ev.tool}: ${String(ev.detail).slice(0, 100)}` : ev.tool;
      } else if (ev.type === "tool_end") {
        if (typeof ev.error_streak === "number") rec.errorStreak = ev.error_streak;
      } else if (ev.type === "stage" || ev.type === "verify") {
        pushEvent(ev);
      } else if (ev.type === "result") {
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

    const finalize = (code, errMsg) => {
      if (rec.endedAt !== undefined) return;
      if (stdoutBuf.trim()) handleEventLine(stdoutBuf);
      stdoutBuf = "";
      rec.endedAt = Date.now();
      try {
        unlinkSync(instFile);
      } catch {
        /* best-effort cleanup */
      }
      if (rec.status === "running") {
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
      rec.resolveDone(rec);
    };

    child.once("error", (err) => finalize(1, `failed to spawn pi subagent: ${err.message}`));
    child.once("close", (code) => finalize(code, undefined));

    agents.set(agentId, rec);
    return rec;
  }

  function launchPersistentRpcWorker(agentId, spec, baseCwd, packedInstruction, sessionFile) {
    const guardianPath = join(agentDir, "extensions", "guardian.ts");
    if (!existsSync(guardianPath)) {
      return { ok: false, error: `guardian extension not found at ${guardianPath}` };
    }
    const modelRes = resolveModelForRpc(spec, baseCwd);
    if (!modelRes.ok) return modelRes;

    const runId = `rpc-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
    const runDir = join(fleetHome, "runs", runId);
    const agentDirOut = join(runDir, "agents", agentId);
    mkdirSync(agentDirOut, { recursive: true });

    const boardExtPath = join(agentDir, "extensions", "board.ts");
    const boardPath = spec.boardId && existsSync(boardExtPath) ? boardExtPath : undefined;
    const rpcArgv = buildRpcWorkerArgv({
      guardianPath,
      boardPath,
      sessionFile,
      provider: modelRes.model.provider,
      model: modelRes.model.model,
      thinking: modelRes.model.thinking,
    });

    const {
      PI_GUARDIAN_LOADED: _d1,
      PI_GUARDIAN_NO_COMMIT: _d2,
      PI_GUARDIAN_MAX_TURNS: _d3,
      PI_GUARDIAN_ALLOW_WRITE: _d4,
      PI_GUARDIAN_DENY_COMMANDS: _d5,
      PI_WRAPPER_HOPS: _d6,
      ...inheritedEnv
    } = process.env;
    void _d1; void _d2; void _d3; void _d4; void _d5; void _d6;

    const childEnv = {
      ...inheritedEnv,
      PI_NO_SPOOF: process.env.PI_NO_SPOOF ?? "0",
      PI_GUARDIAN_RUN_ID: runId,
      PI_GUARDIAN_AGENT_ID: agentId,
      PI_GUARDIAN_RUN_DIR: runDir,
      PI_GUARDIAN_AGENT_DIR: agentDirOut,
      ...(spec.role ? { PI_GUARDIAN_ROLE: spec.role } : {}),
      ...(spec.noCommit ? { PI_GUARDIAN_NO_COMMIT: "1" } : {}),
      ...(spec.maxTurns !== undefined ? { PI_GUARDIAN_MAX_TURNS: String(spec.maxTurns) } : {}),
      ...(spec.allowWrite.length > 0 ? { PI_GUARDIAN_ALLOW_WRITE: JSON.stringify(spec.allowWrite) } : {}),
      ...(spec.denyCommands.length > 0 ? { PI_GUARDIAN_DENY_COMMANDS: JSON.stringify(spec.denyCommands) } : {}),
      PI_FLEET_RUN_ID: runId,
      PI_FLEET_AGENT_ID: agentId,
      PI_FLEET_STATE_DIR: runDir,
      PI_FLEET_AGENT_DIR: agentDirOut,
    };
    if (spec.boardId) {
      const boardFile = getBoardFilePath(fleetHome, spec.boardId);
      mkdirSync(dirname(boardFile), { recursive: true });
      childEnv.PI_BOARD_FILE = boardFile;
      childEnv.PI_BOARD_AGENT_ID = agentId;
    } else {
      delete childEnv.PI_BOARD_FILE;
      delete childEnv.PI_BOARD_AGENT_ID;
    }

    const child = spawnRpcChildFn(rpcArgv, { cwd: baseCwd, env: childEnv });
    const resolvedModelTag = [
      modelRes.model.provider ? `${modelRes.model.provider}/${modelRes.model.model}` : modelRes.model.model,
      modelRes.model.thinking ? `:${modelRes.model.thinking}` : "",
    ].join("");

    let resolveTurn;
    const makeTurnPromise = () => new Promise((res) => { resolveTurn = res; });

    const pendingAck = new Map();
    let rpcReqSeq = 0;
    let watchdogTimer;
    let runawayTriggered = false;

    const rec = {
      id: agentId,
      persistent: true,
      runId,
      status: "running",
      role: spec.role,
      requestedModel: spec.model,
      resolvedModel: resolvedModelTag,
      provider: modelRes.model.provider,
      thinking: modelRes.model.thinking,
      cwd: baseCwd,
      worktreeRoot: undefined,
      parentRef: undefined,
      retainWorktree: false,
      noCommit: spec.noCommit,
      allowWrite: spec.allowWrite || [],
      denyCommands: spec.denyCommands || [],
      boardId: spec.boardId,
      sessionFile,
      worktree: undefined,
      branch: undefined,
      eventsPath: join(agentDirOut, "events.jsonl"),
      startedAt: Date.now(),
      endedAt: undefined,
      turns: 0,
      toolCalls: 0,
      costUsd: 0,
      errorStreak: 0,
      lastTool: undefined,
      verifyOk: undefined,
      routeDecision: modelRes.routeDecision,
      result: "",
      error: undefined,
      stderrTail: "",
      recentEvents: [],
      child,
      instFile: undefined,
      completion: makeTurnPromise(),
      resolveDone: (v) => resolveTurn(v),
      rpc: {
        writeLine(obj) {
          if (!child.stdin || child.stdin.destroyed || child.exitCode !== null) return false;
          try {
            child.stdin.write(`${JSON.stringify(obj)}\n`);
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
              resolveAck({ success: false, error: "RPC worker stdin is closed" });
            }
          });
        },
        armWatchdog(timeoutMs) {
          if (watchdogTimer) clearTimeout(watchdogTimer);
          if (!timeoutMs) return;
          watchdogTimer = setTimeout(() => {
            if (rec.status !== "running") return;
            rec.error = `RPC worker turn exceeded ${timeoutMs}ms watchdog timeout`;
            rec.rpc.writeLine({ id: `wd-${++rpcReqSeq}`, type: "abort" });
            setTimeout(() => {
              if (rec.status === "running") {
                rec.status = "timeout";
                void killProcessTreeAsync(child);
              }
            }, 5_000).unref?.();
          }, timeoutMs);
          watchdogTimer.unref?.();
        },
        beginTurn() {
          runawayTriggered = false;
          rec.status = "running";
          rec.endedAt = undefined;
          rec.completion = makeTurnPromise();
          rec.resolveDone = (v) => resolveTurn(v);
          rec.rpc.armWatchdog(spec.timeoutMs);
        },
        closeGracefully() {
          if (watchdogTimer) clearTimeout(watchdogTimer);
          if (child.exitCode !== null) return;
          try {
            child.stdin?.end();
          } catch {
            /* ignore */
          }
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

    const hasLimits =
      spec.budgetUsd !== undefined || spec.maxTurns !== undefined || spec.maxErrorStreak !== undefined;
    const checkRpcRunaway = () => {
      if (!hasLimits || runawayTriggered || rec.status !== "running") return;
      const verdict = evaluateLiveRunawayLimit(
        { costUsd: rec.costUsd, turns: rec.turns, errorStreak: rec.errorStreak },
        { budgetUsd: spec.budgetUsd, maxTurns: spec.maxTurns, maxErrorStreak: spec.maxErrorStreak },
      );
      if (verdict.stop) {
        runawayTriggered = true;
        rec.error = verdict.reason;
        rec.rpc.writeLine({ id: `lim-${++rpcReqSeq}`, type: "abort" });
      }
    };

    const handleRpcLine = (line) => {
      if (!line.trim()) return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (!ev || typeof ev !== "object") return;

      // 1. Auto-cancel unexpected interactive extension_ui_request dialogs so worker never deadlocks.
      if (ev.type === "extension_ui_request") {
        const method = ev.method;
        if (method === "select" || method === "confirm" || method === "input" || method === "editor") {
          rec.rpc.writeLine({ type: "extension_ui_response", id: ev.id, cancelled: true });
        }
        return;
      }

      // 2. Command response correlation.
      if (ev.type === "response") {
        const cb = typeof ev.id === "string" ? pendingAck.get(ev.id) : undefined;
        if (cb) {
          pendingAck.delete(ev.id);
          cb(ev);
        }
        return;
      }

      // 3. Session streaming events.
      if (ev.type === "tool_execution_start") {
        rec.toolCalls += 1;
        rec.lastTool = typeof ev.toolName === "string" ? ev.toolName : "tool";
      } else if (ev.type === "tool_execution_end") {
        rec.errorStreak = ev.isError ? rec.errorStreak + 1 : 0;
        checkRpcRunaway();
      } else if (ev.type === "message_end" && ev.message && ev.message.role === "assistant") {
        rec.turns += 1;
        const totalCost = ev.message.usage && ev.message.usage.cost && ev.message.usage.cost.total;
        if (typeof totalCost === "number" && Number.isFinite(totalCost) && totalCost >= 0) {
          rec.costUsd += totalCost;
        }
        if (typeof ev.message.errorMessage === "string" && ev.message.errorMessage) {
          rec.error = ev.message.errorMessage;
        }
        if (Array.isArray(ev.message.content)) {
          const texts = [];
          for (const block of ev.message.content) {
            if (block && block.type === "text" && typeof block.text === "string") texts.push(block.text);
          }
          if (texts.length > 0) rec.result = texts.join("\n");
        }
        checkRpcRunaway();
      } else if (ev.type === "agent_settled") {
        if (watchdogTimer) clearTimeout(watchdogTimer);
        pushEvent({ type: "agent_settled", aborted: Boolean(ev.aborted), ts: Date.now() });
        if (rec.status === "running") {
          rec.status = "idle";
          rec.endedAt = Date.now();
          rec.resolveDone(rec);
        }
      }
    };

    // Strict LF-only JSONL reader on stdout (never Node readline, continuously drained).
    let rawBuf = Buffer.alloc(0);
    if (child.stdout) {
      child.stdout.on("data", (chunk) => {
        const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
        if (rawBuf.length + bufChunk.length > MAX_STDOUT_BUFFER_BYTES) {
          rawBuf = Buffer.alloc(0);
          return;
        }
        rawBuf = rawBuf.length > 0 ? Buffer.concat([rawBuf, bufChunk]) : bufChunk;
        let nl = rawBuf.indexOf(0x0a);
        while (nl !== -1) {
          const end = nl > 0 && rawBuf[nl - 1] === 0x0d ? nl - 1 : nl;
          const line = rawBuf.subarray(0, end).toString("utf8");
          rawBuf = rawBuf.subarray(nl + 1);
          handleRpcLine(line);
          nl = rawBuf.indexOf(0x0a);
        }
      });
    }

    if (child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        rec.stderrTail = (rec.stderrTail + chunk).slice(-4096);
      });
    }

    const finalizeRpcExit = (code, errMsg) => {
      if (watchdogTimer) clearTimeout(watchdogTimer);
      for (const [reqId, cb] of pendingAck.entries()) {
        pendingAck.delete(reqId);
        cb({ success: false, error: errMsg || `RPC worker exited with code ${code ?? "null"}` });
      }
      if (rawBuf.length > 0) {
        handleRpcLine(rawBuf.toString("utf8"));
        rawBuf = Buffer.alloc(0);
      }
      rec.endedAt = Date.now();
      if (rec.status === "running" || rec.status === "idle") {
        if (errMsg) {
          rec.status = "error";
          rec.error = errMsg;
        } else if (code === 0) {
          rec.status = "done";
        } else {
          rec.status = "error";
          rec.error = rec.stderrTail.trim() || `RPC worker exited with code ${code ?? "null"}`;
        }
      }
      rec.resolveDone(rec);
    };

    child.once("error", (err) => finalizeRpcExit(1, `failed to spawn RPC worker: ${err.message}`));
    child.once("close", (code) => finalizeRpcExit(code, undefined));

    // Send initial prompt immediately over stdin.
    rec.rpc.armWatchdog(spec.timeoutMs);
    rec.rpc.writeLine({ id: `init-${++rpcReqSeq}`, type: "prompt", message: packedInstruction });

    agents.set(agentId, rec);
    return { ok: true, rec };
  }

  function handlePiSpawn(rawArgs) {
    const checked = validatePiSpawnArgs(rawArgs, countActiveAgents());
    if (!checked.ok) return { isError: true, data: { error: checked.error } };
    const spec = checked.spec;

    const baseCwd = resolve(spec.cwd || process.cwd());
    if (!existsSync(baseCwd)) {
      return { isError: true, data: { error: `cwd does not exist: ${baseCwd}` } };
    }

    const overlap = validateAllowWriteOverlap(
      {
        role: spec.role,
        cwd: baseCwd,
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

    if (spec.persistent) {
      const launched = launchPersistentRpcWorker(agentId, spec, baseCwd, packed.instruction, sessionFile);
      if (!launched.ok) return { isError: true, data: { error: launched.error } };
      return {
        isError: false,
        data: {
          agent_id: agentId,
          mode: "rpc",
          status: "running",
          role: spec.role,
          model: launched.rec.resolvedModel,
          cwd: baseCwd,
          board_id: spec.boardId,
          session_file: sessionFile,
          context_files_attached: packed.attachedFiles,
          active_agents: countActiveAgents(),
          max_concurrent_agents: MAX_CONCURRENT_AGENTS,
        },
      };
    }

    launchOneShotWorker(agentId, spec, baseCwd, packed.instruction, sessionFile);
    return {
      isError: false,
      data: {
        agent_id: agentId,
        mode: "oneshot",
        status: "running",
        role: spec.role,
        model: spec.model,
        cwd: baseCwd,
        board_id: spec.boardId,
        session_file: sessionFile,
        context_files_attached: packed.attachedFiles,
        active_agents: countActiveAgents(),
        max_concurrent_agents: MAX_CONCURRENT_AGENTS,
      },
    };
  }

  function handlePiResume(rawArgs) {
    const checked = validatePiResumeArgs(rawArgs, countActiveAgents());
    if (!checked.ok) return { isError: true, data: { error: checked.error } };
    const { agentId, instruction, contextFiles, timeoutMs, maxTurns, maxErrorStreak, budgetUsd } = checked.spec;

    const prev = agents.get(agentId);
    if (!prev) return { isError: true, data: { error: `Unknown agent_id "${agentId}"` } };
    if (prev.status === "running") {
      return { isError: true, data: { error: `Agent "${agentId}" is still running; use pi_send_input (RPC) or wait for it to settle.` } };
    }
    if (prev.persistent && prev.status === "idle") {
      return { isError: true, data: { error: `Agent "${agentId}" is a live idle RPC worker; use pi_send_input instead of pi_resume.` } };
    }
    if (!prev.sessionFile) {
      return { isError: true, data: { error: `Agent "${agentId}" was spawned with persist_session=false and cannot be resumed.` } };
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
      role: prev.role,
      model: prev.resolvedModel || prev.requestedModel || "auto",
      provider: prev.provider,
      thinking: prev.thinking,
      cwd: prev.cwd,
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

    launchOneShotWorker(agentId, resumedSpec, prev.cwd, packed.instruction, prev.sessionFile);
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
    if (!rec) return { isError: true, data: { error: `Unknown agent_id "${agentId}"` } };
    if (!rec.persistent || !rec.rpc) {
      return {
        isError: true,
        data: { error: `Agent "${agentId}" is not a persistent (--mode rpc) worker. Use pi_board_post (for live turn_end steering) or pi_resume (after exit).` },
      };
    }
    if (rec.status !== "running" && rec.status !== "idle") {
      return { isError: true, data: { error: `RPC worker "${agentId}" is in terminal status "${rec.status}" and cannot accept input.` } };
    }

    const isStreaming = rec.status === "running";
    const cmd = buildRpcSendCommand(behavior, message, `send-${Date.now().toString(36)}`, isStreaming);
    if (!isStreaming) {
      rec.rpc.beginTurn();
    }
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

  function handlePiClose(rawArgs) {
    const rawId = rawArgs && rawArgs.agent_id;
    if (rawId === "all") {
      const closed = [];
      for (const rec of agents.values()) {
        if (rec.persistent && rec.rpc && (rec.status === "running" || rec.status === "idle")) {
          rec.rpc.closeGracefully();
          closed.push(rec.id);
        }
      }
      return { isError: false, data: { closing: closed } };
    }
    const idCheck = validateSafeIdentifier(rawId, "agent_id");
    if (!idCheck.ok) return { isError: true, data: { error: idCheck.error } };
    const rec = agents.get(idCheck.value);
    if (!rec) return { isError: true, data: { error: `Unknown agent_id "${idCheck.value}"` } };
    if (!rec.persistent || !rec.rpc) {
      return { isError: true, data: { error: `Agent "${idCheck.value}" is not a persistent RPC worker; use pi_abort instead.` } };
    }
    rec.rpc.closeGracefully();
    return { isError: false, data: { agent_id: rec.id, status: "closing" } };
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

    // Check if there are ALREADY unread @coordinator/@all board messages before waiting.
    const boardFile = boardId ? getBoardFilePath(fleetHome, boardId) : null;
    if (boardFile) {
      const pre = readBoardRange(boardFile, boardSinceOffset);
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
            let curOffset = boardSinceOffset;
            const checkBoard = () => {
              const delta = readBoardRange(boardFile, curOffset);
              if (delta.nextOffset <= curOffset) return;
              curOffset = delta.nextOffset;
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

  function handlePiStatus(rawArgs) {
    const idCheck = validateSafeIdentifier(rawArgs && rawArgs.agent_id, "agent_id");
    if (!idCheck.ok) return { isError: true, data: { error: idCheck.error } };
    const rec = agents.get(idCheck.value);
    if (!rec) return { isError: true, data: { error: `Unknown agent_id "${idCheck.value}"` } };
    return {
      isError: false,
      data: {
        ...summarizeAgent(rec, false),
        events_path: rec.eventsPath,
        recent_events: rec.recentEvents,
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
    return {
      isError: false,
      data: {
        active_agents: countActiveAgents(),
        max_concurrent_agents: MAX_CONCURRENT_AGENTS,
        agents: list,
      },
    };
  }

  async function handlePiResult(rawArgs) {
    const idCheck = validateSafeIdentifier(rawArgs && rawArgs.agent_id, "agent_id");
    if (!idCheck.ok) return { isError: true, data: { error: idCheck.error } };
    const rec = agents.get(idCheck.value);
    if (!rec) return { isError: true, data: { error: `Unknown agent_id "${idCheck.value}"` } };
    const maxChars =
      rawArgs && typeof rawArgs.max_chars === "number" && Number.isInteger(rawArgs.max_chars) && rawArgs.max_chars >= 256
        ? Math.min(rawArgs.max_chars, 262_144)
        : MAX_RESULT_CHARS;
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

  async function handlePiAbort(rawArgs) {
    const rawId = rawArgs && rawArgs.agent_id;
    if (rawId === "all") {
      const aborted = [];
      const kills = [];
      for (const rec of agents.values()) {
        if (rec.status === "running" || rec.status === "idle") {
          rec.status = "aborted";
          rec.error = "aborted by coordinator";
          kills.push(killProcessTreeAsync(rec.child));
          aborted.push(rec.id);
        }
      }
      await Promise.all(kills);
      return { isError: false, data: { aborted } };
    }
    const idCheck = validateSafeIdentifier(rawId, "agent_id");
    if (!idCheck.ok) return { isError: true, data: { error: idCheck.error } };
    const rec = agents.get(idCheck.value);
    if (!rec) return { isError: true, data: { error: `Unknown agent_id "${idCheck.value}"` } };
    if (rec.status === "running" || rec.status === "idle") {
      rec.status = "aborted";
      rec.error = "aborted by coordinator";
      await killProcessTreeAsync(rec.child);
    }
    return { isError: false, data: { agent_id: rec.id, status: rec.status } };
  }

  function handlePiBoardPost(rawArgs) {
    const checked = validateBoardPostArgs(rawArgs);
    if (!checked.ok) return { isError: true, data: { error: checked.error } };
    const { boardId, sender, message } = checked.spec;
    const boardFile = getBoardFilePath(fleetHome, boardId);
    mkdirSync(dirname(boardFile), { recursive: true });
    const entry = {
      id: `msg-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`,
      ts: new Date().toISOString(),
      sender,
      message,
      mentions: extractBoardMentions(message),
    };
    // Lock-free atomic O(1) append (zero pre-read race).
    appendFileSync(boardFile, `${JSON.stringify(entry)}\n`, "utf8");
    return { isError: false, data: { board_id: boardId, entry } };
  }

  function handlePiBoardRead(rawArgs) {
    const checked = validateBoardReadArgs(rawArgs);
    if (!checked.ok) return { isError: true, data: { error: checked.error } };
    const { boardId, sinceOffset, limit, mention } = checked.spec;
    const boardFile = getBoardFilePath(fleetHome, boardId);
    const range = readBoardRange(boardFile, sinceOffset);
    const filtered = filterBoardEntries(range.entries, { limit, mention });
    return {
      isError: false,
      data: {
        board_id: boardId,
        next_offset: range.nextOffset,
        truncated: filtered.truncated,
        entries: filtered.entries,
      },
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
      default: return null;
    }
  }

  async function handleJsonRpcMessage(msg) {
    if (msg.isNotification) return null;
    const { id, method, params } = msg;

    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiateProtocolVersion(params.protocolVersion),
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      };
    }
    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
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
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(outcome.data, null, 2) }],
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

  async function shutdown() {
    const kills = [];
    for (const rec of agents.values()) {
      if (rec.status === "running" || rec.status === "idle") {
        rec.status = "aborted";
        rec.error = "MCP server shutting down";
        kills.push(killProcessTreeAsync(rec.child));
      }
      if (rec.instFile) {
        try {
          unlinkSync(rec.instFile);
        } catch {
          /* ignore */
        }
      }
    }
    await Promise.all(kills);
  }

  return { handleJsonRpcMessage, shutdown, agents };
}

function runMcpServer(options = {}) {
  const stdin = options.stdin || process.stdin;
  const stdout = options.stdout || process.stdout;
  const dispatcher = createMcpDispatcher(options);

  let closed = false;
  let stdinEnded = false;
  let buffer = Buffer.alloc(0);
  const pendingRequests = new Set();

  const writeResponse = (obj) => {
    if (closed || !obj) return;
    try {
      stdout.write(`${JSON.stringify(obj)}\n`);
    } catch {
      /* broken pipe */
    }
  };

  return new Promise((resolveExit) => {
    const finalize = async () => {
      if (closed) return;
      closed = true;
      await dispatcher.shutdown();
      resolveExit(0);
    };

    const maybeFinishAfterDrain = () => {
      if (stdinEnded && pendingRequests.size === 0 && !closed) {
        void finalize();
      }
    };

    const processLine = async (line) => {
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
