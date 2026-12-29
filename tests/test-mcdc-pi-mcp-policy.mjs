#!/usr/bin/env node
// Strict 100% MC/DC test suite for bin/pi-mcp-policy.cjs.

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const p = require("../bin/pi-mcp-policy.cjs");

// ── 1. negotiateProtocolVersion ──────────────────────────────────────────────
assert.equal(p.negotiateProtocolVersion("2025-06-18"), "2025-06-18");
assert.equal(p.negotiateProtocolVersion("2024-11-05"), "2024-11-05");
assert.equal(p.negotiateProtocolVersion("1999-01-01"), p.DEFAULT_PROTOCOL_VERSION);
assert.equal(p.negotiateProtocolVersion(42), p.DEFAULT_PROTOCOL_VERSION);

// ── 2. evaluateAntigravityPreToolUse ─────────────────────────────────────────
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

assert.deepEqual(p.evaluateAntigravityPreToolUse(null), { decision: "allow" });
assert.deepEqual(p.evaluateAntigravityPreToolUse({ toolCall: null }), { decision: "allow" });
assert.deepEqual(p.evaluateAntigravityPreToolUse({ toolCall: [] }), { decision: "allow" });
assert.deepEqual(p.evaluateAntigravityPreToolUse({ toolCall: { name: 123 } }), { decision: "allow" });
assert.deepEqual(p.evaluateAntigravityPreToolUse({ toolCall: { name: "read_file", args: {} } }), {
	decision: "allow",
});

assert.deepEqual(
	p.evaluateAntigravityPreToolUse({ toolCall: { name: "invoke_subagent", args: { TypeName: "browser" } } }),
	{ decision: "allow" },
);
assert.deepEqual(
	p.evaluateAntigravityPreToolUse({ toolCall: { name: "invoke_subagent", args: { typeName: "image-generator" } } }),
	{ decision: "allow" },
);
assert.match(
	p.evaluateAntigravityPreToolUse({ toolCall: { name: "invoke_subagent", args: { TypeName: "self" } } }).reason,
	/TypeName="self"/,
);
assert.match(
	p.evaluateAntigravityPreToolUse({ toolCall: { name: "invoke_subagent", args: { TypeName: 99, typeName: 77 } } }).reason,
	/unspecified/,
);
assert.match(
	p.evaluateAntigravityPreToolUse({ toolCall: { name: "invoke_subagent", args: null } }).reason,
	/unspecified/,
);
assert.match(
	p.evaluateAntigravityPreToolUse({ toolCall: { name: "run_workflow", args: {} } }).reason,
	/run_workflow/,
);

// ── 3. validateSafeIdentifier & hasBinaryNulByte ─────────────────────────────
assert.deepEqual(p.validateSafeIdentifier("worker-1.a_b", "id"), { ok: true, value: "worker-1.a_b" });
assert.equal(p.validateSafeIdentifier(123, "id").ok, false);
assert.equal(p.validateSafeIdentifier("../bad", "id").ok, false);

assert.equal(p.hasBinaryNulByte(Buffer.alloc(0)), false);
assert.equal(p.hasBinaryNulByte(Buffer.from("plain text\n", "utf8")), false);
assert.equal(p.hasBinaryNulByte(Buffer.from([0x41, 0x00, 0x42])), true);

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

assert.match(p.formatContextSlice("f.txt", "a\nb\nc", undefined, undefined, 0), /lines="1-3"/);
assert.match(p.formatContextSlice("f.txt", "a\nb\nc", 2, 2, 100), /2: b/);
assert.match(p.formatContextSlice("f.txt", "a\nb", 5, 6, 100), /lines="5-2"/);
assert.match(p.formatContextSlice("f.txt", "x".repeat(50), 1, 1, 10), /\[truncated\]/);

// ── 5. normalizePathForOverlap & validateAllowWriteOverlap ───────────────────
const fakeDeps = (map, ci) => ({
	caseInsensitive: ci,
	realpathSync(target) {
		const norm = path.resolve(target);
		if (map.has(norm)) return map.get(norm);
		throw new Error("ENOENT");
	},
});
const base = path.resolve("/repo");
const linked = path.resolve("/repo/link");
const realTarget = path.resolve("/repo/src");
const map = new Map([
	[base, base],
	[realTarget, realTarget],
	[linked, realTarget],
]);

// Case-insensitive + symlink/junction + non-existent child + glob prefix
const n1 = p.normalizePathForOverlap("link\\newfile.ts", base, fakeDeps(map, true));
const n2 = p.normalizePathForOverlap("SRC/NEWFILE.TS", base, fakeDeps(map, true));
assert.equal(n1.norm, n2.norm);
assert.equal(n1.isGlob, false);

