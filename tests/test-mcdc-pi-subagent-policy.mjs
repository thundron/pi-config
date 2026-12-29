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
	"--cwd", "--worktree-root", "--parent-ref", "--allow-write", "--id", "--timeout-ms", "--max-turns", "--max-error-streak", "--instruction-file",
	"--verify-cmd", "--budget-usd", "--max-wall-ms",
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
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--max-turns", "0", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--max-turns", String(p.MAX_MAX_TURNS + 1), "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--max-error-streak", "0", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--max-error-streak", "99", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--verify-cmd", "   ", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--budget-usd", "abc", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--budget-usd", "0", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--budget-usd", "5000", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--max-wall-ms", "500", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--allow-write", "   ", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--json", "--stream-json", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--unknown", "hi"]).action, "error");
// Omitting --model defaults to "auto"; blank --model still fails closed.
const autoDefaultRun = p.parseSubagentCliArgs(["run", "hi"]);
assert.equal(autoDefaultRun.action, "run");
assert.equal(autoDefaultRun.opts.model, "auto");
assert.equal(autoDefaultRun.instruction, "hi");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "   ", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--model", "gpt-6.2-sol", "--instruction-file", "brief.md", "extra"]).action, "error");

// Valid run with all flags + `--` terminator
const fullRun = p.parseSubagentCliArgs([
	"run",
	"-m", "auto",
	"--provider", "openai-codex",
	"-t", "medium",
	"-r", "worker",
	"--cwd", ".",
	"--worktree-root", "../wt",
	"--parent-ref", "main",
	"--retain-worktree",
	"--no-commit",
	"--allow-write", "src/body.rs",
	"--allow-write", "tests/",
	"--fallback-on-abstain",
	"--verify-cmd", "npm test",
	"--budget-usd", "1.5",
	"--max-wall-ms", "60000",
	"--explore",
	"--allow-avoid",
	"--skip-recon",
	"--id", "task-1",
	"--timeout-ms", "5000",
	"--max-turns", "25",
	"--max-error-streak", "4",
	"--quiet",
	"--json",
	"--",
	"-dash-prompt",
	"second",
]);
assert.equal(fullRun.action, "run");
assert.equal(fullRun.instruction, "-dash-prompt second");
assert.equal(fullRun.opts.retainWorktree, true);
assert.equal(fullRun.opts.noCommit, true);
assert.deepEqual(fullRun.opts.allowWrite, ["src/body.rs", "tests/"]);
assert.equal(fullRun.opts.fallbackOnAbstain, true);
assert.equal(fullRun.opts.verifyCmd, "npm test");
assert.equal(fullRun.opts.budgetUsd, 1.5);
assert.equal(fullRun.opts.maxWallMs, 60000);
assert.equal(fullRun.opts.explore, true);
assert.equal(fullRun.opts.allowAvoid, true);
assert.equal(fullRun.opts.skipRecon, true);
assert.equal(fullRun.opts.json, true);
assert.equal(fullRun.opts.streamJson, false);
assert.equal(fullRun.opts.quiet, true);
assert.equal(fullRun.opts.timeoutMs, 5000);
assert.equal(fullRun.opts.maxTurns, 25);
assert.equal(fullRun.opts.maxErrorStreak, 4);
assert.equal(fullRun.opts.parentRef, "main");
assert.equal(fullRun.opts.id, "task-1");

const streamRun = p.parseSubagentCliArgs(["run", "-q", "--stream-json", "stream task"]);
assert.equal(streamRun.action, "run");
assert.equal(streamRun.opts.streamJson, true);
assert.equal(streamRun.opts.json, false);
assert.equal(streamRun.opts.quiet, true);

// ── 4b. parseSubagentCliArgs: route & calibrate subcommands ──────────────────

