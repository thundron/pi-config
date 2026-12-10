"use strict";

// Pure, dependency-injected routing policy slice for the universal router.
// All safety vetoes, artifact validation, LCB/UCB/cascade selection, abstention,
// recon-first narrowing, online update gating, CUSUM drift triggers, and CAT
// stopping guards live here and are verified to 100% Supercov 4.30.2 strict MC/DC.

const SCHEMA_VERSION = 1;
const MAX_DIM = 32;
const MAX_STRUCTURED = 64;
const MAX_BUCKETS = 4096;
const MAX_ARMS = 1024;
const CONTEXT_HEADROOM_RATIO = 0.75;
const VERIFIER_CASCADE_MIN = 0.8;
const EXPLORE_MAX_VERIFIED = 12;
const CASCADE_MAX_COST_RATIO = 0.85;
const DRIFT_SURPRISE_PROB_MIN = 0.75;
const DRIFT_CUSUM_THRESHOLD = 3.5;
const SQRT_2PI = Math.sqrt(2 * Math.PI);
const WINITZKI_A = 0.147;
const EFFORT_RANK = { off: 0, minimal: 0, low: 1, medium: 2, high: 3, xhigh: 4, max: 4 };
const FALLBACK_MAX_EFFORT = { mechanical: 1, explore: 1, routine: 2, core: 3, high_stakes: 3 };

const RISK_PROFILES = {
	mechanical: {
		riskClass: "mechanical",
		betaLcb: 1.0,
		gammaUcb: 1.25,
		silentCap: 0.15,
		cleanFloor: 0.55,
	},
	explore: {
		riskClass: "explore",
		betaLcb: 1.25,
		gammaUcb: 1.25,
		silentCap: 0.15,
		cleanFloor: 0.55,
	},
	routine: {
		riskClass: "routine",
		betaLcb: 1.25,
		gammaUcb: 1.25,
		silentCap: 0.12,
		cleanFloor: 0.55,
	},
	core: {
		riskClass: "core",
		betaLcb: 1.65,
		gammaUcb: 1.0,
		silentCap: 0.08,
		cleanFloor: 0.6,
	},
	high_stakes: {
		riskClass: "high_stakes",
		betaLcb: 2.0,
		gammaUcb: 0.75,
		silentCap: 0.05,
		cleanFloor: 0.7,
	},
};

function upperLen(n) {
	return (n * (n + 1)) / 2;
}

function isFiniteArray(arr, expectedLen) {
	if (!Array.isArray(arr) || arr.length !== expectedLen) return false;
	for (let i = 0; i < arr.length; i++) {
		if (typeof arr[i] !== "number" || !Number.isFinite(arr[i])) return false;
	}
	return true;
}

function hasPositiveCovDiagonals(covUpper, dim1) {
	if (!isFiniteArray(covUpper, upperLen(dim1))) return false;
	let idx = 0;
	for (let r = 0; r < dim1; r++) {
		const diag = covUpper[idx];
		if (diag < 1e-6 || diag > 100.0) return false;
		idx += dim1 - r;
	}
	return true;
}

function validateEncoderArtifact(raw) {
	if (!raw || typeof raw !== "object" || raw.schemaVersion !== SCHEMA_VERSION) {
		return { ok: false, reason: "invalid or unsupported encoder schemaVersion" };
	}
	if (typeof raw.encoderId !== "string" || raw.encoderId.length === 0) {
		return { ok: false, reason: "missing encoderId" };
	}
	const dims = raw.dimensions;
	if (!dims || typeof dims !== "object") {
		return { ok: false, reason: "missing dimensions" };
	}
	const { d, dSilent, structuredCount, hashBuckets } = dims;
	if (
		!Number.isInteger(d) || d < 1 || d > MAX_DIM ||
		!Number.isInteger(dSilent) || dSilent < 1 || dSilent > d ||
		!Number.isInteger(structuredCount) || structuredCount < 1 || structuredCount > MAX_STRUCTURED ||
		!Number.isInteger(hashBuckets) || hashBuckets < 1 || hashBuckets > MAX_BUCKETS
	) {
		return { ok: false, reason: "dimensions out of bounds" };
	}
	if (
		!raw.structuredNorm ||
		!isFiniteArray(raw.structuredNorm.mean, structuredCount) ||
		!isFiniteArray(raw.structuredNorm.std, structuredCount)
	) {
		return { ok: false, reason: "invalid structuredNorm" };
	}
	for (let i = 0; i < structuredCount; i++) {
		if (raw.structuredNorm.std[i] <= 0) {
			return { ok: false, reason: "non-positive structuredNorm.std" };
		}
	}
	const prior = raw.neutralPrior;
	if (
		!prior ||
		!isFiniteArray(prior.cleanMean, d + 1) ||
		!hasPositiveCovDiagonals(prior.cleanCovUpper, d + 1) ||
		!isFiniteArray(prior.silentMean, dSilent + 1) ||
		!hasPositiveCovDiagonals(prior.silentCovUpper, dSilent + 1)
	) {
		return { ok: false, reason: "invalid neutralPrior" };
	}
	return { ok: true, reason: "ok" };
}

