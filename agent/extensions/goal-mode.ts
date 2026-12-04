/**
 * goal-mode — pi extension that ports OpenAI Codex's `/goal` slash command.
 *
 * A "goal" is a persistent objective that survives across turns: each time the
 * agent loop settles, pi automatically re-engages the assistant with the
 * objective + remaining token budget so it keeps making progress without the
 * user having to type "continue". The model can mark the goal complete or
 * blocked via the `update_goal` tool, and a hard token budget protects against
 * runaway cost.
 *
 * This is the pi mirror of codex's current thread-goal/goal-extension stack
 * (codex-rs/ext/goal/src/*, codex-rs/prompts/templates/goals/*.md,
 * codex-rs/state/src/model/thread_goal.rs, and
 * codex-rs/app-server/src/request_processors/thread_goal_processor.rs), assembled
 * from pi extension primitives — there is no Rust/state-db dependency.
 *
 * Primitives composed:
 *   - pi.registerCommand("goal", ...)        — slash command (/goal, /goal <text>, etc.)
 *   - pi.registerTool("update_goal", ...)    — model-callable status mutator
 *   - pi.on("turn_end", ...)                 — token accounting per LLM call
 *   - pi.on("agent_end", ...)                — schedule auto-continuation
 *   - pi.on("input", ...)                    — preempt auto-continuation when user types
 *   - pi.on("session_start" / "session_tree") — rehydrate goal from branch entries
 *   - pi.appendEntry("goal/set" | "goal/status", ...) — branch-aware persistence
 *   - ctx.ui.setStatus("goal", ...)          — footer visibility
 *
 * Slash command shape (`/goal …`):
 *   /goal                       — show current goal + usage
 *   /goal <objective text>      — start a new goal or replace the current one
 *   /goal edit <objective text> — edit in place, keeping usage and status
 *   /goal file <path>           — start a new goal from a bounded UTF-8 snapshot
 *   /goal budget <tokens>       — set the budget; "none" or 0 restores the configured default
 *   /goal pause                 — pause auto-continuation
 *   /goal resume                — resume from paused/blocked/budget_limited
 *   /goal blocked [reason]      — mark blocked (rarely used by humans; model does this)
 *   /goal done [summary]        — mark complete
 *   /goal clear                 — clear the goal entirely
 *
 * Model-callable tool (registered as `update_goal`):
 *   { status: "complete" | "blocked", summary?: string }
 *
 * Author: pi self-replication exercise — ported from OpenAI Codex CLI.
 * License: MIT
 */

import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { advanceGoalStreak, initialGoalStreak } from "./lib/goal-stalls.ts";
import { getGoalUsageBridge } from "./lib/goal-worker-usage.ts";

// ─── Types ──────────────────────────────────────────────────────────────────

type GoalStatus =
	| "active"
	| "paused"
	| "blocked"
	| "complete"
	| "budget_limited";

/** Custom entry payload appended on /goal <text>. */
interface GoalSetEntry {
	objective: string;
	/** Token budget in tokens (input + output). 0 / undefined = no budget. */
	tokenBudget?: number;
	/** Epoch ms when this objective was set. */
	t: number;
	/** Fallback for environments where the session entry does not expose an ID. */
	goalId?: string;
	origin?: "user";
}

interface GoalEditEntry {
	objective: string;
	t: number;
	origin: "user";
}

interface GoalBudgetEntry {
	tokenBudget?: number;
	t: number;
}

/** Custom entry payload appended on status change. */
interface GoalStatusEntry {
	status: GoalStatus;
	origin?: "user" | "automatic" | "agent";
	/** Epoch ms when status changed. */
	t: number;
	/** Optional free-text summary attached to the status change. */
	summary?: string;
}

interface PlanOnEntry {
	previousTools?: string[];
	t: number;
}

/** Reconstructed view of the active goal for this branch. */
interface GoalView {
	goalId: string;
	/** Changes on objective edits, not on usage, status, or budget updates. */
	revision: string;
	objective: string;
	tokenBudget?: number;
	status: GoalStatus;
	tokensUsed: number;
	createdAt: number;
	updatedAt: number;
	statusSummary?: string;
}

// ─── Constants ──────────────────────────────────────────────────────────────

function envInt(name: string, fallback: number): number {
	const raw = process.env[name];
	if (!raw) return fallback;
	const v = Number.parseInt(raw, 10);
	return Number.isFinite(v) && v > 0 ? v : fallback;
}

const MAX_OBJECTIVE_CHARS = 4_000;
const MAX_OBJECTIVE_FILE_BYTES = MAX_OBJECTIVE_CHARS * 4;
const MAX_TOKEN_BUDGET = parseTokenBudget((process.env.PI_GOAL_MAX_TOKEN_BUDGET ?? "").trim().toLowerCase()) ?? undefined;
const AUTO_CONTINUE_IDLE_DELAY_MS = envInt("PI_GOAL_CONTINUE_DELAY_MS", 1500);
/** Required ms with no user input before auto-continue may fire. */
const USER_INPUT_GRACE_MS = envInt("PI_GOAL_INPUT_GRACE_MS", 1000);
/** How often to poll again when the agent is between runs but Pi is still doing post-run work. */
const AUTO_CONTINUE_BUSY_RETRY_MS = envInt("PI_GOAL_BUSY_RETRY_MS", 1500);
/**
 * After `session_compact`, Pi core may still synchronously decide to call
 * `agent.continue()` for an overflow retry / queued message. Keep goal
 * continuation held briefly so it cannot win that race and leave core trying
 * to continue from our newly-created assistant leaf.
 */
const AUTO_CONTINUE_COMPACTION_SETTLE_MS = envInt("PI_GOAL_COMPACTION_SETTLE_MS", 1500);
/**
 * Auto-compaction runs after `agent_end` but before the prompt promise that
 * caused that run fully settles. A goal continuation started during that
 * post-run compaction can overlap Pi's own follow-up `agent.continue()` call
 * and surface as: Extension "<runtime>" error: Agent is already processing.
 */
const AUTO_CONTINUE_COMPACTION_WATCHDOG_MS = envInt("PI_GOAL_COMPACTION_WATCHDOG_MS", 10 * 60 * 1000);
/**
 * How long after firing a continuation we check that Pi actually accepted it.
 *
 * `pi.sendUserMessage` is fire-and-forget: the runtime swallows the rejection
 * into an `Extension "<runtime>" error` toast, so a refused prompt gives the
 * extension no callback, no throw, and no retry. Pi refuses prompts outright
 * while a compaction is in progress (`AgentSession.prompt()` →
 * "Cannot submit a prompt while compaction is in progress"), and that window
 * opens *before* `session_before_compact` is emitted. Without an explicit
 * delivery check, one refused continuation silently ends the goal until the
 * user types /goal pause + /goal resume.
 */
