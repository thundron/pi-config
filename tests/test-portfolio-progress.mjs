#!/usr/bin/env node
import assert from "node:assert/strict";
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PORTFOLIO_PROGRESS_MESSAGE_MAX, readPortfolioProgress, writePortfolioProgress } from "../agent/extensions/lib/portfolio-progress.ts";
import "./lib/stub-hook-register.mjs";

const dir = mkdtempSync(join(tmpdir(), "pi portfolio progress-"));
const roles = join(dir, "roles");
const agent = join(dir, "worker");
const snapshot = join(agent, "progress.json");
const lease = join(agent, "lease.json");
const report = (state, message) => ({ state, message });
let caseId = 0;

async function startGuardian({ child = true, role = "explorer", progress = snapshot } = {}) {
	// Guardian has module-level identity and a load-once sentinel. Each import
	// below represents a new process environment for the extension factory.
	for (const key of ["PI_GUARDIAN_RUN_ID", "PI_GUARDIAN_AGENT_ID", "PI_GUARDIAN_AGENT_DIR",
		"PI_FLEET_RUN_ID", "PI_FLEET_AGENT_ID", "PI_FLEET_AGENT_DIR", "PI_GUARDIAN_ROLE", "PI_PORTFOLIO_PROGRESS_FILE"]) {
		delete process.env[key];
	}
	if (child) Object.assign(process.env, {
		PI_GUARDIAN_RUN_ID: "progress-test", PI_GUARDIAN_AGENT_ID: "worker", PI_GUARDIAN_AGENT_DIR: agent,
	});
	if (role) process.env.PI_GUARDIAN_ROLE = role;
	if (progress) process.env.PI_PORTFOLIO_PROGRESS_FILE = progress;
	delete globalThis.__pi_guardian_loaded__;

	const handlers = new Map();
	const tools = new Map();
	let active;
	const guardian = await import(`../agent/extensions/guardian.ts?progress-test=${++caseId}`);
	guardian.default({
		on: (event, handler) => handlers.set(event, handler),
		registerCommand: () => {},
		registerTool: (tool) => tools.set(tool.name, tool),
		setActiveTools: (names) => { active = [...names]; },
	});
	await handlers.get("session_start")({}, { hasUI: false });
	return { tools, active };
}

try {
	mkdirSync(roles);
	mkdirSync(agent);
	process.env.PI_CODING_AGENT_DIR = dir;
	writeFileSync(join(roles, "explorer.json"), '{"tools":["read","grep"]}');
	writeFileSync(join(roles, "already-listed.json"), '{"tools":["portfolio_report"]}');
	writeFileSync(join(roles, "malformed.json"), '{"tools":["read",null]}');
	writeFileSync(join(roles, "empty.json"), '{"tools":[]}');
	writeFileSync(lease, '{"state":"active"}');

	const ordinary = await startGuardian({ progress: "" });
	assert.deepEqual(ordinary.active, ["read", "grep"]);
	assert.equal(ordinary.tools.size, 0);
	const outsideChild = await startGuardian({ child: false });
	assert.equal(outsideChild.active, undefined);
	assert.equal(outsideChild.tools.size, 0);
	for (const role of ["not-found", "malformed", "empty"]) {
		const invalid = await startGuardian({ role });
		assert.deepEqual(invalid.active, [], `${role} must not gain capabilities`);
		assert.equal(invalid.tools.size, 0);
	}
	assert.deepEqual((await startGuardian({ role: "already-listed" })).active, ["portfolio_report"]);
	assert.deepEqual((await startGuardian({ role: "" })).active,
		["read", "bash", "edit", "write", "grep", "find", "ls", "portfolio_report"]);

	const portfolio = await startGuardian();
	assert.deepEqual(portfolio.active, ["read", "grep", "portfolio_report"]);
	assert.deepEqual([...portfolio.tools.keys()], ["portfolio_report"]);
	const tool = portfolio.tools.get("portfolio_report");
	assert.equal(tool.exposure, "model-only");
	assert.equal(tool.defaultActive, false);
	const execute = (record, signal) => tool.execute("report", record, signal);
	const filesBefore = readdirSync(agent);

	assert.equal(readPortfolioProgress(snapshot), undefined);
	const working = report("working", "Testing file replacement");
	const blocked = report("blocked", "Waiting on the seam");
	const ready = report("ready-for-review", "Windows smoke checks passed 🎉");
	await execute(working);
	assert.deepEqual(readPortfolioProgress(snapshot), working);
	// An open reader either keeps the old inode after the rename or, on
	// Windows, prevents replacement. In neither case can it see a torn write.
	const old = openSync(snapshot, "r");
	try {
		let replacement = blocked;
		try {
			await execute(blocked);
		} catch (error) {
			assert.equal(process.platform, "win32", String(error));
			assert.equal(error.syscall, "rename");
			assert.ok(["EPERM", "EACCES", "EBUSY"].includes(error.code), String(error));
			replacement = working;
		}
		assert.deepEqual(JSON.parse(readFileSync(old, "utf8")), working);
		assert.deepEqual(readPortfolioProgress(snapshot), replacement);
		assert.deepEqual(readdirSync(agent).sort(), [...filesBefore, "progress.json"].sort());
	} finally {
		closeSync(old);
	}
	await execute(blocked);
	assert.deepEqual(readPortfolioProgress(snapshot), blocked);
	const result = await execute(ready);
	assert.equal(result.terminate, undefined);
	assert.deepEqual(JSON.parse(readFileSync(snapshot, "utf8")), ready);
	assert.deepEqual(readPortfolioProgress(snapshot), ready);
	assert.equal(readFileSync(lease, "utf8"), '{"state":"active"}');

	const worstCase = report("working", "\u0000".repeat(PORTFOLIO_PROGRESS_MESSAGE_MAX));
	await execute(worstCase);
	assert.deepEqual(readPortfolioProgress(snapshot), worstCase);
	for (const invalid of [null, 1, [], { state: "working", other: "extra" },
		{ message: "valid", other: "extra" }, { ...ready, path: lease }, report("done", "bad"),
		report("working", 1), report("working", "a".repeat(PORTFOLIO_PROGRESS_MESSAGE_MAX + 1))]) {
		await assert.rejects(execute(invalid));
		assert.deepEqual(readPortfolioProgress(snapshot), worstCase);
	}
	await assert.rejects(execute(ready, AbortSignal.abort()));
	assert.deepEqual(readPortfolioProgress(snapshot), worstCase);
	assert.throws(() => writePortfolioProgress("progress.json", ready), /absolute/);
	assert.deepEqual(readPortfolioProgress(snapshot), worstCase);

	const directory = join(agent, "directory");
	mkdirSync(directory);
	assert.throws(() => writePortfolioProgress(directory, ready));
	assert.equal(readPortfolioProgress(directory), undefined);
	assert.deepEqual(readdirSync(agent).sort(), [...filesBefore, "directory", "progress.json"].sort());
	for (const invalid of ["", "{", "{}", JSON.stringify(ready).repeat(2),
		JSON.stringify({ ...ready, lease: "settled" }), JSON.stringify(ready) + " ".repeat(4096),
		Buffer.concat([Buffer.from('{"state":"working","message":"'), Buffer.from([0xff]), Buffer.from('"}')])]) {
		writeFileSync(snapshot, invalid);
		assert.equal(readPortfolioProgress(snapshot), undefined);
	}
} finally {
	rmSync(dir, { recursive: true, force: true });
}

console.log("✓ guardian scopes advisory portfolio reporting to valid portfolio children; bounded snapshots replace atomically");
