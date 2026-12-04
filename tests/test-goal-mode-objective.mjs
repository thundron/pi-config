#!/usr/bin/env node
// Usage: node tests/test-goal-mode-objective.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./lib/stub-hook-register.mjs";

process.env.PI_GOAL_MAX_TOKEN_BUDGET = "1k";
const { default: goalMode } = await import("../agent/extensions/goal-mode.ts");
delete process.env.PI_GOAL_MAX_TOKEN_BUDGET;
const { default: uncappedGoalMode } = await import("../agent/extensions/goal-mode.ts?uncapped");

function setup(factory, cwd, initial = []) {
	const branch = [...initial];
	const sent = [];
	const hooks = new Map();
	let command;
	let getGoal;
	let serial = 0;
	factory({
		on: (name, handler) => hooks.set(name, [...(hooks.get(name) ?? []), handler]),
		registerCommand: (_name, spec) => { command = spec.handler; },
		registerTool: (tool) => { if (tool.name === "get_goal") getGoal = tool.execute; },
		sendUserMessage: (prompt) => sent.push(prompt),
		appendEntry: (customType, data) => branch.push({ type: "custom", customType, data, id: `entry-${++serial}` }),
	});
	const ctx = {
		cwd,
		hasUI: false,
		isIdle: () => false,
		ui: { setStatus: () => {}, notify: () => {} },
		sessionManager: { getBranch: () => branch },
	};
	return {
		branch, sent,
		command: (args) => command(args, ctx),
		view: async () => (await getGoal("id", {}, undefined, undefined, ctx)).details.goal,
		beforeStart: async (sections) => {
			for (const hook of hooks.get("before_agent_start") ?? []) {
				await hook({ messageType: "user", prompt: "ordinary user message", systemPromptOptions: { sections } }, ctx);
			}
		},
	};
}

const cwd = mkdtempSync(join(tmpdir(), "pi-goal-objective-"));
try {
	const goal = setup(goalMode, cwd);
	await goal.command("edit absent goal");
	assert.equal(goal.branch.length, 0);
	await goal.command("first goal");
	const first = await goal.view();
	assert.equal(first.goalId, goal.branch[0].id);
	assert.equal(first.tokenBudget, 1000);
	goal.branch.push({ type: "message", message: { role: "assistant", usage: { input: 400, output: 100 } } });

	const sections = { another_extension: "preserved" };
	await goal.beforeStart(sections);
	assert.match(sections.pi_goal_context, /first goal/);
	assert.match(sections.pi_goal_context, /user-provided/);
	assert.equal(sections.another_extension, "preserved");

	const originalBranch = [...goal.branch];
	await goal.command("edit revision with  spaces\nand </pi_goal_context>");
	const edited = await goal.view();
	assert.equal(edited.objective, "revision with  spaces\nand </pi_goal_context>");
	assert.equal(edited.goalId, first.goalId);
	assert.equal(edited.createdAt, first.createdAt);
	assert.notEqual(edited.revision, first.revision);
	assert.equal(edited.tokensUsed, 500);
	assert.match(goal.sent.at(-1), /get_goal/);
	assert.doesNotMatch(goal.sent.at(-1), /revision with/);
	assert.equal((await setup(goalMode, cwd, originalBranch).view()).objective, "first goal");
	await goal.beforeStart(sections);
	assert.doesNotMatch(sections.pi_goal_context, /first goal|<\/pi_goal_context>/);
	assert.match(sections.pi_goal_context, /revision with  spaces/);

	const beforeInvalidBudget = goal.branch.length;
	for (const invalid of ["1001", "12junk", "0.01", "9007199254740992"]) {
		await goal.command(`budget ${invalid}`);
		assert.equal(goal.branch.length, beforeInvalidBudget);
	}
	await goal.command("budget 400");
	assert.equal((await goal.view()).status, "budget_limited");
	const beforeRejectedResume = goal.branch.length;
	await goal.command("resume");
	assert.equal(goal.branch.length, beforeRejectedResume);
	await goal.beforeStart(sections);
	assert.equal(sections.pi_goal_context, undefined);
	await goal.command("budget none");
	const budgetReset = await goal.view();
	assert.equal(budgetReset.tokenBudget, 1000);
	assert.equal(budgetReset.tokensUsed, 500);
	assert.equal(budgetReset.goalId, first.goalId);
	assert.equal(budgetReset.revision, edited.revision);
	assert.equal(budgetReset.status, "active");
	goal.branch.push({ type: "custom", customType: "goal/status", data: { status: "paused", origin: "user", t: 1 } });
	const beforePausedEdit = goal.sent.length;
	await goal.command("edit leave this paused");
	assert.equal((await goal.view()).status, "paused");
	assert.equal(goal.sent.length, beforePausedEdit);

	writeFileSync(join(cwd, "file  name.md"), "ship Δ\n\n");
	await goal.command('file "file  name.md"');
	writeFileSync(join(cwd, "file  name.md"), "changed file");
	rmSync(join(cwd, "file  name.md"));
	const snapshot = await goal.view();
	assert.equal(snapshot.objective, "ship Δ\n\n");
	assert.notEqual(snapshot.goalId, first.goalId);
	assert.equal(snapshot.tokensUsed, 0);
	await goal.beforeStart(sections);
	assert.match(sections.pi_goal_context, /ship Δ/);

	writeFileSync(join(cwd, "empty"), " \n");
	writeFileSync(join(cwd, "too many characters"), "a".repeat(4001));
	writeFileSync(join(cwd, "too many bytes"), Buffer.alloc(16001, 65));
	writeFileSync(join(cwd, "invalid utf8"), Buffer.from([0xc3, 0x28]));
	writeFileSync(join(cwd, "nul"), "abc\0xyz");
	const beforeInvalidFile = goal.branch.length;
	for (const invalid of ["", ".", "empty", "file  name.md", "too many characters", "too many bytes", "invalid utf8", "nul"]) {
		await goal.command(`file ${invalid}`);
		assert.equal(goal.branch.length, beforeInvalidFile);
	}
	await goal.command("never-read.md");
	assert.equal((await goal.view()).objective, "never-read.md");

	const legacy = { type: "custom", customType: "goal/set", data: { objective: "over ceiling", tokenBudget: 5000, t: 1 } };
	const cappedLegacy = setup(goalMode, cwd, [legacy, {
		type: "message", message: { role: "assistant", usage: { input: 900, output: 100 } },
	}]);
	assert.equal((await cappedLegacy.view()).tokenBudget, 1000);
	await cappedLegacy.command("budget 0");
	assert.equal((await cappedLegacy.view()).tokenBudget, 1000);
	assert.equal((await cappedLegacy.view()).status, "budget_limited");
	const uncapped = setup(uncappedGoalMode, cwd, [legacy]);
	assert.equal((await uncapped.view()).tokenBudget, 5000);
	await uncapped.command("budget off");
	assert.equal((await uncapped.view()).tokenBudget, undefined);
} finally {
	rmSync(cwd, { force: true, recursive: true });
}
console.log("test-goal-mode-objective: OK");