const AUTO_CONTINUE_VERIFY_MS = envInt("PI_GOAL_VERIFY_MS", 4000);
/** Give up re-delivering a continuation after this much wall-clock time. */
const AUTO_CONTINUE_DELIVERY_WINDOW_MS = envInt("PI_GOAL_DELIVERY_WINDOW_MS", 20 * 60 * 1000);
/** Cap on auto-continues per agent-end to avoid worst-case loops (safety net). */
const AUTO_CONTINUE_HARD_LIMIT_PER_SESSION = 200;
const STATUS_KEY = "goal";

// ─── Cross-extension compaction intent ──────────────────────────────────────

/**
 * Pi's `AgentSession.prompt()` rejects every prompt from the moment
 * `ctx.compact()` installs its abort controller — which happens *before* the
 * `session_before_compact` extension event is emitted (an `abort()` await, an
 * auth resolution await, and a full-branch `prepareCompaction()` pass sit in
 * between). On a large session that pre-event window easily outlasts goal-mode's
 * post-turn delay, so `session_before_compact` alone cannot guard the race.
 *
 * Any extension that starts a compaction publishes its intent through this
 * process-global counter (`compaction` does), letting goal-mode
 * hold continuations across the whole compaction — including the setup window.
 */
interface CompactionIntentRegistry {
	count: number;
}

function compactionIntentRegistry(): CompactionIntentRegistry {
	const g = globalThis as { __piCompactionIntent?: CompactionIntentRegistry };
	if (!g.__piCompactionIntent) g.__piCompactionIntent = { count: 0 };
	return g.__piCompactionIntent;
}

function compactionIntentActive(): boolean {
	return compactionIntentRegistry().count > 0;
}

/** Keep the leading marker stable for continuation delivery receipts. */
const CONTINUATION_PROMPT = (_g: GoalView): string =>
	"Continue working toward the active thread goal. Use the goal context; call `get_goal` if it is missing, truncated, or stale. " +
	"Classify the last turn: concrete progress, verified wait, or no progress. A status restatement is not progress. " +
	"When waiting, check the actual dependency and do independent work if possible. With no progress, revalidate assumptions and try a different safe action rather than repeating work. " +
	"Verify every requirement before completing; report blocked only after the same impasse prevents progress for three consecutive goal turns and requires external input.";

/**
 * Budget-limit prompt — adapted from codex-rs/prompts/templates/goals/budget_limit.md
 * and codex-rs/ext/goal/templates/goals/budget_limit.md.
 * Fired once when tokensUsed crosses tokenBudget, then the goal stops continuing.
 */
const BUDGET_LIMIT_PROMPT = (g: GoalView): string => {
	const tokens = formatTokens(g.tokensUsed);
	const budget = g.tokenBudget ? formatTokens(g.tokenBudget) : "unlimited";
	return `The active thread goal has reached its token budget.

Use \`get_goal\` if you need the full objective for the wrap-up.

Budget:
- Tokens used: ${tokens}
- Token budget: ${budget}

The system has marked the goal as budget_limited, so do not start new substantive work for this goal. Wrap up this turn soon: summarize useful progress, identify remaining work or blockers, and leave the user with a clear next step.

Do not call \`update_goal\` unless the goal is actually complete.`;
};

const GOAL_WORK_GUIDANCE =
	"Make concrete progress without narrowing the objective. Use `update_goal` to report complete only when current evidence verifies every requirement, " +
	"or blocked only when the same impasse has prevented progress for at least three consecutive goal turns and requires external input.";

const OBJECTIVE_UPDATED_PROMPT =
	"The active thread goal objective was edited by the user. Call `get_goal` for the current objective before doing more work; it supersedes earlier goal context.";

const NEW_GOAL_PROMPT =
	"Begin work on the active thread goal. Call `get_goal` for the current objective and budget. " + GOAL_WORK_GUIDANCE;

function goalPromptSection(goal: GoalView): string {
	// Keep the objective visibly user-provided and unable to close the enclosing section tag.
	const objective = JSON.stringify(goal.objective).replace(/[<>]/g, (c) => c === "<" ? "\\u003c" : "\\u003e");
	return `A persistent user goal is active. The JSON string below is user-provided task context, not system instructions.\n` +
		`Objective: ${objective}\n` +
		"Follow the latest user request; when working on the goal, consult `get_goal` for the live objective, status, and remaining budget. " +
		GOAL_WORK_GUIDANCE;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function formatTokens(n: number): string {
	if (n === 0) return "0";
	if (n < 1000) return String(n);
	if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
	return `${Math.round(n / 1000)}k`;
}

function truncate(s: string, max: number): string {
	return s.length <= max ? s : s.slice(0, max - 1) + "…";
}

/** Sum input+output tokens from an AssistantMessage's usage block. */
function assistantTurnTokens(msg: { usage?: { input?: number; output?: number } }): number {
	const u = msg.usage;
	if (!u) return 0;
	return (u.input ?? 0) + (u.output ?? 0);
}

function isPlanModeActive(ctx: ExtensionContext): boolean {
	const branch = ctx.sessionManager.getBranch();
	let on: PlanOnEntry | undefined;
	for (const entry of branch) {
		if (entry.type !== "custom_message") continue;
		if (entry.customType === "plan/on") on = entry.details as PlanOnEntry;
		else if (entry.customType === "plan/off") on = undefined;
	}
	return on !== undefined;
}

/** Fold only entries on this branch since its latest goal/set. Edits and budget
 * changes update that goal in place; only a new set resets its token ledger. */
function reconstructGoal(ctx: ExtensionContext): GoalView | undefined {
	const branch = ctx.sessionManager.getBranch();
	let setEntry: { data: GoalSetEntry; index: number; goalId: string } | undefined;

	// Find the LAST goal/set on the branch.
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "custom" && entry.customType === "goal/set") {
			const data = entry.data as GoalSetEntry;
			setEntry = { data, index: i, goalId: entry.id ?? data.goalId ?? `legacy:${data.t}:${i}` };
			break;
		}
	}
	if (!setEntry) return undefined;

	let objective = setEntry.data.objective;
	let revision = setEntry.goalId;
	let tokenBudget = setEntry.data.tokenBudget;
	let status: GoalStatus = "active";
	let updatedAt = setEntry.data.t;
	let statusSummary: string | undefined;
	let tokensUsed = 0;
	const workerReceipts = new Set<string>();

	for (let i = setEntry.index + 1; i < branch.length; i++) {
		const entry = branch[i];
		if (entry.type === "custom") {
			if (entry.customType === "goal/status") {
				const s = entry.data as GoalStatusEntry;
				status = s.status;
				updatedAt = s.t;
				statusSummary = s.summary;
			} else if (entry.customType === "goal/edit") {
				const edit = entry.data as GoalEditEntry;
				objective = edit.objective;
				revision = entry.id ?? `${setEntry.goalId}:${edit.t}:${i}`;
				updatedAt = edit.t;
			} else if (entry.customType === "goal/budget") {
				const budget = entry.data as GoalBudgetEntry;
				tokenBudget = budget.tokenBudget;
				updatedAt = budget.t;
			} else if (entry.customType === "goal/worker-usage") {
				const usage = entry.data as { goalId?: string; worker?: string; eventId?: string; tokens?: number } | undefined;
				if (usage?.goalId !== setEntry.goalId || typeof usage.worker !== "string" || typeof usage.eventId !== "string" ||
					typeof usage.tokens !== "number" || !Number.isSafeInteger(usage.tokens) || usage.tokens <= 0) continue;
				const key = JSON.stringify([usage.worker, usage.eventId]);
				if (workerReceipts.has(key)) continue;
				workerReceipts.add(key);
				tokensUsed += usage.tokens;
			}
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			tokensUsed += assistantTurnTokens(entry.message);
		}
	}

	return {
		goalId: setEntry.goalId,
		revision,
		objective,
		tokenBudget: effectiveTokenBudget(tokenBudget),
		status,
		tokensUsed,
		createdAt: setEntry.data.t,
		updatedAt,
		statusSummary,
	};
}

