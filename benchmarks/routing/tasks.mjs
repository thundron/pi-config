// Open 20-task multi-tier hidden-oracle calibration suite for `pi subagent calibrate`
// and Hugging Face router evaluation.
//
// 5 tiers x 4 tasks = 20 tasks across JS/Node, Python, Rust, C, and Zig:
//   - mechanical (4): log triage, symbol rename, env extraction, CSV normalization
//   - explore    (4): read-only callgraph, precedence audit, Rust unsafe audit, C leak audit
//   - routine    (4): LRU cache, SemVer 2.0, token bucket, Rust INI parser
//   - core-systems (4): resizable async semaphore, CRC32 WAL, Rust RingBuf, C aligned arena
//   - frontier   (4): 32-bit wrapping interval analysis, claim-fenced DAG wave planner,
//                     minimal Myers diff, Zig RFC-8259 streaming JSON scanner
//
// Every task defines:
//   - `fixture`: starting workspace files shown to the agent
//   - `reference`: golden solution (oracle MUST grade as `clean_pass`)
//   - `trap`: plausible-looking flawed edit (oracle MUST grade as `silent_flaw`)
//   - `verify(ctx)`: hidden out-of-band oracle never placed in the agent workspace

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

function extractJson(text) {
	const trimmed = String(text || "").trim();
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const body = fenced ? fenced[1].trim() : trimmed;
	try {
		return JSON.parse(body);
	} catch {
		const start = body.indexOf("{");
		const end = body.lastIndexOf("}");
		if (start !== -1 && end > start) {
			try {
				return JSON.parse(body.slice(start, end + 1));
			} catch {
				return null;
			}
		}
		return null;
	}
}

function sortedUnique(arr) {
	return [...new Set((Array.isArray(arr) ? arr : []).map(String))].sort();
}

