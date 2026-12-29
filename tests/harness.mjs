#!/usr/bin/env node
// Drives `pi --mode rpc` with slash-command scenarios per extension.
// Auto-replies to confirm/select/input/editor extension_ui_request dialogs so
// interactive dialogs never deadlock. No skip-list — every registered command
// must be exercised.
// Usage: node tests/harness.mjs [extension-name ...]

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const WARMUP_BEFORE_FIRST_PROMPT_MS = 1500;
const DEFAULT_SLEEP_AFTER_PROMPT_MS = 600;
const PER_EXTENSION_HARD_TIMEOUT_MS = 30_000;
const SUBPROCESS_KILL_GRACE_MS = 3000;

const DEFAULT_DIALOG_RESPONSES = {
  confirm: { confirmed: true },
  select: { value: "ok" },
  input: { value: "harness-input" },
  editor: { value: "harness-editor" },
};

const DIALOG_METHODS = new Set(["confirm", "select", "input", "editor"]);
const REPO_ROOT = resolve(import.meta.dirname, "..");

const sc = (name, prompt, opts = {}) => ({
  name,
  prompt,
  sleepMs: opts.sleepMs ?? DEFAULT_SLEEP_AFTER_PROMPT_MS,
  streaming: opts.streaming ?? null,
  expectNotifyContains: opts.expectNotifyContains ?? null,
  expectNotifyType: opts.expectNotifyType ?? null,
});