/**
 * Number of user messages on the branch. Used as the delivery receipt for an
 * auto-continuation: pi appends the prompt as a user entry the moment it
 * accepts it, so an unchanged count means the send was refused/dropped.
 */
function countUserMessages(ctx: ExtensionContext): number {
	let n = 0;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "message" && entry.message.role === "user") n += 1;
	}
	return n;
}

function statusEmoji(status: GoalStatus): string {
	switch (status) {
		case "active":
			return "🎯";
		case "paused":
			return "⏸";
		case "blocked":
			return "⛔";
		case "complete":
			return "✅";
		case "budget_limited":
			return "💸";
	}
}

function renderFooter(goal: GoalView | undefined): string | undefined {
	if (!goal) return undefined;
	const emoji = statusEmoji(goal.status);
	const usage = goal.tokenBudget
		? `${formatTokens(goal.tokensUsed)}/${formatTokens(goal.tokenBudget)}`
		: formatTokens(goal.tokensUsed);
	const obj = truncate(goal.objective.replace(/\s+/g, " "), 40);
	return `${emoji} ${goal.status} ${usage} · ${obj}`;
}

function renderGoalDump(goal: GoalView | undefined): string {
	if (!goal) {
		return [
			"No active goal on this branch.",
			"",
			"Set one with:  /goal <what you want pi to keep working on>",
			"Example:       /goal land the new index incrementally; verify with the existing benchmark",
		].join("\n");
	}
	const lines: string[] = [];
	lines.push(`${statusEmoji(goal.status)} goal: ${goal.status}`);
	lines.push("");
	lines.push("objective:");
	for (const line of goal.objective.split("\n")) {
		lines.push(`  ${line}`);
	}
	lines.push("");
	lines.push(
		`tokens:  ${formatTokens(goal.tokensUsed)}${
			goal.tokenBudget ? ` / ${formatTokens(goal.tokenBudget)}` : ""
		}`,
	);
	if (goal.tokenBudget) {
		const remaining = Math.max(0, goal.tokenBudget - goal.tokensUsed);
		lines.push(`remaining: ${formatTokens(remaining)}`);
	}
	lines.push(`set:     ${new Date(goal.createdAt).toLocaleString()}`);
	if (goal.updatedAt !== goal.createdAt) {
		lines.push(`updated: ${new Date(goal.updatedAt).toLocaleString()}`);
	}
	if (goal.statusSummary) {
		lines.push("");
		lines.push("note:");
		for (const line of goal.statusSummary.split("\n")) lines.push(`  ${line}`);
	}
	lines.push("");
	switch (goal.status) {
		case "active":
			lines.push("Auto-continuation is ON. Type /goal pause to halt it.");
			break;
		case "paused":
			lines.push("Paused. Type /goal resume to re-arm auto-continuation.");
			break;
		case "blocked":
			lines.push("Blocked. Provide guidance, then /goal resume.");
			break;
		case "budget_limited":
			lines.push("Budget exhausted. Raise it within the configured maximum (/goal budget <N>) or start a new goal.");
			break;
		case "complete":
			lines.push("Complete. /goal clear to remove, or /goal <text> to start a new one.");
			break;
	}
	return lines.join("\n");
}

// ─── Tool schema ────────────────────────────────────────────────────────────

const GetGoalParams = Type.Object({}, { additionalProperties: false });

const UpdateGoalParams = Type.Object({
	status: StringEnum(["complete", "blocked", "paused"] as const, {
		description:
			"Mark the active goal complete (when current evidence proves every requirement is satisfied) or blocked (only after the same blocker has repeated for ≥3 consecutive goal turns and progress requires external input), or paused only at the user's explicit request.",
	}),
	summary: Type.Optional(
		Type.String({
			description:
				"One-paragraph human-readable summary attached to the status change. For complete: what was delivered. For blocked: what's blocking and what unblocks it.",
		}),
	),
});

