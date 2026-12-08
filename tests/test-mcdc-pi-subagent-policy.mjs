#!/usr/bin/env node
// Strict MC/DC test suite for bin/pi-subagent-policy.cjs.

import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const p = require("../bin/pi-subagent-policy.cjs");

// ── 1. matchesWildcardPattern & parseModelRoutingJson ────────────────────────

assert.equal(p.matchesWildcardPattern("gpt-5.6-sol", "gpt-5.6-*"), true);
assert.equal(p.matchesWildcardPattern("gpt-6.2-sol", "gpt-5.6-*"), false);
assert.equal(p.matchesWildcardPattern("gpt-6.1-terra", "gpt-6.1-terra"), true);
assert.equal(p.matchesWildcardPattern("gpt-6.2-sol", "gpt-6.1-terra"), false);

assert.equal(p.parseModelRoutingJson(null), p.DEFAULT_MODEL_ROUTING);
assert.equal(p.parseModelRoutingJson("   "), p.DEFAULT_MODEL_ROUTING);
assert.equal(p.parseModelRoutingJson("{bad"), p.DEFAULT_MODEL_ROUTING);
assert.equal(p.parseModelRoutingJson("null"), p.DEFAULT_MODEL_ROUTING);
assert.equal(p.parseModelRoutingJson("42"), p.DEFAULT_MODEL_ROUTING);
assert.equal(p.parseModelRoutingJson(JSON.stringify({})), p.DEFAULT_MODEL_ROUTING);
assert.equal(p.parseModelRoutingJson(JSON.stringify({ providers: "bad" })), p.DEFAULT_MODEL_ROUTING);
const customRouting = p.parseModelRoutingJson(JSON.stringify(p.DEFAULT_MODEL_ROUTING));
assert.equal(customRouting.version, 1);

// ── 2. classifyModelForProvider ──────────────────────────────────────────────

assert.deepEqual(p.classifyModelForProvider(p.DEFAULT_MODEL_ROUTING, "unknown", "x"), []);
assert.deepEqual(
	p.classifyModelForProvider(p.DEFAULT_MODEL_ROUTING, "openai-codex", "gpt-6.2-sol"),
	["core:medium", "routine:low", "explore:low"],
);
assert.deepEqual(p.classifyModelForProvider(p.DEFAULT_MODEL_ROUTING, "openai-codex", "gpt-5.6-luna"), ["avoid"]);
assert.deepEqual(p.classifyModelForProvider(p.DEFAULT_MODEL_ROUTING, "openai-codex", "gpt-99-new"), []);
assert.deepEqual(p.classifyModelForProvider(p.DEFAULT_MODEL_ROUTING, "anthropic", "claude-opus-5-5"), ["core:medium"]);
assert.deepEqual(p.classifyModelForProvider(p.DEFAULT_MODEL_ROUTING, "anthropic", "claude-opus-4-6"), ["avoid"]);
assert.deepEqual(
	p.classifyModelForProvider({ providers: { empty: { tiers: [], avoid: [] } } }, "empty", "any"),
	[],
);

// ── 3. parseSubagentCliArgs: top-level & models subcommand ───────────────────

assert.deepEqual(p.parseSubagentCliArgs([]), { action: "help" });
assert.deepEqual(p.parseSubagentCliArgs(["--help"]), { action: "help" });
assert.deepEqual(p.parseSubagentCliArgs(["-h"]), { action: "help" });
assert.deepEqual(p.parseSubagentCliArgs(["help"]), { action: "help" });
assert.equal(p.parseSubagentCliArgs(["bogus"]).action, "error");

assert.deepEqual(p.parseSubagentCliArgs(["models"]), { action: "models", filter: undefined, json: false });
assert.deepEqual(p.parseSubagentCliArgs(["models", "--help"]), { action: "help" });
assert.deepEqual(p.parseSubagentCliArgs(["models", "-h"]), { action: "help" });
assert.deepEqual(p.parseSubagentCliArgs(["models", "anthropic", "--json"]), { action: "models", filter: "anthropic", json: true });
assert.equal(p.parseSubagentCliArgs(["models", "--bad"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["models", "a", "b"]).action, "error");

// ── 4. parseSubagentCliArgs: run subcommand & all flag vectors ───────────────

assert.deepEqual(p.parseSubagentCliArgs(["run", "--help"]), { action: "help" });
assert.deepEqual(p.parseSubagentCliArgs(["run", "-h"]), { action: "help" });

// Forbidden extension flags
for (const flag of ["-e", "--extension", "--no-extensions", "-ne"]) {
	assert.equal(p.parseSubagentCliArgs(["run", flag, "x"]).action, "error");
}

// Missing values for every value-taking flag
for (const flag of [
	"--model", "-m", "--provider", "--thinking", "-t", "--role", "-r",
	"--cwd", "--worktree-root", "--parent-ref", "--id", "--timeout-ms", "--instruction-file",
]) {
	assert.equal(p.parseSubagentCliArgs(["run", flag]).action, "error");
}

// Validation errors
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--thinking", "turbo", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--role", "../evil", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--parent-ref", "", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--parent-ref", "--bad", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--id", "bad/id", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--timeout-ms", "abc", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--timeout-ms", "500", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--timeout-ms", "999999999", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--unknown", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "   ", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--instruction-file", "brief.md", "extra"]).action, "error");

