// A one-line status for the model: local time, UTC and how much context is left.
// Kept pure so the extension that persists it stays small and testable.

export const CLOCK_CUSTOM_TYPE = "guardian/clock";

export interface ContextUsageLike {
	tokens: number | null;
	contextWindow: number;
}

export interface TurnBudgetLike {
	turn: number;
	maxTurns: number;
}

export interface ClockMessagePayload {
	customType: typeof CLOCK_CUSTOM_TYPE;
	content: string;
	display: false;
}

export interface ClockEntryDraft extends ClockMessagePayload {
	type: "custom_message";
}

export interface TurnEndLike {
	outcome?: string;
	toolResults?: readonly unknown[];
}

const CLOCK_OPEN = "<clock>";

export function localTimeZone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function compactTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
	if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
	return String(tokens);
}

function minutePrecision(date: Date, timeZone: string): { stamp: string; offset: string } {
	const parts = new Map(
		new Intl.DateTimeFormat("en-GB", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
			timeZoneName: "shortOffset",
		})
			.formatToParts(date)
			.map((part) => [part.type, part.value] as const),
	);
	return {
		stamp: `${parts.get("year")}-${parts.get("month")}-${parts.get("day")} ${parts.get("hour")}:${parts.get("minute")}`,
		offset: (parts.get("timeZoneName") ?? "GMT").replace("GMT", "UTC"),
	};
}

export function formatClockTime(date: Date, timeZone: string): string {
	const utc = minutePrecision(date, "UTC").stamp;
	if (timeZone === "UTC") return `${utc} UTC`;
	const local = minutePrecision(date, timeZone);
	return `${local.stamp} ${timeZone} (${local.offset}) = ${utc} UTC`;
}

/** Empty when the usage is unknown, as right after a compaction. */
export function formatContextLeft(usage: ContextUsageLike | undefined): string {
	if (!usage || usage.tokens === null || !(usage.contextWindow > 0)) return "";
	const used = Math.round((usage.tokens / usage.contextWindow) * 100);
	const left = Math.max(0, Math.floor(usage.contextWindow - usage.tokens));
	return `context ${used}% used, ${compactTokens(left)} left`;
}

/** Empty when no turn limit is active. */
export function formatTurnBudget(budget: TurnBudgetLike | undefined): string {
	if (
		!budget ||
		!Number.isFinite(budget.maxTurns) ||
		!(budget.maxTurns > 0) ||
		!Number.isFinite(budget.turn) ||
		budget.turn < 0
	) {
		return "";
	}
	const maxTurns = Math.floor(budget.maxTurns);
	const turn = Math.floor(budget.turn);
	if (turn === 0) return `turn limit ${maxTurns}`;
	const remaining = Math.max(0, maxTurns - turn);
	const warnThreshold = Math.min(5, Math.max(2, Math.ceil(maxTurns * 0.1)));
	if (remaining <= warnThreshold) {
		return `turn ${turn}/${maxTurns} (${remaining} left — wrap up now: verify owned files, remove temporary debug edits, and emit your final summary)`;
	}
	return `turn ${turn}/${maxTurns}`;
}

export function renderClockLine(
	date: Date,
	timeZone: string,
	usage: ContextUsageLike | undefined,
	turnBudget?: TurnBudgetLike,
): string {
	const context = formatContextLeft(usage);
	const turns = formatTurnBudget(turnBudget);
	const parts = [formatClockTime(date, timeZone)];
	if (context) parts.push(context);
	if (turns) parts.push(turns);
	parts.push("automatic, not from the user");
	return `${CLOCK_OPEN}${parts.join(" · ")}</clock>`;
}

/**
 * Hidden custom_message payload for `before_agent_start`. Persisted in the
 * transcript so earlier turns remain byte-identical across requests (preserving
 * prompt caches, Anthropic threads, Codex WebSocket deltas, and prefix-bound
 * thinking/reasoning replay).
 */
export function makeClockMessage(
	date: Date,
	timeZone: string,
	usage: ContextUsageLike | undefined,
	turnBudget?: TurnBudgetLike,
): ClockMessagePayload {
	return {
		customType: CLOCK_CUSTOM_TYPE,
		content: renderClockLine(date, timeZone, usage, turnBudget),
		display: false,
	};
}

/** Boundary draft for `turn_end` after tool execution, before the next turn. */
export function makeClockTurnEndDraft(
	date: Date,
	timeZone: string,
	usage: ContextUsageLike | undefined,
	turnBudget?: TurnBudgetLike,
): ClockEntryDraft {
	return {
		type: "custom_message",
		...makeClockMessage(date, timeZone, usage, turnBudget),
	};
}

/**
 * Append a post-turn clock line only when tool results are about to trigger
 * another LLM request. Never append at idle settlement or on error/abort.
 */
export function shouldAppendTurnEndClock(event: TurnEndLike | undefined): boolean {
	return event?.outcome === "completed" && Array.isArray(event.toolResults) && event.toolResults.length > 0;
}
