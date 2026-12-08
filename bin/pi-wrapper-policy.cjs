"use strict";

// Pure policy and path-resolution helpers for the Pi CLI wrappers.
// Kept pure and dependency-injected so every Boolean decision can be verified
// to 100% strict MC/DC.

const path = require("node:path");

const META_SUBCOMMANDS = new Set([
  "install", "remove", "uninstall", "update", "list", "config", "mcp", "auth",
]);

const META_FLAGS = new Set([
  "--version", "-v", "--help", "-h", "--list-models", "--export",
]);

const VALUE_FLAGS = new Set([
  "--mode", "--provider", "--model", "--api-key",
  "--system-prompt", "--system-prompt-file", "--append-system-prompt",
  "--name", "-n", "--session", "--session-id", "--fork", "--session-dir",
  "--models", "--tools", "-t", "--exclude-tools", "-xt", "--thinking",
  "--export", "--extension", "-e", "--skill", "--prompt-template",
  "--theme", "--use-theme", "--tui-mode", "--agent-dir",
]);

const DEFAULT_STDIN_GRACE_MS = 250;
const MIN_STDIN_GRACE_MS = 10;
const MAX_STDIN_GRACE_MS = 10_000;
const MAX_WRAPPER_HOPS = 6;
const MANAGED_PACKAGE_SEGMENTS = ["@earendil-works", "pi-coding-agent"];
const MANAGED_VERSION_RE = /^[0-9A-Za-z._+-]+$/;

function inspectCliArgs(args) {
  let isMeta = args.length > 0 && META_SUBCOMMANDS.has(args[0]);
  let isRpc = false;
  let isPrint = false;
  let hasOwnPrompt = false;
  let hasPromptInput = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      if (i + 1 < args.length) hasPromptInput = true;
      break;
    }
    if (META_FLAGS.has(arg)) {
      isMeta = true;
    }
    if (arg === "--system-prompt" || arg === "--system-prompt-file") {
      hasOwnPrompt = true;
    }
    if (arg === "-p" || arg === "--print") {
      isPrint = true;
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("@") && (!next.startsWith("-") || next.startsWith("---"))) {
        hasPromptInput = true;
        i++;
      }
      continue;
    }
    if (arg === "--mode") {
      const mode = args[i + 1];
      if (mode !== undefined && !mode.startsWith("-")) {
        if (mode === "rpc") isRpc = true;
        else if (mode === "json" || mode === "text") isPrint = true;
        i++;
      }
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      if (i + 1 < args.length) i++;
      continue;
    }
    if (arg.startsWith("@") || !arg.startsWith("-")) {
      hasPromptInput = true;
    }
  }

  return { isMeta, isRpc, isPrint, hasOwnPrompt, hasPromptInput };
}

function shouldBypassPromptHook(input) {
  return input.noSpoof || input.args.isMeta || input.args.hasOwnPrompt || !input.promptFileExists;
}

function classifyStdinHandle(input) {
  if (input.isTTY) return "tty";
  if (input.isFile || input.isCharDevice) return "eof-bounded";
  return "pipe-or-socket";
}

function parseStdinGraceMs(raw) {
  if (raw === undefined || raw === "") return DEFAULT_STDIN_GRACE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < MIN_STDIN_GRACE_MS || parsed > MAX_STDIN_GRACE_MS) {
    return DEFAULT_STDIN_GRACE_MS;
  }
  return Math.trunc(parsed);
}

function decideInitialStdinStrategy(input) {
  if (input.args.isMeta || input.args.isRpc || input.waitForStdin) return "passthrough";
  if (input.stdinKind !== "pipe-or-socket") return "passthrough";
  return "probe-pipe";
}

function decideAfterPipeProbe(input) {
  if (input.receivedData) return "forward-buffered";
  if (input.ended || input.args.isPrint || input.args.hasPromptInput) return "detach-eof";
  return "fail-no-tty";
}

function isValidManagedVersion(version) {
  return version.length > 0 && version !== "." && version !== ".." && MANAGED_VERSION_RE.test(version);
}

