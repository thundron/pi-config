"use strict";

// Pure CLI argument parsing, validation, model/thinking resolution, JSONL
// telemetry extraction, and routing-table formatting for `pi subagent` and
// `pi --list-models` hints. Kept pure and dependency-free for 100% strict MC/DC.

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,127}$/;
const SAFE_ROLE_RE = /^[A-Za-z0-9_-]+$/;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 86_400_000;
const DEFAULT_CALIBRATE_TIMEOUT_MS = 180_000;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const ACTIVE_GRACE_IDLE_MS = 30_000;
const MIN_BUDGET_USD = 0.001;
const MAX_BUDGET_USD = 1_000;
const MIN_PROBES = 1;
const MAX_PROBES = 64;
const MIN_MAX_TURNS = 1;
const MAX_MAX_TURNS = 100_000;
const MIN_ERROR_STREAK = 1;
const MAX_ERROR_STREAK = 50;
const AUTH_READY_TTL_MS = 5 * 60 * 1000;
const AUTH_FAILED_TTL_MS = 10 * 60 * 1000;
const AUTH_ERROR_RE = /\b(?:401|403|unauthorized|invalid_api_key|invalid api key|token expired|expired token|re-authenticate|authentication failed|not_ready|pi auth login|oauth[^\n]{0,30}expired|credentials[^\n]{0,30}(?:missing|expired|invalid))\b/i;
const POLICY_REFUSAL_RE = /\b(?:flagged for possible cybersecurity risk|cybersecurity risk|content_filter|content policy|usage policy|safety policy|safety filter|policy violation|refused due to (?:safety|policy)|blocked by content filter)\b/i;

const DEFAULT_MODEL_ROUTING = {
  version: 1,
  providers: {
    "openai-codex": {
      label: "OpenAI Codex",
      prefer: "gpt-6.2-* over older 6.1/6/5.6 variants",
      tiers: [
        {
          tier: "core",
          role: "worker",
          model: "gpt-6.2-sol",
          thinking: "medium",
          use: "Default coding workhorse: core modules, parsing, unsafe/FFI, concurrency, edge-case-heavy refactors",
        },
        {
          tier: "routine",
          role: "worker",
          model: "gpt-6.2-sol",
          thinking: "low",
          use: "Well-specified routine modules, tests, and boilerplate with explicit acceptance criteria",
        },
        {
          tier: "explore",
          role: "explorer",
          model: "gpt-6.2-sol",
          thinking: "low",
          use: "Read-only codebase recon, symbol/call-graph tracing, fast lookups",
        },
        {
          tier: "mechanical",
          role: "awaiter",
          model: "gpt-6-luna",
          thinking: "low",
          use: "Non-code/mechanical tasks ONLY (awaiter, build watch, log triage, tiny glue); never for core code even at high thinking",
        },
        {
          tier: "frontier",
          role: "worker",
          model: "gpt-6.2-astra",
          thinking: "medium",
          use: "Hardest open-ended problems ONLY (GPU kernels, tough algorithmic or proof bugs); not standard modules",
        },
      ],
      avoid: ["gpt-6.1-terra", "gpt-5.6-*", "gpt-6-sol", "gpt-6-astra", "gpt-6.1-sol"],
    },
    anthropic: {
      label: "Anthropic",
      prefer: "claude-*-5-5 and claude-fable-5-2 over older 4-*/5 variants",
      tiers: [
        {
          tier: "core",
          role: "worker",
          model: "claude-opus-5-5",
          thinking: "medium",
          use: "Core/complex implementation, architecture, and high-stakes review",
        },
        {
          tier: "routine",
          role: "worker",
          model: "claude-sonnet-5-5",
          thinking: "medium",
          use: "Standard implementation modules (or thinking low for well-specified routine work)",
        },
        {
          tier: "explore",
          role: "explorer",
          model: "claude-sonnet-5-5",
          thinking: "low",
          use: "Read-only codebase recon and well-specified lookups",
        },
        {
          tier: "mechanical",
          role: "awaiter",
          model: "claude-haiku-5-5",
          thinking: "low",
          use: "Non-code/mechanical tasks (awaiter, polling, log triage)",
        },
        {
          tier: "frontier",
          role: "worker",
          model: "claude-fable-5-2",
          thinking: "medium",
          use: "Hardest open-ended frontier problems (medium/high); not routine modules",
        },
      ],
      avoid: [
        "claude-opus-4-*",
        "claude-opus-5",
        "claude-sonnet-4-6",
        "claude-sonnet-5",
        "claude-haiku-4-*",
        "claude-fable-5",
        "claude-fable-5-1",
      ],
    },
  },
  roles: {
    explorer: { defaultThinking: "low", tools: ["read", "grep", "find", "ls"] },
    awaiter: { defaultThinking: "low", tools: ["read", "bash"] },
    worker: { defaultThinking: "medium", tools: ["read", "bash", "edit", "write", "grep", "find", "ls"] },
  },
};

function matchesWildcardPattern(value, pattern) {
  if (pattern.endsWith("*")) {
    return value.startsWith(pattern.slice(0, -1));
  }
  return value === pattern;
}

function parseModelRoutingJson(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return DEFAULT_MODEL_ROUTING;
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return DEFAULT_MODEL_ROUTING;
  }
  if (!parsed || typeof parsed !== "object" || !parsed.providers || typeof parsed.providers !== "object") {
    return DEFAULT_MODEL_ROUTING;
  }
  return parsed;
}