// Glob at root (no slash before wildcard) + glob under subdir + missing root fallback
const gRoot = p.normalizePathForOverlap("*.ts", base, fakeDeps(new Map(), false));
assert.equal(gRoot.isGlob, true);
const gSub = p.normalizePathForOverlap("src/**/*.ts", base, fakeDeps(map, false));
assert.equal(gSub.isGlob, true);
// Exceed 32 ancestor-walk steps to exercise bounded loop termination
const deepMissing = p.normalizePathForOverlap(`${"d/".repeat(35)}f.ts`, base, fakeDeps(new Map(), false));
assert.equal(deepMissing.isGlob, false);

// Non-worker / worktreeRoot / empty allowWrite / empty activeWorkers skip overlap checks
assert.deepEqual(
	p.validateAllowWriteOverlap({ role: "worker", cwd: base, allowWrite: ["src/a.ts"] }, [], fakeDeps(map, false)),
	{ ok: true },
);
assert.deepEqual(
	p.validateAllowWriteOverlap({ role: "explorer", cwd: base, allowWrite: ["src/a.ts"] }, [], fakeDeps(map, false)),
	{ ok: true },
);
assert.deepEqual(
	p.validateAllowWriteOverlap({ role: "worker", cwd: base, worktreeRoot: "/wt", allowWrite: ["src/a.ts"] }, [], fakeDeps(map, false)),
	{ ok: true },
);
assert.deepEqual(
	p.validateAllowWriteOverlap({ role: "worker", cwd: base, allowWrite: [] }, [], fakeDeps(map, false)),
	{ ok: true },
);

const activeMixed = [
	{ id: "exp1", role: "explorer", cwd: base, allowWrite: ["src/a.ts"] },
	{ id: "wt1", role: "worker", cwd: base, worktreeRoot: "/wt", allowWrite: ["src/a.ts"] },
	{ id: "empty1", role: "worker", cwd: base, allowWrite: [] },
	{ id: "w1", role: "worker", cwd: base, allowWrite: ["src/a.ts", "lib/dir"] },
];
// Disjoint passes
assert.equal(
	p.validateAllowWriteOverlap({ role: "worker", cwd: base, allowWrite: ["other/b.ts"] }, activeMixed, fakeDeps(map, true)).ok,
	true,
);
// Exact match (case-insensitive via symlink) rejects
assert.equal(
	p.validateAllowWriteOverlap({ role: "worker", cwd: base, allowWrite: ["link/A.ts"] }, activeMixed, fakeDeps(map, true)).conflictAgentId,
	"w1",
);
// Child under existing dir rejects
assert.equal(
	p.validateAllowWriteOverlap({ role: "worker", cwd: base, allowWrite: ["lib/dir/sub.ts"] }, activeMixed, fakeDeps(map, true)).conflictAgentId,
	"w1",
);
// Parent dir over existing file rejects
assert.equal(
	p.validateAllowWriteOverlap({ role: "worker", cwd: base, allowWrite: ["src"] }, activeMixed, fakeDeps(map, true)).conflictAgentId,
	"w1",
);

// ── 6. validatePiSpawnArgs / validatePiResumeArgs / validatePiSendInputArgs ──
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
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", thread: "" }, 0).ok, false);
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
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", deny_commands: "cargo" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", context_files: "bad" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", no_commit: "yes" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", retain_worktree: 1 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", skip_recon: 1 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", fallback_on_abstain: 1 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", persist_session: "yes" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", persistent: 1 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", host: 123 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", host: "-oProxyCommand=bad" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", remote_cwd: "   " }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", remote_cwd: "C:\\repo" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", resource_lock: "../bad" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", sync_head: "yes" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", sync_dirty: 1 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", return_patch: "yes" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", timeout_ms: 10 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", max_turns: 0 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", max_error_streak: 0 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", budget_usd: "1" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", budget_usd: Number.NaN }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", budget_usd: 0 }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "hi", budget_usd: 5000 }, 0).ok, false);

