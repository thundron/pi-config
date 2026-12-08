#!/usr/bin/env node
// End-to-end regression tests for pi-wrapper.cjs, pi.ps1, and bin/pi:
//   - preserves argument boundaries and loads anthropic-prompt.ts
//   - loads managed Pi cli.js in-process (zero nested spawnSync processes)
//   - detaches idle open stdin pipes for -p/prompt runs (no readPipedStdin hang)
//   - fails fast with actionable stderr when bare interactive pi gets an idle pipe
//   - preserves piped input losslessly (immediate, delayed, and multi-chunk)
//   - keeps stdin open for --mode rpc and PI_STDIN_WAIT=1
//   - exercises PowerShell pi.ps1 (on Windows) and Git Bash/POSIX bin/pi

import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, "..");
const root = mkdtempSync(join(tmpdir(), "pi-wrapper-test-"));

function spawnAsync(command, args, opts = {}) {
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn(command, args, {
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			...opts,
		});
		let stdout = "";
		let stderr = "";
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (d) => { stdout += d; });
		child.stderr?.on("data", (d) => { stderr += d; });
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			rejectRun(new Error(`Timed out waiting for ${command} ${args.join(" ")} (stdout=${stdout}, stderr=${stderr})`));
		}, opts.timeoutMs ?? 6000);
		child.on("error", (err) => {
			clearTimeout(timer);
			rejectRun(err);
		});
		child.on("close", (status) => {
			clearTimeout(timer);
			resolveRun({ status, stdout, stderr, child });
		});
		if (opts.onSpawn) opts.onSpawn(child);
	});
}