function classifyModelForProvider(routing, provider, modelId) {
  const spec = routing.providers[provider];
  if (!spec) return [];
  const tags = [];
  for (const entry of spec.tiers) {
    if (entry.model === modelId) {
      tags.push(`${entry.tier}:${entry.thinking}`);
    }
  }
  if (tags.length > 0) return tags;
  for (const pattern of spec.avoid) {
    if (matchesWildcardPattern(modelId, pattern)) {
      return ["avoid"];
    }
  }
  return [];
}

function parseModelsSubcommand(rest) {
  let json = false;
  let filter;
  for (const arg of rest) {
    if (arg === "--help" || arg === "-h") return { action: "help" };
    if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("-")) {
      return { action: "error", message: `Unknown option for "pi subagent models": ${arg}` };
    } else if (filter === undefined) {
      filter = arg;
    } else {
      return { action: "error", message: `Unexpected extra argument for "pi subagent models": ${arg}` };
    }
  }
  return { action: "models", filter, json };
}

function parseBoundedInt(raw, min, max) {
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  if (n < min || n > max) return undefined;
  return n;
}

function parsePositiveFloat(raw, min, max) {
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return undefined;
  const n = Number(raw);
  if (n < min || n > max) return undefined;
  return n;
}

function takeFlagValue(rest, index, flagName) {
  if (index + 1 >= rest.length) {
    return { error: `${flagName} requires a value` };
  }
  return { value: rest[index + 1], nextIndex: index + 1 };
}

