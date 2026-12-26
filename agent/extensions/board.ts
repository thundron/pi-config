/**
 * board — optional, guardian-safe shared message-board extension for dispatched
 * Pi subagents participating in a coordinated wave/swarm.
 *
 * Activates ONLY when PI_BOARD_FILE is set by the parent orchestrator.
 * - Lock-free O(1) O_APPEND writes on `board_post` (zero read-before-write race).
 * - O(Δ) byte-offset reads (`since_offset` -> `next_offset`) on `board_read`
 *   with UTF-8 / newline boundary alignment and `@all` broadcast matching.
 * - Automatic `turn_end` inbox push: checks `statSync().size > inboxOffset` and
 *   steers unread `@<self>` / `@all` messages into `<board_inbox>` without
 *   mutating `systemPrompt` (preserving prompt caching).
 */

import { randomBytes } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readSync,
	statSync,
} from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	MAX_BOARD_READ_LIMIT,
	clampBoardOffset,
	extractMentions,
	filterBoardEntries,
	formatBoardEntry,
	formatBoardInbox,
	parseBoardBuffer,
	validateBoardMessage,
	type BoardEntry,
} from "./lib/board-store.ts";

const MAX_BOARD_WINDOW_BYTES = 512 * 1024;
const LOAD_SENTINEL_KEY = "__pi_board_extension_loaded__";

const BoardPostParams = Type.Object({
	message: Type.String({
		minLength: 1,
		maxLength: 8192,
		description: "Concise update, question, handoff, or @mention (@coordinator, @all, @worker-id) for the shared board.",
	}),
});

const BoardReadParams = Type.Object({
	since_offset: Type.Optional(
		Type.Integer({
			minimum: 0,
			description: "Byte offset cursor returned by the previous board_read (default: 0).",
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
			description: "Optional agent ID filter: returns messages @mentioning this name or @all.",
		}),
	),
});

function readBoardRange(boardFile: string, sinceOffset: number): { entries: BoardEntry[]; nextOffset: number } {
	const requested = clampBoardOffset(sinceOffset);
	if (!existsSync(boardFile)) return { entries: [], nextOffset: requested };
	let size = 0;
	try {
		size = statSync(boardFile).size;
	} catch {
		return { entries: [], nextOffset: requested };
	}
	if (size <= requested) return { entries: [], nextOffset: requested };

	const unread = size - requested;
	let readStart = requested;
	let droppedPartialHead = false;
	if (unread > MAX_BOARD_WINDOW_BYTES) {
		readStart = size - MAX_BOARD_WINDOW_BYTES;
		droppedPartialHead = true;
	}
	const bytesToRead = size - readStart;
	const buf = Buffer.allocUnsafe(bytesToRead);
	let fd: number | undefined;
	try {
		fd = openSync(boardFile, "r");
		let total = 0;
		while (total < bytesToRead) {
			const n = readSync(fd, buf, total, bytesToRead - total, readStart + total);
			if (n <= 0) break;
			total += n;
		}
		return parseBoardBuffer(buf.subarray(0, total), readStart, droppedPartialHead);
	} catch {
		return { entries: [], nextOffset: requested };
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* ignore */
			}
		}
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

	// Byte-offset cursor for automatic mid-run inbox steering.
	// Start at current EOF (unless PI_BOARD_START_OFFSET overrides) so new workers
	// joining an existing session board do not get flooded with stale @all broadcasts.
	let inboxOffset = (() => {
		const rawStart = process.env.PI_BOARD_START_OFFSET;
		if (rawStart !== undefined && /^\d+$/.test(rawStart.trim())) {
			return clampBoardOffset(Number(rawStart.trim()));
		}
		try {
			return existsSync(boardFile) ? statSync(boardFile).size : 0;
		} catch {
			return 0;
		}
	})();

	pi.on("before_agent_start", async (event) => {
		const note = [
			"",
			"<shared_board>",
			`  agent_id: ${agentId}`,
			"  You are connected to a shared swarm board with peer workers and the coordinator.",
			"  Use `board_read` (with `since_offset`) to inspect peer findings and `board_post` to publish",
			"  concise milestones, blockers, or `@coordinator` / `@all` / `@agent-id` handoffs.",
			"  New messages addressed to you or `@all` are automatically pushed between turns.",
			"</shared_board>",
		].join("\n");
		return { systemPrompt: event.systemPrompt + note };
	});

	// O(Δ) mid-run inbox push at turn boundaries without mutating systemPrompt.
	pi.on("turn_end", async () => {
		if (!existsSync(boardFile)) return undefined;
		let size = 0;
		try {
			size = statSync(boardFile).size;
		} catch {
			return undefined;
		}
		if (size <= inboxOffset) return undefined;
		const delta = readBoardRange(boardFile, inboxOffset);
		inboxOffset = delta.nextOffset;
		const unread = filterBoardEntries(delta.entries, {
			mention: agentId,
			excludeSender: agentId,
			limit: 16,
		});
		if (unread.entries.length === 0) return undefined;
		pi.sendUserMessage(formatBoardInbox(unread.entries), { deliverAs: "steer" });
		return undefined;
	});

	pi.registerTool({
		name: "board_post",
		label: "post to shared board",
		description: "Post a concise status update, finding, blocker, or @mention (@coordinator, @all, @agent) to the shared swarm board.",
		parameters: BoardPostParams,
		async execute(_toolCallId, params) {
			const checked = validateBoardMessage((params as { message?: unknown }).message);
			if (!checked.ok) {
				throw new Error(checked.error);
			}
			mkdirSync(dirname(boardFile), { recursive: true });
			const id = `msg-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
			const record = {
				id,
				ts: new Date().toISOString(),
				sender: agentId,
				message: checked.value,
				mentions: extractMentions(checked.value),
			};
			// Lock-free atomic append (O(1) — zero pre-read race).
			appendFileSync(boardFile, `${JSON.stringify(record)}\n`, "utf8");
			const entry: BoardEntry = { ...record, offset: 0 };
			return {
				content: [{ type: "text", text: `Posted to board (${id}): @${agentId}: ${checked.value}` }],
				details: entry,
			};
		},
	});

	pi.registerTool({
		name: "board_read",
		label: "read shared board",
		description: "Read messages from the shared swarm board starting from byte cursor `since_offset` (returns `next_offset`). Matches `@all` when filtering by `mention`.",
		parameters: BoardReadParams,
		async execute(_toolCallId, params) {
			const raw = (params ?? {}) as { since_offset?: number; limit?: number; mention?: string };
			const range = readBoardRange(boardFile, raw.since_offset ?? 0);
			if (range.nextOffset > inboxOffset) {
				inboxOffset = range.nextOffset;
			}
			const filtered = filterBoardEntries(range.entries, {
				limit: raw.limit,
				mention: raw.mention,
			});
			const text =
				filtered.entries.length === 0
					? `Board has no matching messages (next_offset=${range.nextOffset}).`
					: [
							`Board messages (${filtered.entries.length}, next_offset=${range.nextOffset}${filtered.truncated ? ", truncated" : ""}):`,
							...filtered.entries.map(formatBoardEntry),
						].join("\n");
			return {
				content: [{ type: "text", text }],
				details: {
					entries: filtered.entries,
					next_offset: range.nextOffset,
					truncated: filtered.truncated,
				},
			};
		},
	});

	pi.on("session_shutdown", async () => {
		delete g[LOAD_SENTINEL_KEY];
	});
}
