"use strict";

// Pure policy, validation, protocol, board parsing, overlap detection, RPC
// command/event helpers, and Antigravity PreToolUse hook decision logic.
// Kept pure and dependency-injected so every Boolean decision is verified to
// 100% strict MC/DC.

const path = require("node:path");
const {
  MAX_BOARD_MESSAGE_BYTES,
  MAX_BOARD_READ_LIMIT,
  DEFAULT_BOARD_READ_LIMIT,
  MAX_UI_BOARD_READ_LIMIT,
  DEFAULT_UI_BOARD_READ_LIMIT,
  VALID_BOARD_KINDS,
  extractBoardMentions,
  validateBoardFacts,
  inferBoardMetadata,
  parseBoardBuffer,
  filterBoardEntries,
} = require("./pi-board-core.cjs");
const {
  THINKING_LEVELS,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MIN_BUDGET_USD,
  MAX_BUDGET_USD,
  MIN_MAX_TURNS,
  MAX_MAX_TURNS,
  MIN_ERROR_STREAK,
  MAX_ERROR_STREAK,
} = require("./pi-subagent-policy.cjs");

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

const ALLOWED_NATIVE_SUBAGENT_TYPES = new Set(["browser", "image-generator"]);
const BLOCKED_NATIVE_TOOLS = new Set(["invoke_subagent", "swarm", "run_workflow"]);
const VALID_ROLES = new Set(["explorer", "worker", "awaiter"]);
const VALID_POST_KINDS = new Set(["message", "status", "blocker", "handoff"]);
const VALID_SEND_BEHAVIORS = new Set(["steer", "follow_up", "prompt"]);
const VALID_UI_ACTIONS = new Set([
  "board_post", "send_input", "resume", "abort", "abort_all", "close", "close_all", "set_workspace",
]);
const SAFE_SSH_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@:-]{0,127}$/;
const UI_RESOURCE_URI = "ui://pi-orchestrator/app.html";
const UI_RESOURCE_MIME = "text/html;profile=mcp-app";
const IMAGE_PATH_RE = /(?:[A-Za-z]:[\\/][^\s"'`<>|]+|\/[^\s"'`<>|]+)\.(?:png|jpe?g|webp)\b/gi;

const MAX_CONCURRENT_AGENTS = 48;
const COORDINATOR_SENDERS = new Set(["coordinator", "user"]);
const DEFAULT_WAIT_TIMEOUT_MS = 60_000;
const MIN_WAIT_TIMEOUT_MS = 100;
const MAX_WAIT_TIMEOUT_MS = 120_000;
const MAX_WAIT_IDS = 32;
const MAX_ALLOW_WRITE_PATHS = 32;
const MAX_DENY_COMMANDS = 32;
const MAX_CONTEXT_FILES = 12;
const MAX_CONTEXT_FILE_BYTES = 32_768;
const MAX_TOTAL_CONTEXT_BYTES = 131_072;
const MAX_CONTEXT_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_RESULT_CHARS = 65_536;
const MAX_JSONRPC_LINE_BYTES = 4 * 1024 * 1024;
const AUTO_WAKE_ELIGIBLE_STATUSES = new Set(["done", "error", "timeout", "verify_failed"]);
const BINARY_NUL_PROBE_BYTES = 8_192;

const VALID_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const GLOB_META_RE = /[*?[]/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function negotiateProtocolVersion(requested) {
  if (typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

function evaluateAntigravityPreToolUse(payload, opts) {
  const allowNativeEnv = opts && typeof opts.allowNativeEnv === "string" ? opts.allowNativeEnv : "";
  if (allowNativeEnv === "1") {
    return { decision: "allow" };
  }

  const toolCall = payload && isPlainObject(payload.toolCall) ? payload.toolCall : null;
  const toolName = toolCall && typeof toolCall.name === "string" ? toolCall.name.trim().toLowerCase() : "";
  if (!BLOCKED_NATIVE_TOOLS.has(toolName)) {
    return { decision: "allow" };
  }

  if (toolName === "invoke_subagent") {
    const args = isPlainObject(toolCall.args) ? toolCall.args : null;
    const rawType = args
      ? (typeof args.TypeName === "string" ? args.TypeName : (typeof args.typeName === "string" ? args.typeName : ""))
      : "";
    const normalizedType = rawType.trim().toLowerCase();
    if (ALLOWED_NATIVE_SUBAGENT_TYPES.has(normalizedType)) {
      return { decision: "allow" };
    }
    const label = normalizedType || "(unspecified)";
    return {
      decision: "deny",
      reason:
        `Native invoke_subagent(TypeName="${label}") is disabled by pi-orchestrator to preserve Gemini quota. ` +
        `Use the pi_spawn / pi_wait / pi_result / pi_resume / pi_send_input MCP tools instead. ` +
        `Only TypeName="browser" and TypeName="image-generator" stay native. Set PI_ALLOW_NATIVE_AGENTS=1 to override temporarily.`,
    };
  }

  return {
    decision: "deny",
    reason:
      `Native ${toolName} is disabled by pi-orchestrator to preserve Gemini quota. ` +
      `Orchestrate parallel workers with pi_spawn (using board_id + allow_write + context_files), pi_wait, pi_board_post, and pi_board_read instead ` +
      `(see the pi-swarm skill). Set PI_ALLOW_NATIVE_AGENTS=1 to override temporarily.`,
  };
}

function validateSafeIdentifier(raw, fieldName) {
  if (typeof raw !== "string" || !VALID_ID_RE.test(raw)) {
    return {
      ok: false,
      error: `${fieldName} must match ${VALID_ID_RE.source} (1-64 ASCII letters, digits, '.', '_', '-')`,
    };
  }
  return { ok: true, value: raw };
}

function parseOptionalBoundedInt(raw, min, max, fieldName) {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    return { ok: false, error: `${fieldName} must be an integer between ${min} and ${max}` };
  }
  return { ok: true, value: raw };
}

function parseOptionalBoundedFloat(raw, min, max, fieldName) {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || raw > max) {
    return { ok: false, error: `${fieldName} must be a number between ${min} and ${max}` };
  }
  return { ok: true, value: raw };
}

function parseOptionalBool(raw, fieldName, defaultValue) {
  if (raw === undefined) return { ok: true, value: Boolean(defaultValue) };
  if (typeof raw !== "boolean") {
    return { ok: false, error: `${fieldName} must be a boolean` };
  }
  return { ok: true, value: raw };
}

function parseOptionalNonEmptyString(raw, fieldName) {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return { ok: false, error: `${fieldName} must be a non-empty string` };
  }
  return { ok: true, value: raw.trim() };
}

function validateStringList(raw, fieldName, maxLen) {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, error: `${fieldName} must be an array of strings` };
  }
  if (raw.length > maxLen) {
    return { ok: false, error: `${fieldName} exceeds maximum of ${maxLen} entries` };
  }
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    if (typeof raw[i] !== "string" || raw[i].trim().length === 0) {
      return { ok: false, error: `${fieldName}[${i}] must be a non-empty string` };
    }
    out.push(raw[i].trim());
  }
  return { ok: true, value: out };
}