function resolveManagedCliPath(launcherPath, deps) {
  if (path.basename(launcherPath).toLowerCase() !== "pi-launcher.js") return undefined;
  const agentDir = path.dirname(path.dirname(launcherPath));
  const installRoot = path.join(agentDir, "install");
  const currentFile = path.join(installRoot, "current-version");
  if (!deps.existsSync(currentFile)) return undefined;

  const currentVersion = deps.readFileSync(currentFile, "utf8").trim();
  if (!isValidManagedVersion(currentVersion)) return undefined;

  const packageDir = path.join(
    installRoot,
    "releases",
    currentVersion,
    "node_modules",
    ...MANAGED_PACKAGE_SEGMENTS,
  );
  const pkgJsonPath = path.join(packageDir, "package.json");
  if (!deps.existsSync(pkgJsonPath)) return undefined;

  let pkg;
  try {
    pkg = JSON.parse(deps.readFileSync(pkgJsonPath, "utf8"));
  } catch {
    return undefined;
  }
  if (!pkg || typeof pkg !== "object") return undefined;

  let binRel;
  if (typeof pkg.bin === "string") {
    binRel = pkg.bin;
  } else if (pkg.bin && typeof pkg.bin === "object" && typeof pkg.bin.pi === "string") {
    binRel = pkg.bin.pi;
  }
  if (!binRel) return undefined;

  const cliPath = path.resolve(packageDir, binRel);
  const rel = path.relative(packageDir, cliPath);
  if (rel.startsWith("..") || path.isAbsolute(rel) || !deps.isFileSync(cliPath)) return undefined;
  return { cliPath, installRoot };
}

function isSubagentCliInvocation(args) {
  return args.length > 0 && args[0] === "subagent";
}

function resolveCliHintMode(args) {
  if (args.length === 0 || META_SUBCOMMANDS.has(args[0])) return undefined;
  let sawHelp = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "--list-models") {
      const next = args[i + 1];
      const filter = next !== undefined && !next.startsWith("-") && !next.startsWith("@") ? next : undefined;
      return { kind: "list-models", filter };
    }
    if (arg === "--help" || arg === "-h") {
      sawHelp = true;
    } else if (VALUE_FLAGS.has(arg) && i + 1 < args.length) {
      i++;
    }
  }
  return sawHelp ? { kind: "help" } : undefined;
}

function canonicalPath(p, realpathSync) {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function pathsEqual(a, b, caseInsensitive) {
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function sameFileInode(a, b, statSync) {
  if (typeof statSync !== "function") return false;
  try {
    const sa = statSync(a, { bigint: true });
    const sb = statSync(b, { bigint: true });
    return sa.ino !== 0n && sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

function isSelfWrapperCandidate(candidate, selfFile, deps) {
  const realCandidate = canonicalPath(candidate, deps.realpathSync);
  const realSelf = canonicalPath(selfFile, deps.realpathSync);
  const ci = deps.caseInsensitive;

  if (pathsEqual(realCandidate, realSelf, ci)) return true;

  // Resolve symlink targets before taking dirname() so ~/.local/bin/pi ->
  // <repo>/bin/pi is recognized as our own wrapper beside <repo>/bin/pi-wrapper.cjs.
  const ownDir = canonicalPath(path.dirname(selfFile), deps.realpathSync);
  const realOwnDir = path.dirname(realSelf);
  const candidateDir = canonicalPath(path.dirname(candidate), deps.realpathSync);
  const realCandidateDir = path.dirname(realCandidate);

  if (pathsEqual(candidateDir, ownDir, ci) || pathsEqual(realCandidateDir, realOwnDir, ci)) {
    return true;
  }

  // Handle installs where ~/.local/bin/pi.cmd and ~/.local/bin/pi-wrapper.cjs are
  // symlinks or NTFS/POSIX hard links pointing to <repo>/bin/pi-wrapper.cjs.
  const siblingWrapper = path.join(path.dirname(candidate), "pi-wrapper.cjs");
  if (!deps.existsSync(siblingWrapper)) return false;
  return (
    pathsEqual(canonicalPath(siblingWrapper, deps.realpathSync), realSelf, ci) ||
    sameFileInode(siblingWrapper, selfFile, deps.statSync)
  );
}

function parseWrapperHops(raw) {
  if (raw === undefined || raw === "") return 0;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) return 0;
  return parsed;
}

function formatDetachedStdinError() {
  return [
    "pi (wrapper): stdin is not a TTY (open pipe with no input), so interactive mode cannot start.",
    "  - Interactive on Windows: run in Windows Terminal (PowerShell / cmd / Git Bash), or set MSYS=enable_pcon / use winpty in Mintty.",
    "  - Non-interactive: pass -p \"<prompt>\" or pipe input on stdin (set PI_STDIN_WAIT=1 to wait for slow piped stdin).",
  ].join("\n");
}

module.exports = {
  DEFAULT_STDIN_GRACE_MS,
  MIN_STDIN_GRACE_MS,
  MAX_STDIN_GRACE_MS,
  MAX_WRAPPER_HOPS,
  inspectCliArgs,
  shouldBypassPromptHook,
  classifyStdinHandle,
  parseStdinGraceMs,
  decideInitialStdinStrategy,
  decideAfterPipeProbe,
  isValidManagedVersion,
  resolveManagedCliPath,
  isSubagentCliInvocation,
  resolveCliHintMode,
  isSelfWrapperCandidate,
  parseWrapperHops,
  formatDetachedStdinError,
};
