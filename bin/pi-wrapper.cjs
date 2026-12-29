#!/usr/bin/env node
"use strict";

// Cross-platform launcher behind pi.ps1 / pi.cmd (Windows) and bin/pi (Git Bash
// & non-TTY POSIX). Loads managed Pi cli.js in-process to avoid nested
// cmd.exe/spawnSync console-ownership bugs, and guards against Pi's
// readPipedStdin() hanging indefinitely on detached/idle open stdin pipes.

const { existsSync, fstatSync, readFileSync, realpathSync, statSync, writeSync } = require("node:fs");
const { delimiter, dirname, join } = require("node:path");
const { spawn } = require("node:child_process");
const { PassThrough, Readable } = require("node:stream");
const { pathToFileURL } = require("node:url");
let remoteSsh = null;
try { remoteSsh = require("./pi-remote-ssh.cjs"); } catch { remoteSsh = null; }
const {
  MAX_WRAPPER_HOPS,
  classifyStdinHandle,
  decideAfterPipeProbe,
  decideInitialStdinStrategy,
  formatDetachedStdinError,
  inspectCliArgs,
  isSelfWrapperCandidate,
  isSubagentCliInvocation,
  parseStdinGraceMs,
  parseWrapperHops,
  resolveCliHintMode,
  resolveManagedCliPath,
  shouldBypassPromptHook,
} = require("./pi-wrapper-policy.cjs");

function isFileSafe(p) {
  try { return statSync(p).isFile(); }
  catch { return false; }
}

function jsLauncherBeside(shim) {
  // pi.dev's native installer puts pi-launcher.js beside pi.cmd. npm's
  // Windows shim puts the package CLI under node_modules beside the shim.
  // Prefer either JS entry point so arguments are passed directly to Node;
  // running a .cmd through `shell: true` would split prompts at spaces.
  const nativeLauncher = join(dirname(shim), "pi-launcher.js");
  if (existsSync(nativeLauncher)) return nativeLauncher;
  const npmCli = join(dirname(shim), "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
  return existsSync(npmCli) ? npmCli : undefined;
}

function findRealPi() {
  if (process.env.PI_REAL) return process.env.PI_REAL;

  const selfDeps = {
    existsSync,
    realpathSync,
    statSync,
    caseInsensitive: process.platform === "win32",
  };
  const names = process.platform === "win32" ? ["pi.cmd", "pi.exe", "pi"] : ["pi"];
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir.replace(/^"|"$/g, ""), name);
      if (!isFileSafe(candidate) || isSelfWrapperCandidate(candidate, __filename, selfDeps)) continue;
      return jsLauncherBeside(candidate) || candidate;
    }
  }

  // npm's normal Windows global prefix. This also works when the wrapper
  // directory is the only pi-containing directory left on PATH.
  if (process.env.APPDATA) {
    const cli = join(process.env.APPDATA, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
    if (existsSync(cli)) return cli;
  }
  return undefined;
}

function detectStdinKind() {
  if (process.stdin.isTTY === true) {
    return classifyStdinHandle({ isTTY: true, isFile: false, isCharDevice: false });
  }
  try {
    const st = fstatSync(0);
    return classifyStdinHandle({
      isTTY: false,
      isFile: st.isFile(),
      isCharDevice: st.isCharacterDevice(),
    });
  } catch {
    // Closed or unstatable fd 0 cannot hang waiting for pipe data.
    return "eof-bounded";
  }
}

function probePipeStdin(graceMs) {
  return new Promise((resolveProbe) => {
    const chunks = [];
    let settled = false;
    let timer;

    const finish = (ended) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
      process.stdin.pause();
      resolveProbe({ chunks, receivedData: chunks.length > 0, ended });
    };

    const onData = (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      // First byte proves a live producer is feeding stdin; forward until real EOF.
      finish(false);
    };
    const onEnd = () => finish(true);
    const onError = () => finish(true);

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onError);
    timer = setTimeout(() => finish(false), graceMs);
    process.stdin.resume();
  });
}

function replaceProcessStdin(stream, originalStdin, detachOriginal) {
  if (detachOriginal) {
    originalStdin.pause();
    if (typeof originalStdin.unref === "function") originalStdin.unref();
  }
  Object.defineProperty(process, "stdin", {
    value: stream,
    configurable: true,
    writable: true,
  });
}

