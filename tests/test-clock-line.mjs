#!/usr/bin/env node
// Usage: node --experimental-strip-types tests/test-clock-line.mjs
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
	CLOCK_CUSTOM_TYPE,
	formatClockTime,
	formatContextLeft,
	formatTurnBudget,
	makeClockMessage,
	makeClockTurnEndDraft,
	renderClockLine,
	shouldAppendTurnEndClock,
} from "../agent/extensions/lib/clock-line.ts";

const winter = new Date(Date.UTC(2026, 11, 6, 1, 31, 45));
const summer = new Date(Date.UTC(2026, 6, 6, 23, 5, 0));

test("local time carries its zone and the UTC equivalent", () => {
	assert.equal(formatClockTime(winter, "Europe/Rome"), "2026-12-06 02:31 Europe/Rome (UTC+1) = 2026-12-06 01:31 UTC");
	assert.equal(formatClockTime(summer, "Europe/Rome"), "2026-07-07 01:05 Europe/Rome (UTC+2) = 2026-07-06 23:05 UTC", "summer time and a date that differs from UTC");
	assert.equal(formatClockTime(winter, "UTC"), "2026-12-06 01:31 UTC");
	assert.equal(formatClockTime(winter, "Asia/Kolkata"), "2026-12-06 07:01 Asia/Kolkata (UTC+5:30) = 2026-12-06 01:31 UTC");
});

test("context left is compact, and absent when unknown", () => {
	assert.equal(formatContextLeft({ tokens: 250_000, contextWindow: 1_000_000 }), "context 25% used, 750k left");
	assert.equal(formatContextLeft({ tokens: 100_000, contextWindow: 1_200_000 }), "context 8% used, 1.1M left");
	assert.equal(formatContextLeft({ tokens: 99_900, contextWindow: 100_000 }), "context 100% used, 100 left");
	assert.equal(formatContextLeft({ tokens: 1_200, contextWindow: 1_000 }), "context 120% used, 0 left", "never negative");
	assert.equal(formatContextLeft({ tokens: null, contextWindow: 1_000 }), "");
	assert.equal(formatContextLeft({ tokens: 5, contextWindow: 0 }), "");
	assert.equal(formatContextLeft(undefined), "");
});

test("the rendered line is short and says it is not from the user", () => {
	const line = renderClockLine(winter, "Europe/Rome", { tokens: 250_000, contextWindow: 1_000_000 });
	assert.equal(line, "<clock>2026-12-06 02:31 Europe/Rome (UTC+1) = 2026-12-06 01:31 UTC · context 25% used, 750k left · automatic, not from the user</clock>");
	assert.ok(line.length < 150);
	assert.ok(!renderClockLine(winter, "UTC", undefined).includes("context"));
});

test("persisted clock payloads are hidden custom messages and turn_end gates on completed tool results", () => {
	const msg = makeClockMessage(winter, "UTC", { tokens: 250, contextWindow: 1000 });
	assert.equal(msg.customType, CLOCK_CUSTOM_TYPE);
	assert.equal(msg.display, false);
	assert.ok(msg.content.startsWith("<clock>") && msg.content.includes("context 25% used, 750 left"));

	const draft = makeClockTurnEndDraft(winter, "UTC", undefined);
	assert.equal(draft.type, "custom_message");
	assert.equal(draft.customType, CLOCK_CUSTOM_TYPE);
	assert.equal(draft.display, false);
	assert.ok(draft.content.startsWith("<clock>") && !draft.content.includes("context"));

	assert.equal(shouldAppendTurnEndClock({ outcome: "completed", toolResults: [{ role: "toolResult" }] }), true);
	assert.equal(shouldAppendTurnEndClock({ outcome: "completed", toolResults: [] }), false);
	assert.equal(shouldAppendTurnEndClock({ outcome: "error", toolResults: [{ role: "toolResult" }] }), false);
	assert.equal(shouldAppendTurnEndClock({ outcome: "aborted", toolResults: [{ role: "toolResult" }] }), false);
	assert.equal(shouldAppendTurnEndClock(undefined), false);
});

