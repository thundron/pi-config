"use strict";

// Pure policy, validation, protocol, and hook-decision helpers for the
// Pi Orchestrator MCP server and Antigravity PreToolUse hook.
// Kept pure and dependency-injected so every Boolean decision can be verified
// to 100% strict MC/DC.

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

const MAX_CONCURRENT_AGENTS = 12;
const DEFAULT_WAIT_TIMEOUT_MS = 60_000;
const MIN_WAIT_TIMEOUT_MS = 100;
const MAX_WAIT_TIMEOUT_MS = 120_000;
const MAX_WAIT_IDS = 32;
const MAX_ALLOW_WRITE_PATHS = 32;
const MAX_CONTEXT_FILES = 12;
const MAX_CONTEXT_FILE_BYTES = 32_768;
const MAX_TOTAL_CONTEXT_BYTES = 131_072;
const MAX_RESULT_CHARS = 65_536;
const MAX_JSONRPC_LINE_BYTES = 4 * 1024 * 1024;
const MAX_BOARD_MESSAGE_BYTES = 8_192;
const MAX_BOARD_READ_LIMIT = 100;
const DEFAULT_BOARD_READ_LIMIT = 40;

const VALID_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MENTION_RE = /(?:^|[^A-Za-z0-9_])@([A-Za-z0-9][A-Za-z0-9._-]{0,63})/g;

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
        `Use the pi_spawn / pi_wait / pi_result MCP tools (external Pi quota with guardian enforcement and IRT routing) instead. ` +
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

function parseOptionalBool(raw, fieldName) {
  if (raw === undefined) return { ok: true, value: false };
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

function validateAllowWriteList(raw) {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, error: "allow_write must be an array of strings" };
  }
  if (raw.length > MAX_ALLOW_WRITE_PATHS) {
    return { ok: false, error: `allow_write exceeds maximum of ${MAX_ALLOW_WRITE_PATHS} entries` };
  }
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    if (typeof raw[i] !== "string" || raw[i].trim().length === 0) {
      return { ok: false, error: `allow_write[${i}] must be a non-empty string` };
    }
    out.push(raw[i].trim());
  }
  return { ok: true, value: out };
}

function validatePiSpawnArgs(rawArgs, activeCount) {
  if (!isPlainObject(rawArgs)) {
    return { ok: false, error: "arguments must be a JSON object" };
  }
  if (activeCount >= MAX_CONCURRENT_AGENTS) {
    return {
      ok: false,
      error: `Concurrency limit reached (${activeCount}/${MAX_CONCURRENT_AGENTS} active agents). Wait for or abort an agent before spawning another.`,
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
  const worktreeRoot = parseOptionalNonEmptyString(rawArgs.worktree_root, "worktree_root");
  if (!worktreeRoot.ok) return worktreeRoot;
  const parentRef = parseOptionalNonEmptyString(rawArgs.parent_ref, "parent_ref");
  if (!parentRef.ok) return parentRef;
  const verifyCmd = parseOptionalNonEmptyString(rawArgs.verify_cmd, "verify_cmd");
  if (!verifyCmd.ok) return verifyCmd;

  const allowWrite = validateAllowWriteList(rawArgs.allow_write);
  if (!allowWrite.ok) return allowWrite;
  const contextFiles = validateContextFilesSpec(rawArgs.context_files);
  if (!contextFiles.ok) return contextFiles;

  const noCommit = parseOptionalBool(rawArgs.no_commit, "no_commit");
  if (!noCommit.ok) return noCommit;
  const retainWorktree = parseOptionalBool(rawArgs.retain_worktree, "retain_worktree");
  if (!retainWorktree.ok) return retainWorktree;
  const skipRecon = parseOptionalBool(rawArgs.skip_recon, "skip_recon");
  if (!skipRecon.ok) return skipRecon;
  const fallbackOnAbstain = parseOptionalBool(rawArgs.fallback_on_abstain, "fallback_on_abstain");
  if (!fallbackOnAbstain.ok) return fallbackOnAbstain;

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
      role,
      model: model.value || "auto",
      provider: provider.value,
      thinking,
      cwd: cwd.value,
      worktreeRoot: worktreeRoot.value,
      parentRef: parentRef.value,
      verifyCmd: verifyCmd.value,
      allowWrite: allowWrite.value,
      contextFiles: contextFiles.items,
      noCommit: noCommit.value,
      retainWorktree: retainWorktree.value,
      skipRecon: skipRecon.value,
      fallbackOnAbstain: fallbackOnAbstain.value,
      timeoutMs: timeoutMs.value,
      maxTurns: maxTurns.value,
      maxErrorStreak: maxErrorStreak.value,
      budgetUsd: budgetUsd.value,
    },
  };
}

