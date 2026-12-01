#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPortfolioDesign } from "../agent/extensions/lib/portfolio-input.ts";
import { createPortfolio } from "../agent/extensions/lib/portfolio.ts";

const input = {
	revision: 1,
	capacity: 2,
	components: [{ id: "product" }, { id: "storage", parent: "product" }],
	items: [
		{ id: "store", component: "storage", writes: ["src/storage"], needs: [] },
		{ id: "seam", component: "product", writes: [], needs: ["store"] },
	],
};
const json = JSON.stringify(input);
const dir = mkdtempSync(join(tmpdir(), "portfolio input "));
// Native path separators (including backslashes on Windows) and spaces are literal.
const file = join(dir, "design revision 1.json");
const load = (text) => {
	writeFileSync(file, text);
	return loadPortfolioDesign(file);
};

try {
	assert.deepEqual(createPortfolio(load(json)).design, input);
	assert.deepEqual(load(`\uFEFF${json}`), input);
	assert.throws(() => loadPortfolioDesign(dir), /regular file/);
	assert.throws(() => loadPortfolioDesign(join(dir, "missing design.json")), { code: "ENOENT" });

	for (const text of ["", '{"revision":', `${json} false`, "export default {};"]) {
		assert.throws(() => load(text), /not valid JSON/);
	}
	assert.throws(() => load(Buffer.from([0x22, 0xff, 0x22])), /not valid UTF-8/);
	for (const text of ["null", "[]", "true"]) assert.throws(() => load(text), /design must be an object/);
	assert.throws(() => load(`{"__proto__":{},${json.slice(1)}`), /design has an unknown key/);
	assert.throws(() => load(json.replace('"revision":1', '"revision":1e400')), /design\.revision must be a finite number/);

	const invalid = (mutate, error) => {
		const changed = structuredClone(input);
		mutate(changed);
		assert.throws(() => load(JSON.stringify(changed)), error);
	};
	invalid((p) => { delete p.revision; }, /design\.revision is required/);
	invalid((p) => { p.revision = "1"; }, /design\.revision must be a finite number/);
	invalid((p) => { p.capacity = false; }, /design\.capacity must be a finite number/);
	invalid((p) => { p.components = {}; }, /design\.components must be an array/);
	invalid((p) => { p.items = null; }, /design\.items must be an array/);
	invalid((p) => { p.components[0] = null; }, /components\[0\] must be an object/);
	invalid((p) => { p.components[0].note = "extra"; }, /components\[0\] has an unknown key/);
	invalid((p) => { delete p.components[0].id; }, /components\[0\]\.id is required/);
	invalid((p) => { p.components[0].id = 0; }, /components\[0\]\.id must be a string/);
	invalid((p) => { p.components[1].parent = null; }, /components\[1\]\.parent must be a string/);
	invalid((p) => { p.items[0] = []; }, /items\[0\] must be an object/);
	invalid((p) => { p.items[0].command = "extra"; }, /items\[0\] has an unknown key/);
	invalid((p) => { p.items[0].id = false; }, /items\[0\]\.id must be a string/);
	invalid((p) => { p.items[0].component = {}; }, /items\[0\]\.component must be a string/);
	invalid((p) => { delete p.items[0].needs; }, /items\[0\]\.needs is required/);
	invalid((p) => { p.items[0].writes = "src/storage"; }, /items\[0\]\.writes must be an array/);
	invalid((p) => { p.items[0].writes = [7]; }, /items\[0\]\.writes\[0\] must be a string/);
	invalid((p) => { p.items[1].needs = [null]; }, /items\[1\]\.needs\[0\] must be a string/);

	const maxBytes = 64 * 1024;
	assert.deepEqual(load(json.padEnd(maxBytes)), input);
	assert.throws(() => load(json.padEnd(maxBytes + 1)), /exceeds 64 KiB/);
	const unicode = json.replace('"src/storage"', '"src/é"').padEnd(maxBytes);
	assert.equal(unicode.length, maxBytes);
	assert.equal(Buffer.byteLength(unicode), maxBytes + 1);
	assert.throws(() => load(unicode), /exceeds 64 KiB/);

	const brokenGraph = structuredClone(input);
	brokenGraph.items[0].component = "unknown";
	const shaped = load(JSON.stringify(brokenGraph));
	assert.deepEqual(shaped, brokenGraph);
	assert.throws(() => createPortfolio(shaped), /Unknown component/);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
console.log("✓ portfolio design file bounds, JSON shape, and graph-validation handoff");
