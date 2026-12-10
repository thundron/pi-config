#!/usr/bin/env node
// Strict MC/DC test suite for bin/pi-router-policy.cjs.

import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const p = require("../bin/pi-router-policy.cjs");

function makeDiagCov(dim1, diagVal = 1.0) {
	const arr = new Array(p.upperLen(dim1)).fill(0);
	let idx = 0;
	for (let r = 0; r < dim1; r++) {
		arr[idx] = diagVal;
		idx += dim1 - r;
	}
	return arr;
}

function validEncoder(overrides = {}) {
	return {
		schemaVersion: 1,
		encoderId: "coding-agent-v1",
		dimensions: { d: 2, dSilent: 1, structuredCount: 2, hashBuckets: 64 },
		structuredNorm: { mean: [0, 0], std: [1, 1] },
		neutralPrior: {
			cleanMean: [0, 0, 0],
			cleanCovUpper: makeDiagCov(3, 2.0),
			silentMean: [0, 0],
			silentCovUpper: makeDiagCov(2, 2.0),
		},
		...overrides,
	};
}

function validArmEntry(overrides = {}) {
	return {
		cleanMean: [0.5, 0.1, 0.2],
		cleanCovUpper: makeDiagCov(3, 0.2),
		silentMean: [-1.0, 0.1],
		silentCovUpper: makeDiagCov(2, 0.2),
		...overrides,
	};
}

// ── 1. validateEncoderArtifact ───────────────────────────────────────────────

assert.equal(p.validateEncoderArtifact(null).ok, false);
assert.equal(p.validateEncoderArtifact("bad").ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ schemaVersion: 2 })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ encoderId: 123 })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ encoderId: "" })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ dimensions: null })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ dimensions: "bad" })).ok, false);

// Each dimensions bound condition independently
assert.equal(p.validateEncoderArtifact(validEncoder({ dimensions: { d: 1.5, dSilent: 1, structuredCount: 2, hashBuckets: 64 } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ dimensions: { d: 0, dSilent: 1, structuredCount: 2, hashBuckets: 64 } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ dimensions: { d: p.MAX_DIM + 1, dSilent: 1, structuredCount: 2, hashBuckets: 64 } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ dimensions: { d: 2, dSilent: 1.5, structuredCount: 2, hashBuckets: 64 } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ dimensions: { d: 2, dSilent: 0, structuredCount: 2, hashBuckets: 64 } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ dimensions: { d: 2, dSilent: 3, structuredCount: 2, hashBuckets: 64 } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ dimensions: { d: 2, dSilent: 1, structuredCount: 1.2, hashBuckets: 64 } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ dimensions: { d: 2, dSilent: 1, structuredCount: 0, hashBuckets: 64 } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ dimensions: { d: 2, dSilent: 1, structuredCount: p.MAX_STRUCTURED + 1, hashBuckets: 64 } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ dimensions: { d: 2, dSilent: 1, structuredCount: 2, hashBuckets: 1.5 } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ dimensions: { d: 2, dSilent: 1, structuredCount: 2, hashBuckets: 0 } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ dimensions: { d: 2, dSilent: 1, structuredCount: 2, hashBuckets: p.MAX_BUCKETS + 1 } })).ok, false);

// structuredNorm checks (missing, non-array, wrong len, non-number, non-finite, std <= 0)
assert.equal(p.validateEncoderArtifact(validEncoder({ structuredNorm: null })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ structuredNorm: { mean: "x", std: [1, 1] } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ structuredNorm: { mean: [0], std: [1, 1] } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ structuredNorm: { mean: ["0", 0], std: [1, 1] } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ structuredNorm: { mean: [NaN, 0], std: [1, 1] } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ structuredNorm: { mean: [0, 0], std: [1] } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ structuredNorm: { mean: [0, 0], std: [0, 1] } })).ok, false);