try {
	const wrapperDir = join(root, "wrapper with spaces");
	const realDir = join(root, "real pi");
	const home = join(root, "home");
	mkdirSync(wrapperDir, { recursive: true });
	mkdirSync(realDir, { recursive: true });
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });

	const wrapper = join(wrapperDir, "pi-wrapper.cjs");
	cpSync(resolve(repoRoot, "bin", "pi-wrapper.cjs"), wrapper);
	cpSync(resolve(repoRoot, "bin", "pi-wrapper-policy.cjs"), join(wrapperDir, "pi-wrapper-policy.cjs"));
	cpSync(resolve(repoRoot, "bin", "pi-subagent.cjs"), join(wrapperDir, "pi-subagent.cjs"));
	cpSync(resolve(repoRoot, "bin", "pi-subagent-policy.cjs"), join(wrapperDir, "pi-subagent-policy.cjs"));
	cpSync(resolve(repoRoot, "bin", "pi-router.cjs"), join(wrapperDir, "pi-router.cjs"));
	cpSync(resolve(repoRoot, "bin", "pi-router-policy.cjs"), join(wrapperDir, "pi-router-policy.cjs"));
	cpSync(resolve(repoRoot, "bin", "pi-router-features.cjs"), join(wrapperDir, "pi-router-features.cjs"));
	cpSync(resolve(repoRoot, "bin", "pi.ps1"), join(wrapperDir, "pi.ps1"));
	cpSync(resolve(repoRoot, "bin", "pi"), join(wrapperDir, "pi"));
	if (process.platform !== "win32") chmodSync(join(wrapperDir, "pi"), 0o755);

	const hook = join(wrapperDir, "anthropic-prompt.ts");
	writeFileSync(hook, "export {};\n");
	const shim = join(realDir, process.platform === "win32" ? "pi.cmd" : "pi");
	writeFileSync(shim, process.platform === "win32" ? "@exit /b 99\r\n" : "#!/bin/sh\nexit 99\n");
	if (process.platform !== "win32") chmodSync(shim, 0o755);

	// Mock pi-launcher.js (no ../install/current-version → tests subprocess fallback path)
	writeFileSync(
		join(realDir, "pi-launcher.js"),
		[
			"const modeIdx = process.argv.indexOf('--mode');",
			"const isRpc = modeIdx !== -1 && process.argv[modeIdx + 1] === 'rpc';",
			"let data = '';",
			"process.stdin.setEncoding('utf8');",
			"process.stdin.on('data', (chunk) => {",
			"  data += chunk;",
			"  if (isRpc && data.includes('\\n')) {",
			"    process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), stdin: data, pid: process.pid }));",
			"    process.exit(0);",
			"  }",
			"});",
			"process.stdin.on('end', () => {",
			"  process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), stdin: data, pid: process.pid }));",
			"});",
			"process.stdin.resume();",
		].join("\n"),
	);

	const prompt = "You are Claude Code, Anthropic's official CLI for Claude.";
	writeFileSync(join(home, ".pi", "agent", "system-prompt.txt"), prompt + "\n");

	function baseEnv(extra = {}) {
		const env = { ...process.env, ...extra };
		delete env.PI_REAL;
		delete env.PI_NO_SPOOF;
		delete env.PI_PROMPT_FILE;
		delete env.PI_STDIN_WAIT;
		delete env.PI_MANAGED_INSTALL_ROOT;
		env.PATH = realDir + delimiter + (process.env.PATH ?? "");
		env.USERPROFILE = home;
		env.HOME = home;
		env.PI_STDIN_TIMEOUT_MS = extra.PI_STDIN_TIMEOUT_MS ?? "80";
		return { ...env, ...extra };
	}

	function invokeSync(args, extraEnv = {}) {
		const result = spawnSync(process.execPath, [wrapper, ...args], {
			encoding: "utf8",
			env: baseEnv(extraEnv),
			windowsHide: true,
		});
		assert.equal(result.status, 0, result.stderr);
		return JSON.parse(result.stdout);
	}

	// 1. Existing argv & hook-injection invariants
	assert.deepEqual(invokeSync(["--continue"]).argv, ["-e", hook, "--continue"]);
	assert.deepEqual(invokeSync(["--continue", "one user prompt"]).argv, ["-e", hook, "--continue", "one user prompt"]);
	assert.deepEqual(invokeSync(["--version"]).argv, ["--version"]);
	assert.deepEqual(invokeSync(["--system-prompt", "custom prompt"]).argv, ["--system-prompt", "custom prompt"]);

	// 2. Open idle pipe + `-p "hello"` must detach stdin instead of hanging
	{
		const res = await spawnAsync(process.execPath, [wrapper, "-p", "hello"], {
			env: baseEnv({ PI_STDIN_TIMEOUT_MS: "60" }),
			// Intentionally leave child.stdin open and idle!
		});
		assert.equal(res.status, 0, res.stderr);
		const parsed = JSON.parse(res.stdout);
		assert.deepEqual(parsed.argv, ["-e", hook, "-p", "hello"]);
		assert.equal(parsed.stdin, "");
	}

	// 3. Open idle pipe + bare `--continue` must fail fast with actionable stderr
	{
		const res = await spawnAsync(process.execPath, [wrapper, "--continue"], {
			env: baseEnv({ PI_STDIN_TIMEOUT_MS: "60" }),
		});
		assert.equal(res.status, 1, `expected exit 1, got ${res.status} (stdout=${res.stdout})`);
		assert.match(res.stderr, /stdin is not a TTY/);
	}

	// 4. Piped multi-chunk input (subprocess fallback) must be forwarded losslessly
	{
		const res = await spawnAsync(process.execPath, [wrapper, "-p", "review"], {
			env: baseEnv({ PI_STDIN_TIMEOUT_MS: "120" }),
			onSpawn: (child) => {
				setTimeout(() => child.stdin.write("chunk-1\n"), 20);
				setTimeout(() => child.stdin.end("chunk-2\n"), 180);
			},
		});
		assert.equal(res.status, 0, res.stderr);
		const parsed = JSON.parse(res.stdout);
		assert.equal(parsed.stdin, "chunk-1\nchunk-2\n");
	}

	// 5. `--mode rpc` must keep stdin open past PI_STDIN_TIMEOUT_MS
	{
		const res = await spawnAsync(process.execPath, [wrapper, "--mode", "rpc"], {
			env: baseEnv({ PI_STDIN_TIMEOUT_MS: "40" }),
			onSpawn: (child) => {
				setTimeout(() => child.stdin.write('{"type":"ping"}\n'), 140);
			},
		});
		assert.equal(res.status, 0, res.stderr);
		const parsed = JSON.parse(res.stdout);
		assert.equal(parsed.stdin, '{"type":"ping"}\n');
	}

	// 6. `PI_STDIN_WAIT=1` must wait past PI_STDIN_TIMEOUT_MS for slow producers
	{
		const res = await spawnAsync(process.execPath, [wrapper, "-p", "slow"], {
			env: baseEnv({ PI_STDIN_TIMEOUT_MS: "40", PI_STDIN_WAIT: "1" }),
			onSpawn: (child) => {
				setTimeout(() => child.stdin.end("late payload"), 140);
			},
		});
		assert.equal(res.status, 0, res.stderr);
		const parsed = JSON.parse(res.stdout);
		assert.equal(parsed.stdin, "late payload");
	}

	// 7. Managed install layout: loads cli.js IN-PROCESS (same PID, PI_MANAGED_INSTALL_ROOT set)
	//    and handles both open idle pipe detach and multi-chunk piped input!
	{
		const managedAgent = join(root, "managed-agent");
		const managedBin = join(managedAgent, "bin");
		const managedInstall = join(managedAgent, "install");
		const managedPkg = join(managedInstall, "releases", "1.8.0", "node_modules", "@earendil-works", "pi-coding-agent");
		const managedDist = join(managedPkg, "dist");
		mkdirSync(managedBin, { recursive: true });
		mkdirSync(managedDist, { recursive: true });
		writeFileSync(join(managedBin, "pi-launcher.js"), "throw new Error('should run cli.js in-process');\n");
		writeFileSync(join(managedBin, process.platform === "win32" ? "pi.cmd" : "pi"), "placeholder\n");
		if (process.platform !== "win32") chmodSync(join(managedBin, "pi"), 0o755);
		writeFileSync(join(managedInstall, "current-version"), "1.8.0\n");
		writeFileSync(join(managedPkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: { pi: "dist/cli.js" }, type: "module" }));
		writeFileSync(
			join(managedDist, "cli.js"),
			[
				"let data = '';",
				"process.stdin.setEncoding('utf8');",
				"process.stdin.on('data', (c) => { data += c; });",
				"process.stdin.on('end', () => {",
				"  process.stdout.write(JSON.stringify({",
				"    argv: process.argv.slice(2),",
				"    managedRoot: process.env.PI_MANAGED_INSTALL_ROOT,",
				"    stdin: data,",
				"    pid: process.pid,",
				"  }));",
				"});",
				"process.stdin.resume();",
			].join("\n"),
		);

		const managedEnv = baseEnv({
			PATH: managedBin + delimiter + (process.env.PATH ?? ""),
			PI_STDIN_TIMEOUT_MS: "60",
		});

		// 7a. Open idle pipe + `-p "inproc"` runs in-process without hanging
		let wrapperPid = -1;
		const idleRes = await spawnAsync(process.execPath, [wrapper, "-p", "inproc"], {
			env: managedEnv,
			onSpawn: (c) => { wrapperPid = c.pid; },
		});
		assert.equal(idleRes.status, 0, idleRes.stderr);
		const idleParsed = JSON.parse(idleRes.stdout);
		assert.equal(idleParsed.pid, wrapperPid, "managed cli.js must execute in-process with wrapper PID");
		assert.equal(idleParsed.managedRoot, managedInstall);
		assert.deepEqual(idleParsed.argv, ["-e", hook, "-p", "inproc"]);
		assert.equal(idleParsed.stdin, "");

		// 7b. Multi-chunk piped input in-process is forwarded losslessly
		let pipeWrapperPid = -1;
		const pipeRes = await spawnAsync(process.execPath, [wrapper, "-p", "inproc-pipe"], {
			env: managedEnv,
			onSpawn: (c) => {
				pipeWrapperPid = c.pid;
				setTimeout(() => c.stdin.write("part-A|"), 15);
				setTimeout(() => c.stdin.end("part-B"), 140);
			},
		});
		assert.equal(pipeRes.status, 0, pipeRes.stderr);
		const pipeParsed = JSON.parse(pipeRes.stdout);
		assert.equal(pipeParsed.pid, pipeWrapperPid);
		assert.equal(pipeParsed.stdin, "part-A|part-B");
	}

	// 8. Windows PowerShell shim (bin/pi.ps1) direct and piped execution
	if (process.platform === "win32") {
		const ps1 = join(wrapperDir, "pi.ps1");
		const direct = spawnSync(
			"powershell.exe",
			["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `& '${ps1}' -p 'from-ps1'`],
			{ encoding: "utf8", env: baseEnv({ PI_STDIN_TIMEOUT_MS: "60" }), windowsHide: true },
		);
		assert.equal(direct.status, 0, direct.stderr);
		assert.deepEqual(JSON.parse(direct.stdout).argv, ["-e", hook, "-p", "from-ps1"]);

		const piped = spawnSync(
			"powershell.exe",
			["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `'piped-from-ps1' | & '${ps1}' -p 'check'`],
			{ encoding: "utf8", env: baseEnv({ PI_STDIN_TIMEOUT_MS: "120" }), windowsHide: true },
		);
		assert.equal(piped.status, 0, piped.stderr);
		const pipedParsed = JSON.parse(piped.stdout);
		assert.match(pipedParsed.stdin, /piped-from-ps1/);
	}

	// 9. Git Bash / POSIX bin/pi non-TTY delegation (open-pipe detach + piped data)
	// Truth table for bin/pi shell branches:
	//   - MSYS/Git Bash + [ -t 0 && -t 1 ] + /dev/pty* + interactive args + !nodeTTY + winpty => exec winpty -- node pi-wrapper.cjs
	//   - MSYS/Git Bash + (non-TTY OR /dev/cons* OR non-interactive args OR nodeTTY) => exec node pi-wrapper.cjs
	//   - POSIX + non-TTY ([ ! -t 0 ]) + pi-wrapper.cjs present => exec node pi-wrapper.cjs
	//   - POSIX + TTY ([ -t 0 ]) => direct exec "$PI_REAL"
	const gitBash = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "bash";
	if (process.platform !== "win32" || existsSync(gitBash)) {
		const bashWrapper = join(wrapperDir, "pi");
		const bashOpenPipe = await spawnAsync(gitBash, [bashWrapper, "-p", "from-bash"], {
			env: baseEnv({ PI_STDIN_TIMEOUT_MS: "60" }),
		});
		assert.equal(bashOpenPipe.status, 0, bashOpenPipe.stderr);
		const parsedBash = JSON.parse(bashOpenPipe.stdout);
		assert.deepEqual(parsedBash.argv, ["-e", hook, "-p", "from-bash"]);
		assert.equal(parsedBash.stdin, "");

		const bashPiped = await spawnAsync(gitBash, [bashWrapper, "-p", "bash-pipe"], {
			env: baseEnv({ PI_STDIN_TIMEOUT_MS: "120" }),
			onSpawn: (c) => c.stdin.end("hello-via-bash"),
		});
		assert.equal(bashPiped.status, 0, bashPiped.stderr);
		assert.equal(JSON.parse(bashPiped.stdout).stdin, "hello-via-bash");
	}

	// 10. Symlinked ~/.local/bin/pi -> <repo>/bin/pi ahead of realDir on PATH must
	//     NOT be mistaken for real pi (regression for macOS/Linux fork-loop bug)
	{
		const symlinkBin = join(root, "local-bin-symlink");
		mkdirSync(symlinkBin, { recursive: true });
		const linkName = process.platform === "win32" ? "pi.cmd" : "pi";
		const targetFile = process.platform === "win32" ? join(wrapperDir, "pi.cmd") : join(wrapperDir, "pi");
		if (process.platform === "win32") {
			cpSync(resolve(repoRoot, "bin", "pi.cmd"), targetFile);
		}
		let symlinkCreated = false;
		try {
			symlinkSync(targetFile, join(symlinkBin, linkName));
			symlinkCreated = true;
		} catch {
			// On Windows without Developer Mode/elevation, symlink creation may fail.
		}
		if (symlinkCreated) {
			const res = await spawnAsync(process.execPath, [wrapper, "-p", "symlink-check"], {
				env: baseEnv({
					PATH: symlinkBin + delimiter + realDir + delimiter + (process.env.PATH ?? ""),
					PI_STDIN_TIMEOUT_MS: "60",
				}),
			});
			assert.equal(res.status, 0, res.stderr);
			const parsed = JSON.parse(res.stdout);
			assert.deepEqual(parsed.argv, ["-e", hook, "-p", "symlink-check"]);
		}
	}

	// 11. Wrapper recursion guard fails closed when PI_WRAPPER_HOPS reaches cap
	{
		const loopRes = await spawnAsync(process.execPath, [wrapper, "--version"], {
			env: baseEnv({ PI_WRAPPER_HOPS: "6" }),
		});
		assert.equal(loopRes.status, 127);
		assert.match(loopRes.stderr, /recursion loop/);
	}

	console.log("✓ pi-wrapper, pi.ps1, and bin/pi preserve argv, load managed cli.js in-process, and prevent open-pipe stdin hangs");
} finally {
	rmSync(root, { recursive: true, force: true });
}