// Valid run with all flags + `--` terminator
const fullRun = p.parseSubagentCliArgs([
	"run",
	"-m", "gpt-6.2-sol",
	"--provider", "openai-codex",
	"-t", "medium",
	"-r", "worker",
	"--cwd", ".",
	"--worktree-root", "../wt",
	"--parent-ref", "main",
	"--retain-worktree",
	"--id", "task-1",
	"--timeout-ms", "5000",
	"--json",
	"--",
	"-dash-prompt",
	"second",
]);
assert.equal(fullRun.action, "run");
assert.equal(fullRun.instruction, "-dash-prompt second");
assert.equal(fullRun.opts.retainWorktree, true);
assert.equal(fullRun.opts.json, true);
assert.equal(fullRun.opts.timeoutMs, 5000);
assert.equal(fullRun.opts.parentRef, "main");
assert.equal(fullRun.opts.id, "task-1");

// Valid run using --instruction-file and long flags
const fileRun = p.parseSubagentCliArgs([
	"run",
	"--model", "claude-opus-5-5",
	"--thinking", "high",
	"--role", "explorer",
	"--instruction-file", "brief.md",
]);
assert.equal(fileRun.action, "run");
assert.equal(fileRun.instruction, "");
assert.equal(fileRun.opts.instructionFile, "brief.md");

// Valid run with positional prompt without `--`
const posRun = p.parseSubagentCliArgs(["run", "-m", "gpt-6.2-sol", "do", "work"]);
assert.equal(posRun.action, "run");
assert.equal(posRun.instruction, "do work");

// ── 5. resolveSubagentCliModelAndThinking ────────────────────────────────────

assert.deepEqual(
	p.resolveSubagentCliModelAndThinking({ model: "gpt-6.2-sol", defaultProvider: "openai-codex", roleThinking: "low" }),
	{ provider: "openai-codex", model: "gpt-6.2-sol", thinking: "low" },
);
assert.deepEqual(
	p.resolveSubagentCliModelAndThinking({ model: "gpt-6.2-sol:high", provider: "openai-codex" }),
	{ provider: "openai-codex", model: "gpt-6.2-sol", thinking: "high" },
);
assert.deepEqual(
	p.resolveSubagentCliModelAndThinking({ model: "gpt-6.2-sol:high", thinking: "high" }),
	{ provider: undefined, model: "gpt-6.2-sol", thinking: "high" },
);
assert.ok(
	p.resolveSubagentCliModelAndThinking({ model: "gpt-6.2-sol:high", thinking: "low" }).error,
);
assert.deepEqual(
	p.resolveSubagentCliModelAndThinking({ model: "custom:not-a-level" }),
	{ provider: undefined, model: "custom:not-a-level", thinking: undefined },
);
assert.deepEqual(
	p.resolveSubagentCliModelAndThinking({ model: ":leading-colon" }),
	{ provider: undefined, model: ":leading-colon", thinking: undefined },
);
assert.deepEqual(
	p.resolveSubagentCliModelAndThinking({ model: "anthropic/claude-opus-5-5:medium" }),
	{ provider: "anthropic", model: "claude-opus-5-5", thinking: "medium" },
);
assert.deepEqual(
	p.resolveSubagentCliModelAndThinking({ model: "anthropic/claude-opus-5-5", provider: "anthropic", roleThinking: "invalid" }),
	{ provider: "anthropic", model: "claude-opus-5-5", thinking: undefined },
);
assert.ok(
	p.resolveSubagentCliModelAndThinking({ model: "anthropic/claude-opus-5-5", provider: "openai-codex" }).error,
);
assert.deepEqual(
	p.resolveSubagentCliModelAndThinking({ model: "trailing/" }),
	{ provider: undefined, model: "trailing/", thinking: undefined },
);
assert.deepEqual(
	p.resolveSubagentCliModelAndThinking({ model: "/leading" }),
	{ provider: undefined, model: "/leading", thinking: undefined },
);

// ── 6. buildCliSubagentChildArgv ─────────────────────────────────────────────

assert.deepEqual(
	p.buildCliSubagentChildArgv({
		instruction: "test",
		guardianPath: "/g.ts",
		model: "gpt-6.2-sol",
		provider: "openai-codex",
		thinking: "low",
	}),
	[
		"-p", "--mode", "json", "--no-session", "--no-context-files", "--no-extensions",
		"--extension", "/g.ts", "--no-mcp", "--provider", "openai-codex", "--model", "gpt-6.2-sol",
		"--thinking", "low", "--", "test",
	],
);
assert.deepEqual(
	p.buildCliSubagentChildArgv({
		instruction: "test",
		guardianPath: "/g.ts",
		model: "gpt-6.2-sol",
	}),
	[
		"-p", "--mode", "json", "--no-session", "--no-context-files", "--no-extensions",
		"--extension", "/g.ts", "--no-mcp", "--model", "gpt-6.2-sol", "--", "test",
	],
);