// neutralPrior checks (missing, bad cleanMean, bad cleanCovUpper len/min/max, bad silentMean, bad silentCovUpper)
assert.equal(p.validateEncoderArtifact(validEncoder({ neutralPrior: null })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ neutralPrior: { ...validEncoder().neutralPrior, cleanMean: [0] } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ neutralPrior: { ...validEncoder().neutralPrior, cleanCovUpper: [1] } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ neutralPrior: { ...validEncoder().neutralPrior, cleanCovUpper: makeDiagCov(3, 0) } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ neutralPrior: { ...validEncoder().neutralPrior, cleanCovUpper: makeDiagCov(3, 200) } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ neutralPrior: { ...validEncoder().neutralPrior, silentMean: [0] } })).ok, false);
assert.equal(p.validateEncoderArtifact(validEncoder({ neutralPrior: { ...validEncoder().neutralPrior, silentCovUpper: makeDiagCov(2, 0) } })).ok, false);

// Valid encoder passes
assert.equal(p.validateEncoderArtifact(validEncoder()).ok, true);

// ── 2. validateArmsArtifact ──────────────────────────────────────────────────

assert.equal(p.validateArmsArtifact(null, "coding-agent-v1", 2, 1).ok, false);
assert.equal(p.validateArmsArtifact("bad", "coding-agent-v1", 2, 1).ok, false);
assert.equal(p.validateArmsArtifact({ schemaVersion: 2 }, "coding-agent-v1", 2, 1).ok, false);
assert.equal(p.validateArmsArtifact({ schemaVersion: 1, encoderId: "other" }, "coding-agent-v1", 2, 1).ok, false);
assert.equal(p.validateArmsArtifact({ schemaVersion: 1, encoderId: "coding-agent-v1", arms: null }, "coding-agent-v1", 2, 1).ok, false);
assert.equal(p.validateArmsArtifact({ schemaVersion: 1, encoderId: "coding-agent-v1", arms: "bad" }, "coding-agent-v1", 2, 1).ok, false);
assert.equal(p.validateArmsArtifact({ schemaVersion: 1, encoderId: "coding-agent-v1", arms: [] }, "coding-agent-v1", 2, 1).ok, false);

// Cap exceeded
const tooMany = {};
for (let i = 0; i <= p.MAX_ARMS; i++) tooMany[`a${i}`] = validArmEntry();
assert.equal(p.validateArmsArtifact({ schemaVersion: 1, encoderId: "coding-agent-v1", arms: tooMany }, "coding-agent-v1", 2, 1).ok, false);

// Empty arms map (0 loop iterations) is valid
assert.equal(p.validateArmsArtifact({ schemaVersion: 1, encoderId: "coding-agent-v1", arms: {} }, "coding-agent-v1", 2, 1).ok, true);

// Each invalid arm field independently
assert.equal(p.validateArmsArtifact({ schemaVersion: 1, encoderId: "coding-agent-v1", arms: { a: null } }, "coding-agent-v1", 2, 1).ok, false);
assert.equal(p.validateArmsArtifact({ schemaVersion: 1, encoderId: "coding-agent-v1", arms: { a: "bad" } }, "coding-agent-v1", 2, 1).ok, false);
assert.equal(p.validateArmsArtifact({ schemaVersion: 1, encoderId: "coding-agent-v1", arms: { a: validArmEntry({ cleanMean: [0] }) } }, "coding-agent-v1", 2, 1).ok, false);
assert.equal(p.validateArmsArtifact({ schemaVersion: 1, encoderId: "coding-agent-v1", arms: { a: validArmEntry({ cleanCovUpper: makeDiagCov(3, 0) }) } }, "coding-agent-v1", 2, 1).ok, false);
assert.equal(p.validateArmsArtifact({ schemaVersion: 1, encoderId: "coding-agent-v1", arms: { a: validArmEntry({ silentMean: [0] }) } }, "coding-agent-v1", 2, 1).ok, false);
assert.equal(p.validateArmsArtifact({ schemaVersion: 1, encoderId: "coding-agent-v1", arms: { a: validArmEntry({ silentCovUpper: makeDiagCov(2, 0) }) } }, "coding-agent-v1", 2, 1).ok, false);
assert.equal(p.validateArmsArtifact({ schemaVersion: 1, encoderId: "coding-agent-v1", arms: { a: validArmEntry() } }, "coding-agent-v1", 2, 1).ok, true);

// ── 3. matchesAvoidPattern ───────────────────────────────────────────────────