function validateArmsArtifact(raw, encoderId, d, dSilent) {
	if (!raw || typeof raw !== "object" || raw.schemaVersion !== SCHEMA_VERSION) {
		return { ok: false, reason: "invalid arms schemaVersion" };
	}
	if (raw.encoderId !== encoderId) {
		return { ok: false, reason: "arms encoderId mismatch" };
	}
	if (!raw.arms || typeof raw.arms !== "object" || Array.isArray(raw.arms)) {
		return { ok: false, reason: "missing arms map" };
	}
	const entries = Object.entries(raw.arms);
	if (entries.length > MAX_ARMS) {
		return { ok: false, reason: "arms count exceeds cap" };
	}
	for (let i = 0; i < entries.length; i++) {
		const arm = entries[i][1];
		if (
			!arm || typeof arm !== "object" ||
			!isFiniteArray(arm.cleanMean, d + 1) ||
			!hasPositiveCovDiagonals(arm.cleanCovUpper, d + 1) ||
			!isFiniteArray(arm.silentMean, dSilent + 1) ||
			!hasPositiveCovDiagonals(arm.silentCovUpper, dSilent + 1)
		) {
			return { ok: false, reason: `invalid arm entry: ${entries[i][0]}` };
		}
	}
	return { ok: true, reason: "ok" };
}

function matchesAvoidPattern(modelId, patterns) {
	for (let i = 0; i < patterns.length; i++) {
		const pat = patterns[i];
		if (pat.endsWith("*")) {
			if (modelId.startsWith(pat.slice(0, -1))) return true;
		} else if (modelId === pat) {
			return true;
		}
	}
	return false;
}

function classifyTaskRisk(taskCtx) {
	if (taskCtx.actionMode === "read_only") {
		return taskCtx.mechanicalSignal ? RISK_PROFILES.mechanical : RISK_PROFILES.explore;
	}
	if (
		taskCtx.unsafeSignal ||
		taskCtx.securitySignal ||
		(taskCtx.actionMode === "irreversible_or_shell" && taskCtx.verifierStrength < 0.4)
	) {
		return RISK_PROFILES.high_stakes;
	}
	if (taskCtx.concurrencySignal || taskCtx.gpuAlgoSignal || taskCtx.priorFailedCount > 0) {
		return RISK_PROFILES.core;
	}
	if (taskCtx.mechanicalSignal && taskCtx.verifierStrength >= 0.4) {
		return RISK_PROFILES.mechanical;
	}
	return RISK_PROFILES.routine;
}

/**
 * Evaluates hard negative-space vetoes for one candidate arm.
 * Returns `{ eligible, baseEligible, vetoes }` where `baseEligible` means all
 * non-quality constraints passed (used to qualify cheap Stage-1 cascade arms).
 */