function validateContextFilesSpec(rawSpecs) {
  if (rawSpecs === undefined) return { ok: true, items: [] };
  if (!Array.isArray(rawSpecs)) {
    return { ok: false, error: "context_files must be an array" };
  }
  if (rawSpecs.length > MAX_CONTEXT_FILES) {
    return { ok: false, error: `context_files exceeds maximum of ${MAX_CONTEXT_FILES} entries` };
  }

  const items = [];
  for (let i = 0; i < rawSpecs.length; i++) {
    const entry = rawSpecs[i];
    if (!isPlainObject(entry)) {
      return { ok: false, error: `context_files[${i}] must be an object` };
    }
    const checkedPath = parseOptionalNonEmptyString(entry.path, `context_files[${i}].path`);
    if (!checkedPath.ok || checkedPath.value === undefined) {
      return { ok: false, error: `context_files[${i}].path must be a non-empty string` };
    }
    const startCheck = parseOptionalBoundedInt(entry.start_line, 1, 1_000_000, `context_files[${i}].start_line`);
    if (!startCheck.ok) return startCheck;
    const endCheck = parseOptionalBoundedInt(entry.end_line, 1, 1_000_000, `context_files[${i}].end_line`);
    if (!endCheck.ok) return endCheck;
    if (startCheck.value !== undefined && endCheck.value !== undefined && endCheck.value < startCheck.value) {
      return { ok: false, error: `context_files[${i}].end_line must be >= start_line` };
    }
    items.push({
      path: checkedPath.value,
      startLine: startCheck.value,
      endLine: endCheck.value,
    });
  }
  return { ok: true, items };
}

