// Thin TypeScript bridge connecting agent/extensions/subagents.ts to the
// universal Zig/WASM Bayesian IRT router (`bin/pi-router.cjs`), plus bounded
// O(1) Channel-3 streaming session trajectory tracking.

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SubagentThinkingLevel } from "./subagent-safety.ts";
import { SUBAGENT_THINKING_LEVELS } from "./subagent-safety.ts";

const MAX_TRACKED_FILES = 256;
const MAX_ERROR_TAIL_CHARS = 512;
const TEST_CMD_RE = /\b(?:npm\s+test|pytest|cargo\s+test|zig\s+build\s+test|go\s+test|node\s+--test|jest|vitest|ctest|make\s+test|bash\s+tests\/)\b/i;
const THINKING_SET: ReadonlySet<string> = new Set(SUBAGENT_THINKING_LEVELS);

export interface SessionDigestSnapshot {
	ctxFillRatio: number;
	turnIndex: number;
	toolErrorStreak: number;
	testFailStreak: number;
	fileEditThrashCount: number;
	guardianBlockCount: number;
	distinctFilesTouched: number;
	escalationCount: number;
	lastErrorTail: string;
}

export interface SessionTrajectoryTracker {
	onTurnEnd(): void;
	onToolEnd(input: {
		toolName?: string;
		isError?: boolean;
		path?: string;
		command?: string;
		errorText?: string;
	}): void;
	onSubagentSettled(status: string): void;
	onEscalation(): void;
	reset(): void;
	snapshot(ctxFillRatio?: number): { sessionDigest: SessionDigestSnapshot; priorFailedCount: number };
}

/**
 * Bounded O(1)-per-event Channel-3 session trajectory tracker.
 * Absorbs million-token sessions with fixed memory and zero truncation cliffs.
 */
export function createSessionTrajectoryTracker(): SessionTrajectoryTracker {
	let turnIndex = 0;
	let toolErrorStreak = 0;
	let testFailStreak = 0;
	let fileEditThrashCount = 0;
	let guardianBlockCount = 0;
	let escalationCount = 0;
	let priorFailedCount = 0;
	let lastErrorTail = "";
	const fileEditCounts = new Map<string, number>();
	const distinctFiles = new Set<string>();

	const reset = (): void => {
		turnIndex = 0;
		toolErrorStreak = 0;
		testFailStreak = 0;
		fileEditThrashCount = 0;
		guardianBlockCount = 0;
		escalationCount = 0;
		priorFailedCount = 0;
		lastErrorTail = "";
		fileEditCounts.clear();
		distinctFiles.clear();
	};

	return {
		onTurnEnd(): void {
			turnIndex = Math.min(10_000, turnIndex + 1);
		},
		onToolEnd(input): void {
			const name = (input.toolName ?? "").toLowerCase();
			const isErr = Boolean(input.isError);
			const errText = typeof input.errorText === "string" ? input.errorText : "";

			if (isErr) {
				toolErrorStreak = Math.min(100, toolErrorStreak + 1);
				if (errText) lastErrorTail = errText.slice(-MAX_ERROR_TAIL_CHARS);
				if (/guardian|blocked by execpolicy|forbidden/i.test(errText)) {
					guardianBlockCount = Math.min(100, guardianBlockCount + 1);
				}
			} else {
				toolErrorStreak = 0;
			}

			if (name === "edit" || name === "write") {
				const p = typeof input.path === "string" ? input.path.trim() : "";
				if (p) {
					if (distinctFiles.size < MAX_TRACKED_FILES) distinctFiles.add(p);
					if (fileEditCounts.has(p) || fileEditCounts.size < MAX_TRACKED_FILES) {
						const next = (fileEditCounts.get(p) ?? 0) + 1;
						fileEditCounts.set(p, next);
						if (next === 3) fileEditThrashCount = Math.min(100, fileEditThrashCount + 1);
					}
				}
			} else if (name === "bash") {
				const cmd = typeof input.command === "string" ? input.command : "";
				if (TEST_CMD_RE.test(cmd)) {
					if (isErr) {
						testFailStreak = Math.min(100, testFailStreak + 1);
					} else {
						testFailStreak = 0;
						fileEditCounts.clear();
					}
				}
			}
		},
		onSubagentSettled(status: string): void {
			if (status === "done") {
				priorFailedCount = 0;
			} else if (status === "error" || status === "aborted") {
				priorFailedCount = Math.min(10, priorFailedCount + 1);
			}
		},
		onEscalation(): void {
			escalationCount = Math.min(20, escalationCount + 1);
		},
		reset,
		snapshot(ctxFillRatio = 0): { sessionDigest: SessionDigestSnapshot; priorFailedCount: number } {
			const fill = Number.isFinite(ctxFillRatio) ? Math.min(1, Math.max(0, ctxFillRatio)) : 0;
			return {
				sessionDigest: {
					ctxFillRatio: fill,
					turnIndex,
					toolErrorStreak,
					testFailStreak,
					fileEditThrashCount,
					guardianBlockCount,
					distinctFilesTouched: distinctFiles.size,
					escalationCount,
					lastErrorTail,
				},
				priorFailedCount,
			};
		},
	};
}