test("turn budget formatting reports limit, progress, and final-stretch wrap-up warning", () => {
	assert.equal(formatTurnBudget(undefined), "");
	assert.equal(formatTurnBudget({ turn: 1, maxTurns: 0 }), "");
	assert.equal(formatTurnBudget({ turn: -1, maxTurns: 10 }), "");
	assert.equal(formatTurnBudget({ turn: 0, maxTurns: 90 }), "turn limit 90");
	assert.equal(formatTurnBudget({ turn: 12, maxTurns: 90 }), "turn 12/90");
	assert.equal(formatTurnBudget({ turn: 84, maxTurns: 90 }), "turn 84/90");
	assert.match(formatTurnBudget({ turn: 85, maxTurns: 90 }), /^turn 85\/90 \(5 left — wrap up now:/);
	assert.match(formatTurnBudget({ turn: 90, maxTurns: 90 }), /^turn 90\/90 \(0 left — wrap up now:/);
	assert.equal(formatTurnBudget({ turn: 17, maxTurns: 20 }), "turn 17/20");
	assert.match(formatTurnBudget({ turn: 18, maxTurns: 20 }), /^turn 18\/20 \(2 left — wrap up now:/);

	const lineWithTurns = renderClockLine(winter, "UTC", { tokens: 250, contextWindow: 1000 }, { turn: 85, maxTurns: 90 });
	assert.ok(lineWithTurns.includes("turn 85/90 (5 left"));
	const draftWithTurns = makeClockTurnEndDraft(winter, "UTC", undefined, { turn: 3, maxTurns: 25 });
	assert.ok(draftWithTurns.content.includes("turn 3/25"));
});

function locatePiNodeModules() {
	const managed = join(homedir(), ".pi", "agent", "install");
	const currentVersion = join(managed, "current-version");
	if (existsSync(currentVersion)) {
		const release = readFileSync(currentVersion, "utf8").trim();
		const nm = join(managed, "releases", release, "node_modules");
		if (existsSync(join(nm, "@earendil-works", "pi-ai", "package.json"))) return nm;
	}
	return null;
}

const piNodeModules = locatePiNodeModules();

test("persisted clock messages preserve Anthropic thread continuation and cache prefixes", { skip: !piNodeModules }, async () => {
	const req = createRequire(import.meta.url);
	const piAiDir = join(piNodeModules, "@earendil-works", "pi-ai");
	const piCodingDir = join(piNodeModules, "@earendil-works", "pi-coding-agent");
	const { stream: anthropicStream } = await import(pathToFileURL(join(piAiDir, "dist", "api", "anthropic-messages.js")).href);
	const { convertToLlm } = await import(pathToFileURL(join(piCodingDir, "dist", "core", "messages.js")).href);
	const opus5 = req(join(piAiDir, "dist", "providers", "data", "anthropic.json"))["anthropic-messages"]["chat:claude-opus-5"];
	if (!opus5) return;

	function sseFor(msgId, blocks, stopReason) {
		const lines = [
			"event: message_start",
			"data: " + JSON.stringify({ type: "message_start", message: { id: msgId, model: opus5.id, usage: { input_tokens: 10, output_tokens: 1 } } }),
			"",
		];
		blocks.forEach((block, index) => {
			if (block.type === "text") {
				lines.push(
					"event: content_block_start",
					"data: " + JSON.stringify({ type: "content_block_start", index, content_block: { type: "text", text: "" } }),
					"",
					"event: content_block_delta",
					"data: " + JSON.stringify({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } }),
					"",
					"event: content_block_stop",
					"data: " + JSON.stringify({ type: "content_block_stop", index }),
					"",
				);
			} else if (block.type === "tool_use") {
				lines.push(
					"event: content_block_start",
					"data: " + JSON.stringify({ type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } }),
					"",
					"event: content_block_delta",
					"data: " + JSON.stringify({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }),
					"",
					"event: content_block_stop",
					"data: " + JSON.stringify({ type: "content_block_stop", index }),
					"",
				);
			}
		});
		lines.push(
			"event: message_delta",
			"data: " + JSON.stringify({ type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 5 } }),
			"",
			"event: message_stop",
			"data: " + JSON.stringify({ type: "message_stop" }),
			"",
		);
		return new Response(lines.join("\n"), { status: 200, headers: { "content-type": "text/event-stream" } });
	}

	const sentBodies = [];
	const replies = [
		sseFor("msg_1", [{ type: "tool_use", id: "toolu_1", name: "read", input: { path: "a.txt" } }], "tool_use"),
		sseFor("msg_2", [{ type: "text", text: "done with tool" }], "end_turn"),
		sseFor("msg_3", [{ type: "text", text: "second turn reply" }], "end_turn"),
	];
	const fakeFetch = async (_url, init) => {
		sentBodies.push(JSON.parse(init.body));
		return replies.shift();
	};
	const sessionId = `clock-anthropic-${Date.now()}`;
	const toCustom = (payload, timestamp) => ({ role: "custom", ...payload, timestamp });

	// Turn 1: user prompt + persisted before_agent_start clock
	const history = [
		{ role: "system", content: "You are helpful.", timestamp: 1 },
		{ role: "user", content: [{ type: "text", text: "read a.txt" }], timestamp: 2 },
		toCustom(makeClockMessage(winter, "UTC", { tokens: 100, contextWindow: 1000 }), 3),
	];
	const r1 = await anthropicStream(opus5, { messages: convertToLlm(history) }, { apiKey: "sk-ant-test", sessionId, fetch: fakeFetch }).result();

	// Turn 2: tool result + persisted turn_end clock (Turn 1's clock stays intact in history)
	history.push(
		r1,
		{ role: "toolResult", toolCallId: "toolu_1", toolName: "read", content: [{ type: "text", text: "file data" }], isError: false, timestamp: 4 },
		toCustom(makeClockTurnEndDraft(new Date(winter.getTime() + 60_000), "UTC", { tokens: 200, contextWindow: 1000 }), 5),
	);
	const r2 = await anthropicStream(opus5, { messages: convertToLlm(history) }, { apiKey: "sk-ant-test", sessionId, fetch: fakeFetch }).result();

	// Turn 3: next user prompt + persisted before_agent_start clock
	history.push(
		r2,
		{ role: "user", content: [{ type: "text", text: "<clock> quoted by user" }], timestamp: 6 },
		toCustom(makeClockMessage(new Date(winter.getTime() + 120_000), "UTC", { tokens: 300, contextWindow: 1000 }), 7),
	);
	await anthropicStream(opus5, { messages: convertToLlm(history) }, { apiKey: "sk-ant-test", sessionId, fetch: fakeFetch }).result();

	assert.deepEqual(sentBodies[0].thread, { type: "create" });
	assert.deepEqual(sentBodies[1].thread, { type: "continue", previous_message_id: "msg_1" }, "turn_end persisted clock must keep Anthropic thread continuation");
	assert.deepEqual(sentBodies[2].thread, { type: "continue", previous_message_id: "msg_2" }, "next user turn clock must keep Anthropic thread continuation");
	assert.ok(JSON.stringify(sentBodies[2].messages).includes("<clock> quoted by user"), "user message starting with <clock> must never be replaced");
});

