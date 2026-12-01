#!/usr/bin/env node
"use strict";

// Cross-platform implementation behind the Windows pi.cmd launcher.
// The POSIX launcher remains bin/pi because exec(2) is simpler there.
const { existsSync, realpathSync } = require("node:fs");
const { delimiter, dirname, join, resolve } = require("node:path");
const { spawnSync } = require("node:child_process");

const META_COMMANDS = new Set([
  "install", "remove", "uninstall", "update", "list", "config", "mcp", "auth",
  "--version", "-v", "--help", "-h", "--list-models", "--export",
]);

function samePath(a, b) {
  try { return realpathSync(a).toLowerCase() === realpathSync(b).toLowerCase(); }
  catch { return resolve(a).toLowerCase() === resolve(b).toLowerCase(); }
}

function jsLauncherBeside(shim) {
  // pi.dev's native installer puts pi-launcher.js beside pi.cmd. npm's
  // Windows shim puts the package CLI under node_modules beside the shim.
  // Prefer either JS entry point so arguments are passed directly to Node;
  // running a .cmd through `shell: true` would split the injected system
  // prompt into separate positional prompts at spaces.
  const nativeLauncher = join(dirname(shim), "pi-launcher.js");
  if (existsSync(nativeLauncher)) return nativeLauncher;
  const npmCli = join(dirname(shim), "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
  return existsSync(npmCli) ? npmCli : undefined;
}

function findRealPi() {
  if (process.env.PI_REAL) return process.env.PI_REAL;

  const ownDir = dirname(__filename);
  const names = process.platform === "win32" ? ["pi.cmd", "pi.exe", "pi"] : ["pi"];
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir.replace(/^"|"$/g, ""), name);
      if (!existsSync(candidate) || samePath(candidate, __filename) || samePath(dirname(candidate), ownDir)) continue;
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

function run(target, args) {
  const isJs = /\.[cm]?js$/i.test(target);
  const isBatch = /\.(cmd|bat)$/i.test(target);
  const command = isJs ? process.execPath : target;
  const commandArgs = isJs ? [target, ...args] : args;
  const result = spawnSync(command, commandArgs, {
    stdio: "inherit",
    env: process.env,
    shell: isBatch,
  });
  if (result.error) {
    console.error(`pi (wrapper): failed to start ${target}: ${result.error.message}`);
    process.exit(127);
  }
  process.exit(result.status ?? 1);
}

const realPi = findRealPi();
if (!realPi) {
  console.error("pi (wrapper): real binary not found on PATH. Set PI_REAL explicitly.");
  process.exit(127);
}

const args = process.argv.slice(2);
const hasOwnPrompt = args.some((arg) => arg === "--system-prompt" || arg === "--system-prompt-file");
const promptFile = process.env.PI_PROMPT_FILE || join(process.env.USERPROFILE || process.env.HOME || "", ".pi", "agent", "system-prompt.txt");
const bypass = process.env.PI_NO_SPOOF === "1" || META_COMMANDS.has(args[0]) || hasOwnPrompt || !existsSync(promptFile);

if (bypass) run(realPi, args);
const promptHook = join(dirname(__filename), "anthropic-prompt.ts");
if (!existsSync(promptHook)) {
  console.error(`pi (wrapper): missing ${promptHook}; rerun install.ps1.`);
  process.exit(1);
}
process.env.PI_PROMPT_FILE = promptFile;
run(realPi, ["-e", promptHook, ...args]);
