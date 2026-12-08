#!/usr/bin/env node
// Unit tests for subagents mode controls and extension-owned prompt guidance.
// Usage: node tests/test-subagents-mode.mjs

import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import childProcess, { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));

if (!process.env.PI_SUBAGENTS_MODE_TEST_BOOTSTRAPPED) {
	const hook = resolve(__dirname, "lib", "stub-hook-register.mjs");
	const r = spawnSync(
		process.execPath,
		[
			"--experimental-strip-types",
			"--no-warnings=DeprecationWarning",
			"--import",
			pathToFileURL(hook).href,
			"--eval",
			`import(${JSON.stringify(import.meta.url)})`,
		],
		{ stdio: "inherit", env: { ...process.env, PI_SUBAGENTS_MODE_TEST_BOOTSTRAPPED: "1" } },
	);
	process.exit(r.status ?? 1);
}

const EXT_PATH = resolve(__dirname, "..", "agent", "extensions", "subagents.ts");
// session_start sweeps the fleet for settled logs; keep it off the real one.
const isolatedFleet = mkdtempSync(join(tmpdir(), "pi subagents fleet-"));
process.env.PI_FLEET_HOME = isolatedFleet;

let pass = 0, fail = 0;
function ok(label, cond, hint = "") {
	if (cond) { pass++; console.log(`  ✓ ${label}`); }
	else { fail++; console.log(`  ✗ ${label}  ${hint}`); }
}

const mod = await import(`${EXT_PATH}?fresh=1`);
if (typeof mod.default !== "function") {
	console.error("subagents.ts has no default export");
	process.exit(1);
}

const commands = new Map();
const handlers = new Map();
const messages = [];
const tools = [];
const mockPi = {
	on: (event, handler) => {
		if (!handlers.has(event)) handlers.set(event, []);
		handlers.get(event).push(handler);
	},
	registerCommand: (name, command) => commands.set(name, command),
	registerTool: (tool) => tools.push(tool),
	sendMessage: (message) => messages.push(message),
	sendUserMessage: () => {},
};
mod.default(mockPi);

function ctxFor(branch = []) {
	const notifications = [];
	return {
		hasUI: true,
		cwd: process.cwd(),
		model: { provider: "session-provider", id: "session-model" },
		modelRegistry: { getAll: () => [{ provider: "other-provider", id: "specialist" }] },
		sessionManager: {
			getBranch: () => branch,
			getSessionName: () => "test-session",
			getSessionId: () => "session-id",
		},
		ui: { setStatus: () => {}, notify: (message, type) => notifications.push({ message, type }) },
		notifications,
	};
}

async function emit(event, payload, ctx) {
	const results = [];
	for (const h of handlers.get(event) ?? []) results.push(await h(payload, ctx));
	return results;
}

async function modeSection(ctx, prompt = "real user instruction") {
	const event = {
		messageType: "user",
		prompt,
		images: [],
		systemPrompt: "base system prompt",
		systemPromptOptions: { sections: { existing_section: "keep me" } },
	};
	const results = await emit("before_agent_start", event, ctx);
	return { event, results };
}

console.log("=== registration ===");
ok("registers /subagents", commands.has("subagents"));
ok("registers before_agent_start hook", (handlers.get("before_agent_start") ?? []).length > 0);
ok("does not inject synthetic context messages", (handlers.get("context") ?? []).length === 0);
ok("registers subagent_spawn", tools.some((t) => t.name === "subagent_spawn"));

console.log("\n=== default proactive mode and attribution ===");
{
	const ctx = ctxFor([]);
	await emit("session_start", {}, ctx);
	const { event, results } = await modeSection(ctx);
	const text = event.systemPromptOptions.sections.multi_agent_mode;
	ok("default enables proactive delegation", text.includes("Proactive delegation is enabled"), text);
	ok("guidance identifies extension authorship", text.includes("Extension-generated") && text.includes("not authored by the user"), text);
	ok("default does not claim a user request", text.includes("does not mean the user requested delegation"), text);
	ok("default preserves real user preferences", text.includes("must not override the user's actual instructions or stated preferences"), text);
	ok("existing system sections remain intact", event.systemPromptOptions.sections.existing_section === "keep me");
	ok("hook adds no synthetic message", results.every((result) => result === undefined), JSON.stringify(results));
	ok("real user prompt remains unchanged", event.prompt === "real user instruction", event.prompt);
	ok("Codex routing guidance steers coding to gpt-6.2-sol medium/low and keeps Luna off core code", text.includes("gpt-6.2-sol") && text.includes("medium") && text.includes("low") && text.includes("non-code/mechanical") && text.includes("gpt-6.2-astra"), text);
	ok("Anthropic routing guidance covers opus-5-5, sonnet-5-5, haiku-5-5, and fable-5-2", text.includes("claude-opus-5-5") && text.includes("claude-sonnet-5-5") && text.includes("claude-haiku-5-5") && text.includes("claude-fable-5-2"), text);
}