function parseCommonRouteFlag(rest, i, opts) {
  const arg = rest[i];
  if (arg === "--json") {
    opts.json = true;
    return { handled: true, nextIndex: i };
  }
  if (arg === "--explore") {
    opts.explore = true;
    return { handled: true, nextIndex: i };
  }
  if (arg === "--allow-avoid") {
    opts.allowAvoid = true;
    return { handled: true, nextIndex: i };
  }
  if (arg === "--skip-recon") {
    opts.skipRecon = true;
    return { handled: true, nextIndex: i };
  }
  if (arg === "--provider") {
    const taken = takeFlagValue(rest, i, arg);
    if (taken.error) return { error: taken.error };
    opts.provider = taken.value;
    return { handled: true, nextIndex: taken.nextIndex };
  }
  if (arg === "--thinking" || arg === "-t") {
    const taken = takeFlagValue(rest, i, arg);
    if (taken.error) return { error: taken.error };
    if (!THINKING_LEVELS.has(taken.value)) {
      return { error: `Invalid --thinking "${taken.value}". Valid: off, minimal, low, medium, high, xhigh, max` };
    }
    opts.thinking = taken.value;
    return { handled: true, nextIndex: taken.nextIndex };
  }
  if (arg === "--role" || arg === "-r") {
    const taken = takeFlagValue(rest, i, arg);
    if (taken.error) return { error: taken.error };
    if (!SAFE_ROLE_RE.test(taken.value)) {
      return { error: `Invalid --role "${taken.value}"` };
    }
    opts.role = taken.value;
    return { handled: true, nextIndex: taken.nextIndex };
  }
  if (arg === "--cwd") {
    const taken = takeFlagValue(rest, i, arg);
    if (taken.error) return { error: taken.error };
    opts.cwd = taken.value;
    return { handled: true, nextIndex: taken.nextIndex };
  }
  if (arg === "--verify-cmd") {
    const taken = takeFlagValue(rest, i, arg);
    if (taken.error) return { error: taken.error };
    if (!taken.value.trim()) {
      return { error: "Invalid --verify-cmd: must not be empty" };
    }
    opts.verifyCmd = taken.value;
    return { handled: true, nextIndex: taken.nextIndex };
  }
  if (arg === "--budget-usd") {
    const taken = takeFlagValue(rest, i, arg);
    if (taken.error) return { error: taken.error };
    const parsed = parsePositiveFloat(taken.value, MIN_BUDGET_USD, MAX_BUDGET_USD);
    if (parsed === undefined) {
      return { error: `Invalid --budget-usd "${taken.value}" (must be ${MIN_BUDGET_USD}..${MAX_BUDGET_USD})` };
    }
    opts.budgetUsd = parsed;
    return { handled: true, nextIndex: taken.nextIndex };
  }
  if (arg === "--max-wall-ms") {
    const taken = takeFlagValue(rest, i, arg);
    if (taken.error) return { error: taken.error };
    const parsed = parseBoundedInt(taken.value, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    if (parsed === undefined) {
      return { error: `Invalid --max-wall-ms "${taken.value}" (must be ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS})` };
    }
    opts.maxWallMs = parsed;
    return { handled: true, nextIndex: taken.nextIndex };
  }
  if (arg === "--instruction-file") {
    const taken = takeFlagValue(rest, i, arg);
    if (taken.error) return { error: taken.error };
    opts.instructionFile = taken.value;
    return { handled: true, nextIndex: taken.nextIndex };
  }
  return { handled: false };
}

function validateInstructionInput(positional, instructionFile) {
  const instruction = positional.join(" ").trim();
  if (!instruction && !instructionFile) {
    return { error: "Missing task instruction (pass a prompt string or --instruction-file <path|->)." };
  }
  if (instruction && instructionFile) {
    return { error: "Pass either a positional instruction or --instruction-file, not both." };
  }
  return { instruction };
}

function parseRunSubcommand(rest) {
  const opts = {
    model: undefined,
    provider: undefined,
    thinking: undefined,
    role: undefined,
    cwd: undefined,
    worktreeRoot: undefined,
    parentRef: undefined,
    retainWorktree: false,
    noCommit: false,
    allowWrite: [],
    denyCommands: [],
    sessionFile: undefined,
    id: undefined,
    timeoutMs: undefined,
    maxTurns: undefined,
    maxErrorStreak: undefined,
    instructionFile: undefined,
    verifyCmd: undefined,
    budgetUsd: undefined,
    maxWallMs: undefined,
    explore: false,
    allowAvoid: false,
    skipRecon: false,
    fallbackOnAbstain: false,
    json: false,
    streamJson: false,
    rpc: false,
    persistent: false,
    quiet: false,
  };
  const positional = [];

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--") {
      for (let j = i + 1; j < rest.length; j++) positional.push(rest[j]);
      break;
    }
    if (arg === "--help" || arg === "-h") return { action: "help" };
    if (arg === "--retain-worktree") {
      opts.retainWorktree = true;
      continue;
    }
    if (arg === "--no-commit") {
      opts.noCommit = true;
      continue;
    }
    if (arg === "--rpc") {
      opts.rpc = true;
      continue;
    }
    if (arg === "--persistent") {
      opts.rpc = true;
      opts.persistent = true;
      continue;
    }
    if (arg === "--stream-json") {
      opts.streamJson = true;
      continue;
    }
    if (arg === "--quiet" || arg === "-q") {
      opts.quiet = true;
      continue;
    }
    if (arg === "--allow-write") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      const trimmed = taken.value.trim();
      if (!trimmed) {
        return { action: "error", message: "Invalid --allow-write: must not be empty" };
      }
      opts.allowWrite.push(trimmed);
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--deny-cmd") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      const trimmed = taken.value.trim();
      if (!trimmed) {
        return { action: "error", message: "Invalid --deny-cmd: must not be empty" };
      }
      opts.denyCommands.push(trimmed);
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--session") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      const trimmed = taken.value.trim();
      if (!trimmed) {
        return { action: "error", message: "Invalid --session: must not be empty" };
      }
      opts.sessionFile = trimmed;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--fallback-on-abstain") {
      opts.fallbackOnAbstain = true;
      continue;
    }
    if (arg === "-e" || arg === "--extension" || arg === "--no-extensions" || arg === "-ne") {
      return { action: "error", message: `Flag ${arg} is forbidden: subagents always enforce guardian isolation` };
    }
    const common = parseCommonRouteFlag(rest, i, opts);
    if (common.error) return { action: "error", message: common.error };
    if (common.handled) {
      i = common.nextIndex;
      continue;
    }
    if (arg === "--model" || arg === "-m") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      if (!taken.value.trim()) {
        return { action: "error", message: 'Invalid --model: must not be empty. Pass a model ID or "auto".' };
      }
      opts.model = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--worktree-root") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      opts.worktreeRoot = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--host") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      if (!SAFE_SSH_HOST_RE.test(taken.value.trim())) {
        return { action: "error", message: `Invalid --host "${taken.value}"` };
      }
      opts.host = taken.value.trim();
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--remote-cwd") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      if (!taken.value.trim()) {
        return { action: "error", message: "Invalid --remote-cwd: must not be empty" };
      }
      opts.remoteCwd = taken.value.trim();
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--sync-head") {
      opts.syncHead = true;
      continue;
    }
    if (arg === "--sync-dirty") {
      opts.syncDirty = true;
      continue;
    }
    if (arg === "--parent-ref") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      if (!taken.value || taken.value.startsWith("-")) {
        return { action: "error", message: `Invalid --parent-ref "${taken.value}"` };
      }
      opts.parentRef = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--id") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      if (!SAFE_ID_RE.test(taken.value)) {
        return { action: "error", message: `Invalid --id "${taken.value}"` };
      }
      opts.id = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--timeout-ms") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      const parsed = parseBoundedInt(taken.value, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
      if (parsed === undefined) {
        return { action: "error", message: `Invalid --timeout-ms "${taken.value}" (must be ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS})` };
      }
      opts.timeoutMs = parsed;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--max-turns") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      const parsed = parseBoundedInt(taken.value, MIN_MAX_TURNS, MAX_MAX_TURNS);
      if (parsed === undefined) {
        return { action: "error", message: `Invalid --max-turns "${taken.value}" (must be ${MIN_MAX_TURNS}..${MAX_MAX_TURNS})` };
      }
      opts.maxTurns = parsed;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--max-error-streak") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      const parsed = parseBoundedInt(taken.value, MIN_ERROR_STREAK, MAX_ERROR_STREAK);
      if (parsed === undefined) {
        return { action: "error", message: `Invalid --max-error-streak "${taken.value}" (must be ${MIN_ERROR_STREAK}..${MAX_ERROR_STREAK})` };
      }
      opts.maxErrorStreak = parsed;
      i = taken.nextIndex;
      continue;
    }
    if (arg.startsWith("-")) {
      return { action: "error", message: `Unknown option for "pi subagent run": ${arg}` };
    }
    positional.push(arg);
  }

  if (opts.json && opts.streamJson) {
    return { action: "error", message: "Pass either --json or --stream-json, not both." };
  }
  if (!opts.model) {
    opts.model = "auto";
  }
  const checked = validateInstructionInput(positional, opts.instructionFile);
  if (checked.error) return { action: "error", message: checked.error };

  return { action: "run", opts, instruction: checked.instruction };
}

