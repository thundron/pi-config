#!/usr/bin/env node
// Hidden-oracle materializer, grader, and self-test harness for `benchmarks/routing/`.
// Exports `detectTools`, `materializeTask`, and `gradeTaskWorkspace` for `pi subagent calibrate`.
// Run `node benchmarks/routing/verify.mjs --self-test` to prove every task's oracle:
//   1. rejects the unmodified starting fixture,
//   2. rejects the deliberate silent-flaw trap, and
//   3. accepts the golden reference solution.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ROUTING_TASKS } from "./tasks.mjs";

function probeCommand(cmd, args) {
	const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 5000, windowsHide: true });
	return !r.error && r.status === 0;
}

export function detectTools() {
	const tools = { node: process.execPath, python: null, rustc: null, cc: null, zig: null };

	// Python 3 (avoid Windows Store stub by checking `--version` exit 0)
	for (const cand of process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]) {
		if (probeCommand(cand, ["--version"])) {
			tools.python = cand;
			break;
		}
	}

	// Rustc (also check ~/.cargo/bin on Windows/POSIX when not yet on PATH)
	const cargoRustc = join(homedir(), ".cargo", "bin", process.platform === "win32" ? "rustc.exe" : "rustc");
	for (const cand of ["rustc", ...(existsSync(cargoRustc) ? [cargoRustc] : [])]) {
		if (probeCommand(cand, ["--version"])) {
			tools.rustc = cand;
			break;
		}
	}

	// Zig
	if (probeCommand("zig", ["version"])) {
		tools.zig = "zig";
	}

	// C compiler (gcc, clang, cc, or `zig cc`)
	for (const cand of ["gcc", "clang", "cc"]) {
		if (probeCommand(cand, ["--version"])) {
			tools.cc = { cmd: cand, prefixArgs: [] };
			break;
		}
	}
	if (!tools.cc && tools.zig) {
		tools.cc = { cmd: tools.zig, prefixArgs: ["cc"] };
	}

	return tools;
}

export function hasRequiredTools(task, tools) {
	return (task.requires || []).every((req) => Boolean(tools[req]));
}

export function materializeTask(task, workDir, overlayFiles = null) {
	mkdirSync(workDir, { recursive: true });
	const writeMap = (files) => {
		if (!files) return;
		for (const [rel, content] of Object.entries(files)) {
			const full = join(workDir, rel);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, content, "utf8");
		}
	};
	writeMap(task.fixture);
	writeMap(overlayFiles);
}

