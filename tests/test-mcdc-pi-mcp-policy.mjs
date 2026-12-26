#!/usr/bin/env node
// Strict 100% MC/DC test suite for bin/pi-mcp-policy.cjs.

import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const p = require("../bin/pi-mcp-policy.cjs");

// ── 1. negotiateProtocolVersion ──────────────────────────────────────────────
assert.equal(p.negotiateProtocolVersion("2025-06-18"), "2025-06-18");
assert.equal(p.negotiateProtocolVersion("2024-11-05"), "2024-11-05");
assert.equal(p.negotiateProtocolVersion("1999-01-01"), p.DEFAULT_PROTOCOL_VERSION);
assert.equal(p.negotiateProtocolVersion(42), p.DEFAULT_PROTOCOL_VERSION);

// ── 2. evaluateAntigravityPreToolUse ─────────────────────────────────────────
// Escape hatch env var vectors
assert.deepEqual(
	p.evaluateAntigravityPreToolUse({ toolCall: { name: "swarm", args: {} } }, { allowNativeEnv: "1" }),
	{ decision: "allow" },
);
assert.equal(
	p.evaluateAntigravityPreToolUse({ toolCall: { name: "swarm", args: {} } }, { allowNativeEnv: "0" }).decision,
	"deny",
);
assert.equal(
	p.evaluateAntigravityPreToolUse({ toolCall: { name: "swarm", args: {} } }, { allowNativeEnv: 1 }).decision,
	"deny",
);
assert.equal(
	p.evaluateAntigravityPreToolUse({ toolCall: { name: "swarm", args: {} } }).decision,
	"deny",
);

// Malformed / non-blocked tool calls allow safely
assert.deepEqual(p.evaluateAntigravityPreToolUse(null), { decision: "allow" });
assert.deepEqual(p.evaluateAntigravityPreToolUse({ toolCall: null }), { decision: "allow" });
assert.deepEqual(p.evaluateAntigravityPreToolUse({ toolCall: [] }), { decision: "allow" });
assert.deepEqual(p.evaluateAntigravityPreToolUse({ toolCall: { name: 123 } }), { decision: "allow" });
assert.deepEqual(p.evaluateAntigravityPreToolUse({ toolCall: { name: "read_file", args: {} } }), {
	decision: "allow",
});

// invoke_subagent TypeName / typeName / missing / non-object args vectors
assert.deepEqual(
	p.evaluateAntigravityPreToolUse({ toolCall: { name: "invoke_subagent", args: { TypeName: "browser" } } }),
	{ decision: "allow" },
);
assert.deepEqual(
	p.evaluateAntigravityPreToolUse({ toolCall: { name: "invoke_subagent", args: { typeName: "image-generator" } } }),
	{ decision: "allow" },
);
const denySelf = p.evaluateAntigravityPreToolUse({
	toolCall: { name: "invoke_subagent", args: { TypeName: "self" } },
});
assert.equal(denySelf.decision, "deny");
assert.match(denySelf.reason, /TypeName="self"/);

const denyNonStringType = p.evaluateAntigravityPreToolUse({
	toolCall: { name: "invoke_subagent", args: { TypeName: 99, typeName: 77 } },
});
assert.equal(denyNonStringType.decision, "deny");
assert.match(denyNonStringType.reason, /unspecified/);

const denyNoArgs = p.evaluateAntigravityPreToolUse({
	toolCall: { name: "invoke_subagent", args: null },
});
assert.equal(denyNoArgs.decision, "deny");
assert.match(denyNoArgs.reason, /unspecified/);

// swarm & run_workflow denied
const denyWorkflow = p.evaluateAntigravityPreToolUse({
	toolCall: { name: "run_workflow", args: {} },
});
assert.equal(denyWorkflow.decision, "deny");
assert.match(denyWorkflow.reason, /run_workflow/);

