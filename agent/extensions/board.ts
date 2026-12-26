/**
 * board — optional, guardian-safe shared message-board extension for dispatched
 * Pi subagents participating in a coordinated wave/swarm.
 *
 * Activates ONLY when PI_BOARD_FILE is set by the parent orchestrator.
 * Exposes `board_post` and `board_read` on that single JSONL file and NEVER
 * grants subagent-spawning capabilities.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	MAX_BOARD_READ_LIMIT,
	extractMentions,
	filterBoardEntries,
	formatBoardEntry,
	parseBoardJsonl,
	validateBoardMessage,
	type BoardEntry,
} from "./lib/board-store.ts";

const MAX_BOARD_FILE_READ_BYTES = 2 * 1024 * 1024;
const LOAD_SENTINEL_KEY = "__pi_board_extension_loaded__";

const BoardPostParams = Type.Object({
	message: Type.String({
		minLength: 1,
		maxLength: 8192,
		description: "Concise update, question, handoff, or @mention for peer workers and the coordinator.",
	}),
});

const BoardReadParams = Type.Object({
	since_seq: Type.Optional(
		Type.Integer({
			minimum: 0,
			description: "Return only messages with seq > since_seq (default: 0).",
		}),
	),
	limit: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: MAX_BOARD_READ_LIMIT,
			description: "Maximum number of recent matching messages to return (default: 40, max: 100).",
		}),
	),
	mention: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: 64,
			description: "Optional agent ID filter: return only messages @mentioning this name.",
		}),
	),
});

function readBoardEntriesBounded(boardFile: string): BoardEntry[] {
	if (!existsSync(boardFile)) return [];
	try {
		const size = statSync(boardFile).size;
		if (size === 0) return [];
		const buf = readFileSync(boardFile);
		const text =
			buf.length > MAX_BOARD_FILE_READ_BYTES
				? buf.subarray(buf.length - MAX_BOARD_FILE_READ_BYTES).toString("utf8")
				: buf.toString("utf8");
		return parseBoardJsonl(text);
	} catch {
		return [];
	}
}

export default function boardExtension(pi: ExtensionAPI): void {
	const boardFile = (process.env.PI_BOARD_FILE ?? "").trim();
	if (!boardFile) return;

	const g = globalThis as Record<string, unknown>;
	if (g[LOAD_SENTINEL_KEY]) return;
	g[LOAD_SENTINEL_KEY] = true;

	const agentId =
		(process.env.PI_BOARD_AGENT_ID ?? process.env.PI_GUARDIAN_AGENT_ID ?? "worker").trim() || "worker";

	pi.on("before_agent_start", async (event) => {
		const note = [
			"",
			"<shared_board>",
			`  agent_id: ${agentId}`,
			"  You are connected to a shared swarm board with peer workers and the coordinator.",
			"  Use `board_read` to inspect peer findings/handoffs and `board_post` to publish",
			"  concise milestones, blockers, or `@agent-id` handoffs.",
			"</shared_board>",
		].join("\n");
		return { systemPrompt: event.systemPrompt + note };
	});

	pi.registerTool({
		name: "board_post",
		label: "post to shared board",
		description: "Post a concise status update, finding, blocker, or @mention to the shared swarm board.",
		parameters: BoardPostParams,
		async execute(_toolCallId, params) {
			const checked = validateBoardMessage((params as { message?: unknown }).message);
			if (!checked.ok) {
				throw new Error(checked.error);
			}
			mkdirSync(dirname(boardFile), { recursive: true });
			const existing = readBoardEntriesBounded(boardFile);
			const lastSeq = existing.reduce((max, e) => (e.seq > max ? e.seq : max), 0);
			const entry: BoardEntry = {
				seq: lastSeq + 1,
				ts: new Date().toISOString(),
				sender: agentId,
				message: checked.value,
				mentions: extractMentions(checked.value),
			};
			appendFileSync(boardFile, `${JSON.stringify(entry)}\n`, "utf8");
			return {
				content: [{ type: "text", text: `Posted to board: ${formatBoardEntry(entry)}` }],
				details: entry,
			};
		},
	});

	pi.registerTool({
		name: "board_read",
		label: "read shared board",
		description: "Read recent messages from the shared swarm board (optionally since a sequence number or filtered by @mention).",
		parameters: BoardReadParams,
		async execute(_toolCallId, params) {
			const raw = (params ?? {}) as { since_seq?: number; limit?: number; mention?: string };
			const all = readBoardEntriesBounded(boardFile);
			const filtered = filterBoardEntries(all, {
				sinceSeq: raw.since_seq,
				limit: raw.limit,
				mention: raw.mention,
			});
			const text =
				filtered.entries.length === 0
					? `Board has no matching messages (last_seq=${filtered.lastSeq}).`
					: [
							`Board messages (${filtered.entries.length}, last_seq=${filtered.lastSeq}${filtered.truncated ? ", truncated" : ""}):`,
							...filtered.entries.map(formatBoardEntry),
						].join("\n");
			return {
				content: [{ type: "text", text }],
				details: filtered,
			};
		},
	});

	pi.on("session_shutdown", async () => {
		delete g[LOAD_SENTINEL_KEY];
	});
}