assert.deepEqual(p.parseSubagentCliArgs(["route", "--help"]), { action: "help" });
assert.deepEqual(p.parseSubagentCliArgs(["route", "-h"]), { action: "help" });
assert.equal(p.parseSubagentCliArgs(["route"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["route", "--unknown", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["route", "--role", "../bad", "hi"]).action, "error");
const routeFull = p.parseSubagentCliArgs([
	"route",
	"--provider", "openai-codex",
	"--thinking", "low",
	"--role", "worker",
	"--cwd", ".",
	"--verify-cmd", "npm test",
	"--budget-usd", "2.0",
	"--max-wall-ms", "90000",
	"--explore",
	"--allow-avoid",
	"--skip-recon",
	"--explain",
	"--json",
	"--",
	"-dashed",
	"brief",
]);
assert.equal(routeFull.action, "route");
assert.equal(routeFull.instruction, "-dashed brief");
assert.equal(routeFull.opts.thinking, "low");
assert.equal(routeFull.opts.explain, true);
assert.equal(routeFull.opts.json, true);
assert.equal(p.parseSubagentCliArgs(["route", "-t", "bad", "inspect"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["route", "-t"]).action, "error");
const routePos = p.parseSubagentCliArgs(["route", "inspect", "foo.js"]);
assert.equal(routePos.action, "route");
assert.equal(routePos.instruction, "inspect foo.js");

assert.deepEqual(p.parseSubagentCliArgs(["calibrate", "--help"]), { action: "help" });
assert.deepEqual(p.parseSubagentCliArgs(["calibrate", "-h"]), { action: "help" });
assert.equal(p.parseSubagentCliArgs(["calibrate"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["calibrate", "--bad"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["calibrate", "a/b", "extra"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["calibrate", "noslash"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["calibrate", "/leading"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["calibrate", "trailing/"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["calibrate", "a/b c"]).action, "error");
for (const flag of ["--efforts", "--max-probes", "--budget-usd", "--timeout-ms"]) {
	assert.equal(p.parseSubagentCliArgs(["calibrate", flag]).action, "error");
}
assert.equal(p.parseSubagentCliArgs(["calibrate", "p/m", "--efforts", ","]).action, "error");
assert.equal(p.parseSubagentCliArgs(["calibrate", "p/m", "--efforts", "low,turbo"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["calibrate", "p/m", "--max-probes", "0"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["calibrate", "p/m", "--max-probes", "99"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["calibrate", "p/m", "--budget-usd", "0"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["calibrate", "p/m", "--timeout-ms", "10"]).action, "error");

const calFull = p.parseSubagentCliArgs([
	"calibrate",
	"openrouter/dark-horse-v1",
	"--efforts", "low,medium",
	"--max-probes", "10",
	"--budget-usd", "1.25",
	"--timeout-ms", "60000",
	"--export-pr",
	"--json",
]);
assert.equal(calFull.action, "calibrate");
assert.deepEqual(calFull.target, { provider: "openrouter", model: "dark-horse-v1" });
assert.deepEqual(calFull.opts, {
	efforts: ["low", "medium"],
	maxProbes: 10,
	budgetUsd: 1.25,
	timeoutMs: 60000,
	exportPr: true,
	refit: false,
	json: true,
});

const calRefit = p.parseSubagentCliArgs(["calibrate", "--refit", "--json"]);
assert.equal(calRefit.action, "calibrate");
assert.equal(calRefit.target, null);
assert.equal(calRefit.opts.refit, true);
assert.equal(calRefit.opts.json, true);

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

// Remote SSH run flags (--host, --remote-cwd, --sync-head, --sync-dirty)
assert.equal(p.parseSubagentCliArgs(["run", "--host"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--host", "-oBad=1", "task"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--remote-cwd"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--remote-cwd", "   ", "task"]).action, "error");
const remoteRun = p.parseSubagentCliArgs([
	"run",
	"--host", "annaclara",
	"--remote-cwd", "C:\\Users\\annac\\development\\Victory",
	"--sync-head",
	"--sync-dirty",
	"run remote gpu test",
]);
assert.equal(remoteRun.action, "run");
assert.equal(remoteRun.opts.host, "annaclara");
assert.equal(remoteRun.opts.remoteCwd, "C:\\Users\\annac\\development\\Victory");
assert.equal(remoteRun.opts.syncHead, true);
assert.equal(remoteRun.opts.syncDirty, true);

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
	partialResult: false,
	streamChars: 0,
	stopReason: undefined,
	errorMessage: undefined,
});

const jsonl = [
	"",
	"{not-json",
	"null",
	"123",
	JSON.stringify({ type: "tool_execution_start" }),
	JSON.stringify({ type: "message_update" }),
	JSON.stringify({ type: "message_update", assistantMessageEvent: "bad" }),
	JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: 123 } }),
	JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "" } }),
	JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "plan" } }),
	JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "draft" } }),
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
	partialResult: false,
	streamChars: 9,
	stopReason: "stop",
	errorMessage: "warn",
});

// Partial stream recovery when killed mid-turn before message_end (with MAX_PARTIAL_STREAM_CHARS cap)
const partialJsonl = [
	JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "part1-" } }),
	JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x".repeat(p.MAX_PARTIAL_STREAM_CHARS) } }),
	JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "overflow" } }),
].join("\n");
const partialRes = p.extractSubagentJsonlSummary(partialJsonl);
assert.equal(partialRes.partialResult, true);
assert.equal(partialRes.result.length, p.MAX_PARTIAL_STREAM_CHARS);
assert.ok(partialRes.result.startsWith("part1-"));
assert.equal(partialRes.streamChars, 6 + p.MAX_PARTIAL_STREAM_CHARS + 8);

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