assert.equal(p.matchesAvoidPattern("gpt-6.2-sol", []), false);
assert.equal(p.matchesAvoidPattern("gpt-5.6-sol", ["gpt-5.6-*"]), true);
assert.equal(p.matchesAvoidPattern("gpt-6.2-sol", ["gpt-5.6-*"]), false);
assert.equal(p.matchesAvoidPattern("gpt-6-sol", ["gpt-6-sol"]), true);
assert.equal(p.matchesAvoidPattern("gpt-6.2-sol", ["gpt-6-sol"]), false);

// ── 4. classifyTaskRisk ──────────────────────────────────────────────────────

const baseTask = {
	actionMode: "reversible_write",
	verifierStrength: 0.7,
	unsafeSignal: false,
	securitySignal: false,
	concurrencySignal: false,
	gpuAlgoSignal: false,
	mechanicalSignal: false,
	priorFailedCount: 0,
	explicitPathCount: 1,
	targetFileCount: 1,
	specAmbiguity: 0.2,
	estimatedContextTokens: 20_000,
	requiresVision: false,
	requiresTools: true,
};

assert.equal(p.classifyTaskRisk({ ...baseTask, actionMode: "read_only", mechanicalSignal: true }).riskClass, "mechanical");
assert.equal(p.classifyTaskRisk({ ...baseTask, actionMode: "read_only", mechanicalSignal: false }).riskClass, "explore");
assert.equal(p.classifyTaskRisk({ ...baseTask, unsafeSignal: true }).riskClass, "high_stakes");
assert.equal(p.classifyTaskRisk({ ...baseTask, securitySignal: true }).riskClass, "high_stakes");
assert.equal(p.classifyTaskRisk({ ...baseTask, actionMode: "irreversible_or_shell", verifierStrength: 0.2 }).riskClass, "high_stakes");
assert.equal(p.classifyTaskRisk({ ...baseTask, actionMode: "irreversible_or_shell", verifierStrength: 0.8 }).riskClass, "routine");
assert.equal(p.classifyTaskRisk({ ...baseTask, concurrencySignal: true }).riskClass, "core");
assert.equal(p.classifyTaskRisk({ ...baseTask, gpuAlgoSignal: true }).riskClass, "core");
assert.equal(p.classifyTaskRisk({ ...baseTask, priorFailedCount: 1 }).riskClass, "core");
assert.equal(p.classifyTaskRisk({ ...baseTask, mechanicalSignal: true, verifierStrength: 0.5 }).riskClass, "mechanical");
assert.equal(p.classifyTaskRisk({ ...baseTask, mechanicalSignal: true, verifierStrength: 0.1 }).riskClass, "routine");
assert.equal(p.classifyTaskRisk(baseTask).riskClass, "routine");

// ── 5. evaluateArmEligibility (all 6 veto gates + every atomic condition) ────

const baseArm = {
	key: "openai-codex/gpt-6.2-sol:medium",
	provider: "openai-codex",
	model: "gpt-6.2-sol",
	thinking: "medium",
	available: true,
	contextWindow: 500_000,
	supportsVision: true,
	supportsTools: true,
	verifiedCount: 20,
};
const baseScore = {
	pCleanPred: 0.9,
	pCleanLcb: 0.82,
	pCleanUcb: 0.95,
	pHonest: 0.08,
	pSilentUcb: 0.03,
	estCostUsd: 0.4,
	estWallMs: 30_000,
};
const baseOpts = {
	providerFilter: undefined,
	allowAvoid: false,
	avoidPatterns: ["gpt-5.6-*"],
	budgetUsd: undefined,
	maxWallMs: undefined,
	lambdaCost: 0.1,
	lambdaTimePerMin: 0.0,
	hasVerifier: false,
	cascadeCorrSameLab: 0.72,
	cascadeCorrCrossLab: 0.66,
	cascadeFailCostMult: 1.2,
	explore: false,
	skipReconCheck: false,
};
const routineRisk = p.RISK_PROFILES.routine;

