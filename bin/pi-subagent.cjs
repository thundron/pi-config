"use strict";

// Runner for `pi subagent <run|route|calibrate|models|--help>`.
// Gives external callers (LLMs, scripts, console users) guarded subagent
// dispatch with role enforcement, ephemeral worktrees, telemetry, and live
// Bayesian IRT task-based model routing — reusing the same guardian/fleet
// layout as agent/extensions/subagents.ts and surviving `pi update`.

const { execFile, spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} = require("node:fs");
const { createServer } = require("node:net");
const zlib = require("node:zlib");
const { homedir, tmpdir } = require("node:os");
const { dirname, join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
let createBusConnection = null;
let connectOrStartBus = null;
let readBusMeta = null;
try { ({ createBusConnection, connectOrStart: connectOrStartBus, readBusMeta } = require("./pi-bus-client.cjs")); } catch { createBusConnection = null; }
let remoteSsh = null;
try { remoteSsh = require("./pi-remote-ssh.cjs"); } catch { remoteSsh = null; }
const {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MODEL_ROUTING,
  buildCliSubagentChildArgv,
  evaluateLiveRunawayLimit,
  evaluateSubagentDeadline,
  extractSubagentJsonlSummary,
  formatSubagentHelp,
  formatSubagentModelsTable,
  isAuthErrorText,
  isPolicyRefusalText,
  parseModelRoutingJson,
  parseSubagentCliArgs,
  resolveSubagentCliModelAndThinking,
  shouldPassInstructionViaStdin,
} = require("./pi-subagent-policy.cjs");
const { extractRouterFeatures } = require("./pi-router-features.cjs");
const {
  appendCalibrationProbe,
  buildPassiveRouteContext,
  checkProviderAuth,
  computeSilentFlawInputs,
  covTrace,
  encodeTaskWasm,
  fitArmMapWasm,
  formatRouteExplanation,
  loadRouterArtifacts,
  loadWasmCore,
  parseArmKey,
  recordOutcomeAndUpdate,
  recordProviderHealth,
  refitLocalArmsFromProbes,
  resolveArmPosterior,
  routeTask,
  selectNextCatProbeWasm,
  shouldStopCalibration,
  writeJsonAtomic,
} = require("./pi-router.cjs");

const MAX_STDOUT_LINE_BYTES = 1024 * 1024;
const MAX_STORED_EVENTS_BYTES = 16 * 1024 * 1024;

function getAgentDir() {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function getFleetHome() {
  return process.env.PI_FLEET_HOME || join(homedir(), ".pi", "fleet");
}

function loadModelRouting(agentDir = getAgentDir()) {
  const candidates = [
    process.env.PI_MODEL_ROUTING_FILE,
    join(agentDir, "model-routing.json"),
    join(__dirname, "..", "agent", "model-routing.json"),
  ].filter(Boolean);
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      return parseModelRoutingJson(readFileSync(filePath, "utf8"));
    } catch {
      /* fall through to next candidate */
    }
  }
  return DEFAULT_MODEL_ROUTING;
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

function gitRun(args, cwd) {
  return new Promise((resolveGit, rejectGit) => {
    const fullArgs = process.platform === "win32" ? ["-c", "core.longPaths=true", ...args] : args;
    const child = execFile(
      "git",
      fullArgs,
      {
        cwd,
        timeout: 30_000,
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || stdout || err.message || "").trim();
          rejectGit(new Error(`git ${args.join(" ")} failed: ${detail}`));
        } else {
          resolveGit({ stdout, stderr });
        }
      },
    );
    child.stdin?.end();
  });
}

function killTree(child, signal) {
  const pid = typeof child.pid === "number" && child.pid > 0 ? child.pid : undefined;
  const fallbackKill = () => {
    try {
      child.kill(signal);
    } catch {
      /* already exited */
    }
  };
  if (process.platform === "win32" && pid) {
    try {
      const sysRoot = process.env.SystemRoot || "C:\\Windows";
      const taskkill = join(sysRoot, "System32", "taskkill.exe");
      // Do not race child.kill() against taskkill /T: terminating the parent
      // first can cause taskkill to miss grandchildren. Use cwd=sysRoot so
      // taskkill never pins a worktree or temp directory handle.
      const killer = spawn(taskkill, ["/F", "/T", "/PID", String(pid)], {
        cwd: sysRoot,
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", fallbackKill);
      killer.once("exit", (code) => {
        if (code !== 0) fallbackKill();
      });
      return;
    } catch {
      /* fall through to direct kill */
    }
  } else if (process.platform !== "win32" && pid) {
    // On POSIX, child is spawned detached into its own process group (PGID === pid),
    // so signaling -pid terminates the wrapper, grandchild pi, and any tool children.
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      /* process group already gone or unavailable; fall through to direct kill */
    }
  }
  fallbackKill();
}

function readStdinAll() {
  return new Promise((resolveStdin, rejectStdin) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    process.stdin.on("end", () => resolveStdin(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", rejectStdin);
    process.stdin.resume();
  });
}

function loadValidatedRole(agentDir, roleName) {
  const rolePath = join(agentDir, "roles", `${roleName}.json`);
  if (!existsSync(rolePath)) {
    return { error: `Role "${roleName}" not found at ${rolePath}` };
  }
  const parsed = readJsonSafe(rolePath);
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.tools) || parsed.tools.length === 0) {
    return { error: `Role "${roleName}" has missing or invalid tools allowlist (${rolePath})` };
  }
  return {
    thinking: typeof parsed.thinking === "string" ? parsed.thinking : undefined,
  };
}

async function createEphemeralWorktree(repoCwd, worktreeRoot, runId, agentId, parentRef) {
  const top = (await gitRun(["rev-parse", "--show-toplevel"], repoCwd)).stdout.trim();
  const rootAbs = resolve(repoCwd, worktreeRoot);
  mkdirSync(rootAbs, { recursive: true });
  const wtPath = join(rootAbs, `${runId}-${agentId}`);
  const branch = `fleet/${runId}-${agentId}`;
  await gitRun(["worktree", "add", "-b", branch, wtPath, parentRef || "HEAD"], top);
  return { repoTop: top, wtPath, branch };
}

async function cleanupEphemeralWorktree(worktree, retain) {
  if (!worktree) return undefined;
  if (retain) return "retained_by_flag";
  try {
    const status = (await gitRun(["status", "--porcelain", "--untracked-files=normal"], worktree.wtPath)).stdout.trim();
    if (status.length > 0) {
      return "WORKTREE_CLEANUP_REQUIRED";
    }
    await gitRun(["worktree", "remove", "--force", worktree.wtPath], worktree.repoTop);
    return "removed";
  } catch {
    return "WORKTREE_CLEANUP_REQUIRED";
  }
}

function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

async function resolveInstructionText(parsed) {
  const { opts } = parsed;
  let instruction = parsed.instruction;
  if (opts.instructionFile) {
    try {
      instruction = opts.instructionFile === "-"
        ? (await readStdinAll()).trim()
        : readFileSync(opts.instructionFile, "utf8").trim();
    } catch (err) {
      return { error: `failed to read instruction file "${opts.instructionFile}": ${err.message}` };
    }
    if (!instruction) {
      return { error: "instruction is empty." };
    }
  }
  return { instruction };
}

function runVerifyCommand(verifyCmd, cwd, timeoutMs = 120_000) {
  return new Promise((resolveVerify) => {
    const startedAt = Date.now();
    const child = spawn(verifyCmd, {
      cwd,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    let tail = "";
    let timedOut = false;
    let forceKillTimer;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, "SIGTERM");
      forceKillTimer = setTimeout(() => killTree(child, "SIGKILL"), 3_000);
      forceKillTimer.unref?.();
    }, timeoutMs);
    const onData = (chunk) => {
      tail = (tail + chunk).slice(-4096);
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("error", (err) => {
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      resolveVerify({ ok: false, exitCode: 1, timedOut, wallMs: Date.now() - startedAt, outputTail: err.message });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      resolveVerify({
        ok: !timedOut && code === 0,
        exitCode: code,
        timedOut,
        wallMs: Date.now() - startedAt,
        outputTail: tail.trim(),
      });
    });
  });
}

function extractToolDetail(args) {
  if (!args || typeof args !== "object") return "";
  if (typeof args.path === "string" && args.path.trim()) {
    return args.path.trim().slice(0, 100);
  }
  if (typeof args.command === "string" && args.command.trim()) {
    const compact = args.command.replace(/\s+/g, " ").trim();
    return compact.length > 80 ? `${compact.slice(0, 77)}...` : compact;
  }
  if (typeof args.pattern === "string" && args.pattern.trim()) {
    return args.pattern.trim().slice(0, 60);
  }
  return "";
}

function createProgressEmitter({ streamJson, quiet }) {
  const writeStderr = !quiet && !streamJson;
  const safeWrite = (stream, text) => {
    try {
      if (stream && !stream.destroyed && stream.writable) stream.write(text);
    } catch {
      /* detached parent may have closed pipe */
    }
  };
  return (ev) => {
    if (!ev || typeof ev !== "object") return;
    if (streamJson) {
      safeWrite(process.stdout, `${JSON.stringify({ ...ev, ts: Date.now() })}\n`);
      return;
    }
    if (!writeStderr) return;
    const tag = ev.id ? `[pi subagent ${ev.id}]` : "[pi subagent]";
    if (ev.type === "start") {
      const parts = [
        `start`,
        `model=${ev.model}`,
        ev.role ? `role=${ev.role}` : "",
        ev.max_turns ? `max_turns=${ev.max_turns}` : "",
        Array.isArray(ev.allow_write) && ev.allow_write.length > 0
          ? `allow_write=${ev.allow_write.join(",")}`
          : "",
        ev.worktree ? `worktree=${ev.worktree}` : "",
        ev.events_path ? `events=${ev.events_path}` : "",
      ].filter(Boolean);
      safeWrite(process.stderr, `${tag} ${parts.join(" ")}\n`);
    } else if (ev.type === "tool_start") {
      safeWrite(
        process.stderr,
        `${tag} tool #${ev.tool_calls} ${ev.tool}${ev.detail ? ` ${ev.detail}` : ""}\n`,
      );
    } else if (ev.type === "tool_end" && ev.is_error) {
      safeWrite(
        process.stderr,
        `${tag} tool_error ${ev.tool}${ev.error_streak ? ` (streak=${ev.error_streak})` : ""}\n`,
      );
    } else if (ev.type === "turn") {
      const turnLabel = ev.max_turns ? `${ev.turn}/${ev.max_turns}` : String(ev.turn);
      safeWrite(
        process.stderr,
        `${tag} turn ${turnLabel} tools=${ev.tool_calls} cost=$${Number(ev.cost_usd || 0).toFixed(4)} wall=${formatDuration(ev.wall_ms || 0)}\n`,
      );
    } else if (ev.type === "verify") {
      safeWrite(
        process.stderr,
        `${tag} verify ${ev.ok ? "ok" : `failed (exit ${ev.exit_code})`} wall=${formatDuration(ev.wall_ms || 0)}\n`,
      );
    } else if (ev.type === "stage") {
      process.stderr.write(`${tag} ${ev.message}\n`);
    } else if (ev.type === "done") {
      process.stderr.write(
        `${tag} done status=${ev.status} turns=${ev.turns} tools=${ev.tool_calls} cost=$${Number(ev.cost_usd || 0).toFixed(4)} wall=${formatDuration(ev.wall_ms || 0)}\n`,
      );
    }
  };
}