export interface RouterCandidateSummary {
	arm: { key: string; provider: string; model: string; thinking: string; source?: string };
	eligible: boolean;
	vetoes: string[];
	utility: number;
	score: { pCleanPred: number; pCleanLcb: number; pSilentUcb: number; sigma: number; estCostUsd: number; estWallMs: number };
}

export interface RouterDecisionPayload {
	mode: string;
	encoderId?: string;
	decision: "direct" | "cascade" | "abstain_or_split" | "recon_then_reroute" | "explicit";
	riskClass: string;
	reason: string;
	selected: string | null;
	cascade: { stage1: string; stage2: string; explored?: boolean } | null;
	safestFallback: string | null;
	difficulty?: number;
	phi?: number[];
	sfPhi?: number[];
	sfDiff?: number;
	topDrivers?: Array<{ axis: string; value: number }>;
	taskContext?: Record<string, unknown>;
	candidates?: RouterCandidateSummary[];
}

export interface ProviderAuthStatus {
	ready: boolean;
	cached: boolean;
	status: string;
	reason: string;
}

export interface LiveRunawayVerdict {
	stop: boolean;
	status?: "budget_exceeded" | "turn_limit" | "stalled";
	reason?: string;
}

interface PiRouterModule {
	buildPassiveRouteContext(input: Record<string, unknown>): RouterDecisionPayload | null;
	routeTask(input: Record<string, unknown>): RouterDecisionPayload;
	parseArmKey(armKey: string | null): { provider: string; model: string; thinking: string } | null;
	recordOutcomeAndUpdate(input: Record<string, unknown>): { updated: boolean; reason?: string };
	formatRouteExplanation(res: RouterDecisionPayload, verbose?: boolean): string;
	checkProviderAuth(
		provider: string | undefined,
		opts?: { fleetHome?: string; forceRefresh?: boolean; wrapperPath?: string },
	): ProviderAuthStatus;
	recordProviderHealth(provider: string | undefined, status: string, reason?: string, fleetHome?: string): void;
}

interface PiSubagentPolicyModule {
	DEFAULT_MODEL_ROUTING: Record<string, unknown>;
	parseModelRoutingJson(raw: string): Record<string, unknown>;
	isAuthErrorText(text: unknown): boolean;
	isPolicyRefusalText(text: unknown): boolean;
	evaluateLiveRunawayLimit(
		state: { costUsd: number; turns: number; errorStreak: number },
		limits: { budgetUsd?: number; maxTurns?: number; maxErrorStreak?: number },
	): LiveRunawayVerdict;
}

const cjsRequire = createRequire(import.meta.url);
let cachedModules: { router: PiRouterModule; policy: PiSubagentPolicyModule } | null | undefined;

function resolveRouterBinDir(): string | null {
	const thisDir = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		process.env.PI_ROUTER_BIN_DIR,
		join(homedir(), ".local", "bin"),
		resolve(thisDir, "..", "..", "..", "bin"),
	].filter((p): p is string => Boolean(p));
	for (const dir of candidates) {
		if (existsSync(join(dir, "pi-router.cjs")) && existsSync(join(dir, "pi-subagent-policy.cjs"))) {
			return dir;
		}
	}
	return null;
}

export function loadRouterModules(): { router: PiRouterModule; policy: PiSubagentPolicyModule } | null {
	if (cachedModules !== undefined) return cachedModules;
	const binDir = resolveRouterBinDir();
	if (!binDir) {
		cachedModules = null;
		return null;
	}
	try {
		const router = cjsRequire(join(binDir, "pi-router.cjs")) as PiRouterModule;
		const policy = cjsRequire(join(binDir, "pi-subagent-policy.cjs")) as PiSubagentPolicyModule;
		cachedModules = { router, policy };
		return cachedModules;
	} catch {
		cachedModules = null;
		return null;
	}
}

