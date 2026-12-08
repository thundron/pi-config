"use strict";

// Pure CLI argument parsing, validation, model/thinking resolution, JSONL
// telemetry extraction, and routing-table formatting for `pi subagent` and
// `pi --list-models` hints. Kept pure and dependency-free for 100% strict MC/DC.

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_ROLE_RE = /^[A-Za-z0-9_-]+$/;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 86_400_000;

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

function parsePositiveTimeout(raw) {
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  if (n < MIN_TIMEOUT_MS || n > MAX_TIMEOUT_MS) return undefined;
  return n;
}

function takeFlagValue(rest, index, flagName) {
  if (index + 1 >= rest.length) {
    return { error: `${flagName} requires a value` };
  }
  return { value: rest[index + 1], nextIndex: index + 1 };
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
    id: undefined,
    timeoutMs: undefined,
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
    if (arg === "--json") {
      opts.json = true;
      continue;
    }
    if (arg === "--retain-worktree") {
      opts.retainWorktree = true;
      continue;
    }
    if (arg === "-e" || arg === "--extension" || arg === "--no-extensions" || arg === "-ne") {
      return { action: "error", message: `Flag ${arg} is forbidden: subagents always enforce guardian isolation` };
    }
    if (arg === "--model" || arg === "-m") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      opts.model = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--provider") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      opts.provider = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--thinking" || arg === "-t") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      if (!THINKING_LEVELS.has(taken.value)) {
        return { action: "error", message: `Invalid --thinking "${taken.value}". Valid: off, minimal, low, medium, high, xhigh, max` };
      }
      opts.thinking = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--role" || arg === "-r") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      if (!SAFE_ROLE_RE.test(taken.value)) {
        return { action: "error", message: `Invalid --role "${taken.value}"` };
      }
      opts.role = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--cwd") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      opts.cwd = taken.value;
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
      const parsed = parsePositiveTimeout(taken.value);
      if (parsed === undefined) {
        return { action: "error", message: `Invalid --timeout-ms "${taken.value}" (must be ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS})` };
      }
      opts.timeoutMs = parsed;
      i = taken.nextIndex;
      continue;
    }
    if (arg === "--instruction-file") {
      const taken = takeFlagValue(rest, i, arg);
      if (taken.error) return { action: "error", message: taken.error };
      opts.instructionFile = taken.value;
      i = taken.nextIndex;
      continue;
    }
    if (arg.startsWith("-")) {
      return { action: "error", message: `Unknown option for "pi subagent run": ${arg}` };
    }
    positional.push(arg);
  }

  if (!opts.model || !opts.model.trim()) {
    return { action: "error", message: 'Missing required --model <id>. Run "pi subagent models" to inspect recommended models.' };
  }
  const instruction = positional.join(" ").trim();
  if (!instruction && !opts.instructionFile) {
    return { action: "error", message: "Missing task instruction (pass a prompt string or --instruction-file <path|->)." };
  }
  if (instruction && opts.instructionFile) {
    return { action: "error", message: "Pass either a positional instruction or --instruction-file, not both." };
  }

  return { action: "run", opts, instruction };
}

function parseSubagentCliArgs(args) {
  if (args.length === 0) return { action: "help" };
  const cmd = args[0];
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return { action: "help" };
  if (cmd === "models") return parseModelsSubcommand(args.slice(1));
  if (cmd === "run") return parseRunSubcommand(args.slice(1));
  return { action: "error", message: `Unknown subagent command "${cmd}". Expected: run, models, or --help.` };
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

function buildCliSubagentChildArgv(input) {
  const argv = [
    "-p",
    "--mode", "json",
    "--no-session",
    "--no-context-files",
    "--no-extensions",
    "--extension", input.guardianPath,
    "--no-mcp",
  ];
  if (input.provider) argv.push("--provider", input.provider);
  argv.push("--model", input.model);
  if (input.thinking) argv.push("--thinking", input.thinking);
  argv.push("--", input.instruction);
  return argv;
}

function extractSubagentJsonlSummary(jsonlText) {
  let turns = 0;
  let toolCalls = 0;
  let costUsd = 0;
  let result = "";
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
      if (texts.length > 0) result = texts.join("\n");
    }
  }

  return { turns, toolCalls, costUsd, result, stopReason, errorMessage };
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
    "  pi subagent run --model <id> [options] [--] <instruction>",
    "  pi subagent run --model <id> [options] --instruction-file <path|->",
    "  pi subagent models [filter] [--json]",
    "  pi subagent --help",
    "",
    "Run options:",
    "  -m, --model <id>            Required. Model ID (bare ID, provider/id, or id:thinking)",
    "      --provider <name>       Explicit provider override (default: settings.json defaultProvider)",
    "  -t, --thinking <level>      off | minimal | low | medium | high | xhigh | max",
    "  -r, --role <name>           explorer (read-only, low) | worker (edit/bash, medium) | awaiter (read/bash, low)",
    "      --cwd <dir>             Working directory (default: current directory)",
    "      --worktree-root <dir>   Create an ephemeral git worktree under <dir> (cleaned if committed/clean)",
    "      --parent-ref <ref>      Git ref to branch worktree from (default: HEAD)",
    "      --retain-worktree       Keep worktree after exit",
    "      --id <label>            Human-readable agent label",
    "      --timeout-ms <ms>       Hard timeout in milliseconds (1000..86400000)",
    "      --instruction-file <p>  Read brief from file path, or - for stdin",
    "      --json                  Emit structured JSON result + telemetry on stdout",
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
  lines.push('  pi subagent run --role explorer --model gpt-6.2-sol "Map all callers of parseArgs"');
  lines.push('  pi subagent run --role worker --model gpt-6.2-sol:medium --worktree-root ../wt "Implement X and run tests"');
  lines.push('  pi subagent run --role worker --model anthropic/claude-opus-5-5:medium "Review memory safety in src/"');
  return `${lines.join("\n")}\n`;
}

module.exports = {
  DEFAULT_MODEL_ROUTING,
  THINKING_LEVELS,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  matchesWildcardPattern,
  parseModelRoutingJson,
  classifyModelForProvider,
  parseSubagentCliArgs,
  resolveSubagentCliModelAndThinking,
  buildCliSubagentChildArgv,
  extractSubagentJsonlSummary,
  selectProvidersForFilter,
  formatModelRoutingFooter,
  formatSubagentModelsTable,
  formatSubagentHelp,
};