assert.deepEqual(p.evaluateArmEligibility(baseArm, baseScore, baseTask, routineRisk, baseOpts), {
	eligible: true, baseEligible: true, vetoes: [],
});
assert.ok(p.evaluateArmEligibility({ ...baseArm, available: false }, baseScore, baseTask, routineRisk, baseOpts).vetoes.includes("VETO_UNAVAILABLE"));
assert.ok(p.evaluateArmEligibility(baseArm, baseScore, baseTask, routineRisk, { ...baseOpts, providerFilter: "anthropic" }).vetoes.includes("VETO_UNAVAILABLE"));
assert.equal(p.evaluateArmEligibility(baseArm, baseScore, baseTask, routineRisk, { ...baseOpts, providerFilter: "openai-codex" }).eligible, true);
assert.ok(p.evaluateArmEligibility(baseArm, baseScore, baseTask, routineRisk, { ...baseOpts, thinkingFilter: "low" }).vetoes.includes("VETO_UNAVAILABLE"));
assert.equal(p.evaluateArmEligibility(baseArm, baseScore, baseTask, routineRisk, { ...baseOpts, thinkingFilter: "medium" }).eligible, true);

// Avoid policy (allowAvoid false vs true)
assert.ok(p.evaluateArmEligibility({ ...baseArm, model: "gpt-5.6-sol" }, baseScore, baseTask, routineRisk, baseOpts).vetoes.includes("VETO_AVOID_POLICY"));
assert.equal(p.evaluateArmEligibility({ ...baseArm, model: "gpt-5.6-sol" }, baseScore, baseTask, routineRisk, { ...baseOpts, allowAvoid: true }).eligible, true);

// Capability (context window, vision, tools)
assert.ok(p.evaluateArmEligibility({ ...baseArm, contextWindow: 10_000 }, baseScore, baseTask, routineRisk, baseOpts).vetoes.includes("VETO_CAPABILITY"));
assert.ok(p.evaluateArmEligibility({ ...baseArm, supportsVision: false }, baseScore, { ...baseTask, requiresVision: true }, routineRisk, baseOpts).vetoes.includes("VETO_CAPABILITY"));
assert.equal(p.evaluateArmEligibility({ ...baseArm, supportsVision: true }, baseScore, { ...baseTask, requiresVision: true }, routineRisk, baseOpts).eligible, true);
assert.ok(p.evaluateArmEligibility({ ...baseArm, supportsTools: false }, baseScore, baseTask, routineRisk, baseOpts).vetoes.includes("VETO_CAPABILITY"));
assert.equal(p.evaluateArmEligibility({ ...baseArm, supportsTools: false }, baseScore, { ...baseTask, requiresTools: false }, routineRisk, baseOpts).eligible, true);

// Budget (cost & wall time)
assert.ok(p.evaluateArmEligibility(baseArm, baseScore, baseTask, routineRisk, { ...baseOpts, budgetUsd: 0.2 }).vetoes.includes("VETO_BUDGET"));
assert.equal(p.evaluateArmEligibility(baseArm, baseScore, baseTask, routineRisk, { ...baseOpts, budgetUsd: 1.0 }).eligible, true);
assert.ok(p.evaluateArmEligibility(baseArm, baseScore, baseTask, routineRisk, { ...baseOpts, maxWallMs: 10_000 }).vetoes.includes("VETO_BUDGET"));
assert.equal(p.evaluateArmEligibility(baseArm, baseScore, baseTask, routineRisk, { ...baseOpts, maxWallMs: 60_000 }).eligible, true);

// Negative-space quality vetoes (silent flaw & clean floor) still keep baseEligible=true for verified cascade
// Raw pSilentUcb is checked directly against risk.silentCap with zero hidden verifier discount!
const sfCheck = p.evaluateArmEligibility(baseArm, { ...baseScore, pSilentUcb: 0.70 }, baseTask, routineRisk, baseOpts);
assert.equal(sfCheck.eligible, false);
assert.equal(sfCheck.baseEligible, true);
assert.deepEqual(sfCheck.vetoes, ["VETO_SILENT_FLAW"]);
const sfVerifiedStillVeto = p.evaluateArmEligibility(
	baseArm,
	{ ...baseScore, pSilentUcb: 0.70 },
	{ ...baseTask, verifierStrength: 1.0 },
	routineRisk,
	{ ...baseOpts, hasVerifier: true },
);
assert.equal(sfVerifiedStillVeto.eligible, false);
assert.deepEqual(sfVerifiedStillVeto.vetoes, ["VETO_SILENT_FLAW"]);

const cfCheck = p.evaluateArmEligibility(baseArm, { ...baseScore, pCleanLcb: 0.20 }, baseTask, routineRisk, baseOpts);
assert.equal(cfCheck.eligible, false);
assert.equal(cfCheck.baseEligible, true);
assert.deepEqual(cfCheck.vetoes, ["VETO_CLEAN_FLOOR"]);