// ── 7. extractSubagentJsonlSummary ───────────────────────────────────────────

assert.deepEqual(p.extractSubagentJsonlSummary(""), {
	turns: 0,
	toolCalls: 0,
	costUsd: 0,
	result: "",
	stopReason: undefined,
	errorMessage: undefined,
});

const jsonl = [
	"",
	"{not-json",
	"null",
	"123",
	JSON.stringify({ type: "tool_execution_start" }),
	JSON.stringify({ type: "other" }),
	JSON.stringify({ type: "message_end" }),
	JSON.stringify({ type: "message_end", message: { role: "user", content: [] } }),
	JSON.stringify({
		type: "message_end",
		message: {
			role: "assistant",
			content: [],
		},
	}),
	JSON.stringify({
		type: "message_end",
		message: {
			role: "assistant",
			usage: {},
			content: [null, { type: "thinking", thinking: "hmm" }, { type: "text", text: 42 }],
		},
	}),
	JSON.stringify({
		type: "message_end",
		message: {
			role: "assistant",
			usage: { cost: { total: "bad" } },
			content: "not-array",
		},
	}),
	JSON.stringify({
		type: "message_end",
		message: {
			role: "assistant",
			stopReason: "stop",
			errorMessage: "warn",
			usage: { cost: { total: 0.125 } },
			content: [{ type: "text", text: "line 1" }, { type: "text", text: "line 2" }],
		},
	}),
].join("\n");

assert.deepEqual(p.extractSubagentJsonlSummary(jsonl), {
	turns: 4,
	toolCalls: 1,
	costUsd: 0.125,
	result: "line 1\nline 2",
	stopReason: "stop",
	errorMessage: "warn",
});

// ── 8. selectProvidersForFilter & formatters ─────────────────────────────────

assert.deepEqual(p.selectProvidersForFilter(p.DEFAULT_MODEL_ROUTING), ["openai-codex", "anthropic"]);
assert.deepEqual(p.selectProvidersForFilter(p.DEFAULT_MODEL_ROUTING, "anthro"), ["anthropic"]);
assert.deepEqual(p.selectProvidersForFilter(p.DEFAULT_MODEL_ROUTING, "nonexistent"), ["openai-codex", "anthropic"]);

const footer = p.formatModelRoutingFooter(p.DEFAULT_MODEL_ROUTING);
assert.match(footer, /openai-codex:/);
assert.match(footer, /anthropic:/);
assert.match(p.formatModelRoutingFooter({ providers: {} }), /Recommended task routing/);

const tableWithRows = p.formatSubagentModelsTable(
	{
		providers: {
			...p.DEFAULT_MODEL_ROUTING.providers,
			custom: { label: "Custom", prefer: "latest", tiers: [], avoid: [] },
		},
	},
	{
		badEntry: null,
		badModels: { models: "nope" },
		emptyList: { models: [] },
		"openai-codex": {
			models: [
				null,
				{ id: 123 },
				{ id: "gpt-6.2-sol", contextWindow: 500000, cost: { input: 2, output: 10, cacheRead: 0.1 } },
				{ id: "gpt-bad-cost", cost: { input: "x", output: "y", cacheRead: "z" } },
				{ id: "gpt-new-untagged" },
			],
		},
		anthropic: {
			models: [
				{ id: "claude-opus-5-5", contextWindow: 1000000, cost: { input: 4, output: 20, cacheRead: 0.2 } },
			],
		},
	},
);
assert.match(tableWithRows, /gpt-6\.2-sol/);
assert.match(tableWithRows, /core:medium/);
assert.match(tableWithRows, /claude-opus-5-5/);

const tableMatchingFilter = p.formatSubagentModelsTable(
	p.DEFAULT_MODEL_ROUTING,
	{
		"openai-codex": { models: [{ id: "gpt-6.2-sol", contextWindow: 500000, cost: { input: 2, output: 10, cacheRead: 0.1 } }] },
		anthropic: { models: [{ id: "claude-opus-5-5", contextWindow: 1000000, cost: { input: 4, output: 20, cacheRead: 0.2 } }] },
	},
	"anthropic",
);
assert.match(tableMatchingFilter, /claude-opus-5-5/);
assert.doesNotMatch(tableMatchingFilter, /gpt-6\.2-sol/);

const tableEmpty = p.formatSubagentModelsTable({ providers: {} }, {});
assert.match(tableEmpty, /No matching models found/);

const help = p.formatSubagentHelp(p.DEFAULT_MODEL_ROUTING);
assert.match(help, /pi subagent run/);
assert.match(help, /gpt-6\.2-sol:medium/);
assert.match(help, /claude-opus-5-5:medium/);
assert.match(p.formatSubagentHelp({ providers: {} }), /pi subagent run/);
assert.match(
	p.formatSubagentHelp({ providers: { bare: { label: "Bare", prefer: "latest", tiers: [], avoid: [] } } }),
	/Bare/,
);

console.log("✓ pi-subagent-policy MC/DC vectors passed");
