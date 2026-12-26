#!/usr/bin/env node
"use strict";

// Zero-dependency stdio MCP server exposing Pi's guardian-enforced subagent
// runtime, Bayesian IRT router, and shared swarm board to Antigravity (and any
// other MCP host).
//
// Protocol framing: newline-delimited JSON-RPC 2.0 on stdin/stdout (identical
// to @modelcontextprotocol/sdk StdioServerTransport). Diagnostics go strictly
// to stderr so stdout never corrupts MCP framing.

const { execFileSync, spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} = require("node:fs");
const { homedir } = require("node:os");
const { dirname, isAbsolute, join, relative, resolve } = require("node:path");
const {
  DEFAULT_BOARD_READ_LIMIT,
  MAX_BOARD_READ_LIMIT,
  MAX_CONCURRENT_AGENTS,
  MAX_CONTEXT_FILE_BYTES,
  MAX_JSONRPC_LINE_BYTES,
  MAX_RESULT_CHARS,
  MAX_TOTAL_CONTEXT_BYTES,
  buildSubagentCliArgsFromSpawn,
  extractBoardMentions,
  formatContextSlice,
  negotiateProtocolVersion,
  parseJsonRpcLine,
  truncateResultText,
  validateBoardPostArgs,
  validateBoardReadArgs,
  validatePiSpawnArgs,
  validatePiWaitArgs,
  validateSafeIdentifier,
} = require("./pi-mcp-policy.cjs");
const { loadModelRouting } = require("./pi-subagent.cjs");
const { routeTask } = require("./pi-router.cjs");
const { formatSubagentModelsTable } = require("./pi-subagent-policy.cjs");

const SERVER_NAME = "pi-orchestrator";
const SERVER_VERSION = "1.0.0";
const MAX_BOARD_FILE_READ_BYTES = 2 * 1024 * 1024;
const MAX_EVENT_RING = 20;
const MAX_STDOUT_BUFFER_BYTES = MAX_JSONRPC_LINE_BYTES;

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

function readBoardEntries(boardFile) {
  if (!existsSync(boardFile)) return [];
  try {
    const size = statSync(boardFile).size;
    if (size === 0) return [];
    const buf = readFileSync(boardFile);
    const text =
      buf.length > MAX_BOARD_FILE_READ_BYTES
        ? buf.subarray(buf.length - MAX_BOARD_FILE_READ_BYTES).toString("utf8")
        : buf.toString("utf8");
    const entries = [];
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.seq !== "number" ||
        !Number.isInteger(parsed.seq) ||
        parsed.seq < 1 ||
        typeof parsed.ts !== "string" ||
        typeof parsed.sender !== "string" ||
        typeof parsed.message !== "string"
      ) {
        continue;
      }
      entries.push({
        seq: parsed.seq,
        ts: parsed.ts,
        sender: parsed.sender,
        message: parsed.message,
        mentions: Array.isArray(parsed.mentions)
          ? parsed.mentions.filter((m) => typeof m === "string")
          : extractBoardMentions(parsed.message),
      });
    }
    return entries;
  } catch {
    return [];
  }
}