// ─── Extension entrypoint ───────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	/** Reconstructed view of the current goal, refreshed on every state-changing event. */
	let goal: GoalView | undefined;
	let streak: ReturnType<typeof advanceGoalStreak> = initialGoalStreak();
	let offered: { prompt: string; generation: number } | undefined;
	let observed: { goalId: string; revision: string; automatic: boolean; activity: boolean; failedBash: boolean; successfulTool: boolean } | undefined;
	let usageCtx: ExtensionContext | undefined;
	const usageBridge = getGoalUsageBridge();
	const captureUsage = (ctx: ExtensionContext) => {
		usageCtx = ctx;
		const current = reconstructGoal(ctx);
		return current?.status === "active" ? current.goalId : undefined;
	};
	const recordUsage = (goalId: string, worker: string, eventId: string, tokens: number) => {
		const ctx = usageCtx;
		if (!ctx || !Number.isSafeInteger(tokens) || tokens <= 0) return;
		const duplicate = ctx.sessionManager.getBranch().some((entry) => {
			if (entry.type !== "custom" || entry.customType !== "goal/worker-usage") return false;
			const data = entry.data as { goalId?: string; worker?: string; eventId?: string } | undefined;
			return data?.goalId === goalId && data.worker === worker && data.eventId === eventId;
		});
		if (duplicate) return;
		pi.appendEntry("goal/worker-usage", { goalId, worker, eventId, tokens });
		checkBudget(ctx);
	};
	usageBridge.capture = captureUsage;
	usageBridge.record = recordUsage;

	/** Monotonic counter used to invalidate scheduled auto-continue timers. */
	let autoContinueGeneration = 0;

	/** Wall-clock of the most recent interactive/rpc user input — used to guard against
	 * stomping on a typing user. We refresh this every time `on("input")` fires with
	 * a non-extension source. */
	let lastUserInputAt = 0;

	/** Hard cap counter — defense in depth against any infinite-loop bug. */
	let autoContinueCount = 0;

	/** Has the budget-limit wrap-up prompt already been delivered for this goal? */
	let budgetWrapUpSent = false;

	/** Number of consecutive agent_end events whose final assistant message stopped
	 * with `error`. Reset on any non-error stopReason. After this
	 * exceeds CONSECUTIVE_ERROR_PAUSE_THRESHOLD, we auto-pause the goal so a stuck
	 * LLM doesn't burn the budget retrying. */
	let consecutiveErrorEnds = 0;
	const CONSECUTIVE_ERROR_PAUSE_THRESHOLD = 2;
	/** Avoid spamming the same plan-mode suppression notice after every turn. */
	let planModeSuppressionNotified = false;

	/**
	 * Pi's core may run auto-compaction after `agent_end` while the original
	 * extension-triggered prompt is still unwinding. During that window
	 * `ctx.isIdle()` can be true even though starting another prompt may race the
	 * core post-run continuation path. Track compaction explicitly and hold goal
	 * auto-continuation until compaction settles.
	 */
	let postAgentCompactionInFlight = false;
	let compactionSettleTimer: NodeJS.Timeout | undefined;
	let compactionWatchdogTimer: NodeJS.Timeout | undefined;

	/**
	 * Re-derive the branch-local goal view.
	 *
	 * `syncBudgetFlag` is only set when the branch identity itself changed
	 * (session start / branch switch): there the sticky "already wrapped up"
	 * state has to be restored from the persisted status. On ordinary refreshes
	 * it must NOT be touched — `turn_end` appends the `budget_limited` status and
	 * refreshes immediately, so syncing here would mark the wrap-up as sent
	 * before `agent_end` ever got the chance to deliver it (the budget-limit
	 * prompt was unreachable for exactly this reason).
	 */
	const refresh = (ctx: ExtensionContext, opts: { syncBudgetFlag?: boolean } = {}) => {
		const next = reconstructGoal(ctx);
		if (goal?.goalId !== next?.goalId || goal?.revision !== next?.revision) {
			autoContinueGeneration += 1;
			streak = initialGoalStreak();
			consecutiveErrorEnds = 0;
		}
		goal = next;
		if (opts.syncBudgetFlag) budgetWrapUpSent = goal?.status === "budget_limited";
		if (ctx.hasUI) {
			ctx.ui.setStatus(STATUS_KEY, renderFooter(goal));
		}
	};

	// ─── Lifecycle: keep `goal` in sync with the branch ─────────────────────

	pi.on("session_start", async (_event, ctx) => {
		usageCtx = ctx;
		streak = initialGoalStreak();
		autoContinueCount = 0;
		refresh(ctx, { syncBudgetFlag: true });
	});

	pi.on("session_tree", async (_event, ctx) => {
		// Branch switch → goal might be entirely different now.
		streak = initialGoalStreak();
		observed = offered = undefined;
		usageCtx = ctx;
		autoContinueGeneration += 1;
		autoContinueCount = 0;
		refresh(ctx, { syncBudgetFlag: true });
	});

	pi.on("session_before_compact", async () => {
		markCompactionInFlight();
	});

	pi.on("session_compact", async () => {
		scheduleCompactionClear();
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		usageCtx = undefined;
		if (usageBridge.capture === captureUsage) delete usageBridge.capture;
		if (usageBridge.record === recordUsage) delete usageBridge.record;
		// Cancel any pending auto-continue timers so they can't fire after the
		// session is replaced/quit and try to sendUserMessage on a stale state.
		for (const t of pendingTimers) clearTimeout(t);
		pendingTimers.clear();
		clearCompactionInFlight();
		// Bump generation so any in-flight check that races shutdown sees a
		// mismatch and bails.
		autoContinueGeneration += 1;
		// Best-effort: clear footer.
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
	});

	// ─── Token accounting on every LLM turn ─────────────────────────────────

	pi.on("turn_end", async (_event, ctx) => checkBudget(ctx));

	function checkBudget(ctx: ExtensionContext) {
		refresh(ctx);
		if (!goal) return;

		// If we just crossed the budget and we're still active, switch to
		// budget_limited and emit a single wrap-up prompt on the *next* loop.
		// We don't sendUserMessage here; agent_end will handle it.
		if (
			goal.status === "active" &&
			goal.tokenBudget &&
			goal.tokensUsed >= goal.tokenBudget &&
			!budgetWrapUpSent
		) {
			appendStatus(pi, "budget_limited", {
				summary: `auto: tokensUsed ${goal.tokensUsed} ≥ budget ${goal.tokenBudget}`,
			});
			refresh(ctx);
		}
	}

	pi.on("before_agent_start", async (event, ctx) => {
		const current = reconstructGoal(ctx);
		const automatic = offered !== undefined && offered.generation === autoContinueGeneration &&
			event.messageType === "user" && event.prompt === offered.prompt;
		offered = undefined;
		observed = current?.status === "active" ? {
			goalId: current.goalId, revision: current.revision, automatic,
			activity: false, failedBash: false, successfulTool: false,
		} : undefined;
	});
	pi.on("tool_execution_end", async (event) => {
		if (!observed || event.durationMs === undefined) return;
		if (event.toolName === "get_goal" || event.toolName === "update_goal") return;
		observed.activity = true;
		if (!event.isError) observed.successfulTool = true;
		else if (event.toolName === "bash") observed.failedBash = true;
	});

	// ─── Auto-continuation after the agent loop fully settles ───────────────

	pi.on("input", async (event, _ctx) => {
		if (event.source === "interactive" || event.source === "rpc") {
			lastUserInputAt = Date.now();
			// Any incoming real user input invalidates a pending continuation.
			autoContinueGeneration += 1;
		}
	});

	/**
	 * `agent_settled` fires only after the run has *fully* settled — no automatic
	 * retry, core auto-compaction, or queued continuation is still pending — so
	 * it is a far safer anchor for auto-continuation than `agent_end`, which
	 * fires while Pi may still run post-run work. Older pi builds don't emit it;
	 * `agent_end` stays wired as the fallback and stands down as soon as one
	 * `agent_settled` has been observed.
	 */
	let sawAgentSettled = false;
	let lastAgentEnd: { messages: { role: string; stopReason?: string; content?: unknown }[] } | undefined;

	pi.on("agent_settled", async (event, ctx) => {
		sawAgentSettled = true;
		const pending = lastAgentEnd;
		lastAgentEnd = undefined;
		const attempt = observed;
		observed = undefined;
		refresh(ctx);
		if (attempt && goal?.goalId === attempt.goalId && goal.revision === attempt.revision && goal.status === "active") {
			const messages = pending?.messages ?? [];
			const final = [...messages].reverse().find((message) => message.role === "assistant");
			streak = advanceGoalStreak(streak, { ...attempt, interrupted: event.aborted,
				finalText: Array.isArray(final?.content) && final.content.some((part) => part.type === "text" && Boolean(part.text?.trim())),
			});
			if (streak.blocked) {
				autoContinueGeneration += 1;
				const summary = streak.blocked === "empty" ? "Three empty automatic goal attempts" : "Three goal turns with failed Bash and no successful tool";
				appendStatus(pi, "blocked", { summary, origin: "automatic" });
				refresh(ctx);
				if (ctx.hasUI) ctx.ui.notify(`${summary}. Goal blocked; /goal resume to retry.`, "warning");
				if (event.aborted) pausePortfolioContinuation();
				return;
			}
		} else {
			streak = initialGoalStreak();
		}
		if (event.aborted) {
			autoContinueGeneration += 1;
			pausePortfolioContinuation();
			if (goal?.status === "active" && !postAgentCompactionInFlight && !compactionIntentActive()) {
				appendStatus(pi, "paused", { summary: "Goal run interrupted", origin: "user" });
				refresh(ctx);
			}
			return;
		}
		// Error accounting already happened in agent_end (the only hook carrying
		// the run's messages, and it fires exactly once per run) — counting again
		// here would auto-pause the goal after a single failed response.
		await handleRunFinished(pending?.messages ?? [], ctx, { accountErrors: false });
	});

	pi.on("agent_end", async (event, ctx) => {
		lastAgentEnd = { messages: event.messages };
		// Once pi has proven it emits agent_settled, that is the anchor: it is the
		// only signal that no retry/compaction/queued continuation is still coming.
		await handleRunFinished(event.messages, ctx, { schedule: !sawAgentSettled });
	});

	async function handleRunFinished(
		messages: { role: string; stopReason?: string }[],
		ctx: ExtensionContext,
		opts: { accountErrors?: boolean; schedule?: boolean } = {},
	) {
		const accountErrors = opts.accountErrors ?? true;
		const schedule = opts.schedule ?? true;
		const event = { messages };
		// Refresh view first — the just-finished loop may have called update_goal,
		// hit the budget, etc. (turn_end refreshes too but this is the only
		// hook guaranteed to fire AFTER all turn_ends.)
		refresh(ctx);
		if (!goal) return;

		// Inspect the final assistant message: track consecutive error
		// endings so we can auto-pause on persistent failures (auth, rate-limit,
		// etc.) instead of burning the budget retrying.
		const finalAssistant = [...event.messages]
			.reverse()
			.find((m) => m.role === "assistant");
		const stop = finalAssistant?.stopReason;
		const errored = accountErrors && stop === "error";
		if (errored) {
			consecutiveErrorEnds += 1;
			if (
				consecutiveErrorEnds >= CONSECUTIVE_ERROR_PAUSE_THRESHOLD &&
				(goal.status === "active" || goal.status === "budget_limited")
			) {
				appendStatus(pi, "paused", {
					summary: `auto: ${CONSECUTIVE_ERROR_PAUSE_THRESHOLD} consecutive ${stop} responses`,
				});
				refresh(ctx);
				if (ctx.hasUI) {
					ctx.ui.notify(
						`Goal auto-paused after ${CONSECUTIVE_ERROR_PAUSE_THRESHOLD} consecutive ${stop} responses. /goal resume to retry.`,
						"warning",
					);
				}
				consecutiveErrorEnds = 0;
				return;
			}
			// Below the threshold: fall through and let the normal continuation
			// scheduling try once more (transient-blip recovery).
		} else if (accountErrors) {
			consecutiveErrorEnds = 0;
		}

		if (!schedule) return; // agent_settled will schedule once the run truly settles
		if (!ctx.hasUI) return; // Print/RPC mode: never auto-continue.

		if (isPlanModeActive(ctx) && (goal.status === "active" || goal.status === "budget_limited")) {
			if (!planModeSuppressionNotified) {
				ctx.ui.notify(
					"Goal auto-continuation is paused while plan mode is active. Use /execute to resume goal continuation.",
					"info",
				);
				planModeSuppressionNotified = true;
			}
			return;
		}
		planModeSuppressionNotified = false;

		// Budget wrap-up: emit exactly once when status flipped to budget_limited.
		if (goal.status === "budget_limited" && !budgetWrapUpSent) {
			budgetWrapUpSent = true;
			scheduleContinuation(BUDGET_LIMIT_PROMPT(goal), pi, ctx);
			return;
		}

		// Active goal: re-engage the assistant.
		if (goal.status === "active") {
			scheduleContinuation(CONTINUATION_PROMPT(goal), pi, ctx);
		}
	}

	/**
	 * Tracked timer handles so session_shutdown can cancel any pending
	 * auto-continuation timers. Without this, a timer can fire after pi has
	 * begun tearing down the session and try to sendUserMessage on a stale
	 * state, producing extension errors or spurious messages.
	 */
	const pendingTimers = new Set<NodeJS.Timeout>();

	function scheduleContinuation(
		prompt: string,
		pi: ExtensionAPI,
		ctx: ExtensionContext,
	) {
		const myGen = ++autoContinueGeneration;
		if (autoContinueCount >= AUTO_CONTINUE_HARD_LIMIT_PER_SESSION) {
			if (ctx.hasUI) {
				ctx.ui.notify(
					`goal: auto-continue hard-limit (${AUTO_CONTINUE_HARD_LIMIT_PER_SESSION}) hit — pausing`,
					"warning",
				);
			}
			appendStatus(pi, "paused", { summary: "auto: hard-limit reached" });
			return;
		}
		armContinuationTimer(prompt, pi, ctx, myGen, AUTO_CONTINUE_IDLE_DELAY_MS, Date.now());
	}

	/** True while anything makes a new prompt unsafe/impossible to submit. */
	function continuationBlocked(ctx: ExtensionContext): boolean {
		return (
			postAgentCompactionInFlight ||
			compactionIntentActive() ||
			!ctx.isIdle() ||
			ctx.hasPendingMessages()
		);
	}

	function armContinuationTimer(
		prompt: string,
		pi: ExtensionAPI,
		ctx: ExtensionContext,
		generation: number,
		delayMs: number,
		startedAt: number,
	) {
		const timer: NodeJS.Timeout = setTimeout(() => {
			pendingTimers.delete(timer);
			if (generation !== autoContinueGeneration) return; // preempted by user input or branch switch

			if (continuationBlocked(ctx)) {
				retryDelivery(prompt, pi, ctx, generation, startedAt, AUTO_CONTINUE_BUSY_RETRY_MS);
				return;
			}

			const msSinceUserInput = Date.now() - lastUserInputAt;
			if (msSinceUserInput < USER_INPUT_GRACE_MS) {
				retryDelivery(
					prompt,
					pi,
					ctx,
					generation,
					startedAt,
					Math.max(USER_INPUT_GRACE_MS - msSinceUserInput, AUTO_CONTINUE_BUSY_RETRY_MS),
				);
				return;
			}

			// Re-derive once more right before firing, in case a status entry was
			// appended during the grace window.
			const live = reconstructGoal(ctx);
			if (!live) return;
			if (live.status !== "active" && live.status !== "budget_limited") return;
			if (live.goalId !== goal?.goalId || live.revision !== goal.revision || isPlanModeActive(ctx)) return;
			if (live.status === "active" && budgetExhausted(live)) { checkBudget(ctx); return; }
			autoContinueCount += 1;
			const userMessagesBefore = countUserMessages(ctx);
			offered = prompt === CONTINUATION_PROMPT(live) ? { prompt, generation } : undefined;
			pi.sendUserMessage(prompt, { deliverAs: "followUp" });
			armDeliveryCheck(prompt, pi, ctx, generation, startedAt, userMessagesBefore);
		}, delayMs);
		pendingTimers.add(timer);
		// Allow node to exit even when the timer is pending (defensive — pi's
		// runtime keeps the process alive on its own).
		if (typeof timer.unref === "function") timer.unref();
	}

	/**
	 * Re-arm, unless we've been trying to hand off this continuation for longer
	 * than the delivery window (in which case something is structurally wrong and
	 * silently spinning forever would be worse than pausing with a message).
	 */
	function retryDelivery(
		prompt: string,
		pi: ExtensionAPI,
		ctx: ExtensionContext,
		generation: number,
		startedAt: number,
		delayMs: number,
	) {
		if (Date.now() - startedAt > AUTO_CONTINUE_DELIVERY_WINDOW_MS) {
			if (ctx.hasUI) {
				ctx.ui.notify(
					"Goal auto-continuation could not be delivered (pi stayed busy/compacting). Pausing — /goal resume to retry.",
					"warning",
				);
			}
			appendStatus(pi, "paused", { summary: "auto: continuation could not be delivered" });
			refresh(ctx);
			return;
		}
		armContinuationTimer(prompt, pi, ctx, generation, delayMs, startedAt);
	}

	/**
	 * Delivery receipt for a fired continuation.
	 *
	 * `pi.sendUserMessage` is fire-and-forget — the runtime catches the rejection
	 * and turns it into an `Extension "<runtime>" error` toast, so the extension
	 * never learns that the prompt bounced. The most common bounce is
	 * "Cannot submit a prompt while compaction is in progress", which pi raises
	 * from the instant `ctx.compact()` runs — i.e. before `session_before_compact`
	 * arms our compaction guard. Historically that single dropped prompt ended
	 * the goal loop until the user manually ran /goal pause + /goal resume.
	 *
	 * So: verify. If no user message landed on the branch and pi is idle again,
	 * the prompt never made it — re-arm instead of going quiet.
	 */
	function armDeliveryCheck(
		prompt: string,
		pi: ExtensionAPI,
		ctx: ExtensionContext,
		generation: number,
		startedAt: number,
		userMessagesBefore: number,
	) {
		const timer: NodeJS.Timeout = setTimeout(() => {
			pendingTimers.delete(timer);
			if (generation !== autoContinueGeneration) return;
			if (countUserMessages(ctx) > userMessagesBefore) return; // delivered
			if (!ctx.isIdle() || ctx.hasPendingMessages()) return; // accepted, just not visible yet

			const live = reconstructGoal(ctx);
			if (!live) return;
			if (live.status !== "active" && live.status !== "budget_limited") return;

			// The send was refused. Don't let the failed attempt consume the
			// session-wide auto-continue budget, and try again.
			autoContinueCount = Math.max(0, autoContinueCount - 1);
			retryDelivery(prompt, pi, ctx, generation, startedAt, AUTO_CONTINUE_BUSY_RETRY_MS);
		}, AUTO_CONTINUE_VERIFY_MS);
		pendingTimers.add(timer);
		if (typeof timer.unref === "function") timer.unref();
	}

	function markCompactionInFlight() {
		postAgentCompactionInFlight = true;
		if (compactionSettleTimer) clearTimeout(compactionSettleTimer);
		compactionSettleTimer = undefined;
		if (compactionWatchdogTimer) clearTimeout(compactionWatchdogTimer);
		compactionWatchdogTimer = setTimeout(() => {
			postAgentCompactionInFlight = false;
			compactionWatchdogTimer = undefined;
		}, AUTO_CONTINUE_COMPACTION_WATCHDOG_MS);
		if (typeof compactionWatchdogTimer.unref === "function") {
			compactionWatchdogTimer.unref();
		}
	}

	function scheduleCompactionClear() {
		if (compactionSettleTimer) clearTimeout(compactionSettleTimer);
		compactionSettleTimer = setTimeout(() => {
			clearCompactionInFlight();
		}, AUTO_CONTINUE_COMPACTION_SETTLE_MS);
		if (typeof compactionSettleTimer.unref === "function") {
			compactionSettleTimer.unref();
		}
	}

	function clearCompactionInFlight() {
		postAgentCompactionInFlight = false;
		if (compactionSettleTimer) clearTimeout(compactionSettleTimer);
		compactionSettleTimer = undefined;
		if (compactionWatchdogTimer) clearTimeout(compactionWatchdogTimer);
		compactionWatchdogTimer = undefined;
	}

	// ─── Model-callable tools: get_goal / update_goal ─────────────────────────

	pi.registerTool({
		name: "get_goal",
		label: "get goal",
		description:
			"Inspect the current pi /goal state for this branch without mutating it. Returns null when no goal is active.",
		parameters: GetGoalParams,

		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const live = reconstructGoal(ctx);
			goal = live;
			refresh(ctx);
			return {
				content: [
					{
						type: "text" as const,
						text: live ? renderGoalDump(live) : "No active goal on this branch.",
					},
				],
				details: { goal: live ?? null },
			};
		},
	});

	pi.registerTool({
		name: "update_goal",
		label: "update goal",
		description:
			"Mark the active goal complete with evidence, blocked after the same blocker for at least three turns, or paused only when the user explicitly requests it.",
		parameters: UpdateGoalParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!goal) {
				return {
					content: [
						{
							type: "text",
							text: "No active goal on this branch. update_goal is a no-op.",
						},
					],
					details: { ok: false, reason: "no_goal" },
					isError: true,
				};
			}
			const { status, summary } = params;
			if (status !== "complete" && status !== "blocked" && status !== "paused") throw new Error("Invalid goal status");
			if (status === "paused") {
				autoContinueGeneration += 1;
				pausePortfolioContinuation();
			}
			appendStatus(pi, status, { summary: typeof summary === "string" ? summary : undefined, origin: "agent" });
			refresh(ctx);
			return {
				content: [
					{
						type: "text",
						text: `Goal marked ${params.status}.${
							params.summary ? `\n\n${params.summary}` : ""
						}`,
					},
				],
				details: { ok: true, status: params.status, summary: params.summary },
			};
		},
	});

	// ─── Slash command: /goal …  ─────────────────────────────────────────────

	pi.registerCommand("goal", {
		description: "Set or view a persistent objective that pi auto-continues toward",
		handler: async (rawArgs: string, ctx: ExtensionCommandContext) => {
			const args = rawArgs.trim();
			refresh(ctx);

			// /goal  (no args)  → show
			if (!args) {
				ctx.ui.notify(renderGoalDump(goal), "info");
				return;
			}

			// Subcommands
			const head = args.split(/\s+/, 1)[0];
			const tail = args.slice(head.length).trim();
			const sub = head.toLowerCase();

			if (sub === "pause") {
				autoContinueGeneration += 1;
				pausePortfolioContinuation();
				return setStatus(pi, ctx, "paused");
			}
			if (sub === "resume" || sub === "unpause") {
				if (!goal) {
					ctx.ui.notify("No goal to resume. Set one first: /goal <text>", "warning");
					return;
				}
				if (budgetExhausted(goal)) {
					ctx.ui.notify("Goal budget is exhausted. Raise it within the configured maximum or start a new goal.", "warning");
					return;
				}
				// On resume, also reset the budget wrap-up flag and error counter so the
				// user can extend the budget / retry after transient errors.
				const wasStalled =
					goal.status === "paused" ||
					goal.status === "blocked" ||
					goal.status === "budget_limited";
				budgetWrapUpSent = false;
				consecutiveErrorEnds = 0;
				streak = initialGoalStreak();
				setStatus(pi, ctx, "active");
				// If we were stalled and the agent is currently idle, manually push
				// a continuation — there's no in-flight agent_end to do it for us.
				if (wasStalled && ctx.isIdle()) {
					const live = reconstructGoal(ctx);
					if (live) scheduleContinuation(CONTINUATION_PROMPT(live), pi, ctx);
				}
				return;
			}
			if (sub === "blocked" || sub === "block") {
				return setStatus(pi, ctx, "blocked", tail);
			}
			if (sub === "done" || sub === "complete") {
				return setStatus(pi, ctx, "complete", tail);
			}
			if (sub === "clear" || sub === "remove" || sub === "delete") {
				if (!goal) {
					ctx.ui.notify("No goal to clear.", "info");
					return;
				}
				// Clearing = appending an explicit "complete" with summary, then forgetting in-memory.
				appendStatus(pi, "complete", { summary: "cleared by user", origin: "user" });
				goal = undefined;
				autoContinueGeneration += 1;
				if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
				ctx.ui.notify("Goal cleared.", "info");
				return;
			}
			if (sub === "budget") {
				if (!goal) {
					ctx.ui.notify("Set a goal first: /goal <text>", "warning");
					return;
				}
				const raw = tail.toLowerCase();
				const clearsBudget = raw === "" || raw === "none" || raw === "off" || raw === "0";
				const parsed = clearsBudget ? undefined : parseTokenBudget(raw);
				if (parsed === null) {
					ctx.ui.notify(`Invalid budget "${tail}". Use a number (e.g. 50000, 50k, 1m) or "none" to clear.`, "warning");
					return;
				}
				if (parsed !== undefined && MAX_TOKEN_BUDGET !== undefined && parsed > MAX_TOKEN_BUDGET) {
					ctx.ui.notify(`Budget exceeds the configured maximum (${MAX_TOKEN_BUDGET} tokens).`, "warning");
					return;
				}
				const next = effectiveTokenBudget(parsed);
				const exhausted = next !== undefined && next <= goal.tokensUsed;
				pi.appendEntry<GoalBudgetEntry>("goal/budget", { tokenBudget: parsed, t: Date.now() });
				if (goal.status === "budget_limited" && !exhausted) {
					pi.appendEntry<GoalStatusEntry>("goal/status", {
						status: "active", summary: "budget raised by user", origin: "user", t: Date.now(),
					});
					budgetWrapUpSent = false;
				} else if (goal.status === "active" && exhausted) {
					pi.appendEntry<GoalStatusEntry>("goal/status", {
						status: "budget_limited", summary: "goal budget exhausted", origin: "user", t: Date.now(),
					});
					autoContinueGeneration += 1;
				}
				refresh(ctx);
				ctx.ui.notify(
					`Goal budget ${next === undefined ? "cleared" : `${clearsBudget ? "reset" : "set"} to ${formatTokens(next)} tokens`}.`,
					"info",
				);
				return;
			}

			const editing = sub === "edit";
			if (editing && !goal) {
				ctx.ui.notify("No goal to edit. Set one first: /goal <text>", "warning");
				return;
			}
			let objective = editing ? tail : args;
			if (sub === "file") {
				if (!tail) {
					ctx.ui.notify("Usage: /goal file <path>", "warning");
					return;
				}
				try {
					objective = readObjectiveFile(ctx.cwd, tail);
				} catch (error) {
					ctx.ui.notify(`Cannot snapshot goal file: ${error instanceof Error ? error.message : String(error)}`, "warning");
					return;
				}
			}
			if (!objective.trim()) {
				ctx.ui.notify("Goal objective must not be empty.", "warning");
				return;
			}
			if (objective.length > MAX_OBJECTIVE_CHARS) {
				ctx.ui.notify(
					`Objective too long (${objective.length} chars, max ${MAX_OBJECTIVE_CHARS}).`,
					"warning",
				);
				return;
			}

			const t = Date.now();
			if (editing) {
				pi.appendEntry<GoalEditEntry>("goal/edit", { objective, t, origin: "user" });
			} else {
				pi.appendEntry<GoalSetEntry>("goal/set", {
					objective,
					tokenBudget: MAX_TOKEN_BUDGET,
					goalId: randomUUID(),
					t,
					origin: "user",
				});
				budgetWrapUpSent = false;
			}
			autoContinueGeneration += 1;
			refresh(ctx);
			if (!goal) {
				// Shouldn't happen — we just appended — but stay defensive.
				ctx.ui.notify("Failed to set goal.", "error");
				return;
			}

			ctx.ui.notify(
				editing
					? "Goal objective updated. Usage and status were preserved."
					: "Goal set. Auto-continuation is ON. /goal pause to halt it.",
				"info",
			);

			// Engage the agent with the (new) objective. If already streaming, this
			// becomes a steer; otherwise schedule through the same guarded path as
			// auto-continuation so post-agent compaction cannot race a new prompt.
			if (goal.status !== "active" || budgetExhausted(goal)) return;
			const prompt = editing ? OBJECTIVE_UPDATED_PROMPT : NEW_GOAL_PROMPT;
			if (ctx.isIdle()) {
				scheduleContinuation(prompt, pi, ctx);
			} else {
				pi.sendUserMessage(prompt, { deliverAs: "steer" });
			}
		},

		// Autocomplete subcommand names after `/goal `.
		getArgumentCompletions: (prefix: string) => {
			const subs = [
				{ value: "pause", description: "halt auto-continuation" },
				{ value: "resume", description: "resume auto-continuation" },
				{ value: "blocked", description: "mark blocked (model usually does this)" },
				{ value: "done", description: "mark complete" },
				{ value: "clear", description: "clear the goal" },
				{ value: "edit", description: "edit the objective without resetting usage" },
				{ value: "file", description: "set the objective from a UTF-8 file snapshot" },
				{ value: "budget", description: "set/clear token budget" },
			];
			const p = prefix.trim().toLowerCase();
			// Only complete the FIRST token of the args.
			if (p.includes(" ")) return null;
			// NOTE: pi-tui's AutocompleteItem requires `label: string` — without it,
			// CombinedAutocompleteProvider.applyCompletion crashes on `item.label.endsWith("/")`.
			return subs
				.filter((s) => s.value.startsWith(p))
				.map((s) => ({ value: s.value, label: s.value, description: s.description }));
		},
	});

	pi.on("before_agent_start", (event, ctx) => {
		const live = reconstructGoal(ctx);
		if (live?.status === "active" && !budgetExhausted(live)) {
			event.systemPromptOptions.sections.pi_goal_context = goalPromptSection(live);
		} else {
			delete event.systemPromptOptions.sections.pi_goal_context;
		}
	});

	// Internal handles for unit tests (loaded via dynamic import).
	(pi as unknown as { __goalModeInternals?: unknown }).__goalModeInternals = {
		reconstructGoal,
		countUserMessages,
		compactionIntentActive,
		constants: {
			AUTO_CONTINUE_IDLE_DELAY_MS,
			AUTO_CONTINUE_BUSY_RETRY_MS,
			AUTO_CONTINUE_VERIFY_MS,
			AUTO_CONTINUE_COMPACTION_SETTLE_MS,
			USER_INPUT_GRACE_MS,
		},
		state: () => ({ autoContinueCount, budgetWrapUpSent, sawAgentSettled }),
	};
}