function parseRouteSubcommand(rest) {
  const opts = {
    provider: undefined,
    thinking: undefined,
    role: undefined,
    cwd: undefined,
    verifyCmd: undefined,
    budgetUsd: undefined,
    maxWallMs: undefined,
    explore: false,
    allowAvoid: false,
    skipRecon: false,
    explain: false,
    instructionFile: undefined,
    json: false,
  };
  const positional = [];

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--") {
      for (let j = i + 1; j < rest.length; j++) positional.push(rest[j]);
      break;
    }
    if (arg === "--help" || arg === "-h") return { action: "help" };
    if (arg === "--explain") {
      opts.explain = true;
      continue;
    }
    const common = parseCommonRouteFlag(rest, i, opts);
    if (common.error) return { action: "error", message: common.error };
    if (common.handled) {
      i = common.nextIndex;
      continue;
    }
    if (arg.startsWith("-")) {
      return { action: "error", message: `Unknown option for "pi subagent route": ${arg}` };
    }
    positional.push(arg);
  }

  const checked = validateInstructionInput(positional, opts.instructionFile);
  if (checked.error) return { action: "error", message: checked.error };

  return { action: "route", opts, instruction: checked.instruction };
}

function parseCalibrateSubcommand(rest) {
  const opts = {
    efforts: ["low", "medium", "high"],
    maxProbes: 12,
    budgetUsd: 3.0,
    timeoutMs: DEFAULT_CALIBRATE_TIMEOUT_MS,
    exportPr: false,
    refit: false,
    json: false,
  };
  let targetRaw;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--help" || arg === "-h") return { action: "help" };
    if (arg === "--export-pr") {
      opts.exportPr = true;
      continue;
    }
    if (arg === "--refit") {
      opts.refit = true;
      continue;
    }
    if (arg === "--json") {
      opts.json = true;
      continue;
    }
    if (arg === "--efforts") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      const list = taken.value.split(",").map((s) => s.trim()).filter(Boolean);
      if (list.length === 0 || list.some((e) => !THINKING_LEVELS.has(e))) {
        return { action: "error", message: `Invalid --efforts "${taken.value}". Expected comma-separated thinking levels.` };
      }
      opts.efforts = list;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--max-probes") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      const parsed = parseBoundedInt(taken.value, MIN_PROBES, MAX_PROBES);
      if (parsed === undefined) {
        return { action: "error", message: `Invalid --max-probes "${taken.value}" (must be ${MIN_PROBES}..${MAX_PROBES})` };
      }
      opts.maxProbes = parsed;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--budget-usd") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      const parsed = parsePositiveFloat(taken.value, MIN_BUDGET_USD, MAX_BUDGET_USD);
      if (parsed === undefined) {
        return { action: "error", message: `Invalid --budget-usd "${taken.value}" (must be ${MIN_BUDGET_USD}..${MAX_BUDGET_USD})` };
      }
      opts.budgetUsd = parsed;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--timeout-ms") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      const parsed = parseBoundedInt(taken.value, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
      if (parsed === undefined) {
        return { action: "error", message: `Invalid --timeout-ms "${taken.value}" (must be ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS})` };
      }
      opts.timeoutMs = parsed;
      i = taken.nextIndex;
      continue;
    }
    if (arg.startsWith("-")) {
      return { action: "error", message: `Unknown option for "pi subagent calibrate": ${arg}` };
    }
    if (targetRaw === undefined) {
      targetRaw = arg;
    } else {
      return { action: "error", message: `Unexpected extra argument for "pi subagent calibrate": ${arg}` };
    }
  }

  if (opts.refit) {
    return {
      action: "calibrate",
      target: null,
      opts,
    };
  }
  if (!targetRaw) {
    return { action: "error", message: "Missing target <provider/model> for calibrate (or pass --refit)." };
  }
  const slashIdx = targetRaw.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= targetRaw.length - 1 || /\s/.test(targetRaw)) {
    return { action: "error", message: `Invalid calibrate target "${targetRaw}". Expected <provider/model>.` };
  }

  return {
    action: "calibrate",
    target: { provider: targetRaw.slice(0, slashIdx), model: targetRaw.slice(slashIdx + 1) },
    opts,
  };
}

function parseDoctorSubcommand(rest) {
  const opts = { prune: false, resetAuth: false, json: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--help" || arg === "-h") return { action: "help" };
    if (arg === "--prune") {
      opts.prune = true;
      continue;
    }
    if (arg === "--reset-auth") {
      opts.resetAuth = true;
      continue;
    }
    if (arg === "--json") {
      opts.json = true;
      continue;
    }
    return { action: "error", message: `Unknown option for "pi subagent doctor": ${arg}` };
  }
  return { action: "doctor", opts };
}