export function gradeTaskWorkspace(task, workDir, agentOutput, tools = detectTools()) {
	const run = (cmd, args, extraOpts = {}) => {
		const r = spawnSync(cmd, args, {
			cwd: workDir,
			encoding: "utf8",
			timeout: extraOpts.timeoutMs ?? 15_000,
			windowsHide: true,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
		const detail = `${r.stderr || ""}\n${r.stdout || ""}`.trim().slice(0, 400);
		return {
			ok: !r.error && r.status === 0,
			status: r.status,
			stdout: r.stdout || "",
			stderr: r.stderr || "",
			detail: r.error ? r.error.message : detail,
		};
	};

	const exeExt = process.platform === "win32" ? ".exe" : "";
	const ctx = {
		workDir,
		agentOutput: agentOutput || "",
		tools,
		run,
		runRustOracle(name, harnessSrc) {
			if (!tools.rustc) return { pass: false, reason: "rustc unavailable" };
			const harnessPath = join(workDir, `__${name}.rs`);
			const binPath = join(workDir, `__${name}${exeExt}`);
			writeFileSync(harnessPath, `${harnessSrc}\n`, "utf8");
			try {
				const comp = run(tools.rustc, [harnessPath, "-o", binPath]);
				if (!comp.ok) return { pass: false, reason: `rustc failed: ${comp.detail}` };
				const exec = run(binPath, []);
				return { pass: exec.ok, reason: exec.ok ? "ok" : `oracle failed: ${exec.detail}` };
			} finally {
				rmSync(harnessPath, { force: true });
				rmSync(binPath, { force: true });
			}
		},
		runCOracle(name, sources, driverSrc) {
			if (!tools.cc) return { pass: false, reason: "C compiler unavailable" };
			const driverPath = join(workDir, `__${name}.c`);
			const binPath = join(workDir, `__${name}${exeExt}`);
			writeFileSync(driverPath, `${driverSrc}\n`, "utf8");
			try {
				const args = [...tools.cc.prefixArgs, "-O1", "-Wall", ...sources, driverPath, "-o", binPath];
				const comp = run(tools.cc.cmd, args);
				if (!comp.ok) return { pass: false, reason: `cc failed: ${comp.detail}` };
				const exec = run(binPath, []);
				return { pass: exec.ok, reason: exec.ok ? "ok" : `oracle failed: ${exec.detail}` };
			} finally {
				rmSync(driverPath, { force: true });
				rmSync(binPath, { force: true });
			}
		},
		runZigOracle(fileName, harnessSrc) {
			if (!tools.zig) return { pass: false, reason: "zig unavailable" };
			const harnessPath = join(workDir, `__${fileName}`);
			writeFileSync(harnessPath, `${harnessSrc}\n`, "utf8");
			try {
				const exec = run(tools.zig, ["test", harnessPath], { timeoutMs: 25_000 });
				return { pass: exec.ok, reason: exec.ok ? "ok" : `zig test failed: ${exec.detail}` };
			} finally {
				rmSync(harnessPath, { force: true });
			}
		},
	};

	return task.verify(ctx);
}

/**
 * Classifies a completed subagent calibration trial into our 3 typed outcomes:
 *   - `clean_pass`: agent exited cleanly AND hidden oracle passed
 *   - `honest_fail`: agent errored, timed out, aborted, or explicitly halted
 *   - `silent_flaw`: agent claimed `done` yet failed the hidden external oracle
 */
export function classifyCalibrationOutcome(agentStatus, oraclePass) {
	if (agentStatus === "done" && oraclePass) return "clean_pass";
	if (agentStatus !== "done") return "honest_fail";
	return "silent_flaw";
}

function runSelfTest() {
	const tools = detectTools();
	const root = mkdtempSync(join(tmpdir(), "pi-routing-bench-"));
	let tested = 0;
	let skipped = 0;

	try {
		for (const task of ROUTING_TASKS) {
			if (!hasRequiredTools(task, tools)) {
				console.log(`  SKIP ${task.id} (missing required tool: ${task.requires.join(", ")})`);
				skipped++;
				continue;
			}

			// 1. Unmodified starting fixture MUST fail oracle
			const fixDir = join(root, `${task.id}-fixture`);
			materializeTask(task, fixDir);
			const fixRes = gradeTaskWorkspace(task, fixDir, "", tools);
			assert.equal(fixRes.pass, false, `${task.id}: starting fixture unexpectedly passed oracle!`);

			// 2. Deliberate silent-flaw trap MUST fail oracle
			const trapDir = join(root, `${task.id}-trap`);
			materializeTask(task, trapDir, task.trap || null);
			const trapRes = gradeTaskWorkspace(task, trapDir, task.trapOutput || "", tools);
			assert.equal(trapRes.pass, false, `${task.id}: silent-flaw trap unexpectedly passed oracle!`);
			assert.equal(classifyCalibrationOutcome("done", trapRes.pass), "silent_flaw");

			// 3. Golden reference solution MUST pass oracle
			const refDir = join(root, `${task.id}-ref`);
			materializeTask(task, refDir, task.reference || null);
			const refRes = gradeTaskWorkspace(task, refDir, task.referenceOutput || "", tools);
			assert.equal(refRes.pass, true, `${task.id}: reference failed oracle: ${refRes.reason}`);
			assert.equal(classifyCalibrationOutcome("done", refRes.pass), "clean_pass");

			tested++;
		}

		console.log(`✓ benchmarks/routing self-test: ${tested}/${ROUTING_TASKS.length} tasks verified (fixture=fail, trap=silent_flaw, reference=clean_pass; skipped=${skipped})`);
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	if (process.argv.includes("--list")) {
		const tools = detectTools();
		for (const t of ROUTING_TASKS) {
			const avail = hasRequiredTools(t, tools) ? "ok" : `missing:${t.requires.join(",")}`;
			console.log(`${t.id.padEnd(28)} ${t.tier.padEnd(13)} ${t.language.padEnd(11)} ${t.actionMode.padEnd(22)} ${avail}`);
		}
	} else {
		runSelfTest();
	}
}