console.log("\n=== deliberate explicit mode changes current session ===");
{
	const ctx = ctxFor([]);
	await commands.get("subagents").handler("mode manual", ctx);
	ok("manual alias persists explicit mode entry", messages.some((m) => m.customType === "subagents/mode" && m.details?.mode === "explicitRequestOnly"), JSON.stringify(messages));
	const { event } = await modeSection(ctx);
	const text = event.systemPromptOptions.sections.multi_agent_mode;
	ok("explicit choice applies on next run", text.includes("Explicit-request-only delegation is enabled"), text);
	ok("explicit choice still requires a user request", text.includes("Do not spawn sub-agents unless the user explicitly asks"), text);
	ok("notifies user", ctx.notifications.some((n) => n.message.includes("explicit-request-only") && n.type === "info"), JSON.stringify(ctx.notifications));
}

console.log("\n=== branch restore preserves latest deliberate choice ===");
{
	const branch = [
		{ type: "custom_message", customType: "subagents/mode", details: { mode: "explicitRequestOnly", t: 1 } },
		{ type: "custom_message", customType: "unrelated", details: { mode: "proactive", t: 2 } },
		{ type: "custom_message", customType: "subagents/mode", details: { mode: "proactive", t: 3 } },
	];
	const ctx = ctxFor(branch);
	await emit("session_tree", {}, ctx);
	const { event } = await modeSection(ctx);
	ok("session_tree restores latest mode entry", event.systemPromptOptions.sections.multi_agent_mode.includes("Proactive delegation is enabled"));
}

console.log("\n=== persisted explicit mode reconstructed on session_start ===");
{
	const branch = [{ type: "custom_message", customType: "subagents/mode", details: { mode: "explicitRequestOnly", t: 1 } }];
	const ctx = ctxFor(branch);
	await emit("session_start", {}, ctx);
	const { event } = await modeSection(ctx);
	ok("session_start restores explicit mode", event.systemPromptOptions.sections.multi_agent_mode.includes("Explicit-request-only delegation is enabled"));
}

console.log("\n=== invalid mode help ===");
{
	const ctx = ctxFor([]);
	await commands.get("subagents").handler("mode banana", ctx);
	ok("invalid mode warns", ctx.notifications.some((n) => n.type === "warning" && n.message.includes("Usage: /subagents mode")), JSON.stringify(ctx.notifications));
}

console.log("\n=== spawn alias normalization ===");
{
	const spawn = tools.find((t) => t.name === "subagent_spawn");
	const normalized = spawn.prepareArguments({
		message: "investigate the parser",
		task_name: "parser-agent",
		agent_type: "explorer",
		reasoning_effort: "high",
		provider: "anthropic",
	});
	ok("message maps to instruction", normalized.instruction === "investigate the parser", JSON.stringify(normalized));
	ok("task_name maps to id", normalized.id === "parser-agent", JSON.stringify(normalized));
	ok("agent_type maps to role", normalized.role === "explorer", JSON.stringify(normalized));
	ok("reasoning_effort maps to thinking", normalized.thinking === "high", JSON.stringify(normalized));
	ok("aliases removed before validation", !("message" in normalized) && !("task_name" in normalized) && !("agent_type" in normalized) && !("reasoning_effort" in normalized), JSON.stringify(normalized));
}

console.log("\n=== real worktree path with spaces and an apostrophe ===");
{
	const repo = mkdtempSync(join(tmpdir(), "pi worktree test-"));
	const envKeys = ["HOME", "USERPROFILE", "PI_FLEET_HOME"];
	const previousEnv = envKeys.map((key) => process.env[key]);
	function git(...args) {
		const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: 10_000 });
		assert.equal(result.status, 0, result.error?.message ?? result.stderr);
		return result.stdout;
	}
	try {
		git("init", "-q");
		git("-c", "user.name=Worktree Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture", "--allow-empty");
		// An isolated home with no guardian makes the child fail before launch;
		// this exercises real Git creation and cleanup without starting a model.
		process.env.HOME = process.env.USERPROFILE = join(repo, "isolated home");
		process.env.PI_FLEET_HOME = join(repo, "fleet state");
		const worktreeModule = await import(`${pathToFileURL(EXT_PATH).href}?worktree=1`);
		const worktreeTools = new Map();
		worktreeModule.default({
			on: () => {},
			registerCommand: () => {},
			registerTool: (tool) => worktreeTools.set(tool.name, tool),
		});
		const ctx = { ...ctxFor(), cwd: repo };
		const worktreeRoot = join(repo, "agent's worktrees");
		const result = await worktreeTools.get("subagent_spawn").execute("spawn", {
			instruction: "This child must not start",
			id: "quoted-path",
			worktree_root: worktreeRoot,
			model: "session-model",
		}, undefined, undefined, ctx);
		assert.ok(!result.isError, result.content[0].text);
		assert.equal(result.details.worktree, join(worktreeRoot, `${result.details.run_id}-quoted-path`));
		const wait = await worktreeTools.get("subagent_wait").execute("wait", {
			agent_ids: ["quoted-path"],
		}, AbortSignal.timeout(10_000), undefined, ctx);
		assert.equal(wait.details.reason, "done", wait.content[0].text);
		const [agent] = wait.details.agents;
		assert.match(agent.errorMessage, /guardian extension not found/);
		assert.equal(agent.worktreeCleanupError, undefined);
		assert.ok(agent.worktreeCleanedAt, "cleanup recorded only after Git removes the worktree");
		assert.equal(existsSync(result.details.worktree), false);
		assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
		ok("creates and cleans a real worktree without shell quoting", true);
	} finally {
		for (const [i, key] of envKeys.entries()) {
			if (previousEnv[i] === undefined) delete process.env[key];
			else process.env[key] = previousEnv[i];
		}
		rmSync(repo, { recursive: true, force: true });
	}
}