function buildSubagentCliArgsFromSpawn(spec, instructionFilePath) {
  const argv = ["run", "--stream-json", "--instruction-file", instructionFilePath, "--model", spec.model];
  if (spec.id) argv.push("--id", spec.id);
  if (spec.role) argv.push("--role", spec.role);
  if (spec.provider) argv.push("--provider", spec.provider);
  if (spec.thinking) argv.push("--thinking", spec.thinking);
  if (spec.cwd) argv.push("--cwd", spec.cwd);
  if (spec.worktreeRoot) argv.push("--worktree-root", spec.worktreeRoot);
  if (spec.parentRef) argv.push("--parent-ref", spec.parentRef);
  if (spec.retainWorktree) argv.push("--retain-worktree");
  if (spec.noCommit) argv.push("--no-commit");
  for (const p of spec.allowWrite) argv.push("--allow-write", p);
  if (spec.verifyCmd) argv.push("--verify-cmd", spec.verifyCmd);
  if (spec.timeoutMs !== undefined) argv.push("--timeout-ms", String(spec.timeoutMs));
  if (spec.maxTurns !== undefined) argv.push("--max-turns", String(spec.maxTurns));
  if (spec.maxErrorStreak !== undefined) argv.push("--max-error-streak", String(spec.maxErrorStreak));
  if (spec.budgetUsd !== undefined) argv.push("--budget-usd", String(spec.budgetUsd));
  if (spec.skipRecon) argv.push("--skip-recon");
  if (spec.fallbackOnAbstain) argv.push("--fallback-on-abstain");
  return argv;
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

  return {
    ok: true,
    spec: {
      agentIds,
      mode,
      timeoutMs: timeoutCheck.value === undefined ? DEFAULT_WAIT_TIMEOUT_MS : timeoutCheck.value,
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

  return {
    ok: true,
    spec: {
      boardId: boardCheck.value,
      sender,
      message: textCheck.value,
    },
  };
}

function validateBoardReadArgs(rawArgs) {
  if (!isPlainObject(rawArgs)) {
    return { ok: false, error: "arguments must be a JSON object" };
  }
  const boardCheck = validateSafeIdentifier(rawArgs.board_id, "board_id");
  if (!boardCheck.ok) return boardCheck;

  const sinceCheck = parseOptionalBoundedInt(rawArgs.since_seq, 0, 1_000_000_000, "since_seq");
  if (!sinceCheck.ok) return sinceCheck;

  const limitCheck = parseOptionalBoundedInt(rawArgs.limit, 1, MAX_BOARD_READ_LIMIT, "limit");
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
      sinceSeq: sinceCheck.value === undefined ? 0 : sinceCheck.value,
      limit: limitCheck.value === undefined ? DEFAULT_BOARD_READ_LIMIT : limitCheck.value,
      mention,
    },
  };
}

function extractBoardMentions(text) {
  const seen = new Set();
  const out = [];
  MENTION_RE.lastIndex = 0;
  let match = MENTION_RE.exec(text);
  while (match !== null) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
    match = MENTION_RE.exec(text);
  }
  return out;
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
  MAX_CONCURRENT_AGENTS,
  DEFAULT_WAIT_TIMEOUT_MS,
  MIN_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  MAX_WAIT_IDS,
  MAX_ALLOW_WRITE_PATHS,
  MAX_CONTEXT_FILES,
  MAX_CONTEXT_FILE_BYTES,
  MAX_TOTAL_CONTEXT_BYTES,
  MAX_RESULT_CHARS,
  MAX_JSONRPC_LINE_BYTES,
  MAX_BOARD_MESSAGE_BYTES,
  MAX_BOARD_READ_LIMIT,
  DEFAULT_BOARD_READ_LIMIT,
  negotiateProtocolVersion,
  evaluateAntigravityPreToolUse,
  validateSafeIdentifier,
  validateContextFilesSpec,
  formatContextSlice,
  validatePiSpawnArgs,
  buildSubagentCliArgsFromSpawn,
  validatePiWaitArgs,
  validateBoardPostArgs,
  validateBoardReadArgs,
  extractBoardMentions,
  parseJsonRpcLine,
  truncateResultText,
};