async function runSingleChildInvocation({
  instruction,
  guardianPath,
  resolvedModel,
  role,
  effectiveCwd,
  repoCwd,
  worktree,
  runId,
  agentId,
  runDir,
  agentDirOut,
  timeoutMs,
  budgetUsd,
  maxTurns,
  maxErrorStreak,
  noCommit,
  allowWrite,
  denyCommands,
  sessionFile,
  rpc = false,
  persistent = false,
  host,
  remoteCwd,
  onProgress,
  fleetHome,
}) {
  mkdirSync(agentDirOut, { recursive: true });
  const isRpc = Boolean(rpc || persistent);
  const isPersistent = Boolean(persistent);
  const boardFile = (process.env.PI_BOARD_FILE || "").trim();
  const boardExtPath = join(dirname(guardianPath), "board.ts");
  const extraExtensions = boardFile && existsSync(boardExtPath) ? [boardExtPath] : undefined;
  const useStdinInstruction = !isRpc && shouldPassInstructionViaStdin(instruction);
  const childArgv = buildCliSubagentChildArgv({
    instruction,
    stdinInstruction: useStdinInstruction,
    rpc: isRpc,
    guardianPath,
    extraExtensions,
    sessionFile,
    model: resolvedModel.model,
    provider: resolvedModel.provider,
    thinking: resolvedModel.thinking,
  });

  const resolvedRepoCwd = repoCwd || (process.env.PI_REPO_CWD || "").trim() || effectiveCwd;
  const envBoardId = (process.env.PI_BOARD_ID || "").trim() || undefined;
  const envThread = (process.env.PI_THREAD || "").trim() || undefined;
  const envOwner = (process.env.PI_BOARD_OWNER || "").trim() || undefined;
  const detachedIpc = process.env.PI_DETACHED_IPC === "1";
  if (detachedIpc) {
    process.stdout?.on?.("error", () => {});
    process.stderr?.on?.("error", () => {});
  }
  const safeIpcToken = (s) => String(s || "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 48);
  const ipcEndpoint = isRpc
    ? (process.platform === "win32"
      ? `\\\\.\\pipe\\pi-agent-${safeIpcToken(runId)}-${safeIpcToken(agentId)}`
      : join(agentDirOut, "rpc.sock"))
    : undefined;

  writeFileSync(join(agentDirOut, "instruction.md"), `${instruction}\n`);
  writeFileSync(
    join(agentDirOut, "agent.json"),
    `${JSON.stringify({
      id: agentId,
      runId,
      supervisor_pid: process.pid,
      ipc_endpoint: ipcEndpoint,
      mode: isRpc ? "rpc" : "oneshot",
      persistent: isPersistent || undefined,
      provider: resolvedModel.provider,
      model: resolvedModel.model,
      thinking: resolvedModel.thinking,
      role,
      owner: envOwner,
      host: host || undefined,
      remote_cwd: remoteCwd || undefined,
      session_file: sessionFile || undefined,
      cwd: effectiveCwd,
      repo_cwd: resolvedRepoCwd,
      board_id: envBoardId,
      thread: envThread,
      worktree: worktree ? worktree.wtPath : undefined,
      branch: worktree ? worktree.branch : undefined,
      timeoutMs,
      maxTurns,
      noCommit: Boolean(noCommit) || undefined,
      worktreeRoot: worktree ? dirname(worktree.wtPath) : undefined,
      allowWrite: Array.isArray(allowWrite) && allowWrite.length > 0 ? allowWrite : undefined,
      denyCommands: Array.isArray(denyCommands) && denyCommands.length > 0 ? denyCommands : undefined,
    }, null, 2)}\n`,
  );

  const {
    PI_GUARDIAN_LOADED: _dropLoaded,
    PI_GUARDIAN_NO_COMMIT: _dropNoCommit,
    PI_GUARDIAN_MAX_TURNS: _dropMaxTurns,
    PI_GUARDIAN_ALLOW_WRITE: _dropAllowWrite,
    PI_GUARDIAN_DENY_COMMANDS: _dropDenyCommands,
    PI_WRAPPER_HOPS: _dropHops,
    ...inheritedEnv
  } = process.env;
  void _dropLoaded;
  void _dropNoCommit;
  void _dropMaxTurns;
  void _dropAllowWrite;
  void _dropDenyCommands;
  void _dropHops;

  const wrapperPath = join(__dirname, "pi-wrapper.cjs");
  const eventsPath = join(agentDirOut, "events.jsonl");
  const stderrPath = join(agentDirOut, "stderr.log");
  const startedAt = Date.now();
  const normalizedAllowWrite = Array.isArray(allowWrite) && allowWrite.length > 0 ? allowWrite : undefined;
  const normalizedDenyCommands = Array.isArray(denyCommands) && denyCommands.length > 0 ? denyCommands : undefined;

  const baseChildEnv = {
    ...inheritedEnv,
    ...(useStdinInstruction ? { PI_STDIN_WAIT: "1" } : {}),
    PI_NO_SPOOF: process.env.PI_NO_SPOOF ?? "0",
    PI_GUARDIAN_RUN_ID: runId,
    PI_GUARDIAN_AGENT_ID: agentId,
    PI_GUARDIAN_RUN_DIR: runDir,
    PI_GUARDIAN_AGENT_DIR: agentDirOut,
    ...(role ? { PI_GUARDIAN_ROLE: role } : {}),
    ...(noCommit ? { PI_GUARDIAN_NO_COMMIT: "1" } : {}),
    ...(maxTurns !== undefined ? { PI_GUARDIAN_MAX_TURNS: String(maxTurns) } : {}),
    ...(normalizedAllowWrite ? { PI_GUARDIAN_ALLOW_WRITE: JSON.stringify(normalizedAllowWrite) } : {}),
    ...(normalizedDenyCommands ? { PI_GUARDIAN_DENY_COMMANDS: JSON.stringify(normalizedDenyCommands) } : {}),
    ...(boardFile ? { PI_BOARD_FILE: boardFile, PI_BOARD_AGENT_ID: process.env.PI_BOARD_AGENT_ID || agentId } : {}),
    PI_FLEET_RUN_ID: runId,
    PI_FLEET_AGENT_ID: agentId,
    PI_FLEET_STATE_DIR: runDir,
    PI_FLEET_AGENT_DIR: agentDirOut,
  };

  let child;
  if (host) {
    if (!remoteSsh) {
      throw new Error("pi-remote-ssh.cjs is missing; cannot spawn remote SSH worker");
    }
    const fh = fleetHome || getFleetHome();
    if (connectOrStartBus) {
      try {
        const s = await connectOrStartBus(fh, { autoStart: true });
        if (s) s.destroy();
      } catch { /* best-effort warm-up for reverse tunnel */ }
    }
    const busMeta = readBusMeta ? readBusMeta(fh) : null;
    const localBusPort = busMeta && Number.isInteger(busMeta.sse_port) ? busMeta.sse_port : 0;
    const remotePiBaseArgs = [
      "--mode", "rpc",
      "--no-context-files",
      "--no-extensions",
      "--no-mcp",
      ...(resolvedModel.provider ? ["--provider", resolvedModel.provider] : []),
      "--model", resolvedModel.model,
      ...(resolvedModel.thinking ? ["--thinking", resolvedModel.thinking] : []),
    ];
    const remoteEnvVars = {
      PI_NO_SPOOF: "1",
      PI_GUARDIAN_RUN_ID: runId,
      PI_GUARDIAN_AGENT_ID: agentId,
      ...(role ? { PI_GUARDIAN_ROLE: role } : {}),
      ...(noCommit ? { PI_GUARDIAN_NO_COMMIT: "1" } : {}),
      ...(maxTurns !== undefined ? { PI_GUARDIAN_MAX_TURNS: String(maxTurns) } : {}),
      ...(normalizedAllowWrite ? { PI_GUARDIAN_ALLOW_WRITE: JSON.stringify(normalizedAllowWrite) } : {}),
      ...(normalizedDenyCommands ? { PI_GUARDIAN_DENY_COMMANDS: JSON.stringify(normalizedDenyCommands) } : {}),
      ...(envBoardId ? { PI_BOARD_ID: envBoardId } : {}),
      ...(envOwner ? { PI_BOARD_OWNER: envOwner } : {}),
      ...(envThread ? { PI_THREAD: envThread } : {}),
      PI_BOARD_AGENT_ID: process.env.PI_BOARD_AGENT_ID || agentId,
      ...(process.env.PI_BOARD_START_OFFSET ? { PI_BOARD_START_OFFSET: process.env.PI_BOARD_START_OFFSET } : {}),
      ...(busMeta && busMeta.auth_token ? { PI_BOARD_TOKEN: busMeta.auth_token } : {}),
    };
    const sshSpec = remoteSsh.buildSshRpcSpawnSpec({
      host,
      remoteCwd: remoteCwd || effectiveCwd,
      agentId,
      piBaseArgs: remotePiBaseArgs,
      envVars: remoteEnvVars,
      localBusPort,
      persistSession: Boolean(sessionFile),
    });
    child = spawn(sshSpec.bin, sshSpec.argv, {
      cwd: existsSync(effectiveCwd) ? effectiveCwd : process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
      env: inheritedEnv,
    });
  } else {
    const localEnv = remoteSsh
      ? remoteSsh.applyWindowsSshSubshellEnv(baseChildEnv, dirname(dirname(guardianPath)))
      : baseChildEnv;
    child = spawn(process.execPath, [wrapperPath, ...childArgv], {
      cwd: effectiveCwd,
      stdio: [isRpc || useStdinInstruction ? "pipe" : "ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
      env: localEnv,
    });
  }

  const writeRpcLine = (obj) => {
    if (!isRpc || !child.stdin || child.stdin.destroyed || child.exitCode !== null) return false;
    try {
      child.stdin.write(`${JSON.stringify(obj)}\n`, "utf8");
      return true;
    } catch {
      return false;
    }
  };

  let rpcClosing = false;
  let rpcIdle = false;
  let rpcSettledCleanly = false;
  const closeRpcGracefully = () => {
    if (rpcClosing) return;
    rpcClosing = true;
    try { child.stdin?.end(); } catch { /* ignore */ }
    if (!forceKillTimer) {
      forceKillTimer = setTimeout(() => {
        if (child.exitCode === null) killTree(child, "SIGTERM");
      }, 5_000);
      forceKillTimer.unref?.();
    }
  };

  if (child.stdin) {
    child.stdin.on("error", () => { /* child exited before reading stdin */ });
    if (isRpc) {
      writeRpcLine({ id: "init-1", type: "prompt", message: instruction });
    } else if (useStdinInstruction) {
      child.stdin.end(instruction, "utf8");
    }
  }

  if (child.pid) {
    writeFileSync(join(agentDirOut, "pi.pid"), `${child.pid}\n`);
  }

  if (onProgress) {
    const modelTag = [
      resolvedModel.provider ? `${resolvedModel.provider}/${resolvedModel.model}` : resolvedModel.model,
      resolvedModel.thinking ? `:${resolvedModel.thinking}` : "",
    ].join("");
    onProgress({
      type: "start",
      run_id: runId,
      id: agentId,
      model: modelTag,
      role,
      cwd: effectiveCwd,
      worktree: worktree ? worktree.wtPath : undefined,
      max_turns: maxTurns,
      allow_write: normalizedAllowWrite,
      events_path: eventsPath,
      ipc_endpoint: ipcEndpoint,
    });
  }

  let deadlineTrigger = null;
  let aborted = false;
  let runawayTrigger = null;
  let deadlineInterval;
  let forceKillTimer;
  let lastActivityAt = startedAt;
  let hasActivity = false;

  const hasLiveLimits =
    budgetUsd !== undefined || maxTurns !== undefined || maxErrorStreak !== undefined;
  let liveTurns = 0;
  let liveToolCalls = 0;
  let liveCostUsd = 0;
  let liveErrorStreak = 0;
  let liveStreamChars = 0;
  let lastStreamProgressAt = 0;

  const checkLiveRunaway = (state) => {
    if (!hasLiveLimits || runawayTrigger || deadlineTrigger || aborted) return;
    const verdict = evaluateLiveRunawayLimit(state, { budgetUsd, maxTurns, maxErrorStreak });
    if (verdict.stop) {
      runawayTrigger = verdict;
      killTree(child, "SIGTERM");
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => killTree(child, "SIGKILL"), 5_000);
        forceKillTimer.unref?.();
      }
    }
  };

  let latestAssistantText = "";

  const inspectLiveEventLine = (line) => {
    if ((!isRpc && !hasLiveLimits && !onProgress) || !line.trim()) return;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    if (!ev || typeof ev !== "object") return;

    // Unified RPC protocol handling: auto-cancel unexpected interactive dialogs,
    // relay command responses to parent, and handle turn settlement (exit-on-idle vs persistent).
    if (isRpc) {
      if (ev.type === "extension_ui_request") {
        const m = ev.method;
        if (m === "select" || m === "confirm" || m === "input" || m === "editor") {
          writeRpcLine({ type: "extension_ui_response", id: ev.id, cancelled: true });
        }
        return;
      }
      if (ev.type === "response") {
        if (typeof ev.id === "string" && ipcPendingAck.has(ev.id)) {
          const sock = ipcPendingAck.get(ev.id);
          ipcPendingAck.delete(ev.id);
          try {
            if (sock && !sock.destroyed && sock.writable) sock.write(`${JSON.stringify(ev)}\n`);
          } catch { /* ignore */ }
        }
        if (typeof ev.id === "string" && busPendingAck.has(ev.id)) {
          const busReqId = busPendingAck.get(ev.id);
          busPendingAck.delete(ev.id);
          busConn?.send({
            type: "rpc_res",
            req_id: busReqId,
            ok: ev.success !== false,
            response: ev,
            ...(ev.error ? { error: ev.error } : {}),
          });
        }
        if (onProgress) onProgress({ type: "rpc_response", id: agentId, response: ev });
        return;
      }
      if (ev.type === "agent_settled") {
        rpcIdle = true;
        emitBusWorkerUpdate(isPersistent ? "idle" : "done");
        if (isPersistent) {
          if (onProgress) {
            onProgress({
              type: "agent_settled",
              id: agentId,
              run_id: runId,
              aborted: Boolean(ev.aborted),
              turns: liveTurns,
              tool_calls: liveToolCalls,
              cost_usd: Number(liveCostUsd.toFixed(6)),
              result: latestAssistantText,
              session_file: sessionFile,
              wall_ms: Date.now() - startedAt,
            });
          }
          try {
            writeFileSync(
              join(agentDirOut, "state.json"),
              `${JSON.stringify({
                id: agentId,
                run_id: runId,
                status: "idle",
                role,
                provider: resolvedModel.provider,
                model: resolvedModel.model,
                thinking: resolvedModel.thinking,
                cwd: effectiveCwd,
                turns: liveTurns,
                tool_calls: liveToolCalls,
                cost_usd: Number(liveCostUsd.toFixed(6)),
                wall_ms: Date.now() - startedAt,
                result: latestAssistantText,
              }, null, 2)}\n`,
            );
          } catch {
            /* best-effort idle state persistence */
          }
        } else {
          // Default exit-on-idle lifecycle: flush --session cleanly and exit to 0 MiB idle RAM!
          if (!ev.aborted) rpcSettledCleanly = true;
          closeRpcGracefully();
        }
        return;
      }
    }

    if (ev.type === "message_update" && ev.assistantMessageEvent && typeof ev.assistantMessageEvent === "object") {
      const delta = ev.assistantMessageEvent.delta;
      if (typeof delta === "string" && delta.length > 0) {
        liveStreamChars += delta.length;
        const now = Date.now();
        if (onProgress && now - lastStreamProgressAt >= 1000) {
          lastStreamProgressAt = now;
          onProgress({
            type: "stream",
            id: agentId,
            stream_chars: liveStreamChars,
            wall_ms: now - startedAt,
          });
        }
      }
      return;
    }
    if (ev.type === "message_end" && ev.message && ev.message.role === "assistant") {
      liveTurns += 1;
      const totalCost = ev.message.usage && ev.message.usage.cost && ev.message.usage.cost.total;
      if (typeof totalCost === "number" && Number.isFinite(totalCost) && totalCost >= 0) {
        liveCostUsd += totalCost;
      }
      if (Array.isArray(ev.message.content)) {
        const texts = [];
        for (const blk of ev.message.content) {
          if (blk && blk.type === "text" && typeof blk.text === "string") texts.push(blk.text);
        }
        if (texts.length > 0) latestAssistantText = texts.join("\n");
      }
      if (onProgress) {
        onProgress({
          type: "turn",
          id: agentId,
          turn: liveTurns,
          max_turns: maxTurns,
          tool_calls: liveToolCalls,
          cost_usd: Number(liveCostUsd.toFixed(6)),
          wall_ms: Date.now() - startedAt,
          stop_reason: typeof ev.message.stopReason === "string" ? ev.message.stopReason : undefined,
        });
      }
      emitBusWorkerUpdate("running");
      if (hasLiveLimits && !runawayTrigger) {
        const willContinue = ev.message.stopReason === "toolUse";
        checkLiveRunaway({
          costUsd: liveCostUsd,
          turns: willContinue ? liveTurns : Math.max(0, liveTurns - 1),
          errorStreak: liveErrorStreak,
        });
      }
    } else if (ev.type === "tool_execution_start") {
      liveToolCalls += 1;
      lastBusTool = typeof ev.toolName === "string" ? ev.toolName : "tool";
      emitBusWorkerUpdate("running");
      if (onProgress) {
        onProgress({
          type: "tool_start",
          id: agentId,
          tool: typeof ev.toolName === "string" ? ev.toolName : "tool",
          detail: extractToolDetail(ev.args),
          turns: liveTurns,
          tool_calls: liveToolCalls,
          wall_ms: Date.now() - startedAt,
        });
      }
      if (hasLiveLimits && !runawayTrigger && liveTurns > 0) {
        checkLiveRunaway({
          costUsd: liveCostUsd,
          turns: liveTurns,
          errorStreak: liveErrorStreak,
        });
      }
    } else if (ev.type === "turn_start") {
      if (hasLiveLimits && !runawayTrigger && liveTurns > 0) {
        checkLiveRunaway({
          costUsd: liveCostUsd,
          turns: liveTurns,
          errorStreak: liveErrorStreak,
        });
      }
    } else if (ev.type === "tool_execution_end") {
      liveErrorStreak = ev.isError ? liveErrorStreak + 1 : 0;
      if (onProgress) {
        onProgress({
          type: "tool_end",
          id: agentId,
          tool: typeof ev.toolName === "string" ? ev.toolName : "tool",
          is_error: Boolean(ev.isError),
          error_streak: liveErrorStreak,
          duration_ms: typeof ev.durationMs === "number" ? ev.durationMs : undefined,
          wall_ms: Date.now() - startedAt,
        });
      }
      if (hasLiveLimits && !runawayTrigger) {
        checkLiveRunaway({
          costUsd: liveCostUsd,
          turns: liveTurns,
          errorStreak: liveErrorStreak,
        });
      }
    }
  };

  const onParentSignal = () => {
    const alreadyAborted = aborted;
    aborted = true;
    killTree(child, alreadyAborted ? "SIGKILL" : "SIGTERM");
    if (!alreadyAborted && !forceKillTimer) {
      forceKillTimer = setTimeout(() => killTree(child, "SIGKILL"), 5_000);
      forceKillTimer.unref?.();
    }
  };
  const signals = process.platform === "win32" ? ["SIGINT", "SIGBREAK", "SIGTERM"] : ["SIGINT", "SIGTERM"];
  for (const sig of signals) process.on(sig, onParentSignal);

  // Per-worker local IPC server (Windows Named Pipe / Unix domain socket) +
  // outbound duplex connection to the Zig `pi-busd` event-bus sidecar (kernel-EOF
  // liveness + single muxed RPC router + <1ms live telemetry).
  const ipcPendingAck = new Map();
  const busPendingAck = new Map();
  let lastBusTool = "";
  let busConn = null;
  const emitBusWorkerUpdate = (statusOverride) => {
    if (!busConn || !busConn.isConnected()) return;
    busConn.send({
      type: "worker_update",
      id: agentId,
      status: statusOverride || (rpcIdle ? "idle" : "running"),
      turns: liveTurns,
      tool_calls: liveToolCalls,
      cost_usd: Number(liveCostUsd.toFixed(6)),
      last_tool: lastBusTool,
      streaming: !rpcIdle,
    });
  };
  if (isRpc && createBusConnection) {
    try {
      busConn = createBusConnection({
        fleetHome: fleetHome || getFleetHome(),
        autoStart: true,
        reconnect: true,
        onConnect: (c) => {
          c.send({
            type: "hello",
            role: "worker",
            id: agentId,
            run_id: runId,
            board_id: (process.env.PI_BOARD_ID || "").trim(),
            owner: (process.env.PI_BOARD_OWNER || "coordinator").trim(),
            thread: (process.env.PI_THREAD || "").trim(),
            worker_role: role || "worker",
            cwd: remoteCwd || effectiveCwd,
            ...(host ? { host } : {}),
            model: resolvedModel.provider ? `${resolvedModel.provider}/${resolvedModel.model}` : (resolvedModel.model || ""),
            pid: process.pid,
            allow_write: Array.isArray(allowWrite) ? allowWrite : [],
          });
          emitBusWorkerUpdate();
        },
        onMessage: (msg) => {
          if (!msg || msg.type !== "rpc_fwd" || typeof msg.req_id !== "string") return;
          const busReqId = msg.req_id;
          const cmdName = String(msg.cmd || "");
          const payload = msg.payload && typeof msg.payload === "object" ? msg.payload : {};
          if (cmdName === "status") {
            busConn.send({
              type: "rpc_res",
              req_id: busReqId,
              ok: true,
              response: {
                id: busReqId,
                type: "response",
                success: true,
                data: {
                  id: agentId,
                  run_id: runId,
                  status: rpcIdle ? "idle" : "running",
                  persistent: isPersistent || undefined,
                  turns: liveTurns,
                  tool_calls: liveToolCalls,
                  cost_usd: Number(liveCostUsd.toFixed(6)),
                  stream_chars: liveStreamChars,
                  wall_ms: Date.now() - startedAt,
                  ipc_endpoint: ipcEndpoint,
                  bus_mux: true,
                },
              },
            });
          } else if (cmdName === "close") {
            closeRpcGracefully();
            busConn.send({
              type: "rpc_res",
              req_id: busReqId,
              ok: true,
              response: { id: busReqId, type: "response", success: true, data: { command: "close", status: "closing" } },
            });
          } else if (cmdName === "abort") {
            onParentSignal();
            busConn.send({
              type: "rpc_res",
              req_id: busReqId,
              ok: true,
              response: { id: busReqId, type: "response", success: true, data: { command: "abort", status: "aborted" } },
            });
          } else if (cmdName === "steer" || cmdName === "follow_up" || cmdName === "prompt") {
            if (cmdName === "prompt") {
              rpcIdle = false;
              lastActivityAt = Date.now();
            }
            const innerId = `bus-${Date.now().toString(36)}-${busReqId.slice(-6)}`;
            busPendingAck.set(innerId, busReqId);
            if (!writeRpcLine({ ...payload, type: cmdName, id: innerId })) {
              busPendingAck.delete(innerId);
              busConn.send({
                type: "rpc_res",
                req_id: busReqId,
                ok: false,
                error: "Worker RPC stdin is closed",
              });
            }
          } else {
            busConn.send({
              type: "rpc_res",
              req_id: busReqId,
              ok: false,
              error: `Unknown RPC command "${cmdName}"`,
            });
          }
        },
      });
      void busConn.connect();
    } catch {
      busConn = null;
    }
  }
  let ipcServer = null;
  if (isRpc && ipcEndpoint) {
    if (process.platform !== "win32") {
      try { if (existsSync(ipcEndpoint)) unlinkSync(ipcEndpoint); } catch { /* ignore */ }
    }
    try {
      ipcServer = createServer((socket) => {
        socket.setEncoding("utf8");
        let sockBuf = "";
        const sendReply = (obj) => {
          try {
            if (!socket.destroyed && socket.writable) socket.write(`${JSON.stringify(obj)}\n`);
          } catch { /* ignore */ }
        };
        const cleanupSockPending = () => {
          for (const [k, s] of ipcPendingAck.entries()) {
            if (s === socket) ipcPendingAck.delete(k);
          }
        };
        socket.on("close", cleanupSockPending);
        socket.on("error", cleanupSockPending);
        socket.on("data", (chunk) => {
          sockBuf += chunk;
          let nl = sockBuf.indexOf("\n");
          while (nl !== -1) {
            const raw = sockBuf.slice(0, nl).trim();
            sockBuf = sockBuf.slice(nl + 1);
            if (raw) {
              let cmd;
              try { cmd = JSON.parse(raw); } catch { cmd = null; }
              if (cmd && typeof cmd === "object" && typeof cmd.type === "string") {
                const reqId = typeof cmd.id === "string" && cmd.id ? cmd.id : `ipc-${Date.now().toString(36)}`;
                if (cmd.type === "status") {
                  sendReply({
                    id: reqId,
                    type: "response",
                    success: true,
                    data: {
                      id: agentId,
                      run_id: runId,
                      status: rpcIdle ? "idle" : "running",
                      persistent: isPersistent || undefined,
                      turns: liveTurns,
                      tool_calls: liveToolCalls,
                      cost_usd: Number(liveCostUsd.toFixed(6)),
                      stream_chars: liveStreamChars,
                      wall_ms: Date.now() - startedAt,
                      ipc_endpoint: ipcEndpoint,
                    },
                  });
                } else if (cmd.type === "close") {
                  closeRpcGracefully();
                  sendReply({ id: reqId, type: "response", success: true, data: { command: "close", status: "closing" } });
                } else if (cmd.type === "abort") {
                  onParentSignal();
                  sendReply({ id: reqId, type: "response", success: true, data: { command: "abort", status: "aborted" } });
                } else if (cmd.type === "steer" || cmd.type === "follow_up" || cmd.type === "prompt") {
                  if (cmd.type === "prompt") {
                    rpcIdle = false;
                    lastActivityAt = Date.now();
                  }
                  ipcPendingAck.set(reqId, socket);
                  if (!writeRpcLine({ ...cmd, id: reqId })) {
                    ipcPendingAck.delete(reqId);
                    sendReply({ id: reqId, type: "response", success: false, error: "Worker RPC stdin is closed" });
                  }
                } else {
                  sendReply({ id: reqId, type: "response", success: false, error: `Unknown IPC command "${cmd.type}"` });
                }
              }
            }
            nl = sockBuf.indexOf("\n");
          }
          if (sockBuf.length > MAX_STDOUT_LINE_BYTES) sockBuf = "";
        });
      });
      ipcServer.on("error", () => { /* best-effort IPC bind */ });
      ipcServer.listen(ipcEndpoint, () => {
        if (process.platform !== "win32") {
          try { chmodSync(ipcEndpoint, 0o600); } catch { /* ignore */ }
        }
      });
      ipcServer.unref?.();
    } catch {
      ipcServer = null;
    }
  }

  // Parent stdin JSONL command bridge (enables live steer/follow_up/prompt/abort/close on ANY RPC worker)
  let parentStdinBuf = "";
  let onParentStdinData = null;
  let onParentStdinEnd = null;
  if (isRpc && process.stdin && !process.stdin.isTTY) {
    onParentStdinData = (chunk) => {
      parentStdinBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let nl = parentStdinBuf.indexOf("\n");
      while (nl !== -1) {
        const raw = parentStdinBuf.slice(0, nl).trim();
        parentStdinBuf = parentStdinBuf.slice(nl + 1);
        if (raw) {
          let cmd;
          try { cmd = JSON.parse(raw); } catch { cmd = null; }
          if (cmd && typeof cmd === "object" && typeof cmd.type === "string") {
            if (cmd.type === "close") {
              closeRpcGracefully();
            } else if (cmd.type === "steer" || cmd.type === "follow_up" || cmd.type === "prompt" || cmd.type === "abort") {
              if (cmd.type === "prompt") {
                rpcIdle = false;
                lastActivityAt = Date.now();
              }
              writeRpcLine(cmd);
            }
          }
        }
        nl = parentStdinBuf.indexOf("\n");
      }
      if (parentStdinBuf.length > MAX_STDOUT_LINE_BYTES) parentStdinBuf = "";
    };
    onParentStdinEnd = () => {
      if (isPersistent && !detachedIpc) closeRpcGracefully();
    };
    process.stdin.on("data", onParentStdinData);
    process.stdin.on("end", onParentStdinEnd);
    process.stdin.resume();
  }

  const checkEveryMs = Math.min(5_000, Math.max(150, Math.floor((timeoutMs || DEFAULT_IDLE_TIMEOUT_MS) / 4)));
  deadlineInterval = setInterval(() => {
    if (deadlineTrigger || runawayTrigger || aborted || (isPersistent && rpcIdle)) return;
    const now = Date.now();
    const verdict = evaluateSubagentDeadline(now - startedAt, now - lastActivityAt, {
      timeoutMs,
      hasActivity,
    });
    if (verdict.stop) {
      deadlineTrigger = verdict;
      killTree(child, "SIGTERM");
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => killTree(child, "SIGKILL"), 5_000);
        forceKillTimer.unref?.();
      }
    }
  }, checkEveryMs);
  deadlineInterval.unref?.();

  // Stream stdout/stderr to disk while accumulating bounded JSONL for summary.
  let lineBuffer = "";
  let storedBytes = 0;
  const parsedLines = [];
  let stderrTail = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    lineBuffer += chunk;
    let nl = lineBuffer.indexOf("\n");
    while (nl !== -1) {
      const line = lineBuffer.slice(0, nl);
      lineBuffer = lineBuffer.slice(nl + 1);
      if (line.trim()) {
        lastActivityAt = Date.now();
        hasActivity = true;
      }
      try { appendFileSync(eventsPath, `${line}\n`); } catch { /* best-effort */ }
      if (storedBytes + line.length <= MAX_STORED_EVENTS_BYTES) {
        parsedLines.push(line);
        storedBytes += line.length + 1;
      }
      inspectLiveEventLine(line);
      nl = lineBuffer.indexOf("\n");
    }
    if (lineBuffer.length > MAX_STDOUT_LINE_BYTES) {
      lineBuffer = "";
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    try { appendFileSync(stderrPath, chunk); } catch { /* best-effort */ }
    stderrTail = (stderrTail + chunk).slice(-4096);
  });

  const exitCode = await new Promise((resolveExit) => {
    child.once("close", (code) => resolveExit(code));
    child.once("error", () => resolveExit(1));
  });

  clearInterval(deadlineInterval);
  if (forceKillTimer) clearTimeout(forceKillTimer);
  for (const sig of signals) process.off(sig, onParentSignal);
  if (onParentStdinData && process.stdin) process.stdin.off("data", onParentStdinData);
  if (onParentStdinEnd && process.stdin) process.stdin.off("end", onParentStdinEnd);
  if (isRpc && process.stdin && !process.stdin.isTTY) process.stdin.pause();
  for (const [reqId, sock] of ipcPendingAck.entries()) {
    try {
      if (sock && !sock.destroyed && sock.writable) {
        sock.write(`${JSON.stringify({ id: reqId, type: "response", success: false, error: "Worker exited" })}\n`);
      }
    } catch { /* ignore */ }
  }
  ipcPendingAck.clear();
  for (const [, busReqId] of busPendingAck.entries()) {
    busConn?.send({ type: "rpc_res", req_id: busReqId, ok: false, error: "Worker exited" });
  }
  busPendingAck.clear();
  if (busConn) {
    emitBusWorkerUpdate(aborted ? "aborted" : ((exitCode === 0 || rpcSettledCleanly) ? "done" : "error"));
    try { busConn.close(); } catch { /* ignore */ }
    busConn = null;
  }
  if (ipcServer) {
    try { ipcServer.close(); } catch { /* ignore */ }
    if (process.platform !== "win32" && ipcEndpoint) {
      try { if (existsSync(ipcEndpoint)) unlinkSync(ipcEndpoint); } catch { /* ignore */ }
    }
  }

  if (lineBuffer.trim()) {
    try { appendFileSync(eventsPath, `${lineBuffer}\n`); } catch { /* best-effort */ }
    if (storedBytes + lineBuffer.length <= MAX_STORED_EVENTS_BYTES) {
      parsedLines.push(lineBuffer);
    }
    inspectLiveEventLine(lineBuffer);
  }

  const wallMs = Date.now() - startedAt;
  const summary = extractSubagentJsonlSummary(parsedLines.join("\n"));

  let status = "done";
  let error = summary.errorMessage;
  if (runawayTrigger) {
    status = runawayTrigger.status;
    error = runawayTrigger.reason;
  } else if (deadlineTrigger) {
    status = deadlineTrigger.status;
    error = deadlineTrigger.reason;
  } else if (aborted) {
    status = "aborted";
    error = "subagent aborted by parent signal";
  } else if ((!rpcSettledCleanly && exitCode !== 0) || summary.stopReason === "error" || summary.stopReason === "aborted") {
    status = "error";
    if (!error) error = stderrTail.trim() || `child exited with status ${exitCode ?? "null"}`;
  }

  if (status === "error" && isAuthErrorText(`${error || ""}\n${stderrTail}`)) {
    status = "auth_error";
    if (resolvedModel.provider) {
      recordProviderHealth(resolvedModel.provider, "auth_failed", error, fleetHome || getFleetHome());
    }
  } else if (status === "error" && isPolicyRefusalText(`${error || ""}\n${stderrTail}`)) {
    // Content/cybersecurity policy refusal is prompt-scoped, not a provider auth outage:
    // never trip provider-health.json, quarantine from quality posteriors, and allow failover.
    status = "policy_refusal";
  }

  return { status, error, wallMs, summary };
}