console.log("\n=== child runtime limits are opt-in ===");
{
	const home = mkdtempSync(join(tmpdir(), "pi deadline test-"));
	const envKeys = ["HOME", "USERPROFILE", "PI_FLEET_HOME"];
	const previousEnv = envKeys.map((key) => process.env[key]);
	const originalSpawn = childProcess.spawn;
	const children = [];
	try {
		process.env.HOME = process.env.USERPROFILE = home;
		process.env.PI_FLEET_HOME = join(home, "fleet");
		const extensions = join(home, ".pi", "agent", "extensions");
		const rolesDir = join(home, ".pi", "agent", "roles");
		mkdirSync(extensions, { recursive: true });
		mkdirSync(rolesDir, { recursive: true });
		writeFileSync(join(extensions, "guardian.ts"), "");
		writeFileSync(join(rolesDir, "explorer.json"), JSON.stringify({ tools: ["read"], thinking: "low" }));
		writeFileSync(join(rolesDir, "worker.json"), JSON.stringify({ tools: ["read", "edit"], thinking: "medium" }));
		childProcess.spawn = (_command, argv, options) => {
			const child = new EventEmitter();
			child.id = options.env.PI_GUARDIAN_AGENT_ID;
			child.argv = argv;
			child.cwd = options.cwd;
			child.progressPath = options.env.PI_PORTFOLIO_PROGRESS_FILE;
			child.stdout = new EventEmitter();
			child.stdout.setEncoding = () => {};
			child.signals = [];
			child.kill = (signal) => {
				child.signals.push(signal);
				queueMicrotask(() => child.emit("exit", null));
				return true;
			};
			children.push(child);
			return child;
		};
		syncBuiltinESMExports();
		mock.timers.enable({ apis: ["setTimeout"] });
		const deadlineModule = await import(`${pathToFileURL(EXT_PATH).href}?deadline=1`);
		const deadlineTools = new Map();
		const lifecycle = new Map();
		const localCommands = new Map();
		let activeTools = ["subagent_spawn", "subagent_wait"];
		const portfolioEntries = [];
		const wakeMessages = [];
		let idle = true;
		let pendingMessages = false;
		const mockApi = {
			on: (event, handler) => lifecycle.set(event, handler),
			registerCommand: (name, command) => localCommands.set(name, command),
			registerTool: (tool) => deadlineTools.set(tool.name, tool),
			getActiveTools: () => activeTools,
			setActiveTools: (tools) => { activeTools = tools; },
			appendEntry: (customType, data) => portfolioEntries.push({ type: "custom", customType, data }),
			sendMessage: (message, options) => wakeMessages.push({ message, options }),
		};
		deadlineModule.default(mockApi);
		let stale = false;
		const ctx = { ...ctxFor(), cwd: home, isIdle: () => idle, hasPendingMessages: () => pendingMessages, get hasUI() {
			assert.ok(!stale, "old context accessed after reload");
			return true;
		} };
		const execute = (name, args) => deadlineTools.get(name).execute(name, args, undefined, undefined, ctx);
		const submit = async (id, opts = {}) => {
			const result = await execute("subagent_spawn", { id, instruction: "Test only", model: "session-model", ...opts });
			assert.ok(!result.isError, result.content[0].text);
			return result;
		};
		const start = async (id, opts) => {
			await submit(id, opts);
			return children.at(-1);
		};

		for (const model of [undefined, "  "]) {
			const invalid = await execute("subagent_spawn", { id: "missing-choice", instruction: "Test only", model });
			assert.equal(invalid.isError, true);
			assert.match(invalid.content[0].text, /Choose a model explicitly/);
		}
		const conflicting = await execute("subagent_spawn", { instruction: "Test only", model: "session-model", extra_args: ["--model", "different-model"] });
		assert.equal(conflicting.isError, true);
		assert.match(conflicting.content[0].text, /not extra_args/);
		writeFileSync(join(home, "no-model.json"), JSON.stringify({ agents: [{ model: "session-model", brief: "unused.md" }, { brief: "unused.md" }] }));
		await localCommands.get("subagents").handler("fire no-model.json", ctx);
		assert.match(ctx.notifications.at(-1).message, /Each manifest agent must specify a model/);
		rmSync(join(home, "no-model.json"));
		assert.equal(children.length, 0);
		const unlimited = await start("unlimited");
		assert.ok(unlimited, "child launched");
		assert.equal(unlimited.argv[unlimited.argv.indexOf("--provider") + 1], "session-provider");
		assert.equal(unlimited.argv[unlimited.argv.indexOf("--model") + 1], "session-model");
		mock.timers.tick(30 * 60 * 1000);
		assert.deepEqual(unlimited.signals, [], "no kill at the former default deadline");
		const shortWait = execute("subagent_wait", { agent_ids: [], timeout_ms: 10 });
		mock.timers.tick(10);
		assert.equal((await shortWait).details.reason, "timeout");
		assert.deepEqual(unlimited.signals, [], "a wait timeout must not kill the child");
		unlimited.emit("exit", 0);
		const completed = await execute("subagent_wait", { agent_ids: ["unlimited"] });
		assert.equal(completed.details.agents[0].status, "done");

		const limited = await start("limited", { timeout_ms: 1000, provider: "different-provider", model: "different-model" });
		assert.equal(limited.argv[limited.argv.indexOf("--provider") + 1], "different-provider");
		assert.equal(limited.argv[limited.argv.indexOf("--model") + 1], "different-model");
		mock.timers.tick(999);
		assert.deepEqual(limited.signals, []);
		mock.timers.tick(1);
		const expired = await execute("subagent_wait", { agent_ids: ["limited"] });
		assert.deepEqual(limited.signals, ["SIGTERM"]);
		assert.equal(expired.details.agents[0].status, "error");
		assert.equal(expired.details.agents[0].stopReason, "timeout");
		ok("no implicit deadline; explicit deadline terminates the child", true);

		console.log("\n=== resizing child capacity ===");
		const setCap = (cap) => localCommands.get("subagents").handler(`cap ${cap}`, ctx);
		const offset = children.length;
		const launched = () => children.slice(offset).map((child) => child.id);
		const commitDelivery = (child, path) => {
			const file = join(child.cwd, path);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, "fixture delivery\n");
			for (const args of [["add", "--", path], ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture delivery"]]) {
				const result = spawnSync("git", args, { cwd: child.cwd, encoding: "utf8", timeout: 10_000 });
				assert.equal(result.status, 0, result.stderr);
			}
		};
		const finish = async (id) => {
			const child = children.find((candidate) => candidate.id === id);
			if (child.progressPath && id.endsWith("-source")) commitDelivery(child, "source.txt");
			child.emit("exit", 0);
			const wait = await execute("subagent_wait", { agent_ids: [id] });
			assert.equal(wait.details.agents[0].status, "done");
			await new Promise(setImmediate); // Let admitted children reach the spawn mock.
		};

		await setCap(2);
		for (const id of ["cap-a", "cap-b", "cap-c", "cap-d", "cap-e"]) await submit(id);
		assert.deepEqual(launched(), ["cap-a", "cap-b"], "idle shrink must replace the default cap");
		ok("idle shrink limits new admissions", true);

		const growth = setCap(4);
		const newcomer = await submit("cap-f"); // Arrives before the woken children can resume.
		await growth;
		assert.equal(newcomer.details.status, "queued", "leases for woken children are already reserved");
		assert.deepEqual(launched(), ["cap-a", "cap-b", "cap-c", "cap-d"], "grow admits only the oldest waiters without any release");
		ok("grow immediately admits queued children in FIFO order", true);

		await setCap(1);
		for (const child of children.slice(offset)) assert.deepEqual(child.signals, [], "shrink never interrupts active leases");
		for (const id of ["cap-a", "cap-b", "cap-c"]) {
			await finish(id);
			assert.deepEqual(launched(), ["cap-a", "cap-b", "cap-c", "cap-d"], "must not admit children while at or above the reduced cap");
		}
		await finish("cap-d");
		assert.deepEqual(launched(), ["cap-a", "cap-b", "cap-c", "cap-d", "cap-e"]);
		await finish("cap-e");
		assert.deepEqual(launched(), ["cap-a", "cap-b", "cap-c", "cap-d", "cap-e", "cap-f"]);
		await finish("cap-f");
		ok("busy shrink preserves leases and resumes FIFO below the new cap", true);

		await setCap(2);
		const first = await start("rolling-first");
		const second = await start("rolling-second");
		const next = execute("subagent_wait", { agent_ids: [first.id, second.id], wait_for: "any" });
		second.emit("exit", 0);
		assert.deepEqual((await next).details.agents.map((agent) => agent.status), ["streaming", "done"]);
		await finish(first.id);
		await setCap(1);
		ok("rolling wait returns on the first settled worker, not a wave barrier", true);

		console.log("\n=== opt-in portfolio launches and reconciles work ===");
		const portfolioCommand = (input) => localCommands.get("portfolio").handler(input, ctx);
		const plan = { revision: 1, capacity: 1, acceptance: "accept.mjs", components: [{ id: "product" }], items: [
			{ id: "source", component: "product", writes: ["source.txt"], needs: [], assignment: { deliverable: "Create source.txt", fixed: ["Only write source.txt"], provisional: [], acceptance: ["Commit source.txt"] } },
			{ id: "integrate", component: "product", writes: [], needs: ["source"], assignment: { deliverable: "Inspect the fixture", fixed: [], provisional: [], acceptance: ["Report the result without edits"] } },
		] };
		writeFileSync(join(home, "my design.json"), JSON.stringify(plan));
		const wave = (id) => execute("portfolio_dispatch", { revision: 1, item_ids: [id], model_overrides: [{ id, model: "session-model" }] });
		assert.equal(deadlineTools.get("portfolio_dispatch").defaultActive, false);
		const legacyPlan = structuredClone(plan);
		delete legacyPlan.items[0].assignment;
		writeFileSync(join(home, "legacy design.json"), JSON.stringify(legacyPlan));
		await portfolioCommand("start legacy design.json");
		await assert.rejects(wave("source"), /Missing pinned assignment/);
		await portfolioCommand("abandon"); // Would fail if the rejected wave held a lease.
		assert.match(ctx.notifications.at(-1).message, /abandoned without verification/);
		rmSync(join(home, "legacy design.json"));
		await portfolioCommand("start my design.json");
		assert.ok(activeTools.includes("portfolio_dispatch"));
		await assert.rejects(wave("integrate"), /Unverified prerequisite: source/);
		assert.ok((await execute("subagent_spawn", { id: "bypass", instruction: "Test only" })).isError);
		await portfolioCommand("close");
		assert.match(ctx.notifications.at(-1).message, /Unverified item/);
		const failed = await wave("source");
		assert.match(failed.details.results[0].error, /git rev-parse/);
		await portfolioCommand("status");
		assert.match(ctx.notifications.at(-1).message, /source \(product\): blocked/);
		await portfolioCommand("abandon");
		assert.ok(!activeTools.includes("portfolio_dispatch"));

		const git = (...args) => {
			const result = spawnSync("git", args, { cwd: home, encoding: "utf8", timeout: 10_000 });
			assert.equal(result.status, 0, result.stderr);
		};
		git("init", "-q");
		writeFileSync(join(home, ".gitignore"), "/fleet/\n/.pi/\n");
		writeFileSync(join(home, "accept.mjs"), "console.log('fixture passes');\n");
		git("add", ".gitignore", "accept.mjs", "my design.json");
		const commit = (name) => git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", name, "--allow-empty");
		commit("fixture");
		await portfolioCommand("start my design.json");
		pendingMessages = true;
		await portfolioCommand("advance 2");
		assert.equal(wakeMessages.length, 0, "pending user input takes precedence");
		pendingMessages = false;
		await lifecycle.get("agent_settled")({ aborted: false }, ctx);
		assert.equal(wakeMessages.length, 1);
		assert.equal(wakeMessages[0].message.customType, "portfolio/continue");
		assert.deepEqual(wakeMessages[0].options, { triggerTurn: true, deliverAs: "followUp" });
		await lifecycle.get("agent_settled")({ aborted: false }, ctx);
		assert.equal(wakeMessages.length, 1, "unchanged frontier must not loop");
		for (const item of ["source", "integrate"]) {
			const result = await wave(item);
			const agent = result.details.results[0].agent;
			assert.ok(agent, JSON.stringify(result.details));
			const child = children.find((candidate) => candidate.id === agent);
			assert.match(child.argv.at(-1), /Deliverable: /);
			assert.match(child.argv.at(-1), /Pinned Git base: [a-f0-9]{40,64}/);
			await portfolioCommand(`verify ${item} premature`);
			assert.match(ctx.notifications.at(-1).message, /Invalid milestone/);
			await finish(agent);
			if (item === "source") {
				assert.equal(wakeMessages.length, 2, "late worker settlement must wake an idle parent");
				assert.ok(wakeMessages[1].message.content.includes(agent));
			}
			await portfolioCommand(`verify ${item} local fixture passed`);
			assert.match(ctx.notifications.at(-1).message, new RegExp(`${item} \\(product\\): verified`));
		}
		assert.equal(wakeMessages.length, 2, "new progress cannot exceed the armed budget");
		await portfolioCommand("advance 2");
		assert.equal(wakeMessages.length, 2, "no new work means no wake");
		await lifecycle.get("agent_settled")({ aborted: true }, ctx);
		await portfolioCommand("status");
		assert.match(ctx.notifications.at(-1).message, /Continuation: off/);
		await portfolioCommand("close");
		assert.match(ctx.notifications.at(-1).message, /Run \/portfolio accept/);
		await portfolioCommand("accept");
		assert.match(ctx.notifications.at(-1).message, /Acceptance passed/);
		await lifecycle.get("session_shutdown")({ reason: "reload" }, ctx);
		deadlineModule.default(mockApi);
		const reloadContext = { ...ctx, sessionManager: { ...ctx.sessionManager, getBranch: () => portfolioEntries } };
		await lifecycle.get("session_start")({ reason: "reload" }, reloadContext);
		await portfolioCommand("status");
		assert.match(ctx.notifications.at(-1).message, /Acceptance recorded at/);
		commit("different snapshot");
		await portfolioCommand("close");
		assert.match(ctx.notifications.at(-1).message, /Acceptance is stale/);
		await portfolioCommand("accept");
		assert.match(ctx.notifications.at(-1).message, /Acceptance passed/);
		await portfolioCommand("close");
		assert.match(ctx.notifications.at(-1).message, /verified and closed/);
		assert.ok(!activeTools.includes("portfolio_dispatch"));
		ok("launch failure blocks only its lease; actual worktrees collect and require explicit verification", true);
		ok("bounded continuation yields to input, wakes for real progress, and honors interruption", true);

		await portfolioCommand("start my design.json");
		const cancellable = (await wave("source")).details.results[0].agent;
		assert.ok(cancellable);
		await execute("subagent_close", { agent_ids: [cancellable] });
		const cancelled = await execute("subagent_wait", { agent_ids: [cancellable] });
		assert.equal(cancelled.details.agents[0].status, "aborted");
		await portfolioCommand("status");
		assert.match(ctx.notifications.at(-1).message, /source \(product\): blocked/);
		const revision2 = { ...plan, revision: 2 };
		writeFileSync(join(home, "revision two.json"), JSON.stringify(revision2));
		await portfolioCommand("revise revision two.json --changed source");
		assert.match(ctx.notifications.at(-1).message, /revision 2 open/);
		assert.match(ctx.notifications.at(-1).message, /source \(product\): ready/);
		await assert.rejects(wave("source"), /Stale design revision/);
		await portfolioCommand("abandon");
		ok("cancelled workers stay blocked until an explicit retry or revised design", true);

		await setCap(2);
		const multiPlan = { ...plan, capacity: 2, items: [
			...plan.items,
			{ ...plan.items[0], id: "peer", writes: ["peer.txt"] },
			{ ...plan.items[0], id: "overlap" },
		] };
		writeFileSync(join(home, "multi design.json"), JSON.stringify(multiPlan));
		await portfolioCommand("start multi design.json");
		const select = (item_ids, model_overrides) => execute("portfolio_dispatch", { revision: 1, item_ids, model_overrides });
		await assert.rejects(select(["source", "peer"], [{ id: "source", model: "worker-model" }]), /Choose a model explicitly for portfolio item peer/);
		await assert.rejects(select(["source"], [{ id: "peer", model: "worker-model" }]), /outside the wave/);
		await assert.rejects(select(["source"], [{ id: "source", model: "one" }, { id: "source", model: "two" }]), /Duplicate model override/);
		await assert.rejects(select(["source"], [{ id: "source", model: " " }]), /Blank model override/);
		const a = (await select(["source"], [{ id: "source", model: "worker-model" }])).details.results[0].agent;
		const reporting = children.find((candidate) => candidate.id === a);
		assert.equal(reporting.argv[reporting.argv.indexOf("--provider") + 1], "session-provider");
		assert.equal(reporting.argv[reporting.argv.indexOf("--model") + 1], "worker-model");
		assert.match(reporting.argv.at(-1), /Deliverable: Create source\.txt/);
		writeFileSync(reporting.progressPath, JSON.stringify({ state: "blocked", message: "fixture probe failed" }));
		await portfolioCommand("status");
		assert.match(ctx.notifications.at(-1).message, /source .*active.*worker reports blocked: fixture probe failed/);
		await assert.rejects(wave("overlap"), /Conflicting write claim/);
		await assert.rejects(wave("integrate"), /Unverified prerequisite: source/);
		const b = (await select(["peer"], [{ id: "peer", model: "other-provider/specialist" }])).details.results[0].agent;
		const peer = children.find((candidate) => candidate.id === b);
		assert.equal(peer.argv[peer.argv.indexOf("--provider") + 1], "other-provider");
		assert.equal(peer.argv[peer.argv.indexOf("--model") + 1], "specialist");
		commitDelivery(peer, "peer.txt");
		await finish(b);
		await portfolioCommand("verify peer fixture confirmed");
		assert.match(ctx.notifications.at(-1).message, /peer \(product\): verified/);
		commitDelivery(reporting, "off-scope.txt");
		reporting.emit("exit", 0);
		const rejected = await execute("subagent_wait", { agent_ids: [a] });
		assert.equal(rejected.details.agents[0].status, "error");
		assert.match(rejected.details.agents[0].errorMessage, /off-scope\.txt/);
		assert.equal(rejected.details.agents[0].deliveredCommit, undefined);
		await portfolioCommand("verify source invalid delivery");
		assert.match(ctx.notifications.at(-1).message, /Invalid milestone/);
		await portfolioCommand("abandon");
		ok("live blocker retains claims, unrelated lane verifies, and off-scope commit cannot be collected", true);

		console.log("\n=== reload with running and queued children ===");
		await setCap(16);
		const running = Array.from({ length: 16 }, (_, i) => `reloading-${i}`);
		for (const id of running) await start(id);
		const childCount = children.length;
		const queued = await execute("subagent_spawn", { id: "queued", instruction: "Must not launch after reload", model: "session-model" });
		assert.equal(queued.details.status, "queued");
		const settled = execute("subagent_wait", { agent_ids: [...running, "queued"] });
		const shutdown = lifecycle.get("session_shutdown")({ reason: "reload" }, ctx);
		stale = true;
		await shutdown;
		const stopped = await settled;
		for (const child of children.slice(-running.length)) assert.deepEqual(child.signals, ["SIGTERM"]);
		assert.deepEqual(stopped.details.agents.map((agent) => agent.status), Array(running.length + 1).fill("aborted"));
		assert.equal(children.length, childCount, "queued child must not start after shutdown");
		ok("running child can exit after reload and queued child never launches", true);

		stale = false;
		deadlineModule.default(mockApi);
		await portfolioCommand("start my design.json");
		const reported = (await wave("source")).details.results[0].agent;
		assert.ok(reported);
		const reportingChild = children.findLast((child) => child.id === reported);
		reportingChild.stdout.emit("data", JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: [] }] }) + "\n");
		await portfolioCommand("status");
		assert.match(ctx.notifications.at(-1).message, /active.*done/);
		const pendingWait = execute("subagent_wait", { agent_ids: [reported] });
		const interrupted = lifecycle.get("session_shutdown")({ reason: "reload" }, ctx);
		stale = true;
		await interrupted;
		assert.deepEqual(reportingChild.signals, ["SIGTERM"], "agent_end is not process exit");
		assert.equal((await pendingWait).details.agents[0].status, "aborted");
		assert.ok(!activeTools.includes("portfolio_dispatch"));
		assert.equal(portfolioEntries.at(-1).customType, "portfolio/interrupted");
		assert.deepEqual(portfolioEntries.at(-1).data.unverified, ["source", "integrate"]);
		assert.deepEqual(portfolioEntries.at(-1).data.agents, [[reported, "source"]]);
		stale = false;
		deadlineModule.default(mockApi);
		const countBeforeRestore = children.length;
		await lifecycle.get("session_start")({ reason: "reload" }, { ...ctx, sessionManager: { ...ctx.sessionManager, getBranch: () => portfolioEntries } });
		await portfolioCommand("status");
		assert.match(ctx.notifications.at(-1).message, /source \(product\): blocked/);
		assert.equal(children.length, countBeforeRestore, "reload must not launch workers");
		assert.ok(activeTools.includes("portfolio_dispatch"));
		await portfolioCommand("retry source reconciled");
		assert.match(ctx.notifications.at(-1).message, /source \(product\): ready/);
		const resumed = (await wave("source")).details.results[0].agent;
		assert.ok(resumed);
		assert.notEqual(resumed, reported);
		await finish(resumed);
		await portfolioCommand("abandon");
		ok("reload restores the graph without old processes, and explicit retry uses a new lease", true);

		console.log("\n=== role thinking defaults, portfolio thinking overrides, and telemetry ===");
		const thinkingArg = (argv) => {
			const idx = argv.indexOf("--thinking");
			return idx >= 0 ? argv[idx + 1] : undefined;
		};
		await execute("subagent_spawn", { id: "role-exp", role: "explorer", model: "gpt-6.2-sol", instruction: "Inspect" });
		await execute("subagent_spawn", { id: "role-wrk", role: "worker", model: "gpt-6.2-sol", instruction: "Edit" });
		await execute("subagent_spawn", { id: "role-ovr", role: "worker", model: "gpt-6.2-sol", thinking: "low", instruction: "Routine" });
		await execute("subagent_spawn", { id: "max-lvl", model: "gpt-6.2-sol", thinking: "max", instruction: "Deep" });
		const expChild = children.findLast((c) => c.id === "role-exp");
		const wrkChild = children.findLast((c) => c.id === "role-wrk");
		const ovrChild = children.findLast((c) => c.id === "role-ovr");
		const maxChild = children.findLast((c) => c.id === "max-lvl");
		assert.equal(thinkingArg(expChild.argv), "low", "explorer role defaults to low thinking");
		assert.equal(thinkingArg(wrkChild.argv), "medium", "worker role defaults to medium thinking");
		assert.equal(thinkingArg(ovrChild.argv), "low", "explicit thinking overrides role default");
		assert.equal(thinkingArg(maxChild.argv), "max", "max thinking level passes through");

		// Simulate turns, tool calls, and cost on ovrChild and verify wait/list summaries.
		ovrChild.stdout.emit("data", JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { cost: { total: 0.1234 } } } }) + "\n");
		ovrChild.stdout.emit("data", JSON.stringify({ type: "tool_execution_end", toolCallId: "t1" }) + "\n");
		ovrChild.stdout.emit("data", JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { cost: { total: 0.1256 } } } }) + "\n");
		const listed = await execute("subagent_list", {});
		assert.match(listed.content[0].text, /gpt-6\.2-sol:low \d+s 2t\/1tools \$0\.2490/, listed.content[0].text);
		for (const id of ["role-exp", "role-wrk", "role-ovr", "max-lvl"]) {
			const c = children.findLast((cand) => cand.id === id);
			c.stdout.emit("data", JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] }] }) + "\n");
			c.emit("exit", 0);
		}
		const waited = await execute("subagent_wait", { agent_ids: ["role-ovr"] });
		assert.match(waited.content[0].text, /gpt-6\.2-sol:low \d+s 2t\/1tools \$0\.2490/, waited.content[0].text);
		assert.equal(waited.details.agents[0].model, "gpt-6.2-sol");
		assert.equal(waited.details.agents[0].thinking, "low");
		assert.equal(waited.details.agents[0].turns, 2);
		assert.equal(waited.details.agents[0].toolCalls, 1);
		assert.ok(Math.abs(waited.details.agents[0].costUsd - 0.249) < 1e-9);

		// Portfolio wave: explicit thinking override on worker, role default on explorer.
		await portfolioCommand("start my design.json");
		const pSource = await execute("portfolio_dispatch", {
			revision: 1,
			item_ids: ["source"],
			model_overrides: [{ id: "source", model: "gpt-6.2-sol", thinking: "low" }],
		});
		const pSourceId = pSource.details.results[0].agent;
		assert.equal(thinkingArg(children.findLast((c) => c.id === pSourceId).argv), "low", "portfolio thinking override reaches child argv");
		await finish(pSourceId);
		await portfolioCommand("verify source ok");
		const pInt = await execute("portfolio_dispatch", {
			revision: 1,
			item_ids: ["integrate"],
			model_overrides: [{ id: "integrate", model: "gpt-6.2-sol" }],
		});
		const pIntId = pInt.details.results[0].agent;
		assert.equal(thinkingArg(children.findLast((c) => c.id === pIntId).argv), "low", "portfolio read-only item inherits explorer low thinking");
		await finish(pIntId);
		await portfolioCommand("abandon");
		ok("role thinking defaults, portfolio thinking overrides, and wait/list telemetry work end-to-end", true);

		console.log("\n=== live runaway kill switches (max_turns, budget_usd, max_error_streak) and /subagents route ===");
		// max_turns: kills child immediately when turn 2 requests toolUse
		const mtChild = await start("cap-turns", { max_turns: 2 });
		mtChild.stdout.emit("data", JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { cost: { total: 0.01 } } } }) + "\n");
		assert.equal(mtChild.signals.length, 0);
		mtChild.stdout.emit("data", JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { cost: { total: 0.01 } } } }) + "\n");
		assert.deepEqual(mtChild.signals, ["SIGTERM"]);
		const mtWait = await execute("subagent_wait", { agent_ids: ["cap-turns"] });
		assert.equal(mtWait.details.agents[0].status, "error");
		assert.equal(mtWait.details.agents[0].stopReason, "turn_limit");

		// budget_usd: kills child immediately when live spend reaches budget_usd
		const budChild = await start("cap-budget", { budget_usd: 0.025 });
		budChild.stdout.emit("data", JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { cost: { total: 0.015 } } } }) + "\n");
		assert.equal(budChild.signals.length, 0);
		budChild.stdout.emit("data", JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { cost: { total: 0.015 } } } }) + "\n");
		assert.deepEqual(budChild.signals, ["SIGTERM"]);
		const budWait = await execute("subagent_wait", { agent_ids: ["cap-budget"] });
		assert.equal(budWait.details.agents[0].status, "error");
		assert.equal(budWait.details.agents[0].stopReason, "budget_exceeded");

		// max_error_streak: kills child after N consecutive tool errors (and resets on success)
		const errChild = await start("cap-streak", { max_error_streak: 2 });
		errChild.stdout.emit("data", JSON.stringify({ type: "tool_execution_end", isError: true }) + "\n");
		errChild.stdout.emit("data", JSON.stringify({ type: "tool_execution_end", isError: false }) + "\n");
		errChild.stdout.emit("data", JSON.stringify({ type: "tool_execution_end", isError: true }) + "\n");
		assert.equal(errChild.signals.length, 0);
		errChild.stdout.emit("data", JSON.stringify({ type: "tool_execution_end", isError: true }) + "\n");
		assert.deepEqual(errChild.signals, ["SIGTERM"]);
		const errWait = await execute("subagent_wait", { agent_ids: ["cap-streak"] });
		assert.equal(errWait.details.agents[0].status, "error");
		assert.equal(errWait.details.agents[0].stopReason, "stalled");

		// /subagents route previews router decision in TUI notify
		await localCommands.get("subagents").handler("route --role worker --verify-cmd npm_test Fix src/parser.ts", ctx);
		assert.match(ctx.notifications.at(-1).message, /Decision:/);
		ok("live runaway kill switches and /subagents route work in subagents extension", true);
	} finally {
		mock.timers.reset();
		childProcess.spawn = originalSpawn;
		syncBuiltinESMExports();
		for (const [i, key] of envKeys.entries()) {
			if (previousEnv[i] === undefined) delete process.env[key];
			else process.env[key] = previousEnv[i];
		}
		rmSync(home, { recursive: true, force: true });
	}
}

rmSync(isolatedFleet, { recursive: true, force: true });
console.log(`\n=== summary: ${pass} passed, ${fail} failed ===`);
process.exit(fail === 0 ? 0 : 1);