// ── 3. validateSafeIdentifier ────────────────────────────────────────────────
assert.deepEqual(p.validateSafeIdentifier("worker-1.a_b", "id"), { ok: true, value: "worker-1.a_b" });
assert.equal(p.validateSafeIdentifier(123, "id").ok, false);
assert.equal(p.validateSafeIdentifier("../bad", "id").ok, false);

// ── 4. validateContextFilesSpec & formatContextSlice ─────────────────────────
assert.deepEqual(p.validateContextFilesSpec(undefined), { ok: true, items: [] });
assert.equal(p.validateContextFilesSpec("nope").ok, false);
assert.equal(p.validateContextFilesSpec(Array.from({ length: p.MAX_CONTEXT_FILES + 1 }, () => ({ path: "a" }))).ok, false);
assert.equal(p.validateContextFilesSpec(["not-obj"]).ok, false);
assert.equal(p.validateContextFilesSpec([{}]).ok, false);
assert.equal(p.validateContextFilesSpec([{ path: "  " }]).ok, false);
assert.equal(p.validateContextFilesSpec([{ path: "a.js", start_line: 0 }]).ok, false);
assert.equal(p.validateContextFilesSpec([{ path: "a.js", start_line: "1" }]).ok, false);
assert.equal(p.validateContextFilesSpec([{ path: "a.js", start_line: 1.5 }]).ok, false);
assert.equal(p.validateContextFilesSpec([{ path: "a.js", start_line: 2_000_000 }]).ok, false);
assert.equal(p.validateContextFilesSpec([{ path: "a.js", end_line: 0 }]).ok, false);
assert.equal(p.validateContextFilesSpec([{ path: "a.js", start_line: 10, end_line: 5 }]).ok, false);
assert.deepEqual(
	p.validateContextFilesSpec([
		{ path: "a.js" },
		{ path: "b.js", start_line: 2 },
		{ path: "c.js", end_line: 5 },
		{ path: "d.js", start_line: 2, end_line: 4 },
	]),
	{
		ok: true,
		items: [
			{ path: "a.js", startLine: undefined, endLine: undefined },
			{ path: "b.js", startLine: 2, endLine: undefined },
			{ path: "c.js", startLine: undefined, endLine: 5 },
			{ path: "d.js", startLine: 2, endLine: 4 },
		],
	},
);

const sliceFull = p.formatContextSlice("f.txt", "a\nb\nc", undefined, undefined, 0);
assert.match(sliceFull, /lines="1-3"/);
assert.match(sliceFull, /1: a\n2: b\n3: c/);
const sliceRange = p.formatContextSlice("f.txt", "a\nb\nc", 2, 2, 100);
assert.match(sliceRange, /lines="2-2"/);
assert.match(sliceRange, /2: b/);
const sliceEmpty = p.formatContextSlice("f.txt", "a\nb", 5, 6, 100);
assert.match(sliceEmpty, /lines="5-2"/);
const sliceTrunc = p.formatContextSlice("f.txt", "x".repeat(50), 1, 1, 10);
assert.match(sliceTrunc, /\[truncated\]/);

// ── 5. validatePiSpawnArgs & buildSubagentCliArgsFromSpawn ───────────────────
assert.equal(p.validatePiSpawnArgs(null, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi" }, p.MAX_CONCURRENT_AGENTS).ok, false);
assert.equal(p.validatePiSpawnArgs({}, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: 42 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", id: "../x" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", board_id: "../b" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", role: 1 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", role: "boss" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", model: "" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", provider: "" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", thinking: 1 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", thinking: "turbo" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", cwd: "" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", worktree_root: "" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", parent_ref: "" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", verify_cmd: "" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", allow_write: "src" }, 0).ok, false);
assert.equal(
	p.validatePiSpawnArgs({ instruction: "hi", allow_write: Array.from({ length: 33 }, () => "a") }, 0).ok,
	false,
);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", allow_write: [42] }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", allow_write: [" "] }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", context_files: "bad" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", no_commit: "yes" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", retain_worktree: 1 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", skip_recon: 1 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", fallback_on_abstain: 1 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", timeout_ms: 10 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", max_turns: 0 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", max_error_streak: 0 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", budget_usd: "1" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", budget_usd: Number.NaN }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", budget_usd: 0 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", budget_usd: 5000 }, 0).ok, false);