function classifyOutcomeWithVerify(childStatus, verifyRes, hasVerifyCmd = false) {
  if (childStatus === "auth_error" || childStatus === "policy_refusal" || childStatus === "aborted") {
    return { status: childStatus, outcomeKind: childStatus, verified: false };
  }
  if (childStatus !== "done") {
    // Symmetric verifier guard: only feed honest_fail into quality posteriors when
    // a verifier is attached (so unverified runs never create failure-only selection bias).
    return { status: childStatus, outcomeKind: "honest_fail", verified: Boolean(hasVerifyCmd) };
  }
  if (!verifyRes) {
    return { status: "done", outcomeKind: "unverified_done", verified: false };
  }
  if (verifyRes.ok) {
    return { status: "done", outcomeKind: "clean_pass", verified: true };
  }
  return { status: "verify_failed", outcomeKind: "silent_flaw", verified: true };
}

async function executeSubagentRoute(parsed, agentDir, routing) {
  const { opts } = parsed;
  const inst = await resolveInstructionText(parsed);
  if (inst.error) {
    console.error(`pi subagent: ${inst.error}`);
    return 2;
  }
  const baseCwd = resolve(opts.cwd || process.cwd());
  if (!existsSync(baseCwd)) {
    console.error(`pi subagent: working directory does not exist: ${baseCwd}`);
    return 2;
  }

  const res = routeTask({
    instruction: inst.instruction,
    role: opts.role,
    cwd: baseCwd,
    verifyCmd: opts.verifyCmd,
    provider: opts.provider,
    thinking: opts.thinking,
    budgetUsd: opts.budgetUsd,
    maxWallMs: opts.maxWallMs,
    explore: opts.explore,
    allowAvoid: opts.allowAvoid,
    skipReconCheck: opts.skipRecon,
    agentDir,
    fleetHome: getFleetHome(),
    routing,
  });

  if (opts.json) {
    const out = { ...res };
    if (!opts.explain) {
      delete out.phi;
      delete out.sfPhi;
    }
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } else {
    process.stdout.write(formatRouteExplanation(res, opts.explain));
  }
  return 0;
}