const ALL = {
  "goal-mode": {
    name: "goal-mode",
    extraFlags: [],
    dialogResponses: {},
    scenarios: [
      sc("show empty", "/goal", { expectNotifyContains: "No active goal" }),
      sc("set objective", "/goal hardening sanity"),
      sc("show after set", "/goal", { streaming: "steer", expectNotifyContains: "hardening sanity" }),
      sc("budget 1k", "/goal budget 1k", { streaming: "steer", expectNotifyContains: "1.0k" }),
      sc("invalid budget", "/goal budget abc", { streaming: "steer", expectNotifyContains: "Invalid budget", expectNotifyType: "warning" }),
      sc("budget 2.5m", "/goal budget 2.5m", { streaming: "steer", expectNotifyContains: "2500k" }),
      sc("budget clear", "/goal budget none", { streaming: "steer", expectNotifyContains: "cleared" }),
      sc("budget zero-clears", "/goal budget 0", { streaming: "steer", expectNotifyContains: "cleared" }),
      sc("budget off", "/goal budget off", { streaming: "steer", expectNotifyContains: "cleared" }),
      sc("pause", "/goal pause", { streaming: "steer", expectNotifyContains: "paused" }),
      sc("resume", "/goal resume", { streaming: "steer", expectNotifyContains: "active" }),
      sc("pause again", "/goal pause", { streaming: "steer", expectNotifyContains: "paused" }),
      sc("unpause alias", "/goal unpause", { streaming: "steer", expectNotifyContains: "active" }),
      sc("block alias", "/goal block stuck on X", { streaming: "steer", expectNotifyContains: "blocked" }),
      sc("resume from block", "/goal resume", { streaming: "steer", expectNotifyContains: "active" }),
      sc("blocked subcmd", "/goal blocked still stuck", { streaming: "steer", expectNotifyContains: "blocked" }),
      sc("complete alias", "/goal complete shipped", { streaming: "steer", expectNotifyContains: "complete" }),
      sc("set again", "/goal second goal", { streaming: "steer" }),
      sc("done", "/goal done shipped", { streaming: "steer", expectNotifyContains: "complete" }),
      sc("set for clear-test", "/goal third goal", { streaming: "steer" }),
      sc("remove alias", "/goal remove", { streaming: "steer", expectNotifyContains: "cleared" }),
      sc("clear idempotent", "/goal clear", { streaming: "steer", expectNotifyContains: "cleared" }),
      sc("set for delete-test", "/goal fourth", { streaming: "steer" }),
      sc("delete alias", "/goal delete", { streaming: "steer", expectNotifyContains: "cleared" }),
      sc("huge objective", `/goal ${"x".repeat(5000)}`, { expectNotifyContains: "too long", expectNotifyType: "warning" }),
    ],
  },
  subagents: {
    name: "subagents",
    extraFlags: [],
    dialogResponses: {},
    scenarios: [
      sc("ls empty", "/subagents", { expectNotifyContains: "No active sub-agents" }),
      sc("ls alias", "/subagents ls", { expectNotifyContains: "No active sub-agents" }),
      sc("status alias", "/subagents status", { expectNotifyContains: "No active sub-agents" }),
      sc("unknown sub", "/subagents notreal", { expectNotifyContains: "Unknown subcommand" }),
      sc("cap valid", "/subagents cap 4", { expectNotifyContains: "4" }),
      sc("cap zero", "/subagents cap 0", { expectNotifyContains: "Invalid" }),
      sc("cap huge", "/subagents cap 999999", { expectNotifyContains: "Invalid" }),
      sc("cap non-numeric", "/subagents cap abc", { expectNotifyContains: "Invalid" }),
      sc("abort none", "/subagents abort", { expectNotifyContains: "No matching" }),
      sc("kill alias none", "/subagents kill", { expectNotifyContains: "No matching" }),
      sc("fire missing", "/subagents fire /tmp/does-not-exist.json", { expectNotifyContains: "failed", expectNotifyType: "error" }),
      sc("fire no path", "/subagents fire", { expectNotifyContains: "Usage" }),
    ],
  },
  compaction: {
    name: "compaction",
    extraFlags: [],
    dialogResponses: {},
    scenarios: [
      sc("show", "/compaction", { expectNotifyContains: "enabled:" }),
      sc("off", "/compaction off", { expectNotifyContains: "compaction OFF" }),
      sc("on", "/compaction on", { expectNotifyContains: "compaction ON" }),
      sc("trigger off", "/compaction trigger off", { expectNotifyContains: "trigger = off" }),
      sc("trigger on", "/compaction trigger on", { expectNotifyContains: "trigger = on" }),
      sc("diet off", "/compaction diet off", { expectNotifyContains: "diet = off" }),
      sc("diet on", "/compaction diet on", { expectNotifyContains: "diet = on" }),
      sc("fraction", "/compaction fraction 0.75", { expectNotifyContains: "fraction = 0.75" }),
      sc("invalid fraction", "/compaction fraction 1", { expectNotifyContains: "Usage", expectNotifyType: "warning" }),
      sc("mode", "/compaction mode tear-out", { expectNotifyContains: "mode = tear-out" }),
      sc("max", "/compaction max 8192", { expectNotifyContains: "max result bytes = 8192" }),
      sc("model", "/compaction model google/gemini-2.5-pro", { expectNotifyContains: "summary model = google/gemini-2.5-pro" }),
      sc("model clear", "/compaction model clear", { expectNotifyContains: "summary model = (session model)" }),
      sc("thinking", "/compaction thinking off", { expectNotifyContains: "thinking = off" }),
      sc("unknown", "/compaction bogus", { expectNotifyContains: "Unknown subcommand", expectNotifyType: "warning" }),
    ],
  },
  "background-procs": {
    name: "background-procs",
    extraFlags: [],
    dialogResponses: {},
    scenarios: [
      sc("ps empty", "/ps", { expectNotifyContains: "No tracked background processes" }),
      sc("stop no arg", "/stop", { expectNotifyContains: "Usage" }),
      sc("stop unknown", "/stop bg-999", { expectNotifyContains: "No tracked" }),
      sc("stop all empty", "/stop all", { expectNotifyContains: "No tracked" }),
      sc("bg cleanup", "/bg cleanup", { expectNotifyContains: "Purged" }),
      sc("bg prune alias", "/bg prune", { expectNotifyContains: "Purged" }),
      sc("bg no sub", "/bg", { expectNotifyContains: "Usage" }),
      sc("bg unknown sub", "/bg notreal", { expectNotifyContains: "Usage" }),
    ],
  },
  "context-diet": {
    name: "context-diet",
    extraFlags: ["--no-extensions", "--extension", join(REPO_ROOT, "agent", "extensions", "context-diet.ts")],
    dialogResponses: {},
    scenarios: [
      sc("show default", "/context-diet", { expectNotifyContains: "enabled:           true" }),
      sc("status alias", "/context-diet status", { expectNotifyContains: "calls processed" }),
      sc("off", "/context-diet off", { expectNotifyContains: "OFF" }),
      sc("disable alias", "/context-diet disable", { expectNotifyContains: "OFF" }),
      sc("on", "/context-diet on", { expectNotifyContains: "ON" }),
      sc("enable alias", "/context-diet enable", { expectNotifyContains: "ON" }),
      sc("mode tear-out", "/context-diet mode tear-out", { expectNotifyContains: "mode = tear-out" }),
      sc("mode compress", "/context-diet mode compress", { expectNotifyContains: "mode = compress" }),
      sc("mode invalid", "/context-diet mode wrongthing", { expectNotifyContains: "Usage", expectNotifyType: "warning" }),
      sc("keep valid", "/context-diet keep 5", { expectNotifyContains: "keep recent turns = 5" }),
      sc("keep zero", "/context-diet keep 0", { expectNotifyContains: "keep recent turns = 0" }),
      sc("keep invalid", "/context-diet keep abc", { expectNotifyContains: "Usage", expectNotifyType: "warning" }),
      sc("max valid", "/context-diet max 16384", { expectNotifyContains: "max result bytes = 16384" }),
      sc("max too small", "/context-diet max 10", { expectNotifyContains: "Usage", expectNotifyType: "warning" }),
      sc("head valid", "/context-diet head 1024", { expectNotifyContains: "head bytes = 1024" }),
      sc("head invalid", "/context-diet head -5", { expectNotifyContains: "Usage", expectNotifyType: "warning" }),
      sc("tail valid", "/context-diet tail 512", { expectNotifyContains: "tail bytes = 512" }),
      sc("tail invalid", "/context-diet tail xyz", { expectNotifyContains: "Usage", expectNotifyType: "warning" }),
      sc("errors preserve", "/context-diet errors preserve", { expectNotifyContains: "preserve errors = true" }),
      sc("errors keep alias", "/context-diet errors keep", { expectNotifyContains: "preserve errors = true" }),
      sc("errors trim", "/context-diet errors trim", { expectNotifyContains: "preserve errors = false" }),
      sc("errors compress alias", "/context-diet errors compress", { expectNotifyContains: "preserve errors = false" }),
      sc("errors invalid", "/context-diet errors wrong", { expectNotifyContains: "Usage", expectNotifyType: "warning" }),
      sc("reset stats", "/context-diet reset", { expectNotifyContains: "reset" }),
      sc("unknown sub", "/context-diet notreal", { expectNotifyContains: "Unknown subcommand", expectNotifyType: "warning" }),
    ],
  },
  guardian: {
    name: "guardian",
    extraFlags: [],
    dialogResponses: {},
    scenarios: [
      sc("guardian", "/guardian", { sleepMs: 1500, expectNotifyContains: "execpolicy" }),
      sc("fleet alias", "/fleet", { sleepMs: 1500, expectNotifyContains: "banned" }),
      sc("done with arg", "/done smoke test", { sleepMs: 1500, expectNotifyContains: "smoke test" }),
      sc("done no arg", "/done", { sleepMs: 1500, expectNotifyContains: "dispatch complete" }),
      sc("halt with arg", "/halt smoke", { sleepMs: 800, expectNotifyContains: "HALT", expectNotifyType: "warning" }),
      sc("halt no arg", "/halt", { sleepMs: 800, expectNotifyContains: "HALT", expectNotifyType: "warning" }),
    ],
  },
};