function applyInProcessStdin(stdinPlan) {
  if (stdinPlan.action === "passthrough") return;
  const originalStdin = process.stdin;
  if (stdinPlan.action === "detach-eof") {
    replaceProcessStdin(Readable.from([]), originalStdin, true);
    return;
  }
  // action === "forward-buffered"
  if (stdinPlan.ended || originalStdin.readableEnded || originalStdin.destroyed) {
    replaceProcessStdin(Readable.from(stdinPlan.chunks), originalStdin, true);
    return;
  }
  const pass = new PassThrough();
  for (const chunk of stdinPlan.chunks) pass.write(chunk);
  originalStdin.on("error", () => pass.end());
  originalStdin.pipe(pass);
  originalStdin.resume();
  replaceProcessStdin(pass, originalStdin, false);
}

function resolveInProcessTarget(target) {
  const managed = resolveManagedCliPath(target, {
    existsSync,
    readFileSync,
    isFileSync: (p) => {
      try { return statSync(p).isFile(); }
      catch { return false; }
    },
  });
  if (managed) return managed;

  // Direct npm global CLI entry point can also run in-process without spawning.
  const normalized = target.replace(/\\/g, "/").toLowerCase();
  if (normalized.endsWith("/@earendil-works/pi-coding-agent/dist/cli.js")) {
    return { cliPath: target, installRoot: undefined };
  }
  return undefined;
}

async function runInProcess(entry, args, stdinPlan) {
  applyInProcessStdin(stdinPlan);
  if (entry.installRoot) {
    process.env.PI_MANAGED_INSTALL_ROOT = entry.installRoot;
  }
  process.argv = [process.execPath, entry.cliPath, ...args];
  await import(pathToFileURL(entry.cliPath).href);
}

function runSubprocess(target, args, stdinPlan, nextHops) {
  const isJs = /\.[cm]?js$/i.test(target);
  const isBatch = /\.(cmd|bat)$/i.test(target);
  const command = isJs ? process.execPath : target;
  const commandArgs = isJs ? [target, ...args] : args;

  let stdinOpt = "inherit";
  if (stdinPlan.action === "detach-eof") stdinOpt = "ignore";
  else if (stdinPlan.action === "forward-buffered") stdinOpt = "pipe";

  const child = spawn(command, commandArgs, {
    stdio: [stdinOpt, "inherit", "inherit"],
    env: { ...process.env, PI_WRAPPER_HOPS: String(nextHops) },
    shell: isBatch,
  });

  // Do not let console Ctrl+C / Ctrl+Break kill the wrapper while the child
  // owns the terminal (which would hand stdin back to the parent shell early).
  // Forward termination signals so stopping the wrapper also stops realPi.
  const ignoreSignal = () => {};
  const forwardTerminate = (sig) => {
    try { child.kill(sig); } catch { /* already exited */ }
  };
  const guardedSignals = process.platform === "win32" ? ["SIGINT", "SIGBREAK"] : ["SIGINT"];
  const forwardedSignals = process.platform === "win32" ? ["SIGTERM"] : ["SIGTERM", "SIGHUP"];
  for (const sig of guardedSignals) process.on(sig, ignoreSignal);
  for (const sig of forwardedSignals) process.on(sig, forwardTerminate);
  const cleanupSignals = () => {
    for (const sig of guardedSignals) process.off(sig, ignoreSignal);
    for (const sig of forwardedSignals) process.off(sig, forwardTerminate);
  };

  if (stdinPlan.action === "forward-buffered" && child.stdin) {
    child.stdin.on("error", () => { /* child exited before draining stdin */ });
    for (const chunk of stdinPlan.chunks) child.stdin.write(chunk);
    if (stdinPlan.ended || process.stdin.readableEnded || process.stdin.destroyed) {
      child.stdin.end();
    } else {
      process.stdin.on("error", () => child.stdin?.end());
      process.stdin.pipe(child.stdin);
      process.stdin.resume();
    }
  } else if (stdinPlan.action === "detach-eof") {
    process.stdin.pause();
    if (typeof process.stdin.unref === "function") process.stdin.unref();
  }

  child.on("error", (err) => {
    cleanupSignals();
    console.error(`pi (wrapper): failed to start ${target}: ${err.message}`);
    process.exit(127);
  });

  child.on("exit", (code, signal) => {
    cleanupSignals();
    if (typeof code === "number") {
      process.exit(code);
    }
    process.exit(signal ? 1 : 0);
  });
}

