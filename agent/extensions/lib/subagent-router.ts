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
	decision: "direct" | "cascade" | "abstain_or_split" | "recon_then_reroute";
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

interface PiRouterModule {
	routeTask(input: Record<string, unknown>): RouterDecisionPayload;
	parseArmKey(armKey: string | null): { provider: string; model: string; thinking: string } | null;
	recordOutcomeAndUpdate(input: Record<string, unknown>): { updated: boolean; reason?: string };
	formatRouteExplanation(res: RouterDecisionPayload, verbose?: boolean): string;
}

interface PiSubagentPolicyModule {
	DEFAULT_MODEL_ROUTING: Record<string, unknown>;
	parseModelRoutingJson(raw: string): Record<string, unknown>;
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

	const routeResult = mods.router.routeTask({
		instruction: input.instruction,
		role: input.role,
		cwd: input.cwd,
		hasWorktree: Boolean(input.hasWorktree),
		verifyCmd: input.verifyCmd,
		provider: input.provider,
		budgetUsd: input.budgetUsd,
		maxWallMs: input.maxWallMs,
		explore: Boolean(input.explore),
		allowAvoid: Boolean(input.allowAvoid),
		skipReconCheck: Boolean(input.skipRecon),
		sessionDigest: input.sessionDigest,
		priorFailedCount: input.priorFailedCount ?? 0,
		agentDir,
		routing,
		modelsStore,
	});

	if (routeResult.decision === "abstain_or_split" || routeResult.decision === "recon_then_reroute") {
		if (input.fallbackOnAbstain && routeResult.safestFallback) {
			const fb = mods.router.parseArmKey(routeResult.safestFallback);
			if (fb) {
				const thinking = input.thinking ?? toThinking(fb.thinking);
				return {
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

	if (routeResult.decision === "cascade" && routeResult.cascade) {
		const s1 = mods.router.parseArmKey(routeResult.cascade.stage1);
		const s2 = mods.router.parseArmKey(routeResult.cascade.stage2);
		if (!s1 || !s2) {
			return { ok: false, message: "Router returned malformed cascade arm keys.", routeResult };
		}
		const s1Thinking = input.thinking ?? toThinking(s1.thinking);
		const s2Thinking = toThinking(s2.thinking);
		return {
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
	}

	const sel = mods.router.parseArmKey(routeResult.selected);
	if (!sel) {
		return { ok: false, message: "Router did not select a runnable arm.", routeResult };
	}
	const thinking = input.thinking ?? toThinking(sel.thinking);
	return {
		ok: true,
		provider: sel.provider,
		model: sel.model,
		thinking,
		armKey: `${sel.provider}/${sel.model}:${thinking ?? sel.thinking}`,
		routeResult,
	};
}

export function recordSubagentRouteOutcome(input: {
	runId: string;
	agentId: string;
	armKey: string;
	routeResult: RouterDecisionPayload;
	outcomeKind: "clean_pass" | "honest_fail" | "silent_flaw" | "unverified_done";
	verified: boolean;
	costUsd: number;
	wallMs: number;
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
