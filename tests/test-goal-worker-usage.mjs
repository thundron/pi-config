#!/usr/bin/env node
// Usage: node tests/test-goal-worker-usage.mjs
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

if (!process.env.PI_GOAL_WORKER_USAGE_TEST_BOOTSTRAPPED) {
	const r = spawnSync(process.execPath, [
		"--experimental-strip-types", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
		"--import", new URL("./lib/stub-hook-register.mjs", import.meta.url).href,
		"--eval", `import(${JSON.stringify(import.meta.url)})`,
	], { stdio: "inherit", env: { ...process.env, PI_GOAL_WORKER_USAGE_TEST_BOOTSTRAPPED: "1" } });
	process.exit(r.status ?? 1);
}

const lib = "../agent/extensions/lib/goal-worker-usage.ts";
const { getGoalUsageBridge, captureGoalWorkerUsage } = await import(lib);
const bridge = getGoalUsageBridge();
const assistantEnd = (usage) => ({ type: "message_end", message: { role: "assistant", usage, content: [] } });

await test("optional hooks and no goal at submission leave a worker unattributed", () => {
	const ctx = {};
	assert.equal(captureGoalWorkerUsage(ctx, "worker"), undefined);
	bridge.capture = () => { throw new Error("must not capture without a record hook"); };
	try {
		assert.equal(captureGoalWorkerUsage(ctx, "worker"), undefined);
		bridge.record = () => { throw new Error("must not record without a goal"); };
		bridge.capture = () => undefined;
		assert.equal(captureGoalWorkerUsage(ctx, "worker"), undefined);
	} finally {
		delete bridge.capture;
		delete bridge.record;
	}
});