function hasBinaryNulByte(buf) {
  const probeLen = Math.min(buf.length, BINARY_NUL_PROBE_BYTES);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function formatContextSlice(label, content, startLine, endLine, maxBytes) {
  const limit = maxBytes > 0 ? maxBytes : MAX_CONTEXT_FILE_BYTES;
  const allLines = content.split(/\r?\n/);
  const from = startLine !== undefined ? Math.max(1, startLine) : 1;
  const to = endLine !== undefined ? Math.min(allLines.length, endLine) : allLines.length;
  const sliced = from <= to ? allLines.slice(from - 1, to) : [];
  let body = sliced.map((line, idx) => `${from + idx}: ${line}`).join("\n");
  let truncated = false;
  if (Buffer.byteLength(body, "utf8") > limit) {
    body = Buffer.from(body, "utf8").subarray(0, limit).toString("utf8");
    truncated = true;
  }
  const suffix = truncated ? "\n... [truncated]" : "";
  return `<context_file path="${label}" lines="${from}-${to}">\n${body}${suffix}\n</context_file>`;
}

function normalizePathForOverlap(rawPattern, baseCwd, deps) {
  const cleaned = rawPattern.replace(/\\/g, "/");
  const isGlob = GLOB_META_RE.test(cleaned);
  let staticPart = cleaned;
  if (isGlob) {
    const idx = cleaned.search(GLOB_META_RE);
    const slashBefore = cleaned.lastIndexOf("/", idx);
    staticPart = slashBefore >= 0 ? cleaned.slice(0, slashBefore) : ".";
  }
  const resolved = path.resolve(baseCwd, staticPart);
  let canonical = resolved;
  const realpathSync = deps.realpathSync;
  // Walk up to the deepest existing ancestor so non-existent new files inside a
  // symlinked/junctioned directory still canonicalize to the real target root.
  let probe = resolved;
  const tail = [];
  for (let depth = 0; depth < 32; depth++) {
    try {
      canonical = realpathSync(probe);
      if (tail.length > 0) {
        canonical = path.join(canonical, ...tail.reverse());
      }
      break;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      tail.push(path.basename(probe));
      probe = parent;
    }
  }
  let norm = canonical.replace(/\\/g, "/").replace(/\/+$/, "");
  if (deps.caseInsensitive) norm = norm.toLowerCase();
  return { norm, isGlob };
}

function normalizedScopesOverlap(a, b) {
  if (a.norm === b.norm) return true;
  if (a.norm.startsWith(`${b.norm}/`) || b.norm.startsWith(`${a.norm}/`)) return true;
  return false;
}

function validateAllowWriteOverlap(candidate, activeWorkers, deps) {
  if (candidate.role !== "worker" || candidate.worktreeRoot || candidate.allowWrite.length === 0) {
    return { ok: true };
  }
  const candNorms = candidate.allowWrite.map((raw) => ({
    raw,
    ...normalizePathForOverlap(raw, candidate.cwd, deps),
  }));

  for (const existing of activeWorkers) {
    if (existing.role !== "worker" || existing.worktreeRoot || existing.allowWrite.length === 0) {
      continue;
    }
    if (String(candidate.host || "").toLowerCase() !== String(existing.host || "").toLowerCase()) {
      continue;
    }
    const existNorms = existing.allowWrite.map((raw) => ({
      raw,
      ...normalizePathForOverlap(raw, existing.cwd, deps),
    }));
    for (let ci = 0; ci < candNorms.length; ci++) {
      const c = candNorms[ci];
      for (let ei = 0; ei < existNorms.length; ei++) {
        const e = existNorms[ei];
        if (normalizedScopesOverlap(c, e)) {
          return {
            ok: false,
            conflictAgentId: existing.id,
            newPath: c.raw,
            existingPath: e.raw,
            error:
              `allow_write overlap rejected: "${c.raw}" overlaps active worker "${existing.id}" scope "${e.raw}". ` +
              `Assign strictly disjoint allow_write paths or isolate workers with worktree_root.`,
          };
        }
      }
    }
  }
  return { ok: true };
}

function validatePiSpawnArgs(rawArgs, activeCount, maxConcurrent = MAX_CONCURRENT_AGENTS) {
  if (!isPlainObject(rawArgs)) {
    return { ok: false, error: "arguments must be a JSON object" };
  }
  if (maxConcurrent > 0 && activeCount >= maxConcurrent) {
    return {
      ok: false,
      error: `Concurrency limit reached (${activeCount}/${maxConcurrent} active agents). Wait for or abort an agent before spawning another.`,
    };
  }

  const inst = parseOptionalNonEmptyString(rawArgs.instruction, "instruction");
  if (!inst.ok || inst.value === undefined) {
    return { ok: false, error: "instruction must be a non-empty string" };
  }

  let id;
  if (rawArgs.id !== undefined) {
    const idCheck = validateSafeIdentifier(rawArgs.id, "id");
    if (!idCheck.ok) return idCheck;
    id = idCheck.value;
  }

  let boardId;
  if (rawArgs.board_id !== undefined) {
    const boardCheck = validateSafeIdentifier(rawArgs.board_id, "board_id");
    if (!boardCheck.ok) return boardCheck;
    boardId = boardCheck.value;
  }

  let owner;
  if (rawArgs.owner !== undefined) {
    const ownerCheck = validateSafeIdentifier(rawArgs.owner, "owner");
    if (!ownerCheck.ok) return ownerCheck;
    owner = ownerCheck.value.toLowerCase();
  }

  let role;
  if (rawArgs.role !== undefined) {
    if (typeof rawArgs.role !== "string" || !VALID_ROLES.has(rawArgs.role)) {
      return { ok: false, error: 'role must be one of "explorer", "worker", or "awaiter"' };
    }
    role = rawArgs.role;
  }

  const model = parseOptionalNonEmptyString(rawArgs.model, "model");
  if (!model.ok) return model;
  const provider = parseOptionalNonEmptyString(rawArgs.provider, "provider");
  if (!provider.ok) return provider;

  let thinking;
  if (rawArgs.thinking !== undefined) {
    if (typeof rawArgs.thinking !== "string" || !THINKING_LEVELS.has(rawArgs.thinking)) {
      return { ok: false, error: `Invalid thinking level "${String(rawArgs.thinking)}"` };
    }
    thinking = rawArgs.thinking;
  }

  const cwd = parseOptionalNonEmptyString(rawArgs.cwd, "cwd");
  if (!cwd.ok) return cwd;
  let host;
  if (rawArgs.host !== undefined) {
    if (typeof rawArgs.host !== "string" || !SAFE_SSH_HOST_RE.test(rawArgs.host.trim())) {
      return { ok: false, error: "host must be a safe SSH host alias (letters/digits/._@:-, cannot start with -)" };
    }
    host = rawArgs.host.trim();
  }
  const remoteCwd = parseOptionalNonEmptyString(rawArgs.remote_cwd, "remote_cwd");
  if (!remoteCwd.ok) return remoteCwd;
  if (remoteCwd.value !== undefined && !host) {
    return { ok: false, error: "remote_cwd requires host" };
  }
  let resourceLock;
  if (rawArgs.resource_lock !== undefined) {
    const lockCheck = validateSafeIdentifier(rawArgs.resource_lock, "resource_lock");
    if (!lockCheck.ok) return lockCheck;
    resourceLock = lockCheck.value;
  }
  const thread = parseOptionalNonEmptyString(rawArgs.thread, "thread");
  if (!thread.ok) return thread;
  const worktreeRoot = parseOptionalNonEmptyString(rawArgs.worktree_root, "worktree_root");
  if (!worktreeRoot.ok) return worktreeRoot;
  const parentRef = parseOptionalNonEmptyString(rawArgs.parent_ref, "parent_ref");
  if (!parentRef.ok) return parentRef;
  const verifyCmd = parseOptionalNonEmptyString(rawArgs.verify_cmd, "verify_cmd");
  if (!verifyCmd.ok) return verifyCmd;

  const allowWrite = validateStringList(rawArgs.allow_write, "allow_write", MAX_ALLOW_WRITE_PATHS);
  if (!allowWrite.ok) return allowWrite;
  const denyCommands = validateStringList(rawArgs.deny_commands, "deny_commands", MAX_DENY_COMMANDS);
  if (!denyCommands.ok) return denyCommands;
  const contextFiles = validateContextFilesSpec(rawArgs.context_files);
  if (!contextFiles.ok) return contextFiles;

  const noCommit = parseOptionalBool(rawArgs.no_commit, "no_commit", false);
  if (!noCommit.ok) return noCommit;
  const retainWorktree = parseOptionalBool(rawArgs.retain_worktree, "retain_worktree", false);
  if (!retainWorktree.ok) return retainWorktree;
  const skipRecon = parseOptionalBool(rawArgs.skip_recon, "skip_recon", false);
  if (!skipRecon.ok) return skipRecon;
  const fallbackOnAbstain = parseOptionalBool(rawArgs.fallback_on_abstain, "fallback_on_abstain", false);
  if (!fallbackOnAbstain.ok) return fallbackOnAbstain;
  const persistSession = parseOptionalBool(rawArgs.persist_session, "persist_session", true);
  if (!persistSession.ok) return persistSession;
  const persistent = parseOptionalBool(rawArgs.persistent, "persistent", false);
  if (!persistent.ok) return persistent;
  const syncHead = parseOptionalBool(rawArgs.sync_head, "sync_head", false);
  if (!syncHead.ok) return syncHead;
  const syncDirty = parseOptionalBool(rawArgs.sync_dirty, "sync_dirty", false);
  if (!syncDirty.ok) return syncDirty;
  const returnPatch = parseOptionalBool(rawArgs.return_patch, "return_patch", Boolean(host && role === "worker"));
  if (!returnPatch.ok) return returnPatch;

  const timeoutMs = parseOptionalBoundedInt(rawArgs.timeout_ms, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, "timeout_ms");
  if (!timeoutMs.ok) return timeoutMs;
  const maxTurns = parseOptionalBoundedInt(rawArgs.max_turns, MIN_MAX_TURNS, MAX_MAX_TURNS, "max_turns");
  if (!maxTurns.ok) return maxTurns;
  const maxErrorStreak = parseOptionalBoundedInt(
    rawArgs.max_error_streak,
    MIN_ERROR_STREAK,
    MAX_ERROR_STREAK,
    "max_error_streak",
  );
  if (!maxErrorStreak.ok) return maxErrorStreak;
  const budgetUsd = parseOptionalBoundedFloat(rawArgs.budget_usd, MIN_BUDGET_USD, MAX_BUDGET_USD, "budget_usd");
  if (!budgetUsd.ok) return budgetUsd;

  return {
    ok: true,
    spec: {
      instruction: inst.value,
      id,
      boardId,
      owner,
      role,
      model: model.value || "auto",
      provider: provider.value,
      thinking,
      cwd: cwd.value,
      host,
      remoteCwd: remoteCwd.value,
      resourceLock,
      thread: thread.value,
      worktreeRoot: worktreeRoot.value,
      parentRef: parentRef.value,
      verifyCmd: verifyCmd.value,
      allowWrite: allowWrite.value,
      denyCommands: denyCommands.value,
      contextFiles: contextFiles.items,
      noCommit: noCommit.value,
      retainWorktree: retainWorktree.value,
      skipRecon: skipRecon.value,
      fallbackOnAbstain: fallbackOnAbstain.value,
      persistSession: persistSession.value,
      persistent: persistent.value,
      syncHead: syncHead.value,
      syncDirty: syncDirty.value,
      returnPatch: returnPatch.value,
      timeoutMs: timeoutMs.value,
      maxTurns: maxTurns.value,
      maxErrorStreak: maxErrorStreak.value,
      budgetUsd: budgetUsd.value,
    },
  };
}

function validatePiResumeArgs(rawArgs, activeCount, maxConcurrent = MAX_CONCURRENT_AGENTS) {
  if (!isPlainObject(rawArgs)) {
    return { ok: false, error: "arguments must be a JSON object" };
  }
  if (maxConcurrent > 0 && activeCount >= maxConcurrent) {
    return {
      ok: false,
      error: `Concurrency limit reached (${activeCount}/${maxConcurrent} active agents).`,
    };
  }
  const idCheck = validateSafeIdentifier(rawArgs.agent_id, "agent_id");
  if (!idCheck.ok) return idCheck;
  const inst = parseOptionalNonEmptyString(rawArgs.instruction, "instruction");
  if (!inst.ok || inst.value === undefined) {
    return { ok: false, error: "instruction must be a non-empty string" };
  }
  const contextFiles = validateContextFilesSpec(rawArgs.context_files);
  if (!contextFiles.ok) return contextFiles;
  const timeoutMs = parseOptionalBoundedInt(rawArgs.timeout_ms, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, "timeout_ms");
  if (!timeoutMs.ok) return timeoutMs;
  const maxTurns = parseOptionalBoundedInt(rawArgs.max_turns, MIN_MAX_TURNS, MAX_MAX_TURNS, "max_turns");
  if (!maxTurns.ok) return maxTurns;
  const maxErrorStreak = parseOptionalBoundedInt(
    rawArgs.max_error_streak,
    MIN_ERROR_STREAK,
    MAX_ERROR_STREAK,
    "max_error_streak",
  );
  if (!maxErrorStreak.ok) return maxErrorStreak;
  const budgetUsd = parseOptionalBoundedFloat(rawArgs.budget_usd, MIN_BUDGET_USD, MAX_BUDGET_USD, "budget_usd");
  if (!budgetUsd.ok) return budgetUsd;

  return {
    ok: true,
    spec: {
      agentId: idCheck.value,
      instruction: inst.value,
      contextFiles: contextFiles.items,
      timeoutMs: timeoutMs.value,
      maxTurns: maxTurns.value,
      maxErrorStreak: maxErrorStreak.value,
      budgetUsd: budgetUsd.value,
    },
  };
}

function validatePiSendInputArgs(rawArgs) {
  if (!isPlainObject(rawArgs)) {
    return { ok: false, error: "arguments must be a JSON object" };
  }
  const idCheck = validateSafeIdentifier(rawArgs.agent_id, "agent_id");
  if (!idCheck.ok) return idCheck;
  const msgCheck = parseOptionalNonEmptyString(rawArgs.message, "message");
  if (!msgCheck.ok || msgCheck.value === undefined) {
    return { ok: false, error: "message must be a non-empty string" };
  }
  let behavior = "steer";
  if (rawArgs.behavior !== undefined) {
    if (typeof rawArgs.behavior !== "string" || !VALID_SEND_BEHAVIORS.has(rawArgs.behavior)) {
      return { ok: false, error: 'behavior must be "steer", "follow_up", or "prompt"' };
    }
    behavior = rawArgs.behavior;
  }
  return {
    ok: true,
    spec: {
      agentId: idCheck.value,
      message: msgCheck.value,
      behavior,
    },
  };
}

function buildSubagentCliArgsFromSpawn(spec, instructionFilePath, sessionFilePath) {
  const argv = ["run", "--stream-json", "--rpc", "--instruction-file", instructionFilePath, "--model", spec.model];
  if (spec.persistent) argv.push("--persistent");
  if (spec.id) argv.push("--id", spec.id);
  if (spec.role) argv.push("--role", spec.role);
  if (spec.provider) argv.push("--provider", spec.provider);
  if (spec.thinking) argv.push("--thinking", spec.thinking);
  if (spec.cwd) argv.push("--cwd", spec.cwd);
  if (spec.host) argv.push("--host", spec.host);
  if (spec.remoteCwd) argv.push("--remote-cwd", spec.remoteCwd);
  if (spec.syncHead) argv.push("--sync-head");
  if (spec.syncDirty) argv.push("--sync-dirty");
  if (spec.worktreeRoot) argv.push("--worktree-root", spec.worktreeRoot);
  if (spec.parentRef) argv.push("--parent-ref", spec.parentRef);
  if (spec.retainWorktree) argv.push("--retain-worktree");
  if (spec.noCommit) argv.push("--no-commit");
  if (sessionFilePath) argv.push("--session", sessionFilePath);
  for (const p of spec.allowWrite) argv.push("--allow-write", p);
  for (const d of spec.denyCommands) argv.push("--deny-cmd", d);
  if (spec.verifyCmd) argv.push("--verify-cmd", spec.verifyCmd);
  if (spec.timeoutMs !== undefined) argv.push("--timeout-ms", String(spec.timeoutMs));
  if (spec.maxTurns !== undefined) argv.push("--max-turns", String(spec.maxTurns));
  if (spec.maxErrorStreak !== undefined) argv.push("--max-error-streak", String(spec.maxErrorStreak));
  if (spec.budgetUsd !== undefined) argv.push("--budget-usd", String(spec.budgetUsd));
  if (spec.skipRecon) argv.push("--skip-recon");
  if (spec.fallbackOnAbstain) argv.push("--fallback-on-abstain");
  return argv;
}

function buildRpcWorkerArgv(input) {
  const argv = [
    "--mode", "rpc",
    "--no-context-files",
    "--no-extensions",
    "--extension", input.guardianPath,
  ];
  if (input.boardPath) argv.push("--extension", input.boardPath);
  if (input.sessionFile) argv.push("--session", input.sessionFile);
  else argv.push("--no-session");
  argv.push("--no-mcp");
  if (input.provider) argv.push("--provider", input.provider);
  argv.push("--model", input.model);
  if (input.thinking) argv.push("--thinking", input.thinking);
  return argv;
}

function buildRpcSendCommand(behavior, message, reqId, isStreaming) {
  if (!isStreaming || behavior === "prompt") {
    return {
      id: reqId,
      type: "prompt",
      message,
      ...(isStreaming ? { streamingBehavior: "steer" } : {}),
    };
  }
  if (behavior === "follow_up") {
    return { id: reqId, type: "follow_up", message };
  }
  return { id: reqId, type: "steer", message };
}

function validatePiWaitArgs(rawArgs) {
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainObject(args)) {
    return { ok: false, error: "arguments must be a JSON object" };
  }

  let agentIds;
  if (args.agent_ids !== undefined) {
    if (!Array.isArray(args.agent_ids) || args.agent_ids.length === 0 || args.agent_ids.length > MAX_WAIT_IDS) {
      return { ok: false, error: `agent_ids must be a non-empty array of at most ${MAX_WAIT_IDS} IDs` };
    }
    agentIds = [];
    for (let i = 0; i < args.agent_ids.length; i++) {
      const check = validateSafeIdentifier(args.agent_ids[i], `agent_ids[${i}]`);
      if (!check.ok) return check;
      agentIds.push(check.value);
    }
  }

  let mode = "any";
  if (args.mode !== undefined) {
    if (args.mode !== "any" && args.mode !== "all") {
      return { ok: false, error: 'mode must be "any" or "all"' };
    }
    mode = args.mode;
  }

  const timeoutCheck = parseOptionalBoundedInt(args.timeout_ms, MIN_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS, "timeout_ms");
  if (!timeoutCheck.ok) return timeoutCheck;

  let boardId;
  if (args.board_id !== undefined) {
    const boardCheck = validateSafeIdentifier(args.board_id, "board_id");
    if (!boardCheck.ok) return boardCheck;
    boardId = boardCheck.value;
  }

  const offsetCheck = parseOptionalBoundedInt(args.board_since_offset, 0, Number.MAX_SAFE_INTEGER, "board_since_offset");
  if (!offsetCheck.ok) return offsetCheck;

  return {
    ok: true,
    spec: {
      agentIds,
      mode,
      timeoutMs: timeoutCheck.value === undefined ? DEFAULT_WAIT_TIMEOUT_MS : timeoutCheck.value,
      boardId,
      boardSinceOffset: offsetCheck.value,
    },
  };
}

