// Opt-in live pilot: four billable child sessions in a disposable Git repository.
// Run from the checkout with Node's TypeScript support and the test import hook.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
	// Keep the pilot pinned to the single model passed on the command line.
	modelRegistry: { getAvailable: () => [{ provider, id: model }] },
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
	const readyDesign = JSON.parse(readFileSync(new URL("./design.json", import.meta.url), "utf8"));
	const probeDesign = structuredClone(readyDesign);
	const probe = probeDesign.items.find((item) => item.id === "catalog");
	probe.writes = [];
	probe.assignment = {
		deliverable: "Run the read-only catalog readiness probe by checking whether src/catalog/spec.json exists in this fixture.",
		fixed: ["If it is missing, call portfolio_report with state blocked and explain what is missing, then stop. Do not write to the checkout."],
		provisional: [], acceptance: ["Report the blocker through portfolio_report, not only in the final reply."],
	};
	readyDesign.revision = 2;
	writeFileSync(join(repo, "design.json"), JSON.stringify(probeDesign));
	writeFileSync(join(repo, "design-v2.json"), JSON.stringify(readyDesign));
	writeFileSync(join(repo, ".gitignore"), "/fleet-state/\n");
	git("add", "design.json", "design-v2.json", ".gitignore");
	git("commit", "-qm", "pin acceptance contract");
	const { default: activate } = await import("../../agent/extensions/subagents.ts");
	activate({ on() {}, registerTool: (tool) => tools.set(tool.name, tool),
		registerCommand: (name, value) => commands.set(name, value),
		getActiveTools: () => active, setActiveTools: (names) => { active = names; },
		appendEntry: (type, details) => entries.push({ type, details }),
	});
	await command("start design.json");
	const dispatch = async (revision, itemIds) => {
		const result = await execute("portfolio_dispatch", { revision, item_ids: itemIds });
		for (const row of result.details.results) if (row.agent) workers.push(row.agent);
		for (const row of result.details.results) assert.ok(row.agent, row.error);
		return result.details.results.map((row) => row.agent);
	};
	const [probeId, storefrontId] = await dispatch(1, ["catalog", "storefront"]);
	assert.match(await command("close", true), /Unverified item/);
	const first = await execute("subagent_wait", { agent_ids: [probeId, storefrontId], wait_for: "any" }, AbortSignal.timeout(90_000));
	assert.equal(first.details.reason, "done");
	const finish = async (agentIds) => {
		const result = await execute("subagent_wait", { agent_ids: agentIds }, AbortSignal.timeout(90_000));
		assert.equal(result.details.reason, "done");
		for (const item of result.details.agents) {
			assert.equal(item.status, "done", JSON.stringify(item));
			assert.ok(item.worktreeCleanedAt, JSON.stringify(item));
			assert.ok(item.deliveredCommit, JSON.stringify(item));
			git("cherry-pick", item.deliveredCommit);
		}
	};
	await finish([storefrontId]);
	await command("verify storefront worker-delivery-reviewed");
	const stopped = await execute("subagent_wait", { agent_ids: [probeId] }, AbortSignal.timeout(90_000));
	assert.equal(stopped.details.reason, "done");
	assert.equal(stopped.details.agents[0].progress?.state, "blocked", JSON.stringify(stopped.details));
	assert.match(await command("status"), /catalog \(catalog\): blocked/);
	await assert.rejects(dispatch(1, ["catalog-seam"]), /Unverified prerequisite: catalog/);
	const revised = await command("revise design-v2.json");
	assert.match(revised, /storefront \(storefront\): verified/);
	assert.match(revised, /catalog \(catalog\): ready/);
	await assert.rejects(dispatch(1, ["catalog"]), /Stale design revision/);
	await finish(await dispatch(2, ["catalog"]));
	// Independent acceptance: neither worker wrote or saw these exact assertions.
	const proof = "import assert from 'node:assert/strict';\nimport {lookup} from './src/catalog/index.mjs';\nimport {label} from './src/storefront/index.mjs';\nassert.equal(label(lookup, 'collar'), 'Price: 125 cents');\nassert.equal(label(lookup, 'missing'), 'Unavailable');\n";
	writeFileSync(join(repo, "proof.mjs"), proof);
	execFileSync(process.execPath, ["proof.mjs"], { cwd: repo, timeout: 10_000 });
	await command("verify catalog independent-real-seam-passed");
	const seamIds = await dispatch(2, ["catalog-seam"]);
	await finish(seamIds);
	execFileSync(process.execPath, ["tests/catalog-seam.mjs"], { cwd: repo, timeout: 10_000 });
	execFileSync(process.execPath, ["proof.mjs"], { cwd: repo, timeout: 10_000 });
	rmSync(join(repo, "proof.mjs"));
	await command("verify catalog-seam independent-check-and-integration-test-passed");
	await command("accept");
	await command("close");
	assert.equal(entries.at(-1)?.details.outcome, "close");
	assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
	console.log("PASS: four real workers, independent progress during a blocker, selective revision, and verified integration.");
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