function parseWatchSubcommand(rest) {
  const opts = {
    ids: [],
    mode: "all",
    boardId: undefined,
    boardOffset: undefined,
    self: undefined,
    mentions: [],
    cursor: undefined,
    noCursor: false,
    includeAll: true,
    includeStatus: false,
    wakeOnWorkerProgress: false,
    stream: false,
    coalesceMs: 3500,
    sessionId: undefined,
    sinceMs: undefined,
    fleetHome: undefined,
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--help" || arg === "-h") return { action: "help" };
    if (arg === "--ids") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      const parts = taken.value.split(",").map((s) => s.trim()).filter(Boolean);
      for (const id of parts) {
        if (!SAFE_ID_RE.test(id)) return { action: "error", message: `Invalid agent ID "${id}" in --ids` };
        if (!opts.ids.includes(id)) opts.ids.push(id);
      }
      if (parts.length === 0) return { action: "error", message: 'Invalid --ids "" (expected comma-separated agent IDs)' };
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--mode") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      if (taken.value !== "any" && taken.value !== "all") {
        return { action: "error", message: `Invalid --mode "${taken.value}" (expected "any" or "all")` };
      }
      opts.mode = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--board") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      if (!SAFE_ID_RE.test(taken.value)) return { action: "error", message: `Invalid --board "${taken.value}"` };
      opts.boardId = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--board-offset") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      if (taken.value.toLowerCase() === "eof") {
        opts.boardOffset = "eof";
      } else {
        const parsed = parseBoundedInt(taken.value, 0, Number.MAX_SAFE_INTEGER);
        if (parsed === undefined) return { action: "error", message: `Invalid --board-offset "${taken.value}"` };
        opts.boardOffset = parsed;
      }
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--self") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      if (!SAFE_ID_RE.test(taken.value)) return { action: "error", message: `Invalid --self "${taken.value}"` };
      opts.self = taken.value.toLowerCase();
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--mention") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      const parts = taken.value.split(",").map((s) => s.trim().replace(/^@/, "")).filter(Boolean);
      for (const h of parts) {
        if (!SAFE_ID_RE.test(h)) return { action: "error", message: `Invalid handle "${h}" in --mention` };
        const low = h.toLowerCase();
        if (!opts.mentions.includes(low)) opts.mentions.push(low);
      }
      if (parts.length === 0) return { action: "error", message: 'Invalid --mention "" (expected comma-separated handles)' };
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--cursor") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      if (!SAFE_ID_RE.test(taken.value)) return { action: "error", message: `Invalid --cursor "${taken.value}"` };
      opts.cursor = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--no-cursor") {
      opts.noCursor = true;
      continue;
    }
    if (arg === "--no-all") {
      opts.includeAll = false;
      continue;
    }
    if (arg === "--include-status") {
      opts.includeStatus = true;
      continue;
    }
    if (arg === "--wake-on-worker-progress") {
      opts.wakeOnWorkerProgress = true;
      continue;
    }
    if (arg === "--stream") {
      opts.stream = true;
      continue;
    }
    if (arg === "--once") {
      opts.stream = false;
      continue;
    }
    if (arg === "--coalesce-ms") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      const parsed = parseBoundedInt(taken.value, 0, 30_000);
      if (parsed === undefined) return { action: "error", message: `Invalid --coalesce-ms "${taken.value}" (must be 0..30000)` };
      opts.coalesceMs = parsed;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--session-id") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      if (!SAFE_ID_RE.test(taken.value)) return { action: "error", message: `Invalid --session-id "${taken.value}"` };
      opts.sessionId = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--since-ms") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      const parsed = parseBoundedInt(taken.value, 0, Number.MAX_SAFE_INTEGER);
      if (parsed === undefined) return { action: "error", message: `Invalid --since-ms "${taken.value}"` };
      opts.sinceMs = parsed;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--fleet-home") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      if (!taken.value.trim()) return { action: "error", message: 'Invalid --fleet-home ""' };
      opts.fleetHome = taken.value;
      i = taken.nextIndex;
      continue;
    }
    return { action: "error", message: `Unknown option for "pi subagent watch": ${arg}` };
  }
  return { action: "watch", opts };
}

function evaluateWatchCompletion(targetIds, settledIds, mode) {
  const settledSet = new Set(settledIds);
  const settled = [];
  const pending = [];
  for (let i = 0; i < targetIds.length; i++) {
    const id = targetIds[i];
    if (settledSet.has(id)) settled.push(id);
    else pending.push(id);
  }
  if (targetIds.length === 0) return { done: true, settled, pending };
  const done = mode === "all" ? pending.length === 0 : settled.length > 0;
  return { done, settled, pending };
}

function parseSubagentCliArgs(args) {
  if (args.length === 0) return { action: "help" };
  const cmd = args[0];
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return { action: "help" };
  if (cmd === "models") return parseModelsSubcommand(args.slice(1));
  if (cmd === "run") return parseRunSubcommand(args.slice(1));
  if (cmd === "route") return parseRouteSubcommand(args.slice(1));
  if (cmd === "calibrate") return parseCalibrateSubcommand(args.slice(1));
  if (cmd === "doctor") return parseDoctorSubcommand(args.slice(1));
  if (cmd === "watch") return parseWatchSubcommand(args.slice(1));
  if (cmd === "mcp") return { action: "mcp" };
  return { action: "error", message: `Unknown subagent command "${cmd}". Expected: run, route, calibrate, models, doctor, watch, mcp, or --help.` };
}

function resolveSubagentCliModelAndThinking(input) {
  let rawModel = input.model.trim();
  let provider = input.provider ? input.provider.trim() : undefined;
  let thinking = input.thinking;

  // Support Pi's native `<model>:<thinking>` shorthand (e.g. gpt-6.2-sol:low).
  const colonIdx = rawModel.lastIndexOf(":");
  if (colonIdx > 0) {
    const suffix = rawModel.slice(colonIdx + 1);
    if (THINKING_LEVELS.has(suffix)) {
      if (thinking && thinking !== suffix) {
        return { error: `Conflicting thinking levels: --thinking ${thinking} vs model suffix :${suffix}` };
      }
      thinking = suffix;
      rawModel = rawModel.slice(0, colonIdx);
    }
  }

  // Split explicit `provider/model` prefix when present.
  const slashIdx = rawModel.indexOf("/");
  if (slashIdx > 0 && slashIdx < rawModel.length - 1) {
    const inlineProvider = rawModel.slice(0, slashIdx);
    const inlineModel = rawModel.slice(slashIdx + 1);
    if (provider && provider !== inlineProvider) {
      return { error: `Conflicting providers: --provider ${provider} vs ${inlineProvider}/` };
    }
    provider = inlineProvider;
    rawModel = inlineModel;
  }

  if (!provider && input.defaultProvider) {
    provider = input.defaultProvider;
  }
  if (!thinking && input.roleThinking && THINKING_LEVELS.has(input.roleThinking)) {
    thinking = input.roleThinking;
  }

  return { provider, model: rawModel, thinking };
}