function validateBoardPostArgs(rawArgs) {
  if (!isPlainObject(rawArgs)) {
    return { ok: false, error: "arguments must be a JSON object" };
  }
  const boardCheck = validateSafeIdentifier(rawArgs.board_id, "board_id");
  if (!boardCheck.ok) return boardCheck;

  let sender = "coordinator";
  if (rawArgs.sender !== undefined) {
    const senderCheck = validateSafeIdentifier(rawArgs.sender, "sender");
    if (!senderCheck.ok) return senderCheck;
    sender = senderCheck.value;
  }

  const textCheck = parseOptionalNonEmptyString(rawArgs.message, "message");
  if (!textCheck.ok || textCheck.value === undefined) {
    return { ok: false, error: "message must be a non-empty string" };
  }
  if (Buffer.byteLength(textCheck.value, "utf8") > MAX_BOARD_MESSAGE_BYTES) {
    return { ok: false, error: `message exceeds maximum of ${MAX_BOARD_MESSAGE_BYTES} UTF-8 bytes` };
  }

  let explicitKind;
  if (rawArgs.kind !== undefined) {
    if (typeof rawArgs.kind !== "string" || !VALID_POST_KINDS.has(rawArgs.kind)) {
      return { ok: false, error: 'kind must be one of "message", "status", "blocker", or "handoff"' };
    }
    explicitKind = rawArgs.kind;
  }

  const factsCheck = validateBoardFacts(rawArgs.facts);
  if (!factsCheck.ok) return factsCheck;

  const inferred = inferBoardMetadata(textCheck.value, explicitKind, factsCheck.value);
  const kind = inferred.kind;
  const facts = inferred.facts;

  const silent = parseOptionalBool(rawArgs.silent, "silent", false);
  if (!silent.ok) return silent;

  return {
    ok: true,
    spec: {
      boardId: boardCheck.value,
      sender,
      message: textCheck.value,
      kind,
      silent: silent.value || kind === "status",
      ...(facts ? { facts } : {}),
    },
  };
}