const minimalSpawn = p.validatePiSpawnArgs({ instruction: " check code " }, 0);
assert.equal(minimalSpawn.ok, true);
assert.equal(minimalSpawn.spec.persistSession, true);
assert.equal(minimalSpawn.spec.persistent, false);
assert.deepEqual(
	p.buildSubagentCliArgsFromSpawn(minimalSpawn.spec, "/tmp/inst.md", undefined),
	["run", "--stream-json", "--rpc", "--instruction-file", "/tmp/inst.md", "--model", "auto"],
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
		host: "annaclara",
		remote_cwd: "C:\\Users\\annac\\development\\Victory",
		resource_lock: "annaclara-gpu",
		sync_head: true,
		sync_dirty: true,
		return_patch: true,
		thread: "Wave 1",
		worktree_root: "/wt",
		parent_ref: "main",
		verify_cmd: "npm test",
		allow_write: ["src/a.ts"],
		deny_commands: ["cargo", "rustc"],
		context_files: [{ path: "src/a.ts", start_line: 1, end_line: 10 }],
		no_commit: true,
		retain_worktree: true,
		skip_recon: true,
		fallback_on_abstain: true,
		persist_session: false,
		persistent: true,
		timeout_ms: 60_000,
		max_turns: 25,
		max_error_streak: 4,
		budget_usd: 1.5,
	},
	2,
);
assert.equal(fullSpawn.ok, true);
const fullArgv = p.buildSubagentCliArgsFromSpawn(fullSpawn.spec, "/tmp/inst.md", "/tmp/sess.jsonl");
assert.ok(fullArgv.includes("--rpc") && fullArgv.includes("--persistent"));
assert.ok(fullArgv.includes("--session") && fullArgv.includes("/tmp/sess.jsonl"));
assert.ok(fullArgv.includes("--deny-cmd") && fullArgv.includes("cargo"));
assert.ok(fullArgv.includes("--host") && fullArgv.includes("annaclara"));
assert.ok(fullArgv.includes("--remote-cwd") && fullArgv.includes("C:\\Users\\annac\\development\\Victory"));
assert.ok(fullArgv.includes("--sync-head") && fullArgv.includes("--sync-dirty"));

// Remote host explorer default return_patch=false vs worker default return_patch=true
const remoteExplorer = p.validatePiSpawnArgs({ instruction: "read", host: "annaclara", role: "explorer" }, 0);
assert.equal(remoteExplorer.ok, true);
assert.equal(remoteExplorer.spec.returnPatch, false);
const remoteWorker = p.validatePiSpawnArgs({ instruction: "edit", host: "annaclara", role: "worker" }, 0);
assert.equal(remoteWorker.ok, true);
assert.equal(remoteWorker.spec.returnPatch, true);

// Host-scoped allow_write overlap: different hosts do NOT collide, same host DOES collide
assert.equal(
	p.validateAllowWriteOverlap(
		{ role: "worker", host: "annaclara", cwd: "/repo", allowWrite: ["src/a.ts"] },
		[{ id: "w-local", role: "worker", cwd: "/repo", allowWrite: ["src/a.ts"] }],
		{ realpathSync: (x) => x, caseInsensitive: false },
	).ok,
	true,
);
assert.equal(
	p.validateAllowWriteOverlap(
		{ role: "worker", host: "annaclara", cwd: "/repo", allowWrite: ["src/a.ts"] },
		[{ id: "w-remote", role: "worker", host: "annaclara", cwd: "/repo", allowWrite: ["src/a.ts"] }],
		{ realpathSync: (x) => x, caseInsensitive: false },
	).ok,
	false,
);

// validatePiResumeArgs
assert.equal(p.validatePiResumeArgs(null, 0).ok, false);
assert.equal(p.validatePiResumeArgs({ agent_id: "w1", instruction: "x" }, p.MAX_CONCURRENT_AGENTS).ok, false);
assert.equal(p.validatePiResumeArgs({ agent_id: "../bad", instruction: "x" }, 0).ok, false);
assert.equal(p.validatePiResumeArgs({ agent_id: "w1" }, 0).ok, false);
assert.equal(p.validatePiResumeArgs({ agent_id: "w1", instruction: "" }, 0).ok, false);
assert.equal(p.validatePiResumeArgs({ agent_id: "w1", instruction: "x", context_files: "bad" }, 0).ok, false);
assert.equal(p.validatePiResumeArgs({ agent_id: "w1", instruction: "x", timeout_ms: 1 }, 0).ok, false);
assert.equal(p.validatePiResumeArgs({ agent_id: "w1", instruction: "x", max_turns: 0 }, 0).ok, false);
assert.equal(p.validatePiResumeArgs({ agent_id: "w1", instruction: "x", max_error_streak: 0 }, 0).ok, false);
assert.equal(p.validatePiResumeArgs({ agent_id: "w1", instruction: "x", budget_usd: 0 }, 0).ok, false);
assert.equal(p.validatePiResumeArgs({ agent_id: "w1", instruction: "follow up" }, 0).ok, true);