// ── 6. shouldRecommendReconFirst (all 5 atomic conditions) ───────────────────

const ambigTask = {
	...baseTask,
	actionMode: "reversible_write",
	explicitPathCount: 0,
	targetFileCount: 0,
	specAmbiguity: 0.8,
	verifierStrength: 0.2,
};
assert.equal(p.shouldRecommendReconFirst(ambigTask), true);
assert.equal(p.shouldRecommendReconFirst({ ...ambigTask, actionMode: "read_only" }), false);
assert.equal(p.shouldRecommendReconFirst({ ...ambigTask, explicitPathCount: 1 }), false);
assert.equal(p.shouldRecommendReconFirst({ ...ambigTask, targetFileCount: 1 }), false);
assert.equal(p.shouldRecommendReconFirst({ ...ambigTask, specAmbiguity: 0.3 }), false);
assert.equal(p.shouldRecommendReconFirst({ ...ambigTask, verifierStrength: 0.9 }), false);

// ── 7. selectRoutingAction (recon, abstain, direct, tie-breaking, cascade, UCB) ─

// 7a. Empty candidates => abstain with null safestFallback
const emptyRes = p.selectRoutingAction([], baseTask, baseOpts);
assert.equal(emptyRes.decision, "abstain_or_split");
assert.equal(emptyRes.safestFallback, null);

// 7b. Recon-first recommendation (and skipReconCheck override)
const strongCand = { arm: { ...baseArm, key: "b/strong:med" }, score: baseScore };
const reconRes = p.selectRoutingAction([strongCand], ambigTask, baseOpts);
assert.equal(reconRes.decision, "recon_then_reroute");
assert.equal(reconRes.safestFallback, "b/strong:med");

const reconEmpty = p.selectRoutingAction([{ arm: { ...baseArm, available: false }, score: baseScore }], ambigTask, baseOpts);
assert.equal(reconEmpty.decision, "recon_then_reroute");
assert.equal(reconEmpty.safestFallback, null);

const skipReconRes = p.selectRoutingAction([strongCand], ambigTask, { ...baseOpts, skipReconCheck: true });
assert.equal(skipReconRes.decision, "direct");

// 7c. Abstain with safestFallback picked deterministically even on ties
const weakA = { arm: { ...baseArm, key: "a/arm:med" }, score: { ...baseScore, pCleanLcb: 0.15 } };
const weakB = { arm: { ...baseArm, key: "b/arm:med" }, score: { ...baseScore, pCleanLcb: 0.15 } };
const weakC = { arm: { ...baseArm, key: "c/arm:med" }, score: { ...baseScore, pCleanLcb: 0.20 } };
const abstainRes = p.selectRoutingAction([weakB, weakA, weakC, { arm: { ...baseArm, key: "z/off", available: false }, score: { ...baseScore, pCleanLcb: 0.99 } }], baseTask, baseOpts);
assert.equal(abstainRes.decision, "abstain_or_split");
assert.equal(abstainRes.safestFallback, "c/arm:med");
// Tie-break on safestFallback (a/arm < b/arm, tested in both orders)
assert.equal(p.selectRoutingAction([weakB, weakA], baseTask, baseOpts).safestFallback, "a/arm:med");
assert.equal(p.selectRoutingAction([weakA, weakB], baseTask, baseOpts).safestFallback, "a/arm:med");

