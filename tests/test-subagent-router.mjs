#!/usr/bin/env node
// Unit tests for agent/extensions/lib/subagent-router.ts:
//   - bounded O(1) Channel-3 session trajectory tracking
//   - live registry modelsStore synthesis
//   - resolveAutoSubagentRoute (direct, cascade, recon_then_reroute + fallback)

import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildModelsStoreFromRegistry,
	buildSubagentPassiveRouteContext,
	createSessionTrajectoryTracker,
	evaluateSubagentRunawayLimit,
	isSubagentAuthError,
	isSubagentPolicyRefusal,
	previewSubagentRoute,
	recordSubagentProviderHealth,
	resolveAutoSubagentRoute,
} from "../agent/extensions/lib/subagent-router.ts";

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, "..");

// ── 1. Channel-3 session trajectory tracker ──────────────────────────────────
{
	const tr = createSessionTrajectoryTracker();
	tr.onTurnEnd();
	tr.onTurnEnd();
	tr.onToolEnd({ toolName: "edit", path: "src/a.ts", isError: false });
	tr.onToolEnd({ toolName: "edit", path: "src/a.ts", isError: false });
	tr.onToolEnd({ toolName: "edit", path: "src/a.ts", isError: false });
	tr.onToolEnd({ toolName: "bash", command: "npm test", isError: true, errorText: "AssertionError: failed" });
	tr.onToolEnd({ toolName: "bash", command: "rm -rf /", isError: true, errorText: "blocked by execpolicy guardian" });
	tr.onSubagentSettled("error");
	tr.onEscalation();

	const snap1 = tr.snapshot(0.65);
	assert.equal(snap1.priorFailedCount, 1);
	assert.equal(snap1.sessionDigest.turnIndex, 2);
	assert.equal(snap1.sessionDigest.ctxFillRatio, 0.65);
	assert.equal(snap1.sessionDigest.toolErrorStreak, 2);
	assert.equal(snap1.sessionDigest.testFailStreak, 1);
	assert.equal(snap1.sessionDigest.fileEditThrashCount, 1);
	assert.equal(snap1.sessionDigest.guardianBlockCount, 1);
	assert.equal(snap1.sessionDigest.distinctFilesTouched, 1);
	assert.equal(snap1.sessionDigest.escalationCount, 1);
	assert.match(snap1.sessionDigest.lastErrorTail, /guardian/);

	// Passing test command resets testFailStreak & toolErrorStreak; done subagent resets priorFailedCount
	tr.onToolEnd({ toolName: "bash", command: "npm test", isError: false });
	tr.onSubagentSettled("done");
	const snap2 = tr.snapshot(2.0);
	assert.equal(snap2.priorFailedCount, 0);
	assert.equal(snap2.sessionDigest.ctxFillRatio, 1.0);
	assert.equal(snap2.sessionDigest.toolErrorStreak, 0);
	assert.equal(snap2.sessionDigest.testFailStreak, 0);

	tr.reset();
	assert.equal(tr.snapshot().sessionDigest.turnIndex, 0);
}

// ── 2. Registry modelsStore synthesis ────────────────────────────────────────
{
	assert.equal(buildModelsStoreFromRegistry([]), undefined);
	const store = buildModelsStoreFromRegistry([
		{ provider: "openai", id: "gpt-5.4", reasoning: true, contextWindow: 400_000, cost: { input: 2, output: 10, cacheRead: 0.1 } },
		{ provider: "anthropic", id: "claude-opus-4-6", reasoning: true, contextWindow: 1_000_000, cost: { input: 5, output: 25, cacheRead: 0.5 } },
	]);
	assert.equal(store?.openai?.models.length, 1);
	assert.equal(store?.anthropic?.models.length, 1);
}