// validatePiSendInputArgs + buildRpcWorkerArgv + buildRpcSendCommand
assert.equal(p.validatePiSendInputArgs(null).ok, false);
assert.equal(p.validatePiSendInputArgs({ agent_id: "../x", message: "hi" }).ok, false);
assert.equal(p.validatePiSendInputArgs({ agent_id: "w1" }).ok, false);
assert.equal(p.validatePiSendInputArgs({ agent_id: "w1", message: "" }).ok, false);
assert.equal(p.validatePiSendInputArgs({ agent_id: "w1", message: "hi", behavior: 1 }).ok, false);
assert.equal(p.validatePiSendInputArgs({ agent_id: "w1", message: "hi", behavior: "bad" }).ok, false);
assert.deepEqual(p.validatePiSendInputArgs({ agent_id: "w1", message: "hi" }), {
	ok: true,
	spec: { agentId: "w1", message: "hi", behavior: "steer" },
});
assert.deepEqual(p.validatePiSendInputArgs({ agent_id: "w1", message: "hi", behavior: "follow_up" }), {
	ok: true,
	spec: { agentId: "w1", message: "hi", behavior: "follow_up" },
});

const rpcFull = p.buildRpcWorkerArgv({
	guardianPath: "/g.ts",
	boardPath: "/b.ts",
	sessionFile: "/s.jsonl",
	provider: "openai-codex",
	model: "gpt-6.2-sol",
	thinking: "medium",
});
assert.ok(rpcFull.includes("--mode") && rpcFull.includes("rpc") && rpcFull.includes("/b.ts") && rpcFull.includes("--session"));
const rpcMin = p.buildRpcWorkerArgv({ guardianPath: "/g.ts", model: "gpt-6.2-sol" });
assert.ok(rpcMin.includes("--no-session") && !rpcMin.includes("--provider"));

assert.deepEqual(p.buildRpcSendCommand("steer", "m", "r1", false), { id: "r1", type: "prompt", message: "m" });
assert.deepEqual(p.buildRpcSendCommand("prompt", "m", "r2", true), { id: "r2", type: "prompt", message: "m", streamingBehavior: "steer" });
assert.deepEqual(p.buildRpcSendCommand("follow_up", "m", "r3", true), { id: "r3", type: "follow_up", message: "m" });
assert.deepEqual(p.buildRpcSendCommand("steer", "m", "r4", true), { id: "r4", type: "steer", message: "m" });

// ── 7. validatePiWaitArgs ────────────────────────────────────────────────────
assert.deepEqual(p.validatePiWaitArgs(undefined), {
	ok: true,
	spec: { agentIds: undefined, mode: "any", timeoutMs: p.DEFAULT_WAIT_TIMEOUT_MS, boardId: undefined, boardSinceOffset: undefined },
});
assert.equal(p.validatePiWaitArgs("bad").ok, false);
assert.equal(p.validatePiWaitArgs({ agent_ids: "a" }).ok, false);
assert.equal(p.validatePiWaitArgs({ agent_ids: [] }).ok, false);
assert.equal(p.validatePiWaitArgs({ agent_ids: Array.from({ length: p.MAX_WAIT_IDS + 1 }, (_, i) => `a${i}`) }).ok, false);
assert.equal(p.validatePiWaitArgs({ agent_ids: ["../bad"] }).ok, false);
assert.equal(p.validatePiWaitArgs({ mode: "weird" }).ok, false);
assert.equal(p.validatePiWaitArgs({ timeout_ms: 10 }).ok, false);
assert.equal(p.validatePiWaitArgs({ board_id: "../bad" }).ok, false);
assert.equal(p.validatePiWaitArgs({ board_since_offset: -1 }).ok, false);
assert.deepEqual(
	p.validatePiWaitArgs({ agent_ids: ["w1"], mode: "all", timeout_ms: 5000, board_id: "b1", board_since_offset: 64 }),
	{ ok: true, spec: { agentIds: ["w1"], mode: "all", timeoutMs: 5000, boardId: "b1", boardSinceOffset: 64 } },
);
assert.equal(p.validatePiWaitArgs({ mode: "any" }).ok, true);