function validateBoardReadArgs(rawArgs) {
  if (!isPlainObject(rawArgs)) {
    return { ok: false, error: "arguments must be a JSON object" };
  }
  const boardCheck = validateSafeIdentifier(rawArgs.board_id, "board_id");
  if (!boardCheck.ok) return boardCheck;

  const offsetCheck = parseOptionalBoundedInt(rawArgs.since_offset, 0, Number.MAX_SAFE_INTEGER, "since_offset");
  if (!offsetCheck.ok) return offsetCheck;

  const limitCheck = parseOptionalBoundedInt(rawArgs.limit, 1, MAX_BOARD_READ_LIMIT, "limit");
  if (!limitCheck.ok) return limitCheck;

  let mention;
  if (rawArgs.mention !== undefined) {
    const mentionCheck = validateSafeIdentifier(rawArgs.mention, "mention");
    if (!mentionCheck.ok) return mentionCheck;
    mention = mentionCheck.value;
  }

  let format = "json";
  if (rawArgs.format !== undefined) {
    if (rawArgs.format !== "json" && rawArgs.format !== "compact") {
      return { ok: false, error: 'format must be "json" or "compact"' };
    }
    format = rawArgs.format;
  }

  return {
    ok: true,
    spec: {
      boardId: boardCheck.value,
      sinceOffset: offsetCheck.value === undefined ? 0 : offsetCheck.value,
      limit: limitCheck.value === undefined ? DEFAULT_BOARD_READ_LIMIT : limitCheck.value,
      mention,
      format,
    },
  };
}