await test("subagent stdout records finalized usage live, tied to the launching goal and runtime", async () => {
	const home = mkdtempSync(join(tmpdir(), "pi goal worker-"));
	const envKeys = ["HOME", "USERPROFILE", "PI_FLEET_HOME"];
	const originalEnv = envKeys.map((key) => process.env[key]);
	const originalSpawn = childProcess.spawn;
	const children = [];
	try {
		process.env.HOME = process.env.USERPROFILE = home;
		process.env.PI_FLEET_HOME = join(home, "fleet");
		const extensions = join(home, ".pi", "agent", "extensions");
		mkdirSync(extensions, { recursive: true });
		writeFileSync(join(extensions, "guardian.ts"), "");
		childProcess.spawn = (_command, _argv, { env }) => {
			const child = new EventEmitter();
			child.stdout = new EventEmitter();
			child.stdout.setEncoding = () => {};
			child.kill = () => true;
			child.emitLine = (event) => child.stdout.emit("data", JSON.stringify(event) + "\n");
			child.agentDir = env.PI_GUARDIAN_AGENT_DIR;
			children.push(child);
			return child;
		};
		syncBuiltinESMExports();
		const { default: loadSubagents } = await import("../agent/extensions/subagents.ts");
		const ctx = {
			cwd: home, hasUI: false, model: { provider: "test", id: "model" },
			sessionManager: { getSessionName: () => "test", getSessionId: () => "test session" },
			ui: { notify: () => {} },
		};
		const runtime = () => {
			const tools = new Map(), commands = new Map(), handlers = new Map();
			loadSubagents({
				registerTool: (tool) => tools.set(tool.name, tool),
				registerCommand: (name, command) => commands.set(name, command),
				on: (event, handler) => handlers.set(event, handler),
			});
			const execute = (name, args) => tools.get(name).execute(name, args, undefined, undefined, ctx);
			return {
				cap: (n) => commands.get("subagents").handler(`cap ${n}`, ctx),
				launch: async (id) => {
					const result = await execute("subagent_spawn", { id, instruction: "Test only", model: "model" });
					assert.ok(!result.isError, result.content[0].text);
					return result.details.status;
				},
				wait: (id) => execute("subagent_wait", { agent_ids: [id] }),
				shutdown: () => handlers.get("session_shutdown")({ reason: "reload" }, ctx),
			};
		};
		const previous = runtime();
		await previous.cap(1);
		const captures = [];
		const entries = [];
		let goal = "first-goal";
		bridge.capture = (captureCtx) => {
			assert.strictEqual(captureCtx, ctx);
			captures.push(goal);
			return goal;
		};
		let rejectUsage = false;
		bridge.record = (...args) => {
			if (rejectUsage) throw new Error("usage persist failed");
			entries.push(args);
		};
		assert.strictEqual(getGoalUsageBridge(), (await import(`${lib}?reloaded`)).getGoalUsageBridge());
		assert.equal(await previous.launch("worker"), "streaming");
		assert.equal(await previous.launch("queued"), "queued");
		assert.equal(children.length, 1);
		assert.deepEqual(captures, ["first-goal", "first-goal"]);
		goal = "changed-goal";

		const [first] = children;
		const end = assistantEnd({ input: 12, output: 3, cacheRead: 99, cacheWrite: 50, totalTokens: 164 });
		const line = JSON.stringify(end);
		first.stdout.emit("data", line.slice(0, 20));
		assert.deepEqual(entries, []);
		first.stdout.emit("data", line.slice(20) + "\n");
		assert.equal(entries.length, 1, "don't wait for process exit to account");
		const eventNs = entries[0][2].split(":")[0];
		first.emitLine({ type: "message_update", message: end.message });
		first.emitLine({ type: "turn_end", message: end.message });
		first.emitLine({ type: "agent_end", messages: [end.message] });
		first.emitLine({ ...end, message: { ...end.message, role: "toolResult" } });
		first.emitLine(assistantEnd(undefined));
		first.emitLine(assistantEnd({ input: "8", output: -2, totalTokens: 50 }));
		first.emitLine(assistantEnd({ input: Number.MAX_SAFE_INTEGER, output: 1 }));
		first.stdout.emit("data", "{malformed\nnull\n");
		first.emitLine(end); // A later assistant message may carry identical usage and content.
		const aborted = assistantEnd({ output: 2 });
		aborted.message.stopReason = "aborted";
		first.emitLine(aborted);
		assert.deepEqual(entries, [
			["first-goal", "worker", `${eventNs}:1`, 15],
			["first-goal", "worker", `${eventNs}:2`, 15],
			["first-goal", "worker", `${eventNs}:3`, 2],
		]);
		first.emit("exit", 1);
		await previous.wait("worker");
		const queued = children[1];
		assert.ok(queued, "queued child starts after first exits");
		queued.emitLine(end);
		assert.equal(entries.length, 4);
		assert.equal(entries[3][0], "first-goal");
		assert.equal(entries[3][1], "queued");
		assert.notEqual(entries[3][2], entries[0][2]);
		assert.deepEqual(captures, ["first-goal", "first-goal"]);
		rejectUsage = true;
		queued.emitLine(end);
		assert.match(readFileSync(join(queued.agentDir, "stderr.log"), "utf8"), /goal usage recording failed: Error: usage persist failed/);
		rejectUsage = false;
		queued.emitLine(end);
		assert.equal(entries.length, 5, "a failed record does not interrupt the pipe");
		assert.match(entries[4][2], /:3$/, "a failed write does not reuse an event ID");

		delete bridge.capture;
		delete bridge.record;
		queued.emitLine(end);
		assert.equal(entries.length, 5, "shutdown clears attribution even before the old stdout watcher stops");
		const replacementEntries = [];
		bridge.capture = () => "replacement-goal";
		bridge.record = (...args) => replacementEntries.push(args);
		queued.emitLine(end);
		assert.deepEqual(replacementEntries, [], "late stdout cannot reach a replacement runtime's hook");
		await previous.shutdown();
		queued.emitLine(end);
		queued.emit("exit", null);
		await previous.wait("queued");
		assert.equal(entries.length, 5);
		assert.equal(replacementEntries.length, 0);
		assert.equal(readFileSync(join(queued.agentDir, "events.jsonl"), "utf8").trim().split("\n").length, 6,
			"unattributed events still land in the diagnostic log, without replay");

		const replacement = runtime();
		assert.equal(await replacement.launch("worker"), "streaming");
		const child = children.at(-1);
		child.emitLine(end);
		assert.equal(replacementEntries.length, 1);
		assert.deepEqual(replacementEntries[0].slice(0, 2), ["replacement-goal", "worker"]);
		assert.notEqual(replacementEntries[0][2], entries[0][2], "reusing a worker name does not reuse event IDs");
		child.emit("exit", 0);
		await replacement.wait("worker");
	} finally {
		delete bridge.capture;
		delete bridge.record;
		childProcess.spawn = originalSpawn;
		syncBuiltinESMExports();
		for (const [i, key] of envKeys.entries()) {
			if (originalEnv[i] === undefined) delete process.env[key];
			else process.env[key] = originalEnv[i];
		}
		rmSync(home, { recursive: true, force: true });
	}
});