// ── 8. Board post/read/parse/filter ──────────────────────────────────────────
assert.equal(p.validateBoardPostArgs(null).ok, false);
assert.equal(p.validateBoardPostArgs({ board_id: "../x", message: "hi" }).ok, false);
assert.equal(p.validateBoardPostArgs({ board_id: "b1", sender: "../x", message: "hi" }).ok, false);
assert.equal(p.validateBoardPostArgs({ board_id: "b1" }).ok, false);
assert.equal(p.validateBoardPostArgs({ board_id: "b1", message: "  " }).ok, false);
assert.equal(p.validateBoardPostArgs({ board_id: "b1", message: "x".repeat(p.MAX_BOARD_MESSAGE_BYTES + 1) }).ok, false);
assert.equal(p.validateBoardPostArgs({ board_id: "b1", message: "hi", kind: 123 }).ok, false);
assert.equal(p.validateBoardPostArgs({ board_id: "b1", message: "hi", kind: "bogus" }).ok, false);
assert.equal(p.validateBoardPostArgs({ board_id: "b1", message: "hi", silent: "yes" }).ok, false);
assert.deepEqual(p.validateBoardPostArgs({ board_id: "b1", message: "hello @w1" }), {
	ok: true,
	spec: { boardId: "b1", sender: "coordinator", message: "hello @w1", kind: "message", silent: false },
});
assert.deepEqual(p.validateBoardPostArgs({ board_id: "b1", sender: "w1", message: "done", kind: "status" }), {
	ok: true,
	spec: { boardId: "b1", sender: "w1", message: "done", kind: "status", silent: true },
});
assert.deepEqual(p.validateBoardPostArgs({ board_id: "b1", sender: "w1", message: "fyi", silent: true }), {
	ok: true,
	spec: { boardId: "b1", sender: "w1", message: "fyi", kind: "message", silent: true },
});
assert.equal(p.validateBoardPostArgs({ board_id: "b1", message: "ok", facts: "bad" }).ok, false);
assert.deepEqual(
	p.validateBoardPostArgs({
		board_id: "b1",
		sender: "side-shader-100",
		message: "GPU_CLAIM running oracle",
		facts: { sha: "a4ae23f12", tests: "40/40 pass", files: ["alu.rs:10"], metrics: { ms: 4.2 } },
	}),
	{
		ok: true,
		spec: {
			boardId: "b1",
			sender: "side-shader-100",
			message: "GPU_CLAIM running oracle",
			kind: "status",
			silent: true,
			facts: {
				sha: "a4ae23f12",
				tests: "40/40 pass",
				files: ["alu.rs:10"],
				metrics: { ms: 4.2 },
				lock: { resource: "gpu", action: "claim" },
			},
		},
	},
);

assert.equal(p.validateBoardReadArgs(null).ok, false);
assert.equal(p.validateBoardReadArgs({ board_id: "../x" }).ok, false);
assert.equal(p.validateBoardReadArgs({ board_id: "b1", since_offset: -1 }).ok, false);
assert.equal(p.validateBoardReadArgs({ board_id: "b1", limit: 0 }).ok, false);
assert.equal(p.validateBoardReadArgs({ board_id: "b1", mention: "../x" }).ok, false);
assert.equal(p.validateBoardReadArgs({ board_id: "b1", format: "xml" }).ok, false);
assert.deepEqual(p.validateBoardReadArgs({ board_id: "b1" }), {
	ok: true,
	spec: { boardId: "b1", sinceOffset: 0, limit: p.DEFAULT_BOARD_READ_LIMIT, mention: undefined, format: "json" },
});
assert.deepEqual(p.validateBoardReadArgs({ board_id: "b1", since_offset: 32, limit: 10, mention: "w1", format: "compact" }), {
	ok: true,
	spec: { boardId: "b1", sinceOffset: 32, limit: 10, mention: "w1", format: "compact" },
});
assert.deepEqual(p.validateBoardReadArgs({ board_id: "b1", format: "json" }), {
	ok: true,
	spec: { boardId: "b1", sinceOffset: 0, limit: p.DEFAULT_BOARD_READ_LIMIT, mention: undefined, format: "json" },
});

assert.deepEqual(
	p.extractBoardMentions("hi @W1. and @ALL, `@ignored` ```@code``` @0xbbc @123 @scope/pkg @@dup @v1.2-fix email@foo.com"),
	["w1", "all", "v1.2-fix"],
);

assert.deepEqual(p.parseBoardBuffer(Buffer.alloc(0), "bad", false), { entries: [], nextOffset: 0 });
assert.deepEqual(p.parseBoardBuffer(Buffer.alloc(0), -1, false), { entries: [], nextOffset: 0 });
assert.deepEqual(p.parseBoardBuffer(Buffer.from("no-nl", "utf8"), 5, true), { entries: [], nextOffset: 10 });
assert.deepEqual(p.parseBoardBuffer(Buffer.from("partial", "utf8"), 5, false), { entries: [], nextOffset: 5 });
const boardRaw = Buffer.from(
	[
		"cut-head",
		"",
		"{bad",
		"null",
		JSON.stringify({ ts: 1, sender: "a", message: "m" }),
		JSON.stringify({ ts: "t", sender: 1, message: "m" }),
		JSON.stringify({ ts: "t", sender: "a", message: 1 }),
		JSON.stringify({ id: "m1", ts: "t1", sender: "coord", message: "@ALL hi", mentions: ["ALL", 5] }),
		JSON.stringify({ id: "", ts: "t2", sender: "w1", message: "@W2 yo" }),
	].join("\r\n") + "\n",
	"utf8",
);
const pb = p.parseBoardBuffer(boardRaw, 10, true);
assert.equal(pb.entries.length, 2);
assert.equal(pb.entries[0].id, "m1");
assert.match(pb.entries[1].id, /^off-/);
assert.equal(p.parseBoardBuffer(Buffer.from(`\n${JSON.stringify({ ts: "t", sender: "s", message: "ok" })}\n`), 0, false).entries.length, 1);