function killProcessTree(child) {
  if (!child || !child.pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5_000,
      });
      return;
    } catch {
      /* fall through to direct kill */
    }
  }
  try {
    if (process.platform !== "win32") {
      process.kill(-child.pid, "SIGTERM");
      return;
    }
  } catch {
    /* fall through */
  }
  try {
    child.kill("SIGTERM");
  } catch {
    /* already exited */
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
    const content = readFileSync(absPath, "utf8");
    const rel = relative(baseCwd, absPath);
    const label = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.replace(/\\/g, "/") : absPath;
    const formatted = formatContextSlice(label, content, item.startLine, item.endLine, maxForFile);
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
      "Spawn a non-blocking, guardian-enforced Pi subagent (external Codex/Anthropic quota with Bayesian IRT routing, role capability enforcement, and optional shared swarm board). Returns immediately with agent_id; fan out multiple pi_spawn calls in parallel and collect them via pi_wait.",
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
        allow_write: { type: "array", items: { type: "string" }, description: "Guardian write allowlist (files/dirs/globs). Strongly recommended for parallel worker waves." },
        no_commit: { type: "boolean", description: "Forbid git commit inside the worker (recommended for coordinator-managed commits)." },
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
        board_id: { type: "string", description: "Optional shared swarm board ID. Enables board_post/board_read tools inside this worker." },
        context_files: {
          type: "array",
          description: "Optional pre-sliced files to inline into the worker prompt to avoid cold-start file hunting (max 12 files, 128 KiB total).",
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
    name: "pi_wait",
    description:
      "Wait (event-driven, zero polling) for one or more spawned Pi subagents to settle, bounded by timeout_ms (default 60000, max 120000). Returns settled results plus live progress of any still-running agents.",
    inputSchema: {
      type: "object",
      properties: {
        agent_ids: { type: "array", items: { type: "string" }, description: "Specific agent IDs to wait for (omit to wait for all currently running agents)." },
        mode: { type: "string", enum: ["any", "all"], description: '"any" returns as soon as one target settles (default); "all" waits for every target.' },
        timeout_ms: { type: "integer", minimum: 100, maximum: 120000, description: "Max wait per call in ms (default 60000, max 120000). Call pi_wait again if agents are still running." },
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
    description: "List all Pi subagents spawned in this MCP server session with their status, role, model, turns, cost, and elapsed time.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: 'Optional filter (e.g. "running", "done", "error", "aborted").' },
      },
    },
  },
  {
    name: "pi_result",
    description: "Retrieve the full (bounded) output, telemetry, and artifact paths of a settled Pi subagent.",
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
    description: 'Terminate a running Pi subagent (or pass agent_id: "all" to terminate every running subagent cleanly).',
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
    description: "Post a message (status, brief update, or @mention) to a shared swarm board readable by all workers sharing board_id.",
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
    description: "Read messages from a shared swarm board, optionally since a sequence cursor or filtered by @mention.",
    inputSchema: {
      type: "object",
      required: ["board_id"],
      properties: {
        board_id: { type: "string" },
        since_seq: { type: "integer", minimum: 0 },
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

  function countRunningAgents() {
    let n = 0;
    for (const rec of agents.values()) {
      if (rec.status === "running") n += 1;
    }
    return n;
  }

  function summarizeAgent(rec, includeResult) {
    const now = Date.now();
    const out = {
      agent_id: rec.id,
      run_id: rec.runId,
      status: rec.status,
      role: rec.role,
      model: rec.resolvedModel || rec.requestedModel,
      cwd: rec.cwd,
      board_id: rec.boardId,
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

  function handlePiSpawn(rawArgs) {
    const checked = validatePiSpawnArgs(rawArgs, countRunningAgents());
    if (!checked.ok) return { isError: true, data: { error: checked.error } };
    const spec = checked.spec;

    const baseCwd = resolve(spec.cwd || process.cwd());
    if (!existsSync(baseCwd)) {
      return { isError: true, data: { error: `cwd does not exist: ${baseCwd}` } };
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

    const instDir = join(fleetHome, "mcp-instructions");
    mkdirSync(instDir, { recursive: true });
    const instFile = join(instDir, `${agentId}-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}.md`);
    writeFileSync(instFile, `${packed.instruction}\n`, "utf8");

    const cliArgs = buildSubagentCliArgsFromSpawn({ ...spec, id: agentId, cwd: baseCwd }, instFile);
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

    let resolveDone;
    const completion = new Promise((res) => {
      resolveDone = res;
    });

    const rec = {
      id: agentId,
      runId: undefined,
      status: "running",
      role: spec.role,
      requestedModel: spec.model,
      resolvedModel: undefined,
      cwd: baseCwd,
      boardId: spec.boardId,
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
      completion,
      resolveDone,
    };

    const pushEvent = (ev) => {
      rec.recentEvents.push(ev);
      if (rec.recentEvents.length > MAX_EVENT_RING) {
        rec.recentEvents.shift();
      }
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
        if (stdoutBuf.length > MAX_STDOUT_BUFFER_BYTES) {
          stdoutBuf = "";
        }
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
    return {
      isError: false,
      data: {
        agent_id: agentId,
        status: "running",
        role: spec.role,
        model: spec.model,
        cwd: baseCwd,
        board_id: spec.boardId,
        context_files_attached: packed.attachedFiles,
        active_agents: countRunningAgents(),
        max_concurrent_agents: MAX_CONCURRENT_AGENTS,
      },
    };
  }

  async function handlePiWait(rawArgs) {
    const checked = validatePiWaitArgs(rawArgs);
    if (!checked.ok) return { isError: true, data: { error: checked.error } };
    const { agentIds, mode, timeoutMs } = checked.spec;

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
      if (targets.length === 0) {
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

    let outcome = "settled";
    const needWait =
      (mode === "any" && alreadySettled.length === 0 && stillPending.length > 0) ||
      (mode === "all" && stillPending.length > 0);

    if (needWait) {
      let timer;
      const timeoutPromise = new Promise((res) => {
        timer = setTimeout(() => res("timeout"), timeoutMs);
      });
      const waitPromise =
        mode === "any"
          ? Promise.race(stillPending.map((r) => r.completion)).then(() => "settled")
          : Promise.all(stillPending.map((r) => r.completion)).then(() => "settled");
      outcome = await Promise.race([waitPromise, timeoutPromise]);
      clearTimeout(timer);
    }

    const settled = targets.filter((r) => r.status !== "running").map((r) => summarizeAgent(r, true));
    const running = targets.filter((r) => r.status === "running").map((r) => summarizeAgent(r, false));
    return {
      isError: false,
      data: {
        outcome,
        waited_ms: Date.now() - waitStarted,
        settled,
        still_running: running,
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
        active_agents: countRunningAgents(),
        max_concurrent_agents: MAX_CONCURRENT_AGENTS,
        agents: list,
      },
    };
  }

  function handlePiResult(rawArgs) {
    const idCheck = validateSafeIdentifier(rawArgs && rawArgs.agent_id, "agent_id");
    if (!idCheck.ok) return { isError: true, data: { error: idCheck.error } };
    const rec = agents.get(idCheck.value);
    if (!rec) return { isError: true, data: { error: `Unknown agent_id "${idCheck.value}"` } };
    const maxChars =
      rawArgs && typeof rawArgs.max_chars === "number" && Number.isInteger(rawArgs.max_chars) && rawArgs.max_chars >= 256
        ? Math.min(rawArgs.max_chars, 262_144)
        : MAX_RESULT_CHARS;
    const truncated = truncateResultText(rec.result || "", maxChars);
    return {
      isError: false,
      data: {
        ...summarizeAgent(rec, false),
        result: truncated.text,
        result_truncated: truncated.truncated,
        events_path: rec.eventsPath,
        stderr_tail: rec.stderrTail || undefined,
      },
    };
  }

  function handlePiAbort(rawArgs) {
    const rawId = rawArgs && rawArgs.agent_id;
    if (rawId === "all") {
      const aborted = [];
      for (const rec of agents.values()) {
        if (rec.status === "running") {
          rec.status = "aborted";
          rec.error = "aborted by coordinator";
          killProcessTree(rec.child);
          aborted.push(rec.id);
        }
      }
      return { isError: false, data: { aborted } };
    }
    const idCheck = validateSafeIdentifier(rawId, "agent_id");
    if (!idCheck.ok) return { isError: true, data: { error: idCheck.error } };
    const rec = agents.get(idCheck.value);
    if (!rec) return { isError: true, data: { error: `Unknown agent_id "${idCheck.value}"` } };
    if (rec.status === "running") {
      rec.status = "aborted";
      rec.error = "aborted by coordinator";
      killProcessTree(rec.child);
    }
    return { isError: false, data: { agent_id: rec.id, status: rec.status } };
  }

  function handlePiBoardPost(rawArgs) {
    const checked = validateBoardPostArgs(rawArgs);
    if (!checked.ok) return { isError: true, data: { error: checked.error } };
    const { boardId, sender, message } = checked.spec;
    const boardFile = getBoardFilePath(fleetHome, boardId);
    mkdirSync(dirname(boardFile), { recursive: true });
    const existing = readBoardEntries(boardFile);
    const lastSeq = existing.reduce((max, e) => (e.seq > max ? e.seq : max), 0);
    const entry = {
      seq: lastSeq + 1,
      ts: new Date().toISOString(),
      sender,
      message,
      mentions: extractBoardMentions(message),
    };
    appendFileSync(boardFile, `${JSON.stringify(entry)}\n`, "utf8");
    return { isError: false, data: { board_id: boardId, entry } };
  }

  function handlePiBoardRead(rawArgs) {
    const checked = validateBoardReadArgs(rawArgs);
    if (!checked.ok) return { isError: true, data: { error: checked.error } };
    const { boardId, sinceSeq, limit, mention } = checked.spec;
    const boardFile = getBoardFilePath(fleetHome, boardId);
    const all = readBoardEntries(boardFile);
    let lastSeq = 0;
    const matched = [];
    for (const entry of all) {
      if (entry.seq > lastSeq) lastSeq = entry.seq;
      if (entry.seq <= sinceSeq) continue;
      if (mention && !entry.mentions.includes(mention)) continue;
      matched.push(entry);
    }
    const truncated = matched.length > limit;
    const entries = truncated ? matched.slice(matched.length - limit) : matched;
    return {
      isError: false,
      data: {
        board_id: boardId,
        last_seq: lastSeq,
        truncated,
        entries,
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
    if (msg.isNotification) {
      return null;
    }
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

  function shutdown() {
    for (const rec of agents.values()) {
      if (rec.status === "running") {
        rec.status = "aborted";
        rec.error = "MCP server shutting down";
        killProcessTree(rec.child);
      }
      try {
        unlinkSync(rec.instFile);
      } catch {
        /* ignore */
      }
    }
  }

  return { handleJsonRpcMessage, shutdown, agents };
}

function runMcpServer(options = {}) {
  const stdin = options.stdin || process.stdin;
  const stdout = options.stdout || process.stdout;
  const dispatcher = createMcpDispatcher(options);

  let closed = false;
  let buffer = Buffer.alloc(0);

  const writeResponse = (obj) => {
    if (closed || !obj) return;
    try {
      stdout.write(`${JSON.stringify(obj)}\n`);
    } catch {
      /* broken pipe */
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

  return new Promise((resolveExit) => {
    const finish = () => {
      if (closed) return;
      closed = true;
      dispatcher.shutdown();
      resolveExit(0);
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
        void processLine(line);
        nl = buffer.indexOf(0x0a);
      }
    });

    stdin.once("end", finish);
    stdin.once("close", finish);
    stdin.once("error", finish);
    if (!options.stdin) {
      process.once("SIGINT", finish);
      process.once("SIGTERM", finish);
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
};