function installCliHintFooter(rawArgs) {
  if (process.env.PI_NO_ROUTING_HINT === "1") return;
  const hint = resolveCliHintMode(rawArgs);
  if (!hint) return;
  process.on("exit", (code) => {
    if (code !== 0) return;
    try {
      if (hint.kind === "list-models") {
        const { loadModelRouting } = require("./pi-subagent.cjs");
        const { formatModelRoutingFooter } = require("./pi-subagent-policy.cjs");
        writeSync(2, formatModelRoutingFooter(loadModelRouting(), hint.filter));
      } else {
        writeSync(
          2,
          '\nSubagent CLI (pi-config): run "pi subagent --help" or "pi subagent models" for guarded subagent runs and task-based model routing.\n',
        );
      }
    } catch {
      /* best-effort stderr hint */
    }
  });
}

async function main() {
  const rawArgs = process.argv.slice(2);
  if (isSubagentCliInvocation(rawArgs)) {
    const { runSubagentCli } = require("./pi-subagent.cjs");
    const code = await runSubagentCli(rawArgs.slice(1));
    process.exit(code);
  }

  const wrapperHops = parseWrapperHops(process.env.PI_WRAPPER_HOPS);
  if (wrapperHops >= MAX_WRAPPER_HOPS) {
    console.error(`pi (wrapper): detected wrapper recursion loop (hops=${wrapperHops}); check PATH or set PI_REAL explicitly.`);
    process.exit(127);
  }

  const realPi = findRealPi();
  if (!realPi) {
    console.error("pi (wrapper): real binary not found on PATH. Set PI_REAL explicitly.");
    process.exit(127);
  }
  if (remoteSsh && process.platform === "win32") {
    const sshEnv = remoteSsh.applyWindowsSshSubshellEnv(process.env);
    if (sshEnv.GIT_SSH && !process.env.GIT_SSH) process.env.GIT_SSH = sshEnv.GIT_SSH;
    if (sshEnv.GIT_SSH_COMMAND && !process.env.GIT_SSH_COMMAND) process.env.GIT_SSH_COMMAND = sshEnv.GIT_SSH_COMMAND;
    if (sshEnv.BASH_ENV && !process.env.BASH_ENV) process.env.BASH_ENV = sshEnv.BASH_ENV;
  }

  installCliHintFooter(rawArgs);
  const argInfo = inspectCliArgs(rawArgs);
  const promptFile =
    process.env.PI_PROMPT_FILE ||
    join(process.env.USERPROFILE || process.env.HOME || "", ".pi", "agent", "system-prompt.txt");
  const bypass = shouldBypassPromptHook({
    args: argInfo,
    noSpoof: process.env.PI_NO_SPOOF === "1",
    promptFileExists: existsSync(promptFile),
  });

  let finalArgs = rawArgs;
  if (!bypass) {
    const promptHook = join(dirname(__filename), "anthropic-prompt.ts");
    if (!existsSync(promptHook)) {
      console.error(`pi (wrapper): missing ${promptHook}; rerun install.ps1.`);
      process.exit(1);
    }
    process.env.PI_PROMPT_FILE = promptFile;
    finalArgs = ["-e", promptHook, ...rawArgs];
  }

  const stdinKind = detectStdinKind();
  const initialStrategy = decideInitialStdinStrategy({
    stdinKind,
    args: argInfo,
    waitForStdin: process.env.PI_STDIN_WAIT === "1",
  });

  let stdinPlan = { action: "passthrough", chunks: [], ended: false };
  if (initialStrategy === "probe-pipe") {
    const graceMs = parseStdinGraceMs(process.env.PI_STDIN_TIMEOUT_MS);
    const probe = await probePipeStdin(graceMs);
    const action = decideAfterPipeProbe({
      receivedData: probe.receivedData,
      ended: probe.ended,
      args: argInfo,
    });
    if (action === "fail-no-tty") {
      process.stdin.pause();
      if (typeof process.stdin.unref === "function") process.stdin.unref();
      console.error(formatDetachedStdinError());
      process.exit(1);
    }
    stdinPlan = { action, chunks: probe.chunks, ended: probe.ended };
  }

  const inProcess = resolveInProcessTarget(realPi);
  if (inProcess) {
    await runInProcess(inProcess, finalArgs, stdinPlan);
    return;
  }

  runSubprocess(realPi, finalArgs, stdinPlan, wrapperHops + 1);
}

main().catch((err) => {
  console.error(`pi (wrapper): ${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exit(1);
});