function loadRoutingGuide(policy: PiSubagentPolicyModule, agentDir: string): Record<string, unknown> {
	const candidates = [
		process.env.PI_MODEL_ROUTING_FILE,
		join(agentDir, "model-routing.json"),
	].filter((p): p is string => Boolean(p));
	for (const filePath of candidates) {
		if (!existsSync(filePath)) continue;
		try {
			return policy.parseModelRoutingJson(readFileSync(filePath, "utf8"));
		} catch {
			/* fall through */
		}
	}
	return policy.DEFAULT_MODEL_ROUTING;
}

export interface LiveRegistryModel {
	provider: string;
	id: string;
	reasoning?: boolean;
	contextWindow?: number;
	input?: string[];
	cost?: { input?: number; output?: number; cacheRead?: number };
	compat?: { supportsStrictTools?: boolean };
}

export function buildModelsStoreFromRegistry(
	available: readonly LiveRegistryModel[] | undefined,
): Record<string, { models: LiveRegistryModel[] }> | undefined {
	if (!available || available.length === 0) return undefined;
	const store: Record<string, { models: LiveRegistryModel[] }> = {};
	for (const m of available) {
		if (!m || typeof m.provider !== "string" || typeof m.id !== "string") continue;
		if (!store[m.provider]) store[m.provider] = { models: [] };
		store[m.provider].models.push(m);
	}
	return Object.keys(store).length > 0 ? store : undefined;
}

export interface AutoRouteInput {
	instruction: string;
	role?: string;
	cwd?: string;
	hasWorktree?: boolean;
	provider?: string;
	thinking?: SubagentThinkingLevel;
	verifyCmd?: string;
	budgetUsd?: number;
	maxWallMs?: number;
	explore?: boolean;
	allowAvoid?: boolean;
	skipRecon?: boolean;
	fallbackOnAbstain?: boolean;
	sessionDigest?: SessionDigestSnapshot;
	priorFailedCount?: number;
	agentDir?: string;
	fleetHome?: string;
	unhealthyProviders?: readonly string[];
	skipAuthCheck?: boolean;
	availableModels?: readonly LiveRegistryModel[];
}

export type AutoRouteOutcome =
	| {
			ok: true;
			provider: string;
			model: string;
			thinking?: SubagentThinkingLevel;
			armKey: string;
			cascadeStage2?: { provider: string; model: string; thinking?: SubagentThinkingLevel; armKey: string };
			explored?: boolean;
			usedFallback?: boolean;
			routeResult: RouterDecisionPayload;
	  }
	| {
			ok: false;
			message: string;
			routeResult?: RouterDecisionPayload;
	  };

function toThinking(raw: string | undefined): SubagentThinkingLevel | undefined {
	return raw && THINKING_SET.has(raw) ? (raw as SubagentThinkingLevel) : undefined;
}

export function checkSubagentProviderAuth(
	provider: string | undefined,
	opts?: { fleetHome?: string; forceRefresh?: boolean },
): ProviderAuthStatus {
	if (!provider) return { ready: true, cached: false, status: "unknown", reason: "" };
	const mods = loadRouterModules();
	if (!mods || typeof mods.router.checkProviderAuth !== "function") {
		return { ready: true, cached: false, status: "unknown", reason: "" };
	}
	try {
		return mods.router.checkProviderAuth(provider, opts);
	} catch {
		return { ready: true, cached: false, status: "unknown", reason: "" };
	}
}

export function recordSubagentProviderHealth(
	provider: string | undefined,
	status: string,
	reason?: string,
	fleetHome?: string,
): void {
	if (!provider) return;
	const mods = loadRouterModules();
	if (!mods || typeof mods.router.recordProviderHealth !== "function") return;
	try {
		mods.router.recordProviderHealth(provider, status, reason, fleetHome);
	} catch {
		/* best-effort local health cache */
	}
}

export function isSubagentAuthError(text: unknown): boolean {
	const mods = loadRouterModules();
	if (!mods || typeof mods.policy.isAuthErrorText !== "function") return false;
	return Boolean(mods.policy.isAuthErrorText(text));
}

export function isSubagentPolicyRefusal(text: unknown): boolean {
	const mods = loadRouterModules();
	if (!mods || typeof mods.policy.isPolicyRefusalText !== "function") return false;
	return Boolean(mods.policy.isPolicyRefusalText(text));
}

