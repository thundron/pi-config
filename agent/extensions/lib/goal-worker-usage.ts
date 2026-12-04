import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface GoalUsageBridge {
	capture?(ctx: ExtensionContext): string | undefined;
	record?(goalId: string, worker: string, eventId: string, tokens: number): void;
}

/** Goal mode installs runtime-specific hooks and clears them on shutdown. */
export function getGoalUsageBridge(): GoalUsageBridge {
	const global = globalThis as { __piGoalUsageBridge?: GoalUsageBridge };
	return global.__piGoalUsageBridge ??= {};
}

function reportedTokens(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function assistantMessageTokens(event: unknown): number {
	const ev = event as { type?: unknown; message?: { role?: unknown; usage?: { input?: unknown; output?: unknown } } } | null | undefined;
	if (ev?.type !== "message_end" || ev.message?.role !== "assistant") return 0;
	const usage = ev.message.usage;
	// Use the same input + output metric as parent turns, not totalTokens or caches.
	return reportedTokens(usage?.input) + reportedTokens(usage?.output);
}

/** Capture at submission, before worktree setup or semaphore waits. */
export function captureGoalWorkerUsage(ctx: ExtensionContext, worker: string): ((event: unknown) => void) | undefined {
	const { capture, record } = getGoalUsageBridge();
	if (!capture || !record) return undefined;
	const goalId = capture(ctx);
	if (!goalId) return undefined;

	// One namespace per child launch, not per worker name or PID (both may be reused).
	// Pi emits one authoritative message_end per message; turn_end and agent_end
	// repeat payloads and are not accounting events. No buffered history or raw
	// log replay: only live events reaching this watcher can be attributed.
	const processKey = randomUUID();
	let sequence = 0;
	return (event) => {
		// Never forward a stale worker to a replacement runtime or recapture its goal.
		const current = getGoalUsageBridge();
		if (current.capture !== capture || current.record !== record) return;
		const tokens = assistantMessageTokens(event);
		if (tokens > 0 && Number.isSafeInteger(tokens)) {
			record(goalId, worker, `${processKey}:${++sequence}`, tokens);
		}
	};
}
