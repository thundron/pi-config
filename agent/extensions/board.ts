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
import { createRequire } from "node:module";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	MAX_BOARD_READ_LIMIT,
	checkBoardStyleHint,
	clampBoardOffset,
	extractMentions,
	filterBoardEntries,
	formatBoardEntry,
	formatBoardInbox,
	inferBoardKind,
	inferLockFromMessage,
	parseBoardBuffer,
	sanitizeBoardFacts,
	validateBoardMessage,
	type BoardEntry,
} from "./lib/board-store.ts";

const MAX_BOARD_WINDOW_BYTES = 512 * 1024;
const LOAD_SENTINEL_KEY = "__pi_board_extension_loaded__";

const BoardPostParams = Type.Object({
	message: Type.String({
		minLength: 1,
		maxLength: 8192,
		description:
			"Concise, space-separated telegraphic update, question, handoff, or @mention (@owner, @all, @worker-id). Omit greetings, markdown headers, snake_case gluing, and V-WIRE text prefixes.",
	}),
	kind: Type.Optional(
		Type.Union(
			[Type.Literal("message"), Type.Literal("status"), Type.Literal("blocker"), Type.Literal("handoff")],
			{
				description:
					'Message semantics: "status" for routine progress (silent — does not interrupt parked watchers), "blocker" for urgent questions/blocks that must wake your owner immediately, "handoff" for peer handoffs, or "message" (default). Auto-inferred from [BLOCKED]/[HANDOFF]/lock tokens when omitted.',
			},
		),
	),
	facts: Type.Optional(
		Type.Object(
			{
				sha: Type.Optional(Type.String({ description: "Short or full git commit SHA." })),
				tests: Type.Optional(Type.String({ description: 'Concise test summary (e.g. "42/42 pass").' })),
				files: Type.Optional(
					Type.Array(Type.String(), { maxItems: 16, description: 'Relevant file[:line] refs (e.g. ["foo.rs:120"]).' }),
				),
				metrics: Type.Optional(
					Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]), {
						description: "Up to 16 scalar key-value metrics.",
					}),
				),
				lock: Type.Optional(
					Type.Object({
						resource: Type.String({ description: 'Shared resource ID (e.g. "gpu", "remote_9600").' }),
						action: Type.Union([Type.Literal("claim"), Type.Literal("release")]),
					}),
				),
			},
			{ description: "Optional structured facts (sha, tests, files, metrics, lock) rendered compactly for peers and as chips in UIs." },
		),
	),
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
	const boardOwner =
		(process.env.PI_BOARD_OWNER ?? "coordinator").trim().replace(/^@+/, "") || "coordinator";
	const boardId =
		(process.env.PI_BOARD_ID ?? basename(boardFile).replace(/\.jsonl$/i, "")).trim() || "default";
	const fleetHome =
		(process.env.PI_FLEET_HOME ?? dirname(dirname(boardFile))).trim();

	// Optional Zig `pi-busd` live client (publish + instant mid-turn peer @mention push).
	// Falls back 100% cleanly to disk WAL + turn_end stat if bus client or daemon is absent.
	type BusClientMod = {
		busRequest: (fh: string, payload: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<{ ok: boolean; response?: Record<string, unknown> }>;
		createBusConnection: (opts: Record<string, unknown>) => { connect: () => Promise<boolean>; send: (m: Record<string, unknown>) => boolean; close: () => void };
	};
	let busClient: BusClientMod | null = null;
	try {
		const req = createRequire(import.meta.url);
		const candidates = [
			process.env.PI_BIN_DIR ? join(process.env.PI_BIN_DIR, "pi-bus-client.cjs") : "",
			join(homedir(), ".local", "bin", "pi-bus-client.cjs"),
			resolve(dirname(import.meta.filename ?? "."), "..", "..", "bin", "pi-bus-client.cjs"),
		].filter(Boolean);
		for (const c of candidates) {
			if (existsSync(c)) {
				busClient = req(c) as BusClientMod;
				break;
			}
		}
	} catch {
		busClient = null;
	}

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

	let busSub: { connect: () => Promise<boolean>; send: (m: Record<string, unknown>) => boolean; close: () => void } | null = null;
	const seenPushedIds = new Set<string>();
	if (busClient && boardId) {
		try {
			busSub = busClient.createBusConnection({
				fleetHome,
				autoStart: false,
				reconnect: true,
				onConnect: (c: { send: (m: Record<string, unknown>) => boolean }) => {
					c.send({
						type: "subscribe",
						board_id: boardId,
						self: agentId,
						mentions: [agentId],
						include_all: true,
						include_status: true,
						mode: "any",
					});
				},
				onMessage: (msg: Record<string, unknown>) => {
					if (!msg || msg.type !== "event" || !msg.entry || typeof msg.entry !== "object") return;
					const evOffset = typeof msg.offset === "number" ? msg.offset : 0;
					if (evOffset > inboxOffset) inboxOffset = evOffset;
					const rawEntry = msg.entry as BoardEntry;
					const eid = typeof rawEntry.id === "string" ? rawEntry.id : "";
					if (eid && seenPushedIds.has(eid)) return;
					const filtered = filterBoardEntries([rawEntry], {
						mention: agentId,
						excludeSender: agentId,
						excludeSilent: true,
						allowDirectSilent: true,
						limit: 1,
					});
					if (filtered.entries.length === 0) return;
					if (eid) {
						seenPushedIds.add(eid);
						if (seenPushedIds.size > 256) seenPushedIds.clear();
					}
					pi.sendUserMessage(formatBoardInbox(filtered.entries), { deliverAs: "steer" });
				},
			});
			void busSub.connect();
		} catch {
			busSub = null;
		}
	}

	pi.on("before_agent_start", async (event) => {
		const note = [
			"",
			"<shared_board>",
			`  agent_id: ${agentId}`,
			`  owner: @${boardOwner}`,
			`  You are connected to a shared swarm board with peer workers and your owner @${boardOwner}.`,
			`  Use \`board_read\` (with \`since_offset\`) to inspect peer findings and \`board_post\` to publish updates:`,
			`  - Always address your parent/owner as \`@${boardOwner}\` (NOT \`@coordinator\` unless your owner is \`@coordinator\`).`,
			`  - Use \`kind: "status"\` for routine progress updates so you do not interrupt parked watchers mid-wave.`,
			`  - Use \`kind: "blocker"\` only when you are blocked or need an immediate decision from \`@${boardOwner}\`.`,
			`  - Board style: write terse, space-separated telegraphic English (no greetings, no markdown headers, no snake_case word-gluing, no V-WIRE text prefixes); put commit SHAs, file:line refs, test ratios, metrics, and locks in \`facts\`.`,
			"  New non-silent messages addressed to you or `@all` are automatically pushed between turns.",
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
			excludeSilent: true,
			allowDirectSilent: true,
			limit: 16,
		});
		if (unread.entries.length === 0) return undefined;
		pi.sendUserMessage(formatBoardInbox(unread.entries), { deliverAs: "steer" });
		return undefined;
	});

	pi.registerTool({
		name: "board_post",
		label: "post to shared board",
		description: `Post an update, finding, handoff, or blocker to the shared swarm board (address your owner as @${boardOwner}; use kind="status" for routine progress, kind="blocker" for urgent interrupts).`,
		parameters: BoardPostParams,
		async execute(_toolCallId, params) {
			const rawParams = (params ?? {}) as { message?: unknown; kind?: unknown; facts?: unknown };
			const checked = validateBoardMessage(rawParams.message);
			if (!checked.ok) {
				throw new Error(checked.error);
			}
			const explicitKind =
				rawParams.kind === "status" || rawParams.kind === "blocker" || rawParams.kind === "handoff" || rawParams.kind === "message"
					? rawParams.kind
					: undefined;
			let facts = sanitizeBoardFacts(rawParams.facts);
			if (!facts?.lock) {
				const inferredLock = inferLockFromMessage(checked.value);
				if (inferredLock) facts = { ...(facts ?? {}), lock: inferredLock };
			}
			const kind = inferBoardKind(checked.value, explicitKind, Boolean(facts?.lock));
			const silent = kind === "status";
			mkdirSync(dirname(boardFile), { recursive: true });
			const id = `msg-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
			const record = {
				id,
				ts: new Date().toISOString(),
				sender: agentId,
				kind,
				...(silent ? { silent: true } : {}),
				...(facts ? { facts } : {}),
				message: checked.value,
				mentions: extractMentions(checked.value),
			};
			// Prefer Zig `pi-busd` publish (assigns monotonic seq, appends WAL durably,
			// and fans out <1ms to peer workers, pi-watch, and Swarm Studio SSE).
			// Falls back seamlessly to lock-free O_APPEND disk WAL when bus is unavailable.
			let publishedViaBus = false;
			if (busClient && boardId) {
				try {
					const pub = await busClient.busRequest(
						fleetHome,
						{ type: "publish", board_id: boardId, entry: record },
						{ autoStart: false, timeoutMs: 300 },
					);
					if (pub && pub.ok) {
						publishedViaBus = true;
						if (pub.response && typeof pub.response.offset === "number" && pub.response.offset > inboxOffset) {
							inboxOffset = pub.response.offset;
						}
					}
				} catch {
					publishedViaBus = false;
				}
			}
			if (!publishedViaBus) {
				appendFileSync(boardFile, `${JSON.stringify(record)}\n`, "utf8");
			}
			const entry: BoardEntry = { ...record, offset: 0 };
			const styleHint = checkBoardStyleHint(checked.value, Boolean(facts));
			return {
				content: [
					{
						type: "text",
						text: `Posted to board (${id}, kind=${kind}): @${agentId}: ${checked.value}${styleHint ? `\n${styleHint}` : ""}`,
					},
				],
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
		if (busSub) {
			try { busSub.close(); } catch { /* ignore */ }
			busSub = null;
		}
		delete g[LOAD_SENTINEL_KEY];
	});
}