export function evaluateSubagentRunawayLimit(
	state: { costUsd: number; turns: number; errorStreak: number },
	limits: { budgetUsd?: number; maxTurns?: number; maxErrorStreak?: number },
): LiveRunawayVerdict {
	const mods = loadRouterModules();
	if (!mods || typeof mods.policy.evaluateLiveRunawayLimit !== "function") {
		return { stop: false };
	}
	return mods.policy.evaluateLiveRunawayLimit(state, limits);
}

export function buildSubagentPassiveRouteContext(input: {
	instruction: string;
	role?: string;
	cwd?: string;
	hasWorktree?: boolean;
	verifyCmd?: string;
	armKey?: string;
	provider?: string;
	sessionDigest?: SessionDigestSnapshot;
	priorFailedCount?: number;
	agentDir?: string;
	availableModels?: readonly LiveRegistryModel[];
}): RouterDecisionPayload | null {
	const mods = loadRouterModules();
	if (!mods || typeof mods.router.buildPassiveRouteContext !== "function") return null;
	try {
		const agentDir = input.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
		const routing = loadRoutingGuide(mods.policy, agentDir);
		const modelsStore = existsSync(join(agentDir, "models-store.json"))
			? undefined
			: buildModelsStoreFromRegistry(input.availableModels);
		return mods.router.buildPassiveRouteContext({
			instruction: input.instruction,
			role: input.role,
			cwd: input.cwd,
			hasWorktree: Boolean(input.hasWorktree),
			verifyCmd: input.verifyCmd,
			armKey: input.armKey,
			provider: input.provider,
			routing,
			modelsStore,
			sessionDigest: input.sessionDigest,
			priorFailedCount: input.priorFailedCount ?? 0,
			agentDir,
		});
	} catch {
		return null;
	}
}

export function previewSubagentRoute(
	input: AutoRouteInput & { explain?: boolean },
): { ok: true; text: string; routeResult: RouterDecisionPayload } | { ok: false; message: string } {
	const mods = loadRouterModules();
	if (!mods) {
		return {
			ok: false,
			message: "Router module pi-router.cjs not found; re-run install script.",
		};
	}
	const agentDir = input.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	const routing = loadRoutingGuide(mods.policy, agentDir);
	const modelsStore = existsSync(join(agentDir, "models-store.json"))
		? undefined
		: buildModelsStoreFromRegistry(input.availableModels);

	const routeResult = mods.router.routeTask({
		instruction: input.instruction,
		role: input.role,
		cwd: input.cwd,
		hasWorktree: Boolean(input.hasWorktree),
		verifyCmd: input.verifyCmd,
		provider: input.provider,
		thinking: input.thinking,
		budgetUsd: input.budgetUsd,
		maxWallMs: input.maxWallMs,
		explore: Boolean(input.explore),
		allowAvoid: Boolean(input.allowAvoid),
		skipReconCheck: Boolean(input.skipRecon),
		sessionDigest: input.sessionDigest,
		priorFailedCount: input.priorFailedCount ?? 0,
		unhealthyProviders: input.unhealthyProviders,
		agentDir,
		fleetHome: input.fleetHome,
		routing,
		modelsStore,
	});
	return {
		ok: true,
		text: mods.router.formatRouteExplanation(routeResult, Boolean(input.explain)),
		routeResult,
	};
}

