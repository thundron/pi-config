#!/usr/bin/env node
// Strict 100% MC/DC test suite for agent/extensions/lib/board-store.ts.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

if (!process.execArgv.includes("--experimental-strip-types")) {
	const r = spawnSync(
		process.execPath,
		["--experimental-strip-types", "--no-warnings=DeprecationWarning", fileURLToPath(import.meta.url)],
		{ stdio: "inherit" },
	);
	process.exit(r.status ?? 1);
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mod = await import(pathToFileURL(resolve(repoRoot, "agent/extensions/lib/board-store.ts")).href);

// ── 1. mergeBoardTools ───────────────────────────────────────────────────────
assert.equal(mod.mergeBoardTools(undefined, true), undefined);
assert.deepEqual(mod.mergeBoardTools(["read"], false), ["read"]);
assert.deepEqual(mod.mergeBoardTools([], true), []);
assert.deepEqual(mod.mergeBoardTools(["read", "grep"], true), ["read", "grep", "board_post", "board_read"]);
assert.deepEqual(mod.mergeBoardTools(["read", "board_post", "board_read"], true), ["read", "board_post", "board_read"]);

// ── 2. extractMentions ───────────────────────────────────────────────────────
assert.deepEqual(mod.extractMentions("no mentions here"), []);
assert.deepEqual(mod.extractMentions("@alpha please sync with @beta and @alpha"), ["alpha", "beta"]);

// ── 3. validateBoardMessage ──────────────────────────────────────────────────
assert.equal(mod.validateBoardMessage(123).ok, false);
assert.equal(mod.validateBoardMessage("   ").ok, false);
assert.equal(mod.validateBoardMessage("x".repeat(mod.MAX_BOARD_MESSAGE_BYTES + 1)).ok, false);
assert.deepEqual(mod.validateBoardMessage("  ready  "), { ok: true, value: "ready" });

// ── 4. clampBoardReadLimit ───────────────────────────────────────────────────
assert.equal(mod.clampBoardReadLimit(undefined), mod.DEFAULT_BOARD_READ_LIMIT);
assert.equal(mod.clampBoardReadLimit(2.5), mod.DEFAULT_BOARD_READ_LIMIT);
assert.equal(mod.clampBoardReadLimit(0), 1);
assert.equal(mod.clampBoardReadLimit(500), mod.MAX_BOARD_READ_LIMIT);
assert.equal(mod.clampBoardReadLimit(25), 25);

// ── 5. parseBoardJsonl ───────────────────────────────────────────────────────
assert.deepEqual(mod.parseBoardJsonl(""), []);
const mixed = [
	"",
	"{bad json",
	"null",
	"42",
	JSON.stringify({ seq: "1", ts: "t", sender: "a", message: "m" }),
	JSON.stringify({ seq: 1.5, ts: "t", sender: "a", message: "m" }),
	JSON.stringify({ seq: 0, ts: "t", sender: "a", message: "m" }),
	JSON.stringify({ seq: 1, ts: 123, sender: "a", message: "m" }),
	JSON.stringify({ seq: 1, ts: "t", sender: 123, message: "m" }),
	JSON.stringify({ seq: 1, ts: "t", sender: "a", message: 123 }),
	JSON.stringify({ seq: 1, ts: "2026-01-01T00:00:00Z", sender: "coord", message: "hi @w1", mentions: ["w1", 99] }),
	JSON.stringify({ seq: 2, ts: "2026-01-01T00:00:01Z", sender: "w1", message: "ack @coord" }),
].join("\n");
const parsed = mod.parseBoardJsonl(mixed);
assert.deepEqual(parsed, [
	{ seq: 1, ts: "2026-01-01T00:00:00Z", sender: "coord", message: "hi @w1", mentions: ["w1"] },
	{ seq: 2, ts: "2026-01-01T00:00:01Z", sender: "w1", message: "ack @coord", mentions: ["coord"] },
]);

// ── 6. filterBoardEntries & formatBoardEntry ─────────────────────────────────
const sample = [
	{ seq: 3, ts: "t3", sender: "a", message: "m3 @w1", mentions: ["w1"] },
	{ seq: 1, ts: "t1", sender: "a", message: "m1 @w2", mentions: ["w2"] },
	{ seq: 2, ts: "t2", sender: "a", message: "m2 @w1", mentions: ["w1"] },
];
assert.deepEqual(mod.filterBoardEntries([], {}), {
	entries: [],
	lastSeq: 0,
	truncated: false,
});
assert.deepEqual(mod.filterBoardEntries(sample, {}), {
	entries: sample,
	lastSeq: 3,
	truncated: false,
});
assert.deepEqual(mod.filterBoardEntries(sample, { sinceSeq: 0, mention: "  " }), {
	entries: sample,
	lastSeq: 3,
	truncated: false,
});
assert.deepEqual(mod.filterBoardEntries(sample, { mention: "w1" }), {
	entries: [sample[0], sample[2]],
	lastSeq: 3,
	truncated: false,
});
assert.deepEqual(mod.filterBoardEntries(sample, { sinceSeq: 1, mention: "w1", limit: 1 }), {
	entries: [sample[2]],
	lastSeq: 3,
	truncated: true,
});
assert.equal(mod.formatBoardEntry(parsed[0]), "[#1 2026-01-01T00:00:00Z] @coord: hi @w1");

console.log("✓ board-store MC/DC vectors passed");