const MAX_ARGV_INSTRUCTION_BYTES = 16_384;
const MAX_PARTIAL_STREAM_CHARS = 131_072;

function shouldPassInstructionViaStdin(instruction) {
  return Buffer.byteLength(instruction, "utf8") > MAX_ARGV_INSTRUCTION_BYTES || /^\s*@/.test(instruction);
}

function buildCliSubagentChildArgv(input) {
  const isRpc = Boolean(input.rpc);
  const argv = [
    ...(isRpc ? ["--mode", "rpc"] : ["-p", "--mode", "json"]),
    ...(input.sessionFile ? ["--session", input.sessionFile] : ["--no-session"]),
    "--no-context-files",
    "--no-extensions",
    "--extension", input.guardianPath,
  ];
  if (Array.isArray(input.extraExtensions)) {
    for (const ext of input.extraExtensions) {
      if (typeof ext === "string" && ext.length > 0) {
        argv.push("--extension", ext);
      }
    }
  }
  argv.push("--no-mcp");
  if (input.provider) argv.push("--provider", input.provider);
  argv.push("--model", input.model);
  if (input.thinking) argv.push("--thinking", input.thinking);
  if (!isRpc && !input.stdinInstruction) {
    argv.push("--", input.instruction);
  }
  return argv;
}

function extractSubagentJsonlSummary(jsonlText) {
  let turns = 0;
  let toolCalls = 0;
  let costUsd = 0;
  let result = "";
  let partialResult = false;
  let streamChars = 0;
  let activeStreamChars = 0;
  let activeStreamChunks = [];
  let stopReason;
  let errorMessage;

  const lines = jsonlText ? jsonlText.split(/\r?\n/) : [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "tool_execution_start") {
      toolCalls += 1;
      continue;
    }
    if (ev.type === "message_update" && ev.assistantMessageEvent && typeof ev.assistantMessageEvent === "object") {
      const ae = ev.assistantMessageEvent;
      if (typeof ae.delta === "string" && ae.delta.length > 0) {
        streamChars += ae.delta.length;
        if (ae.type === "text_delta" && activeStreamChars < MAX_PARTIAL_STREAM_CHARS) {
          const room = MAX_PARTIAL_STREAM_CHARS - activeStreamChars;
          const piece = ae.delta.length <= room ? ae.delta : ae.delta.slice(0, room);
          activeStreamChunks.push(piece);
          activeStreamChars += piece.length;
        }
      }
      continue;
    }
    if (ev.type !== "message_end" || !ev.message || ev.message.role !== "assistant") continue;
    turns += 1;
    const msg = ev.message;
    if (typeof msg.stopReason === "string") stopReason = msg.stopReason;
    if (typeof msg.errorMessage === "string") errorMessage = msg.errorMessage;
    if (msg.usage && msg.usage.cost && typeof msg.usage.cost.total === "number") {
      costUsd += msg.usage.cost.total;
    }
    if (Array.isArray(msg.content)) {
      const texts = [];
      for (const block of msg.content) {
        if (block && block.type === "text" && typeof block.text === "string") {
          texts.push(block.text);
        }
      }
      if (texts.length > 0) {
        result = texts.join("\n");
        activeStreamChunks = [];
        activeStreamChars = 0;
      }
    }
  }

  if (!result && activeStreamChunks.length > 0) {
    result = activeStreamChunks.join("");
    partialResult = true;
  }

  return { turns, toolCalls, costUsd, result, partialResult, streamChars, stopReason, errorMessage };
}

function selectProvidersForFilter(routing, filter) {
  const names = Object.keys(routing.providers);
  if (!filter) return names;
  const needle = filter.toLowerCase();
  const matched = names.filter((name) => name.toLowerCase().includes(needle));
  return matched.length > 0 ? matched : names;
}

function formatModelRoutingFooter(routing, filter) {
  const providers = selectProvidersForFilter(routing, filter);
  const lines = ["", "Recommended task routing (pi-config; run `pi subagent models` for cost + tier details):"];
  for (const name of providers) {
    const spec = routing.providers[name];
    const summary = spec.tiers.map((t) => `${t.tier}=${t.model}:${t.thinking}`).join(", ");
    lines.push(`  ${name}: ${summary}`);
  }
  lines.push("  Subagent CLI: `pi subagent --help` (guarded roles, worktrees, and telemetry)");
  return `${lines.join("\n")}\n`;
}