// ── 9. Auth error classification, health cache TTL, and live runaway limits ──

assert.equal(p.isAuthErrorText(null), false);
assert.equal(p.isAuthErrorText("syntax error in parser.ts"), false);
assert.equal(p.isAuthErrorText("HTTP 401 Unauthorized: token expired"), true);
assert.equal(p.isPolicyRefusalText(null), false);
assert.equal(p.isPolicyRefusalText("TypeError: undefined is not a function"), false);
assert.equal(p.isPolicyRefusalText("Codex error: This content was flagged for possible cybersecurity risk."), true);

assert.deepEqual(p.parseAuthCheckJson(null), { status: "unknown" });
assert.deepEqual(p.parseAuthCheckJson("   "), { status: "unknown" });
assert.deepEqual(p.parseAuthCheckJson("{bad"), { status: "unknown" });
assert.deepEqual(p.parseAuthCheckJson("null"), { status: "unknown" });
assert.deepEqual(p.parseAuthCheckJson("42"), { status: "unknown" });
assert.deepEqual(p.parseAuthCheckJson(JSON.stringify({ status: "weird" })), {
	status: "unknown",
	provider: undefined,
	authType: undefined,
	reason: undefined,
});
assert.deepEqual(
	p.parseAuthCheckJson(JSON.stringify({ status: "ready", provider: "openai-codex", authType: "oauth" })),
	{ status: "ready", provider: "openai-codex", authType: "oauth", reason: undefined },
);
assert.deepEqual(
	p.parseAuthCheckJson(JSON.stringify({ status: "not_ready", provider: "anthropic", reason: "credentials_not_configured" })),
	{ status: "not_ready", provider: "anthropic", authType: undefined, reason: "credentials_not_configured" },
);
assert.deepEqual(
	p.parseAuthCheckJson(JSON.stringify({ status: "invalid", reason: 42 })),
	{ status: "invalid", provider: undefined, authType: undefined, reason: undefined },
);

assert.equal(p.isProviderHealthFresh(null, 10_000, 5_000, 8_000), false);
assert.equal(p.isProviderHealthFresh("bad", 10_000, 5_000, 8_000), false);
assert.equal(p.isProviderHealthFresh({ status: "ready" }, 10_000, 5_000, 8_000), false);
assert.equal(p.isProviderHealthFresh({ status: "ready", checkedAt: 6_000 }, 10_000, 5_000, 8_000), true);
assert.equal(p.isProviderHealthFresh({ status: "ready", checkedAt: 4_000 }, 10_000, 5_000, 8_000), false);
assert.equal(p.isProviderHealthFresh({ status: "not_ready", checkedAt: 3_000 }, 10_000, 5_000, 8_000), true);
assert.equal(p.isProviderHealthFresh({ status: "not_ready", checkedAt: 1_000 }, 10_000, 5_000, 8_000), false);

assert.deepEqual(p.evaluateLiveRunawayLimit({ costUsd: 0.5, turns: 5, errorStreak: 1 }, {}), { stop: false });
assert.deepEqual(
	p.evaluateLiveRunawayLimit({ costUsd: 0.5, turns: 5, errorStreak: 1 }, { budgetUsd: 1.0, maxTurns: 10, maxErrorStreak: 3 }),
	{ stop: false },
);
assert.equal(
	p.evaluateLiveRunawayLimit({ costUsd: 1.0, turns: 2, errorStreak: 0 }, { budgetUsd: 1.0 }).status,
	"budget_exceeded",
);
assert.equal(
	p.evaluateLiveRunawayLimit({ costUsd: 0.1, turns: 10, errorStreak: 0 }, { maxTurns: 10 }).status,
	"turn_limit",
);
assert.equal(
	p.evaluateLiveRunawayLimit({ costUsd: 0.1, turns: 3, errorStreak: 3 }, { maxErrorStreak: 3 }).status,
	"stalled",
);