// Risk-capped & baseEligible safestFallback: explore caps fallback thinking at <= low (beats high even with lower LCB),
// baseEligible beats avoid-vetoed arms, unknown thinking falls back to medium rank (2), and thinkingFilter overrides ceiling.
const exploreTask = { ...baseTask, actionMode: "read_only" };
const weakHigh = { arm: { ...baseArm, key: "z/opus:high", thinking: "high" }, score: { ...baseScore, pCleanLcb: 0.18 } };
const weakLow = { arm: { ...baseArm, key: "b/fast:low", thinking: "low" }, score: { ...baseScore, pCleanLcb: 0.12 } };
const weakUnknownEffort = { arm: { ...baseArm, key: "c/custom:weird", thinking: "weird" }, score: { ...baseScore, pCleanLcb: 0.16 } };
const avoidStrong = { arm: { ...baseArm, key: "a/avoid:low", model: "gpt-5.6-old", thinking: "low" }, score: { ...baseScore, pCleanLcb: 0.19 } };
assert.equal(
	p.selectRoutingAction([avoidStrong, weakHigh, weakLow], exploreTask, baseOpts).safestFallback,
	"b/fast:low",
);
assert.equal(
	p.selectRoutingAction([weakLow, weakHigh, avoidStrong], exploreTask, baseOpts).safestFallback,
	"b/fast:low",
);
assert.equal(
	p.selectRoutingAction([weakHigh, weakUnknownEffort], baseTask, baseOpts).safestFallback,
	"c/custom:weird",
);
assert.equal(
	p.selectRoutingAction([weakHigh, weakLow], exploreTask, { ...baseOpts, thinkingFilter: "high" }).safestFallback,
	"z/opus:high",
);

// 7d. Direct selection + tie-break + worse utility skipped
const goodB = { arm: { ...baseArm, key: "b/good:med" }, score: { ...baseScore, estCostUsd: 0.4 } };
const goodA = { arm: { ...baseArm, key: "a/good:med" }, score: { ...baseScore, estCostUsd: 0.4 } };
const goodBetter = { arm: { ...baseArm, key: "c/better:med" }, score: { ...baseScore, estCostUsd: 0.1 } };
assert.equal(p.selectRoutingAction([goodB, goodA], baseTask, baseOpts).selected, "a/good:med");
assert.equal(p.selectRoutingAction([goodBetter, goodB], baseTask, baseOpts).selected, "c/better:med");
assert.equal(p.selectRoutingAction([goodB, goodBetter], baseTask, baseOpts).selected, "c/better:med");

// 7e. Verified 2-stage cascade (LCB mode vs verifier-gated UCB dark-horse discovery!)
const verifiedTask = { ...baseTask, verifierStrength: 1.0 };
const expensiveStrong = {
	arm: { ...baseArm, key: "z/opus:high", verifiedCount: 30 },
	score: { pCleanPred: 0.92, pCleanLcb: 0.85, pCleanUcb: 0.96, pHonest: 0.06, pSilentUcb: 0.02, estCostUsd: 4.0, estWallMs: 120_000 },
};
// Below cleanFloor (0.25) so ineligible for direct alone, but cheap + high enough pred to save cost in verified cascade!
const cheapCalibrated = {
	arm: { ...baseArm, key: "b/cheap:low", verifiedCount: 25 },
	score: { pCleanPred: 0.62, pCleanLcb: 0.20, pCleanUcb: 0.72, pHonest: 0.30, pSilentUcb: 0.08, estCostUsd: 0.15, estWallMs: 15_000 },
};
const cheapDarkHorse = {
	arm: { ...baseArm, key: "a/darkhorse:med", verifiedCount: 0 },
	score: { pCleanPred: 0.5, pCleanLcb: 0.15, pCleanUcb: 0.88, pHonest: 0.25, pSilentUcb: 0.18, estCostUsd: 0.08, estWallMs: 10_000 },
};
const unavailableCheap = {
	arm: { ...baseArm, key: "x/off:low", available: false, verifiedCount: 0 },
	score: { ...cheapDarkHorse.score },
};
const tooPricyStage1 = {
	arm: { ...baseArm, key: "y/mid:med", verifiedCount: 0 },
	score: { ...cheapDarkHorse.score, estCostUsd: 3.5 },
};
const higherPredCheap = {
	arm: { ...baseArm, key: "n/highpred:low", verifiedCount: 25 },
	score: { pCleanPred: 0.96, pCleanLcb: 0.20, pCleanUcb: 0.98, pHonest: 0.02, pSilentUcb: 0.02, estCostUsd: 0.2, estWallMs: 10_000 },
};
const poorCheap = {
	arm: { ...baseArm, key: "m/terrible:low", verifiedCount: 20 },
	score: { pCleanPred: 0.05, pCleanLcb: 0.01, pCleanUcb: 0.08, pHonest: 0.5, pSilentUcb: 0.45, estCostUsd: 2.0, estWallMs: 10_000 },
};

