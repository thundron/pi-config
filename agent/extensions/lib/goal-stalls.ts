export interface GoalStreak {
	empty: number;
	execution: number;
}

export interface GoalTurnObservation {
	automatic: boolean;
	interrupted: boolean;
	finalText: boolean;
	activity: boolean;
	failedBash: boolean;
	successfulTool: boolean;
}

const STALL_LIMIT = 3;

export function initialGoalStreak(): GoalStreak {
	return { empty: 0, execution: 0 };
}

export function advanceGoalStreak(
	previous: Readonly<GoalStreak>,
	observation: Readonly<GoalTurnObservation>,
): GoalStreak & { blocked?: "empty" | "execution" } {
	const { automatic, interrupted, finalText, activity, failedBash, successfulTool } = observation;
	const empty = automatic && !activity && (interrupted || !finalText)
		? Math.min(previous.empty + 1, STALL_LIMIT)
		: 0;
	const execution = failedBash && !successfulTool
		? Math.min(previous.execution + 1, STALL_LIMIT)
		: 0;

	// Tool outcomes normally imply activity. If both streaks reach the limit,
	// report the more specific execution failure.
	if (execution === STALL_LIMIT) return { empty, execution, blocked: "execution" };
	if (empty === STALL_LIMIT) return { empty, execution, blocked: "empty" };
	return { empty, execution };
}
