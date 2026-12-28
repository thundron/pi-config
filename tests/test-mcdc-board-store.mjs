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

// ── 2. extractMentions (code stripping, trailing-dot normalization, hex/num filter, dedup) ──
assert.deepEqual(mod.extractMentions("no mentions here"), []);
assert.deepEqual(
	mod.extractMentions("@Alpha. sync @ALL and @alpha `@quoted` ```\n@fenced\n``` @0xbbc @42 @scope/pkg @@dup @v1.2-fix"),
	["alpha", "all", "v1.2-fix"],
);
// Force trailing-dot-only token edge case (`@.` doesn't match MENTION_RE; test pure-digit & empty-after-strip indirectly via regex)
assert.deepEqual(mod.extractMentions("check @pi-50.. and @0x10 and @99"), ["pi-50"]);

// ── 3. validateBoardMessage ──────────────────────────────────────────────────
assert.equal(mod.validateBoardMessage(123).ok, false);
assert.equal(mod.validateBoardMessage("   ").ok, false);
assert.equal(mod.validateBoardMessage("x".repeat(mod.MAX_BOARD_MESSAGE_BYTES + 1)).ok, false);
assert.deepEqual(mod.validateBoardMessage("  ready  "), { ok: true, value: "ready" });

// ── 4. clampBoardReadLimit & clampBoardOffset ────────────────────────────────
assert.equal(mod.clampBoardReadLimit(undefined), mod.DEFAULT_BOARD_READ_LIMIT);
assert.equal(mod.clampBoardReadLimit(2.5), mod.DEFAULT_BOARD_READ_LIMIT);
assert.equal(mod.clampBoardReadLimit(0), 1);
assert.equal(mod.clampBoardReadLimit(500), mod.MAX_BOARD_READ_LIMIT);
assert.equal(mod.clampBoardReadLimit(25), 25);

assert.equal(mod.clampBoardOffset("bad"), 0);
assert.equal(mod.clampBoardOffset(1.5), 0);
assert.equal(mod.clampBoardOffset(-5), 0);
assert.equal(mod.clampBoardOffset(128), 128);

// ── 5. parseBoardBuffer (byte offsets, CRLF, UTF-8 partial head/tail) ────────
assert.deepEqual(mod.parseBoardBuffer(Buffer.alloc(0), 10, false), { entries: [], nextOffset: 10 });
assert.deepEqual(mod.parseBoardBuffer(Buffer.from("no-newline-at-all", "utf8"), 10, true), {
	entries: [],
	nextOffset: 27,
});
assert.deepEqual(mod.parseBoardBuffer(Buffer.from("incomplete-tail", "utf8"), 10, false), {
	entries: [],
	nextOffset: 10,
});
assert.deepEqual(mod.parseBoardBuffer(Buffer.from("cut-head\nincomplete-tail", "utf8"), 100, true), {
	entries: [],
	nextOffset: 109,
});

const lines = [
	"partial-cut-head-é",
	"",
	"{bad json",
	"null",
	"42",
	JSON.stringify({ ts: 123, sender: "a", message: "m" }),
	JSON.stringify({ ts: "t", sender: 123, message: "m" }),
	JSON.stringify({ ts: "t", sender: "a", message: 123 }),
	JSON.stringify({ id: "m1", ts: "2026-01-01T00:00:00Z", sender: "coord", message: "hi @W1", mentions: ["W1", 99] }),
	JSON.stringify({ id: "", ts: "2026-01-01T00:00:01Z", sender: "w1", message: "ack @ALL" }),
];
// Mix CRLF and LF plus an incomplete trailing line without newline
const rawBuf = Buffer.from(`${lines.join("\r\n")}\n{"ts":"unterminated`, "utf8");
const parsed = mod.parseBoardBuffer(rawBuf, 50, true);
assert.equal(parsed.entries.length, 2);
assert.equal(parsed.entries[0].id, "m1");
assert.deepEqual(parsed.entries[0].mentions, ["w1"]);
assert.match(parsed.entries[1].id, /^off-/);
assert.deepEqual(parsed.entries[1].mentions, ["all"]);
assert.equal(parsed.nextOffset, 50 + rawBuf.lastIndexOf(0x0a) + 1);

// Also cover LF-only line (no preceding \r), empty line at pos===nl, and kind/silent parsing
const lfBuf = Buffer.from(
	`\n${JSON.stringify({ ts: "t", sender: "s", kind: "status", message: "ok" })}\n` +
	`${JSON.stringify({ ts: "t2", sender: "s", kind: "", silent: true, message: "fyi" })}\n`,
	"utf8",
);
const lfParsed = mod.parseBoardBuffer(lfBuf, 0, false);
assert.equal(lfParsed.entries.length, 2);
assert.equal(lfParsed.entries[0].offset, 1);
assert.equal(lfParsed.entries[0].kind, "status");
assert.equal(lfParsed.entries[0].silent, true);
assert.equal(lfParsed.entries[1].kind, undefined);
assert.equal(lfParsed.entries[1].silent, true);

// ── 6. filterBoardEntries (@all + excludeSender + excludeSilent) & formatters ─
const sample = [
	{ id: "1", offset: 0, ts: "t1", sender: "Coord", message: "@all start", mentions: ["all"] },
	{ id: "2", offset: 40, ts: "t2", sender: "w1", kind: "status", silent: true, message: "status @w2", mentions: ["w2"] },
	{ id: "3", offset: 80, ts: "t3", sender: "w2", message: "hi @w1", mentions: ["w1"] },
];
assert.deepEqual(mod.filterBoardEntries([], {}), { entries: [], truncated: false });
assert.deepEqual(mod.filterBoardEntries(sample, {}), { entries: sample, truncated: false });
assert.deepEqual(mod.filterBoardEntries(sample, { excludeSilent: true }), { entries: [sample[0], sample[2]], truncated: false });
assert.deepEqual(mod.filterBoardEntries(sample, { mention: "W1", excludeSender: "w1" }), {
	entries: [sample[0], sample[2]],
	truncated: false,
});
assert.deepEqual(mod.filterBoardEntries(sample, { mention: "w1", limit: 1 }), {
	entries: [sample[2]],
	truncated: true,
});
assert.deepEqual(mod.filterBoardEntries(sample, { excludeSender: "w2" }), {
	entries: [sample[0], sample[1]],
	truncated: false,
});
assert.deepEqual(mod.filterBoardEntries(sample, { mention: "nobody" }), {
	entries: [sample[0]],
	truncated: false,
});
assert.equal(mod.formatBoardEntry(sample[0]), "[@0 t1] @Coord: @all start");
assert.equal(mod.formatBoardInbox([]), "");
assert.match(mod.formatBoardInbox([sample[0]]), /<board_inbox>[\s\S]*@all start[\s\S]*<\/board_inbox>/);

console.log("✓ board-store MC/DC vectors passed");
