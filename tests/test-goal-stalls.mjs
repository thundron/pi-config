#!/usr/bin/env node
import assert from "node:assert/strict";
import { advanceGoalStreak, initialGoalStreak } from "../agent/extensions/lib/goal-stalls.ts";

assert.deepEqual(initialGoalStreak(), { empty: 0, execution: 0 });

// Truth tables, with columns in binary order (false before true).
const emptyByTurn = [
	// Columns: interrupted, finalText, activity
	[false, false, false, false, false, false, false, false], // manual
	[true, false, false, false, true, false, true, false], // automatic
];
// Columns: failedBash, successfulTool
const executionByToolOutcome = [false, false, true, false];
const increment = [1, 2, 3, 3];

// Cross the tables to cover all 64 observations, including the case where
// tool outcomes and activity disagree, for every bounded pair of counters.
for (const automatic of [false, true]) {
	for (const [turn, countsEmpty] of emptyByTurn[Number(automatic)].entries()) {
		for (const [tools, countsExecution] of executionByToolOutcome.entries()) {
			const observation = Object.freeze({
				automatic,
				interrupted: Boolean(turn & 4),
				finalText: Boolean(turn & 2),
				activity: Boolean(turn & 1),
				failedBash: Boolean(tools & 2),
				successfulTool: Boolean(tools & 1),
			});
			for (const [priorEmpty, nextEmpty] of increment.entries()) {
				for (const [priorExecution, nextExecution] of increment.entries()) {
					const previous = Object.freeze({ empty: priorEmpty, execution: priorExecution });
					const expected = {
						empty: countsEmpty ? nextEmpty : 0,
						execution: countsExecution ? nextExecution : 0,
					};
					if (expected.execution === 3) expected.blocked = "execution";
					else if (expected.empty === 3) expected.blocked = "empty";
					assert.deepEqual(advanceGoalStreak(previous, observation), expected, JSON.stringify({ previous, observation }));
				}
			}
		}
	}
}

// Passing the full previous result must not carry a stale blocked reason.
const emptyTurn = {
	automatic: true, interrupted: false, finalText: false,
	activity: false, failedBash: false, successfulTool: false,
};
let streak = initialGoalStreak();
for (let i = 0; i < 3; i++) streak = advanceGoalStreak(streak, emptyTurn);
assert.deepEqual(streak, { empty: 3, execution: 0, blocked: "empty" });
assert.deepEqual(advanceGoalStreak(streak, { ...emptyTurn, activity: true, failedBash: true }), { empty: 0, execution: 1 });

console.log("goal stall streak tests passed");