// ── 10. mcp subcommand + --session / --deny-cmd + buildCliSubagentChildArgv ─
assert.deepEqual(p.parseSubagentCliArgs(["mcp"]), { action: "mcp" });
assert.equal(p.parseSubagentCliArgs(["run", "--deny-cmd"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--deny-cmd", "  ", "hi"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--session"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["run", "--session", "  ", "hi"]).action, "error");
const parsedNew = p.parseSubagentCliArgs(["run", "--rpc", "--persistent", "--deny-cmd", "cargo", "--session", "/tmp/s.jsonl", "hi"]);
assert.equal(parsedNew.action, "run");
assert.equal(parsedNew.opts.rpc, true);
assert.equal(parsedNew.opts.persistent, true);
assert.deepEqual(parsedNew.opts.denyCommands, ["cargo"]);
assert.equal(parsedNew.opts.sessionFile, "/tmp/s.jsonl");
assert.deepEqual(
	p.buildCliSubagentChildArgv({
		rpc: true,
		guardianPath: "/ext/guardian.ts",
		extraExtensions: [],
		sessionFile: "/tmp/s.jsonl",
		model: "gpt-6.2-sol",
		instruction: "do work",
	}),
	[
		"--mode", "rpc",
		"--session", "/tmp/s.jsonl",
		"--no-context-files",
		"--no-extensions",
		"--extension", "/ext/guardian.ts",
		"--no-mcp",
		"--model", "gpt-6.2-sol",
	],
);
assert.equal(p.shouldPassInstructionViaStdin("short"), false);
assert.equal(p.shouldPassInstructionViaStdin("x".repeat(p.MAX_ARGV_INSTRUCTION_BYTES + 1)), true);
assert.deepEqual(
	p.buildCliSubagentChildArgv({
		guardianPath: "/ext/guardian.ts",
		extraExtensions: [],
		sessionFile: "/tmp/s.jsonl",
		stdinInstruction: true,
		model: "gpt-6.2-sol",
		instruction: "do work",
	}),
	[
		"-p",
		"--mode", "json",
		"--session", "/tmp/s.jsonl",
		"--no-context-files",
		"--no-extensions",
		"--extension", "/ext/guardian.ts",
		"--no-mcp",
		"--model", "gpt-6.2-sol",
	],
);
assert.deepEqual(
	p.buildCliSubagentChildArgv({
		guardianPath: "/ext/guardian.ts",
		extraExtensions: [],
		sessionFile: "/tmp/s.jsonl",
		model: "gpt-6.2-sol",
		instruction: "do work",
	}),
	[
		"-p",
		"--mode", "json",
		"--session", "/tmp/s.jsonl",
		"--no-context-files",
		"--no-extensions",
		"--extension", "/ext/guardian.ts",
		"--no-mcp",
		"--model", "gpt-6.2-sol",
		"--", "do work",
	],
);
assert.deepEqual(
	p.buildCliSubagentChildArgv({
		guardianPath: "/ext/guardian.ts",
		extraExtensions: ["/ext/board.ts", "", 42],
		model: "gpt-6.2-sol",
		instruction: "do work",
	}),
	[
		"-p",
		"--mode", "json",
		"--no-session",
		"--no-context-files",
		"--no-extensions",
		"--extension", "/ext/guardian.ts",
		"--extension", "/ext/board.ts",
		"--no-mcp",
		"--model", "gpt-6.2-sol",
		"--", "do work",
	],
);

// ── 12. evaluateSubagentDeadline (idle watchdog + unlimited active progress) ──
assert.deepEqual(p.evaluateSubagentDeadline(1_000, 1_000, null), { stop: false });
assert.deepEqual(p.evaluateSubagentDeadline(999_999, 999_999, { idleTimeoutMs: 0 }), { stop: false });
assert.equal(p.evaluateSubagentDeadline(60_000, 60_000, { idleTimeoutMs: 60_000 }).status, "stalled");
assert.deepEqual(p.evaluateSubagentDeadline(100_000, 1_000, { timeoutMs: 180_000, hasActivity: false }), { stop: false });
// No live activity -> times out immediately at timeoutMs
assert.equal(p.evaluateSubagentDeadline(180_000, 1_000, { timeoutMs: 180_000, hasActivity: false }).status, "timeout");
// Short synthetic timeout (< ACTIVE_GRACE_IDLE_MS) -> times out immediately even with activity
assert.equal(p.evaluateSubagentDeadline(10_000, 1_000, { timeoutMs: 10_000, hasActivity: true }).status, "timeout");
// Idle >= ACTIVE_GRACE_IDLE_MS past timeoutMs -> times out immediately
assert.equal(p.evaluateSubagentDeadline(180_000, p.ACTIVE_GRACE_IDLE_MS, { timeoutMs: 180_000, hasActivity: true }).status, "timeout");
// Actively streaming past soft 180s timeout (even for 2 hours!) -> NEVER killed while making progress!
assert.deepEqual(p.evaluateSubagentDeadline(7_200_000, 2_000, { timeoutMs: 180_000, hasActivity: true }), { stop: false });

// ── 13. parseSubagentCliArgs doctor & watch subcommands ──────────────────────
assert.equal(p.parseSubagentCliArgs(["doctor", "--help"]).action, "help");
assert.equal(p.parseSubagentCliArgs(["doctor", "-h"]).action, "help");
assert.deepEqual(p.parseSubagentCliArgs(["doctor", "--prune", "--reset-auth", "--json"]), {
	action: "doctor",
	opts: { prune: true, resetAuth: true, json: true },
});
assert.equal(p.parseSubagentCliArgs(["doctor", "--bogus"]).action, "error");

assert.equal(p.shouldPassInstructionViaStdin("short instruction"), false);
assert.equal(p.shouldPassInstructionViaStdin("  @arbiter Wave 1b: inspect"), true);
assert.equal(p.shouldPassInstructionViaStdin("x".repeat(20_000)), true);

assert.equal(p.parseSubagentCliArgs(["watch", "--help"]).action, "help");
assert.equal(p.parseSubagentCliArgs(["watch", "-h"]).action, "help");
assert.equal(p.parseSubagentCliArgs(["watch", "--ids"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--ids", " , "]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--ids", "../bad"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--mode"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--mode", "weird"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--board"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--board", "../bad"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--board-offset"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--board-offset", "-1"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--board-offset", "eof"]).opts.boardOffset, "eof");
assert.equal(p.parseSubagentCliArgs(["watch", "--self"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--self", "../bad"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--mention"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--mention", " , "]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--mention", "../bad"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--cursor"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--cursor", "../bad"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--since-ms"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--since-ms", "nope"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--coalesce-ms"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--coalesce-ms", "-1"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--session-id"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--session-id", "../bad"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--fleet-home"]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--fleet-home", "   "]).action, "error");
assert.equal(p.parseSubagentCliArgs(["watch", "--unknown"]).action, "error");
assert.deepEqual(
	p.parseSubagentCliArgs([
		"watch", "--ids", "w1,w2,w1", "--mode", "all", "--board", "victory",
		"--board-offset", "64", "--self", "Side-Copilot", "--mention", "@Side-Copilot,arbiter,arbiter",
		"--cursor", "cur-1", "--no-cursor", "--no-all", "--include-status", "--wake-on-worker-progress",
		"--stream", "--coalesce-ms", "500", "--session-id", "sess-1", "--since-ms", "1000", "--fleet-home", "/tmp/f",
	]),
	{
		action: "watch",
		opts: {
			ids: ["w1", "w2"],
			mode: "all",
			boardId: "victory",
			boardOffset: 64,
			self: "side-copilot",
			mentions: ["side-copilot", "arbiter"],
			cursor: "cur-1",
			noCursor: true,
			includeAll: false,
			includeStatus: true,
			wakeOnWorkerProgress: true,
			stream: true,
			coalesceMs: 500,
			sessionId: "sess-1",
			sinceMs: 1000,
			fleetHome: "/tmp/f",
		},
	},
);
assert.equal(p.parseSubagentCliArgs(["watch", "--stream", "--once"]).opts.stream, false);
assert.equal(p.parseSubagentCliArgs(["watch", "--mode", "any"]).opts.mode, "any");
assert.equal(p.parseSubagentCliArgs(["watch"]).opts.mode, "all");
assert.equal(p.parseSubagentCliArgs(["watch"]).opts.coalesceMs, 3500);

// evaluateWatchCompletion
assert.deepEqual(p.evaluateWatchCompletion([], [], "any"), { done: true, settled: [], pending: [] });
assert.deepEqual(p.evaluateWatchCompletion(["w1", "w2"], [], "any"), { done: false, settled: [], pending: ["w1", "w2"] });
assert.deepEqual(p.evaluateWatchCompletion(["w1", "w2"], ["w1"], "any"), { done: true, settled: ["w1"], pending: ["w2"] });
assert.deepEqual(p.evaluateWatchCompletion(["w1", "w2"], ["w1"], "all"), { done: false, settled: ["w1"], pending: ["w2"] });
assert.deepEqual(p.evaluateWatchCompletion(["w1", "w2"], ["w1", "w2"], "all"), { done: true, settled: ["w1", "w2"], pending: [] });

console.log("✓ pi-subagent-policy MC/DC vectors passed");
