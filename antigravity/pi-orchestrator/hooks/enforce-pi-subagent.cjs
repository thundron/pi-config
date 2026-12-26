#!/usr/bin/env node
"use strict";

// Antigravity PreToolUse hook: redirects native subagent/swarm/workflow calls
// to Pi Orchestrator MCP tools while keeping native browser and image-generator
// subagents allowed. Emits strict protojson on stdout and exits 0.

const { existsSync } = require("node:fs");
const { homedir } = require("node:os");
const { join, resolve } = require("node:path");

const MAX_STDIN_BYTES = 1024 * 1024;

function resolvePolicyPath() {
  const candidates = [
    process.env.PI_BIN_DIR ? join(process.env.PI_BIN_DIR, "pi-mcp-policy.cjs") : null,
    join(homedir(), ".local", "bin", "pi-mcp-policy.cjs"),
    resolve(__dirname, "..", "..", "..", "bin", "pi-mcp-policy.cjs"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function readStdinBounded() {
  return new Promise((resolveRead) => {
    const chunks = [];
    let total = 0;
    let truncated = false;
    process.stdin.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (total + buf.length > MAX_STDIN_BYTES) {
        truncated = true;
        return;
      }
      chunks.push(buf);
      total += buf.length;
    });
    process.stdin.once("end", () => {
      resolveRead(truncated ? "" : Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.once("error", () => resolveRead(""));
  });
}

async function main() {
  const policyPath = resolvePolicyPath();
  if (!policyPath) {
    process.stdout.write('{"decision":"allow"}\n');
    return;
  }
  const { evaluateAntigravityPreToolUse } = require(policyPath);
  const raw = await readStdinBounded();
  let payload = null;
  if (raw.trim().length > 0) {
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = null;
    }
  }
  const decision = evaluateAntigravityPreToolUse(payload, {
    allowNativeEnv: process.env.PI_ALLOW_NATIVE_AGENTS,
  });
  process.stdout.write(`${JSON.stringify(decision)}\n`);
}

main()
  .then(() => process.exit(0))
  .catch(() => {
    process.stdout.write('{"decision":"allow"}\n');
    process.exit(0);
  });