export function resolveAutoSubagentRoute(input: AutoRouteInput): AutoRouteOutcome {
	const mods = loadRouterModules();
	if (!mods) {
		return {
			ok: false,
			message: "Router module pi-router.cjs not found; re-run install script or specify an explicit model.",
		};
	}
	const agentDir = input.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	const routing = loadRoutingGuide(mods.policy, agentDir);
	const modelsStore = existsSync(join(agentDir, "models-store.json"))
		? undefined
		: buildModelsStoreFromRegistry(input.availableModels);

	const blockedProviders = [...(input.unhealthyProviders ?? [])];

	for (let attempt = 0; attempt < 3; attempt++) {
		const routeResult = mods.router.routeTask({
			instruction: input.instruction,
			role: input.role,
			cwd: input.cwd,
			hasWorktree: Boolean(input.hasWorktree),
			verifyCmd: input.verifyCmd,
			provider: input.provider,
			thinking: input.thinking,
			budgetUsd: input.budgetUsd,
			maxWallMs: input.maxWallMs,
			explore: Boolean(input.explore),
			allowAvoid: Boolean(input.allowAvoid),
			skipReconCheck: Boolean(input.skipRecon),
			sessionDigest: input.sessionDigest,
			priorFailedCount: input.priorFailedCount ?? 0,
			unhealthyProviders: blockedProviders,
			agentDir,
			fleetHome: input.fleetHome,
			routing,
			modelsStore,
		});

		let candidate: Extract<AutoRouteOutcome, { ok: true }> | undefined;

		if (routeResult.decision === "abstain_or_split" || routeResult.decision === "recon_then_reroute") {
			if (input.fallbackOnAbstain && routeResult.safestFallback) {
				const fb = mods.router.parseArmKey(routeResult.safestFallback);
				if (fb) {
					const thinking = input.thinking ?? toThinking(fb.thinking);
					candidate = {
						ok: true,
						provider: fb.provider,
						model: fb.model,
						thinking,
						armKey: `${fb.provider}/${fb.model}:${thinking ?? fb.thinking}`,
						usedFallback: true,
						routeResult,
					};
				}
			}
			if (!candidate) {
				const hint =
					routeResult.decision === "recon_then_reroute"
						? "Run a read-only explorer recon subagent first, pass skip_recon: true, or specify an explicit model."
						: "Pass verify_cmd, split the task, specify an explicit model, calibrate your live models (`pi subagent calibrate`), or pass fallback_on_abstain: true.";
				const fbNote = routeResult.safestFallback ? ` Safest fallback: ${routeResult.safestFallback}.` : "";
				return {
					ok: false,
					message: `Router ${routeResult.decision} (${routeResult.reason}).${fbNote} ${hint}`,
					routeResult,
				};
			}
		} else if (routeResult.decision === "cascade" && routeResult.cascade) {
			const s1 = mods.router.parseArmKey(routeResult.cascade.stage1);
			const s2 = mods.router.parseArmKey(routeResult.cascade.stage2);
			if (!s1 || !s2) {
				return { ok: false, message: "Router returned malformed cascade arm keys.", routeResult };
			}
			const s1Thinking = input.thinking ?? toThinking(s1.thinking);
			const s2Thinking = toThinking(s2.thinking);
			candidate = {
				ok: true,
				provider: s1.provider,
				model: s1.model,
				thinking: s1Thinking,
				armKey: `${s1.provider}/${s1.model}:${s1Thinking ?? s1.thinking}`,
				cascadeStage2: {
					provider: s2.provider,
					model: s2.model,
					thinking: s2Thinking,
					armKey: `${s2.provider}/${s2.model}:${s2Thinking ?? s2.thinking}`,
				},
				explored: Boolean(routeResult.cascade.explored),
				routeResult,
			};
		} else {
			const sel = mods.router.parseArmKey(routeResult.selected);
			if (!sel) {
				return { ok: false, message: "Router did not select a runnable arm.", routeResult };
			}
			const thinking = input.thinking ?? toThinking(sel.thinking);
			candidate = {
				ok: true,
				provider: sel.provider,
				model: sel.model,
				thinking,
				armKey: `${sel.provider}/${sel.model}:${thinking ?? sel.thinking}`,
				routeResult,
			};
		}

		if (input.skipAuthCheck) {
			return candidate;
		}
		const auth = checkSubagentProviderAuth(candidate.provider, { fleetHome: input.fleetHome });
		if (auth.ready) {
			return candidate;
		}
		if (input.provider || attempt === 2 || blockedProviders.includes(candidate.provider)) {
			return {
				ok: false,
				message:
					auth.reason ||
					`Provider "${candidate.provider}" auth is ${auth.status}; run "pi auth login ${candidate.provider}".`,
				routeResult,
			};
		}
		blockedProviders.push(candidate.provider);
	}

	return {
		ok: false,
		message: "No authenticated provider was available for model: \"auto\" routing.",
	};
}

export function recordSubagentRouteOutcome(input: {
	runId: string;
	agentId: string;
	armKey: string;
	routeResult: RouterDecisionPayload;
	outcomeKind: "clean_pass" | "honest_fail" | "silent_flaw" | "unverified_done" | "auth_error" | "policy_refusal" | "aborted";
	verified: boolean;
	costUsd: number;
	wallMs: number;
	turns?: number;
	toolCalls?: number;
	stage?: number | string;
	stopReason?: string;
	escalatedFrom?: string;
	propensity?: number;
	agentDir?: string;
	fleetHome?: string;
}): void {
	const mods = loadRouterModules();
	if (!mods) return;
	try {
		mods.router.recordOutcomeAndUpdate(input);
	} catch {
		/* best-effort privacy-clean telemetry + Stage-3 online update */
	}
}
