// Opt-in live pilot: two billable child sessions in a disposable Git repository.
// Run from the checkout with Node's TypeScript support and the test import hook.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = mkdtempSync(join(tmpdir(), "pi portfolio live-"));
const git = (...args) => execFileSync("git", args, { cwd: repo, timeout: 15_000, encoding: "utf8" }).trim();
const tools = new Map();
const commands = new Map();
const notices = [];
const entries = [];
let active = ["subagent_spawn", "subagent_wait", "subagent_close"];
process.env.PI_FLEET_HOME = join(repo, "fleet-state");
process.env.PI_NO_SPOOF = "1";
const [provider, model] = process.argv[2]?.split(/\/(.*)/, 2) ?? [];
if (!provider || !model) {
	rmSync(repo, { recursive: true, force: true });
	throw new Error("Specify an authenticated provider/model as the first argument");
}
const ctx = {
	cwd: repo, model: { provider, id: model }, hasUI: false,
	sessionManager: { getSessionName: () => "live-portfolio", getSessionId: () => "live-portfolio" },
	ui: { notify: (message, type) => { notices.push({ message, type }); console.log(message); } },
};
const execute = (tool, args, signal) => tools.get(tool).execute(tool, args, signal, undefined, ctx);
const command = async (input, failure = false) => {
	await commands.get("portfolio").handler(input, ctx);
	assert.equal(notices.at(-1)?.type, failure ? "warning" : "info");
	return notices.at(-1).message;
};
const workers = [];
try {
	git("init", "-q");
	git("config", "user.name", "Portfolio Pilot");
	git("config", "user.email", "pilot@example.invalid");
	git("config", "commit.gpgsign", "false");
	git("commit", "--allow-empty", "-qm", "fixture baseline");
	copyFileSync(new URL("./design.json", import.meta.url), join(repo, "design.json"));
	writeFileSync(join(repo, ".gitignore"), "/fleet-state/\n");
	git("add", "design.json", ".gitignore");
	git("commit", "-qm", "pin acceptance contract");
	const { default: activate } = await import("../../agent/extensions/subagents.ts");
	activate({ on() {}, registerTool: (tool) => tools.set(tool.name, tool),
		registerCommand: (name, value) => commands.set(name, value),
		getActiveTools: () => active, setActiveTools: (names) => { active = names; },
		appendEntry: (type, details) => entries.push({ type, details }),
	});
	await command("start design.json");
	const dispatch = async (assignments) => {
		const result = await execute("portfolio_dispatch", { revision: 1, assignments });
		for (const row of result.details.results) if (row.agent) workers.push(row.agent);
		for (const row of result.details.results) assert.ok(row.agent, row.error);
		return result.details.results.map((row) => row.agent);
	};
	const catalog = "Implement only src/catalog/index.mjs. Export function lookup(sku), returning { cents: 125 } for 'collar' and null otherwise. Commit only your file in this worktree. Run one small local check; no network, installs, or delegation.";
	const storefront = "Implement only src/storefront/index.mjs. Export function label(lookup, sku), using lookup(sku); if null return 'Unavailable', otherwise return `Price: ${result.cents} cents`. Use a stand-in for a local check. Commit only your file. No network, installs, or delegation.";
	const ids = await dispatch([{ id: "catalog", instruction: catalog }, { id: "storefront", instruction: storefront }]);
	assert.match(await command("close", true), /Unverified item/);
	const first = await execute("subagent_wait", { agent_ids: ids, wait_for: "any" }, AbortSignal.timeout(90_000));
	assert.equal(first.details.reason, "done");
	const finish = async (agentIds) => {
		const result = await execute("subagent_wait", { agent_ids: agentIds }, AbortSignal.timeout(90_000));
		assert.equal(result.details.reason, "done");
		for (const item of result.details.agents) {
			assert.equal(item.status, "done", JSON.stringify(item));
			assert.ok(item.worktreeCleanedAt, JSON.stringify(item));
			const [branch] = git("branch", "--list", `fleet-mode/*/${item.id}`, "--format=%(refname:short)").split("\n");
			assert.ok(branch, item.id);
			git("cherry-pick", branch);
		}
	};
	await finish(ids);
	// Independent acceptance: neither worker wrote or saw these exact assertions.
	const proof = "import assert from 'node:assert/strict';\nimport {lookup} from './src/catalog/index.mjs';\nimport {label} from './src/storefront/index.mjs';\nassert.equal(label(lookup, 'collar'), 'Price: 125 cents');\nassert.equal(label(lookup, 'missing'), 'Unavailable');\n";
	writeFileSync(join(repo, "proof.mjs"), proof);
	execFileSync(process.execPath, ["proof.mjs"], { cwd: repo, timeout: 10_000 });
	await command("verify catalog independent-real-seam-passed");
	await command("verify storefront independent-real-seam-passed");
	const seamIds = await dispatch([{ id: "catalog-seam", instruction: "Write and run tests/catalog-seam.mjs only. Exercise the real modules for 'collar' and a missing SKU. Commit only your test. No network or installs." }]);
	await finish(seamIds);
	execFileSync(process.execPath, ["tests/catalog-seam.mjs"], { cwd: repo, timeout: 10_000 });
	execFileSync(process.execPath, ["proof.mjs"], { cwd: repo, timeout: 10_000 });
	rmSync(join(repo, "proof.mjs"));
	await command("verify catalog-seam independent-check-and-integration-test-passed");
	await command("accept");
	await command("close");
	assert.equal(entries.at(-1)?.details.outcome, "close");
	assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
	console.log("PASS: three real workers, two independent lanes and a verified integration item.");
} finally {
	if (workers.length) {
		await execute("subagent_close", { agent_ids: workers });
		const wait = await execute("subagent_wait", { agent_ids: workers }, AbortSignal.timeout(20_000));
		if (wait.details.reason !== "done") throw new Error(`Pilot cleanup incomplete; inspect ${repo}`);
	}
	if (git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length !== 1) {
		throw new Error(`Pilot retained a worktree; inspect ${repo}`);
	}
	rmSync(repo, { recursive: true, force: true });
}