function evaluateArmEligibility(arm, score, taskCtx, risk, opts) {
	const vetoes = [];
	if (
		!arm.available ||
		(opts.providerFilter && arm.provider !== opts.providerFilter) ||
		(opts.thinkingFilter && arm.thinking !== opts.thinkingFilter)
	) {
		vetoes.push("VETO_UNAVAILABLE");
	}
	if (!opts.allowAvoid && matchesAvoidPattern(arm.model, opts.avoidPatterns)) {
		vetoes.push("VETO_AVOID_POLICY");
	}
	if (
		taskCtx.estimatedContextTokens > arm.contextWindow * CONTEXT_HEADROOM_RATIO ||
		(taskCtx.requiresVision && !arm.supportsVision) ||
		(taskCtx.requiresTools && !arm.supportsTools)
	) {
		vetoes.push("VETO_CAPABILITY");
	}
	if (
		(opts.budgetUsd !== undefined && score.estCostUsd > opts.budgetUsd) ||
		(opts.maxWallMs !== undefined && score.estWallMs > opts.maxWallMs)
	) {
		vetoes.push("VETO_BUDGET");
	}

	const baseEligible = vetoes.length === 0;

	const effSilentUcb = taskCtx.verifierStrength >= VERIFIER_CASCADE_MIN
		? opts.verifierEscapeRate * score.pSilentUcb
		: score.pSilentUcb;
	if (effSilentUcb > risk.silentCap) {
		vetoes.push("VETO_SILENT_FLAW");
	}
	if (score.pCleanLcb < risk.cleanFloor) {
		vetoes.push("VETO_CLEAN_FLOOR");
	}

	return {
		eligible: vetoes.length === 0,
		baseEligible,
		vetoes,
	};
}

/**
 * Channel 4 narrowing: ambiguous non-read-only briefs naming zero target files
 * without a deterministic verifier should run cheap read-only recon first.
 */
function shouldRecommendReconFirst(taskCtx) {
	return (
		taskCtx.actionMode !== "read_only" &&
		taskCtx.explicitPathCount === 0 &&
		taskCtx.targetFileCount === 0 &&
		taskCtx.specAmbiguity >= 0.6 &&
		taskCtx.verifierStrength < VERIFIER_CASCADE_MIN
	);
}

function computeDirectUtility(score, lambdaCost, lambdaTimePerMin) {
	return (
		score.pCleanPred -
		lambdaCost * score.estCostUsd -
		lambdaTimePerMin * (score.estWallMs / 60_000)
	);
}

function normInvApprox(p) {
	const u = 2 * p - 1;
	const ln1 = Math.log(Math.max(1e-15, 1 - u * u));
	const t = 2 / (Math.PI * WINITZKI_A) + 0.5 * ln1;
	return Math.SQRT2 * Math.sign(u) * Math.sqrt(Math.max(0, Math.sqrt(t * t - ln1 / WINITZKI_A) - t));
}

function normCdfApprox(x) {
	const a = Math.abs(x) / Math.SQRT2;
	const t = 1 / (1 + 0.3275911 * a);
	const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
	const erfcA = poly * Math.exp(-a * a);
	return 0.5 + 0.5 * Math.sign(x) * (1 - erfcA);
}

function condCascadePassProb(p1, p2, latentCorr) {
	const q1 = Math.min(1 - 1e-6, Math.max(1e-6, p1));
	const q2 = Math.min(1 - 1e-6, Math.max(1e-6, p2));
	const t1 = normInvApprox(1 - q1);
	const t2 = normInvApprox(1 - q2);
	const lam = (Math.exp(-0.5 * t1 * t1) / SQRT_2PI) / Math.max(1e-12, 1 - q1);
	const r = Math.min(0.95, Math.max(0, latentCorr));
	const var1 = Math.max(1e-12, 1 - t1 * lam - lam * lam);
	const mu2 = -r * lam;
	const sd2 = Math.sqrt(Math.max(1e-12, 1 - r * r + r * r * var1));
	return Math.min(q2, 1 - normCdfApprox((t2 - mu2) / sd2));
}

function compareCandidateOrder(aKey, aVal, bKey, bVal) {
	if (Math.abs(aVal - bVal) > 1e-12) return aVal > bVal ? -1 : 1;
	return aKey < bKey ? -1 : 1;
}

function fallbackTier(item, maxEffort) {
	if (!item.baseEligible) return 0;
	const rank = EFFORT_RANK[item.arm.thinking] ?? 2;
	return rank <= maxEffort ? 2 : 1;
}