const minimalSpawn = p.validatePiSpawnArgs({ instruction: " check code " }, 0);
assert.equal(minimalSpawn.ok, true);
assert.equal(minimalSpawn.spec.model, "auto");
assert.deepEqual(
	p.buildSubagentCliArgsFromSpawn(minimalSpawn.spec, "/tmp/inst.md"),
	["run", "--stream-json", "--instruction-file", "/tmp/inst.md", "--model", "auto"],
);

const fullSpawn = p.validatePiSpawnArgs(
	{
		instruction: "fix parser",
		id: "w1",
		board_id: "wave-1",
		role: "worker",
		model: "gpt-6.2-sol",
		provider: "openai-codex",
		thinking: "medium",
		cwd: "/repo",
		worktree_root: "/wt",
		parent_ref: "main",
		verify_cmd: "npm test",
		allow_write: ["src/a.ts"],
		context_files: [{ path: "src/a.ts", start_line: 1, end_line: 10 }],
		no_commit: true,
		retain_worktree: true,
		skip_recon: true,
		fallback_on_abstain: true,
		timeout_ms: 60_000,
		max_turns: 25,
		max_error_streak: 4,
		budget_usd: 1.5,
	},
	2,
);
assert.equal(fullSpawn.ok, true);
const fullArgv = p.buildSubagentCliArgsFromSpawn(fullSpawn.spec, "/tmp/inst.md");
assert.ok(fullArgv.includes("--id") && fullArgv.includes("w1"));
assert.ok(fullArgv.includes("--no-commit") && fullArgv.includes("--retain-worktree"));
assert.ok(fullArgv.includes("--allow-write") && fullArgv.includes("src/a.ts"));
assert.ok(fullArgv.includes("--skip-recon") && fullArgv.includes("--fallback-on-abstain"));

// ── 6. validatePiWaitArgs ────────────────────────────────────────────────────
assert.deepEqual(p.validatePiWaitArgs(undefined), {
	ok: true,
	spec: { agentIds: undefined, mode: "any", timeoutMs: p.DEFAULT_WAIT_TIMEOUT_MS },
});
assert.equal(p.validatePiWaitArgs("bad").ok, false);
assert.equal(p.validatePiWaitArgs({ agent_ids: "a" }).ok, false);
assert.equal(p.validatePiWaitArgs({ agent_ids: [] }).ok, false);
assert.equal(
	p.validatePiWaitArgs({ agent_ids: Array.from({ length: p.MAX_WAIT_IDS + 1 }, (_, i) => `a${i}`) }).ok,
	false,
);
assert.equal(p.validatePiWaitArgs({ agent_ids: ["../bad"] }).ok, false);
assert.equal(p.validatePiWaitArgs({ mode: "weird" }).ok, false);
assert.equal(p.validatePiWaitArgs({ timeout_ms: 10 }).ok, false);
assert.deepEqual(
	p.validatePiWaitArgs({ agent_ids: ["w1"], mode: "all", timeout_ms: 5000 }),
	{ ok: true, spec: { agentIds: ["w1"], mode: "all", timeoutMs: 5000 } },
);
assert.deepEqual(
	p.validatePiWaitArgs({ mode: "any" }),
	{ ok: true, spec: { agentIds: undefined, mode: "any", timeoutMs: p.DEFAULT_WAIT_TIMEOUT_MS } },
);