function deriveSwarmSlug(cwd, explicitBoardId) {
  if (typeof explicitBoardId === "string" && explicitBoardId.trim()) {
    const checked = validateSafeIdentifier(explicitBoardId, "board_id");
    if (checked.ok) return checked.value;
  }
  if (typeof cwd === "string" && cwd.trim()) {
    const trimmed = cwd.trim().replace(/[\\/]+$/, "");
    const base = path.basename(trimmed).toLowerCase();
    const slug = base.replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 64);
    if (slug.length > 0) return slug;
  }
  return "default";
}

function validateUiBoardTailArgs(rawArgs) {
  if (!isPlainObject(rawArgs)) {
    return { ok: false, error: "arguments must be a JSON object" };
  }
  const boardCheck = validateSafeIdentifier(rawArgs.board_id, "board_id");
  if (!boardCheck.ok) return boardCheck;

  const offsetCheck = parseOptionalBoundedInt(rawArgs.since_offset, 0, Number.MAX_SAFE_INTEGER, "since_offset");
  if (!offsetCheck.ok) return offsetCheck;

  const limitCheck = parseOptionalBoundedInt(rawArgs.limit, 1, MAX_UI_BOARD_READ_LIMIT, "limit");
  if (!limitCheck.ok) return limitCheck;

  let mention;
  if (rawArgs.mention !== undefined) {
    const mentionCheck = validateSafeIdentifier(rawArgs.mention, "mention");
    if (!mentionCheck.ok) return mentionCheck;
    mention = mentionCheck.value;
  }

  return {
    ok: true,
    spec: {
      boardId: boardCheck.value,
      sinceOffset: offsetCheck.value === undefined ? 0 : offsetCheck.value,
      limit: limitCheck.value === undefined ? DEFAULT_UI_BOARD_READ_LIMIT : limitCheck.value,
      mention,
    },
  };
}