function isBetterFallback(cand, best, maxEffort) {
	if (!best) return true;
	const candTier = fallbackTier(cand, maxEffort);
	const bestTier = fallbackTier(best, maxEffort);
	if (candTier !== bestTier) return candTier > bestTier;
	return compareCandidateOrder(cand.arm.key, cand.score.pCleanLcb, best.arm.key, best.score.pCleanLcb) < 0;
}

/**
 * Selects between `direct`, `cascade` (verified 2-stage with optional UCB discovery),
 * `recon_then_reroute` (Channel 4), or `abstain_or_split` (fail-closed negative space).
 */
function selectRoutingAction(candidates, taskCtx, opts) {
	const risk = classifyTaskRisk(taskCtx);
	const lambdaCost = opts.lambdaCost;
	const lambdaTimePerMin = opts.lambdaTimePerMin;
	const cascadeFailCostMult = opts.cascadeFailCostMult ?? 1.2;
	const maxFallbackEffort = opts.thinkingFilter ? 4 : FALLBACK_MAX_EFFORT[risk.riskClass];

	const evaluated = candidates.map((c) => {
		const check = evaluateArmEligibility(c.arm, c.score, taskCtx, risk, opts);
		const utility = computeDirectUtility(c.score, lambdaCost, lambdaTimePerMin);
		return { ...c, ...check, utility };
	});

	let bestDirect = null;
	let safestFallback = null;
	for (let i = 0; i < evaluated.length; i++) {
		const item = evaluated[i];
		if (item.arm.available && isBetterFallback(item, safestFallback, maxFallbackEffort)) {
			safestFallback = item;
		}
		if (
			item.eligible &&
			(!bestDirect || compareCandidateOrder(item.arm.key, item.utility, bestDirect.arm.key, bestDirect.utility) < 0)
		) {
			bestDirect = item;
		}
	}

	if (shouldRecommendReconFirst(taskCtx) && !opts.skipReconCheck) {
		return {
			decision: "recon_then_reroute",
			riskClass: risk.riskClass,
			reason: "ambiguous write brief with zero target files and weak verifier; run read-only explorer first",
			selected: null,
			cascade: null,
			safestFallback: safestFallback ? safestFallback.arm.key : null,
			evaluated,
		};
	}

	if (!bestDirect) {
		return {
			decision: "abstain_or_split",
			riskClass: risk.riskClass,
			reason: "no available arm satisfies silent-flaw, clean-pass floor, and budget constraints",
			selected: null,
			cascade: null,
			safestFallback: safestFallback ? safestFallback.arm.key : null,
			evaluated,
		};
	}

	// Evaluate verified 2-stage cascade ONLY when a deterministic verifier is attached.
	// Uses the unified CDEngine benchmarked cascade formula (shared with reference_loader.py):
	// search all (c1, c2) pairs with baseEligible c1, eligible c2, c1.estCost < 0.85 * c2.estCost,
	// and c2.pCleanPred >= c1.pCleanPred.
	let bestCascade = null;
	if (taskCtx.verifierStrength >= VERIFIER_CASCADE_MIN) {
		for (let i = 0; i < evaluated.length; i++) {
			const c1 = evaluated[i];
			if (!c1.baseEligible) continue;
			const useOptimism = opts.explore && c1.arm.verifiedCount < EXPLORE_MAX_VERIFIED;
			const p1 = useOptimism ? c1.score.pCleanUcb : c1.score.pCleanPred;
			const r1 = 1 - p1;
			for (let j = 0; j < evaluated.length; j++) {
				const c2 = evaluated[j];
				if (
					i === j ||
					!c2.eligible ||
					c1.score.estCostUsd >= c2.score.estCostUsd * CASCADE_MAX_COST_RATIO ||
					c2.score.pCleanPred < c1.score.pCleanPred
				) {
					continue;
				}
				const latentCorr = c1.arm.provider === c2.arm.provider
					? opts.cascadeCorrSameLab
					: opts.cascadeCorrCrossLab;
				const p2Cond = condCascadePassProb(p1, c2.score.pCleanPred, latentCorr);
				const uCasc =
					p1 + r1 * p2Cond -
					lambdaCost * (c1.score.estCostUsd + r1 * cascadeFailCostMult * c2.score.estCostUsd) -
					lambdaTimePerMin * ((c1.score.estWallMs + r1 * c2.score.estWallMs) / 60_000);

				if (
					uCasc > bestDirect.utility &&
					(
						!bestCascade ||
						compareCandidateOrder(
							`${c1.arm.key}->${c2.arm.key}`,
							uCasc,
							`${bestCascade.stage1.arm.key}->${bestCascade.stage2.arm.key}`,
							bestCascade.utility,
						) < 0
					)
				) {
					bestCascade = {
						stage1: c1,
						stage2: c2,
						utility: uCasc,
						explored: useOptimism,
					};
				}
			}
		}
	}

	if (bestCascade) {
		return {
			decision: "cascade",
			riskClass: risk.riskClass,
			reason: bestCascade.explored
				? "verified cascade with verifier-gated UCB trial of under-calibrated cheap arm"
				: "verified cheap-first cascade beats direct dispatch on expected cost and risk",
			selected: bestCascade.stage1.arm.key,
			cascade: {
				stage1: bestCascade.stage1.arm.key,
				stage2: bestCascade.stage2.arm.key,
				explored: bestCascade.explored,
				utility: bestCascade.utility,
			},
			safestFallback: bestCascade.stage2.arm.key,
			evaluated,
		};
	}

	return {
		decision: "direct",
		riskClass: risk.riskClass,
		reason: "highest expected utility among safety-eligible arms",
		selected: bestDirect.arm.key,
		cascade: null,
		safestFallback: bestDirect.arm.key,
		evaluated,
	};
}