// ── 7. validateBoardPostArgs / validateBoardReadArgs / extractBoardMentions ──
assert.equal(p.validateBoardPostArgs(null).ok, false);
assert.equal(p.validateBoardPostArgs({ board_id: "../x", message: "hi" }).ok, false);
assert.equal(p.validateBoardPostArgs({ board_id: "b1", sender: "../x", message: "hi" }).ok, false);
assert.equal(p.validateBoardPostArgs({ board_id: "b1" }).ok, false);
assert.equal(p.validateBoardPostArgs({ board_id: "b1", message: "  " }).ok, false);
assert.equal(
	p.validateBoardPostArgs({ board_id: "b1", message: "x".repeat(p.MAX_BOARD_MESSAGE_BYTES + 1) }).ok,
	false,
);
assert.deepEqual(p.validateBoardPostArgs({ board_id: "b1", message: "hello @w1" }), {
	ok: true,
	spec: { boardId: "b1", sender: "coordinator", message: "hello @w1" },
});
assert.deepEqual(p.validateBoardPostArgs({ board_id: "b1", sender: "w1", message: "done" }), {
	ok: true,
	spec: { boardId: "b1", sender: "w1", message: "done" },
});

assert.equal(p.validateBoardReadArgs(null).ok, false);
assert.equal(p.validateBoardReadArgs({ board_id: "../x" }).ok, false);
assert.equal(p.validateBoardReadArgs({ board_id: "b1", since_seq: -1 }).ok, false);
assert.equal(p.validateBoardReadArgs({ board_id: "b1", limit: 0 }).ok, false);
assert.equal(p.validateBoardReadArgs({ board_id: "b1", mention: "../x" }).ok, false);
assert.deepEqual(p.validateBoardReadArgs({ board_id: "b1" }), {
	ok: true,
	spec: { boardId: "b1", sinceSeq: 0, limit: p.DEFAULT_BOARD_READ_LIMIT, mention: undefined },
});
assert.deepEqual(p.validateBoardReadArgs({ board_id: "b1", since_seq: 3, limit: 10, mention: "w1" }), {
	ok: true,
	spec: { boardId: "b1", sinceSeq: 3, limit: 10, mention: "w1" },
});

assert.deepEqual(p.extractBoardMentions("hi @w1 and @w2 and @w1 again email@foo.com"), ["w1", "w2"]);

// ── 8. parseJsonRpcLine & truncateResultText ─────────────────────────────────
assert.deepEqual(p.parseJsonRpcLine(null), { ok: false, ignore: true });
assert.deepEqual(p.parseJsonRpcLine("   "), { ok: false, ignore: true });
assert.equal(p.parseJsonRpcLine("x".repeat(p.MAX_JSONRPC_LINE_BYTES + 1)).code, -32600);
assert.equal(p.parseJsonRpcLine("{bad json").code, -32700);
assert.equal(p.parseJsonRpcLine("[]").code, -32600);
assert.equal(p.parseJsonRpcLine(JSON.stringify({ jsonrpc: "1.0", id: "r1", method: "ping" })).id, "r1");
assert.equal(p.parseJsonRpcLine(JSON.stringify({ jsonrpc: "2.0", id: 7 })).id, 7);
assert.equal(p.parseJsonRpcLine(JSON.stringify({ jsonrpc: "2.0", id: true })).id, null);

assert.deepEqual(p.parseJsonRpcLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })), {
	ok: true,
	message: { id: undefined, isNotification: true, method: "notifications/initialized", params: {} },
});
assert.deepEqual(p.parseJsonRpcLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { a: 1 } })), {
	ok: true,
	message: { id: 1, isNotification: false, method: "ping", params: { a: 1 } },
});

assert.deepEqual(p.truncateResultText(null, 0), { text: "", truncated: false });
assert.deepEqual(p.truncateResultText("hello", 10), { text: "hello", truncated: false });
const trunc = p.truncateResultText("abcdefghij", 4);
assert.equal(trunc.truncated, true);
assert.match(trunc.text, /^abcd\n\.\.\. \[truncated 6 chars/);

console.log("✓ pi-mcp-policy MC/DC vectors passed");