// ── 3. resolveAutoSubagentRoute against real committed public artifacts ────
const root = mkdtempSync(join(tmpdir(), "pi-subagent-router-test-"));
try {
	const agentDir = join(root, "agent");
	const fleetHome = join(root, "fleet");
	mkdirSync(agentDir, { recursive: true });
	cpSync(resolve(repoRoot, "agent", "router-core.wasm"), join(agentDir, "router-core.wasm"));
	cpSync(resolve(repoRoot, "agent", "router-encoder.json"), join(agentDir, "router-encoder.json"));
	cpSync(resolve(repoRoot, "agent", "router-arms.json"), join(agentDir, "router-arms.json"));
	cpSync(resolve(repoRoot, "agent", "model-routing.json"), join(agentDir, "model-routing.json"));

	const available = [
		{ provider: "openai", id: "gpt-5.4", reasoning: true, contextWindow: 400_000, cost: { input: 2.5, output: 15, cacheRead: 0.25 } },
		{ provider: "google", id: "gemini-3-flash", reasoning: true, contextWindow: 1_000_000, cost: { input: 0.15, output: 0.6, cacheRead: 0.02 } },
	];

	// 3a. Recon-first blocks ambiguous write brief with 0 named files unless fallbackOnAbstain is set
	const recon = resolveAutoSubagentRoute({
		instruction: "Redesign the entire architecture strategy",
		role: "worker",
		agentDir,
		fleetHome,
		skipAuthCheck: true,
		availableModels: available,
	});
	assert.equal(recon.ok, false);
	assert.match(recon.message, /recon_then_reroute/);

	// 3b. With fallbackOnAbstain=true, returns safest fallback arm cleanly
	const reconFb = resolveAutoSubagentRoute({
		instruction: "Redesign the entire architecture strategy",
		role: "worker",
		fallbackOnAbstain: true,
		agentDir,
		fleetHome,
		skipAuthCheck: true,
		availableModels: available,
	});
	assert.equal(reconFb.ok, true, reconFb.ok ? "" : reconFb.message);
	assert.equal(reconFb.usedFallback, true);
	assert.ok(reconFb.model);

	// 3c. Explicit file + verify_cmd resolves cleanly via WASM IRT (direct or verified cascade)
	const routed = resolveAutoSubagentRoute({
		instruction: "Fix off-by-one parsing bug in src/parser.ts",
		role: "worker",
		verifyCmd: "npm test",
		agentDir,
		fleetHome,
		skipAuthCheck: true,
		availableModels: available,
	});
	assert.equal(routed.ok, true, routed.ok ? "" : routed.message);
	assert.equal(routed.routeResult.mode, "wasm_irt");
	assert.ok(routed.routeResult.decision === "direct" || routed.routeResult.decision === "cascade");

	// 4. previewSubagentRoute, runaway limit helper, auth error detector, and provider-health failover
	const preview = previewSubagentRoute({
		instruction: "Fix off-by-one parsing bug in src/parser.ts",
		role: "worker",
		verifyCmd: "npm test",
		explain: true,
		agentDir,
		fleetHome,
		availableModels: available,
	});
	assert.equal(preview.ok, true);
	assert.match(preview.text, /Decision:/);

	assert.equal(isSubagentAuthError("HTTP 401 Unauthorized: token expired"), true);
	assert.equal(isSubagentAuthError("TypeError: undefined is not a function"), false);
	assert.equal(isSubagentPolicyRefusal("Codex error: This content was flagged for possible cybersecurity risk."), true);
	assert.equal(isSubagentPolicyRefusal("TypeError: undefined is not a function"), false);
	assert.equal(
		evaluateSubagentRunawayLimit({ costUsd: 0.5, turns: 12, errorStreak: 0 }, { maxTurns: 12 }).status,
		"turn_limit",
	);
	assert.equal(
		evaluateSubagentRunawayLimit({ costUsd: 1.5, turns: 2, errorStreak: 0 }, { budgetUsd: 1.0 }).status,
		"budget_exceeded",
	);
	assert.equal(
		evaluateSubagentRunawayLimit({ costUsd: 0.1, turns: 2, errorStreak: 4 }, { maxErrorStreak: 4 }).status,
		"stalled",
	);

	// Mark openai unhealthy in isolated provider-health.json -> auto route must fail over to google
	recordSubagentProviderHealth("openai", "auth_failed", "401 expired", fleetHome);
	const failover = resolveAutoSubagentRoute({
		instruction: "Fix off-by-one parsing bug in src/parser.ts",
		role: "worker",
		verifyCmd: "npm test",
		fallbackOnAbstain: true,
		agentDir,
		fleetHome,
		skipAuthCheck: true,
		availableModels: available,
	});
	assert.equal(failover.ok, true, failover.ok ? "" : failover.message);
	assert.equal(failover.provider, "google", `expected failover to google, got ${failover.provider}`);

	// 5. buildSubagentPassiveRouteContext encodes explicit-model verified tasks without routing overhead
	const passiveCtx = buildSubagentPassiveRouteContext({
		instruction: "Fix off-by-one parsing bug in src/parser.ts",
		role: "worker",
		verifyCmd: "npm test",
		agentDir,
	});
	assert.ok(passiveCtx);
	assert.equal(passiveCtx.mode, "wasm_irt");
	assert.equal(passiveCtx.decision, "explicit");
	assert.ok(Array.isArray(passiveCtx.phi) && passiveCtx.phi.length === 16);
	assert.ok(Array.isArray(passiveCtx.sfPhi) && passiveCtx.sfPhi.length === 8);

	console.log("✓ subagent-router bridge (Channel-3 trajectory, registry synthesis, WASM auto routing, auth failover, passive calibration, runaway helpers) passed");
} finally {
	rmSync(root, { recursive: true, force: true });
}