async function executeSubagentRun(parsed, agentDir, routing) {
  const { opts } = parsed;
  const inst = await resolveInstructionText(parsed);
  if (inst.error) {
    console.error(`pi subagent: ${inst.error}`);
    return 2;
  }
  const instruction = inst.instruction;

  const guardianPath = join(agentDir, "extensions", "guardian.ts");
  if (!existsSync(guardianPath)) {
    console.error(`pi subagent: guardian extension not found at ${guardianPath}; rerun install script.`);
    return 1;
  }

  let roleThinking;
  if (opts.role) {
    const roleCheck = loadValidatedRole(agentDir, opts.role);
    if (roleCheck.error) {
      console.error(`pi subagent: ${roleCheck.error}`);
      return 2;
    }
    roleThinking = roleCheck.thinking;
  }

  const baseCwd = resolve(opts.cwd || process.cwd());
  if (!existsSync(baseCwd)) {
    console.error(`pi subagent: working directory does not exist: ${baseCwd}`);
    return 2;
  }

  const settings = readJsonSafe(join(agentDir, "settings.json"));
  const defaultProvider = settings && typeof settings.defaultProvider === "string"
    ? settings.defaultProvider
    : undefined;

  const fleetHome = getFleetHome();
  const isAuto = opts.model.trim().toLowerCase() === "auto";
  let routeResult = null;
  let resolvedModel;
  let cascadePlan = null;

  const onProgress = createProgressEmitter({
    streamJson: Boolean(opts.streamJson),
    quiet: Boolean(opts.quiet),
  });

  const emitAuthFailure = (providerName, auth) => {
    const reason = auth.reason || `Provider "${providerName}" auth is ${auth.status}; run "pi auth login ${providerName}".`;
    const authPayload = {
      status: "auth_error",
      provider: providerName,
      auth_status: auth.status,
      error: reason,
    };
    if (opts.streamJson) {
      process.stdout.write(`${JSON.stringify({ type: "result", ...authPayload, ts: Date.now() })}\n`);
    } else if (opts.json) {
      process.stdout.write(`${JSON.stringify(authPayload, null, 2)}\n`);
    } else {
      console.error(`pi subagent: ${reason}`);
    }
    return 4;
  };

  if (isAuto) {
    const blockedProviders = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      resolvedModel = undefined;
      cascadePlan = null;
      routeResult = routeTask({
        instruction,
        role: opts.role,
        cwd: baseCwd,
        hasWorktree: Boolean(opts.worktreeRoot),
        verifyCmd: opts.verifyCmd,
        provider: opts.provider,
        thinking: opts.thinking,
        budgetUsd: opts.budgetUsd,
        maxWallMs: opts.maxWallMs,
        timeoutMs: opts.timeoutMs,
        explore: opts.explore,
        allowAvoid: opts.allowAvoid,
        skipReconCheck: opts.skipRecon,
        unhealthyProviders: blockedProviders,
        agentDir,
        fleetHome,
        routing,
      });

      if (routeResult.decision === "abstain_or_split" || routeResult.decision === "recon_then_reroute") {
        if (opts.fallbackOnAbstain && routeResult.safestFallback) {
          const fbParts = parseArmKey(routeResult.safestFallback);
          if (fbParts) {
            resolvedModel = fbParts;
            onProgress({
              type: "stage",
              id: opts.id || "sub-1",
              message: `${routeResult.decision} (${routeResult.reason}); --fallback-on-abstain -> ${routeResult.safestFallback}`,
            });
          }
        }
        if (!resolvedModel) {
          const abstainPayload = {
            status: routeResult.decision,
            reason: routeResult.reason,
            safest_fallback: routeResult.safestFallback,
            route: routeResult,
          };
          if (opts.streamJson) {
            process.stdout.write(`${JSON.stringify({ type: "result", ...abstainPayload, ts: Date.now() })}\n`);
          } else if (opts.json) {
            process.stdout.write(`${JSON.stringify(abstainPayload, null, 2)}\n`);
          } else {
            process.stderr.write(formatRouteExplanation(routeResult, true));
          }
          return 3;
        }
      } else if (routeResult.decision === "cascade" && routeResult.cascade) {
        const s1 = parseArmKey(routeResult.cascade.stage1);
        const s2 = parseArmKey(routeResult.cascade.stage2);
        if (!s1 || !s2) {
          console.error("pi subagent: router produced malformed cascade arm keys.");
          return 1;
        }
        resolvedModel = s1;
        cascadePlan = { stage1: s1, stage2: s2, raw: routeResult.cascade };
      } else {
        const sel = parseArmKey(routeResult.selected);
        if (!sel) {
          console.error("pi subagent: router did not select a runnable arm.");
          return 3;
        }
        resolvedModel = sel;
      }

      const auth = checkProviderAuth(resolvedModel.provider, { fleetHome });
      if (auth.ready) {
        break;
      }
      if (opts.provider || attempt === 2 || !resolvedModel.provider) {
        return emitAuthFailure(resolvedModel.provider || opts.provider || "unknown", auth);
      }
      blockedProviders.push(resolvedModel.provider);
      onProgress({
        type: "stage",
        id: opts.id || "sub-1",
        message: `provider "${resolvedModel.provider}" auth ${auth.status}; failing over to next healthy provider`,
      });
    }
    if (opts.thinking) {
      resolvedModel = { ...resolvedModel, thinking: opts.thinking };
    }
  } else {
    resolvedModel = resolveSubagentCliModelAndThinking({
      model: opts.model,
      provider: opts.provider,
      thinking: opts.thinking,
      roleThinking,
      defaultProvider,
    });
    if (resolvedModel.error) {
      console.error(`pi subagent: ${resolvedModel.error}`);
      return 2;
    }
    const auth = checkProviderAuth(resolvedModel.provider, { fleetHome });
    if (!auth.ready) {
      return emitAuthFailure(resolvedModel.provider, auth);
    }
  }

  const runId = `cli-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const agentId = opts.id || "sub-1";
  const runDir = join(fleetHome, "runs", runId);
  const agentDirOut = join(runDir, "agents", agentId);
  mkdirSync(agentDirOut, { recursive: true });

  let worktree;
  let effectiveCwd = baseCwd;
  if (opts.host) {
    if (opts.syncHead) {
      if (!remoteSsh) {
        console.error("pi subagent: pi-remote-ssh.cjs is missing; cannot sync HEAD to remote host");
        return 1;
      }
      onProgress({ type: "stage", id: agentId, message: `syncing git HEAD${opts.syncDirty ? " + dirty diff" : ""} to ${opts.host}:${opts.remoteCwd || baseCwd}` });
      const syncRes = await remoteSsh.syncGitHeadToRemote({
        host: opts.host,
        remoteCwd: opts.remoteCwd || baseCwd,
        localCwd: baseCwd,
        syncDirty: Boolean(opts.syncDirty),
        agentId,
        runId,
      });
      if (!syncRes.ok) {
        const errPayload = {
          status: "error",
          id: agentId,
          run_id: runId,
          role: opts.role,
          host: opts.host,
          remote_cwd: opts.remoteCwd || baseCwd,
          cwd: baseCwd,
          repo_cwd: baseCwd,
          board_id: (process.env.PI_BOARD_ID || "").trim() || undefined,
          thread: (process.env.PI_THREAD || "").trim() || undefined,
          wall_ms: 0,
          turns: 0,
          tool_calls: 0,
          cost_usd: 0,
          error: syncRes.error,
          result: "",
        };
        try { writeFileSync(join(agentDirOut, "state.json"), `${JSON.stringify(errPayload, null, 2)}\n`); } catch { /* ignore */ }
        if (opts.streamJson) process.stdout.write(`${JSON.stringify({ type: "result", ...errPayload, ts: Date.now() })}\n`);
        else console.error(`pi subagent: ${syncRes.error}`);
        return 1;
      }
    }
  } else if (opts.worktreeRoot) {
    try {
      worktree = await createEphemeralWorktree(baseCwd, opts.worktreeRoot, runId, agentId, opts.parentRef);
      effectiveCwd = worktree.wtPath;
    } catch (err) {
      console.error(`pi subagent: failed to create worktree: ${err.message}`);
      return 1;
    }
  }

  const stageTrace = [];

  let activeModel = resolvedModel;
  let execRes = await runSingleChildInvocation({
    instruction,
    guardianPath,
    resolvedModel: activeModel,
    role: opts.role,
    effectiveCwd,
    repoCwd: baseCwd,
    worktree,
    runId,
    agentId: cascadePlan ? `${agentId}-s1` : agentId,
    runDir,
    agentDirOut,
    timeoutMs: opts.timeoutMs,
    budgetUsd: opts.budgetUsd,
    maxTurns: opts.maxTurns,
    maxErrorStreak: opts.maxErrorStreak,
    noCommit: opts.noCommit,
    allowWrite: opts.allowWrite,
    denyCommands: opts.denyCommands,
    sessionFile: cascadePlan ? undefined : opts.sessionFile,
    rpc: opts.rpc || Boolean(opts.host),
    persistent: cascadePlan ? false : opts.persistent,
    host: opts.host,
    remoteCwd: opts.remoteCwd,
    onProgress,
    fleetHome,
  });

  let verifyRes = null;
  if (opts.verifyCmd && execRes.status === "done") {
    verifyRes = await runVerifyCommand(opts.verifyCmd, effectiveCwd, opts.timeoutMs || 120_000);
    onProgress({
      type: "verify",
      id: cascadePlan ? `${agentId}-s1` : agentId,
      ok: verifyRes.ok,
      exit_code: verifyRes.exitCode,
      wall_ms: verifyRes.wallMs,
    });
  }
  let classified = classifyOutcomeWithVerify(execRes.status, verifyRes, Boolean(opts.verifyCmd));
  if (classified.status === "verify_failed" && !execRes.error) {
    execRes.error = `verify command failed (exit ${verifyRes.exitCode}): ${verifyRes.outputTail}`;
  }

  const s1ArmKey = `${activeModel.provider || "default"}/${activeModel.model}:${activeModel.thinking || "off"}`;
  if (isAuto) {
    recordOutcomeAndUpdate({
      runId,
      agentId: cascadePlan ? `${agentId}-s1` : agentId,
      armKey: s1ArmKey,
      routeResult,
      outcomeKind: classified.outcomeKind,
      verified: classified.verified,
      costUsd: execRes.summary.costUsd,
      wallMs: execRes.wallMs,
      turns: execRes.summary.turns,
      toolCalls: execRes.summary.toolCalls,
      stage: 1,
      stopReason: execRes.status !== "done" ? execRes.status : execRes.summary.stopReason,
      propensity: cascadePlan && cascadePlan.raw.explored ? 0.5 : 1.0,
      agentDir,
      fleetHome,
    });
  } else {
    // Log privacy-clean counterfactual telemetry on ALL explicit runs; Stage-3 posterior
    // updates only fire when classified.verified === true (i.e. --verify-cmd attached).
    const passiveCtx = buildPassiveRouteContext({
      instruction,
      role: opts.role,
      cwd: baseCwd,
      hasWorktree: Boolean(opts.worktreeRoot),
      verifyCmd: opts.verifyCmd,
      armKey: s1ArmKey,
      provider: activeModel.provider,
      routing,
      agentDir,
    });
    if (passiveCtx) {
      try {
        recordOutcomeAndUpdate({
          runId,
          agentId,
          armKey: s1ArmKey,
          routeResult: passiveCtx,
          outcomeKind: classified.outcomeKind,
          verified: classified.verified,
          costUsd: execRes.summary.costUsd,
          wallMs: execRes.wallMs,
          turns: execRes.summary.turns,
          toolCalls: execRes.summary.toolCalls,
          stage: 1,
          stopReason: execRes.status !== "done" ? execRes.status : execRes.summary.stopReason,
          propensity: 1.0,
          agentDir,
          fleetHome,
        });
      } catch {
        /* best-effort passive calibration & telemetry */
      }
    }
  }

  let totalCostUsd = execRes.summary.costUsd;
  let totalWallMs = execRes.wallMs;
  let totalTurns = execRes.summary.turns;
  let totalToolCalls = execRes.summary.toolCalls;

  if (cascadePlan) {
    stageTrace.push({
      stage: 1,
      arm: s1ArmKey,
      status: classified.status,
      outcome: classified.outcomeKind,
      cost_usd: Number(execRes.summary.costUsd.toFixed(6)),
      wall_ms: execRes.wallMs,
    });

    const canEscalate =
      classified.status !== "done"
      && classified.status !== "aborted"
      && classified.status !== "budget_exceeded"
      && !(classified.status === "auth_error" && cascadePlan.stage2.provider === activeModel.provider)
      && !(classified.status === "policy_refusal" && cascadePlan.stage2.provider === activeModel.provider);

    if (canEscalate && checkProviderAuth(cascadePlan.stage2.provider, { fleetHome }).ready) {
      if (worktree) {
        try {
          await gitRun(["reset", "--hard", "HEAD"], worktree.wtPath);
          await gitRun(["clean", "-fd"], worktree.wtPath);
        } catch {
          /* best-effort worktree reset before Stage 2 */
        }
      }
      activeModel = cascadePlan.stage2;
      const s2Dir = join(runDir, "agents", `${agentId}-s2`);
      const remainingBudgetUsd =
        opts.budgetUsd !== undefined ? Math.max(0.0001, opts.budgetUsd - execRes.summary.costUsd) : undefined;
      onProgress({
        type: "stage",
        id: agentId,
        message: `stage 1 (${classified.status}) escalating to stage 2: ${activeModel.provider}/${activeModel.model}:${activeModel.thinking}`,
      });
      execRes = await runSingleChildInvocation({
        instruction,
        guardianPath,
        resolvedModel: activeModel,
        role: opts.role,
        effectiveCwd,
        repoCwd: baseCwd,
        worktree,
        runId,
        agentId: `${agentId}-s2`,
        runDir,
        agentDirOut: s2Dir,
        timeoutMs: opts.timeoutMs,
        budgetUsd: remainingBudgetUsd,
        maxTurns: opts.maxTurns,
        maxErrorStreak: opts.maxErrorStreak,
        noCommit: opts.noCommit,
        allowWrite: opts.allowWrite,
        denyCommands: opts.denyCommands,
        sessionFile: opts.sessionFile,
        onProgress,
        fleetHome,
      });
      verifyRes = null;
      if (opts.verifyCmd && execRes.status === "done") {
        verifyRes = await runVerifyCommand(opts.verifyCmd, effectiveCwd, opts.timeoutMs || 120_000);
        onProgress({
          type: "verify",
          id: `${agentId}-s2`,
          ok: verifyRes.ok,
          exit_code: verifyRes.exitCode,
          wall_ms: verifyRes.wallMs,
        });
      }
      classified = classifyOutcomeWithVerify(execRes.status, verifyRes, Boolean(opts.verifyCmd));
      if (classified.status === "verify_failed" && !execRes.error) {
        execRes.error = `verify command failed (exit ${verifyRes.exitCode}): ${verifyRes.outputTail}`;
      }
      const s2ArmKey = `${activeModel.provider || "default"}/${activeModel.model}:${activeModel.thinking || "off"}`;
      recordOutcomeAndUpdate({
        runId,
        agentId: `${agentId}-s2`,
        armKey: s2ArmKey,
        routeResult,
        outcomeKind: classified.outcomeKind,
        verified: classified.verified,
        costUsd: execRes.summary.costUsd,
        wallMs: execRes.wallMs,
        turns: execRes.summary.turns,
        toolCalls: execRes.summary.toolCalls,
        stage: 2,
        stopReason: execRes.status !== "done" ? execRes.status : execRes.summary.stopReason,
        escalatedFrom: s1ArmKey,
        propensity: 1.0,
        agentDir,
        fleetHome,
      });
      totalCostUsd += execRes.summary.costUsd;
      totalWallMs += execRes.wallMs;
      totalTurns += execRes.summary.turns;
      totalToolCalls += execRes.summary.toolCalls;
      stageTrace.push({
        stage: 2,
        arm: s2ArmKey,
        status: classified.status,
        outcome: classified.outcomeKind,
        cost_usd: Number(execRes.summary.costUsd.toFixed(6)),
        wall_ms: execRes.wallMs,
      });
    }
  }

  // Prompt-scoped cross-provider failover when a provider refuses content under `--model auto`
  // without an explicit `--provider` pin (e.g. Codex cybersecurity filter -> Anthropic).
  if (isAuto && !opts.provider && classified.status === "policy_refusal" && activeModel.provider) {
    const refusedProvider = activeModel.provider;
    const altRoute = routeTask({
      instruction,
      role: opts.role,
      cwd: baseCwd,
      hasWorktree: Boolean(opts.worktreeRoot),
      verifyCmd: opts.verifyCmd,
      budgetUsd: opts.budgetUsd,
      maxWallMs: opts.maxWallMs,
      timeoutMs: opts.timeoutMs,
      explore: opts.explore,
      allowAvoid: opts.allowAvoid,
      skipReconCheck: true,
      unhealthyProviders: [refusedProvider],
      agentDir,
      fleetHome,
      routing,
    });
    const altKey =
      altRoute.decision === "direct"
        ? altRoute.selected
        : altRoute.decision === "cascade" && altRoute.cascade
          ? altRoute.cascade.stage1
          : (opts.fallbackOnAbstain ? altRoute.safestFallback : null);
    let altModel = parseArmKey(altKey);
    if (altModel && opts.thinking) {
      altModel = { ...altModel, thinking: opts.thinking };
    }
    if (altModel && altModel.provider && altModel.provider !== refusedProvider && checkProviderAuth(altModel.provider, { fleetHome }).ready) {
      if (stageTrace.length === 0) {
        stageTrace.push({
          stage: 1,
          arm: s1ArmKey,
          status: classified.status,
          outcome: classified.outcomeKind,
          cost_usd: Number(execRes.summary.costUsd.toFixed(6)),
          wall_ms: execRes.wallMs,
        });
      }
      onProgress({
        type: "stage",
        id: agentId,
        message: `provider "${refusedProvider}" refused prompt (policy_refusal); failing over to ${altModel.provider}/${altModel.model}:${altModel.thinking}`,
      });
      if (worktree) {
        try {
          await gitRun(["reset", "--hard", "HEAD"], worktree.wtPath);
          await gitRun(["clean", "-fd"], worktree.wtPath);
        } catch {
          /* best-effort worktree reset before failover */
        }
      }
      activeModel = altModel;
      const foDir = join(runDir, "agents", `${agentId}-failover`);
      const remainingBudgetUsd =
        opts.budgetUsd !== undefined ? Math.max(0.0001, opts.budgetUsd - totalCostUsd) : undefined;
      execRes = await runSingleChildInvocation({
        instruction,
        guardianPath,
        resolvedModel: activeModel,
        role: opts.role,
        effectiveCwd,
        repoCwd: baseCwd,
        worktree,
        runId,
        agentId: `${agentId}-failover`,
        runDir,
        agentDirOut: foDir,
        timeoutMs: opts.timeoutMs,
        budgetUsd: remainingBudgetUsd,
        maxTurns: opts.maxTurns,
        maxErrorStreak: opts.maxErrorStreak,
        noCommit: opts.noCommit,
        allowWrite: opts.allowWrite,
        denyCommands: opts.denyCommands,
        sessionFile: opts.sessionFile,
        onProgress,
        fleetHome,
      });
      verifyRes = null;
      if (opts.verifyCmd && execRes.status === "done") {
        verifyRes = await runVerifyCommand(opts.verifyCmd, effectiveCwd, opts.timeoutMs || 120_000);
        onProgress({
          type: "verify",
          id: `${agentId}-failover`,
          ok: verifyRes.ok,
          exit_code: verifyRes.exitCode,
          wall_ms: verifyRes.wallMs,
        });
      }
      classified = classifyOutcomeWithVerify(execRes.status, verifyRes, Boolean(opts.verifyCmd));
      if (classified.status === "verify_failed" && !execRes.error) {
        execRes.error = `verify command failed (exit ${verifyRes.exitCode}): ${verifyRes.outputTail}`;
      }
      const foArmKey = `${activeModel.provider}/${activeModel.model}:${activeModel.thinking || "off"}`;
      recordOutcomeAndUpdate({
        runId,
        agentId: `${agentId}-failover`,
        armKey: foArmKey,
        routeResult: altRoute,
        outcomeKind: classified.outcomeKind,
        verified: classified.verified,
        costUsd: execRes.summary.costUsd,
        wallMs: execRes.wallMs,
        turns: execRes.summary.turns,
        toolCalls: execRes.summary.toolCalls,
        stage: "failover",
        stopReason: execRes.status !== "done" ? execRes.status : execRes.summary.stopReason,
        escalatedFrom: s1ArmKey,
        propensity: 1.0,
        agentDir,
        fleetHome,
      });
      totalCostUsd += execRes.summary.costUsd;
      totalWallMs += execRes.wallMs;
      totalTurns += execRes.summary.turns;
      totalToolCalls += execRes.summary.toolCalls;
      stageTrace.push({
        stage: stageTrace.length + 1,
        arm: foArmKey,
        status: classified.status,
        outcome: classified.outcomeKind,
        cost_usd: Number(execRes.summary.costUsd.toFixed(6)),
        wall_ms: execRes.wallMs,
      });
    }
  }

  // Guarded 1-shot retry on transient network/WebSocket drops (e.g. WebSocket closed 1006).
  // Preserves worktree edits (NO git reset!) and resumes the exact same --session file so
  // completed tool edits remain in transcript history and are never duplicated.
  const TRANSIENT_SOCKET_ERR_RE = /WebSocket\s+(?:closed\s+1006|error)|ECONNRESET|ETIMEDOUT|socket hang up|fetch failed/i;
  const hasValidSessionTail = (fp) => {
    if (!fp || !existsSync(fp)) return false;
    try {
      const raw = readFileSync(fp, "utf8").trim();
      if (!raw) return true;
      const lastLine = raw.slice(raw.lastIndexOf("\n") + 1).trim();
      JSON.parse(lastLine);
      return true;
    } catch {
      return false;
    }
  };
  const canRetrySocket =
    !opts.persistent
    && classified.status === "error"
    && TRANSIENT_SOCKET_ERR_RE.test(String(execRes.error || ""))
    && (opts.budgetUsd === undefined || totalCostUsd < opts.budgetUsd)
    && (opts.timeoutMs === undefined || totalWallMs < opts.timeoutMs * 0.85)
    && (hasValidSessionTail(opts.sessionFile) || execRes.summary.toolCalls === 0);

  if (canRetrySocket) {
    const resumeExisting = hasValidSessionTail(opts.sessionFile) && execRes.summary.turns > 0;
    onProgress({
      type: "stage",
      id: agentId,
      message: `transient socket drop (${String(execRes.error || "").slice(0, 80)}); retrying once${resumeExisting ? " via warm session" : ""}`,
    });
    const rawBackoff = Number(process.env.PI_WS_RETRY_BACKOFF_MS);
    const backoffMs = Number.isFinite(rawBackoff) && rawBackoff >= 0 && rawBackoff <= 30_000 ? rawBackoff : 3_000;
    if (backoffMs > 0) await new Promise((r) => setTimeout(r, backoffMs));
    const retryDir = join(runDir, "agents", `${agentId}-ws-retry`);
    const remainingBudgetUsd =
      opts.budgetUsd !== undefined ? Math.max(0.0001, opts.budgetUsd - totalCostUsd) : undefined;
    const remainingTimeoutMs =
      opts.timeoutMs !== undefined ? Math.max(10_000, opts.timeoutMs - totalWallMs) : undefined;
    execRes = await runSingleChildInvocation({
      instruction: resumeExisting
        ? "Continue from where the connection dropped. Do not redo already completed file edits."
        : instruction,
      guardianPath,
      resolvedModel: activeModel,
      role: opts.role,
      effectiveCwd,
      repoCwd: baseCwd,
      worktree,
      runId,
      agentId: `${agentId}-ws-retry`,
      runDir,
      agentDirOut: retryDir,
      timeoutMs: remainingTimeoutMs,
      budgetUsd: remainingBudgetUsd,
      maxTurns: opts.maxTurns,
      maxErrorStreak: opts.maxErrorStreak,
      noCommit: opts.noCommit,
      allowWrite: opts.allowWrite,
      denyCommands: opts.denyCommands,
      sessionFile: opts.sessionFile,
      rpc: opts.rpc,
      persistent: false,
      onProgress,
      fleetHome,
    });
    verifyRes = null;
    if (opts.verifyCmd && execRes.status === "done") {
      verifyRes = await runVerifyCommand(opts.verifyCmd, effectiveCwd, remainingTimeoutMs || 120_000);
      onProgress({
        type: "verify",
        id: `${agentId}-ws-retry`,
        ok: verifyRes.ok,
        exit_code: verifyRes.exitCode,
        wall_ms: verifyRes.wallMs,
      });
    }
    classified = classifyOutcomeWithVerify(execRes.status, verifyRes, Boolean(opts.verifyCmd));
    if (classified.status === "verify_failed" && !execRes.error) {
      execRes.error = `verify command failed (exit ${verifyRes.exitCode}): ${verifyRes.outputTail}`;
    }
    totalCostUsd += execRes.summary.costUsd;
    totalWallMs += execRes.wallMs;
    totalTurns += execRes.summary.turns;
    totalToolCalls += execRes.summary.toolCalls;
    stageTrace.push({
      stage: "ws_retry",
      arm: `${activeModel.provider || "default"}/${activeModel.model}:${activeModel.thinking || "off"}`,
      status: classified.status,
      outcome: classified.outcomeKind,
      cost_usd: Number(execRes.summary.costUsd.toFixed(6)),
      wall_ms: execRes.wallMs,
    });
  }

  const worktreeCleanup = await cleanupEphemeralWorktree(worktree, opts.retainWorktree);
  const status = classified.status;
  const error = execRes.error;
  const summary = execRes.summary;

  const payload = {
    status,
    id: agentId,
    run_id: runId,
    provider: activeModel.provider,
    model: activeModel.model,
    thinking: activeModel.thinking,
    role: opts.role,
    host: opts.host || undefined,
    remote_cwd: opts.remoteCwd || undefined,
    cwd: effectiveCwd,
    repo_cwd: baseCwd,
    board_id: (process.env.PI_BOARD_ID || "").trim() || undefined,
    thread: (process.env.PI_THREAD || "").trim() || undefined,
    session_file: opts.sessionFile,
    worktree: worktree ? worktree.wtPath : undefined,
    branch: worktree ? worktree.branch : undefined,
    worktree_cleanup: worktreeCleanup,
    wall_ms: totalWallMs,
    turns: totalTurns,
    tool_calls: totalToolCalls,
    stream_chars: summary.streamChars || 0,
    partial_result: summary.partialResult || undefined,
    cost_usd: Number(totalCostUsd.toFixed(6)),
    stop_reason: summary.stopReason,
    verify_ok: verifyRes ? verifyRes.ok : undefined,
    route_decision: routeResult ? routeResult.decision : undefined,
    route_mode: routeResult ? routeResult.mode : undefined,
    cascade_trace: stageTrace.length > 0 ? stageTrace : undefined,
    error,
    result: summary.result,
  };

  try {
    writeFileSync(join(agentDirOut, "state.json"), `${JSON.stringify(payload, null, 2)}\n`);
    if (summary.result) writeFileSync(join(agentDirOut, "result.md"), `${summary.result}\n`);
    compressSettledEventsFile(join(agentDirOut, "events.jsonl"));
  } catch {
    /* best-effort persistence */
  }

  if (opts.streamJson) {
    process.stdout.write(`${JSON.stringify({ type: "result", ...payload, ts: Date.now() })}\n`);
  } else if (opts.json) {
    onProgress({
      type: "done",
      id: agentId,
      status,
      turns: totalTurns,
      tool_calls: totalToolCalls,
      cost_usd: Number(totalCostUsd.toFixed(6)),
      wall_ms: totalWallMs,
    });
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    if (summary.result) {
      process.stdout.write(summary.result.endsWith("\n") ? summary.result : `${summary.result}\n`);
    }
    const modelTag = [
      activeModel.provider ? `${activeModel.provider}/${activeModel.model}` : activeModel.model,
      activeModel.thinking ? `:${activeModel.thinking}` : "",
    ].join("");
    const meta = [
      `status=${status}`,
      `model=${modelTag}`,
      opts.role ? `role=${opts.role}` : "",
      routeResult ? `route=${routeResult.decision}` : "",
      `wall=${formatDuration(totalWallMs)}`,
      `turns=${totalTurns}`,
      `tools=${totalToolCalls}`,
      `cost=$${totalCostUsd.toFixed(4)}`,
      worktree ? `branch=${worktree.branch}` : "",
      worktreeCleanup ? `worktree=${worktreeCleanup}` : "",
    ].filter(Boolean).join(" ");
    if (!opts.quiet) {
      process.stderr.write(`[pi subagent] ${meta}\n`);
    }
    if (error) process.stderr.write(`[pi subagent] error: ${error}\n`);
  }

  return status === "done" ? 0 : (status === "auth_error" ? 4 : 1);
}

function findRoutingBenchmarksDir(agentDir) {
  const candidates = [
    process.env.PI_ROUTING_BENCHMARKS_DIR,
    join(agentDir, "benchmarks", "routing"),
    join(__dirname, "..", "benchmarks", "routing"),
  ];
  try {
    candidates.push(join(dirname(realpathSync(__dirname)), "benchmarks", "routing"));
  } catch {
    /* ignore */
  }
  for (const dir of candidates) {
    if (dir && existsSync(join(dir, "tasks.mjs")) && existsSync(join(dir, "verify.mjs"))) {
      return dir;
    }
  }
  return null;
}

async function executeSubagentCalibrate(parsed, agentDir) {
  const { target, opts } = parsed;
  const fleetHome = getFleetHome();

  if (opts.refit) {
    const benchDir = findRoutingBenchmarksDir(agentDir);
    if (!benchDir) {
      console.error("pi subagent calibrate --refit: benchmarks/routing/ suite not found.");
      return 1;
    }
    const { ROUTING_TASKS } = await import(pathToFileURL(join(benchDir, "tasks.mjs")).href);
    const refit = refitLocalArmsFromProbes({ tasks: ROUTING_TASKS, agentDir, fleetHome });
    if (!refit.ok) {
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ status: "error", error: refit.reason }, null, 2)}\n`);
      } else {
        console.error(`pi subagent calibrate --refit: ${refit.reason}`);
      }
      return 1;
    }
    const payload = {
      status: "refitted",
      encoder_id: refit.encoderId,
      local_arms_path: refit.localArmsPath,
      arms_refitted: refit.armsRefitted,
      arms: refit.arms,
    };
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stdout.write(`Refitted ${refit.armsRefitted} arm(s) for ${refit.encoderId} -> ${refit.localArmsPath} ($0.0000)\n`);
      for (const [k, v] of Object.entries(refit.arms)) {
        process.stdout.write(
          `  ${k}: ${v.clean_passes}/${v.probes} clean, ${v.silent_flaws} silent_flaw, ${v.honest_fails} honest_fail, alpha=${v.alpha_clean}, tr(Cov)=${v.cov_trace}\n`,
        );
      }
    }
    return 0;
  }

  const auth = checkProviderAuth(target.provider, { fleetHome, forceRefresh: true });
  if (!auth.ready) {
    if (opts.json || opts.exportPr) {
      process.stdout.write(`${JSON.stringify({
        status: "auth_error",
        provider: target.provider,
        auth_status: auth.status,
        error: auth.reason,
      }, null, 2)}\n`);
    } else {
      console.error(`pi subagent calibrate: ${auth.reason}`);
    }
    return 4;
  }

  const wasm = loadWasmCore(agentDir);
  const artifacts = loadRouterArtifacts(agentDir);
  if (!wasm || !artifacts.ok) {
    console.error(`pi subagent calibrate: router core/encoder unavailable (${artifacts.ok ? "missing wasm" : artifacts.reason})`);
    return 1;
  }

  const guardianPath = join(agentDir, "extensions", "guardian.ts");
  if (!existsSync(guardianPath)) {
    console.error(`pi subagent calibrate: guardian extension not found at ${guardianPath}`);
    return 1;
  }

  const benchDir = findRoutingBenchmarksDir(agentDir);
  if (!benchDir) {
    console.error("pi subagent calibrate: benchmarks/routing/ suite not found.");
    return 1;
  }

  const { ROUTING_TASKS } = await import(pathToFileURL(join(benchDir, "tasks.mjs")).href);
  const {
    classifyCalibrationOutcome,
    detectTools,
    gradeTaskWorkspace,
    hasRequiredTools,
    materializeTask,
  } = await import(pathToFileURL(join(benchDir, "verify.mjs")).href);

  const tools = detectTools();
  const runnableTasks = ROUTING_TASKS.filter((t) => hasRequiredTools(t, tools));
  if (runnableTasks.length === 0) {
    console.error("pi subagent calibrate: no runnable calibration tasks for installed toolchains.");
    return 1;
  }

  const { encoder, arms, localArmsPath } = artifacts;
  const encodedPool = runnableTasks.map((task) => {
    const feat = extractRouterFeatures({
      instruction: task.instruction,
      role: task.role,
      verifyCmd: task.visibleCheck || "oracle",
      cwd: null,
    });
    const enc = encodeTaskWasm(wasm, encoder, feat.structured, feat.briefText);
    const { sfPhi, sfDiff } = computeSilentFlawInputs(encoder, enc.phi, 0.0);
    return { task, phi: enc.phi, difficulty: enc.difficulty, sfPhi, sfDiff };
  });

  const existingLocal = readJsonSafe(localArmsPath);
  const localDoc = existingLocal && existingLocal.schemaVersion === 1 && existingLocal.encoderId === encoder.encoderId && existingLocal.arms
    ? existingLocal
    : { schemaVersion: 1, encoderId: encoder.encoderId, arms: {} };

  const calibratedArms = {};
  const runId = `cal-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const runDir = join(fleetHome, "runs", runId);
  const scratchRoot = mkdtempSync(join(tmpdir(), "pi-router-cal-"));
  const calStartedAt = Date.now();
  const calMaxWallMs = opts.timeoutMs * Math.max(1, opts.maxProbes * opts.efforts.length);
  let totalSpentUsd = 0;

  try {
    for (const effort of opts.efforts) {
      const armKey = `${target.provider}/${target.model}:${effort}`;
      const prior = resolveArmPosterior(armKey, target.provider, target.model, effort, { ...arms, ...localDoc.arms }, encoder);
      let curMean = prior.cleanMean.slice();
      let curCov = prior.cleanCovUpper.slice();
      let sfMean = prior.silentMean.slice();
      let sfCov = prior.silentCovUpper.slice();
      const remaining = encodedPool.slice();
      const cleanObs = [];
      const silentObs = [];
      const probeLog = [];
      let effortSpent = 0;

      while (true) {
        const stop = shouldStopCalibration({
          probesRun: probeLog.length,
          maxProbes: opts.maxProbes,
          spentUsd: totalSpentUsd,
          budgetUsd: opts.budgetUsd,
          elapsedMs: Date.now() - calStartedAt,
          maxWallMs: calMaxWallMs,
          traceSigma: covTrace(curCov, curMean.length),
          targetTrace: 0.65,
          remainingCandidates: remaining.length,
        });
        if (stop) break;

        const pick = selectNextCatProbeWasm(wasm, remaining, curMean, curCov);
        if (pick.index < 0) break;
        const [item] = remaining.splice(pick.index, 1);

        const taskDir = join(scratchRoot, `${effort}-${item.task.id}`);
        materializeTask(item.task, taskDir);
        const agentId = `${effort}-${item.task.id}`;
        const execRes = await runSingleChildInvocation({
          instruction: item.task.instruction,
          guardianPath,
          resolvedModel: { provider: target.provider, model: target.model, thinking: effort },
          role: item.task.role,
          effectiveCwd: taskDir,
          worktree: null,
          runId,
          agentId,
          runDir,
          agentDirOut: join(runDir, "agents", agentId),
          timeoutMs: opts.timeoutMs,
          fleetHome,
        });
        if (execRes.status === "auth_error") {
          if (opts.json || opts.exportPr) {
            process.stdout.write(`${JSON.stringify({
              status: "auth_error",
              provider: target.provider,
              arm: armKey,
              task: item.task.id,
              error: execRes.error,
            }, null, 2)}\n`);
          } else {
            console.error(`pi subagent calibrate: aborted due to provider auth error (${execRes.error})`);
          }
          return 4;
        }
        const grade = gradeTaskWorkspace(item.task, taskDir, execRes.summary.result, tools);
        const outcome = classifyCalibrationOutcome(execRes.status, grade.pass);
        const cost = execRes.summary.costUsd;
        totalSpentUsd += cost;
        effortSpent += cost;

        cleanObs.push({ phi: item.phi, difficulty: item.difficulty, y: outcome === "clean_pass" ? 1.0 : 0.0 });
        const fitted = fitArmMapWasm(wasm, cleanObs, prior.cleanMean, prior.cleanCovUpper);
        curMean = fitted.mean;
        curCov = fitted.covUpper;

        if (outcome !== "clean_pass") {
          silentObs.push({ phi: item.sfPhi, difficulty: item.sfDiff, y: outcome === "silent_flaw" ? 1.0 : 0.0 });
          const sfFitted = fitArmMapWasm(wasm, silentObs, prior.silentMean, prior.silentCovUpper);
          sfMean = sfFitted.mean;
          sfCov = sfFitted.covUpper;
        }

        probeLog.push({
          task: item.task.id,
          tier: item.task.tier,
          outcome,
          cost_usd: Number(cost.toFixed(6)),
          wall_ms: execRes.wallMs,
        });
        appendCalibrationProbe(fleetHome, {
          armKey,
          provider: target.provider,
          model: target.model,
          thinking: effort,
          taskId: item.task.id,
          outcome,
          costUsd: cost,
          wallMs: execRes.wallMs,
        });
        if (!opts.json) {
          process.stderr.write(
            `[calibrate] ${armKey} [${probeLog.length}/${opts.maxProbes}] ${item.task.id} (${item.task.tier}) -> ${outcome} ($${cost.toFixed(4)}, ${formatDuration(execRes.wallMs)})\n`,
          );
        }
      }

      const armEntry = {
        provider: target.provider,
        model: target.model,
        thinking: effort,
        source: "calibrated",
        verifiedCount: probeLog.length,
        updatedAt: new Date().toISOString(),
        cleanMean: curMean,
        cleanCovUpper: curCov,
        silentMean: sfMean,
        silentCovUpper: sfCov,
        resourceOffsets: prior.resourceOffsets,
        drift: { cusum: 0, lastVerifiedMs: Date.now() },
      };
      localDoc.arms[armKey] = armEntry;
      calibratedArms[armKey] = {
        probes: probeLog.length,
        clean_passes: probeLog.filter((p) => p.outcome === "clean_pass").length,
        silent_flaws: probeLog.filter((p) => p.outcome === "silent_flaw").length,
        honest_fails: probeLog.filter((p) => p.outcome === "honest_fail").length,
        spent_usd: Number(effortSpent.toFixed(6)),
        alpha_clean: Number(curMean[0].toFixed(3)),
        cov_trace: Number(covTrace(curCov, curMean.length).toFixed(3)),
        arm: opts.exportPr ? armEntry : undefined,
        probe_log: probeLog,
      };
    }

    writeJsonAtomic(localArmsPath, localDoc);
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  const summaryOut = {
    status: "calibrated",
    encoder_id: encoder.encoderId,
    local_arms_path: localArmsPath,
    total_spent_usd: Number(totalSpentUsd.toFixed(6)),
    arms: calibratedArms,
  };
  if (opts.json || opts.exportPr) {
    process.stdout.write(`${JSON.stringify(summaryOut, null, 2)}\n`);
  } else {
    process.stdout.write(`Calibrated ${Object.keys(calibratedArms).length} arm(s) -> ${localArmsPath} (total $${totalSpentUsd.toFixed(4)})\n`);
    for (const [k, v] of Object.entries(calibratedArms)) {
      process.stdout.write(
        `  ${k}: ${v.clean_passes}/${v.probes} clean, ${v.silent_flaws} silent_flaw, ${v.honest_fails} honest_fail, alpha=${v.alpha_clean}, tr(Cov)=${v.cov_trace}\n`,
      );
    }
  }
  return 0;
}

function compressSettledEventsFile(eventsPath) {
  if (typeof zlib.zstdCompressSync !== "function" || !existsSync(eventsPath)) return { compressed: false, savedBytes: 0 };
  try {
    const raw = readFileSync(eventsPath);
    if (raw.length < 4096) return { compressed: false, savedBytes: 0 };
    const zstPath = `${eventsPath}.zst`;
    const compressed = zlib.zstdCompressSync(raw);
    writeFileSync(zstPath, compressed);
    unlinkSync(eventsPath);
    return { compressed: true, savedBytes: Math.max(0, raw.length - compressed.length) };
  } catch {
    return { compressed: false, savedBytes: 0 };
  }
}

function isPidAliveDoctor(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function executeSubagentDoctor(parsed) {
  const { opts } = parsed;
  const fleetHome = getFleetHome();
  const runsDir = join(fleetHome, "runs");
  const instDir = join(fleetHome, "mcp-instructions");
  const healthPath = join(fleetHome, "provider-health.json");

  let totalRunBytes = 0;
  let uncompressedEvents = 0;
  let compressedCount = 0;
  let savedBytes = 0;
  let activeWorkers = [];
  let orphanedPids = [];

  if (existsSync(runsDir)) {
    for (const runName of readdirSync(runsDir)) {
      const agentsDir = join(runsDir, runName, "agents");
      if (!existsSync(agentsDir)) continue;
      for (const aid of readdirSync(agentsDir)) {
        const aDir = join(agentsDir, aid);
        const hasState = existsSync(join(aDir, "state.json"));
        const pidFile = join(aDir, "pi.pid");
        if (!hasState && existsSync(pidFile)) {
          const pid = Number(readFileSync(pidFile, "utf8").trim());
          if (isPidAliveDoctor(pid)) activeWorkers.push({ run_id: runName, agent_id: aid, pid });
          else orphanedPids.push({ run_id: runName, agent_id: aid, pid });
        }
        const evPath = join(aDir, "events.jsonl");
        if (hasState && existsSync(evPath)) {
          uncompressedEvents += 1;
          if (opts.prune) {
            const c = compressSettledEventsFile(evPath);
            if (c.compressed) {
              compressedCount += 1;
              savedBytes += c.savedBytes;
            }
          }
        }
        try {
          for (const f of readdirSync(aDir)) {
            const st = statSync(join(aDir, f));
            if (st.isFile()) totalRunBytes += st.size;
          }
        } catch {
          /* ignore */
        }
      }
    }
  }

  let prunedInstructions = 0;
  if (opts.prune && existsSync(instDir)) {
    const cutoff = Date.now() - 3_600_000;
    for (const f of readdirSync(instDir)) {
      const full = join(instDir, f);
      try {
        if (statSync(full).mtimeMs < cutoff) {
          unlinkSync(full);
          prunedInstructions += 1;
        }
      } catch {
        /* ignore */
      }
    }
  }

  let authReset = false;
  if (opts.resetAuth && existsSync(healthPath)) {
    try {
      unlinkSync(healthPath);
      authReset = true;
    } catch {
      /* ignore */
    }
  }
  const providerHealth = readJsonSafe(healthPath);
  const report = {
    fleet_home: fleetHome,
    active_workers: activeWorkers,
    orphaned_runs: orphanedPids.length,
    runs_mib: Number((totalRunBytes / 1048576).toFixed(2)),
    uncompressed_settled_logs: uncompressedEvents - compressedCount,
    pruned: opts.prune
      ? {
          compressed_logs: compressedCount,
          saved_mib: Number((savedBytes / 1048576).toFixed(2)),
          removed_stale_instructions: prunedInstructions,
        }
      : undefined,
    auth_reset: authReset || undefined,
    provider_health: providerHealth ? providerHealth.providers : {},
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`pi subagent doctor (${fleetHome})\n`);
    process.stdout.write(`  active workers:      ${activeWorkers.length}${activeWorkers.length ? ` (${activeWorkers.map((w) => `${w.agent_id}#${w.pid}`).join(", ")})` : ""}\n`);
    process.stdout.write(`  fleet runs disk:     ${report.runs_mib} MiB (${report.uncompressed_settled_logs} settled uncompressed log(s))\n`);
    if (opts.prune) {
      process.stdout.write(`  pruned:              compressed ${compressedCount} log(s), freed ${report.pruned.saved_mib} MiB, removed ${prunedInstructions} stale instruction file(s)\n`);
    }
    const ph = report.provider_health || {};
    const phKeys = Object.keys(ph);
    process.stdout.write(`  provider auth cache: ${phKeys.length ? phKeys.map((k) => `${k}=${ph[k].status}`).join(", ") : "(empty)"}\n`);
    if (authReset) process.stdout.write("  auth cache reset:    cleared provider-health.json\n");
  }
  return 0;
}