assert.deepEqual(p.filterBoardEntries([], null), { entries: [], truncated: false });
assert.deepEqual(p.filterBoardEntries(pb.entries, { limit: 0, mention: 42 }).entries.length, 2);
assert.deepEqual(p.filterBoardEntries(pb.entries, { limit: 1, mention: "w2" }).entries.length, 1);
assert.deepEqual(p.filterBoardEntries(pb.entries, { mention: "nobody" }).entries.length, 1); // @all matches!

// ── 9. parseJsonRpcLine & truncateResultText ─────────────────────────────────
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
assert.equal(p.truncateResultText("abcdefghij", 4).truncated, true);

// ── 10. UI action validator, image path extractor, and event parser ──────────
assert.equal(p.validateUiActionArgs(null).ok, false);
assert.equal(p.validateUiActionArgs({ action: 42 }).ok, false);
assert.equal(p.validateUiActionArgs({ action: "nuke" }).ok, false);
assert.equal(p.validateUiActionArgs({ action: "board_post", board_id: "b1", message: "hi" }).ok, true);

assert.deepEqual(p.extractImagePathsFromText(null), []);
assert.deepEqual(p.extractImagePathsFromText(""), []);
assert.deepEqual(
	p.extractImagePathsFromText("See C:\\out\\frame1.PNG and C:\\out\\frame1.png and /tmp/a.jpg and /tmp/b.webp", 2),
	["C:\\out\\frame1.PNG", "/tmp/a.jpg"],
);
assert.equal(p.extractImagePathsFromText("no images here", 0).length, 0);
assert.equal(p.extractImagePathsFromText("no images here", "bad").length, 0);

assert.equal(p.parseWorkerEventRecord(null), null);
assert.equal(p.parseWorkerEventRecord("   "), null);
assert.equal(p.parseWorkerEventRecord("{bad"), null);
assert.equal(p.parseWorkerEventRecord("[]"), null);
assert.equal(p.parseWorkerEventRecord(JSON.stringify({ type: 123 })), null);
assert.equal(p.parseWorkerEventRecord(JSON.stringify({ type: "other" })), null);

assert.equal(p.parseWorkerEventRecord(JSON.stringify({ type: "tool_execution_start", toolName: "read", args: { p: 1 } })).kind, "tool_start");
assert.equal(p.parseWorkerEventRecord(JSON.stringify({ type: "tool_execution_start" })).toolName, "tool");
assert.equal(p.parseWorkerEventRecord(JSON.stringify({ type: "tool_execution_end", toolName: "bash", isError: true, result: "fail" })).kind, "error");
assert.equal(p.parseWorkerEventRecord(JSON.stringify({ type: "tool_execution_end", isError: false })).kind, "tool_end");

assert.equal(p.parseWorkerEventRecord(JSON.stringify({ type: "message_end", message: null })), null);
assert.equal(p.parseWorkerEventRecord(JSON.stringify({ type: "message_end", message: { role: "user" } })), null);
assert.equal(p.parseWorkerEventRecord(JSON.stringify({ type: "message_end", message: { role: "assistant", content: "not-arr" } })), null);
assert.equal(
	p.parseWorkerEventRecord(JSON.stringify({
		type: "message_end",
		message: {
			role: "assistant",
			content: [
				null,
				{ type: "text", text: 123 },
				{ type: "text", text: "   " },
				{ type: "thinking", thinking: 123 },
				{ type: "thinking", thinking: "  " },
				{ type: "other" },
			],
		},
	})),
	null,
);
assert.equal(
	p.parseWorkerEventRecord(JSON.stringify({
		type: "message_end",
		message: { role: "assistant", errorMessage: "rate limited", usage: { cost: { total: 0.01 } }, content: [] },
	})).kind,
	"error",
);
assert.equal(
	p.parseWorkerEventRecord(JSON.stringify({
		type: "message_end",
		message: { role: "assistant", usage: { cost: null }, content: [{ type: "thinking", thinking: "hmm" }] },
	})).kind,
	"thinking",
);
assert.equal(
	p.parseWorkerEventRecord(JSON.stringify({
		type: "message_end",
		message: { role: "assistant", usage: { cost: { total: "x" } }, content: [{ type: "text", text: "hello" }, { type: "thinking", thinking: "plan" }] },
	})).kind,
	"assistant",
);
assert.equal(p.parseWorkerEventRecord(JSON.stringify({ type: "agent_settled", aborted: true })).summary, "Agent settled (aborted)");
assert.equal(p.parseWorkerEventRecord(JSON.stringify({ type: "agent_settled", aborted: false })).summary, "Agent settled (idle)");

