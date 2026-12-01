#!/usr/bin/env node
// Unit tests for subagents mode controls and extension-owned prompt guidance.
// Usage: node tests/test-subagents-mode.mjs

import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";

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

console.log(`\n=== summary: ${pass} passed, ${fail} failed ===`);
process.exit(fail === 0 ? 0 : 1);