async function runSubagentCli(args) {
  const agentDir = getAgentDir();
  const routing = loadModelRouting(agentDir);
  const parsed = parseSubagentCliArgs(args);

  if (parsed.action === "help") {
    process.stdout.write(formatSubagentHelp(routing));
    return 0;
  }
  if (parsed.action === "error") {
    process.stderr.write(`pi subagent: ${parsed.message}\n`);
    process.stderr.write('Run "pi subagent --help" for usage and model routing.\n');
    return 2;
  }
  if (parsed.action === "models") {
    const store = readJsonSafe(join(agentDir, "models-store.json")) || {};
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify({ routing, available: store }, null, 2)}\n`);
    } else {
      process.stdout.write(formatSubagentModelsTable(routing, store, parsed.filter));
    }
    return 0;
  }
  if (parsed.action === "route") {
    return executeSubagentRoute(parsed, agentDir, routing);
  }
  if (parsed.action === "calibrate") {
    return executeSubagentCalibrate(parsed, agentDir);
  }
  if (parsed.action === "doctor") {
    return executeSubagentDoctor(parsed);
  }
  if (parsed.action === "watch") {
    const { runWatchParsed } = require("./pi-watch.cjs");
    return runWatchParsed(parsed);
  }
  if (parsed.action === "mcp") {
    const { runMcpServer } = require("./pi-mcp.cjs");
    return runMcpServer();
  }

  return executeSubagentRun(parsed, agentDir, routing);
}

module.exports = {
  loadModelRouting,
  runSubagentCli,
};
