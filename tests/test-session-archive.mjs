#!/usr/bin/env node
// Archive and restore real session files with the installed pi's SessionManager.
// Usage: node tests/test-session-archive.mjs
// Skips (exit 0) when no pi-coding-agent install can be found.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";

if (!process.env.PI_SESSION_ARCHIVE_TEST_BOOTSTRAPPED) {
	const managed = join(homedir(), ".pi", "agent", "install");
	const release = existsSync(join(managed, "current-version"))
		? readFileSync(join(managed, "current-version"), "utf8").trim()
		: "";
	const pkg = process.env.PI_CODING_AGENT_DIR
		?? join(managed, "releases", release, "node_modules", "@earendil-works", "pi-coding-agent");
	if (!existsSync(join(pkg, "dist", "index.js"))) {
		console.log(`test-session-archive: SKIP (no pi-coding-agent at ${pkg}; set PI_CODING_AGENT_DIR)`);
		process.exit(0);
	}
	// Resolve pi and its dependencies from the install, as pi's loader does.
	const parent = pathToFileURL(join(pkg, "package.json")).href;
	const hook = `import{registerHooks}from"node:module";registerHooks({resolve(s,c,n){return n(s,/^(typebox|@earendil-works\\/)/.test(s)?{...c,parentURL:${JSON.stringify(parent)}}:c)}});`;
	const r = spawnSync(process.execPath, [
		"--experimental-strip-types", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
		"--import", `data:text/javascript,${encodeURIComponent(hook)}`,
		"--eval", `import(${JSON.stringify(import.meta.url)})`,
	], { stdio: "inherit", env: { ...process.env, PI_SESSION_ARCHIVE_TEST_BOOTSTRAPPED: "1" } });
	process.exit(r.status ?? 1);
}

const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const { default: sessionArchive } = await import("../agent/extensions/session-archive.ts");

const root = mkdtempSync(join(tmpdir(), "pi session archive-"));
const sessions = join(root, "sessions");
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function session() {
	const manager = SessionManager.create(root, sessions);
	return {
		manager,
		say: (text) => manager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }),
		reply: (text, model = "m2") => manager.appendMessage({
			role: "assistant", content: [{ type: "text", text }], api: "test", provider: "p", model, usage, stopReason: "stop", timestamp: Date.now(),
		}),
	};
}

function load(manager, overrides = {}) {
	const handlers = new Map(), tools = new Map(), commands = new Map();
	sessionArchive({
		on: (event, handler) => handlers.set(event, handler),
		registerTool: (tool) => tools.set(tool.name, tool),
		registerCommand: (name, command) => commands.set(name, command),
	});
	const notes = [];
	const switched = [];
	const ctx = {
		hasUI: true,
		sessionManager: { ...Object.fromEntries(["getSessionFile", "getHeader", "getEntries", "getBranch", "getLeafId", "getSessionName", "buildContextEntries", "buildSessionProjection"].map((name) => [name, manager[name].bind(manager)])), ...overrides },
		ui: { notify: (message, type) => notes.push([message, type]) },
		waitForIdle: async () => {},
		switchSession: async (path) => { switched.push(path); return { cancelled: false }; },
	};
	return {
		notes, switched,
		compact: (id) => handlers.get("session_compact")({ compactionEntry: manager.getEntry(id) }, ctx),
		tree: (newLeafId) => {
			const oldLeafId = manager.getLeafId();
			manager.branch(newLeafId);
			return handlers.get("session_tree")({ newLeafId, oldLeafId }, ctx);
		},
		search: async (pattern) => (await tools.get("session_archive_search").execute("call", { pattern }, undefined, undefined, ctx)).content[0].text,
		command: (args) => commands.get("session-archive").handler(args, ctx),
	};
}

// Session files drop undefined fields, so compare entries as they serialize.
const plain = (value) => JSON.parse(JSON.stringify(value));
const lines = (path) => readFileSync(path, "utf8").split("\n").filter(Boolean);
const ids = (path) => lines(path).slice(1).map((line) => JSON.parse(line).id).sort();
const chunks = (path) => {
	const dir = path.replace(/\.jsonl$/, ".archive");
	return readdirSync(dir).filter((name) => name.endsWith(".jsonl.zst")).sort()
		.flatMap((name) => zstdDecompressSync(readFileSync(join(dir, name))).toString("utf8").split("\n").filter(Boolean));
};