test("persisted clock messages preserve OpenAI Codex WebSocket delta continuation", { skip: !piNodeModules }, async () => {
	const req = createRequire(import.meta.url);
	const piAiDir = join(piNodeModules, "@earendil-works", "pi-ai");
	const piCodingDir = join(piNodeModules, "@earendil-works", "pi-coding-agent");
	const {
		stream: codexStream,
		getOpenAICodexWebSocketDebugStats,
		resetOpenAICodexWebSocketDebugStats,
		closeOpenAICodexWebSocketSessions,
	} = await import(pathToFileURL(join(piAiDir, "dist", "api", "openai-codex-responses.js")).href);
	const { convertToLlm } = await import(pathToFileURL(join(piCodingDir, "dist", "core", "messages.js")).href);
	const gpt62 = req(join(piAiDir, "dist", "providers", "data", "openai-codex.json"))["openai-codex-responses"]["chat:gpt-6.2-sol"];
	if (!gpt62) return;

	const fakePayload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_clock_test" } })).toString("base64url");
	const fakeJwt = `eyJhbGciOiJub25lIn0.${fakePayload}.sig`;

	const sentFrames = [];
	let respSeq = 0;
	const origWebSocket = globalThis.WebSocket;
	class FakeWebSocket extends EventTarget {
		readyState = 1;
		constructor() {
			super();
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}
		send(data) {
			sentFrames.push(JSON.parse(data));
			const id = `resp_${++respSeq}`;
			const item = respSeq === 1
				? { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "{\"path\":\"a.txt\"}", status: "completed" }
				: { type: "message", id: `msg_${respSeq}`, role: "assistant", status: "completed", phase: "final_answer", content: [{ type: "output_text", text: `reply ${respSeq}`, annotations: [] }] };
			queueMicrotask(() => {
				this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "response.created", response: { id } }) }));
				this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "response.output_item.added", output_index: 0, item }) }));
				this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "response.output_item.done", output_index: 0, item }) }));
				this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "response.completed", response: { id, status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }) }));
			});
		}
		close() { this.readyState = 3; }
	}
	globalThis.WebSocket = FakeWebSocket;
	const sessionId = `clock-codex-${Date.now()}`;
	resetOpenAICodexWebSocketDebugStats(sessionId);
	try {
		const toCustom = (payload, timestamp) => ({ role: "custom", ...payload, timestamp });
		const history = [
			{ role: "system", content: "You are helpful.", timestamp: 1 },
			{ role: "user", content: [{ type: "text", text: "turn 1" }], timestamp: 2 },
			toCustom(makeClockMessage(winter, "UTC", { tokens: 100, contextWindow: 1000 }), 3),
		];
		const r1 = await codexStream(gpt62, { messages: convertToLlm(history) }, { apiKey: fakeJwt, sessionId, transport: "auto" }).result();

		history.push(
			r1,
			{ role: "toolResult", toolCallId: "call_1|fc_1", toolName: "read", content: [{ type: "text", text: "file data" }], isError: false, timestamp: 4 },
			toCustom(makeClockTurnEndDraft(new Date(winter.getTime() + 60_000), "UTC", { tokens: 200, contextWindow: 1000 }), 5),
		);
		const r2 = await codexStream(gpt62, { messages: convertToLlm(history) }, { apiKey: fakeJwt, sessionId, transport: "auto" }).result();

		history.push(
			r2,
			{ role: "user", content: [{ type: "text", text: "turn 3" }], timestamp: 6 },
			toCustom(makeClockMessage(new Date(winter.getTime() + 120_000), "UTC", { tokens: 300, contextWindow: 1000 }), 7),
		);
		await codexStream(gpt62, { messages: convertToLlm(history) }, { apiKey: fakeJwt, sessionId, transport: "auto" }).result();

		const stats = getOpenAICodexWebSocketDebugStats(sessionId);
		assert.equal(stats.fullContextRequests, 1, "only the first request should send full context");
		assert.equal(stats.deltaRequests, 2, "both tool-result turn and next user turn must use WebSocket delta continuation");
		assert.equal(sentFrames[1].previous_response_id, "resp_1");
		assert.equal(sentFrames[2].previous_response_id, "resp_2");
	} finally {
		closeOpenAICodexWebSocketSessions(sessionId);
		resetOpenAICodexWebSocketDebugStats(sessionId);
		globalThis.WebSocket = origWebSocket;
	}
});
