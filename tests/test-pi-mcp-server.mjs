#!/usr/bin/env node
// End-to-end integration tests for:
//   1. bin/pi-mcp.cjs (MCP stdio JSON-RPC handshake, tools/list, pi_spawn/pi_wait/
//      pi_status/pi_list/pi_result/pi_abort, context_files pack, pi_board_post/read,
//      pi_models, pi_route)
//   2. antigravity/pi-orchestrator/hooks/enforce-pi-subagent.cjs (PreToolUse CLI)
//   3. agent/extensions/board.ts + guardian.ts board tool activation

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { createMcpDispatcher, runMcpServer } = require(resolve(repoRoot, "bin/pi-mcp.cjs"));

const scratch = mkdtempSync(join(tmpdir(), "pi-mcp-e2e-"));
try {
	const fleetHome = join(scratch, "fleet");
	const workDir = join(scratch, "work");
	mkdirSync(workDir, { recursive: true });
	writeFileSync(join(workDir, "sample.txt"), "line1\nline2\nline3\nline4\n", "utf8");

	// ── 1. In-process dispatcher with stubbed child worker ─────────────────────
	const spawnedCalls = [];
	const dispatcher = createMcpDispatcher({
		fleetHome,
		agentDir: resolve(repoRoot, "agent"),
		spawnChildFn(cliArgs, opts) {
			spawnedCalls.push({ cliArgs, env: opts.env });
			const instIdx = cliArgs.indexOf("--instruction-file");
			const instText = instIdx >= 0 ? readFileSync(cliArgs[instIdx + 1], "utf8") : "";
			// Emit realistic --stream-json events from a tiny node child.
			const script = `
				const mode = process.env.TEST_CHILD_MODE || "ok";
				if (mode === "hang") {
					console.log(JSON.stringify({ type: "start", run_id: "r-hang", id: "hang1", model: "openai-codex/gpt-6.2-sol:low" }));
					setInterval(() => {}, 10_000);
				} else {
					console.log(JSON.stringify({ type: "start", run_id: "r-1", id: "w1", model: "openai-codex/gpt-6.2-sol:medium", events_path: "/tmp/ev.jsonl" }));
					console.log(JSON.stringify({ type: "tool_start", id: "w1", tool: "read", detail: "sample.txt", tool_calls: 1 }));
					console.log(JSON.stringify({ type: "turn", id: "w1", turn: 1, tool_calls: 1, cost_usd: 0.0025 }));
					console.log(JSON.stringify({ type: "result", run_id: "r-1", id: "w1", status: "done", provider: "openai-codex", model: "gpt-6.2-sol", thinking: "medium", turns: 1, tool_calls: 1, cost_usd: 0.0025, result: ${JSON.stringify(`ECHO:${instText.slice(0, 400)}`)} }));
				}
			`;
			return spawn(process.execPath, ["-e", script], {
				cwd: opts.cwd,
				stdio: ["ignore", "pipe", "pipe"],
				env: opts.env,
				windowsHide: true,
			});
		},
	});

	// Initialize + tools/list
	const initResp = await dispatcher.handleJsonRpcMessage({
		id: 1,
		isNotification: false,
		method: "initialize",
		params: { protocolVersion: "2025-03-26" },
	});
	assert.equal(initResp.result.protocolVersion, "2025-03-26");
	assert.equal(initResp.result.serverInfo.name, "pi-orchestrator");

	const listToolsResp = await dispatcher.handleJsonRpcMessage({
		id: 2,
		isNotification: false,
		method: "tools/list",
		params: {},
	});
	const toolNames = listToolsResp.result.tools.map((t) => t.name);
	for (const expected of [
		"pi_spawn", "pi_wait", "pi_status", "pi_list", "pi_result", "pi_abort",
		"pi_board_post", "pi_board_read", "pi_route", "pi_models",
	]) {
		assert.ok(toolNames.includes(expected), `missing MCP tool: ${expected}`);
	}

	// Board post & read
	const postResp = await dispatcher.handleJsonRpcMessage({
		id: 3,
		isNotification: false,
		method: "tools/call",
		params: {
			name: "pi_board_post",
			arguments: { board_id: "wave-test", message: "Start @w1" },
		},
	});
	const postData = JSON.parse(postResp.result.content[0].text);
	assert.equal(postData.entry.seq, 1);
	assert.deepEqual(postData.entry.mentions, ["w1"]);

	const readResp = await dispatcher.handleJsonRpcMessage({
		id: 4,
		isNotification: false,
		method: "tools/call",
		params: {
			name: "pi_board_read",
			arguments: { board_id: "wave-test", mention: "w1" },
		},
	});
	const readData = JSON.parse(readResp.result.content[0].text);
	assert.equal(readData.entries.length, 1);
	assert.equal(readData.last_seq, 1);

	// Spawn with context_files + board_id, then pi_wait + pi_result + pi_list
	const spawnResp = await dispatcher.handleJsonRpcMessage({
		id: 5,
		isNotification: false,
		method: "tools/call",
		params: {
			name: "pi_spawn",
			arguments: {
				id: "w1",
				role: "explorer",
				cwd: workDir,
				board_id: "wave-test",
				context_files: [{ path: "sample.txt", start_line: 2, end_line: 3 }],
				instruction: "Inspect lines",
			},
		},
	});
	const spawnData = JSON.parse(spawnResp.result.content[0].text);
	assert.equal(spawnData.agent_id, "w1");
	assert.equal(spawnData.status, "running");
	assert.deepEqual(spawnData.context_files_attached, ["sample.txt"]);
	assert.ok(spawnedCalls[0].env.PI_BOARD_FILE.endsWith("wave-test.jsonl"));
	assert.equal(spawnedCalls[0].env.PI_BOARD_AGENT_ID, "w1");

	const waitResp = await dispatcher.handleJsonRpcMessage({
		id: 6,
		isNotification: false,
		method: "tools/call",
		params: { name: "pi_wait", arguments: { agent_ids: ["w1"], mode: "all", timeout_ms: 10_000 } },
	});
	const waitData = JSON.parse(waitResp.result.content[0].text);
	assert.equal(waitData.outcome, "settled");
	assert.equal(waitData.settled.length, 1);
	assert.equal(waitData.settled[0].status, "done");
	assert.match(waitData.settled[0].result, /<context_pack>/);
	assert.match(waitData.settled[0].result, /2: line2/);

	const resultResp = await dispatcher.handleJsonRpcMessage({
		id: 7,
		isNotification: false,
		method: "tools/call",
		params: { name: "pi_result", arguments: { agent_id: "w1" } },
	});
	const resultData = JSON.parse(resultResp.result.content[0].text);
	assert.equal(resultData.turns, 1);
	assert.equal(resultData.cost_usd, 0.0025);

	// Hanging child -> pi_wait timeout -> pi_abort
	process.env.TEST_CHILD_MODE = "hang";
	await dispatcher.handleJsonRpcMessage({
		id: 8,
		isNotification: false,
		method: "tools/call",
		params: { name: "pi_spawn", arguments: { id: "hang1", cwd: workDir, instruction: "wait forever" } },
	});
	delete process.env.TEST_CHILD_MODE;

	const timeoutWait = await dispatcher.handleJsonRpcMessage({
		id: 9,
		isNotification: false,
		method: "tools/call",
		params: { name: "pi_wait", arguments: { agent_ids: ["hang1"], timeout_ms: 200 } },
	});
	const timeoutData = JSON.parse(timeoutWait.result.content[0].text);
	assert.equal(timeoutData.outcome, "timeout");
	assert.equal(timeoutData.still_running.length, 1);

	const abortResp = await dispatcher.handleJsonRpcMessage({
		id: 10,
		isNotification: false,
		method: "tools/call",
		params: { name: "pi_abort", arguments: { agent_id: "hang1" } },
	});
	assert.equal(JSON.parse(abortResp.result.content[0].text).status, "aborted");

	// pi_models + pi_route
	const modelsResp = await dispatcher.handleJsonRpcMessage({
		id: 11,
		isNotification: false,
		method: "tools/call",
		params: { name: "pi_models", arguments: {} },
	});
	assert.match(JSON.parse(modelsResp.result.content[0].text).table, /Task routing guide/);

	const routeResp = await dispatcher.handleJsonRpcMessage({
		id: 12,
		isNotification: false,
		method: "tools/call",
		params: { name: "pi_route", arguments: { instruction: "Map callers of parseArgs", role: "explorer", cwd: workDir } },
	});
	assert.equal(routeResp.result.isError, undefined);
	assert.ok(JSON.parse(routeResp.result.content[0].text).decision);

	dispatcher.shutdown();

	// ── 2. Real stdio framing test via PassThrough streams ─────────────────────
	const fakeIn = new PassThrough();
	const fakeOut = new PassThrough();
	let outText = "";
	fakeOut.setEncoding("utf8");
	fakeOut.on("data", (c) => { outText += c; });
	const srvPromise = runMcpServer({ stdin: fakeIn, stdout: fakeOut, fleetHome, agentDir: resolve(repoRoot, "agent") });
	fakeIn.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
	fakeIn.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
	fakeIn.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`);
	fakeIn.end();
	const exitCode = await srvPromise;
	assert.equal(exitCode, 0);
	const lines = outText.trim().split(/\r?\n/).map((l) => JSON.parse(l));
	assert.equal(lines.length, 2);
	assert.equal(lines[0].id, 1);
	assert.equal(lines[0].result.protocolVersion, "2025-06-18");
	assert.equal(lines[1].id, 2);
	assert.deepEqual(lines[1].result, {});

	// ── 3. Antigravity PreToolUse hook CLI end-to-end ──────────────────────────
	const hookScript = resolve(repoRoot, "antigravity/pi-orchestrator/hooks/enforce-pi-subagent.cjs");
	const runHook = (payload, extraEnv = {}) => {
		const r = spawnSync(process.execPath, [hookScript], {
			input: typeof payload === "string" ? payload : JSON.stringify(payload),
			encoding: "utf8",
			env: { ...process.env, PI_BIN_DIR: resolve(repoRoot, "bin"), ...extraEnv },
		});
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout.trim());
	};

	const denyRes = runHook({ toolCall: { id: "t1", name: "invoke_subagent", args: { TypeName: "self", Role: "R", Prompt: "P" } } });
	assert.equal(denyRes.decision, "deny");
	assert.deepEqual(Object.keys(denyRes).sort(), ["decision", "reason"]);

	assert.deepEqual(
		runHook({ toolCall: { id: "t2", name: "invoke_subagent", args: { TypeName: "browser" } } }),
		{ decision: "allow" },
	);
	assert.deepEqual(
		runHook({ toolCall: { id: "t3", name: "invoke_subagent", args: { TypeName: "image-generator" } } }),
		{ decision: "allow" },
	);
	assert.equal(runHook({ toolCall: { id: "t4", name: "swarm", args: { action: "add" } } }).decision, "deny");
	assert.equal(runHook({ toolCall: { id: "t5", name: "run_workflow", args: {} } }).decision, "deny");
	assert.deepEqual(
		runHook({ toolCall: { id: "t6", name: "swarm", args: {} } }, { PI_ALLOW_NATIVE_AGENTS: "1" }),
		{ decision: "allow" },
	);

	// ── 4. board.ts extension + guardian.ts board tool activation ───────────────
	const boardFile = join(scratch, "ext-board.jsonl");
	const extCheck = spawnSync(
		process.execPath,
		[
			"--experimental-strip-types",
			"--no-warnings=DeprecationWarning",
			"--import", pathToFileURL(resolve(repoRoot, "tests/lib/stub-hook-register.mjs")).href,
			"--eval",
			`
			import assert from "node:assert/strict";
			process.env.PI_CODING_AGENT_DIR = ${JSON.stringify(resolve(repoRoot, "agent"))};
			process.env.PI_GUARDIAN_RUN_ID = "board-test-run";
			process.env.PI_GUARDIAN_AGENT_ID = "board-worker";
			process.env.PI_GUARDIAN_AGENT_DIR = ${JSON.stringify(join(scratch, "g-agent"))};
			process.env.PI_GUARDIAN_ROLE = "explorer";
			process.env.PI_BOARD_FILE = ${JSON.stringify(boardFile)};
			process.env.PI_BOARD_AGENT_ID = "board-worker";

			const handlers = new Map();
			const tools = new Map();
			const activeToolSets = [];
			const mockPi = {
				on: (ev, h) => handlers.set(ev, h),
				registerCommand: () => {},
				registerTool: (t) => tools.set(t.name, t),
				sendUserMessage: () => {},
				sendMessage: () => {},
				setActiveTools: (list) => activeToolSets.push([...list]),
			};
			const guardian = await import(${JSON.stringify(pathToFileURL(resolve(repoRoot, "agent/extensions/guardian.ts")).href)});
			guardian.default(mockPi);
			await handlers.get("session_start")({}, { hasUI: false, ui: { setStatus: () => {}, setTitle: () => {} } });
			assert.deepEqual(activeToolSets, [["read", "grep", "find", "ls", "board_post", "board_read"]]);

			const board = await import(${JSON.stringify(pathToFileURL(resolve(repoRoot, "agent/extensions/board.ts")).href)});
			board.default(mockPi);
			assert.ok(tools.has("board_post") && tools.has("board_read"));
			const pRes = await tools.get("board_post").execute("c1", { message: "found bug @coordinator" });
			assert.equal(pRes.details.seq, 1);
			const rRes = await tools.get("board_read").execute("c2", { mention: "coordinator" });
			assert.equal(rRes.details.entries.length, 1);
			`,
		],
		{ encoding: "utf8" },
	);
	assert.equal(extCheck.status, 0, extCheck.stderr || extCheck.stdout);

	console.log("✓ pi-mcp server, Antigravity PreToolUse hook, and board extension e2e passed");
} finally {
	rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