try {
	await test("a compaction moves earlier entries to the archive without changing what pi loads", async () => {
		const { manager, say, reply } = session();
		say("first question about zebras");
		const oldReply = reply("old answer", "m1");
		manager.appendModelChange("p", "m2");
		manager.appendThinkingLevelChange("high");
		manager.appendCustomEntry("goal/set", { goal: "g" });
		manager.appendSessionInfo("named session");
		for (let i = 0; i < 5; i++) {
			say(`old ${i}`);
			reply(`old reply ${i}`);
		}
		const kept = say("kept question");
		reply("kept answer");
		const compaction = manager.appendCompaction("summary", kept, 1000);
		const file = manager.getSessionFile();
		const original = lines(file);
		const archiveDir = file.replace(/\.jsonl$/, ".archive");
		mkdirSync(archiveDir);
		writeFileSync(join(archiveDir, "0001.jsonl.zst.tmp"), "left by a killed archive");
		const archive = load(manager);
		await archive.compact(compaction);
		assert.deepEqual(archive.notes, []);
		assert.deepEqual(readdirSync(archiveDir).sort(), ["0001.jsonl.zst", "index.json"], "temp files from a killed archive are removed");

		const reopened = SessionManager.open(file, sessions);
		assert.ok(lines(file).length < original.length);
		assert.deepEqual(plain(reopened.buildSessionContext()), plain(manager.buildSessionContext()));
		assert.equal(reopened.getSessionName(), "named session");
		assert.equal(reopened.getTree().length, 1, "carried entries and the kept entries form one tree");
		assert.ok(reopened.getBranch().some((entry) => entry.type === "custom" && entry.customType === "goal/set"));
		const archived = chunks(file);
		assert.ok(archived.every((line) => original.includes(line)), "archived lines are byte-for-byte originals");
		assert.deepEqual([...new Set([...ids(file), ...archived.map((line) => JSON.parse(line).id)])].sort(), original.slice(1).map((line) => JSON.parse(line).id).sort());
		assert.match(await archive.search("ZEBRAS"), /first question about zebras/);
		assert.match(await archive.search("(unclosed"), /No archived entry matches/);

		const later = reply("after the archive");
		assert.equal(SessionManager.open(file, sessions).getLeafId(), later, "pi keeps appending to the replaced file");
		const beforeTree = readFileSync(file);
		await archive.tree(later);
		assert.ok(readFileSync(file).equals(beforeTree), "a branch the file holds needs no restore");
		// A /reload builds a new extension instance while pi keeps the archived entries in memory.
		const reloaded = load(manager);
		await reloaded.tree(oldReply);
		assert.deepEqual(ids(file), manager.getEntries().map((entry) => entry.id).sort(), "navigating into archived history restores it");
		assert.deepEqual(plain(SessionManager.open(file, sessions).getEntries()), plain(manager.getEntries()));
		assert.match(reloaded.notes.at(-1)[0], /Restored archived history/);
	});

	await test("restore merges every generation back, and a reload follows", async () => {
		const { manager, say, reply } = session();
		say("one");
		reply("one");
		const first = say("two");
		reply("two");
		const archive = load(manager);
		await archive.compact(manager.appendCompaction("first", first, 10));
		say("three");
		reply("three");
		const second = say("four");
		reply("four");
		await archive.compact(manager.appendCompaction("second", second, 10));
		const file = manager.getSessionFile();
		assert.equal(readdirSync(file.replace(/\.jsonl$/, ".archive")).filter((name) => name.endsWith(".zst")).length, 2);
		await archive.command("");
		assert.match(archive.notes.at(-1)[0], /2 archive generation\(s\)/);
		await archive.command("restore");
		assert.deepEqual(archive.switched, [file]);
		assert.deepEqual(plain(SessionManager.open(file, sessions).getEntries()), plain(manager.getEntries()));
		await archive.command("restore");
		assert.equal(archive.notes.at(-1)[0], "Nothing to restore.");
	});

	await test("an unfamiliar session or a file that changed underneath is left alone", async () => {
		const { manager, say, reply } = session();
		say("one");
		reply("one");
		const kept = say("two");
		reply("two");
		const compaction = manager.appendCompaction("summary", kept, 10);
		const file = manager.getSessionFile();
		const future = load(manager, { getHeader: () => ({ ...manager.getHeader(), version: 4 }) });
		await future.compact(compaction);
		await future.compact(compaction);
		assert.deepEqual(future.notes, [["Session archive skipped: session format 4 is not 3", "warning"]], "reported once");
		const before = readFileSync(file);
		appendFileSync(file, `${JSON.stringify({ type: "custom", id: "elsewhere", parentId: compaction, timestamp: "", customType: "x" })}\n`);
		const changed = load(manager);
		await changed.compact(compaction);
		assert.match(changed.notes[0][0], /does not match the loaded session/);
		assert.ok(readFileSync(file).subarray(0, before.length).equals(before));
		assert.ok(!existsSync(file.replace(/\.jsonl$/, ".archive")));
	});
} finally {
	rmSync(root, { recursive: true, force: true });
}
