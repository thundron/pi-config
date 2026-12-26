#!/usr/bin/env node
"use strict";

// Thin launcher for the Antigravity pi-orchestrator MCP plugin.
// Works whether installed via symlink, Windows hardlink, or directly from the
// pi-config repository checkout.

const { existsSync } = require("node:fs");
const { homedir } = require("node:os");
const { join, resolve } = require("node:path");

function resolvePiMcpPath() {
  const candidates = [
    process.env.PI_BIN_DIR ? join(process.env.PI_BIN_DIR, "pi-mcp.cjs") : null,
    join(homedir(), ".local", "bin", "pi-mcp.cjs"),
    resolve(__dirname, "..", "..", "bin", "pi-mcp.cjs"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const mcpPath = resolvePiMcpPath();
if (!mcpPath) {
  process.stderr.write(
    "pi-orchestrator: could not locate pi-mcp.cjs in ~/.local/bin or pi-config/bin; rerun install.ps1 / install.sh.\n",
  );
  process.exit(1);
}

const { runMcpServer } = require(mcpPath);
runMcpServer().then((code) => process.exit(code));