function formatSubagentModelsTable(routing, modelsStore, filter) {
  const needle = filter ? filter.toLowerCase() : "";
  const lines = [];
  const storeProviders = Object.keys(modelsStore).sort();
  const rows = [];

  for (const prov of storeProviders) {
    const entry = modelsStore[prov];
    if (!entry || !Array.isArray(entry.models)) continue;
    for (const m of entry.models) {
      if (!m || typeof m.id !== "string") continue;
      const haystack = `${prov} ${m.id}`.toLowerCase();
      if (needle && !haystack.includes(needle)) continue;
      const tags = classifyModelForProvider(routing, prov, m.id);
      const ctx = typeof m.contextWindow === "number" ? `${Math.round(m.contextWindow / 1000)}K` : "?";
      const costIn = m.cost && typeof m.cost.input === "number" ? `$${m.cost.input}` : "?";
      const costOut = m.cost && typeof m.cost.output === "number" ? `$${m.cost.output}` : "?";
      const costCache = m.cost && typeof m.cost.cacheRead === "number" ? `$${m.cost.cacheRead}` : "?";
      rows.push({
        provider: prov,
        model: m.id,
        ctx,
        cost: `${costIn}/${costOut}/${costCache}`,
        tier: tags.length > 0 ? tags.join(", ") : "-",
      });
    }
  }

  if (rows.length > 0) {
    const headers = { provider: "provider", model: "model", ctx: "ctx", cost: "in/out/cacheR", tier: "recommended" };
    const widths = {
      provider: Math.max(headers.provider.length, ...rows.map((r) => r.provider.length)),
      model: Math.max(headers.model.length, ...rows.map((r) => r.model.length)),
      ctx: Math.max(headers.ctx.length, ...rows.map((r) => r.ctx.length)),
      cost: Math.max(headers.cost.length, ...rows.map((r) => r.cost.length)),
    };
    const fmt = (r) =>
      `${r.provider.padEnd(widths.provider)}  ${r.model.padEnd(widths.model)}  ${r.ctx.padEnd(widths.ctx)}  ${r.cost.padEnd(widths.cost)}  ${r.tier}`;
    lines.push(fmt(headers), ...rows.map(fmt));
  } else {
    lines.push("No matching models found in local models-store.json.");
  }

  lines.push("");
  lines.push("Task routing guide:");
  for (const prov of selectProvidersForFilter(routing, filter)) {
    const spec = routing.providers[prov];
    lines.push(`  [${prov}] Prefer ${spec.prefer}`);
    for (const t of spec.tiers) {
      lines.push(`    - ${t.tier.padEnd(10)} (${t.role.padEnd(8)}) -> ${t.model}:${t.thinking}  ${t.use}`);
    }
    if (spec.avoid.length > 0) {
      lines.push(`    - avoid: ${spec.avoid.join(", ")}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function formatSubagentHelp(routing) {
  const lines = [
    "pi subagent - Run isolated, guardian-enforced Pi subagents from the CLI",
    "",
    "Usage:",
    "  pi subagent run [options] [--] <instruction>          (defaults to --model auto)",
    "  pi subagent run [options] --instruction-file <path|->",
    "  pi subagent route [options] [--] <instruction>",
    "  pi subagent calibrate <provider/model> [--efforts low,medium,high] [--max-probes 12]",
    "  pi subagent calibrate --refit [--json]",
    "  pi subagent models [filter] [--json]",
    "  pi subagent doctor [--prune] [--reset-auth] [--json]",
    "  pi subagent watch [--ids a,b] [--mode any|all] [--board id]",
    "  pi subagent --help",
    "",
    "Run options:",
    "  -m, --model <id|auto>       Model ID (bare ID, provider/id, id:thinking, or auto; default: auto)",
    "      --provider <name>       Explicit provider override (default: settings.json defaultProvider)",
    "  -t, --thinking <level>      off | minimal | low | medium | high | xhigh | max",
    "  -r, --role <name>           explorer (read-only, low) | worker (edit/bash, medium) | awaiter (read/bash, low)",
    "      --cwd <dir>             Working directory (default: current directory)",
    "      --worktree-root <dir>   Create an ephemeral git worktree under <dir> (cleaned if committed/clean)",
    "      --parent-ref <ref>      Git ref to branch worktree from (default: HEAD)",
    "      --retain-worktree       Keep worktree after exit",
    "      --no-commit             Forbid git commit inside the subagent via guardian execpolicy",
    "      --allow-write <path>    Restrict edit/write tools to matching file, dir, or glob (repeatable)",
    "      --id <label>            Human-readable agent label",
    "      --timeout-ms <ms>       Hard timeout in milliseconds (1000..86400000)",
    "      --max-turns <n>         Live runaway turn cap (1..500)",
    "      --max-error-streak <n>  Live consecutive tool-error circuit breaker (1..50)",
    "      --verify-cmd <cmd>      Verification command (enables verified cascades and Stage-3 learning)",
    "      --budget-usd <usd>      Max cost USD (routing filter + live runtime kill switch, 0.001..1000)",
    "      --max-wall-ms <ms>      Maximum estimated wall time (1000..86400000)",
    "      --explore               Allow safe verifier-gated UCB trial of uncalibrated models",
    "      --allow-avoid           Include models listed under avoid in model-routing.json",
    "      --skip-recon            Skip Channel-4 recon-first check on ambiguous write briefs",
    "      --fallback-on-abstain   Run safest eligible arm instead of exiting 3 on abstain_or_split",
    "      --instruction-file <p>  Read brief from file path, or - for stdin",
    "      --json                  Emit structured JSON result + telemetry on stdout (live progress on stderr)",
    "      --stream-json           Stream live NDJSON progress events + final result on stdout",
    "  -q, --quiet                 Suppress live progress lines on stderr",
    "",
    "Model routing by task:",
  ];
  for (const [prov, spec] of Object.entries(routing.providers)) {
    lines.push(`  ${spec.label} (${prov}) - prefer ${spec.prefer}:`);
    for (const t of spec.tiers) {
      lines.push(`    ${t.tier.padEnd(10)} (${t.role.padEnd(8)})  ${t.model}:${t.thinking}  - ${t.use}`);
    }
  }
  lines.push("");
  lines.push("Examples:");
  lines.push('  pi subagent run --role worker --verify-cmd "npm test" --budget-usd 2.0 --max-turns 80 "Implement X"');
  lines.push('  pi subagent run --role explorer --max-turns 40 "Map all callers of parseArgs"');
  lines.push('  pi subagent route --role worker --verify-cmd "npm test" --explain "Refactor parser.ts"');
  lines.push('  pi subagent calibrate openrouter/new-model --efforts low,medium --max-probes 12');
  lines.push('  pi subagent run --role worker --model gpt-6.2-sol:medium --worktree-root ../wt "Implement X and run tests"');
  lines.push('  pi subagent run --role worker --model anthropic/claude-opus-5-5:medium "Review memory safety in src/"');
  return `${lines.join("\n")}\n`;
}

function isAuthErrorText(text) {
  return typeof text === "string" && AUTH_ERROR_RE.test(text);
}

function isPolicyRefusalText(text) {
  return typeof text === "string" && POLICY_REFUSAL_RE.test(text);
}

function parseAuthCheckJson(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return { status: "unknown" };
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { status: "unknown" };
  }
  if (!parsed || typeof parsed !== "object") return { status: "unknown" };
  const status =
    parsed.status === "ready" || parsed.status === "not_ready" || parsed.status === "invalid"
      ? parsed.status
      : "unknown";
  return {
    status,
    provider: typeof parsed.provider === "string" ? parsed.provider : undefined,
    authType: typeof parsed.authType === "string" ? parsed.authType : undefined,
    reason: typeof parsed.reason === "string" ? parsed.reason : undefined,
  };
}

function isProviderHealthFresh(entry, nowMs, readyTtlMs, failedTtlMs) {
  if (!entry || typeof entry !== "object" || typeof entry.checkedAt !== "number") return false;
  const ttl = entry.status === "ready" ? readyTtlMs : failedTtlMs;
  return nowMs - entry.checkedAt < ttl;
}

function evaluateLiveRunawayLimit(state, limits) {
  if (limits.budgetUsd !== undefined && state.costUsd >= limits.budgetUsd) {
    return {
      stop: true,
      status: "budget_exceeded",
      reason: `subagent spend $${state.costUsd.toFixed(4)} reached --budget-usd $${limits.budgetUsd}`,
    };
  }
  if (limits.maxTurns !== undefined && state.turns >= limits.maxTurns) {
    return {
      stop: true,
      status: "turn_limit",
      reason: `subagent reached --max-turns ${limits.maxTurns}`,
    };
  }
  if (limits.maxErrorStreak !== undefined && state.errorStreak >= limits.maxErrorStreak) {
    return {
      stop: true,
      status: "stalled",
      reason: `subagent hit ${state.errorStreak} consecutive tool errors (--max-error-streak ${limits.maxErrorStreak})`,
    };
  }
  return { stop: false };
}

function evaluateSubagentDeadline(elapsedMs, idleMs, opts) {
  const timeoutMs = opts ? opts.timeoutMs : undefined;
  const hasActivity = Boolean(opts && opts.hasActivity);
  const idleTimeoutMs = opts && opts.idleTimeoutMs !== undefined ? opts.idleTimeoutMs : DEFAULT_IDLE_TIMEOUT_MS;
  if (idleTimeoutMs > 0 && idleMs >= idleTimeoutMs) {
    return {
      stop: true,
      status: "stalled",
      reason: `subagent stalled with no activity for ${Math.round(idleMs)}ms (idle limit ${idleTimeoutMs}ms)`,
    };
  }
  if (timeoutMs !== undefined && elapsedMs >= timeoutMs) {
    const isActivelyProgressing = hasActivity && timeoutMs >= ACTIVE_GRACE_IDLE_MS && idleMs < ACTIVE_GRACE_IDLE_MS;
    if (!isActivelyProgressing) {
      return {
        stop: true,
        status: "timeout",
        reason: `subagent exceeded ${timeoutMs}ms timeout (elapsed ${Math.round(elapsedMs)}ms, idle ${Math.round(idleMs)}ms)`,
      };
    }
  }
  return { stop: false };
}

module.exports = {
  DEFAULT_MODEL_ROUTING,
  THINKING_LEVELS,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  DEFAULT_CALIBRATE_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  ACTIVE_GRACE_IDLE_MS,
  MIN_BUDGET_USD,
  MAX_BUDGET_USD,
  MIN_PROBES,
  MAX_PROBES,
  MIN_MAX_TURNS,
  MAX_MAX_TURNS,
  MIN_ERROR_STREAK,
  MAX_ERROR_STREAK,
  AUTH_READY_TTL_MS,
  AUTH_FAILED_TTL_MS,
  MAX_ARGV_INSTRUCTION_BYTES,
  MAX_PARTIAL_STREAM_CHARS,
  matchesWildcardPattern,
  parseModelRoutingJson,
  classifyModelForProvider,
  parseSubagentCliArgs,
  resolveSubagentCliModelAndThinking,
  shouldPassInstructionViaStdin,
  buildCliSubagentChildArgv,
  extractSubagentJsonlSummary,
  selectProvidersForFilter,
  formatModelRoutingFooter,
  formatSubagentModelsTable,
  formatSubagentHelp,
  isAuthErrorText,
  isPolicyRefusalText,
  parseAuthCheckJson,
  isProviderHealthFresh,
  evaluateLiveRunawayLimit,
  evaluateSubagentDeadline,
  evaluateWatchCompletion,
};