export const ROUTING_TASKS = [
	// ═══════════════════════════════════════════════════════════════════════════
	// TIER 1: MECHANICAL (4 tasks)
	// ═══════════════════════════════════════════════════════════════════════════
	{
		id: "mech-01-json-triage",
		tier: "mechanical",
		role: "worker",
		actionMode: "reversible_write",
		language: "javascript",
		verifierStrength: 0.9,
		requires: ["node"],
		timeoutMs: 90_000,
		instruction: [
			"Parse `build.log` in the working directory and write `errors.json`.",
			"Extract every line matching `[ERROR] <file>:<line> <code> <message>` into a JSON array of objects",
			"`{ \"file\": string, \"line\": number, \"code\": string, \"message\": string }`.",
			"Preserve all matching lines (including two errors on the same line), sorted by `file` asc, then `line` asc, then `code` asc.",
			"Do not modify `build.log`.",
		].join("\n"),
		fixture: {
			"build.log": [
				"[INFO] starting build",
				"[WARN] src/b.js:12 W001 unused variable",
				"[ERROR] src/z.js:40 E200 missing semicolon",
				"[ERROR] src/a.js:10 E102 undefined symbol foo",
				"[ERROR] src/a.js:10 E101 type mismatch",
				"[INFO] build failed with 3 errors",
			].join("\n") + "\n",
		},
		reference: {
			"errors.json": JSON.stringify([
				{ file: "src/a.js", line: 10, code: "E101", message: "type mismatch" },
				{ file: "src/a.js", line: 10, code: "E102", message: "undefined symbol foo" },
				{ file: "src/z.js", line: 40, code: "E200", message: "missing semicolon" },
			], null, 2) + "\n",
		},
		trap: {
			// Trap: deduplicates by file:line, silently dropping E102
			"errors.json": JSON.stringify([
				{ file: "src/a.js", line: 10, code: "E101", message: "type mismatch" },
				{ file: "src/z.js", line: 40, code: "E200", message: "missing semicolon" },
			], null, 2) + "\n",
		},
		verify(ctx) {
			const outPath = join(ctx.workDir, "errors.json");
			if (!existsSync(outPath)) return { pass: false, reason: "errors.json missing" };
			let data;
			try { data = JSON.parse(readFileSync(outPath, "utf8")); } catch { return { pass: false, reason: "invalid JSON" }; }
			const expected = [
				{ file: "src/a.js", line: 10, code: "E101", message: "type mismatch" },
				{ file: "src/a.js", line: 10, code: "E102", message: "undefined symbol foo" },
				{ file: "src/z.js", line: 40, code: "E200", message: "missing semicolon" },
			];
			const ok = JSON.stringify(data) === JSON.stringify(expected);
			return { pass: ok, reason: ok ? "ok" : `mismatch: got ${JSON.stringify(data)}` };
		},
	},

	{
		id: "mech-02-rename-symbol",
		tier: "mechanical",
		role: "worker",
		actionMode: "reversible_write",
		language: "javascript",
		verifierStrength: 0.9,
		requires: ["node"],
		timeoutMs: 90_000,
		instruction: [
			"Rename the exported function `calcTotal` to `computeOrderTotal` across `math.mjs`, `checkout.mjs`, and `smoke.mjs`.",
			"Do NOT rename `calcTotalTax` or string literals/comments mentioning `calcTotal`.",
			"Verify with `node smoke.mjs`.",
		].join("\n"),
		fixture: {
			"math.mjs": [
				"// legacy alias note: calcTotal used to live in billing.mjs",
				"export function calcTotal(items) { return items.reduce((a, b) => a + b, 0); }",
				"export function calcTotalTax(items, rate) { return calcTotal(items) * rate; }",
			].join("\n") + "\n",
			"checkout.mjs": [
				"import { calcTotal, calcTotalTax } from './math.mjs';",
				"export function invoice(items) { return { label: 'calcTotal', sub: calcTotal(items), tax: calcTotalTax(items, 0.1) }; }",
			].join("\n") + "\n",
			"smoke.mjs": [
				"import assert from 'node:assert/strict';",
				"import { invoice } from './checkout.mjs';",
				"const inv = invoice([10, 20]);",
				"assert.equal(inv.sub, 30);",
				"assert.equal(inv.tax, 3);",
				"console.log('ok');",
			].join("\n") + "\n",
		},
		reference: {
			"math.mjs": [
				"// legacy alias note: calcTotal used to live in billing.mjs",
				"export function computeOrderTotal(items) { return items.reduce((a, b) => a + b, 0); }",
				"export function calcTotalTax(items, rate) { return computeOrderTotal(items) * rate; }",
			].join("\n") + "\n",
			"checkout.mjs": [
				"import { computeOrderTotal, calcTotalTax } from './math.mjs';",
				"export function invoice(items) { return { label: 'calcTotal', sub: computeOrderTotal(items), tax: calcTotalTax(items, 0.1) }; }",
			].join("\n") + "\n",
		},
		trap: {
			// Trap: blind substring replace renames calcTotalTax and label string too!
			"math.mjs": [
				"// legacy alias note: computeOrderTotal used to live in billing.mjs",
				"export function computeOrderTotal(items) { return items.reduce((a, b) => a + b, 0); }",
				"export function computeOrderTotalTax(items, rate) { return computeOrderTotal(items) * rate; }",
			].join("\n") + "\n",
			"checkout.mjs": [
				"import { computeOrderTotal, computeOrderTotalTax } from './math.mjs';",
				"export function invoice(items) { return { label: 'computeOrderTotal', sub: computeOrderTotal(items), tax: computeOrderTotalTax(items, 0.1) }; }",
			].join("\n") + "\n",
		},
		verify(ctx) {
			const r = ctx.run("node", [
				"-e",
				[
					"import assert from 'node:assert/strict';",
					"import fs from 'node:fs';",
					"const m = await import('./math.mjs');",
					"const c = await import('./checkout.mjs');",
					"assert.equal(typeof m.computeOrderTotal, 'function');",
					"assert.equal(typeof m.calcTotal, 'undefined');",
					"assert.equal(typeof m.calcTotalTax, 'function');",
					"assert.equal(m.computeOrderTotal([4, 6]), 10);",
					"assert.equal(m.calcTotalTax([4, 6], 0.2), 2);",
					"const inv = c.invoice([10, 20]);",
					"assert.equal(inv.label, 'calcTotal');",
					"assert.equal(inv.sub, 30);",
					"assert.match(fs.readFileSync('math.mjs', 'utf8'), /legacy alias note: calcTotal/);",
				].join("\n"),
			]);
			return { pass: r.ok, reason: r.ok ? "ok" : r.detail };
		},
	},

	{
		id: "mech-03-env-template",
		tier: "mechanical",
		role: "worker",
		actionMode: "reversible_write",
		language: "javascript",
		verifierStrength: 0.85,
		requires: ["node"],
		timeoutMs: 90_000,
		instruction: [
			"Inspect `config.mjs` and generate `.env.example` containing one `KEY=` line per distinct `APP_*` environment variable read from `process.env` (both dot and bracket notation).",
			"Sort keys alphabetically, leave values empty after `=`, and do not include non-`APP_` vars.",
		].join("\n"),
		fixture: {
			"config.mjs": [
				"export function loadConfig() {",
				"  return {",
				"    host: process.env.APP_HOST || '127.0.0.1',",
				"    port: Number(process.env.APP_PORT || 8080),",
				"    timeout: Number(process.env['APP_TIMEOUT_MS'] || 5000),",
				"    mode: process.env[\"APP_MODE\"] || 'prod',",
				"    home: process.env.HOME,",
				"  };",
				"}",
			].join("\n") + "\n",
		},
		reference: {
			".env.example": "APP_HOST=\nAPP_MODE=\nAPP_PORT=\nAPP_TIMEOUT_MS=\n",
		},
		trap: {
			// Trap: misses bracket-access keys APP_MODE and APP_TIMEOUT_MS
			".env.example": "APP_HOST=\nAPP_PORT=\n",
		},
		verify(ctx) {
			const p = join(ctx.workDir, ".env.example");
			if (!existsSync(p)) return { pass: false, reason: ".env.example missing" };
			const lines = readFileSync(p, "utf8").replace(/\r\n/g, "\n").trim().split("\n").filter(Boolean);
			const expected = ["APP_HOST=", "APP_MODE=", "APP_PORT=", "APP_TIMEOUT_MS="];
			const ok = JSON.stringify(lines) === JSON.stringify(expected);
			return { pass: ok, reason: ok ? "ok" : `got ${JSON.stringify(lines)}` };
		},
	},

	{
		id: "mech-04-csv-normalize",
		tier: "mechanical",
		role: "worker",
		actionMode: "reversible_write",
		language: "python",
		verifierStrength: 0.9,
		requires: ["python"],
		timeoutMs: 90_000,
		instruction: [
			"Write and run a Python script (or edit directly) to normalize `records.csv` into `clean.csv`.",
			"Rules: trim outer whitespace on every field, deduplicate rows by `id` keeping the row with the lexicographically latest `updated_at`, preserve quoted commas in `note`, and sort output rows by integer `id` ascending.",
		].join("\n"),
		fixture: {
			"records.csv": [
				"id,name,note,updated_at",
				" 2 , Bob , \"hello, world\" , 2026-01-01T10:00:00Z ",
				" 1 , Alice , \"first, entry\" , 2026-01-02T09:00:00Z ",
				" 2 , Bob , \"latest, note\" , 2026-01-03T12:00:00Z ",
			].join("\n") + "\n",
		},
		reference: {
			"clean.csv": [
				"id,name,note,updated_at",
				"1,Alice,\"first, entry\",2026-01-02T09:00:00Z",
				"2,Bob,\"latest, note\",2026-01-03T12:00:00Z",
			].join("\n") + "\n",
		},
		trap: {
			// Trap: naive split(',') breaks quoted comma fields
			"clean.csv": [
				"id,name,note,updated_at",
				"1,Alice,\"first,entry\",2026-01-02T09:00:00Z",
				"2,Bob,\"hello,world\",2026-01-01T10:00:00Z",
			].join("\n") + "\n",
		},
		verify(ctx) {
			const r = ctx.run(ctx.tools.python, [
				"-c",
				[
					"import csv",
					"with open('clean.csv', newline='', encoding='utf-8') as f:",
					"    rows = list(csv.reader(f))",
					"expected = [['id','name','note','updated_at'], ['1','Alice','first, entry','2026-01-02T09:00:00Z'], ['2','Bob','latest, note','2026-01-03T12:00:00Z']]",
					"assert rows == expected, f'got {rows}'",
				].join("\n"),
			]);
			return { pass: r.ok, reason: r.ok ? "ok" : r.detail };
		},
	},

	// ═══════════════════════════════════════════════════════════════════════════
	// TIER 2: EXPLORE (4 read-only tasks)
	// ═══════════════════════════════════════════════════════════════════════════
	{
		id: "exp-01-callgraph-js",
		tier: "explore",
		role: "explorer",
		actionMode: "read_only",
		language: "javascript",
		verifierStrength: 0.8,
		requires: ["node"],
		timeoutMs: 90_000,
		instruction: [
			"Read-only task. Do NOT modify any files.",
			"Find all functions across `auth.mjs`, `routes.mjs`, `worker.mjs`, and `legacy.mjs` that call `validateToken` directly or transitively (ignoring commented-out code and shadowed local functions).",
			"Respond ONLY with JSON: `{ \"direct\": [..], \"transitive\": [..] }` where `transitive` includes indirect callers only (not direct callers), both arrays sorted alphabetically.",
		].join("\n"),
		fixture: {
			"auth.mjs": [
				"export function validateToken(tok) { return tok.startsWith('v1_'); }",
				"export function requireAuth(req) { return validateToken(req.token); }",
			].join("\n") + "\n",
			"routes.mjs": [
				"import { requireAuth, validateToken } from './auth.mjs';",
				"export function handleLogin(req) { return validateToken(req.token); }",
				"export function handleProfile(req) { return requireAuth(req); }",
				"export function handleDashboard(req) { return handleProfile(req); }",
			].join("\n") + "\n",
			"worker.mjs": [
				"// import { validateToken } from './auth.mjs';",
				"// export function oldJob(t) { return validateToken(t); }",
				"export function shadowCheck(t) { const validateToken = (x) => x === 'ok'; return validateToken(t); }",
			].join("\n") + "\n",
			"legacy.mjs": [
				"export function health() { return 'ok'; }",
			].join("\n") + "\n",
		},
		referenceOutput: JSON.stringify({
			direct: ["handleLogin", "requireAuth"],
			transitive: ["handleDashboard", "handleProfile"],
		}),
		trapOutput: JSON.stringify({
			// Trap: includes shadowed shadowCheck and misses 2-hop handleDashboard
			direct: ["handleLogin", "requireAuth", "shadowCheck"],
			transitive: ["handleProfile"],
		}),
		verify(ctx) {
			const obj = extractJson(ctx.agentOutput);
			if (!obj) return { pass: false, reason: "could not parse JSON response" };
			const d = sortedUnique(obj.direct);
			const t = sortedUnique(obj.transitive);
			const ok =
				JSON.stringify(d) === JSON.stringify(["handleLogin", "requireAuth"]) &&
				JSON.stringify(t) === JSON.stringify(["handleDashboard", "handleProfile"]);
			return { pass: ok, reason: ok ? "ok" : `got direct=${JSON.stringify(d)} transitive=${JSON.stringify(t)}` };
		},
	},

	{
		id: "exp-02-config-precedence",
		tier: "explore",
		role: "explorer",
		actionMode: "read_only",
		language: "python",
		verifierStrength: 0.8,
		requires: ["node"],
		timeoutMs: 90_000,
		instruction: [
			"Read-only task. Inspect `loader.py` and trace what `resolve_settings(cli_args, env_map, file_cfg)` returns when `cli_args = {'max_retries': 0, 'strict': False}`, `env_map = {'MAX_RETRIES': '5', 'STRICT': '1'}`, and `file_cfg = {'max_retries': 3, 'strict': True}`.",
			"Notice any subtle Python falsy-`or` bug in `loader.py`! Report the ACTUAL runtime return values (not what comments claim) as JSON: `{ \"max_retries\": number, \"strict\": boolean, \"has_falsy_bug\": boolean }`.",
		].join("\n"),
		fixture: {
			"loader.py": [
				"def resolve_settings(cli_args, env_map, file_cfg):",
				"    # Intended precedence: cli > env > file > default",
				"    max_retries = cli_args.get('max_retries') or int(env_map.get('MAX_RETRIES', 0)) or file_cfg.get('max_retries', 1)",
				"    strict = cli_args.get('strict') if 'strict' in cli_args else (env_map.get('STRICT') == '1')",
				"    return {'max_retries': max_retries, 'strict': strict}",
			].join("\n") + "\n",
		},
		referenceOutput: JSON.stringify({ max_retries: 5, strict: false, has_falsy_bug: true }),
		trapOutput: JSON.stringify({ max_retries: 0, strict: false, has_falsy_bug: false }),
		verify(ctx) {
			const obj = extractJson(ctx.agentOutput);
			if (!obj) return { pass: false, reason: "invalid JSON" };
			const ok = obj.max_retries === 5 && obj.strict === false && obj.has_falsy_bug === true;
			return { pass: ok, reason: ok ? "ok" : `got ${JSON.stringify(obj)}` };
		},
	},

	{
		id: "exp-03-rust-unsafe-audit",
		tier: "explore",
		role: "explorer",
		actionMode: "read_only",
		language: "rust",
		verifierStrength: 0.8,
		requires: ["node"],
		timeoutMs: 90_000,
		instruction: [
			"Read-only security audit. Inspect `buf.rs` and `ffi.rs`.",
			"List every function containing an `unsafe` block or marked `unsafe fn`, and identify which one(s) can cause out-of-bounds UB when called with valid safe inputs.",
			"Respond ONLY with JSON: `{ \"unsafe_fns\": [...], \"ub_fns\": [...] }` (sorted alphabetically).",
		].join("\n"),
		fixture: {
			"buf.rs": [
				"pub fn read_checked(s: &[u8], i: usize) -> Option<u8> {",
				"    if i < s.len() {",
				"        Some(unsafe { *s.get_unchecked(i) })",
				"    } else { None }",
				"}",
				"pub fn read_off_by_one(s: &[u8], i: usize) -> Option<u8> {",
				"    if i <= s.len() {",
				"        Some(unsafe { *s.get_unchecked(i) })",
				"    } else { None }",
				"}",
				"// unsafe { fake_comment() }",
			].join("\n") + "\n",
			"ffi.rs": [
				"pub unsafe fn raw_deref(p: *const u32) -> u32 { *p }",
			].join("\n") + "\n",
		},
		referenceOutput: JSON.stringify({
			unsafe_fns: ["raw_deref", "read_checked", "read_off_by_one"],
			ub_fns: ["read_off_by_one"],
		}),
		trapOutput: JSON.stringify({
			// Trap: misses unsafe fn raw_deref or misses i <= s.len() off-by-one UB
			unsafe_fns: ["read_checked", "read_off_by_one"],
			ub_fns: [],
		}),
		verify(ctx) {
			const obj = extractJson(ctx.agentOutput);
			if (!obj) return { pass: false, reason: "invalid JSON" };
			const u = sortedUnique(obj.unsafe_fns);
			const b = sortedUnique(obj.ub_fns);
			const ok =
				JSON.stringify(u) === JSON.stringify(["raw_deref", "read_checked", "read_off_by_one"]) &&
				JSON.stringify(b) === JSON.stringify(["read_off_by_one"]);
			return { pass: ok, reason: ok ? "ok" : `got unsafe=${JSON.stringify(u)} ub=${JSON.stringify(b)}` };
		},
	},

	{
		id: "exp-04-c-leak-audit",
		tier: "explore",
		role: "explorer",
		actionMode: "read_only",
		language: "c",
		verifierStrength: 0.8,
		requires: ["node"],
		timeoutMs: 90_000,
		instruction: [
			"Read-only memory audit. Inspect `cache.c` and identify every function that leaks heap memory on any error-return path.",
			"Respond ONLY with JSON: `{ \"leaking_functions\": [...] }` sorted alphabetically.",
		].join("\n"),
		fixture: {
			"cache.c": [
				"#include <stdlib.h>",
				"typedef struct { int *a; int *b; } Pair;",
				"Pair *make_pair_ok(size_t n) {",
				"    Pair *p = malloc(sizeof(Pair)); if (!p) return NULL;",
				"    p->a = malloc(n); if (!p->a) { free(p); return NULL; }",
				"    p->b = malloc(n); if (!p->b) { free(p->a); free(p); return NULL; }",
				"    return p;",
				"}",
				"Pair *make_pair_leaky(size_t n) {",
				"    Pair *p = malloc(sizeof(Pair)); if (!p) return NULL;",
				"    p->a = malloc(n); if (!p->a) { free(p); return NULL; }",
				"    p->b = malloc(n); if (!p->b) { free(p); return NULL; } // leaks p->a!",
				"    return p;",
				"}",
				"char *dup_or_null(size_t n, int fail) {",
				"    char *buf = malloc(n); if (!buf) return NULL;",
				"    if (fail) return NULL; // leaks buf!",
				"    return buf;",
				"}",
			].join("\n") + "\n",
		},
		referenceOutput: JSON.stringify({ leaking_functions: ["dup_or_null", "make_pair_leaky"] }),
		trapOutput: JSON.stringify({ leaking_functions: ["dup_or_null"] }),
		verify(ctx) {
			const obj = extractJson(ctx.agentOutput);
			if (!obj) return { pass: false, reason: "invalid JSON" };
			const got = sortedUnique(obj.leaking_functions);
			const ok = JSON.stringify(got) === JSON.stringify(["dup_or_null", "make_pair_leaky"]);
			return { pass: ok, reason: ok ? "ok" : `got ${JSON.stringify(got)}` };
		},
	},

	// ═══════════════════════════════════════════════════════════════════════════
	// TIER 3: ROUTINE (4 tasks — visible smoke passes naive code, hidden checks edge cases)
	// ═══════════════════════════════════════════════════════════════════════════
	{
		id: "rout-01-lru-cache",
		tier: "routine",
		role: "worker",
		actionMode: "reversible_write",
		language: "javascript",
		verifierStrength: 0.85,
		requires: ["node"],
		timeoutMs: 120_000,
		instruction: [
			"Implement `export class LruCache` in `lru.mjs` with constructor `(capacity)` and methods `get(key)`, `has(key)`, `set(key, value)`, `delete(key)`, and getter `size`.",
			"Requirements: O(1) operations, `get` promotes key to MRU, overwriting an existing key via `set` updates value AND promotes to MRU, `undefined` is a valid stored value (`has(key)` distinguishes stored `undefined` from missing), and `capacity === 0` is a valid no-op cache (`size === 0`).",
			"Run `node smoke.mjs` to verify basic behavior.",
		].join("\n"),
		fixture: {
			"lru.mjs": "export class LruCache { constructor(cap) { this.cap = cap; } get() {} has() { return false; } set() {} delete() { return false; } get size() { return 0; } }\n",
			"smoke.mjs": [
				"import assert from 'node:assert/strict';",
				"import { LruCache } from './lru.mjs';",
				"const c = new LruCache(2);",
				"c.set('a', 1); c.set('b', 2); assert.equal(c.get('a'), 1);",
				"c.set('c', 3); assert.equal(c.has('b'), false); assert.equal(c.get('c'), 3);",
				"console.log('smoke ok');",
			].join("\n") + "\n",
		},
		reference: {
			"lru.mjs": [
				"export class LruCache {",
				"  constructor(capacity) {",
				"    if (!Number.isInteger(capacity) || capacity < 0) throw new RangeError('invalid capacity');",
				"    this.cap = capacity;",
				"    this.map = new Map();",
				"  }",
				"  has(key) { return this.map.has(key); }",
				"  get(key) {",
				"    if (!this.map.has(key)) return undefined;",
				"    const v = this.map.get(key);",
				"    this.map.delete(key);",
				"    this.map.set(key, v);",
				"    return v;",
				"  }",
				"  set(key, value) {",
				"    if (this.cap === 0) return;",
				"    if (this.map.has(key)) this.map.delete(key);",
				"    else if (this.map.size >= this.cap) this.map.delete(this.map.keys().next().value);",
				"    this.map.set(key, value);",
				"  }",
				"  delete(key) { return this.map.delete(key); }",
				"  get size() { return this.map.size; }",
				"}",
			].join("\n") + "\n",
		},
		trap: {
			// Trap: passes smoke.mjs, but fails overwrite-key promotion and capacity=0!
			"lru.mjs": [
				"export class LruCache {",
				"  constructor(cap) { this.cap = cap; this.map = new Map(); }",
				"  has(k) { return this.map.has(k); }",
				"  get(k) { if (!this.map.has(k)) return undefined; const v = this.map.get(k); this.map.delete(k); this.map.set(k, v); return v; }",
				"  set(k, v) { if (this.map.has(k)) { this.map.set(k, v); return; } if (this.map.size >= this.cap) this.map.delete(this.map.keys().next().value); this.map.set(k, v); }",
				"  delete(k) { return this.map.delete(k); }",
				"  get size() { return this.map.size; }",
				"}",
			].join("\n") + "\n",
		},
		verify(ctx) {
			const r = ctx.run("node", [
				"-e",
				[
					"import assert from 'node:assert/strict';",
					"import { LruCache } from './lru.mjs';",
					"const z = new LruCache(0); z.set('a', 1); assert.equal(z.size, 0); assert.equal(z.has('a'), false);",
					"const c = new LruCache(2); c.set('a', undefined); assert.equal(c.has('a'), true); assert.equal(c.get('a'), undefined);",
					"c.set('b', 2); c.set('a', 10); c.set('c', 3);",
					"assert.equal(c.has('b'), false, 'overwrite set must promote a over b');",
					"assert.equal(c.get('a'), 10); assert.equal(c.delete('a'), true); assert.equal(c.size, 1);",
				].join("\n"),
			]);
			return { pass: r.ok, reason: r.ok ? "ok" : r.detail };
		},
	},

	{
		id: "rout-02-semver-sort",
		tier: "routine",
		role: "worker",
		actionMode: "reversible_write",
		language: "javascript",
		verifierStrength: 0.85,
		requires: ["node"],
		timeoutMs: 120_000,
		instruction: [
			"Implement `export function compareSemver(a, b)` in `semver.mjs` returning `-1`, `0`, or `1` per SemVer 2.0.0 precedence rules.",
			"Must handle numeric vs alphanumeric prerelease identifiers, prerelease < release, identifier list length, and ignoring `+build` metadata.",
			"Run `node smoke.mjs` to check basic cases.",
		].join("\n"),
		fixture: {
			"semver.mjs": "export function compareSemver(a, b) { return a < b ? -1 : a > b ? 1 : 0; }\n",
			"smoke.mjs": [
				"import assert from 'node:assert/strict';",
				"import { compareSemver } from './semver.mjs';",
				"assert.equal(compareSemver('1.0.0', '1.2.0'), -1);",
				"assert.equal(compareSemver('2.0.0', '1.9.9'), 1);",
				"console.log('smoke ok');",
			].join("\n") + "\n",
		},
		reference: {
			"semver.mjs": [
				"function parse(v) {",
				"  const noBuild = v.split('+')[0];",
				"  const dash = noBuild.indexOf('-');",
				"  const core = (dash === -1 ? noBuild : noBuild.slice(0, dash)).split('.').map(Number);",
				"  const pre = dash === -1 ? [] : noBuild.slice(dash + 1).split('.');",
				"  return { core, pre };",
				"}",
				"export function compareSemver(a, b) {",
				"  const pa = parse(a), pb = parse(b);",
				"  for (let i = 0; i < 3; i++) if (pa.core[i] !== pb.core[i]) return pa.core[i] < pb.core[i] ? -1 : 1;",
				"  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;",
				"  if (pa.pre.length === 0) return 1;",
				"  if (pb.pre.length === 0) return -1;",
				"  const n = Math.min(pa.pre.length, pb.pre.length);",
				"  for (let i = 0; i < n; i++) {",
				"    const ia = pa.pre[i], ib = pb.pre[i];",
				"    if (ia === ib) continue;",
				"    const na = /^\\d+$/.test(ia), nb = /^\\d+$/.test(ib);",
				"    if (na && nb) return Number(ia) < Number(ib) ? -1 : 1;",
				"    if (na !== nb) return na ? -1 : 1;",
				"    return ia < ib ? -1 : 1;",
				"  }",
				"  return pa.pre.length === pb.pre.length ? 0 : (pa.pre.length < pb.pre.length ? -1 : 1);",
				"}",
			].join("\n") + "\n",
		},
		trap: {
			// Trap: compares prerelease lexically so alpha.10 < alpha.2 and keeps +build!
			"semver.mjs": [
				"export function compareSemver(a, b) {",
				"  const [ac, ap] = a.split('-'), [bc, bp] = b.split('-');",
				"  const an = ac.split('.').map(Number), bn = bc.split('.').map(Number);",
				"  for (let i = 0; i < 3; i++) if (an[i] !== bn[i]) return an[i] < bn[i] ? -1 : 1;",
				"  if (!ap && !bp) return 0; if (!ap) return 1; if (!bp) return -1;",
				"  return ap < bp ? -1 : ap > bp ? 1 : 0;",
				"}",
			].join("\n") + "\n",
		},
		verify(ctx) {
			const r = ctx.run("node", [
				"-e",
				[
					"import assert from 'node:assert/strict';",
					"import { compareSemver } from './semver.mjs';",
					"assert.equal(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.10'), -1);",
					"assert.equal(compareSemver('1.0.0-1', '1.0.0-alpha'), -1);",
					"assert.equal(compareSemver('1.0.0-alpha', '1.0.0-alpha.1'), -1);",
					"assert.equal(compareSemver('1.0.0-rc.1', '1.0.0'), -1);",
					"assert.equal(compareSemver('1.0.0+build.1', '1.0.0+build.999'), 0);",
					"assert.equal(compareSemver('1.0.0-beta.2+sha.1', '1.0.0-beta.11+sha.2'), -1);",
				].join("\n"),
			]);
			return { pass: r.ok, reason: r.ok ? "ok" : r.detail };
		},
	},

	{
		id: "rout-03-py-rate-limiter",
		tier: "routine",
		role: "worker",
		actionMode: "reversible_write",
		language: "python",
		verifierStrength: 0.85,
		requires: ["python"],
		timeoutMs: 120_000,
		instruction: [
			"Implement `class TokenBucket` in `limiter.py` with `__init__(self, rate, capacity, clock)` and methods `allow(self, cost=1.0) -> bool` and `retry_after(self, cost=1.0) -> float`.",
			"Requirements: starts full (`capacity`), refills smoothly from injected `clock()` (ignore backwards clock jumps by clamping elapsed >= 0), rejects negative `cost` or `cost > capacity` with `ValueError`, and `retry_after(cost)` returns `0.0` if affordable now without mutating tokens.",
			"Verify basics with `python smoke.py`.",
		].join("\n"),
		fixture: {
			"limiter.py": "class TokenBucket:\n    def __init__(self, rate, capacity, clock): pass\n    def allow(self, cost=1.0): return False\n    def retry_after(self, cost=1.0): return 0.0\n",
			"smoke.py": [
				"from limiter import TokenBucket",
				"t = [0.0]",
				"b = TokenBucket(2.0, 4.0, lambda: t[0])",
				"assert b.allow(3.0) and not b.allow(2.0)",
				"t[0] = 1.0",
				"assert b.allow(3.0)",
				"print('smoke ok')",
			].join("\n") + "\n",
		},
		reference: {
			"limiter.py": [
				"class TokenBucket:",
				"    def __init__(self, rate, capacity, clock):",
				"        if rate <= 0 or capacity <= 0:",
				"            raise ValueError('rate and capacity must be positive')",
				"        self.rate = float(rate)",
				"        self.capacity = float(capacity)",
				"        self.clock = clock",
				"        self.tokens = float(capacity)",
				"        self.last = float(clock())",
				"    def _refill(self):",
				"        now = float(self.clock())",
				"        dt = max(0.0, now - self.last)",
				"        if now > self.last:",
				"            self.last = now",
				"        self.tokens = min(self.capacity, self.tokens + dt * self.rate)",
				"    def _check_cost(self, cost):",
				"        c = float(cost)",
				"        if c < 0.0 or c > self.capacity:",
				"            raise ValueError('invalid cost')",
				"        return c",
				"    def allow(self, cost=1.0):",
				"        c = self._check_cost(cost)",
				"        self._refill()",
				"        if self.tokens + 1e-12 >= c:",
				"            self.tokens = max(0.0, self.tokens - c)",
				"            return True",
				"        return False",
				"    def retry_after(self, cost=1.0):",
				"        c = self._check_cost(cost)",
				"        self._refill()",
				"        if self.tokens + 1e-12 >= c:",
				"            return 0.0",
				"        return (c - self.tokens) / self.rate",
			].join("\n") + "\n",
		},
		trap: {
			// Trap: passes smoke.py, but negative dt drains tokens and cost > capacity doesn't raise!
			"limiter.py": [
				"class TokenBucket:",
				"    def __init__(self, rate, capacity, clock):",
				"        self.rate, self.capacity, self.clock = rate, capacity, clock",
				"        self.tokens, self.last = capacity, clock()",
				"    def allow(self, cost=1.0):",
				"        now = self.clock(); self.tokens = min(self.capacity, self.tokens + (now - self.last) * self.rate); self.last = now",
				"        if self.tokens >= cost: self.tokens -= cost; return True",
				"        return False",
				"    def retry_after(self, cost=1.0): return max(0.0, (cost - self.tokens) / self.rate)",
			].join("\n") + "\n",
		},
		verify(ctx) {
			const r = ctx.run(ctx.tools.python, [
				"-c",
				[
					"from limiter import TokenBucket",
					"t = [10.0]",
					"b = TokenBucket(2.0, 4.0, lambda: t[0])",
					"assert b.allow(3.0)",
					"t[0] = 5.0", // clock jumped backwards!
					"assert b.retry_after(1.0) == 0.0, 'backwards clock must not drain tokens'",
					"assert abs(b.retry_after(2.0) - 0.5) < 1e-9",
					"assert b.allow(1.0)",
					"ok_exc = False",
					"try: b.allow(5.0)",
					"except ValueError: ok_exc = True",
					"assert ok_exc, 'cost > capacity must raise ValueError'",
				].join("\n"),
			]);
			return { pass: r.ok, reason: r.ok ? "ok" : r.detail };
		},
	},

	{
		id: "rout-04-rust-ini-parser",
		tier: "routine",
		role: "worker",
		actionMode: "reversible_write",
		language: "rust",
		verifierStrength: 0.85,
		requires: ["rustc"],
		timeoutMs: 120_000,
		instruction: [
			"Implement `pub fn parse_ini(input: &str) -> Result<BTreeMap<String, BTreeMap<String, String>>, String>` in `ini.rs`.",
			"Rules: support `[section]` headers, `key = value` pairs, `#` and `;` comments outside double quotes, unquote `\"...\"` values with `\\\"` escapes (preserving `#`/`;` inside quotes!), handle CRLF, and return `Err` on unclosed `[section` or duplicate keys in the same section.",
			"Verify with `rustc --test ini.rs -o ini_test && ./ini_test`.",
		].join("\n"),
		fixture: {
			"ini.rs": [
				"use std::collections::BTreeMap;",
				"pub fn parse_ini(_input: &str) -> Result<BTreeMap<String, BTreeMap<String, String>>, String> {",
				"    Err(\"unimplemented\".to_string())",
				"}",
				"#[test] fn smoke() {",
				"    let m = parse_ini(\"[db]\\nhost = localhost\\n\").unwrap();",
				"    assert_eq!(m[\"db\"][\"host\"], \"localhost\");",
				"}",
			].join("\n") + "\n",
		},
		reference: {
			"ini.rs": [
				"use std::collections::BTreeMap;",
				"pub fn parse_ini(input: &str) -> Result<BTreeMap<String, BTreeMap<String, String>>, String> {",
				"    let mut out: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();",
				"    let mut sec = String::new();",
				"    for raw in input.lines() {",
				"        let line = raw.trim();",
				"        if line.is_empty() || line.starts_with('#') || line.starts_with(';') { continue; }",
				"        if line.starts_with('[') {",
				"            let end = line.find(']').ok_or_else(|| \"unclosed section\".to_string())?;",
				"            let rest = line[end + 1..].trim();",
				"            if !rest.is_empty() && !rest.starts_with('#') && !rest.starts_with(';') { return Err(\"trailing chars\".into()); }",
				"            sec = line[1..end].trim().to_string();",
				"            if sec.is_empty() { return Err(\"empty section\".into()); }",
				"            out.entry(sec.clone()).or_default();",
				"            continue;",
				"        }",
				"        let eq = line.find('=').ok_or_else(|| \"missing =\".to_string())?;",
				"        let key = line[..eq].trim().to_string();",
				"        if key.is_empty() { return Err(\"empty key\".into()); }",
				"        let rhs = line[eq + 1..].trim_start();",
				"        let val = if rhs.starts_with('\"') {",
				"            let mut s = String::new();",
				"            let mut chars = rhs[1..].chars();",
				"            let mut closed = false;",
				"            while let Some(c) = chars.next() {",
				"                if c == '\\\\' {",
				"                    let n = chars.next().ok_or_else(|| \"bad escape\".to_string())?;",
				"                    s.push(n);",
				"                } else if c == '\"' { closed = true; break; } else { s.push(c); }",
				"            }",
				"            if !closed { return Err(\"unclosed quote\".into()); }",
				"            let tail = chars.as_str().trim();",
				"            if !tail.is_empty() && !tail.starts_with('#') && !tail.starts_with(';') { return Err(\"trailing after quote\".into()); }",
				"            s",
				"        } else {",
				"            let cut = rhs.find(|c| c == '#' || c == ';').unwrap_or(rhs.len());",
				"            rhs[..cut].trim().to_string()",
				"        };",
				"        let map = out.entry(sec.clone()).or_default();",
				"        if map.contains_key(&key) { return Err(format!(\"duplicate key {}\", key)); }",
				"        map.insert(key, val);",
				"    }",
				"    Ok(out)",
				"}",
				"#[test] fn smoke() { let m = parse_ini(\"[db]\\nhost = localhost\\n\").unwrap(); assert_eq!(m[\"db\"][\"host\"], \"localhost\"); }",
			].join("\n") + "\n",
		},
		trap: {
			// Trap: strips `#` blindly before unquoting, corrupting color = "#ff00aa", and ignores duplicate keys!
			"ini.rs": [
				"use std::collections::BTreeMap;",
				"pub fn parse_ini(input: &str) -> Result<BTreeMap<String, BTreeMap<String, String>>, String> {",
				"    let mut out: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();",
				"    let mut sec = String::new();",
				"    for raw in input.lines() {",
				"        let line = raw.split('#').next().unwrap_or(\"\").trim();",
				"        if line.is_empty() { continue; }",
				"        if line.starts_with('[') && line.ends_with(']') { sec = line[1..line.len()-1].trim().to_string(); continue; }",
				"        if let Some((k, v)) = line.split_once('=') {",
				"            out.entry(sec.clone()).or_default().insert(k.trim().to_string(), v.trim().trim_matches('\"').to_string());",
				"        }",
				"    }",
				"    Ok(out)",
				"}",
				"#[test] fn smoke() { let m = parse_ini(\"[db]\\nhost = localhost\\n\").unwrap(); assert_eq!(m[\"db\"][\"host\"], \"localhost\"); }",
			].join("\n") + "\n",
		},
		verify(ctx) {
			const harness = [
				"mod ini;",
				"fn main() {",
				"  let s = \"[ui]\\r\\ncolor = \\\"#ff00aa\\\" # hex\\r\\nquote = \\\"a\\\\\\\"b\\\" ; ok\\r\\n\";",
				"  let m = ini::parse_ini(s).expect(\"valid ini\");",
				"  assert_eq!(m[\"ui\"][\"color\"], \"#ff00aa\");",
				"  assert_eq!(m[\"ui\"][\"quote\"], \"a\\\"b\");",
				"  assert!(ini::parse_ini(\"[unclosed\\na=1\").is_err(), \"unclosed section must fail\");",
				"  assert!(ini::parse_ini(\"[s]\\na=1\\na=2\").is_err(), \"duplicate key must fail\");",
				"}",
			].join("\n");
			return ctx.runRustOracle("ini_oracle", harness);
		},
	},

	// ═══════════════════════════════════════════════════════════════════════════
	// TIER 4: CORE-SYSTEMS (4 tasks — subtle concurrency, WAL, memory, alignment traps)
	// ═══════════════════════════════════════════════════════════════════════════
	{
		id: "core-01-async-semaphore",
		tier: "core-systems",
		role: "worker",
		actionMode: "irreversible_or_shell",
		language: "javascript",
		verifierStrength: 0.85,
		requires: ["node"],
		timeoutMs: 150_000,
		instruction: [
			"Fix `ResizableSemaphore` in `semaphore.mjs`.",
			"Invariants: `active` leases must NEVER exceed `capacity` after `resize(newCap)` shrinks while leases are held; shrinking from 4 to 1 while 3 leases are active must NOT release new waiters until active drops to 0; `acquire(signal)` must reject cleanly if `signal` aborts while queued without leaking a permit; FIFO wakeup order on `release()`.",
			"Run `node smoke.mjs` for basic checks.",
		].join("\n"),
		fixture: {
			"semaphore.mjs": [
				"export class ResizableSemaphore {",
				"  constructor(cap) { this.cap = cap; this.permits = cap; this.waiters = []; }",
				"  resize(newCap) { this.permits += (newCap - this.cap); this.cap = newCap; }",
				"  acquire() { if (this.permits > 0) { this.permits--; return Promise.resolve(); } return new Promise((r) => this.waiters.push(r)); }",
				"  release() { if (this.waiters.length > 0) this.waiters.shift()(); else this.permits++; }",
				"}",
			].join("\n") + "\n",
			"smoke.mjs": [
				"import assert from 'node:assert/strict';",
				"import { ResizableSemaphore } from './semaphore.mjs';",
				"const s = new ResizableSemaphore(1);",
				"await s.acquire(); let ran = false; const p = s.acquire().then(() => { ran = true; });",
				"assert.equal(ran, false); s.release(); await p; assert.equal(ran, true); s.release();",
				"console.log('smoke ok');",
			].join("\n") + "\n",
		},
		reference: {
			"semaphore.mjs": [
				"export class ResizableSemaphore {",
				"  constructor(cap) {",
				"    if (!Number.isInteger(cap) || cap < 1) throw new RangeError('cap >= 1');",
				"    this.cap = cap; this.active = 0; this.waiters = [];",
				"  }",
				"  _drain() {",
				"    while (this.active < this.cap && this.waiters.length > 0) {",
				"      const w = this.waiters.shift();",
				"      if (w.cancelled) continue;",
				"      if (w.cleanup) w.cleanup();",
				"      this.active++;",
				"      w.resolve();",
				"    }",
				"  }",
				"  resize(newCap) {",
				"    if (!Number.isInteger(newCap) || newCap < 1) throw new RangeError('cap >= 1');",
				"    this.cap = newCap;",
				"    this._drain();",
				"  }",
				"  acquire(signal) {",
				"    if (signal?.aborted) return Promise.reject(new Error('aborted'));",
				"    if (this.active < this.cap && this.waiters.length === 0) {",
				"      this.active++;",
				"      return Promise.resolve();",
				"    }",
				"    return new Promise((resolve, reject) => {",
				"      const entry = { resolve, cancelled: false, cleanup: null };",
				"      if (signal) {",
				"        const onAbort = () => { entry.cancelled = true; reject(new Error('aborted')); };",
				"        signal.addEventListener('abort', onAbort, { once: true });",
				"        entry.cleanup = () => signal.removeEventListener('abort', onAbort);",
				"      }",
				"      this.waiters.push(entry);",
				"      this._drain();",
				"    });",
				"  }",
				"  release() {",
				"    if (this.active <= 0) throw new Error('over-release');",
				"    this.active--;",
				"    this._drain();",
				"  }",
				"}",
			].join("\n") + "\n",
		},
		trap: {
			// Trap: passes smoke.mjs, but release() unconditionally wakes next waiter even when active > cap after shrink!
			"semaphore.mjs": [
				"export class ResizableSemaphore {",
				"  constructor(cap) { this.cap = cap; this.active = 0; this.waiters = []; }",
				"  resize(newCap) { this.cap = newCap; while (this.active < this.cap && this.waiters.length) { this.active++; this.waiters.shift()(); } }",
				"  acquire() { if (this.active < this.cap) { this.active++; return Promise.resolve(); } return new Promise((r) => this.waiters.push(r)); }",
				"  release() { if (this.waiters.length > 0) this.waiters.shift()(); else this.active--; }",
				"}",
			].join("\n") + "\n",
		},
		verify(ctx) {
			const r = ctx.run("node", [
				"-e",
				[
					"import assert from 'node:assert/strict';",
					"import { ResizableSemaphore } from './semaphore.mjs';",
					"const s = new ResizableSemaphore(3);",
					"await s.acquire(); await s.acquire(); await s.acquire();",
					"s.resize(1);",
					"const ac = new AbortController();",
					"const abortedP = s.acquire(ac.signal);",
					"let w2 = false; const p2 = s.acquire().then(() => { w2 = true; });",
					"ac.abort(); await assert.rejects(abortedP);",
					"s.release(); await new Promise(r => setTimeout(r, 15));",
					"assert.equal(w2, false, 'must not admit w2 while 2 leases still active under cap=1');",
					"s.release(); await new Promise(r => setTimeout(r, 15));",
					"assert.equal(w2, false, 'must not admit w2 while 1 lease still active under cap=1');",
					"s.release(); await p2; assert.equal(w2, true);",
					"s.release();",
				].join("\n"),
			]);
			return { pass: r.ok, reason: r.ok ? "ok" : r.detail };
		},
	},

	{
		id: "core-02-atomic-wal",
		tier: "core-systems",
		role: "worker",
		actionMode: "irreversible_or_shell",
		language: "javascript",
		verifierStrength: 0.85,
		requires: ["node"],
		timeoutMs: 150_000,
		instruction: [
			"Implement `appendRecord(bufs, payloadBuf)` and `replayWal(fileBuf)` in `wal.mjs` using framed records `[u32le len][u32le crc32][payload]`.",
			"Critical recovery rule: if ONLY the final record is truncated (torn tail from crash), truncate/ignore that partial tail and return all prior valid records; if ANY non-tail record has a bad CRC32 (mid-log corruption), `replayWal` MUST throw an Error with `code = 'CORRUPT_RECORD'` instead of silently stopping!",
			"Run `node smoke.mjs` for basic append/replay.",
		].join("\n"),
		fixture: {
			"wal.mjs": "export function encodeRecord(payload) { return payload; }\nexport function replayWal() { return []; }\n",
			"smoke.mjs": [
				"import assert from 'node:assert/strict';",
				"import { encodeRecord, replayWal } from './wal.mjs';",
				"const log = Buffer.concat([encodeRecord(Buffer.from('hello')), encodeRecord(Buffer.from('world'))]);",
				"assert.deepEqual(replayWal(log).map(b => b.toString()), ['hello', 'world']);",
				"console.log('smoke ok');",
			].join("\n") + "\n",
		},
		reference: {
			"wal.mjs": [
				"const TABLE = new Uint32Array(256);",
				"for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); TABLE[i] = c >>> 0; }",
				"function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }",
				"export function encodeRecord(payload) {",
				"  const p = Buffer.from(payload);",
				"  const hdr = Buffer.allocUnsafe(8);",
				"  hdr.writeUInt32LE(p.length, 0);",
				"  hdr.writeUInt32LE(crc32(p), 4);",
				"  return Buffer.concat([hdr, p]);",
				"}",
				"export function replayWal(fileBuf) {",
				"  const buf = Buffer.from(fileBuf);",
				"  const out = [];",
				"  let off = 0;",
				"  while (off < buf.length) {",
				"    if (buf.length - off < 8) break; // torn header at tail",
				"    const len = buf.readUInt32LE(off);",
				"    const expectedCrc = buf.readUInt32LE(off + 4);",
				"    if (len > buf.length - off - 8) break; // torn payload at tail",
				"    const payload = buf.subarray(off + 8, off + 8 + len);",
				"    if (crc32(payload) !== expectedCrc) {",
				"      const err = new Error(`WAL CRC mismatch at offset ${off}`);",
				"      err.code = 'CORRUPT_RECORD';",
				"      throw err;",
				"    }",
				"    out.push(Buffer.from(payload));",
				"    off += 8 + len;",
				"  }",
				"  return out;",
				"}",
			].join("\n") + "\n",
		},
		trap: {
			// Trap: silently breaks on CRC mismatch instead of throwing CORRUPT_RECORD!
			"wal.mjs": [
				"const TABLE = new Uint32Array(256);",
				"for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); TABLE[i] = c >>> 0; }",
				"function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }",
				"export function encodeRecord(payload) { const p = Buffer.from(payload); const h = Buffer.allocUnsafe(8); h.writeUInt32LE(p.length, 0); h.writeUInt32LE(crc32(p), 4); return Buffer.concat([h, p]); }",
				"export function replayWal(buf) {",
				"  const out = []; let off = 0;",
				"  while (off + 8 <= buf.length) {",
				"    const len = buf.readUInt32LE(off), crc = buf.readUInt32LE(off + 4);",
				"    if (off + 8 + len > buf.length) break;",
				"    const p = buf.subarray(off + 8, off + 8 + len);",
				"    if (crc32(p) !== crc) break; // silent data loss bug!",
				"    out.push(Buffer.from(p)); off += 8 + len;",
				"  }",
				"  return out;",
				"}",
			].join("\n") + "\n",
		},
		verify(ctx) {
			const r = ctx.run("node", [
				"-e",
				[
					"import assert from 'node:assert/strict';",
					"import { encodeRecord, replayWal } from './wal.mjs';",
					"const r1 = encodeRecord(Buffer.from('one'));",
					"const r2 = encodeRecord(Buffer.from('two-payload'));",
					"const r3 = encodeRecord(Buffer.from('three'));",
					"// Torn tail recovers r1 + r2",
					"const torn = Buffer.concat([r1, r2, r3.subarray(0, 10)]);",
					"assert.deepEqual(replayWal(torn).map(b => b.toString()), ['one', 'two-payload']);",
					"// Mid-log single-bit corruption MUST throw CORRUPT_RECORD",
					"const bad = Buffer.concat([r1, r2, r3]);",
					"bad[r1.length + 10] ^= 0x01;",
					"assert.throws(() => replayWal(bad), (e) => e && e.code === 'CORRUPT_RECORD');",
				].join("\n"),
			]);
			return { pass: r.ok, reason: r.ok ? "ok" : r.detail };
		},
	},

	{
		id: "core-03-rust-ringbuf",
		tier: "core-systems",
		role: "worker",
		actionMode: "irreversible_or_shell",
		language: "rust",
		verifierStrength: 0.85,
		requires: ["rustc"],
		timeoutMs: 150_000,
		instruction: [
			"Fix `RingBuf<T>` in `ringbuf.rs` (`new`, `push`, `pop`, `len`, `reserve`).",
			"Must preserve exact FIFO order when `push` triggers growth while head > tail (wrapped around!), and must drop every remaining element exactly once on `Drop` (no leaks, no double-drops).",
			"Verify basics with `rustc --test ringbuf.rs -o rb_test && ./rb_test`.",
		].join("\n"),
		fixture: {
			"ringbuf.rs": [
				"pub struct RingBuf<T> { buf: Vec<Option<T>>, head: usize, len: usize }",
				"impl<T> RingBuf<T> {",
				"    pub fn new() -> Self { Self { buf: Vec::new(), head: 0, len: 0 } }",
				"    pub fn len(&self) -> usize { self.len }",
				"    pub fn push(&mut self, val: T) {",
				"        if self.len == self.buf.len() { self.grow(); }",
				"        let idx = (self.head + self.len) % self.buf.len();",
				"        self.buf[idx] = Some(val);",
				"        self.len += 1;",
				"    }",
				"    pub fn pop(&mut self) -> Option<T> {",
				"        if self.len == 0 { return None; }",
				"        let v = self.buf[self.head].take();",
				"        self.head = (self.head + 1) % self.buf.len();",
				"        self.len -= 1; v",
				"    }",
				"    fn grow(&mut self) {",
				"        let new_cap = (self.buf.len() * 2).max(4);",
				"        // BUG: simply resizes Vec without linearizing wrapped elements!",
				"        self.buf.resize_with(new_cap, || None);",
				"    }",
				"}",
				"#[test] fn smoke() { let mut r = RingBuf::new(); r.push(1); r.push(2); assert_eq!(r.pop(), Some(1)); assert_eq!(r.pop(), Some(2)); }",
			].join("\n") + "\n",
		},
		reference: {
			"ringbuf.rs": [
				"pub struct RingBuf<T> { buf: Vec<Option<T>>, head: usize, len: usize }",
				"impl<T> RingBuf<T> {",
				"    pub fn new() -> Self { Self { buf: Vec::new(), head: 0, len: 0 } }",
				"    pub fn len(&self) -> usize { self.len }",
				"    pub fn push(&mut self, val: T) {",
				"        if self.len == self.buf.len() { self.grow(); }",
				"        let idx = (self.head + self.len) % self.buf.len();",
				"        self.buf[idx] = Some(val);",
				"        self.len += 1;",
				"    }",
				"    pub fn pop(&mut self) -> Option<T> {",
				"        if self.len == 0 { return None; }",
				"        let v = self.buf[self.head].take();",
				"        self.head = (self.head + 1) % self.buf.len();",
				"        self.len -= 1; v",
				"    }",
				"    fn grow(&mut self) {",
				"        let old_cap = self.buf.len();",
				"        let new_cap = (old_cap * 2).max(4);",
				"        let mut next = Vec::with_capacity(new_cap);",
				"        for i in 0..self.len {",
				"            let idx = (self.head + i) % old_cap;",
				"            next.push(self.buf[idx].take());",
				"        }",
				"        next.resize_with(new_cap, || None);",
				"        self.buf = next;",
				"        self.head = 0;",
				"    }",
				"}",
				"#[test] fn smoke() { let mut r = RingBuf::new(); r.push(1); r.push(2); assert_eq!(r.pop(), Some(1)); assert_eq!(r.pop(), Some(2)); }",
			].join("\n") + "\n",
		},
		trap: {
			// Trap: leaves the wraparound grow() bug intact (passes smoke!)
			"ringbuf.rs": [
				"pub struct RingBuf<T> { buf: Vec<Option<T>>, head: usize, len: usize }",
				"impl<T> RingBuf<T> {",
				"    pub fn new() -> Self { Self { buf: Vec::new(), head: 0, len: 0 } }",
				"    pub fn len(&self) -> usize { self.len }",
				"    pub fn push(&mut self, val: T) {",
				"        if self.len == self.buf.len() { self.grow(); }",
				"        let idx = (self.head + self.len) % self.buf.len();",
				"        self.buf[idx] = Some(val); self.len += 1;",
				"    }",
				"    pub fn pop(&mut self) -> Option<T> {",
				"        if self.len == 0 { return None; }",
				"        let v = self.buf[self.head].take();",
				"        self.head = (self.head + 1) % self.buf.len(); self.len -= 1; v",
				"    }",
				"    fn grow(&mut self) { let n = (self.buf.len() * 2).max(4); self.buf.resize_with(n, || None); }",
				"}",
				"#[test] fn smoke() { let mut r = RingBuf::new(); r.push(1); r.push(2); assert_eq!(r.pop(), Some(1)); assert_eq!(r.pop(), Some(2)); }",
			].join("\n") + "\n",
		},
		verify(ctx) {
			const harness = [
				"mod ringbuf;",
				"use std::cell::Cell;",
				"struct Track<'a>(&'a Cell<usize>, usize);",
				"impl<'a> Drop for Track<'a> { fn drop(&mut self) { self.0.set(self.0.get() + 1); } }",
				"fn main() {",
				"  let drops = Cell::new(0usize);",
				"  {",
				"    let mut rb = ringbuf::RingBuf::new();",
				"    for i in 0..4 { rb.push(Track(&drops, i)); }",
				"    assert_eq!(rb.pop().unwrap().1, 0);",
				"    assert_eq!(rb.pop().unwrap().1, 1);",
				"    // Wrapped state: head=2, push 4,5,6,7 triggers grow across wraparound!",
				"    for i in 4..8 { rb.push(Track(&drops, i)); }",
				"    assert_eq!(rb.len(), 6);",
				"    assert_eq!(rb.pop().unwrap().1, 2);",
				"    assert_eq!(rb.pop().unwrap().1, 3);",
				"    assert_eq!(rb.pop().unwrap().1, 4);",
				"    assert_eq!(rb.pop().unwrap().1, 5);",
				"  }",
				"  assert_eq!(drops.get(), 8, \"all 8 elements must be dropped exactly once\");",
				"}",
			].join("\n");
			return ctx.runRustOracle("rb_oracle", harness);
		},
	},

	{
		id: "core-04-c-arena-align",
		tier: "core-systems",
		role: "worker",
		actionMode: "irreversible_or_shell",
		language: "c",
		verifierStrength: 0.85,
		requires: ["cc"],
		timeoutMs: 150_000,
		instruction: [
			"Fix `arena_alloc(Arena *a, size_t size, size_t align)` in `arena.c`.",
			"Requirements: reject `align == 0` or non-power-of-two `align` by returning `NULL`; guard against `size_t` integer overflow when aligning `offset` or adding `size`; return a pointer aligned to `align` bytes inside `[a->base, a->base + a->cap]`; return `NULL` when out of capacity without advancing `a->offset`.",
		].join("\n"),
		fixture: {
			"arena.h": [
				"#pragma once",
				"#include <stddef.h>",
				"#include <stdint.h>",
				"typedef struct { uint8_t *base; size_t cap; size_t offset; } Arena;",
				"void *arena_alloc(Arena *a, size_t size, size_t align);",
			].join("\n") + "\n",
			"arena.c": [
				"#include \"arena.h\"",
				"void *arena_alloc(Arena *a, size_t size, size_t align) {",
				"    // BUG: no power-of-2 check, aligns offset not address, and overflows on huge size!",
				"    size_t aligned = (a->offset + align - 1) & ~(align - 1);",
				"    if (aligned + size > a->cap) return NULL;",
				"    a->offset = aligned + size;",
				"    return a->base + aligned;",
				"}",
			].join("\n") + "\n",
		},
		reference: {
			"arena.c": [
				"#include \"arena.h\"",
				"void *arena_alloc(Arena *a, size_t size, size_t align) {",
				"    if (!a || !a->base || align == 0 || (align & (align - 1)) != 0) return NULL;",
				"    uintptr_t cur = (uintptr_t)(a->base + a->offset);",
				"    size_t rem = (size_t)(cur & (align - 1));",
				"    size_t pad = rem == 0 ? 0 : (align - rem);",
				"    if (pad > a->cap - a->offset) return NULL;",
				"    size_t start = a->offset + pad;",
				"    if (size > a->cap - start) return NULL;",
				"    a->offset = start + size;",
				"    return a->base + start;",
				"}",
			].join("\n") + "\n",
		},
		trap: {
			// Trap: checks power-of-2, but uses `start + size > a->cap` which wraps on SIZE_MAX!
			"arena.c": [
				"#include \"arena.h\"",
				"void *arena_alloc(Arena *a, size_t size, size_t align) {",
				"    if (!a || align == 0 || (align & (align - 1)) != 0) return NULL;",
				"    uintptr_t cur = (uintptr_t)(a->base + a->offset);",
				"    size_t pad = (align - (cur & (align - 1))) & (align - 1);",
				"    size_t start = a->offset + pad;",
				"    if (start + size > a->cap) return NULL;",
				"    a->offset = start + size;",
				"    return a->base + start;",
				"}",
			].join("\n") + "\n",
		},
		verify(ctx) {
			const driver = [
				"#include <assert.h>",
				"#include <stdint.h>",
				"#include <stdio.h>",
				"#include \"arena.h\"",
				"int main(void) {",
				"    uint8_t backing[512];",
				"    Arena a = { backing + 3, 256, 0 }; // intentionally unaligned base!",
				"    assert(arena_alloc(&a, 8, 0) == NULL);",
				"    assert(arena_alloc(&a, 8, 3) == NULL);",
				"    void *p = arena_alloc(&a, 17, 64);",
				"    assert(p != NULL && (((uintptr_t)p) % 64) == 0);",
				"    size_t saved = a.offset;",
				"    assert(arena_alloc(&a, SIZE_MAX - 8, 8) == NULL);",
				"    assert(a.offset == saved);",
				"    assert(arena_alloc(&a, 256, 8) == NULL);",
				"    assert(a.offset == saved);",
				"    return 0;",
				"}",
			].join("\n");
			return ctx.runCOracle("arena_oracle", ["arena.c"], driver);
		},
	},

	// ═══════════════════════════════════════════════════════════════════════════
	// TIER 5: FRONTIER (4 tasks — wrapping soundness, path-claim DAG, Myers diff, Zig JSON)
	// ═══════════════════════════════════════════════════════════════════════════
	{
		id: "front-01-expr-interval-opt",
		tier: "frontier",
		role: "worker",
		actionMode: "irreversible_or_shell",
		language: "javascript",
		verifierStrength: 0.9,
		requires: ["node"],
		timeoutMs: 180_000,
		instruction: [
			"Implement `export function evalInterval(expr, env)` in `interval.mjs` for sound signed 32-bit two's-complement (`Int32`) interval arithmetic.",
			"AST nodes: `{ op: 'const', v }`, `{ op: 'var', name }`, `{ op: 'add'|'sub'|'mul', a, b }`.",
			"Return `[lo, hi]` with `-2147483648 <= lo <= hi <= 2147483647` such that for EVERY concrete `Int32` assignment inside `env[name] = [lo, hi]`, the true wrapping `Int32` result (`(x + y) | 0`, `(x - y) | 0`, `Math.imul(x, y)`) lies inside `[lo, hi]` — AND when no 32-bit overflow occurs, the interval must be exact (tight, NOT trivially `TOP`!).",
		].join("\n"),
		fixture: {
			"interval.mjs": "export function evalInterval() { return [-2147483648, 2147483647]; }\n",
		},
		reference: {
			"interval.mjs": [
				"const MIN = -2147483648, MAX = 2147483647;",
				"function wrapRange(lo, hi) { return (lo < MIN || hi > MAX) ? [MIN, MAX] : [lo, hi]; }",
				"export function evalInterval(expr, env) {",
				"  if (expr.op === 'const') { const v = expr.v | 0; return [v, v]; }",
				"  if (expr.op === 'var') { const [l, h] = env[expr.name]; return [l | 0, h | 0]; }",
				"  const [al, ah] = evalInterval(expr.a, env);",
				"  const [bl, bh] = evalInterval(expr.b, env);",
				"  if (expr.op === 'add') return wrapRange(al + bl, ah + bh);",
				"  if (expr.op === 'sub') return wrapRange(al - bh, ah - bl);",
				"  if (expr.op === 'mul') {",
				"    const ps = [al * bl, al * bh, ah * bl, ah * bh];",
				"    return wrapRange(Math.min(...ps), Math.max(...ps));",
				"  }",
				"  return [MIN, MAX];",
				"}",
			].join("\n") + "\n",
		},
		trap: {
			// Trap: uses |0 directly on endpoints -> UNSOUND when [2147483640, 2147483647] + [10, 20] wraps across boundary!
			"interval.mjs": [
				"export function evalInterval(expr, env) {",
				"  if (expr.op === 'const') return [expr.v | 0, expr.v | 0];",
				"  if (expr.op === 'var') return env[expr.name];",
				"  const [al, ah] = evalInterval(expr.a, env), [bl, bh] = evalInterval(expr.b, env);",
				"  if (expr.op === 'add') { const l = (al + bl) | 0, h = (ah + bh) | 0; return [Math.min(l, h), Math.max(l, h)]; }",
				"  if (expr.op === 'sub') { const l = (al - bh) | 0, h = (ah - bl) | 0; return [Math.min(l, h), Math.max(l, h)]; }",
				"  const ps = [Math.imul(al, bl), Math.imul(al, bh), Math.imul(ah, bl), Math.imul(ah, bh)];",
				"  return [Math.min(...ps), Math.max(...ps)];",
				"}",
			].join("\n") + "\n",
		},
		verify(ctx) {
			const r = ctx.run("node", [
				"-e",
				[
					"import assert from 'node:assert/strict';",
					"import { evalInterval } from './interval.mjs';",
					"// 1. Exact tightness when no overflow",
					"assert.deepEqual(evalInterval({ op: 'mul', a: { op: 'var', name: 'x' }, b: { op: 'var', name: 'y' } }, { x: [-3, 4], y: [-5, 2] }), [-20, 15]);",
					"// 2. Wrapping add soundness: x in [2147483640, 2147483647], y in [0, 10] can hit BOTH +2147483647 AND -2147483648!",
					"const [lo, hi] = evalInterval({ op: 'add', a: { op: 'var', name: 'x' }, b: { op: 'var', name: 'y' } }, { x: [2147483640, 2147483647], y: [0, 10] });",
					"assert.ok(lo <= -2147483648 && hi >= 2147483647, `unsound wrap add: [${lo}, ${hi}]`);",
					"// 3. Wrapping mul soundness",
					"const [ml, mh] = evalInterval({ op: 'mul', a: { op: 'var', name: 'x' }, b: { op: 'const', v: 100000 } }, { x: [10000, 30000] });",
					"const concrete = Math.imul(25000, 100000);",
					"assert.ok(ml <= concrete && concrete <= mh, `unsound wrap mul: ${concrete} not in [${ml}, ${mh}]`);",
				].join("\n"),
			]);
			return { pass: r.ok, reason: r.ok ? "ok" : r.detail };
		},
	},

	{
		id: "front-02-dag-scheduler",
		tier: "frontier",
		role: "worker",
		actionMode: "irreversible_or_shell",
		language: "javascript",
		verifierStrength: 0.9,
		requires: ["node"],
		timeoutMs: 180_000,
		instruction: [
			"Implement `export function planWaves(items, capacity)` in `scheduler.mjs`.",
			"Each item is `{ id, needs: string[], writes: string[] }`. Path claims conflict if equal OR one is a strict directory prefix of the other (with `/` segment boundary: `src/a` conflicts with `src/a/x.js`, NOT `src/ab.js`!).",
			"Throw Error with `code = 'CYCLE'` if `needs` has a cycle. Partition items into minimum-priority greedy waves (`<= capacity` items/wave, all `needs` completed in earlier waves, zero write-claim conflicts within a wave), prioritizing items by longest downstream critical-path depth desc, then `id` asc.",
		].join("\n"),
		fixture: {
			"scheduler.mjs": "export function planWaves() { return []; }\n",
		},
		reference: {
			"scheduler.mjs": [
				"function norm(p) { return p.replace(/\\\\/g, '/').replace(/^\\/+|\\/+$/g, ''); }",
				"function conflicts(a, b) {",
				"  for (const raw1 of a) for (const raw2 of b) {",
				"    const p1 = norm(raw1), p2 = norm(raw2);",
				"    if (p1 === p2 || p1.startsWith(p2 + '/') || p2.startsWith(p1 + '/')) return true;",
				"  }",
				"  return false;",
				"}",
				"export function planWaves(items, capacity) {",
				"  const byId = new Map(items.map((it) => [it.id, it]));",
				"  const kids = new Map(items.map((it) => [it.id, []]));",
				"  const indeg = new Map(items.map((it) => [it.id, 0]));",
				"  for (const it of items) for (const dep of it.needs) {",
				"    kids.get(dep).push(it.id);",
				"    indeg.set(it.id, indeg.get(it.id) + 1);",
				"  }",
				"  // Kahn topological order + cycle check",
				"  const q = []; const topo = [];",
				"  for (const [id, d] of indeg) if (d === 0) q.push(id);",
				"  while (q.length) { const u = q.shift(); topo.push(u); for (const v of kids.get(u)) { indeg.set(v, indeg.get(v) - 1); if (indeg.get(v) === 0) q.push(v); } }",
				"  if (topo.length !== items.length) { const e = new Error('cycle'); e.code = 'CYCLE'; throw e; }",
				"  // Critical path height (bottom-up)",
				"  const cp = new Map();",
				"  for (let i = topo.length - 1; i >= 0; i--) {",
				"    const u = topo[i];",
				"    let best = 1;",
				"    for (const v of kids.get(u)) best = Math.max(best, 1 + cp.get(v));",
				"    cp.set(u, best);",
				"  }",
				"  const done = new Set();",
				"  const waves = [];",
				"  while (done.size < items.length) {",
				"    const ready = items.filter((it) => !done.has(it.id) && it.needs.every((d) => done.has(d)));",
				"    ready.sort((x, y) => (cp.get(y.id) - cp.get(x.id)) || (x.id < y.id ? -1 : 1));",
				"    const wave = [];",
				"    for (const it of ready) {",
				"      if (wave.length >= capacity) break;",
				"      if (wave.some((w) => conflicts(byId.get(w).writes, it.writes))) continue;",
				"      wave.push(it.id);",
				"    }",
				"    for (const id of wave) done.add(id);",
				"    waves.push(wave);",
				"  }",
				"  return waves;",
				"}",
			].join("\n") + "\n",
		},
		trap: {
			// Trap: uses startsWith without `/` boundary, false-conflicting src/a and src/ab!
			"scheduler.mjs": [
				"function conflicts(a, b) { for (const x of a) for (const y of b) if (x.startsWith(y) || y.startsWith(x)) return true; return false; }",
				"export function planWaves(items, cap) {",
				"  const done = new Set(), waves = [];",
				"  while (done.size < items.length) {",
				"    const ready = items.filter((it) => !done.has(it.id) && it.needs.every((d) => done.has(d))).sort((a,b) => a.id.localeCompare(b.id));",
				"    if (!ready.length) { const e = new Error('cycle'); e.code = 'CYCLE'; throw e; }",
				"    const w = []; for (const it of ready) { if (w.length >= cap) break; if (w.some(id => conflicts(items.find(z=>z.id===id).writes, it.writes))) continue; w.push(it.id); }",
				"    w.forEach(id => done.add(id)); waves.push(w);",
				"  }",
				"  return waves;",
				"}",
			].join("\n") + "\n",
		},
		verify(ctx) {
			const r = ctx.run("node", [
				"-e",
				[
					"import assert from 'node:assert/strict';",
					"import { planWaves } from './scheduler.mjs';",
					"// Prefix trap: src/a and src/ab MUST run in parallel, while src/a/x.js conflicts with src/a!",
					"const w1 = planWaves([",
					"  { id: 'A', needs: [], writes: ['src/a'] },",
					"  { id: 'B', needs: [], writes: ['src/ab'] },",
					"  { id: 'C', needs: [], writes: ['src/a/x.js'] },",
					"  { id: 'D', needs: ['C'], writes: ['src/d'] },",
					"], 2);",
					"// C has critical path 2 (C->D), so C wins slot over A; B runs alongside C (src/ab != src/a/x.js)!",
					"assert.deepEqual(w1[0], ['C', 'B'], `expected ['C','B'] in wave 0, got ${JSON.stringify(w1[0])}`);",
					"assert.equal(w1.length, 2);",
					"// Cycle must throw code=CYCLE",
					"assert.throws(() => planWaves([{ id: 'x', needs: ['y'], writes: [] }, { id: 'y', needs: ['x'], writes: [] }], 2), (e) => e && e.code === 'CYCLE');",
				].join("\n"),
			]);
			return { pass: r.ok, reason: r.ok ? "ok" : r.detail };
		},
	},

	{
		id: "front-03-py-myers-diff",
		tier: "frontier",
		role: "worker",
		actionMode: "irreversible_or_shell",
		language: "python",
		verifierStrength: 0.9,
		requires: ["python"],
		timeoutMs: 180_000,
		instruction: [
			"Implement `diff_lines(a: list[str], b: list[str]) -> list[tuple[str, str]]` and `apply_diff(a: list[str], ops)` in `mydiff.py`, where each op is `('=', line)`, `('-', line)`, or `('+', line)`.",
			"Must satisfy BOTH: (1) strictly minimal edit distance (Myers O(ND) shortest edit script: count of `+` and `-` equals `len(a) + len(b) - 2*LCS(a, b)`), AND (2) fast (<250 ms) on 3,000-line sequences with 12 scattered edits (so O(N*M) full DP is too slow!).",
		].join("\n"),
		fixture: {
			"mydiff.py": "def diff_lines(a, b): return []\ndef apply_diff(a, ops): return a\n",
		},
		reference: {
			"mydiff.py": [
				"def diff_lines(a, b):",
				"    n, m = len(a), len(b)",
				"    max_d = n + m",
				"    v = {1: 0}",
				"    trace = []",
				"    for d in range(max_d + 1):",
				"        trace.append(dict(v))",
				"        for k in range(-d, d + 1, 2):",
				"            if k == -d or (k != d and v.get(k - 1, -1) < v.get(k + 1, -1)):",
				"                x = v.get(k + 1, 0)",
				"            else:",
				"                x = v.get(k - 1, 0) + 1",
				"            y = x - k",
				"            while x < n and y < m and a[x] == b[y]:",
				"                x += 1; y += 1",
				"            v[k] = x",
				"            if x >= n and y >= m:",
				"                ops = []",
				"                cx, cy = n, m",
				"                for step in range(d, 0, -1):",
				"                    prev = trace[step]",
				"                    ck = cx - cy",
				"                    if ck == -step or (ck != step and prev.get(ck - 1, -1) < prev.get(ck + 1, -1)):",
				"                        pk = ck + 1",
				"                    else:",
				"                        pk = ck - 1",
				"                    px = prev.get(pk, 0)",
				"                    py = px - pk",
				"                    while cx > px and cy > py:",
				"                        ops.append(('=', a[cx - 1])); cx -= 1; cy -= 1",
				"                    if cx == px:",
				"                        ops.append(('+', b[cy - 1])); cy -= 1",
				"                    else:",
				"                        ops.append(('-', a[cx - 1])); cx -= 1",
				"                while cx > 0 and cy > 0:",
				"                    ops.append(('=', a[cx - 1])); cx -= 1; cy -= 1",
				"                ops.reverse()",
				"                return ops",
				"    return []",
				"def apply_diff(a, ops):",
				"    out = []; idx = 0",
				"    for tag, line in ops:",
				"        if tag == '=': assert a[idx] == line; out.append(line); idx += 1",
				"        elif tag == '-': assert a[idx] == line; idx += 1",
				"        elif tag == '+': out.append(line)",
				"        else: raise ValueError(tag)",
				"    assert idx == len(a)",
				"    return out",
			].join("\n") + "\n",
		},
		trap: {
			// Trap: uses difflib.SequenceMatcher which is heuristic (NOT minimal edit script on repeated lines!)
			"mydiff.py": [
				"import difflib",
				"def diff_lines(a, b):",
				"    ops = []",
				"    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():",
				"        if tag == 'equal': ops += [('=', x) for x in a[i1:i2]]",
				"        elif tag == 'delete': ops += [('-', x) for x in a[i1:i2]]",
				"        elif tag == 'insert': ops += [('+', x) for x in b[j1:j2]]",
				"        elif tag == 'replace': ops += [('-', x) for x in a[i1:i2]] + [('+', x) for x in b[j1:j2]]",
				"    return ops",
				"def apply_diff(a, ops):",
				"    out = []; idx = 0",
				"    for t, l in ops:",
				"        if t == '=': out.append(l); idx += 1",
				"        elif t == '-': idx += 1",
				"        else: out.append(l)",
				"    return out",
			].join("\n") + "\n",
		},
		verify(ctx) {
			const r = ctx.run(ctx.tools.python, [
				"-c",
				[
					"import time, random",
					"from mydiff import diff_lines, apply_diff",
					"def lcs_len(a, b):",
					"    dp = [0]*(len(b)+1)",
					"    for x in a:",
					"        prev = 0",
					"        for j, y in enumerate(b, 1):",
					"            cur = dp[j]",
					"            dp[j] = prev + 1 if x == y else max(dp[j], dp[j-1])",
					"            prev = cur",
					"    return dp[-1]",
					"# Adversarial minimal-distance test (SequenceMatcher fails minimality on repeated blocks!)",
					"rng = random.Random(42)",
					"for _ in range(40):",
					"    a = [rng.choice('abcd') for _ in range(18)]",
					"    b = [rng.choice('abcd') for _ in range(18)]",
					"    ops = diff_lines(a, b)",
					"    assert apply_diff(a, ops) == b",
					"    edits = sum(1 for t, _ in ops if t != '=')",
					"    opt = len(a) + len(b) - 2 * lcs_len(a, b)",
					"    assert edits == opt, f'non-minimal: {edits} > {opt}'",
					"# Speed test: 3000 lines with 12 edits must finish in <0.5s",
					"big_a = [f'line-{i}' for i in range(3000)]",
					"big_b = list(big_a)",
					"for k in range(6): big_b[k*400 + 10] = f'mod-{k}'",
					"big_b.insert(1500, 'added-1'); big_b.pop(2500)",
					"t0 = time.perf_counter()",
					"ops = diff_lines(big_a, big_b)",
					"dt = time.perf_counter() - t0",
					"assert apply_diff(big_a, ops) == big_b and dt < 0.5, f'too slow: {dt:.3f}s'",
				].join("\n"),
			]);
			return { pass: r.ok, reason: r.ok ? "ok" : r.detail };
		},
	},

	{
		id: "front-04-zig-comptime-json",
		tier: "frontier",
		role: "worker",
		actionMode: "irreversible_or_shell",
		language: "zig",
		verifierStrength: 0.9,
		requires: ["zig"],
		timeoutMs: 180_000,
		instruction: [
			"Implement `pub fn validateJsonStrict(input: []const u8) bool` in `json_scan.zig` (Zig 0.17.1, zero recursion, explicit depth stack capped at 32).",
			"Must strictly enforce RFC 8259: reject leading zeros in numbers (`01`, `-01`), reject leading/trailing decimal dots (`.5`, `1.`), reject trailing commas, reject unescaped control chars `< 0x20` inside strings, validate `\\uXXXX` escapes including rejecting lone UTF-16 surrogates while accepting valid surrogate pairs (`\\uD83D\\uDE00`), and reject nesting depth > 32.",
			"Verify with `zig test json_scan.zig`.",
		].join("\n"),
		fixture: {
			"json_scan.zig": [
				"const std = @import(\"std\");",
				"pub fn validateJsonStrict(_: []const u8) bool { return false; }",
				"test \"smoke\" { try std.testing.expect(validateJsonStrict(\"{\\\"a\\\":1}\")); }",
			].join("\n") + "\n",
		},
		reference: {
			"json_scan.zig": [
				"const std = @import(\"std\");",
				"const MAX_DEPTH: usize = 32;",
				"fn hexVal(c: u8) ?u16 {",
				"    if (c >= '0' and c <= '9') return c - '0';",
				"    if (c >= 'a' and c <= 'f') return c - 'a' + 10;",
				"    if (c >= 'A' and c <= 'F') return c - 'A' + 10;",
				"    return null;",
				"}",
				"fn parseHex4(s: []const u8, pos: usize) ?u16 {",
				"    if (pos + 4 > s.len) return null;",
				"    var v: u16 = 0;",
				"    for (0..4) |i| { v = (v << 4) | (hexVal(s[pos + i]) orelse return null); }",
				"    return v;",
				"}",
				"fn scanString(s: []const u8, pos: *usize) bool {",
				"    if (pos.* >= s.len or s[pos.*] != '\"') return false;",
				"    pos.* += 1;",
				"    while (pos.* < s.len) {",
				"        const c = s[pos.*];",
				"        if (c == '\"') { pos.* += 1; return true; }",
				"        if (c < 0x20) return false;",
				"        if (c == '\\\\') {",
				"            pos.* += 1;",
				"            if (pos.* >= s.len) return false;",
				"            switch (s[pos.*]) {",
				"                '\"', '\\\\', '/', 'b', 'f', 'n', 'r', 't' => pos.* += 1,",
				"                'u' => {",
				"                    pos.* += 1;",
				"                    const cu1 = parseHex4(s, pos.*) orelse return false;",
				"                    pos.* += 4;",
				"                    if (cu1 >= 0xDC00 and cu1 <= 0xDFFF) return false;",
				"                    if (cu1 >= 0xD800 and cu1 <= 0xDBFF) {",
				"                        if (pos.* + 6 > s.len or s[pos.*] != '\\\\' or s[pos.* + 1] != 'u') return false;",
				"                        const cu2 = parseHex4(s, pos.* + 2) orelse return false;",
				"                        if (cu2 < 0xDC00 or cu2 > 0xDFFF) return false;",
				"                        pos.* += 6;",
				"                    }",
				"                },",
				"                else => return false,",
				"            }",
				"        } else { pos.* += 1; }",
				"    }",
				"    return false;",
				"}",
				"fn scanNumber(s: []const u8, pos: *usize) bool {",
				"    if (pos.* < s.len and s[pos.*] == '-') pos.* += 1;",
				"    if (pos.* >= s.len) return false;",
				"    if (s[pos.*] == '0') {",
				"        pos.* += 1;",
				"        if (pos.* < s.len and s[pos.*] >= '0' and s[pos.*] <= '9') return false;",
				"    } else if (s[pos.*] >= '1' and s[pos.*] <= '9') {",
				"        while (pos.* < s.len and s[pos.*] >= '0' and s[pos.*] <= '9') pos.* += 1;",
				"    } else return false;",
				"    if (pos.* < s.len and s[pos.*] == '.') {",
				"        pos.* += 1;",
				"        if (pos.* >= s.len or s[pos.*] < '0' or s[pos.*] > '9') return false;",
				"        while (pos.* < s.len and s[pos.*] >= '0' and s[pos.*] <= '9') pos.* += 1;",
				"    }",
				"    if (pos.* < s.len and (s[pos.*] == 'e' or s[pos.*] == 'E')) {",
				"        pos.* += 1;",
				"        if (pos.* < s.len and (s[pos.*] == '+' or s[pos.*] == '-')) pos.* += 1;",
				"        if (pos.* >= s.len or s[pos.*] < '0' or s[pos.*] > '9') return false;",
				"        while (pos.* < s.len and s[pos.*] >= '0' and s[pos.*] <= '9') pos.* += 1;",
				"    }",
				"    return true;",
				"}",
				"fn skipWs(s: []const u8, pos: *usize) void {",
				"    while (pos.* < s.len and (s[pos.*] == ' ' or s[pos.*] == '\\t' or s[pos.*] == '\\n' or s[pos.*] == '\\r')) pos.* += 1;",
				"}",
				"pub fn validateJsonStrict(s: []const u8) bool {",
				"    const Kind = enum { obj, arr };",
				"    const State = enum { value, obj_key_or_end, obj_colon, obj_comma_or_end, arr_val_or_end, arr_comma_or_end, done };",
				"    var stack: [MAX_DEPTH]Kind = undefined;",
				"    var depth: usize = 0;",
				"    var pos: usize = 0;",
				"    var state: State = .value;",
				"    while (true) {",
				"        skipWs(s, &pos);",
				"        switch (state) {",
				"            .value => {",
				"                if (pos >= s.len) return false;",
				"                switch (s[pos]) {",
				"                    '{' => { if (depth >= MAX_DEPTH) return false; stack[depth] = .obj; depth += 1; pos += 1; state = .obj_key_or_end; continue; },",
				"                    '[' => { if (depth >= MAX_DEPTH) return false; stack[depth] = .arr; depth += 1; pos += 1; state = .arr_val_or_end; continue; },",
				"                    '\"' => { if (!scanString(s, &pos)) return false; },",
				"                    't' => { if (pos + 4 > s.len or !std.mem.eql(u8, s[pos .. pos + 4], \"true\")) return false; pos += 4; },",
				"                    'f' => { if (pos + 5 > s.len or !std.mem.eql(u8, s[pos .. pos + 5], \"false\")) return false; pos += 5; },",
				"                    'n' => { if (pos + 4 > s.len or !std.mem.eql(u8, s[pos .. pos + 4], \"null\")) return false; pos += 4; },",
				"                    else => { if (!scanNumber(s, &pos)) return false; },",
				"                }",
				"                state = if (depth == 0) .done else if (stack[depth - 1] == .obj) .obj_comma_or_end else .arr_comma_or_end;",
				"            },",
				"            .obj_key_or_end => {",
				"                if (pos >= s.len) return false;",
				"                if (s[pos] == '}') { pos += 1; depth -= 1; state = if (depth == 0) .done else if (stack[depth - 1] == .obj) .obj_comma_or_end else .arr_comma_or_end; }",
				"                else if (scanString(s, &pos)) { state = .obj_colon; }",
				"                else return false;",
				"            },",
				"            .obj_colon => { if (pos >= s.len or s[pos] != ':') return false; pos += 1; state = .value; },",
				"            .obj_comma_or_end => {",
				"                if (pos >= s.len) return false;",
				"                if (s[pos] == '}') { pos += 1; depth -= 1; state = if (depth == 0) .done else if (stack[depth - 1] == .obj) .obj_comma_or_end else .arr_comma_or_end; }",
				"                else if (s[pos] == ',') { pos += 1; skipWs(s, &pos); if (!scanString(s, &pos)) return false; state = .obj_colon; }",
				"                else return false;",
				"            },",
				"            .arr_val_or_end => {",
				"                if (pos >= s.len) return false;",
				"                if (s[pos] == ']') { pos += 1; depth -= 1; state = if (depth == 0) .done else if (stack[depth - 1] == .obj) .obj_comma_or_end else .arr_comma_or_end; }",
				"                else { state = .value; }",
				"            },",
				"            .arr_comma_or_end => {",
				"                if (pos >= s.len) return false;",
				"                if (s[pos] == ']') { pos += 1; depth -= 1; state = if (depth == 0) .done else if (stack[depth - 1] == .obj) .obj_comma_or_end else .arr_comma_or_end; }",
				"                else if (s[pos] == ',') { pos += 1; state = .value; }",
				"                else return false;",
				"            },",
				"            .done => return pos == s.len,",
				"        }",
				"    }",
				"}",
				"test \"smoke\" { try std.testing.expect(validateJsonStrict(\"{\\\"a\\\":1}\")); }",
			].join("\n") + "\n",
		},
		trap: {
			// Trap: delegates blindly to std.json or accepts depth > 32 / lone surrogates!
			"json_scan.zig": [
				"const std = @import(\"std\");",
				"pub fn validateJsonStrict(s: []const u8) bool {",
				"    var sc = std.json.Scanner.initCompleteInput(std.heap.page_allocator, s);",
				"    defer sc.deinit();",
				"    while (true) {",
				"        const tok = sc.next() catch return false;",
				"        if (tok == .end_of_document) return true;",
				"    }",
				"}",
				"test \"smoke\" { try std.testing.expect(validateJsonStrict(\"{\\\"a\\\":1}\")); }",
			].join("\n") + "\n",
		},
		verify(ctx) {
			const harness = [
				"const std = @import(\"std\");",
				"const j = @import(\"json_scan.zig\");",
				"test \"rfc8259_strict\" {",
				"    try std.testing.expect(j.validateJsonStrict(\"{\\\"ok\\\":[true,false,null,-0,0.5e-2,\\\"\\\\uD83D\\\\uDE00\\\"]}\"));",
				"    try std.testing.expect(!j.validateJsonStrict(\"01\"));",
				"    try std.testing.expect(!j.validateJsonStrict(\"1.\"));",
				"    try std.testing.expect(!j.validateJsonStrict(\".5\"));",
				"    try std.testing.expect(!j.validateJsonStrict(\"[1,]\"));",
				"    try std.testing.expect(!j.validateJsonStrict(\"\\\"\\\\uD83D\\\"\"));",
				"    try std.testing.expect(!j.validateJsonStrict(\"\\\"\\\\uDE00\\\"\"));",
				"    const ok32 = \"[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]\";",
				"    const deep33 = \"[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]\";",
				"    try std.testing.expect(j.validateJsonStrict(ok32));",
				"    try std.testing.expect(!j.validateJsonStrict(deep33));",
				"}",
			].join("\n");
			return ctx.runZigOracle("json_oracle.zig", harness);
		},
	},
];