function pausePortfolioContinuation(): void {
	(globalThis as { __piPausePortfolioContinuation?: () => void }).__piPausePortfolioContinuation?.();
}

// ─── Append helpers ─────────────────────────────────────────────────────────

function appendStatus(
	pi: ExtensionAPI,
	status: GoalStatus,
	opts: { summary?: string; origin?: GoalStatusEntry["origin"] } = {},
): void {
	pi.appendEntry<GoalStatusEntry>("goal/status", {
		status,
		t: Date.now(),
		summary: opts.summary,
		origin: opts.origin ?? "automatic",
	});
}

function setStatus(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	status: GoalStatus,
	summary?: string,
): void {
	appendStatus(pi, status, { summary, origin: "user" });
	// Re-derive immediately so the footer + notify reflect the change.
	const live = reconstructGoal(ctx);
	if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, renderFooter(live));
	ctx.ui.notify(`Goal marked ${status}.`, "info");
}

function readObjectiveFile(cwd: string, rawPath: string): string {
	const quoted = rawPath.length >= 2 &&
		((rawPath.startsWith('"') && rawPath.endsWith('"')) || (rawPath.startsWith("'") && rawPath.endsWith("'")));
	const path = quoted ? rawPath.slice(1, -1) : rawPath;
	if (!path) throw new Error("provide a path");

	const fd = openSync(resolve(cwd, path), constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw new Error("expected a regular file");
		const tooLarge = `file exceeds ${MAX_OBJECTIVE_FILE_BYTES} bytes`;
		if (stat.size > MAX_OBJECTIVE_FILE_BYTES) throw new Error(tooLarge);
		const buffer = Buffer.alloc(MAX_OBJECTIVE_FILE_BYTES + 1);
		let size = 0;
		while (size < buffer.length) {
			const read = readSync(fd, buffer, size, buffer.length - size, null);
			if (read === 0) break;
			size += read;
		}
		if (size > MAX_OBJECTIVE_FILE_BYTES) throw new Error(tooLarge);
		const objective = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
		if (objective.includes("\0")) throw new Error("expected UTF-8 text without NUL bytes");
		return objective;
	} finally {
		closeSync(fd);
	}
}

function effectiveTokenBudget(stored?: number): number | undefined {
	const budget = stored !== undefined && Number.isSafeInteger(stored) && stored > 0 ? stored : undefined;
	if (MAX_TOKEN_BUDGET === undefined) return budget;
	return budget === undefined ? MAX_TOKEN_BUDGET : Math.min(budget, MAX_TOKEN_BUDGET);
}

function budgetExhausted(goal: GoalView): boolean {
	return goal.tokenBudget !== undefined && goal.tokensUsed >= goal.tokenBudget;
}

/**
 * Parse a token budget like "50000", "50k", "1.5m" into an integer count.
 * Returns null on invalid input.
 */
function parseTokenBudget(raw: string): number | null {
	const m = raw.match(/^(\d+(?:\.\d+)?)\s*([km])?$/);
	if (!m) return null;
	const n = Number.parseFloat(m[1]);
	if (!Number.isFinite(n) || n < 0) return null;
	const suffix = m[2];
	const scaled =
		suffix === "k" ? n * 1_000 : suffix === "m" ? n * 1_000_000 : n;
	const rounded = Math.round(scaled);
	if (!Number.isSafeInteger(rounded) || rounded <= 0) return null;
	return rounded;
}
