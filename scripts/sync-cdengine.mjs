#!/usr/bin/env node
// Syncs released CDEngine `coding-agent-v1` pack artifacts and CAT benchmark
// suite from a local CDEngine checkout (default: ../CDEngine) into pi-config.
//
// Usage: node scripts/sync-cdengine.mjs [path/to/CDEngine]

import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cdRoot = resolve(process.argv[2] || join(repoRoot, "..", "CDEngine"));

const pairs = [
	["packs/coding-agent-v1/router-core.wasm", "agent/router-core.wasm"],
	["packs/coding-agent-v1/router-encoder.json", "agent/router-encoder.json"],
	["packs/coding-agent-v1/router-arms.json", "agent/router-arms.json"],
	["packs/coding-agent-v1/config.json", "agent/router-config.json"],
	["benchmarks/coding-agent-v1/tasks.mjs", "benchmarks/routing/tasks.mjs"],
	["benchmarks/coding-agent-v1/verify.mjs", "benchmarks/routing/verify.mjs"],
	["benchmarks/coding-agent-v1/README.md", "benchmarks/routing/README.md"],
];

function sha12(filePath) {
	return createHash("sha256").update(readFileSync(filePath)).digest("hex").slice(0, 12);
}

for (const [srcRel, dstRel] of pairs) {
	const src = join(cdRoot, srcRel);
	const dst = join(repoRoot, dstRel);
	if (!existsSync(src)) {
		console.error(`sync-cdengine: missing source file: ${src}`);
		process.exit(1);
	}
	mkdirSync(dirname(dst), { recursive: true });
	copyFileSync(src, dst);
	console.log(`  synced ${dstRel} (${sha12(dst)})`);
}
console.log(`Synced CDEngine pack from ${cdRoot}`);