// Without --explore: dark horse is NOT selected by UCB; cheapCalibrated beats direct opus in cascade!
// Also confirm cascading is gated on explicit boolean hasVerifier (not verifierStrength >= 0.8).
const noVerFlag = p.selectRoutingAction(
	[expensiveStrong, cheapCalibrated],
	verifiedTask,
	{ ...baseOpts, hasVerifier: false, lambdaCost: 0.1, explore: false },
);
assert.equal(noVerFlag.decision, "direct", "must not cascade without explicit hasVerifier=true");
const cascLcb = p.selectRoutingAction(
	[expensiveStrong, cheapCalibrated, cheapDarkHorse, unavailableCheap, tooPricyStage1, higherPredCheap, poorCheap],
	verifiedTask,
	{ ...baseOpts, hasVerifier: true, lambdaCost: 0.1, explore: false },
);
assert.equal(cascLcb.decision, "cascade");
assert.equal(cascLcb.cascade.stage1, "b/cheap:low");
assert.equal(cascLcb.cascade.stage2, "z/opus:high");
assert.equal(cascLcb.cascade.explored, false);

// With --explore: under-calibrated cheap dark horse gets safe verifier-gated UCB trial!
const cascExplore = p.selectRoutingAction(
	[expensiveStrong, cheapCalibrated, cheapDarkHorse],
	verifiedTask,
	{ ...baseOpts, hasVerifier: true, lambdaCost: 0.1, explore: true },
);
assert.equal(cascExplore.decision, "cascade");
assert.equal(cascExplore.cascade.stage1, "a/darkhorse:med");
assert.equal(cascExplore.cascade.stage2, "z/opus:high");
assert.equal(cascExplore.cascade.explored, true);

// Cascade comparison where second candidate has lower utility than first (exercise false branch of cascade comparator)
const cascCompare = p.selectRoutingAction(
	[expensiveStrong, cheapDarkHorse, cheapCalibrated],
	verifiedTask,
	{ ...baseOpts, hasVerifier: true, lambdaCost: 0.1, explore: true },
);
assert.equal(cascCompare.cascade.stage1, "a/darkhorse:med");

// Cross-lab diversity preference: identical Stage-1 arms where one shares Stage-2's provider vs another lab -> cross-lab wins!
const sameLabCheap = {
	arm: { ...baseArm, key: "a/same-cheap:low", provider: baseArm.provider, verifiedCount: 25 },
	score: { ...cheapCalibrated.score },
};
const crossLabCheap = {
	arm: { ...baseArm, key: "c/cross-cheap:low", provider: "other-lab", verifiedCount: 25 },
	score: { ...cheapCalibrated.score },
};
const cascCrossPref = p.selectRoutingAction(
	[expensiveStrong, sameLabCheap, crossLabCheap],
	verifiedTask,
	{ ...baseOpts, hasVerifier: true, lambdaCost: 0.1, explore: false },
);
assert.equal(cascCrossPref.decision, "cascade");
assert.equal(cascCrossPref.cascade.stage1, "c/cross-cheap:low");
assert.ok(p.condCascadePassProb(0.5, 0.85, 0.66) > p.condCascadePassProb(0.5, 0.85, 0.80));

// Verified task where no cheap cascade beats direct => stays direct
const directVerified = p.selectRoutingAction(
	[expensiveStrong, poorCheap],
	verifiedTask,
	{ ...baseOpts, hasVerifier: true, lambdaCost: 0.2, explore: false },
);
assert.equal(directVerified.decision, "direct");
assert.equal(directVerified.selected, "z/opus:high");

// cascadeFailCostMult default fallback (undefined -> 1.2) vs explicit values (MC/DC + monotonicity)
const { cascadeFailCostMult: _omitMult, ...optsNoMult } = baseOpts;
const cascDefaultMult = p.selectRoutingAction(
	[expensiveStrong, cheapCalibrated],
	verifiedTask,
	{ ...optsNoMult, hasVerifier: true, lambdaCost: 0.1, explore: false },
);
const cascExplicit12 = p.selectRoutingAction(
	[expensiveStrong, cheapCalibrated],
	verifiedTask,
	{ ...baseOpts, hasVerifier: true, lambdaCost: 0.1, cascadeFailCostMult: 1.2, explore: false },
);
const cascExplicit10 = p.selectRoutingAction(
	[expensiveStrong, cheapCalibrated],
	verifiedTask,
	{ ...baseOpts, hasVerifier: true, lambdaCost: 0.1, cascadeFailCostMult: 1.0, explore: false },
);
assert.equal(cascDefaultMult.decision, "cascade");
assert.equal(cascDefaultMult.cascade.utility, cascExplicit12.cascade.utility);
assert.ok(cascExplicit10.cascade.utility > cascExplicit12.cascade.utility);