function evaluateBoardAutoWake(post, candidates, activeCount, maxConcurrent = MAX_CONCURRENT_AGENTS) {
  if (!isPlainObject(post) || typeof post.sender !== "string") return { actions: [] };
  if (post.silent === true) return { actions: [] };
  if (post.kind && post.kind !== "message") return { actions: [] };
  if (!Array.isArray(post.mentions) || !Array.isArray(candidates)) return { actions: [] };

  const senderLow = post.sender.trim().toLowerCase();
  const isGlobalCoord = COORDINATOR_SENDERS.has(senderLow);
  const byId = new Map();
  for (const c of candidates) {
    if (isPlainObject(c) && typeof c.agentId === "string" && c.agentId.length > 0) {
      byId.set(c.agentId.toLowerCase(), c);
    }
  }

  const actions = [];
  let plannedResumes = 0;
  for (const rawMention of post.mentions) {
    if (typeof rawMention !== "string") continue;
    const key = rawMention.toLowerCase();
    if (key === "all" || key === "coordinator") continue;
    const member = byId.get(key);
    if (!member) continue;
    const isOwner = typeof member.owner === "string" && member.owner.toLowerCase() === senderLow;
    if (!isGlobalCoord && !isOwner) continue;
    if (member.status === "running") continue;
    if (member.status === "idle" && member.persistent) {
      actions.push({ type: "send_input", agentId: member.agentId });
      continue;
    }
    if (!AUTO_WAKE_ELIGIBLE_STATUSES.has(member.status)) continue;
    if (typeof member.sessionFile !== "string" || !member.sessionFile.trim()) continue;
    if (maxConcurrent > 0 && activeCount + plannedResumes >= maxConcurrent) {
      actions.push({ type: "blocked", agentId: member.agentId, reason: "concurrency_limit" });
      continue;
    }
    plannedResumes += 1;
    actions.push({ type: "resume", agentId: member.agentId });
  }
  return { actions };
}