// ── 11. extractTaskTitle ─────────────────────────────────────────────────────
assert.equal(p.extractTaskTitle(null, "fallback-1"), "fallback-1");
assert.equal(p.extractTaskTitle("   ", 42), "");
assert.equal(p.extractTaskTitle("<context_pack>only context</context_pack>", "fb-ctx"), "fb-ctx");
assert.equal(p.extractTaskTitle("<context_pack>only</context_pack>\n#\n- ", 123), "");
assert.equal(p.extractTaskTitle("<context_pack>ctx</context_pack>\n\n###   \n- Fix #31 tonemap pass\nmore", "fb"), "Fix #31 tonemap pass");
assert.equal(p.extractTaskTitle(`## ${"a".repeat(120)}`, "fb"), `${"a".repeat(95)}…`);

// ── 12. deriveSwarmSlug, validateUiBoardTailArgs, parseBoardBuffer seq/kind, filter maxLimit ──
assert.equal(p.deriveSwarmSlug("/repo/Victory", "my-board"), "my-board");
assert.equal(p.deriveSwarmSlug("/repo/Victory", "../bad"), "victory");
assert.equal(p.deriveSwarmSlug("C:\\Users\\thund\\development\\Victory\\", ""), "victory");
assert.equal(p.deriveSwarmSlug("///", ""), "default");
assert.equal(p.deriveSwarmSlug("   ", null), "default");
assert.equal(p.deriveSwarmSlug(null, ""), "default");
assert.equal(p.deriveSwarmSlug("/tmp/!!!", undefined), "default");

assert.equal(p.validateUiBoardTailArgs(null).ok, false);
assert.equal(p.validateUiBoardTailArgs({ board_id: "../bad" }).ok, false);
assert.equal(p.validateUiBoardTailArgs({ board_id: "b1", since_offset: -1 }).ok, false);
assert.equal(p.validateUiBoardTailArgs({ board_id: "b1", limit: p.MAX_UI_BOARD_READ_LIMIT + 1 }).ok, false);
assert.equal(p.validateUiBoardTailArgs({ board_id: "b1", mention: "../bad" }).ok, false);
assert.deepEqual(p.validateUiBoardTailArgs({ board_id: "b1" }), {
	ok: true,
	spec: { boardId: "b1", sinceOffset: 0, limit: p.DEFAULT_UI_BOARD_READ_LIMIT, mention: undefined },
});
assert.deepEqual(
	p.validateUiBoardTailArgs({ board_id: "b1", since_offset: 64, limit: 250, mention: "w1" }),
	{ ok: true, spec: { boardId: "b1", sinceOffset: 64, limit: 250, mention: "w1" } },
);

const richBoard = p.parseBoardBuffer(
	Buffer.from(
		`${JSON.stringify({ id: "e1", seq: 7, kind: "brief", ts: "2026-01-01T00:00:00Z", sender: "coordinator", message: "@w1 do it" })}\n` +
		`${JSON.stringify({ id: "e2", seq: 0, kind: "unknown_kind", ts: "2026-01-01T00:00:01Z", sender: "w1", message: "ok" })}\n`,
	),
	0,
	false,
);
assert.equal(richBoard.entries[0].seq, 7);
assert.equal(richBoard.entries[0].kind, "brief");
assert.equal(richBoard.entries[1].seq, undefined);
assert.equal(richBoard.entries[1].kind, "message");

const manyEntries = Array.from({ length: 150 }, (_, i) => ({ id: `m${i}`, mentions: [] }));
assert.equal(p.filterBoardEntries(manyEntries, { limit: 200 }).entries.length, p.MAX_BOARD_READ_LIMIT);
assert.equal(p.filterBoardEntries(manyEntries, { limit: 200, maxLimit: p.MAX_UI_BOARD_READ_LIMIT }).entries.length, 150);
assert.equal(p.filterBoardEntries(manyEntries, { limit: 120, maxLimit: 0 }).entries.length, p.MAX_BOARD_READ_LIMIT);

