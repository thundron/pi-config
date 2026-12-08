"use strict";

// Runner for `pi subagent <run|models|--help>`.
// Gives external callers (LLMs, scripts, console users) guarded subagent
// dispatch with role enforcement, ephemeral worktrees, telemetry, and live
// task-based model routing — reusing the same guardian/fleet layout as
// agent/extensions/subagents.ts and surviving `pi update`.

const { execFile, spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} = require("node:fs");
const { homedir } = require("node:os");
const { join, resolve } = require("node:path");
const {
  DEFAULT_MODEL_ROUTING,
  buildCliSubagentChildArgv,
  extractSubagentJsonlSummary,
  formatSubagentHelp,
  formatSubagentModelsTable,
  parseModelRoutingJson,
  parseSubagentCliArgs,
  resolveSubagentCliModelAndThinking,
} = require("./pi-subagent-policy.cjs");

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

async function executeSubagentRun(parsed, agentDir) {
  const { opts } = parsed;
  let instruction = parsed.instruction;
  if (opts.instructionFile) {
    try {
      instruction = opts.instructionFile === "-"
        ? (await readStdinAll()).trim()
        : readFileSync(opts.instructionFile, "utf8").trim();
    } catch (err) {
      console.error(`pi subagent: failed to read instruction file "${opts.instructionFile}": ${err.message}`);
      return 2;
    }
    if (!instruction) {
      console.error("pi subagent: instruction is empty.");
      return 2;
    }
  }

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

  const settings = readJsonSafe(join(agentDir, "settings.json"));
  const defaultProvider = settings && typeof settings.defaultProvider === "string"
    ? settings.defaultProvider
    : undefined;

  const resolvedModel = resolveSubagentCliModelAndThinking({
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

  const baseCwd = resolve(opts.cwd || process.cwd());
  if (!existsSync(baseCwd)) {
    console.error(`pi subagent: working directory does not exist: ${baseCwd}`);
    return 2;
  }

  const runId = `cli-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const agentId = opts.id || "sub-1";
  const runDir = join(getFleetHome(), "runs", runId);
  const agentDirOut = join(runDir, "agents", agentId);
  mkdirSync(agentDirOut, { recursive: true });

  let worktree;
  let effectiveCwd = baseCwd;
  if (opts.worktreeRoot) {
    try {
      worktree = await createEphemeralWorktree(baseCwd, opts.worktreeRoot, runId, agentId, opts.parentRef);
      effectiveCwd = worktree.wtPath;
    } catch (err) {
      console.error(`pi subagent: failed to create worktree: ${err.message}`);
      return 1;
    }
  }

  const childArgv = buildCliSubagentChildArgv({
    instruction,
    guardianPath,
    model: resolvedModel.model,
    provider: resolvedModel.provider,
    thinking: resolvedModel.thinking,
  });

  writeFileSync(join(agentDirOut, "instruction.md"), `${instruction}\n`);
  writeFileSync(
    join(agentDirOut, "agent.json"),
    `${JSON.stringify({
      id: agentId,
      runId,
      provider: resolvedModel.provider,
      model: resolvedModel.model,
      thinking: resolvedModel.thinking,
      role: opts.role,
      cwd: effectiveCwd,
      worktree: worktree ? worktree.wtPath : undefined,
      branch: worktree ? worktree.branch : undefined,
      timeoutMs: opts.timeoutMs,
    }, null, 2)}\n`,
  );

  const {
    PI_GUARDIAN_LOADED: _dropLoaded,
    PI_PORTFOLIO_PROGRESS_FILE: _dropProgress,
    PI_WRAPPER_HOPS: _dropHops,
    ...inheritedEnv
  } = process.env;
  void _dropLoaded;
  void _dropProgress;
  void _dropHops;

  const wrapperPath = join(__dirname, "pi-wrapper.cjs");
  const eventsPath = join(agentDirOut, "events.jsonl");
  const stderrPath = join(agentDirOut, "stderr.log");
  const startedAt = Date.now();

  const child = spawn(process.execPath, [wrapperPath, ...childArgv], {
    cwd: effectiveCwd,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
    env: {
      ...inheritedEnv,
      PI_NO_SPOOF: process.env.PI_NO_SPOOF ?? "0",
      PI_GUARDIAN_RUN_ID: runId,
      PI_GUARDIAN_AGENT_ID: agentId,
      PI_GUARDIAN_RUN_DIR: runDir,
      PI_GUARDIAN_AGENT_DIR: agentDirOut,
      ...(opts.role ? { PI_GUARDIAN_ROLE: opts.role } : {}),
      PI_FLEET_RUN_ID: runId,
      PI_FLEET_AGENT_ID: agentId,
      PI_FLEET_STATE_DIR: runDir,
      PI_FLEET_AGENT_DIR: agentDirOut,
    },
  });

  if (child.pid) {
    writeFileSync(join(agentDirOut, "pi.pid"), `${child.pid}\n`);
  }

  let timedOut = false;
  let aborted = false;
  let deadlineTimer;
  let forceKillTimer;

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

  if (opts.timeoutMs !== undefined) {
    deadlineTimer = setTimeout(() => {
      timedOut = true;
      killTree(child, "SIGTERM");
      forceKillTimer = setTimeout(() => killTree(child, "SIGKILL"), 5_000);
    }, opts.timeoutMs);
  }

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
      try { appendFileSync(eventsPath, `${line}\n`); } catch { /* best-effort */ }
      if (storedBytes + line.length <= MAX_STORED_EVENTS_BYTES) {
        parsedLines.push(line);
        storedBytes += line.length + 1;
      }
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

  clearTimeout(deadlineTimer);
  if (forceKillTimer) clearTimeout(forceKillTimer);
  for (const sig of signals) process.off(sig, onParentSignal);

  if (lineBuffer.trim()) {
    try { appendFileSync(eventsPath, `${lineBuffer}\n`); } catch { /* best-effort */ }
    if (storedBytes + lineBuffer.length <= MAX_STORED_EVENTS_BYTES) {
      parsedLines.push(lineBuffer);
    }
  }

  const wallMs = Date.now() - startedAt;
  const summary = extractSubagentJsonlSummary(parsedLines.join("\n"));
  const worktreeCleanup = await cleanupEphemeralWorktree(worktree, opts.retainWorktree);

  let status = "done";
  let error = summary.errorMessage;
  if (timedOut) {
    status = "timeout";
    error = `subagent exceeded ${opts.timeoutMs}ms timeout`;
  } else if (aborted) {
    status = "aborted";
    error = "subagent aborted by parent signal";
  } else if (exitCode !== 0 || summary.stopReason === "error" || summary.stopReason === "aborted") {
    status = "error";
    if (!error) error = stderrTail.trim() || `child exited with status ${exitCode ?? "null"}`;
  }

  const payload = {
    status,
    id: agentId,
    run_id: runId,
    provider: resolvedModel.provider,
    model: resolvedModel.model,
    thinking: resolvedModel.thinking,
    role: opts.role,
    cwd: effectiveCwd,
    worktree: worktree ? worktree.wtPath : undefined,
    branch: worktree ? worktree.branch : undefined,
    worktree_cleanup: worktreeCleanup,
    wall_ms: wallMs,
    turns: summary.turns,
    tool_calls: summary.toolCalls,
    cost_usd: Number(summary.costUsd.toFixed(6)),
    stop_reason: summary.stopReason,
    error,
    result: summary.result,
  };

  try {
    writeFileSync(join(agentDirOut, "state.json"), `${JSON.stringify(payload, null, 2)}\n`);
    if (summary.result) writeFileSync(join(agentDirOut, "result.md"), `${summary.result}\n`);
  } catch {
    /* best-effort persistence */
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    if (summary.result) {
      process.stdout.write(summary.result.endsWith("\n") ? summary.result : `${summary.result}\n`);
    }
    const modelTag = [
      resolvedModel.provider ? `${resolvedModel.provider}/${resolvedModel.model}` : resolvedModel.model,
      resolvedModel.thinking ? `:${resolvedModel.thinking}` : "",
    ].join("");
    const meta = [
      `status=${status}`,
      `model=${modelTag}`,
      opts.role ? `role=${opts.role}` : "",
      `wall=${formatDuration(wallMs)}`,
      `turns=${summary.turns}`,
      `tools=${summary.toolCalls}`,
      `cost=$${summary.costUsd.toFixed(4)}`,
      worktree ? `branch=${worktree.branch}` : "",
      worktreeCleanup ? `worktree=${worktreeCleanup}` : "",
    ].filter(Boolean).join(" ");
    process.stderr.write(`[pi subagent] ${meta}\n`);
    if (error) process.stderr.write(`[pi subagent] error: ${error}\n`);
  }

  return status === "done" ? 0 : 1;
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

  return executeSubagentRun(parsed, agentDir);
}

module.exports = {
  loadModelRouting,
  runSubagentCli,
};
