#!/usr/bin/env node
// Usage: node tests/test-subagents-event-log.mjs
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { zstdDecompressSync } from "node:zlib";

if (!process.env.PI_SUBAGENTS_EVENT_LOG_TEST_BOOTSTRAPPED) {
	const r = spawnSync(process.execPath, [
		"--experimental-strip-types", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
		"--import", new URL("./lib/stub-hook-register.mjs", import.meta.url).href,
		"--eval", `import(${JSON.stringify(import.meta.url)})`,
	], { stdio: "inherit", env: { ...process.env, PI_SUBAGENTS_EVENT_LOG_TEST_BOOTSTRAPPED: "1" } });
	process.exit(r.status ?? 1);
}

const home = mkdtempSync(join(tmpdir(), "pi event log-"));
const fleet = join(home, "fleet");
const envKeys = ["HOME", "USERPROFILE", "PI_FLEET_HOME"];
const originalEnv = envKeys.map((key) => process.env[key]);
process.env.HOME = process.env.USERPROFILE = home;
process.env.PI_FLEET_HOME = fleet;
const extensions = join(home, ".pi", "agent", "extensions");
mkdirSync(extensions, { recursive: true });
writeFileSync(join(extensions, "guardian.ts"), "");

const originalSpawn = childProcess.spawn;
const children = [];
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

function runtime(hasUI) {
	const tools = new Map(), handlers = new Map();
	const notifications = [];
	const ctx = {
		cwd: home, hasUI, model: { provider: "test", id: "model" },
		sessionManager: { getSessionName: () => "test", getSessionId: () => "session", getBranch: () => [] },
		ui: { notify: (message) => notifications.push(message), setStatus: () => {} },
	};
	loadSubagents({
		registerTool: (tool) => tools.set(tool.name, tool),
		registerCommand: () => {},
		on: (event, handler) => handlers.set(event, handler),
		getActiveTools: () => [],
	});
	return {
		ctx, notifications,
		execute: (name, args) => tools.get(name).execute(name, args, undefined, undefined, ctx),
		emit: (event, payload) => handlers.get(event)(payload, ctx),
	};
}

async function until(condition, label) {
	for (let i = 0; i < 200; i++) {
		if (condition()) return;
		await sleep(10);
	}
	assert.fail(`timed out waiting for ${label}`);
}

const unpack = (path) => zstdDecompressSync(readFileSync(path)).toString("utf8");

try {
	await test("a finished child's log keeps one copy of a repeated snapshot and is compressed on close", async () => {
		const { execute } = runtime(false);
		const spawned = await execute("subagent_spawn", { id: "worker", instruction: "Test only", model: "model" });
		assert.ok(!spawned.isError, spawned.content[0].text);
		assert.match(spawned.content[0].text, /events\.jsonl\.zst after exit/);
		const [child] = children;
		const update = { type: "tool_execution_update", toolCallId: "call", partialResult: { content: "same" } };
		for (let i = 0; i < 1000; i++) child.emitLine(update);
		child.emitLine({ type: "tool_execution_end", toolCallId: "call", result: { content: "same" } });
		child.emitLine({ type: "agent_end", messages: [] });
		const events = join(child.agentDir, "events.jsonl");
		assert.equal(readFileSync(events, "utf8").trim().split("\n").length, 3);
		child.emit("exit", 0);
		await execute("subagent_wait", { agent_ids: ["worker"] });
		assert.ok(existsSync(events), "exit alone does not end stdout");
		const plain = readFileSync(events, "utf8");
		child.emit("close", 0);
		await until(() => !existsSync(events), "compression");
		assert.equal(unpack(`${events}.zst`), plain);
	});

	await test("session_start compresses only settled logs left by earlier sessions", async () => {
		const agents = join(fleet, "runs", "earlier", "agents");
		const day = 24 * 60 * 60 * 1000;
		const old = (Date.now() - 2 * day) / 1000;
		const write = (id, state, ageSeconds = old) => {
			const dir = join(agents, id);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "state.json"), JSON.stringify(state));
			writeFileSync(join(dir, "events.jsonl"), `{"type":"agent_end","id":"${id}"}\n`);
			utimesSync(join(dir, "events.jsonl"), ageSeconds, ageSeconds);
			return join(dir, "events.jsonl");
		};
		const done = write("done", { status: "done", endedAt: 1 });
		const orphaned = write("orphaned", { status: "streaming", pid: process.pid });
		const live = write("live", { status: "streaming", pid: process.pid }, Date.now() / 1000);
		const justEnded = write("just-ended", { status: "done", endedAt: Date.now() }, Date.now() / 1000);
		const deadTemp = join(agents, "live", "events.jsonl.zst.0123abcd.tmp");
		const busyTemp = join(agents, "done", "events.jsonl.zst.4567cdef.tmp");
		writeFileSync(deadTemp, "partial");
		utimesSync(deadTemp, old, old);
		writeFileSync(busyTemp, "partial");
		mkdirSync(join(fleet, "runs", "never-spawned"));
		writeFileSync(join(fleet, "runs", "stray-file"), "");

		const { emit, notifications } = runtime(true);
		await emit("session_start", { reason: "startup" });
		await until(() => !existsSync(done) && !existsSync(orphaned) && !existsSync(deadTemp), "the sweep");
		assert.equal(unpack(`${done}.zst`), `{"type":"agent_end","id":"done"}\n`);
		assert.equal(unpack(`${orphaned}.zst`), `{"type":"agent_end","id":"orphaned"}\n`, "a PID that is alive now proves nothing");
		assert.ok(existsSync(live) && !existsSync(`${live}.zst`), "a log written recently is left alone");
		assert.ok(existsSync(justEnded) && !existsSync(`${justEnded}.zst`), "a just-finished log may still be flushing");
		assert.ok(existsSync(busyTemp), "a recent temp file may belong to another parent's compressor");
		assert.deepEqual(notifications, []);
	});

	await test("a log another parent compresses first is not reported as a failure", async () => {
		const dir = join(fleet, "runs", "raced", "agents", "worker");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "state.json"), JSON.stringify({ status: "done", endedAt: 1 }));
		const events = join(dir, "events.jsonl");
		writeFileSync(events, "{\"type\":\"agent_end\"}\n");
		const old = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;
		utimesSync(events, old, old);
		const originalRename = fsPromises.rename;
		let raced = false;
		fsPromises.rename = async (from, to) => {
			if (!to.startsWith(dir)) return originalRename(from, to);
			// What Windows does when the other parent renamed its copy into place first.
			writeFileSync(to, "");
			raced = true;
			throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
		};
		syncBuiltinESMExports();
		try {
			const { emit, notifications } = runtime(true);
			await emit("session_start", { reason: "startup" });
			await until(() => raced && readdirSync(dir).every((name) => !name.endsWith(".tmp")), "the raced rename");
			await sleep(50);
			assert.deepEqual(notifications, []);
			assert.ok(!existsSync(join(dir, "stderr.log")));
		} finally {
			fsPromises.rename = originalRename;
			syncBuiltinESMExports();
		}
	});
} finally {
	childProcess.spawn = originalSpawn;
	syncBuiltinESMExports();
	for (const [i, key] of envKeys.entries()) {
		if (originalEnv[i] === undefined) delete process.env[key];
		else process.env[key] = originalEnv[i];
	}
	rmSync(home, { recursive: true, force: true });
}
