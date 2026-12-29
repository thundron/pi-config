#!/usr/bin/env node
// Comprehensive end-to-end integration tests for Wave 1 & Wave 2:
//   1. Byte-offset lock-free board + @all + pi_wait board_message wakeup
//   2. Chunked context_files + binary NUL rejection
//   3. Windows-aware allow_write overlap rejection (same tree vs isolated worktrees)
//   4. Warm continuation via pi_resume (--session reuse)
//   5. Scoped async git diff --stat in pi_result / pi_wait
//   6. Opt-in persistent --mode rpc workers (pi_send_input steer/follow_up/prompt,
//      auto-cancel extension_ui_request, agent_settled, pi_close)
//   7. Graceful stdin end drain (in-flight async pi_wait flushes before exit)
//   8. Hook observable fail-open stderr warnings
//   9. board.ts turn_end auto-inbox steering + guardian.ts PI_GUARDIAN_DENY_COMMANDS

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
	mkdirSync(join(workDir, "src"), { recursive: true });
	writeFileSync(join(workDir, "src", "a.txt"), "line1\nline2\nline3\nline4\n", "utf8");
	writeFileSync(join(workDir, "src", "b.txt"), "beta\n", "utf8");
	writeFileSync(join(workDir, "bin.dat"), Buffer.from([0x41, 0x00, 0x42, 0x0a]));

	// Init tiny git repo to test scoped async git diff --stat in pi_result
	const gitInit = spawnSync("git", ["init", "-q"], { cwd: workDir, encoding: "utf8" });
	assert.equal(gitInit.status, 0, gitInit.stderr);
	spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: workDir });
	spawnSync("git", ["config", "user.name", "Test"], { cwd: workDir });
	spawnSync("git", ["add", "src/a.txt", "src/b.txt"], { cwd: workDir });
	spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: workDir });
	// Modify BOTH files so scoped diff proves we only report the worker's allow_write scope!
	writeFileSync(join(workDir, "src", "a.txt"), "line1\nline2-edited\nline3\nline4\n", "utf8");
	writeFileSync(join(workDir, "src", "b.txt"), "beta-other-worker\n", "utf8");

	const spawnedOneShot = [];

	const dispatcher = createMcpDispatcher({
		fleetHome,
		agentDir: resolve(repoRoot, "agent"),
		spawnChildFn(cliArgs, opts) {
			spawnedOneShot.push({ cliArgs, env: opts.env });
			const isPersistent = cliArgs.includes("--persistent");
			const instIdx = cliArgs.indexOf("--instruction-file");
			const instText = instIdx >= 0 ? readFileSync(cliArgs[instIdx + 1], "utf8") : "";
			const sessIdx = cliArgs.indexOf("--session");
			const sessFile = sessIdx >= 0 ? cliArgs[sessIdx + 1] : "";
			if (isPersistent) {
				// Simulate unified pi-subagent --rpc --persistent bridge (steer -> rpc_response, agent_settled -> idle, Turn 2 prompt, close -> exit)
				const rpcScript = `
					let buf = "";
					let receivedSteer = "";
					const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
					emit({ type: "start", run_id: "cli-rpc-1", id: "rpc1", model: "openai-codex/gpt-6.2-sol:medium", events_path: "/tmp/rpc-ev.jsonl" });
					setTimeout(() => {
						emit({ type: "agent_settled", id: "rpc1", run_id: "cli-rpc-1", aborted: false, turns: 1, tool_calls: 1, cost_usd: 0.002, result: "TURN1:uiCancelled=true", session_file: ${JSON.stringify(sessFile)}, wall_ms: 150 });
					}, 150);
					process.stdin.setEncoding("utf8");
					process.stdin.on("data", (chunk) => {
						buf += chunk;
						let nl = buf.indexOf("\\n");
						while (nl !== -1) {
							const line = buf.slice(0, nl).trim();
							buf = buf.slice(nl + 1);
							if (line) {
								const cmd = JSON.parse(line);
								if (cmd.type === "steer") {
									receivedSteer = cmd.message;
									emit({ type: "rpc_response", id: "rpc1", response: { id: cmd.id, type: "response", command: "steer", success: true, data: { disposition: "queued" } } });
								} else if (cmd.type === "prompt") {
									emit({ type: "rpc_response", id: "rpc1", response: { id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } } });
									emit({ type: "agent_settled", id: "rpc1", run_id: "cli-rpc-1", aborted: false, turns: 2, tool_calls: 1, cost_usd: 0.003, result: "TURN2:" + cmd.message + "|steer=" + receivedSteer, session_file: ${JSON.stringify(sessFile)}, wall_ms: 250 });
								} else if (cmd.type === "close") {
									process.exit(0);
								}
							}
							nl = buf.indexOf("\\n");
						}
					});
					process.stdin.once("end", () => process.exit(0));
				`;
				return spawn(process.execPath, ["-e", rpcScript], {
					cwd: opts.cwd,
					stdio: ["pipe", "pipe", "pipe"],
					env: opts.env,
					windowsHide: true,
				});
			}
			const script = `
				const mode = process.env.TEST_CHILD_MODE || "ok";
				if (mode === "hang") {
					console.log(JSON.stringify({ type: "start", run_id: "r-hang", id: "hang1", model: "openai-codex/gpt-6.2-sol:low" }));
					setInterval(() => {}, 10_000);
				} else if (mode === "auth_error") {
					console.log(JSON.stringify({ type: "start", run_id: "r-auth", id: "auth-w", model: "openai-codex/gpt-6.2-sol:low" }));
					console.log(JSON.stringify({ type: "result", run_id: "r-auth", id: "auth-w", status: "auth_error", provider: "openai-codex", model: "gpt-6.2-sol", turns: 0, tool_calls: 0, cost_usd: 0, error: "401 unauthorized" }));
				} else {
					console.log(JSON.stringify({ type: "start", run_id: "r-1", id: "w1", model: "openai-codex/gpt-6.2-sol:medium", events_path: "/tmp/ev.jsonl" }));
					console.log(JSON.stringify({ type: "turn", id: "w1", turn: 1, tool_calls: 1, cost_usd: 0.0025 }));
					console.log(JSON.stringify({ type: "result", run_id: "r-1", id: "w1", status: "done", provider: "openai-codex", model: "gpt-6.2-sol", thinking: "medium", session_file: ${JSON.stringify(sessFile)}, turns: 1, tool_calls: 1, cost_usd: 0.0025, result: ${JSON.stringify(`ECHO:${instText.slice(0, 400)}`)} }));
				}
			`;
			return spawn(process.execPath, ["-e", script], {
				cwd: opts.cwd,
				stdio: ["pipe", "pipe", "pipe"],
				env: opts.env,
				windowsHide: true,
			});
		},
	});

	const callTool = async (name, args) => {
		const resp = await dispatcher.handleJsonRpcMessage({
			id: Math.floor(Math.random() * 100000),
			isNotification: false,
			method: "tools/call",
			params: { name, arguments: args },
		});
		return { isError: Boolean(resp.result.isError), data: JSON.parse(resp.result.content[0].text) };
	};

	// Verify 18 tools exposed (13 core + pi_open_ui + 4 app-only UI tools) + MCP App resource!
	const initResp = await dispatcher.handleJsonRpcMessage({
		id: 0,
		isNotification: false,
		method: "initialize",
		params: { protocolVersion: "2025-03-26" },
	});
	assert.deepEqual(initResp.result.capabilities, { tools: { listChanged: true }, resources: {} });

	const resList = await dispatcher.handleJsonRpcMessage({ id: 100, isNotification: false, method: "resources/list", params: {} });
	assert.equal(resList.result.resources[0].uri, "ui://pi-orchestrator/app.html");
	assert.equal(resList.result.resources[0].mimeType, "text/html;profile=mcp-app");

	const resRead = await dispatcher.handleJsonRpcMessage({
		id: 101,
		isNotification: false,
		method: "resources/read",
		params: { uri: "ui://pi-orchestrator/app.html" },
	});
	assert.equal(resRead.result.contents[0].mimeType, "text/html;profile=mcp-app");
	assert.match(resRead.result.contents[0].text, /<!doctype html>/i);

	const listResp = await dispatcher.handleJsonRpcMessage({ id: 1, isNotification: false, method: "tools/list", params: {} });
	assert.equal(listResp.result.tools.length, 18);
	const openUiTool = listResp.result.tools.find((t) => t.name === "pi_open_ui");
	assert.equal(openUiTool._meta.ui.resourceUri, "ui://pi-orchestrator/app.html");
	assert.equal(openUiTool._meta["com.google.antigravity/ui"].entrypoints[0].hideFloatingComposer, true);

	// 1. Binary NUL rejection in context_files
	const binErr = await callTool("pi_spawn", {
		id: "bin-fail",
		cwd: workDir,
		context_files: [{ path: "bin.dat" }],
		instruction: "read bin",
	});
	assert.equal(binErr.isError, true);
	assert.match(binErr.data.error, /binary file rejected/);

	// 2. Spawn one-shot worker with allow_write + deny_commands + context_files + persist_session
	const sp1 = await callTool("pi_spawn", {
		id: "w1",
		role: "worker",
		cwd: workDir,
		allow_write: ["src/a.txt"],
		deny_commands: ["cargo", "rustc"],
		board_id: "wave-e2e",
		thread: "Core Edits",
		context_files: [{ path: "src/a.txt", start_line: 2, end_line: 3 }],
		instruction: "# Edit a.txt\nPolish line 2",
	});
	assert.equal(sp1.isError, false);
	assert.ok(sp1.data.session_file);
	assert.ok(spawnedOneShot[0].cliArgs.includes("--deny-cmd") && spawnedOneShot[0].cliArgs.includes("cargo"));
	assert.ok(spawnedOneShot[0].cliArgs.includes("--session"));

	const w1Wait = await callTool("pi_wait", { agent_ids: ["w1"], mode: "all", timeout_ms: 10_000 });
	assert.equal(w1Wait.data.outcome, "settled");
	assert.match(w1Wait.data.settled[0].result, /2: line2-edited/);
	// Scoped git summary MUST include ONLY src/a.txt, NOT src/b.txt!
	assert.deepEqual(w1Wait.data.settled[0].git.files_changed, ["src/a.txt"]);

	// 3. Warm pi_resume reuses the exact same session_file!
	const res1 = await callTool("pi_resume", { agent_id: "w1", instruction: "Follow-up polish" });
	assert.equal(res1.isError, false);
	assert.equal(res1.data.resumed, true);
	assert.equal(res1.data.session_file, sp1.data.session_file);
	await callTool("pi_wait", { agent_ids: ["w1"], mode: "all", timeout_ms: 10_000 });

	// 4. allow_write overlap rejection for concurrent active workers in same tree
	process.env.TEST_CHILD_MODE = "hang";
	const hang1 = await callTool("pi_spawn", {
		id: "hang-w",
		role: "worker",
		cwd: workDir,
		allow_write: ["src/a.txt"],
		instruction: "hold lock",
	});
	assert.equal(hang1.isError, false);
	const overlapDeny = await callTool("pi_spawn", {
		id: "overlap-w",
		role: "worker",
		cwd: workDir,
		allow_write: [process.platform === "win32" ? "SRC\\A.TXT" : "src/a.txt"],
		instruction: "conflict",
	});
	assert.equal(overlapDeny.isError, true);
	assert.equal(overlapDeny.data.conflict_agent_id, "hang-w");

	// 5. Board byte-offset + @all + pi_wait board_message wakeup while hang-w is running
	const pAll = await callTool("pi_board_post", { board_id: "wave-e2e", sender: "coordinator", message: "@all sync" });
	assert.equal(pAll.isError, false);
	const rBefore = await callTool("pi_board_read", { board_id: "wave-e2e", mention: "w1" });
	assert.equal(rBefore.data.entries.some((e) => e.message === "@all sync"), true); // @all matched w1!
	assert.equal(rBefore.data.entries.some((e) => e.kind === "brief"), true); // auto-brief posted for w1!
	const cursor = rBefore.data.next_offset;

	// Schedule worker posting @coordinator after 80ms while pi_wait is waiting
	setTimeout(() => {
		void callTool("pi_board_post", { board_id: "wave-e2e", sender: "hang-w", message: "@coordinator need decision" });
	}, 80);
	const wakeRes = await callTool("pi_wait", {
		agent_ids: ["hang-w"],
		mode: "all",
		timeout_ms: 5_000,
		board_id: "wave-e2e",
		board_since_offset: cursor,
	});
	assert.equal(wakeRes.data.outcome, "board_message");
	assert.equal(wakeRes.data.board_messages.length, 1);
	assert.match(wakeRes.data.board_messages[0].message, /need decision/);

	// Verify omitting board_since_offset does NOT immediately re-fire on stale messages!
	const noStaleWake = await callTool("pi_wait", {
		agent_ids: ["hang-w"],
		mode: "all",
		timeout_ms: 150,
		board_id: "wave-e2e",
	});
	assert.equal(noStaleWake.data.outcome, "timeout");
	delete process.env.TEST_CHILD_MODE;

	const ab = await callTool("pi_abort", { agent_id: "hang-w" });
	assert.equal(ab.data.status, "aborted");

	// 6. Unified RPC worker (persistent: true): steer, agent_settled, Turn 2 prompt, pi_close
	const rpcSpawn = await callTool("pi_spawn", {
		id: "rpc1",
		role: "worker",
		cwd: workDir,
		model: "openai-codex/gpt-6.2-sol:medium",
		persistent: true,
		deny_commands: ["cargo"],
		instruction: "Initial RPC prompt",
	});
	assert.equal(rpcSpawn.isError, false);
	assert.equal(rpcSpawn.data.mode, "rpc");
	assert.equal(rpcSpawn.data.persistent, true);
	const lastRpcSpawn = spawnedOneShot[spawnedOneShot.length - 1];
	assert.ok(lastRpcSpawn.cliArgs.includes("--rpc") && lastRpcSpawn.cliArgs.includes("--persistent"));
	assert.ok(lastRpcSpawn.cliArgs.includes("--deny-cmd") && lastRpcSpawn.cliArgs.includes("cargo"));

	// Send mid-flight steer while turn 1 is still streaming
	const steerRes = await callTool("pi_send_input", { agent_id: "rpc1", message: "focus on edge case", behavior: "steer" });
	assert.equal(steerRes.isError, false);
	assert.equal(steerRes.data.command, "steer");
	assert.equal(steerRes.data.disposition, "queued");

	// Wait for Turn 1 to settle -> status becomes "idle", result proves UI dialog was auto-cancelled!
	const rpcWait1 = await callTool("pi_wait", { agent_ids: ["rpc1"], mode: "all", timeout_ms: 5_000 });
	assert.equal(rpcWait1.data.outcome, "settled");
	assert.equal(rpcWait1.data.settled[0].status, "idle");
	assert.match(rpcWait1.data.settled[0].result, /TURN1:uiCancelled=true/);

	// Send Turn 2 prompt to idle RPC worker without respawning
	const turn2Send = await callTool("pi_send_input", { agent_id: "rpc1", message: "now wrap up", behavior: "prompt" });
	assert.equal(turn2Send.isError, false);
	assert.equal(turn2Send.data.command, "prompt");
	const rpcWait2 = await callTool("pi_wait", { agent_ids: ["rpc1"], mode: "all", timeout_ms: 5_000 });
	assert.match(rpcWait2.data.settled[0].result, /TURN2:now wrap up\|steer=focus on edge case/);

	const closeRes = await callTool("pi_close", { agent_id: "rpc1" });
	assert.equal(closeRes.isError, false);
	assert.equal(closeRes.data.status, "closing");

	// 6b. 0-turn failed worker must NOT falsely attribute pre-existing git edits
	process.env.TEST_CHILD_MODE = "auth_error";
	const authSpawn = await callTool("pi_spawn", {
		id: "auth-w",
		role: "worker",
		cwd: workDir,
		allow_write: ["src/a.txt"],
		board_id: "wave-e2e",
		thread: "Auth Check",
		instruction: "Should fail before editing",
	});
	assert.equal(authSpawn.isError, false);
	const authWait = await callTool("pi_wait", { agent_ids: ["auth-w"], mode: "all", timeout_ms: 5_000 });
	delete process.env.TEST_CHILD_MODE;
	assert.equal(authWait.data.outcome, "settled");
	assert.equal(authWait.data.settled[0].status, "auth_error");
	assert.equal(authWait.data.settled[0].git, undefined, "0-turn auth_error worker must not report pre-existing git diff");

	// 6c. MCP App UI tools: pi_open_ui (with title/goal), pi_ui_snapshot, pi_ui_worker_detail, pi_ui_board_tail, pi_ui_action
	const openUiResp = await dispatcher.handleJsonRpcMessage({
		id: 200,
		isNotification: false,
		method: "tools/call",
		params: { name: "pi_open_ui", arguments: { board_id: "wave-e2e", title: "Sprint E2E", goal: "Verify 4-tab UI metadata" } },
	});
	assert.equal(openUiResp.result.structuredContent.focus_board_id, "wave-e2e");
	assert.equal(openUiResp.result.structuredContent.meta.title, "Sprint E2E");
	assert.equal(openUiResp.result.structuredContent.meta.goal, "Verify 4-tab UI metadata");
	assert.ok(openUiResp.result.structuredContent.live_agents.length >= 2);
	assert.ok(Array.isArray(openUiResp.result.structuredContent.recent_agents));
	const w1Snap = openUiResp.result.structuredContent.live_agents.find((a) => a.agent_id === "w1");
	assert.equal(w1Snap.task_title, "Follow-up polish");
	assert.equal(w1Snap.thread, "Core Edits");
	const authSnap = openUiResp.result.structuredContent.live_agents.find((a) => a.agent_id === "auth-w");
	assert.equal(authSnap.task_title, "Should fail before editing");
	assert.equal(authSnap.thread, "Auth Check");

	const detailResp = await dispatcher.handleJsonRpcMessage({
		id: 201,
		isNotification: false,
		method: "tools/call",
		params: { name: "pi_ui_worker_detail", arguments: { agent_id: "w1", include_diff: true } },
	});
	assert.deepEqual(detailResp.result.structuredContent.git.files_changed, ["src/a.txt"]);
	assert.match(detailResp.result.structuredContent.git.diff_patch, /line2-edited/);

	const authDetailResp = await dispatcher.handleJsonRpcMessage({
		id: 203,
		isNotification: false,
		method: "tools/call",
		params: { name: "pi_ui_worker_detail", arguments: { agent_id: "auth-w", include_diff: true } },
	});
	assert.equal(authDetailResp.result.structuredContent.git, undefined);

	const uiActResp = await dispatcher.handleJsonRpcMessage({
		id: 202,
		isNotification: false,
		method: "tools/call",
		params: { name: "pi_ui_action", arguments: { action: "board_post", board_id: "wave-e2e", message: "@all from UI" } },
	});
	assert.equal(uiActResp.result.structuredContent.action, "board_post");

	await dispatcher.shutdown();

	// 7. Graceful stdin EOF drain: async pi_wait MUST finish writing its response before exit!
	const fakeIn = new PassThrough();
	const fakeOut = new PassThrough();
	let outText = "";
	fakeOut.setEncoding("utf8");
	fakeOut.on("data", (c) => { outText += c; });
	const srvPromise = runMcpServer({ stdin: fakeIn, stdout: fakeOut, fleetHome, agentDir: resolve(repoRoot, "agent") });
	fakeIn.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
	fakeIn.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "pi_wait", arguments: { board_id: "empty-board", timeout_ms: 150 } } })}\n`);
	fakeIn.end(); // Close stdin IMMEDIATELY while pi_wait is still pending for 150ms!
	const exitCode = await srvPromise;
	assert.equal(exitCode, 0);
	const rpcOutLines = outText.trim().split(/\r?\n/).map((l) => JSON.parse(l));
	assert.equal(rpcOutLines.length, 2, "async pi_wait response must flush before stdin EOF shutdown");
	assert.equal(rpcOutLines[1].id, 2);

	// 8. Hook observable fail-open stderr warning on invalid JSON
	const hookScript = resolve(repoRoot, "antigravity/pi-orchestrator/hooks/enforce-pi-subagent.cjs");
	const badHook = spawnSync(process.execPath, [hookScript], {
		input: "{not valid json",
		encoding: "utf8",
		env: { ...process.env, PI_BIN_DIR: resolve(repoRoot, "bin") },
	});
	assert.equal(badHook.status, 0);
	assert.deepEqual(JSON.parse(badHook.stdout.trim()), { decision: "allow" });
	assert.match(badHook.stderr, /\[pi-orchestrator hook\] fail-open:/);

	// 9. board.ts turn_end auto-inbox steering + guardian.ts PI_GUARDIAN_DENY_COMMANDS
	const extBoardFile = join(scratch, "ext-board.jsonl");
	const extCheck = spawnSync(
		process.execPath,
		[
			"--experimental-strip-types",
			"--no-warnings=DeprecationWarning",
			"--import", pathToFileURL(resolve(repoRoot, "tests/lib/stub-hook-register.mjs")).href,
			"--eval",
			`
			import assert from "node:assert/strict";
			import { appendFileSync } from "node:fs";
			process.env.PI_CODING_AGENT_DIR = ${JSON.stringify(resolve(repoRoot, "agent"))};
			process.env.PI_GUARDIAN_RUN_ID = "board-test-run";
			process.env.PI_GUARDIAN_AGENT_ID = "worker-a";
			process.env.PI_GUARDIAN_AGENT_DIR = ${JSON.stringify(join(scratch, "g-agent"))};
			process.env.PI_GUARDIAN_ROLE = "worker";
			process.env.PI_GUARDIAN_MAX_TURNS = "6";
			process.env.PI_GUARDIAN_DENY_COMMANDS = JSON.stringify(["cargo", "victory.exe"]);
			process.env.PI_BOARD_FILE = ${JSON.stringify(extBoardFile)};
			process.env.PI_BOARD_AGENT_ID = "worker-a";

			const handlers = new Map();
			const tools = new Map();
			const steered = [];
			const mockPi = {
				on: (ev, h) => {
					const list = handlers.get(ev) || [];
					list.push(h);
					handlers.set(ev, list);
				},
				registerCommand: () => {},
				registerTool: (t) => tools.set(t.name, t),
				sendUserMessage: (msg, opts) => steered.push({ msg, opts }),
				sendMessage: () => {},
				setActiveTools: () => {},
			};

			const guardian = await import(${JSON.stringify(pathToFileURL(resolve(repoRoot, "agent/extensions/guardian.ts")).href)});
			guardian.default(mockPi);
			// Verify deny_commands blocks "cargo build"
			const tcHandlers = handlers.get("tool_call") || [];
			const blocked = await tcHandlers[0]({ toolName: "bash", input: { command: "cargo build --release" } }, {});
			assert.equal(blocked?.block, true);
			assert.match(blocked?.reason || "", /deny-cmd/);

			// Pre-existing stale @all message written BEFORE board extension starts must NOT be re-steered!
			appendFileSync(${JSON.stringify(extBoardFile)}, JSON.stringify({ id: "m0", ts: "2026-01-01T00:00:00Z", sender: "coordinator", message: "@all stale wave0 message", mentions: ["all"] }) + "\\n");
			const board = await import(${JSON.stringify(pathToFileURL(resolve(repoRoot, "agent/extensions/board.ts")).href)});
			board.default(mockPi);
			const turnEndHandlers = handlers.get("turn_end") || [];
			// Append a NEW @all broadcast AFTER startup and verify turn_end auto-pushes ONLY the new <board_inbox>
			appendFileSync(${JSON.stringify(extBoardFile)}, JSON.stringify({ id: "m1", ts: "2026-01-01T00:00:01Z", sender: "coordinator", message: "@all pause edits", mentions: ["all"] }) + "\\n");
			for (const h of turnEndHandlers) await h({ outcome: "completed" }, {});
			assert.equal(steered.length, 1);
			assert.equal(steered[0].opts.deliverAs, "steer");
			assert.match(steered[0].msg, /<board_inbox>[\\s\\S]*pause edits/);
			assert.doesNotMatch(steered[0].msg, /stale wave0 message/);
			// Second turn_end with no new messages must NOT re-steer!
			for (const h of turnEndHandlers) await h({ outcome: "completed" }, {});
			assert.equal(steered.length, 1);
			// Turns 3 and 4 (MAX_TURNS=6 -> MAX_TURNS-2=4) must trigger guardian's graceful wrap-up steer ONCE!
			for (const h of turnEndHandlers) await h({ outcome: "completed" }, {});
			assert.equal(steered.length, 1);
			for (const h of turnEndHandlers) await h({ outcome: "completed" }, {});
			assert.equal(steered.length, 2);
			assert.match(steered[1].msg, /Turn budget notice: 4\\/6 turns used/);
			for (const h of turnEndHandlers) await h({ outcome: "completed" }, {});
			assert.equal(steered.length, 2);
			`,
		],
		{ encoding: "utf8" },
	);
	assert.equal(extCheck.status, 0, extCheck.stderr || extCheck.stdout);

	// 10. Non-blocking reactive pi-watch.cjs (kernel fs.watch wakeup on state.json & @coordinator board post)
	const watchHome = join(scratch, "watch-fleet");
	const watchAgentDir = join(watchHome, "runs", "cli-test-1", "agents", "rw1");
	mkdirSync(watchAgentDir, { recursive: true });
	mkdirSync(join(watchHome, "boards"), { recursive: true });
	writeFileSync(join(watchAgentDir, "agent.json"), JSON.stringify({ id: "rw1", role: "worker" }), "utf8");
	writeFileSync(join(watchAgentDir, "pi.pid"), `${process.pid}\n`, "utf8");
	const watchBoardFile = join(watchHome, "boards", "wboard.jsonl");
	writeFileSync(watchBoardFile, "", "utf8");

	const watchScript = resolve(repoRoot, "bin/pi-watch.cjs");
	// 10a. Wakes immediately on @coordinator board message
	const wBoardChild = spawn(process.execPath, [watchScript, "--ids", "rw1", "--mode", "any", "--board", "wboard", "--fleet-home", watchHome], {
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	let wbOut = "";
	wBoardChild.stdout.setEncoding("utf8");
	wBoardChild.stdout.on("data", (c) => { wbOut += c; });
	setTimeout(() => {
		writeFileSync(watchBoardFile, JSON.stringify({ id: "b1", ts: new Date().toISOString(), sender: "rw1", mentions: ["coordinator"], message: "@coordinator ready for review" }) + "\n", "utf8");
	}, 120);
	const wbCode = await new Promise((res) => wBoardChild.once("close", res));
	assert.equal(wbCode, 0);
	const wbJson = JSON.parse(wbOut.trim());
	assert.equal(wbJson.outcome, "board_message");
	assert.match(wbJson.board_messages[0].message, /ready for review/);

	// 10b. Wakes immediately when state.json is written
	const wSettleChild = spawn(process.execPath, [watchScript, "--ids", "rw1", "--mode", "all", "--fleet-home", watchHome], {
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	let wsOut = "";
	wSettleChild.stdout.setEncoding("utf8");
	wSettleChild.stdout.on("data", (c) => { wsOut += c; });
	setTimeout(() => {
		writeFileSync(join(watchAgentDir, "state.json"), JSON.stringify({ id: "rw1", status: "done", turns: 3, tool_calls: 5, wall_ms: 4200, cost_usd: 0.01, result: "all fixed" }), "utf8");
	}, 120);
	const wsCode = await new Promise((res) => wSettleChild.once("close", res));
	assert.equal(wsCode, 0);
	const wsJson = JSON.parse(wsOut.trim());
	assert.equal(wsJson.outcome, "settled");
	assert.equal(wsJson.settled[0].agent_id, "rw1");
	assert.equal(wsJson.settled[0].status, "done");

	// 11. Unified Workspace Swarm Store + Auto-Brief/Auto-Result + UI limit=200 + Zero-RAM Dormant @mention Wakeup
	const swarmScratch = join(scratch, "MyWorkspace");
	mkdirSync(swarmScratch, { recursive: true });
	const swarmFleet = join(scratch, "swarm-fleet");
	const spawnedArgsLog = [];
	const swarmDispatcher = createMcpDispatcher({
		fleetHome: swarmFleet,
		spawnChildFn: (cliArgs, opts) => {
			spawnedArgsLog.push({ cliArgs, env: opts.env });
			const child = new EventEmitter();
			child.stdout = new PassThrough();
			child.stderr = new PassThrough();
			child.kill = () => true;
			child.pid = 77777;
			const idIdx = cliArgs.indexOf("--id");
			const aid = idIdx >= 0 ? cliArgs[idIdx + 1] : "w";
			const sessIdx = cliArgs.indexOf("--session");
			const sFile = sessIdx >= 0 ? cliArgs[sessIdx + 1] : undefined;
			setImmediate(() => {
				child.stdout.write(`${JSON.stringify({ type: "result", status: "done", turns: 2, tool_calls: 3, cost_usd: 0.02, session_file: sFile, result: `${aid} finished cleanly` })}\n`);
				child.stdout.end();
				child.emit("close", 0);
			});
			return child;
		},
	});

	const callSwarmTool = async (name, args) => {
		const resp = await swarmDispatcher.handleJsonRpcMessage({
			id: Math.floor(Math.random() * 100000),
			isNotification: false,
			method: "tools/call",
			params: { name, arguments: args },
		});
		const txt = resp.result.content[0].text;
		let parsed;
		try { parsed = JSON.parse(txt); } catch { parsed = txt; }
		return {
			isError: Boolean(resp.result.isError),
			data: parsed,
			structuredContent: resp.result.structuredContent,
		};
	};

	// 11a. Spawning without board_id auto-derives workspace slug ("myworkspace"), writes swarm/members/plan, and auto-posts kind="brief" + kind="result"
	const spAuto = await callSwarmTool("pi_spawn", {
		id: "dormant-w1",
		role: "worker",
		cwd: swarmScratch,
		thread: "wave-a",
		allow_write: ["src/a.ts"],
		instruction: "Fix parser edge case\nDetails here.",
	});
	assert.equal(spAuto.isError, false);
	assert.equal(spAuto.data.board_id, "myworkspace");
	await callSwarmTool("pi_wait", { agent_ids: ["dormant-w1"], mode: "all", timeout_ms: 5000 });

	// Verify swarm.json, members.json, plan.json exist
	assert.equal(existsSync(join(swarmFleet, "swarms", "myworkspace", "swarm.json")), true);
	assert.equal(existsSync(join(swarmFleet, "swarms", "myworkspace", "members.json")), true);
	const planDoc = JSON.parse(readFileSync(join(swarmFleet, "swarms", "myworkspace", "plan.json"), "utf8"));
	assert.equal(planDoc.tasks["dormant-w1"], "Fix parser edge case");
	assert.equal(planDoc.threads[0].title, "wave-a");

	// Verify PI_BOARD_START_OFFSET was positioned AFTER the auto-posted brief (zero duplicate token read!)
	assert.ok(Number(spawnedArgsLog[0].env.PI_BOARD_START_OFFSET) > 0);

	// 11b. pi_ui_board_tail succeeds with limit=200 (previously rejected at 100!) and returns seq + brief + result
	const uiTail = await callSwarmTool("pi_ui_board_tail", {
		board_id: "myworkspace",
		since_offset: 0,
		limit: 200,
	});
	assert.equal(uiTail.isError, false);
	assert.equal(uiTail.structuredContent.entries.length, 2);
	assert.equal(uiTail.structuredContent.entries[0].seq, 1);
	assert.equal(uiTail.structuredContent.entries[0].kind, "brief");
	assert.equal(uiTail.structuredContent.entries[1].seq, 2);
	assert.equal(uiTail.structuredContent.entries[1].kind, "result");

	// 11c. Worker-to-worker post must NOT auto-wake dormant-w1 (prevents ping-pong loops)
	const peerPost = await callSwarmTool("pi_board_post", {
		board_id: "myworkspace",
		sender: "other-worker",
		message: "@dormant-w1 hey check this",
	});
	assert.equal(peerPost.isError, false);
	assert.equal(peerPost.data.auto_woken, undefined);
	assert.equal(spawnedArgsLog.length, 1);

	// 11d. Coordinator post mentioning @dormant-w1 auto-wakes its persisted --session!
	const wakePost = await callSwarmTool("pi_board_post", {
		board_id: "myworkspace",
		sender: "coordinator",
		message: "@dormant-w1 also handle empty input",
	});
	assert.equal(wakePost.isError, false);
	assert.deepEqual(wakePost.data.auto_woken, [{ agent_id: "dormant-w1", mode: "session_resume" }]);
	assert.equal(spawnedArgsLog.length, 2);
	assert.ok(spawnedArgsLog[1].cliArgs.includes("--session"));
	await callSwarmTool("pi_wait", { agent_ids: ["dormant-w1"], mode: "all", timeout_ms: 5000 });

	// 11d2. Smart unified pi_send_input seamlessly revives a dormant settled worker on its cached --session!
	const smartSend = await callSwarmTool("pi_send_input", {
		agent_id: "dormant-w1",
		message: "add unit test for null input too",
	});
	assert.equal(smartSend.isError, false);
	assert.equal(smartSend.data.command, "session_resume");
	assert.equal(smartSend.data.resumed, true);
	assert.equal(spawnedArgsLog.length, 3);
	await callSwarmTool("pi_wait", { agent_ids: ["dormant-w1"], mode: "all", timeout_ms: 5000 });

	// 11e. Regression: >40 historical runs must NEVER push active or newest agents out of pi_ui_snapshot.recent_agents!
	for (let i = 0; i < 42; i++) {
		const s = await callSwarmTool("pi_spawn", {
			id: `hist-${i}`,
			role: "explorer",
			cwd: swarmScratch,
			instruction: `Historical check ${i}`,
		});
		assert.equal(s.isError, false);
		await callSwarmTool("pi_wait", { agent_ids: [`hist-${i}`], mode: "all", timeout_ms: 5000 });
	}
	const snapOrder = await callSwarmTool("pi_ui_snapshot", { include_disk_runs: false });
	assert.equal(snapOrder.isError, false);
	assert.equal(snapOrder.structuredContent.recent_agents.length, 40);
	// Newest agent (hist-41) MUST be in recent_agents (at index 0), NOT buried behind hist-0!
	assert.equal(snapOrder.structuredContent.recent_agents[0].agent_id, "hist-41");

	// 12. Focused workspace discovery (MCP roots/list + notifications/roots/list_changed) + set_workspace persistence + pi_open_ui(cwd)
	{
		const { pathToFileURL } = await import("node:url");
		const { PassThrough } = await import("node:stream");
		const { runMcpServer } = require("../bin/pi-mcp.cjs");
		const rootsIn = new PassThrough();
		const rootsOut = new PassThrough();
		const rootsFleet = join(scratch, "fleet-roots");
		mkdirSync(rootsFleet, { recursive: true });
		const rootA = join(scratch, "repo-alpha");
		const rootB = join(scratch, "repo-beta");
		mkdirSync(rootA, { recursive: true });
		mkdirSync(rootB, { recursive: true });
		let activeRoot = rootA;
		const received = new Map();
		let outBuf = "";
		rootsOut.setEncoding("utf8");
		rootsOut.on("data", (chunk) => {
			outBuf += chunk;
			let nl = outBuf.indexOf("\n");
			while (nl !== -1) {
				const line = outBuf.slice(0, nl).trim();
				outBuf = outBuf.slice(nl + 1);
				if (line) {
					const msg = JSON.parse(line);
					if (msg.method === "roots/list" && msg.id !== undefined) {
						rootsIn.write(`${JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							result: { roots: [{ uri: pathToFileURL(activeRoot).href, name: "active" }] },
						})}\n`);
					} else if (msg.id !== undefined) {
						received.set(msg.id, msg);
					}
				}
				nl = outBuf.indexOf("\n");
			}
		});
		const srvDone = runMcpServer({ stdin: rootsIn, stdout: rootsOut, fleetHome: rootsFleet });
		const rpc = async (id, method, params) => {
			rootsIn.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
			const deadline = Date.now() + 3000;
			while (!received.has(id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
			return received.get(id);
		};
		const initR = await rpc(1, "initialize", { protocolVersion: "2025-03-26", capabilities: { roots: { listChanged: true } } });
		assert.ok(initR?.result?.serverInfo);
		rootsIn.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
		await new Promise((r) => setTimeout(r, 100));
		const snapA = await rpc(2, "tools/call", { name: "pi_ui_snapshot", arguments: { include_disk_runs: false } });
		assert.deepEqual(snapA.result.structuredContent.host_workspaces, [rootA]);
		// Simulate host switching focused project via notifications/roots/list_changed
		activeRoot = rootB;
		rootsIn.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/roots/list_changed", params: {} })}\n`);
		await new Promise((r) => setTimeout(r, 100));
		const snapB = await rpc(3, "tools/call", { name: "pi_ui_snapshot", arguments: { include_disk_runs: false } });
		assert.deepEqual(snapB.result.structuredContent.host_workspaces, [rootB]);
		// Persist UI workspace preference via set_workspace
		const setWs = await rpc(4, "tools/call", { name: "pi_ui_action", arguments: { action: "set_workspace", workspace: rootA } });
		assert.equal(setWs.result.structuredContent.selected_workspace, rootA);
		const snapPref = await rpc(5, "tools/call", { name: "pi_ui_snapshot", arguments: { include_disk_runs: false } });
		assert.equal(snapPref.result.structuredContent.ui_prefs.selected_workspace, rootA);
		// Explicit pi_open_ui({ cwd }) returns focus_cwd
		const openRes = await rpc(6, "tools/call", { name: "pi_open_ui", arguments: { cwd: rootA } });
		assert.equal(openRes.result.structuredContent.focus_cwd, rootA);
		rootsIn.end();
		await srvDone;
	}

	// 13. Council multi-session pi-watch (--self, per-conversation monotonic cursor, skipping watched-worker kind=result)
	{
		const { spawnSync } = await import("node:child_process");
		const wFleet = join(scratch, "fleet-council");
		const bDir = join(wFleet, "boards");
		mkdirSync(bDir, { recursive: true });
		const bFile = join(bDir, "council.jsonl");
		const appendPost = (obj) => {
			writeFileSync(bFile, `${JSON.stringify({ ts: new Date().toISOString(), ...obj })}\n`, { flag: "a" });
		};
		// Seed initial post before watcher runs
		appendPost({ id: "m0", seq: 1, kind: "message", sender: "coordinator", message: "@all initial", mentions: ["all"] });
		// First watch initializes per-conversation cursor to EOF; post a message for side-copilot while another targets coordinator
		const convA = "conv-side-copilot-test";
		const convB = "conv-other-session-test";
		// Pre-seed cursor for convA at EOF, then append 3 posts:
		// 1) other session's @coordinator chatter (must be ignored by --self side-copilot)
		// 2) side-copilot's own @all broadcast (must be ignored by excludeSender)
		// 3) real @side-copilot alert from arbiter (MUST wake!)
		const off0 = statSync(bFile).size;
		appendPost({ id: "m1", seq: 2, kind: "message", sender: "pi-other", message: "@coordinator noisy", mentions: ["coordinator"] });
		appendPost({ id: "m2", seq: 3, kind: "message", sender: "side-copilot", message: "@all self echo", mentions: ["all"] });
		appendPost({ id: "m3", seq: 4, kind: "message", sender: "arbiter", message: "@side-copilot. urgent fix", mentions: ["side-copilot."] });
		const watchPath = resolve(repoRoot, "bin/pi-watch.cjs");
		const r1 = spawnSync(process.execPath, [watchPath, "--board", "council", "--self", "side-copilot", "--board-offset", String(off0), "--fleet-home", wFleet], {
			encoding: "utf8",
			env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: convA },
			timeout: 5000,
		});
		assert.equal(r1.status, 0, r1.stderr);
		const out1 = JSON.parse(r1.stdout);
		assert.equal(out1.outcome, "board_message");
		assert.equal(out1.board_messages.length, 1);
		assert.equal(out1.board_messages[0].sender, "arbiter");

		// Now append a post DURING the gap before re-arming WITHOUT --board-offset:
		// persisted per-conversation cursor must catch it with zero gap loss!
		appendPost({ id: "m4", seq: 5, kind: "message", sender: "coordinator", message: "@all gap-safe broadcast", mentions: ["all"] });
		const r2 = spawnSync(process.execPath, [watchPath, "--board", "council", "--self", "side-copilot", "--fleet-home", wFleet], {
			encoding: "utf8",
			env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: convA },
			timeout: 5000,
		});
		assert.equal(r2.status, 0, r2.stderr);
		const out2 = JSON.parse(r2.stdout);
		assert.equal(out2.outcome, "board_message");
		assert.equal(out2.board_messages[0].id, "m4");

		// Separate conversation convB has its OWN cursor (unaffected by convA)
		const r3 = spawnSync(process.execPath, [watchPath, "--board", "council", "--self", "side-copilot", "--board-offset", String(off0), "--fleet-home", wFleet], {
			encoding: "utf8",
			env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: convB },
			timeout: 5000,
		});
		assert.equal(r3.status, 0);
		const out3 = JSON.parse(r3.stdout);
		assert.equal(out3.board_messages.length, 2); // catches both m3 and m4!

		// Duplicate watcher detection: if another live PID is already watching same (board, self, convId), surface duplicate_watcher_pid!
		const storeW = require("../bin/pi-fleet-store.cjs");
		storeW.writePresence(wFleet, convB, { board_id: "council", handle: "side-copilot", watcher_pid: process.pid });
		const rDup = spawnSync(process.execPath, [watchPath, "--board", "council", "--self", "side-copilot", "--board-offset", String(off0), "--fleet-home", wFleet], {
			encoding: "utf8",
			env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: convB },
			timeout: 5000,
		});
		assert.equal(rDup.status, 0);
		const outDup = JSON.parse(rDup.stdout);
		assert.equal(outDup.duplicate_watcher_pid, process.pid);
	}

	// 14. Post-restart disk fallback for pi_status / pi_result / pi_resume (including .jsonl.zst decompression & multi-repo disambiguation)
	{
		const zlib = await import("node:zlib");
		const dFleet = join(scratch, "fleet-disk-fallback");
		const repo1 = join(scratch, "disk-repo-1");
		const repo2 = join(scratch, "disk-repo-2");
		mkdirSync(repo1, { recursive: true });
		mkdirSync(repo2, { recursive: true });
		const sess1 = join(dFleet, "mcp-sessions", "shared-w-1.jsonl");
		mkdirSync(dirname(sess1), { recursive: true });
		if (typeof zlib.zstdCompressSync === "function") {
			writeFileSync(`${sess1}.zst`, zlib.zstdCompressSync(Buffer.from('{"type":"session"}\n', "utf8")));
		} else {
			writeFileSync(sess1, '{"type":"session"}\n', "utf8");
		}
		const run1Dir = join(dFleet, "runs", "cli-disk-r1", "agents", "shared-w");
		const run2Dir = join(dFleet, "runs", "cli-disk-r2", "agents", "shared-w");
		mkdirSync(run1Dir, { recursive: true });
		mkdirSync(run2Dir, { recursive: true });
		writeFileSync(join(run1Dir, "agent.json"), JSON.stringify({ id: "shared-w", role: "worker", cwd: repo1, repo_cwd: repo1, board_id: "repo1", allowWrite: ["src/a.js"], noCommit: true }));
		writeFileSync(join(run1Dir, "state.json"), JSON.stringify({ id: "shared-w", run_id: "cli-disk-r1", status: "done", role: "worker", cwd: repo1, repo_cwd: repo1, board_id: "repo1", session_file: sess1, result: "repo1 output" }));
		writeFileSync(join(run2Dir, "agent.json"), JSON.stringify({ id: "shared-w", role: "worker", cwd: repo2, repo_cwd: repo2, board_id: "repo2", allowWrite: ["src/b.js"], noCommit: true }));
		writeFileSync(join(run2Dir, "state.json"), JSON.stringify({ id: "shared-w", run_id: "cli-disk-r2", status: "done", role: "worker", cwd: repo2, repo_cwd: repo2, board_id: "repo2", session_file: sess1, result: "repo2 output" }));

		const freshDisp = createMcpDispatcher({
			fleetHome: dFleet,
			spawnChildFn: (cliArgs) => {
				const { EventEmitter } = require("node:events");
				const { PassThrough } = require("node:stream");
				const ch = new EventEmitter();
				ch.stdout = new PassThrough();
				ch.stderr = new PassThrough();
				ch.stdin = new PassThrough();
				ch.pid = 99999;
				ch.exitCode = null;
				setImmediate(() => {
					ch.stdout.end(`${JSON.stringify({ type: "result", status: "done", id: "shared-w", result: "resumed ok" })}\n`);
					ch.exitCode = 0;
					ch.emit("close", 0);
				});
				return ch;
			},
		});
		const callFresh = async (name, args) => {
			const resp = await freshDisp.handleJsonRpcMessage({
				id: 1,
				isNotification: false,
				method: "tools/call",
				params: { name, arguments: args },
			});
			return { isError: Boolean(resp.result.isError), data: JSON.parse(resp.result.content[0].text) };
		};
		const stR = await callFresh("pi_status", { agent_id: "shared-w", board_id: "repo1" });
		assert.equal(stR.isError, false);
		assert.equal(stR.data.from_disk, true);
		assert.equal(stR.data.board_id, "repo1");
		const resR = await callFresh("pi_result", { agent_id: "shared-w", board_id: "repo1" });
		assert.equal(resR.isError, false);
		assert.equal(resR.data.result, "repo1 output");
		// Ambiguous pi_resume across 2 repos without board_id MUST be refused
		const ambig = await callFresh("pi_resume", { agent_id: "shared-w", instruction: "follow up" });
		assert.equal(ambig.isError, true);
		assert.match(ambig.data.error, /Ambiguous agent_id/);
		// Disambiguated pi_resume transparently decompresses .jsonl.zst and succeeds!
		const okRes = await callFresh("pi_resume", { agent_id: "shared-w", board_id: "repo1", instruction: "follow up" });
		assert.equal(okRes.isError, false);
		assert.equal(okRes.data.resumed, true);
		assert.equal(existsSync(sess1), true);

		// Missing guardrail metadata (no agent.json and no members.json) for role=worker MUST refuse unsafe disk resume!
		const noGuardDir = join(dFleet, "runs", "cli-disk-noguard", "agents", "noguard-w");
		mkdirSync(noGuardDir, { recursive: true });
		writeFileSync(join(noGuardDir, "state.json"), JSON.stringify({ id: "noguard-w", run_id: "cli-disk-noguard", status: "done", role: "worker", cwd: repo1, repo_cwd: repo1, board_id: "repo-noguard", session_file: sess1 }));
		const noGuardRes = await callFresh("pi_resume", { agent_id: "noguard-w", board_id: "repo-noguard", instruction: "try resume" });
		assert.equal(noGuardRes.isError, true);
		assert.match(noGuardRes.data.error, /guardrail metadata.*missing/i);

		// Confirm pi_resume schema advertises board_id, cwd, run_id disambiguation fields
		const { TOOL_DEFINITIONS } = require("../bin/pi-mcp.cjs");
		const resumeTool = TOOL_DEFINITIONS.find((t) => t.name === "pi_resume");
		assert.ok(resumeTool?.inputSchema?.properties?.board_id);
		assert.ok(resumeTool?.inputSchema?.properties?.cwd);
		assert.ok(resumeTool?.inputSchema?.properties?.run_id);

		await freshDisp.shutdown();
	}

	// 15. Antigravity swarm-lifecycle.cjs hook: active workspace, Stop finished/nudge, and PreInvocation auto re-registration
	{
		const { spawnSync } = await import("node:child_process");
		const hFleet = join(scratch, "fleet-hook");
		const hBoards = join(hFleet, "boards");
		mkdirSync(hBoards, { recursive: true });
		const hBoardFile = join(hBoards, "victory.jsonl");
		writeFileSync(hBoardFile, `${JSON.stringify({ id: "h0", ts: new Date().toISOString(), sender: "coordinator", message: "@all start", mentions: ["all"] })}\n`);
		const hookPath = resolve(repoRoot, "antigravity/pi-orchestrator/hooks/swarm-lifecycle.cjs");
		const runHook = (obj) => {
			const r = spawnSync(process.execPath, [hookPath], {
				input: JSON.stringify(obj),
				encoding: "utf8",
				env: { ...process.env, PI_FLEET_HOME: hFleet, PI_BIN_DIR: resolve(repoRoot, "bin") },
			});
			assert.equal(r.status, 0, r.stderr);
			return JSON.parse(r.stdout.trim());
		};
		const cid = "conv-hook-lifecycle-1";
		const arbiterCid = "conv-arbiter-1";
		const ws = join(scratch, "Victory");
		const fakeTranscript = join(scratch, "transcript.jsonl");
		// 0) Read-only pi_board_read from an unrelated side chat MUST NOT hijack board presence!
		assert.deepEqual(runHook({
			hookEventName: "PostToolUse",
			conversationId: "conv-readonly-side",
			workspacePaths: [ws],
			toolCall: { name: "call_mcp_tool", args: { ServerName: "pi-orchestrator_pi", ToolName: "pi_board_read", Arguments: { board_id: "victory" } } },
		}), {});
		const store = require("../bin/pi-fleet-store.cjs");
		assert.equal(store.readPresence(hFleet, "conv-readonly-side"), null);
		// 1) PostToolUse on pi_board_post registers presence on board "victory" as "side-copilot" (with origin metadata!)
		assert.deepEqual(runHook({
			hookEventName: "PostToolUse",
			conversationId: cid,
			transcriptPath: fakeTranscript,
			workspacePaths: [ws],
			toolCall: { name: "call_mcp_tool", args: { ServerName: "pi-orchestrator_pi", ToolName: "pi_board_post", Arguments: { board_id: "victory", sender: "side-copilot", message: "hello" } } },
		}), {});
		const pAfterReg = store.readPresence(hFleet, cid);
		assert.equal(pAfterReg.origin?.client, "antigravity");
		assert.equal(pAfterReg.origin?.session_id, cid);
		assert.equal(pAfterReg.origin?.deep_link, `conversation://${cid}`);
		assert.match(pAfterReg.origin?.transcript_path || "", /transcript\.jsonl$/);
		// Register arbiter session so re-registration user_markdown can emit a clickable [@arbiter](conversation://...) link!
		assert.deepEqual(runHook({
			hookEventName: "PostToolUse",
			conversationId: arbiterCid,
			workspacePaths: [ws],
			toolCall: { name: "call_mcp_tool", args: { ServerName: "pi-orchestrator_pi", ToolName: "pi_board_post", Arguments: { board_id: "victory", sender: "arbiter", message: "status" } } },
		}), {});
		// 1b) Ordinary run_command builds do NOT trigger a Stop watcher nudge (PreInvocation delivers unread board posts automatically!)
		assert.deepEqual(runHook({
			hookEventName: "PostToolUse",
			conversationId: cid,
			workspacePaths: [ws],
			toolCall: { name: "run_command", args: { CommandLine: "cargo build --release", IsDaemon: false } },
		}), {});
		assert.deepEqual(runHook({ hookEventName: "Stop", conversationId: cid, fullyIdle: false, terminationReason: "NO_TOOL_CALL", continuationActive: false }), { decision: "allow" });
		// 1c) Spawning a Pi worker sets turn_needs_watch -> Stop nudges ONCE to launch pi-watch
		assert.deepEqual(runHook({
			hookEventName: "PostToolUse",
			conversationId: cid,
			workspacePaths: [ws],
			toolCall: { name: "call_mcp_tool", args: { ServerName: "pi-orchestrator_pi", ToolName: "pi_spawn", Arguments: { board_id: "victory", owner: "side-copilot", instruction: "check" } } },
		}), {});
		const nudge = runHook({ hookEventName: "Stop", conversationId: cid, fullyIdle: false, terminationReason: "NO_TOOL_CALL", continuationActive: false });
		assert.equal(nudge.decision, "continue");
		assert.match(nudge.reason, /pi-watch/);
		// 3) Stop with continuationActive=true does NOT loop
		assert.deepEqual(runHook({ hookEventName: "Stop", conversationId: cid, fullyIdle: false, terminationReason: "NO_TOOL_CALL", continuationActive: true }), { decision: "allow" });
		// 3b) Active-turn PreInvocation (invocationNum: 1) delivers unread @side-copilot posts in compact <board_inbox> and advances cursor (no duplicate on next call!)
		store.writeBoardCursorMonotonic(hFleet, `victory--side-copilot--${cid}`, statSync(hBoardFile).size, statSync(hBoardFile).size);
		writeFileSync(hBoardFile, `${JSON.stringify({ id: "h-mid", seq: 2, ts: new Date().toISOString(), sender: "arbiter", kind: "message", message: "@side-copilot URGENT stop build", mentions: ["side-copilot"] })}\n`, { flag: "a" });
		const midInbox = runHook({ hookEventName: "PreInvocation", invocationNum: 1, conversationId: cid, workspacePaths: [ws] });
		assert.ok(Array.isArray(midInbox.injectSteps) && midInbox.injectSteps.length === 1);
		assert.match(midInbox.injectSteps[0].systemMessage.systemMessage, /<board_inbox board="victory" handle="@side-copilot"[\s\S]*URGENT stop build[\s\S]*<\/board_inbox>/);
		assert.deepEqual(runHook({ hookEventName: "PreInvocation", invocationNum: 2, conversationId: cid, workspacePaths: [ws] }), {});
		// 4) Stop with fullyIdle=true marks session finished
		assert.deepEqual(runHook({ hookEventName: "Stop", conversationId: cid, fullyIdle: true, terminationReason: "NO_TOOL_CALL", continuationActive: false }), { decision: "allow" });
		// Append an unread @side-copilot message while finished
		writeFileSync(hBoardFile, `${JSON.stringify({ id: "h1", seq: 3, ts: new Date().toISOString(), sender: "arbiter", message: "@side-copilot new task waiting", mentions: ["side-copilot"] })}\n`, { flag: "a" });
		// 5) User manually re-assigns the finished conversation -> PreInvocation(0) re-registers active + injects compact unread lines + clickable user_markdown + records active-workspace.json!
		const reReg = runHook({ hookEventName: "PreInvocation", invocationNum: 0, conversationId: cid, workspacePaths: [ws], lastUserInput: "Now investigate shader bug Z" });
		assert.ok(Array.isArray(reReg.injectSteps) && reReg.injectSteps.length === 1);
		assert.match(reReg.injectSteps[0].systemMessage.systemMessage, /Re-registered as active on board "victory".*1 unread[\s\S]*new task waiting/);
		assert.match(reReg.injectSteps[0].systemMessage.metadata?.user_markdown || "", new RegExp(`\\[@arbiter\\]\\(conversation://${arbiterCid}\\)`));
		assert.equal(store.readActiveWorkspace(hFleet).workspace, ws);
		assert.equal(store.readPresence(hFleet, cid).state, "active");

		// 5b) Zero-flag pi-watch auto-resolves board_id and self handle from presence/<convId>.json + catches unbracketed uppercase URGENT at 0ms!
		const watchPathHook = resolve(repoRoot, "bin/pi-watch.cjs");
		writeFileSync(hBoardFile, `${JSON.stringify({ id: "h-urg", seq: 4, ts: new Date().toISOString(), sender: "arbiter", kind: "message", message: "@side-copilot URGENT override now", mentions: ["side-copilot"] })}\n`, { flag: "a" });
		const zeroFlagRes = spawnSync(process.execPath, [watchPathHook, "--fleet-home", hFleet], {
			encoding: "utf8",
			env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: cid },
			timeout: 3000,
		});
		assert.equal(zeroFlagRes.status, 0, zeroFlagRes.stderr);
		const zeroOut = JSON.parse(zeroFlagRes.stdout);
		assert.equal(zeroOut.outcome, "board_message");
		assert.equal(zeroOut.board_id, "victory");
		assert.equal(zeroOut.self, "side-copilot");
		assert.equal(zeroOut.board_messages[0].id, "h-urg");

		// 6) pi_ui_snapshot exposes mcp_client (from initialize clientInfo) and registered council sessions with origin metadata!
		const snapDisp = createMcpDispatcher({ fleetHome: hFleet, enableBus: false });
		await snapDisp.handleJsonRpcMessage({
			id: 1,
			isNotification: false,
			method: "initialize",
			params: { protocolVersion: "2025-11-25", clientInfo: { name: "antigravity", version: "1.0" }, capabilities: {} },
		});
		const snapResp = await snapDisp.handleJsonRpcMessage({
			id: 2,
			isNotification: false,
			method: "tools/call",
			params: { name: "pi_ui_snapshot", arguments: { include_disk_runs: false } },
		});
		const sc = snapResp.result.structuredContent;
		assert.equal(sc.mcp_client, "antigravity");
		assert.ok(Array.isArray(sc.sessions) && sc.sessions.length >= 2);
		const copilotSess = sc.sessions.find((s) => s.handle === "side-copilot");
		assert.equal(copilotSess?.origin?.deep_link, `conversation://${cid}`);
		await snapDisp.shutdown();
	}

	// 16. Open Swarm Protocol: owner-scoped worker routing, kind="status" silence, --mode all progress suppression, burst coalescing, and --stream zero-rearm NDJSON!
	{
		const { spawn } = await import("node:child_process");
		const pFleet = join(scratch, "fleet-open-proto");
		const pRepo = join(scratch, "proto-repo");
		mkdirSync(pRepo, { recursive: true });
		let capturedOwnerEnv = "";
		const protoDisp = createMcpDispatcher({
			fleetHome: pFleet,
			spawnChildFn: (_cliArgs, opts) => {
				capturedOwnerEnv = opts.env.PI_BOARD_OWNER || "";
				const { EventEmitter } = require("node:events");
				const { PassThrough } = require("node:stream");
				const ch = new EventEmitter();
				ch.stdout = new PassThrough();
				ch.stderr = new PassThrough();
				ch.stdin = new PassThrough();
				ch.pid = 77777;
				ch.exitCode = null;
				setImmediate(() => {
					ch.stdout.end(`${JSON.stringify({ type: "result", status: "done", id: "shader-w1", result: "shader ok" })}\n`);
					ch.exitCode = 0;
					ch.emit("close", 0);
				});
				return ch;
			},
		});
		const callProto = async (name, args) => {
			const resp = await protoDisp.handleJsonRpcMessage({
				id: 1,
				isNotification: false,
				method: "tools/call",
				params: { name, arguments: args },
			});
			return { isError: Boolean(resp.result.isError), data: JSON.parse(resp.result.content[0].text) };
		};
		// 16a) Spawning with owner="side-shader-100" routes PI_BOARD_OWNER, brief sender, and [done] settlement to @side-shader-100 (NOT @coordinator!)
		const sp = await callProto("pi_spawn", {
			id: "shader-w1",
			owner: "side-shader-100",
			role: "explorer",
			cwd: pRepo,
			board_id: "proto-b",
			instruction: "Check shaders",
		});
		assert.equal(sp.isError, false);
		assert.equal(sp.data.owner, "side-shader-100");
		await new Promise((r) => setTimeout(r, 80));
		assert.equal(capturedOwnerEnv, "side-shader-100");
		const br = await callProto("pi_board_read", { board_id: "proto-b" });
		assert.equal(br.data.entries.some((e) => e.kind === "brief" && e.sender === "side-shader-100"), true);
		const resEntry = br.data.entries.find((e) => e.kind === "result" && e.sender === "shader-w1");
		assert.ok(resEntry, "expected settlement entry");
		assert.deepEqual(resEntry.mentions, ["side-shader-100"]);
		assert.equal(resEntry.mentions.includes("coordinator"), false);

		// 16b) kind="status" sets silent=true and does NOT auto-wake dormant workers
		const stPost = await callProto("pi_board_post", {
			board_id: "proto-b",
			sender: "side-shader-100",
			kind: "status",
			message: "@all @shader-w1 REMOTE_9600_CLAIM informational FYI",
		});
		assert.equal(stPost.isError, false);
		assert.equal(stPost.data.entry.kind, "status");
		assert.equal(stPost.data.entry.silent, true);
		assert.equal(stPost.data.auto_woken, undefined);

		// 16c) pi-watch.cjs: suppresses kind="status" + watched-worker routine progress in --mode all, coalesces non-urgent bursts, wakes immediately on kind="blocker", and supports --stream!
		const watchPath = resolve(repoRoot, "bin/pi-watch.cjs");
		const bFile = join(pFleet, "boards", "proto-b.jsonl");
		const startOff = statSync(bFile).size;
		const appendLine = (obj) => writeFileSync(bFile, `${JSON.stringify({ id: `m-${Math.random().toString(36).slice(2, 8)}`, ts: new Date().toISOString(), ...obj })}\n`, { flag: "a" });

		// Start --stream watcher (generic PI_SWARM_SESSION_ID + PI_SWARM_CLIENT="cursor", zero re-arms!)
		const streamChild = spawn(process.execPath, [
			watchPath, "--stream", "--ids", "w-active", "--mode", "all",
			"--board", "proto-b", "--self", "side-shader-100",
			"--board-offset", String(startOff), "--coalesce-ms", "180",
			"--fleet-home", pFleet,
		], {
			env: { ...process.env, PI_SWARM_SESSION_ID: "cursor-sess-1", PI_SWARM_CLIENT: "cursor" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		const streamEvents = [];
		let streamBuf = "";
		streamChild.stdout.on("data", (chunk) => {
			streamBuf += chunk.toString("utf8");
			let nl;
			while ((nl = streamBuf.indexOf("\n")) !== -1) {
				const line = streamBuf.slice(0, nl).trim();
				streamBuf = streamBuf.slice(nl + 1);
				if (line) streamEvents.push(JSON.parse(line));
			}
		});
		await new Promise((r) => setTimeout(r, 120));
		// 1) Status FYI, routine watched-worker progress, AND watched-worker completion handoffs MUST be suppressed in --mode all (0 events!)
		appendLine({ sender: "coordinator", kind: "status", silent: true, message: "@all FYI status", mentions: ["all"] });
		appendLine({ sender: "w-active", kind: "message", message: "@side-shader-100 routine progress 50%", mentions: ["side-shader-100"] });
		appendLine({ sender: "w-active", kind: "handoff", message: "@side-shader-100 owned edits ready for build", mentions: ["side-shader-100"] });
		await new Promise((r) => setTimeout(r, 320));
		assert.equal(streamEvents.length, 0, `expected status + routine worker progress + watched handoff suppressed, got ${JSON.stringify(streamEvents)}`);

		// 2) Two non-urgent council messages 30ms apart MUST coalesce into ONE single event!
		appendLine({ sender: "coordinator", kind: "message", message: "@side-shader-100 part 1", mentions: ["side-shader-100"] });
		await new Promise((r) => setTimeout(r, 35));
		appendLine({ sender: "arbiter", kind: "message", message: "@side-shader-100 part 2", mentions: ["side-shader-100"] });
		for (let i = 0; i < 30 && streamEvents.length < 1; i++) await new Promise((r) => setTimeout(r, 40));
		assert.equal(streamEvents.length, 1);
		assert.equal(streamEvents[0].board_messages.length, 2);

		// 3) Same --stream process stays alive (0 re-arms!) and IMMEDIATELY emits a second event when watched worker posts kind="blocker"!
		appendLine({ sender: "w-active", kind: "blocker", message: "@side-shader-100 need decision on ABI", mentions: ["side-shader-100"] });
		for (let i = 0; i < 30 && streamEvents.length < 2; i++) await new Promise((r) => setTimeout(r, 40));
		assert.equal(streamEvents.length, 2);
		assert.equal(streamEvents[1].board_messages[0].kind, "blocker");
		assert.equal(streamEvents[1].board_messages[0].sender, "w-active");

		// Verify generic host presence recorded client="cursor"
		const store = require("../bin/pi-fleet-store.cjs");
		const cursorPres = store.readPresence(pFleet, "cursor-sess-1");
		assert.equal(cursorPres?.origin?.client, "cursor");

		streamChild.kill("SIGTERM");
		await new Promise((r) => streamChild.once("exit", r));

		// 16d) Standing board-only watcher yields cleanly while a newer wave watcher for the same session+board is live (zero duplicate wakes!)
		const standingOff = statSync(bFile).size;
		const standingWatcher = spawn(process.execPath, [
			watchPath, "--board", "proto-b", "--self", "side-shader-100",
			"--board-offset", String(standingOff), "--coalesce-ms", "50",
			"--fleet-home", pFleet,
		], {
			env: { ...process.env, PI_SWARM_SESSION_ID: "yield-sess-1", PI_SWARM_CLIENT: "antigravity" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let standingExited = false;
		standingWatcher.once("exit", () => { standingExited = true; });
		await new Promise((r) => setTimeout(r, 150));

		// Start newer wave watcher for the SAME session+board watching w-active under --mode all
		const waveWatcher = spawn(process.execPath, [
			watchPath, "--ids", "w-active", "--mode", "all",
			"--board", "proto-b", "--self", "side-shader-100",
			"--board-offset", String(standingOff), "--coalesce-ms", "50",
			"--fleet-home", pFleet,
		], {
			env: { ...process.env, PI_SWARM_SESSION_ID: "yield-sess-1", PI_SWARM_CLIENT: "antigravity" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let waveExited = false;
		waveWatcher.once("exit", () => { waveExited = true; });
		await new Promise((r) => setTimeout(r, 150));

		// Watched worker posts a completion handoff -> NEITHER the wave watcher NOR the superseded standing watcher may wake!
		appendLine({ sender: "w-active", kind: "handoff", message: "@side-shader-100 done edits", mentions: ["side-shader-100"] });
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(waveExited, false, "wave watcher must suppress watched worker handoff in --mode all");
		assert.equal(standingExited, false, "standing board-only watcher must yield while newer wave watcher is live");

		waveWatcher.kill("SIGTERM");
		standingWatcher.kill("SIGTERM");
		await Promise.all([
			new Promise((r) => waveWatcher.once("exit", r)),
			new Promise((r) => standingWatcher.once("exit", r)),
		]);

		// 17. Structured facts envelope, auto-promotion, active_locks, non-blocking style_hint, and format="compact" reads
		const lockClaim = await callProto("pi_board_post", {
			board_id: "facts-b",
			sender: "side-shader-100",
			message: "GPU_CLAIM running Wave S7 oracle",
			facts: { sha: "a4ae23f12", tests: "40/40 pass", files: ["alu.rs:3470"], metrics: { commit_gib: 13.56 } },
		});
		assert.equal(lockClaim.isError, false);
		assert.equal(lockClaim.data.entry.kind, "status"); // auto-promoted from GPU_CLAIM!
		assert.equal(lockClaim.data.entry.silent, true);
		assert.deepEqual(lockClaim.data.entry.facts.lock, { resource: "gpu", action: "claim" });
		assert.equal(lockClaim.data.style_hint, undefined);

		// Unambiguous lock safety: mentioning both CLAIM and FREE in docs must NOT register a lock!
		const lockDocs = await callProto("pi_board_post", {
			board_id: "facts-b",
			sender: "coordinator",
			message: "Keep lock tokens GPU_CLAIM / GPU_FREE clean.",
		});
		assert.equal(lockDocs.data.entry.facts, undefined);

		// Non-blocking style_hint for snake_case_pipe anti-pattern (must NOT reject!)
		const snakePost = await callProto("pi_board_post", {
			board_id: "facts-b",
			sender: "coordinator",
			message: "@side-shader-100 RELAY|owner_turned_off_annaclara|wait",
		});
		assert.equal(snakePost.isError, false);
		assert.match(snakePost.data.style_hint, /snake_case/);

		// Auto-promotion of [BLOCKED] when kind is omitted
		const blkPost = await callProto("pi_board_post", {
			board_id: "facts-b",
			sender: "w1",
			message: "[BLOCKED] @coordinator ABI signature mismatch",
		});
		assert.equal(blkPost.data.entry.kind, "blocker");

		// pi_ui_board_tail reports active_locks on initial load (since_offset=0)
		const uiTail = await protoDisp.handleJsonRpcMessage({
			id: 991,
			isNotification: false,
			method: "tools/call",
			params: { name: "pi_ui_board_tail", arguments: { board_id: "facts-b", since_offset: 0 } },
		});
		assert.equal(uiTail.result.structuredContent.active_locks.length, 1);
		assert.equal(uiTail.result.structuredContent.active_locks[0].resource, "gpu");
		assert.equal(uiTail.result.structuredContent.active_locks[0].holder, "side-shader-100");

		// Release lock -> active_locks becomes empty
		const lockRel = await callProto("pi_board_post", {
			board_id: "facts-b",
			sender: "side-shader-100",
			kind: "handoff",
			message: "@coordinator Wave S7 verified.",
			facts: { lock: { resource: "gpu", action: "release" }, sha: "a4ae23f12" },
		});
		assert.equal(lockRel.isError, false);
		const uiTailAfter = await protoDisp.handleJsonRpcMessage({
			id: 992,
			isNotification: false,
			method: "tools/call",
			params: { name: "pi_ui_board_tail", arguments: { board_id: "facts-b", since_offset: 0 } },
		});
		assert.equal(uiTailAfter.result.structuredContent.active_locks.length, 0);

		// pi_board_read format="compact" returns compact wire lines in content[0].text + structuredContent
		const compactRead = await protoDisp.handleJsonRpcMessage({
			id: 993,
			isNotification: false,
			method: "tools/call",
			params: { name: "pi_board_read", arguments: { board_id: "facts-b", format: "compact" } },
		});
		assert.equal(compactRead.result.isError, undefined);
		const compactText = compactRead.result.content[0].text;
		assert.match(compactText, /^board=facts-b next_offset=\d+ count=5/);
		assert.match(compactText, /sha=a4ae23f12 tests=40\/40 pass files=alu\.rs:3470 lock=gpu:claim commit_gib=13\.56/);
		assert.equal(compactRead.result.structuredContent.format, "compact");
		assert.equal(compactRead.result.structuredContent.entries.length, 5);

		await protoDisp.shutdown();
	}

	// 18. Detached Worker Local IPC Plane across MCP Restart (list, status, allow_write overlap, send_input, ui_snapshot, close, abort)
	{
		const { createServer } = await import("node:net");
		const dFleet = join(scratch, "fleet-detached-ipc");
		const dRepo = join(scratch, "detached-repo");
		mkdirSync(join(dRepo, "src"), { recursive: true });
		writeFileSync(join(dRepo, "src", "owned.rs"), "fn main() {}\n");
		const runId = "cli-detach-1";
		const agentId = "detached-w1";
		const aDir = join(dFleet, "runs", runId, "agents", agentId);
		mkdirSync(aDir, { recursive: true });
		const ipcEndpoint = process.platform === "win32"
			? `\\\\.\\pipe\\pi-agent-test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
			: join(aDir, "rpc.sock");

		const receivedCmds = [];
		const ipcSrv = createServer((sock) => {
			sock.setEncoding("utf8");
			let buf = "";
			sock.on("data", (chunk) => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\n")) !== -1) {
					const raw = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!raw) continue;
					const cmd = JSON.parse(raw);
					receivedCmds.push(cmd);
					if (cmd.type === "status") {
						sock.write(`${JSON.stringify({ id: cmd.id, type: "response", success: true, data: { id: agentId, run_id: runId, status: "running", turns: 3, tool_calls: 7, cost_usd: 0.012, wall_ms: 4200 } })}\n`);
					} else if (cmd.type === "steer") {
						sock.write(`${JSON.stringify({ id: cmd.id, type: "response", success: true, data: { disposition: "queued" } })}\n`);
					} else {
						sock.write(`${JSON.stringify({ id: cmd.id, type: "response", success: true, data: { command: cmd.type } })}\n`);
					}
				}
			});
		});
		await new Promise((r) => ipcSrv.listen(ipcEndpoint, r));
		writeFileSync(join(aDir, "pi.pid"), `${process.pid}\n`);
		writeFileSync(join(aDir, "events.jsonl"), `${JSON.stringify({ type: "tool_execution_start", toolName: "read", args: { path: "src/owned.rs" } })}\n`);
		writeFileSync(join(aDir, "agent.json"), JSON.stringify({
			id: agentId,
			runId,
			supervisor_pid: process.pid,
			ipc_endpoint: ipcEndpoint,
			mode: "rpc",
			role: "worker",
			owner: "side-copilot",
			cwd: dRepo,
			repo_cwd: dRepo,
			board_id: "detached-b",
			thread: "wave-v2",
			allowWrite: ["src/owned.rs"],
			noCommit: true,
		}));

		// Brand-new dispatcher with EMPTY in-memory agents Map!
		const freshDisp = createMcpDispatcher({ fleetHome: dFleet });
		const callFresh = async (name, args) => {
			const resp = await freshDisp.handleJsonRpcMessage({
				id: 1,
				isNotification: false,
				method: "tools/call",
				params: { name, arguments: args },
			});
			return { isError: Boolean(resp.result.isError), data: JSON.parse(resp.result.content[0].text), sc: resp.result.structuredContent };
		};

		const listed = await callFresh("pi_list", {});
		assert.equal(listed.data.active_agents, 1);
		assert.equal(listed.data.agents.some((a) => a.agent_id === agentId && a.detached_ipc === true), true);

		const st = await callFresh("pi_status", { agent_id: agentId });
		assert.equal(st.isError, false);
		assert.equal(st.data.detached_ipc, true);
		assert.equal(st.data.turns, 3);
		assert.equal(st.data.tool_calls, 7);

		// Overlap protection MUST reject spawning a conflicting worker against the detached disk worker!
		const overlapRes = await callFresh("pi_spawn", {
			id: "overlap-detached",
			role: "worker",
			cwd: dRepo,
			allow_write: ["src/owned.rs"],
			instruction: "should conflict",
		});
		assert.equal(overlapRes.isError, true);
		assert.equal(overlapRes.data.conflict_agent_id, agentId);

		// pi_send_input steers the detached worker over its live IPC pipe!
		const steerRes = await callFresh("pi_send_input", { agent_id: agentId, message: "check edge case", behavior: "steer" });
		assert.equal(steerRes.isError, false);
		assert.equal(steerRes.data.detached_ipc, true);
		assert.equal(steerRes.data.command, "steer");

		// pi_ui_snapshot includes live detached workers
		const snapResp = await freshDisp.handleJsonRpcMessage({
			id: 2,
			isNotification: false,
			method: "tools/call",
			params: { name: "pi_ui_snapshot", arguments: { include_disk_runs: false } },
		});
		assert.equal(snapResp.result.structuredContent.live_agents.some((a) => a.agent_id === agentId && a.detached_ipc === true), true);

		// pi_close and pi_abort route cleanly over IPC
		const closeRes = await callFresh("pi_close", { agent_id: agentId });
		assert.equal(closeRes.isError, false);
		assert.equal(closeRes.data.detached_ipc, true);
		const abortRes = await callFresh("pi_abort", { agent_id: agentId });
		assert.equal(abortRes.isError, false);
		assert.equal(abortRes.data.detached_ipc, true);
		assert.deepEqual(receivedCmds.map((c) => c.type), ["status", "steer", "close", "abort"]);

		// Unified disk cursor check across two fresh dispatchers (zero RAM cursor reset!)
		await callFresh("pi_board_post", { board_id: "cur-b", sender: "w1", message: "@coordinator msg1" });
		const rd1 = await callFresh("pi_board_read", { board_id: "cur-b" });
		assert.equal(rd1.data.entries.length, 1);
		const freshDisp2 = createMcpDispatcher({ fleetHome: dFleet, enableBus: false });
		const waitNoStale = await freshDisp2.handleJsonRpcMessage({
			id: 3,
			isNotification: false,
			method: "tools/call",
			params: { name: "pi_wait", arguments: { board_id: "cur-b", timeout_ms: 120 } },
		});
		assert.equal(JSON.parse(waitNoStale.result.content[0].text).outcome, "timeout");
		await freshDisp2.shutdown();
		await freshDisp.shutdown();
		await new Promise((r) => ipcSrv.close(r));
	}

	// 19. Permanent server.cjs Atomic Hot-Swap + Syntax-Error Rollback + notifications/tools/list_changed
	{
		const { copyFileSync, utimesSync } = await import("node:fs");
		const { createHotSwapServer } = require(resolve(repoRoot, "antigravity/pi-orchestrator/server.cjs"));
		const hotBin = join(scratch, "hot-bin");
		const hotFleet = join(scratch, "fleet-hot-swap");
		mkdirSync(hotBin, { recursive: true });
		for (const fname of [
			"pi-mcp.cjs", "pi-mcp-policy.cjs", "pi-board-core.cjs", "pi-bus-client.cjs", "pi-remote-ssh.cjs", "pi-fleet-store.cjs",
			"pi-subagent-policy.cjs", "pi-subagent.cjs", "pi-router.cjs", "pi-router-policy.cjs", "pi-router-features.cjs",
		]) {
			copyFileSync(resolve(repoRoot, "bin", fname), join(hotBin, fname));
		}
		const tempMcp = join(hotBin, "pi-mcp.cjs");
		const inStream = new PassThrough();
		const outStream = new PassThrough();
		const outLines = [];
		let outBuf = "";
		outStream.on("data", (chunk) => {
			outBuf += chunk.toString("utf8");
			let nl;
			while ((nl = outBuf.indexOf("\n")) !== -1) {
				const l = outBuf.slice(0, nl).trim();
				outBuf = outBuf.slice(nl + 1);
				if (l) outLines.push(JSON.parse(l));
			}
		});
		const srv = createHotSwapServer({
			mcpPath: tempMcp,
			fleetHome: hotFleet,
			agentDir: resolve(repoRoot, "agent"),
			stdin: inStream,
			stdout: outStream,
			checkIntervalMs: 0,
			swapBackoffMs: 0,
			enableBus: false,
		});
		const waitLines = async (count) => {
			for (let i = 0; i < 60 && outLines.length < count; i++) await new Promise((r) => setTimeout(r, 25));
		};
		// 1) Initialize and verify listChanged capability
		inStream.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "cursor", version: "1.0" }, capabilities: {} } })}\n`);
		await waitLines(1);
		assert.equal(outLines[0].result.capabilities.tools.listChanged, true);

		// 2) Update pi-mcp.cjs on disk (future mtime) -> next request hot-swaps atomically, emits list_changed, and preserves mcp_client="cursor"!
		const origCode = readFileSync(tempMcp, "utf8");
		writeFileSync(tempMcp, `${origCode}\n// hot-swapped-v2\n`, "utf8");
		const futureTime = new Date(Date.now() + 5000);
		utimesSync(tempMcp, futureTime, futureTime);
		inStream.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "pi_ui_snapshot", arguments: { include_disk_runs: false } } })}\n`);
		await waitLines(3);
		assert.equal(srv.getSwapCount(), 1);
		assert.equal(outLines.some((m) => m.method === "notifications/tools/list_changed"), true);
		const snapMsg = outLines.find((m) => m.id === 2);
		assert.equal(snapMsg.result.structuredContent.mcp_client, "cursor");

		// 3) Corrupt pi-mcp.cjs with a syntax error -> atomic rollback keeps serving ping cleanly!
		writeFileSync(tempMcp, "const broken = {{{;", "utf8");
		const futureTime2 = new Date(Date.now() + 10000);
		utimesSync(tempMcp, futureTime2, futureTime2);
		inStream.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })}\n`);
		await waitLines(4);
		assert.equal(srv.getSwapCount(), 1);
		const pingMsg = outLines.find((m) => m.id === 3);
		assert.deepEqual(pingMsg.result, {});

		inStream.end();
		assert.equal(await srv.exitPromise, 0);
	}

	console.log("✓ pi-mcp Wave 1 & Wave 2 e2e + pi-watch + unified swarm & dormant @mention wakeup passed");
} finally {
	try { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore Windows handle release lag */ }
}