// ── 8. shouldUpdateQualityPosterior (unverified quarantine!) ─────────────────

assert.equal(p.shouldUpdateQualityPosterior("clean_pass", false), false);
assert.equal(p.shouldUpdateQualityPosterior("clean_pass", true), true);
assert.equal(p.shouldUpdateQualityPosterior("honest_fail", true), true);
assert.equal(p.shouldUpdateQualityPosterior("silent_flaw", true), true);
assert.equal(p.shouldUpdateQualityPosterior("ambiguous_done", true), false);

// ── 9. evaluateDriftAction (staleness + CUSUM surprise-failure drift) ────────

const dayMs = 86_400_000;
const now = 100 * dayMs;
const freshDrift = { cusum: 1.0, lastVerifiedMs: 95 * dayMs };
const staleDrift = { cusum: 1.0, lastVerifiedMs: 50 * dayMs };

// Clean pass decays cusum; fresh vs stale
const dFreshPass = p.evaluateDriftAction(freshDrift, 0.9, "clean_pass", now, 30);
assert.equal(dFreshPass.inflateCov, false);
assert.equal(dFreshPass.nextCusum, 0.5);
assert.equal(dFreshPass.reason, "none");

const dStalePass = p.evaluateDriftAction(staleDrift, 0.9, "clean_pass", now, 30);
assert.equal(dStalePass.inflateCov, true);
assert.equal(dStalePass.reason, "stale");

// Low-confidence failure does not add surprise; fresh vs stale
const dLowConfFail = p.evaluateDriftAction(freshDrift, 0.5, "honest_fail", now, 30);
assert.equal(dLowConfFail.inflateCov, false);
assert.equal(dLowConfFail.nextCusum, 1.0);

const dStaleFail = p.evaluateDriftAction(staleDrift, 0.5, "honest_fail", now, 30);
assert.equal(dStaleFail.inflateCov, true);
assert.equal(dStaleFail.reason, "stale");

// High-confidence surprise failure adds surprise; triggers CUSUM drift when >= 3.5
const dSurp1 = p.evaluateDriftAction({ cusum: 0.0, lastVerifiedMs: 95 * dayMs }, 0.85, "silent_flaw", now, 30);
assert.equal(dSurp1.inflateCov, false);
assert.ok(dSurp1.nextCusum > 1.8 && dSurp1.nextCusum < 2.0);

const dSurpTrigger = p.evaluateDriftAction({ cusum: dSurp1.nextCusum, lastVerifiedMs: 95 * dayMs }, 0.9, "silent_flaw", now, 30);
assert.equal(dSurpTrigger.inflateCov, true);
assert.equal(dSurpTrigger.nextCusum, 0.0);
assert.equal(dSurpTrigger.reason, "cusum_drift");

// ── 10. shouldStopCalibration (all 5 atomic stopping guards) ─────────────────

const calBase = {
	probesRun: 4,
	maxProbes: 12,
	spentUsd: 1.0,
	budgetUsd: 5.0,
	elapsedMs: 30_000,
	maxWallMs: 300_000,
	traceSigma: 1.2,
	targetTrace: 0.3,
	remainingCandidates: 16,
};
assert.equal(p.shouldStopCalibration(calBase), false);
assert.equal(p.shouldStopCalibration({ ...calBase, probesRun: 12 }), true);
assert.equal(p.shouldStopCalibration({ ...calBase, spentUsd: 5.0 }), true);
assert.equal(p.shouldStopCalibration({ ...calBase, elapsedMs: 300_000 }), true);
assert.equal(p.shouldStopCalibration({ ...calBase, traceSigma: 0.3 }), true);
assert.equal(p.shouldStopCalibration({ ...calBase, remainingCandidates: 0 }), true);

console.log("✓ pi-router-policy MC/DC vectors passed");