function piCommand() {
  if (process.platform !== "win32") return ["pi"];
  const launcher = join(homedir(), ".pi", "agent", "bin", "pi-launcher.js");
  if (existsSync(launcher)) return [process.execPath, launcher];
  const appdata = process.env.APPDATA;
  if (appdata) {
    const cli = join(appdata, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
    if (existsSync(cli)) return [process.execPath, cli];
  }
  return ["pi"];
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runExtensionTest(extTest) {
  const failures = [];
  const cwd = mkdtempSync(join(tmpdir(), `pi-harden-${extTest.name}-`));
  const outPath = join(cwd, "rpc.out");

  try {
    const [cmd, ...prefix] = piCommand();
    const rpcArgs = [
      ...prefix,
      "--mode",
      "rpc",
      "--no-context-files",
      "--no-tools",
      ...extTest.extraFlags,
      "--session-dir",
      join(cwd, ".pi"),
    ];
    const cleanEnv = { ...process.env };
    delete cleanEnv.PI_GUARDIAN_LOADED;
    cleanEnv.PI_NO_SPOOF = "1";
    cleanEnv.PI_OFFLINE = "1";

    const proc = spawn(cmd, rpcArgs, {
      cwd,
      env: cleanEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const capturedLines = [];
    let buf = "";

    const writeStdin = (obj) => {
      try {
        if (proc.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
          proc.stdin.write(`${JSON.stringify(obj)}\n`);
        }
      } catch {
        /* broken pipe */
      }
    };

    const onOutput = (chunk) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        capturedLines.push(`${line}\n`);
        if (line.trim()) {
          let obj = null;
          try { obj = JSON.parse(line); } catch { obj = null; }
          if (obj && obj.type === "extension_ui_request" && DIALOG_METHODS.has(obj.method) && obj.id) {
            const payload = {
              ...(DEFAULT_DIALOG_RESPONSES[obj.method] || {}),
              ...(extTest.dialogResponses[obj.method] || {}),
            };
            writeStdin({ type: "extension_ui_response", id: obj.id, ...payload });
          }
        }
        nl = buf.indexOf("\n");
      }
    };

    proc.stdout.on("data", onOutput);
    proc.stderr.on("data", onOutput);

    const scenarioBudgetMs =
      WARMUP_BEFORE_FIRST_PROMPT_MS
      + extTest.scenarios.reduce((acc, s) => acc + s.sleepMs, 0)
      + 2000;
    const budgetMs = Math.max(PER_EXTENSION_HARD_TIMEOUT_MS, Math.round(scenarioBudgetMs * 1.5));

    let timedOut = false;
    const killTimer = setTimeout(() => {
      timedOut = true;
      failures.push(`subprocess did not exit within ${Math.round(budgetMs / 1000)}s; killing`);
      try { proc.kill("SIGTERM"); } catch { /* ignore */ }
      setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      }, SUBPROCESS_KILL_GRACE_MS).unref?.();
    }, budgetMs);
    killTimer.unref?.();

    const feedPromise = (async () => {
      await sleep(WARMUP_BEFORE_FIRST_PROMPT_MS);
      for (const s of extTest.scenarios) {
        if (timedOut || proc.exitCode !== null) break;
        const rpc = { id: s.name, type: "prompt", message: s.prompt };
        if (s.streaming !== null) rpc.streamingBehavior = s.streaming;
        writeStdin(rpc);
        await sleep(s.sleepMs);
      }
      writeStdin({ id: "final-abort", type: "abort" });
      await sleep(300);
      try { proc.stdin.end(); } catch { /* ignore */ }
    })();

    await new Promise((res) => proc.once("close", res));
    clearTimeout(killTimer);
    await feedPromise.catch((e) => failures.push(`writer exception: ${e.message}`));
    if (buf.trim()) capturedLines.push(`${buf}\n`);
    writeFileSync(outPath, capturedLines.join(""), "utf8");

    const extErrors = [];
    const notifies = [];
    for (const raw of capturedLines) {
      let obj = null;
      try { obj = JSON.parse(raw); } catch { continue; }
      if (!obj || typeof obj !== "object") continue;
      if (obj.type === "extension_error") extErrors.push(obj);
      if (obj.method === "notify") notifies.push(obj);
    }

    for (const err of extErrors) {
      failures.push(`extension_error ${err.extensionPath || "?"}: ${String(err.error || "").slice(0, 200)}`);
    }
    for (const s of extTest.scenarios) {
      if (s.expectNotifyContains === null) continue;
      const hit = notifies.some((n) => String(n.message || "").includes(s.expectNotifyContains));
      if (!hit) {
        failures.push(`scenario ${JSON.stringify(s.name)}: expected notify containing ${JSON.stringify(s.expectNotifyContains)} not found`);
      }
    }
    return { ok: failures.length === 0, failures, notifies: notifies.length };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function main() {
  const selected = process.argv.slice(2);
  const names = selected.length > 0 ? selected : Object.keys(ALL);
  let passCount = 0;
  let failCount = 0;
  const failures = [];

  for (const name of names) {
    if (!ALL[name]) {
      process.stderr.write(`unknown extension: ${name}\n`);
      continue;
    }
    const extTest = ALL[name];
    process.stdout.write(`\n=== ${extTest.name} (${extTest.scenarios.length} scenarios) ===\n`);
    const t0 = Date.now();
    const res = await runExtensionTest(extTest);
    const dt = ((Date.now() - t0) / 1000).toFixed(1);
    if (res.ok) {
      passCount += 1;
      process.stdout.write(`  PASS  ${dt}s  (${res.notifies} notifies captured)\n`);
    } else {
      failCount += 1;
      failures.push([extTest.name, res.failures]);
      process.stdout.write(`  FAIL  ${dt}s  (${res.failures.length} issues)\n`);
      for (const r of res.failures) process.stdout.write(`     - ${r}\n`);
    }
  }

  process.stdout.write(`\n=== summary ===\n  passed: ${passCount}\n  failed: ${failCount}\n`);
  if (failCount > 0) {
    process.stdout.write(`  failing: ${JSON.stringify(failures.map(([n]) => n))}\n`);
  }
  process.exit(failCount === 0 ? 0 : 1);
}

main();