// ── 13. evaluateBoardAutoWake (Zero-RAM Dormant @mention Auto-Wake) ──────────
assert.deepEqual(p.evaluateBoardAutoWake(null, [], 0), { actions: [] });
assert.deepEqual(p.evaluateBoardAutoWake({ sender: 42 }, [], 0), { actions: [] });
assert.deepEqual(p.evaluateBoardAutoWake({ sender: "w1", mentions: ["w2"] }, [{ agentId: "w2", status: "done", sessionFile: "/s" }], 0), { actions: [] });
assert.deepEqual(p.evaluateBoardAutoWake({ sender: "coordinator", kind: "brief", mentions: ["w2"] }, [{ agentId: "w2", status: "done", sessionFile: "/s" }], 0), { actions: [] });
assert.deepEqual(p.evaluateBoardAutoWake({ sender: "coordinator", kind: "message", mentions: "nope" }, [], 0), { actions: [] });
assert.deepEqual(p.evaluateBoardAutoWake({ sender: "coordinator", kind: "message", mentions: [] }, "nope", 0), { actions: [] });
assert.deepEqual(p.evaluateBoardAutoWake({ sender: "coordinator", kind: "message", mentions: [] }, [], 0), { actions: [] });
assert.deepEqual(p.evaluateBoardAutoWake({ sender: "coordinator", mentions: [] }, [], 0), { actions: [] });

const wakeCandidates = [
	null,
	{ agentId: 123 },
	{ agentId: "" },
	{ agentId: "w-run", status: "running", sessionFile: "/s1" },
	{ agentId: "w-rpc-idle", status: "idle", persistent: true, sessionFile: "/s2" },
	{ agentId: "w-idle-nonrpc", status: "idle", persistent: false, sessionFile: "/s3" },
	{ agentId: "w-aborted", status: "aborted", sessionFile: "/s4" },
	{ agentId: "w-nosess", status: "done", sessionFile: "   " },
	{ agentId: "w-nosess-type", status: "done", sessionFile: null },
	{ agentId: "w-dormant-1", status: "done", sessionFile: "/s5" },
	{ agentId: "w-dormant-2", status: "error", sessionFile: "/s6" },
];
assert.deepEqual(
	p.evaluateBoardAutoWake(
		{
			sender: "coordinator",
			kind: "message",
			mentions: [
				123,
				"all",
				"coordinator",
				"unknown",
				"w-run",
				"w-rpc-idle",
				"w-idle-nonrpc",
				"w-aborted",
				"w-nosess",
				"w-nosess-type",
				"w-dormant-1",
				"w-dormant-2",
			],
		},
		wakeCandidates,
		p.MAX_CONCURRENT_AGENTS - 1,
	),
	{
		actions: [
			{ type: "send_input", agentId: "w-rpc-idle" },
			{ type: "resume", agentId: "w-dormant-1" },
			{ type: "blocked", agentId: "w-dormant-2", reason: "concurrency_limit" },
		],
	},
);

// Unlimited concurrency override (maxConcurrent === 0) + human "user" sender & worker owner auto-wake + silent skip
assert.equal(p.validatePiSpawnArgs({ instruction: "ok", owner: "../bad" }, 0).ok, false);
assert.equal(p.validatePiSpawnArgs({ instruction: "ok", owner: "Side-Shader-100" }, 0).spec.owner, "side-shader-100");
assert.equal(p.validatePiSpawnArgs({ instruction: "ok" }, 999, 0).ok, true);
assert.equal(p.validatePiResumeArgs({ agent_id: "w1", instruction: "ok" }, 999, 0).ok, true);
assert.deepEqual(
	p.evaluateBoardAutoWake(
		{ sender: "coordinator", kind: "message", silent: true, mentions: ["w-dormant-1"] },
		[{ agentId: "w-dormant-1", status: "done", sessionFile: "/s5" }],
		0,
	),
	{ actions: [] },
);
assert.deepEqual(
	p.evaluateBoardAutoWake(
		{ sender: "side-shader-100", kind: "message", mentions: ["w-owned", "w-other"] },
		[
			{ agentId: "w-owned", owner: "side-shader-100", status: "done", sessionFile: "/s5" },
			{ agentId: "w-other", owner: "side-copilot", status: "done", sessionFile: "/s6" },
		],
		0,
	),
	{ actions: [{ type: "resume", agentId: "w-owned" }] },
);
assert.deepEqual(
	p.evaluateBoardAutoWake(
		{ sender: "user", kind: "message", mentions: ["w-dormant-1"] },
		[{ agentId: "w-dormant-1", status: "done", sessionFile: "/s5" }],
		999,
		0,
	),
	{ actions: [{ type: "resume", agentId: "w-dormant-1" }] },
);

console.log("✓ pi-mcp-policy MC/DC vectors passed");