function parseJsonRpcLine(rawLine) {
  if (typeof rawLine !== "string" || rawLine.trim().length === 0) {
    return { ok: false, ignore: true };
  }
  if (Buffer.byteLength(rawLine, "utf8") > MAX_JSONRPC_LINE_BYTES) {
    return { ok: false, ignore: false, code: -32600, error: "JSON-RPC line exceeds maximum byte limit", id: null };
  }
  let msg;
  try {
    msg = JSON.parse(rawLine);
  } catch {
    return { ok: false, ignore: false, code: -32700, error: "Parse error: invalid JSON", id: null };
  }
  if (!isPlainObject(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    const id = isPlainObject(msg) && (typeof msg.id === "string" || typeof msg.id === "number") ? msg.id : null;
    return { ok: false, ignore: false, code: -32600, error: "Invalid Request: expected JSON-RPC 2.0 object with method", id };
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
  return {
    ok: true,
    message: {
      id: hasId ? msg.id : undefined,
      isNotification: !hasId,
      method: msg.method,
      params: isPlainObject(msg.params) ? msg.params : {},
    },
  };
}

function validateUiActionArgs(rawArgs) {
  if (!isPlainObject(rawArgs)) {
    return { ok: false, error: "arguments must be a JSON object" };
  }
  if (typeof rawArgs.action !== "string" || !VALID_UI_ACTIONS.has(rawArgs.action)) {
    return { ok: false, error: `Unknown UI action "${String(rawArgs.action)}"` };
  }
  return { ok: true, action: rawArgs.action, params: rawArgs };
}

function extractImagePathsFromText(text, maxItems) {
  if (typeof text !== "string" || text.length === 0) return [];
  const cap = Number.isInteger(maxItems) && maxItems > 0 ? Math.min(maxItems, 12) : 6;
  const seen = new Set();
  const out = [];
  IMAGE_PATH_RE.lastIndex = 0;
  let match = IMAGE_PATH_RE.exec(text);
  while (match !== null && out.length < cap) {
    const p = match[0];
    const key = p.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(p);
    }
    match = IMAGE_PATH_RE.exec(text);
  }
  return out;
}

function parseWorkerEventRecord(rawLine) {
  if (typeof rawLine !== "string" || rawLine.trim().length === 0) return null;
  let ev;
  try {
    ev = JSON.parse(rawLine);
  } catch {
    return null;
  }
  if (!isPlainObject(ev) || typeof ev.type !== "string") return null;

  if (ev.type === "tool_execution_start") {
    const toolName = typeof ev.toolName === "string" ? ev.toolName : "tool";
    let detail = "";
    if (ev.args !== undefined) {
      detail = JSON.stringify(ev.args).slice(0, 1200);
    }
    return { kind: "tool_start", toolName, summary: `→ ${toolName}`, detail };
  }
  if (ev.type === "tool_execution_end") {
    const toolName = typeof ev.toolName === "string" ? ev.toolName : "tool";
    const isError = Boolean(ev.isError);
    return {
      kind: isError ? "error" : "tool_end",
      toolName,
      isError,
      summary: isError ? `✗ ${toolName} failed` : `✓ ${toolName}`,
      detail: typeof ev.result === "string" ? ev.result.slice(0, 1200) : "",
    };
  }
  if (ev.type === "message_end" && isPlainObject(ev.message) && ev.message.role === "assistant") {
    const msg = ev.message;
    const texts = [];
    const thoughts = [];
    if (Array.isArray(msg.content)) {
      for (let i = 0; i < msg.content.length; i++) {
        const blk = msg.content[i];
        if (!isPlainObject(blk)) continue;
        if (blk.type === "text" && typeof blk.text === "string" && blk.text.trim()) {
          texts.push(blk.text);
        } else if (blk.type === "thinking" && typeof blk.thinking === "string" && blk.thinking.trim()) {
          thoughts.push(blk.thinking);
        }
      }
    }
    const cost = msg.usage && isPlainObject(msg.usage.cost) && typeof msg.usage.cost.total === "number"
      ? msg.usage.cost.total
      : 0;
    const errText = typeof msg.errorMessage === "string" ? msg.errorMessage : "";
    if (errText) {
      return { kind: "error", summary: errText.slice(0, 160), detail: errText.slice(0, 2000), costUsd: cost };
    }
    const body = texts.join("\n");
    const thinking = thoughts.join("\n");
    if (!body && !thinking) return null;
    return {
      kind: body ? "assistant" : "thinking",
      summary: (body || thinking).split(/\r?\n/)[0].slice(0, 140),
      detail: body.slice(0, 4000),
      thinking: thinking.slice(0, 4000),
      costUsd: cost,
    };
  }
  if (ev.type === "agent_settled") {
    return {
      kind: "system",
      summary: ev.aborted ? "Agent settled (aborted)" : "Agent settled (idle)",
      detail: "",
    };
  }
  return null;
}

function extractTaskTitle(rawInstruction, fallbackId) {
  if (typeof rawInstruction !== "string" || rawInstruction.trim().length === 0) {
    return typeof fallbackId === "string" ? fallbackId : "";
  }
  const stripped = rawInstruction.replace(/<context_pack>[\s\S]*?<\/context_pack>/gi, "").trim();
  const lines = stripped ? stripped.split(/\r?\n/) : [];
  for (let i = 0; i < lines.length; i++) {
    const clean = lines[i].replace(/^#+\s*/, "").replace(/^[-*]\s*/, "").trim();
    if (clean.length > 0) {
      return clean.length > 96 ? `${clean.slice(0, 95)}…` : clean;
    }
  }
  return typeof fallbackId === "string" ? fallbackId : "";
}

function truncateResultText(text, maxChars) {
  const str = typeof text === "string" ? text : "";
  const limit = maxChars > 0 ? maxChars : MAX_RESULT_CHARS;
  if (str.length <= limit) return { text: str, truncated: false };
  return {
    text: `${str.slice(0, limit)}\n... [truncated ${str.length - limit} chars; see full result.md on disk]`,
    truncated: true,
  };
}

module.exports = {
  SUPPORTED_PROTOCOL_VERSIONS,
  DEFAULT_PROTOCOL_VERSION,
  ALLOWED_NATIVE_SUBAGENT_TYPES,
  BLOCKED_NATIVE_TOOLS,
  VALID_ROLES,
  VALID_SEND_BEHAVIORS,
  VALID_UI_ACTIONS,
  UI_RESOURCE_URI,
  UI_RESOURCE_MIME,
  MAX_CONCURRENT_AGENTS,
  DEFAULT_WAIT_TIMEOUT_MS,
  MIN_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  MAX_WAIT_IDS,
  MAX_ALLOW_WRITE_PATHS,
  MAX_DENY_COMMANDS,
  MAX_CONTEXT_FILES,
  MAX_CONTEXT_FILE_BYTES,
  MAX_TOTAL_CONTEXT_BYTES,
  MAX_CONTEXT_SOURCE_BYTES,
  MAX_RESULT_CHARS,
  MAX_JSONRPC_LINE_BYTES,
  MAX_BOARD_MESSAGE_BYTES,
  MAX_BOARD_READ_LIMIT,
  DEFAULT_BOARD_READ_LIMIT,
  MAX_UI_BOARD_READ_LIMIT,
  DEFAULT_UI_BOARD_READ_LIMIT,
  VALID_BOARD_KINDS,
  AUTO_WAKE_ELIGIBLE_STATUSES,
  BINARY_NUL_PROBE_BYTES,
  negotiateProtocolVersion,
  evaluateAntigravityPreToolUse,
  validateSafeIdentifier,
  validateContextFilesSpec,
  hasBinaryNulByte,
  formatContextSlice,
  normalizePathForOverlap,
  validateAllowWriteOverlap,
  validatePiSpawnArgs,
  validatePiResumeArgs,
  validatePiSendInputArgs,
  buildSubagentCliArgsFromSpawn,
  buildRpcWorkerArgv,
  buildRpcSendCommand,
  validatePiWaitArgs,
  validateBoardPostArgs,
  validateBoardReadArgs,
  deriveSwarmSlug,
  validateUiBoardTailArgs,
  evaluateBoardAutoWake,
  extractBoardMentions,
  parseBoardBuffer,
  filterBoardEntries,
  parseJsonRpcLine,
  validateUiActionArgs,
  extractImagePathsFromText,
  parseWorkerEventRecord,
  extractTaskTitle,
  truncateResultText,
};