/**
 * Unverified `done` telemetry MUST NEVER update quality posteriors.
 */
function shouldUpdateQualityPosterior(outcomeKind, verified) {
	return (
		verified &&
		(outcomeKind === "clean_pass" || outcomeKind === "honest_fail" || outcomeKind === "silent_flaw")
	);
}

/**
 * Detects time staleness and CUSUM high-confidence surprise failures (upstream provider drift).
 */
function evaluateDriftAction(driftState, pPred, outcomeKind, nowMs, staleDays) {
	const elapsedDays = (nowMs - driftState.lastVerifiedMs) / 86_400_000;
	const staleInflate = elapsedDays >= staleDays;

	if (outcomeKind === "clean_pass") {
		return {
			nextCusum: Math.max(0, driftState.cusum * 0.5),
			inflateCov: staleInflate,
			reason: staleInflate ? "stale" : "none",
		};
	}

	let nextCusum = driftState.cusum;
	if (pPred >= DRIFT_SURPRISE_PROB_MIN) {
		const surprise = Math.min(5.0, -Math.log(Math.max(1e-6, 1.0 - pPred)));
		nextCusum += surprise;
	}
	if (nextCusum >= DRIFT_CUSUM_THRESHOLD) {
		return {
			nextCusum: 0.0,
			inflateCov: true,
			reason: "cusum_drift",
		};
	}
	return {
		nextCusum,
		inflateCov: staleInflate,
		reason: staleInflate ? "stale" : "none",
	};
}

function shouldStopCalibration(state) {
	return (
		state.probesRun >= state.maxProbes ||
		state.spentUsd >= state.budgetUsd ||
		state.elapsedMs >= state.maxWallMs ||
		state.traceSigma <= state.targetTrace ||
		state.remainingCandidates <= 0
	);
}

module.exports = {
	SCHEMA_VERSION,
	MAX_DIM,
	MAX_STRUCTURED,
	MAX_BUCKETS,
	MAX_ARMS,
	RISK_PROFILES,
	upperLen,
	validateEncoderArtifact,
	validateArmsArtifact,
	matchesAvoidPattern,
	classifyTaskRisk,
	evaluateArmEligibility,
	shouldRecommendReconFirst,
	condCascadePassProb,
	computeDirectUtility,
	selectRoutingAction,
	shouldUpdateQualityPosterior,
	evaluateDriftAction,
	shouldStopCalibration,
};
