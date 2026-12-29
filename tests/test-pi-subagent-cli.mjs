#!/usr/bin/env node
// End-to-end tests for `pi subagent` CLI (`--help`, `models`, `run`) and
// `pi --list-models` / `pi --help` model-routing stderr hints.

import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, "..");
const root = mkdtempSync(join(tmpdir(), "pi-subagent-cli-test-"));

function runGit(cwd, ...args) {
	const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
	assert.equal(r.status, 0, r.stderr || r.stdout);
	return r.stdout;
}

try {
	const binDir = join(root, "bin");
	const realDir = join(root, "real");
	const agentDir = join(root, "agent");
	const fleetDir = join(root, "fleet");
	const repoDir = join(root, "workrepo");
	mkdirSync(binDir, { recursive: true });
	mkdirSync(realDir, { recursive: true });
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	mkdirSync(join(agentDir, "roles"), { recursive: true });
	mkdirSync(repoDir, { recursive: true });

	for (const name of [
		"pi-wrapper.cjs",
		"pi-wrapper-policy.cjs",
		"pi-subagent.cjs",
		"pi-subagent-policy.cjs",
		"pi-bus-client.cjs",
		"pi-remote-ssh.cjs",
		"pi-router.cjs",
		"pi-router-policy.cjs",
		"pi-router-features.cjs",
		"pi",
	]) {
		cpSync(resolve(repoRoot, "bin", name), join(binDir, name));
	}
	if (process.platform !== "win32") chmodSync(join(binDir, "pi"), 0o755);
	writeFileSync(join(binDir, "anthropic-prompt.ts"), "export {};\n");
	cpSync(resolve(repoRoot, "agent", "model-routing.json"), join(agentDir, "model-routing.json"));
	cpSync(resolve(repoRoot, "agent", "roles", "explorer.json"), join(agentDir, "roles", "explorer.json"));
	cpSync(resolve(repoRoot, "agent", "roles", "worker.json"), join(agentDir, "roles", "worker.json"));
	cpSync(resolve(repoRoot, "agent", "roles", "awaiter.json"), join(agentDir, "roles", "awaiter.json"));
	writeFileSync(join(agentDir, "extensions", "guardian.ts"), "export default function() {}\n");
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt-6.2-sol" }));
	writeFileSync(
		join(agentDir, "models-store.json"),
		JSON.stringify({
			"openai-codex": {
				models: [
					{ id: "gpt-6.2-sol", contextWindow: 500000, cost: { input: 2, output: 10, cacheRead: 0.1 } },
					{ id: "gpt-6-luna", contextWindow: 272000, cost: { input: 0.1, output: 0.5, cacheRead: 0.01 } },
				],
			},
			anthropic: {
				models: [
					{ id: "claude-opus-5-5", contextWindow: 1000000, cost: { input: 4, output: 20, cacheRead: 0.2 } },
					{ id: "claude-sonnet-5-5", contextWindow: 1000000, cost: { input: 2, output: 10, cacheRead: 0.1 } },
				],
			},
		}),
	);

	// Mock real Pi launcher: responds to --list-models, --help, and -p --mode json
	const realShim = join(realDir, process.platform === "win32" ? "pi.cmd" : "pi");
	writeFileSync(realShim, process.platform === "win32" ? "@exit /b 99\r\n" : "#!/bin/sh\nexit 99\n");
	if (process.platform !== "win32") chmodSync(realShim, 0o755);
	writeFileSync(
		join(realDir, "pi-launcher.js"),
		[
			"const fs = require('node:fs');",
			"const { spawn } = require('node:child_process');",
			"const args = process.argv.slice(2);",
			"if (args.includes('--list-models')) {",
			"  process.stdout.write('provider  model\\nopenai-codex  gpt-6.2-sol\\n');",
			"  process.exit(0);",
			"}",
			"if (args.includes('--help') || args.includes('-h')) {",
			"  process.stdout.write('pi - mock help\\n');",
			"  process.exit(0);",
			"}",
			"if (args.some((a) => a.includes('SPAWN_GRANDCHILD_HANG'))) {",
			"  const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });",
			"  if (process.env.TEST_GRANDCHILD_PID_FILE && grand.pid) {",
			"    fs.writeFileSync(process.env.TEST_GRANDCHILD_PID_FILE, String(grand.pid));",
			"  }",
			"  setTimeout(() => {}, 30000);",
			"  return;",
			"}",
			"if (args.some((a) => a.includes('MAKE_DIRTY'))) {",
			"  fs.writeFileSync('dirty.txt', 'uncommitted\\n');",
			"}",
			"if (args.some((a) => a.includes('WS_DROP_ONCE'))) {",
			"  const sIdx = args.indexOf('--session');",
			"  const sessPath = sIdx >= 0 ? args[sIdx + 1] : '';",
			"  fs.writeFileSync('preserved-edit.txt', 'kept-across-ws-retry\\n');",
			"  if (sessPath) fs.writeFileSync(sessPath, JSON.stringify({ type: 'session', ok: true }) + '\\n');",
			"  process.stdout.write(JSON.stringify({ type: 'tool_execution_start', toolName: 'edit', args: { path: 'preserved-edit.txt' } }) + '\\n');",
			"  process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'WebSocket closed 1006', usage: { cost: { total: 0.01 } }, content: [] } }) + '\\n');",
			"  process.exit(1);",
			"}",
			"if (args.some((a) => a.includes('Continue from where the connection dropped'))) {",
			"  const preserved = fs.existsSync('preserved-edit.txt') ? fs.readFileSync('preserved-edit.txt', 'utf8').trim() : 'MISSING';",
			"  process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', usage: { cost: { total: 0.01 } }, content: [{ type: 'text', text: JSON.stringify({ retried: true, preserved }) }] } }) + '\\n');",
			"  process.exit(0);",
			"}",
			"const payload = {",
			"  argv: args,",
			"  cwd: process.cwd(),",
			"  role: process.env.PI_GUARDIAN_ROLE || null,",
			"  runId: process.env.PI_GUARDIAN_RUN_ID || null,",
			"  maxTurns: process.env.PI_GUARDIAN_MAX_TURNS || null,",
			"  allowWrite: process.env.PI_GUARDIAN_ALLOW_WRITE ? JSON.parse(process.env.PI_GUARDIAN_ALLOW_WRITE) : null,",
			"};",
			"process.stdout.write(JSON.stringify({ type: 'tool_execution_start', toolName: 'edit', args: { path: 'src/body.rs' } }) + '\\n');",
			"process.stdout.write(JSON.stringify({ type: 'tool_execution_end', toolName: 'edit', isError: false, durationMs: 12 }) + '\\n');",
			"process.stdout.write(JSON.stringify({",
			"  type: 'message_end',",
			"  message: {",
			"    role: 'assistant',",
			"    stopReason: 'stop',",
			"    usage: { cost: { total: 0.0425 } },",
			"    content: [{ type: 'text', text: JSON.stringify(payload) }],",
			"  },",
			"}) + '\\n');",
		].join("\n"),
	);

	const wrapper = join(binDir, "pi-wrapper.cjs");
	function runWrapper(args, opts = {}) {
		const env = {
			...process.env,
			PATH: realDir + delimiter + (process.env.PATH ?? ""),
			PI_CODING_AGENT_DIR: agentDir,
			PI_FLEET_HOME: fleetDir,
			PI_NO_SPOOF: "1",
			...(opts.env || {}),
		};
		delete env.PI_REAL;
		delete env.PI_MODEL_ROUTING_FILE;
		return spawnSync(process.execPath, [wrapper, ...args], {
			cwd: opts.cwd || root,
			encoding: "utf8",
			input: opts.input,
			env,
			windowsHide: true,
		});
	}

	// 1. `pi subagent --help` lists Codex + Anthropic routing and roles
	{
		const r = runWrapper(["subagent", "--help"]);
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /pi subagent run/);
		assert.match(r.stdout, /gpt-6\.2-sol:medium/);
		assert.match(r.stdout, /claude-opus-5-5:medium/);
		assert.match(r.stdout, /explorer/);
	}

	// 2. `pi subagent models` (table, filtered, JSON)
	{
		const r = runWrapper(["subagent", "models"]);
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /gpt-6\.2-sol/);
		assert.match(r.stdout, /core:medium/);
		assert.match(r.stdout, /claude-opus-5-5/);

		const filtered = runWrapper(["subagent", "models", "anthropic"]);
		assert.equal(filtered.status, 0, filtered.stderr);
		assert.match(filtered.stdout, /claude-opus-5-5/);
		assert.doesNotMatch(filtered.stdout, /gpt-6\.2-sol/);

		const asJson = runWrapper(["subagent", "models", "--json"]);
		assert.equal(asJson.status, 0, asJson.stderr);
		const parsed = JSON.parse(asJson.stdout);
		assert.ok(parsed.routing.providers["openai-codex"]);
		assert.ok(parsed.routing.providers.anthropic);
	}

	// 3. `pi subagent run` — role default thinking, guardian isolation, JSON output + default live stderr progress
	{
		const r = runWrapper([
			"subagent", "run",
			"--role", "explorer",
			"--model", "gpt-6.2-sol",
			"--id", "w3",
			"--max-turns", "25",
			"--allow-write", "src/body.rs",
			"--allow-write", "tests/",
			"--json",
			"Inspect callers of foo",
		]);
		assert.equal(r.status, 0, r.stderr);
		const out = JSON.parse(r.stdout);
		assert.equal(out.status, "done");
		assert.equal(out.provider, "openai-codex");
		assert.equal(out.model, "gpt-6.2-sol");
		assert.equal(out.thinking, "low");
		assert.equal(out.role, "explorer");
		assert.equal(out.turns, 1);
		assert.equal(out.tool_calls, 1);
		assert.equal(out.cost_usd, 0.0425);
		// Live progress emitted on stderr by default even under --json (stdout stays pure JSON)
		assert.match(r.stderr, /\[pi subagent w3\] start model=openai-codex\/gpt-6\.2-sol:low/);
		assert.match(r.stderr, /\[pi subagent w3\] tool #1 edit src\/body\.rs/);
		assert.match(r.stderr, /\[pi subagent w3\] turn 1\/25 tools=1 cost=\$0\.0425/);
		assert.match(r.stderr, /\[pi subagent w3\] done status=done turns=1 tools=1/);
		const inner = JSON.parse(out.result);
		assert.equal(inner.role, "explorer");
		assert.equal(inner.maxTurns, "25");
		assert.deepEqual(inner.allowWrite, ["src/body.rs", "tests/"]);
		assert.ok(inner.argv.includes("--no-extensions"));
		assert.ok(inner.argv.includes("--no-context-files"));
		assert.ok(inner.argv.includes("--no-mcp"));
		assert.ok(inner.argv.includes("--extension"));
		assert.equal(inner.argv[inner.argv.indexOf("--thinking") + 1], "low");
		assert.equal(inner.argv[inner.argv.length - 1], "Inspect callers of foo");

		// --quiet suppresses live stderr progress under --json
		const quietRes = runWrapper([
			"subagent", "run",
			"--role", "explorer",
			"--model", "gpt-6.2-sol",
			"--json",
			"--quiet",
			"Quiet JSON run",
		]);
		assert.equal(quietRes.status, 0, quietRes.stderr);
		assert.equal(quietRes.stderr, "");
		assert.equal(JSON.parse(quietRes.stdout).status, "done");

		// --stream-json streams NDJSON events + final result on stdout without stderr duplication
		const streamRes = runWrapper([
			"subagent", "run",
			"--role", "explorer",
			"--model", "gpt-6.2-sol",
			"--id", "stream-1",
			"--stream-json",
			"Streaming run",
		]);
		assert.equal(streamRes.status, 0, streamRes.stderr);
		assert.equal(streamRes.stderr, "");
		const events = streamRes.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
		assert.deepEqual(
			events.map((e) => e.type),
			["start", "tool_start", "tool_end", "turn", "result"],
		);
		assert.equal(events[1].tool, "edit");
		assert.equal(events[1].detail, "src/body.rs");
		assert.equal(events[4].status, "done");
		assert.equal(events[4].id, "stream-1");
	}

	// 4. `pi subagent run` — explicit Anthropic provider/model:thinking + stdin brief (`--instruction-file -`)
	{
		const r = runWrapper(
			["subagent", "run", "--role", "worker", "--model", "anthropic/claude-opus-5-5:high", "--instruction-file", "-"],
			{ input: "Brief from stdin\n" },
		);
		assert.equal(r.status, 0, r.stderr);
		const inner = JSON.parse(r.stdout);
		assert.equal(inner.argv[inner.argv.indexOf("--provider") + 1], "anthropic");
		assert.equal(inner.argv[inner.argv.indexOf("--model") + 1], "claude-opus-5-5");
		assert.equal(inner.argv[inner.argv.indexOf("--thinking") + 1], "high");
		assert.equal(inner.argv[inner.argv.length - 1], "Brief from stdin");
		assert.match(r.stderr, /\[pi subagent\] status=done model=anthropic\/claude-opus-5-5:high role=worker/);
	}

	// 5. Fail-closed errors (blank model, forbidden flag, unknown role)
	assert.equal(runWrapper(["subagent", "run", "--model", "   ", "blank model"]).status, 2);
	assert.equal(runWrapper(["subagent", "run", "--model", "gpt-6.2-sol", "--no-extensions", "x"]).status, 2);
	assert.equal(runWrapper(["subagent", "run", "--model", "gpt-6.2-sol", "--role", "nonexistent", "x"]).status, 2);

	// 6. Ephemeral git worktree lifecycle (clean removed, dirty retained with WORKTREE_CLEANUP_REQUIRED)
	{
		runGit(repoDir, "init", "-q");
		runGit(repoDir, "-c", "user.name=Test", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "init", "--allow-empty");
		const wtRoot = join(root, "worktrees");

		const cleanRes = runWrapper([
			"subagent", "run", "--model", "gpt-6.2-sol", "--role", "worker",
			"--cwd", repoDir, "--worktree-root", wtRoot, "--id", "clean-wt", "--json",
			"Read-only task in clean worktree",
		]);
		assert.equal(cleanRes.status, 0, cleanRes.stderr);
		const cleanJson = JSON.parse(cleanRes.stdout);
		assert.equal(cleanJson.worktree_cleanup, "removed");
		assert.equal(existsSync(cleanJson.worktree), false);

		const dirtyRes = runWrapper([
			"subagent", "run", "--model", "gpt-6.2-sol", "--role", "worker",
			"--cwd", repoDir, "--worktree-root", wtRoot, "--id", "dirty-wt", "--json",
			"MAKE_DIRTY leave untracked file",
		]);
		assert.equal(dirtyRes.status, 0, dirtyRes.stderr);
		const dirtyJson = JSON.parse(dirtyRes.stdout);
		assert.equal(dirtyJson.worktree_cleanup, "WORKTREE_CLEANUP_REQUIRED");
		assert.equal(existsSync(dirtyJson.worktree), true);
		runGit(repoDir, "worktree", "remove", "--force", dirtyJson.worktree);

		// 6b. Transient WebSocket closed 1006 triggers 1-shot warm --session retry WITHOUT wiping worktree edits!
		const wsSess = join(root, "ws-retry-session.jsonl");
		const wsRes = runWrapper(
			[
				"subagent", "run", "--model", "gpt-6.2-sol", "--role", "worker",
				"--cwd", repoDir, "--worktree-root", wtRoot, "--session", wsSess,
				"--id", "ws-retry-wt", "--json", "WS_DROP_ONCE simulate socket drop",
			],
			{ env: { PI_WS_RETRY_BACKOFF_MS: "0" } },
		);
		assert.equal(wsRes.status, 0, wsRes.stderr);
		const wsJson = JSON.parse(wsRes.stdout);
		assert.equal(wsJson.status, "done");
		assert.equal(wsJson.worktree_cleanup, "WORKTREE_CLEANUP_REQUIRED");
		const innerRetry = JSON.parse(wsJson.result);
		assert.equal(innerRetry.retried, true);
		assert.equal(innerRetry.preserved, "kept-across-ws-retry");
		assert.ok(Array.isArray(wsJson.cascade_trace) && wsJson.cascade_trace.some((s) => s.stage === "ws_retry"));
		runGit(repoDir, "worktree", "remove", "--force", wsJson.worktree);
	}

	// 7. `pi --list-models` & `pi --help` stderr routing hints (stdout stays pure; opt-out works)
	{
		const lm = runWrapper(["--list-models"]);
		assert.equal(lm.status, 0, lm.stderr);
		assert.equal(lm.stdout, "provider  model\nopenai-codex  gpt-6.2-sol\n");
		assert.match(lm.stderr, /Recommended task routing/);
		assert.match(lm.stderr, /openai-codex:.*gpt-6\.2-sol:medium/);
		assert.match(lm.stderr, /anthropic:.*claude-opus-5-5:medium/);

		const lmFiltered = runWrapper(["--list-models", "anthropic"]);
		assert.equal(lmFiltered.status, 0);
		assert.match(lmFiltered.stderr, /anthropic:/);
		assert.doesNotMatch(lmFiltered.stderr, /openai-codex:/);

		const lmSuppressed = runWrapper(["--list-models"], { env: { PI_NO_ROUTING_HINT: "1" } });
		assert.equal(lmSuppressed.status, 0);
		assert.equal(lmSuppressed.stderr, "");

		const help = runWrapper(["--help"]);
		assert.equal(help.status, 0);
		assert.equal(help.stdout, "pi - mock help\n");
		assert.match(help.stderr, /pi subagent --help/);
	}

	// 8. `--timeout-ms` kills the entire child/grandchild process tree so orphaned
	//    grandchildren holding stdout open cannot stall exit (Windows taskkill /T
	//    and POSIX detached process-group -pid kill).
	{
		const pidFile = join(root, "grandchild.pid");
		const started = Date.now();
		const res = runWrapper(
			[
				"subagent", "run",
				"--model", "gpt-6.2-sol",
				"--role", "explorer",
				"--timeout-ms", "1000",
				"--json",
				"SPAWN_GRANDCHILD_HANG",
			],
			{ env: { TEST_GRANDCHILD_PID_FILE: pidFile } },
		);
		const elapsedMs = Date.now() - started;
		assert.equal(res.status, 1, `expected timeout exit 1, got ${res.status} (${res.stderr})`);
		assert.ok(elapsedMs < 10_000, `timed-out subagent hung waiting on grandchild (${elapsedMs}ms)`);
		const out = JSON.parse(res.stdout);
		assert.equal(out.status, "timeout");
		assert.match(out.error, /1000ms timeout/);
		if (existsSync(pidFile)) {
			const grandPid = Number(readFileSync(pidFile, "utf8").trim());
			assert.ok(Number.isInteger(grandPid) && grandPid > 0);
			let alive = false;
			try {
				process.kill(grandPid, 0);
				alive = true;
			} catch {
				alive = false;
			}
			assert.equal(alive, false, `grandchild PID ${grandPid} survived --timeout-ms`);
		}
	}

	console.log("✓ pi subagent CLI (run, models, --help, worktrees) and --list-models routing hints passed");
} finally {
	rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
