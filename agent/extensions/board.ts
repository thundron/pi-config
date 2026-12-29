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
import http from "node:http";
import https from "node:https";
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

async function httpJsonRequest(
	baseUrl: string,
	pathAndQuery: string,
	token: string,
	method: "GET" | "POST",
	bodyObj?: Record<string, unknown>,
	timeoutMs = 3_000,
): Promise<{ ok: boolean; status: number; data?: Record<string, unknown>; error?: string }> {
	return new Promise((resolveReq) => {
		let parsed: URL;
		try {
			parsed = new URL(pathAndQuery, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
		} catch (err) {
			resolveReq({ ok: false, status: 0, error: err instanceof Error ? err.message : "invalid_url" });
			return;
		}
		const payload = bodyObj !== undefined ? JSON.stringify(bodyObj) : "";
		const headers: Record<string, string | number> = {};
		if (token) headers.Authorization = `Bearer ${token}`;
		if (method === "POST") {
			headers["Content-Type"] = "application/json";
			headers["Content-Length"] = Buffer.byteLength(payload, "utf8");
		}
		const transport = parsed.protocol === "https:" ? https : http;
		let settled = false;
		const done = (res: { ok: boolean; status: number; data?: Record<string, unknown>; error?: string }) => {
			if (settled) return;
			settled = true;
			resolveReq(res);
		};
		const req = transport.request(parsed, { method, headers, timeout: timeoutMs }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (c: Buffer) => chunks.push(c));
			res.on("end", () => {
				const raw = Buffer.concat(chunks).toString("utf8");
				let data: Record<string, unknown> | undefined;
				try {
					data = JSON.parse(raw) as Record<string, unknown>;
				} catch {
					data = undefined;
				}
				const status = res.statusCode ?? 0;
				done({
					ok: status >= 200 && status < 300 && (!data || data.ok !== false),
					status,
					data,
					error: data && typeof data.error === "string" ? data.error : undefined,
				});
			});
		});
		req.on("timeout", () => {
			req.destroy();
			done({ ok: false, status: 0, error: "http_timeout" });
		});
		req.on("error", (err) => done({ ok: false, status: 0, error: err.message }));
		if (method === "POST") req.write(payload);
		req.end();
	});
}

export default function boardExtension(pi: ExtensionAPI): void {
	const boardUrl = (process.env.PI_BOARD_URL ?? "").trim().replace(/\/+$/, "");
	const boardToken = (process.env.PI_BOARD_TOKEN ?? "").trim();
	const boardFile = (process.env.PI_BOARD_FILE ?? "").trim();
	if (!boardFile && !boardUrl) return;

	const g = globalThis as Record<string, unknown>;
	if (g[LOAD_SENTINEL_KEY]) return;
	g[LOAD_SENTINEL_KEY] = true;

	const agentId =
		(process.env.PI_BOARD_AGENT_ID ?? process.env.PI_GUARDIAN_AGENT_ID ?? "worker").trim() || "worker";
	const boardOwner =
		(process.env.PI_BOARD_OWNER ?? "coordinator").trim().replace(/^@+/, "") || "coordinator";
	const boardId =
		(process.env.PI_BOARD_ID ?? (boardFile ? basename(boardFile).replace(/\.jsonl$/i, "") : "default")).trim() || "default";
	const fleetHome =
		(process.env.PI_FLEET_HOME ?? (boardFile ? dirname(dirname(boardFile)) : "")).trim();

	// Optional Zig `pi-busd` live client (local IPC publish + instant mid-turn peer @mention push).
	// When PI_BOARD_URL is set (remote SSH worker over -R tunnel), uses HTTP/SSE directly instead!
	type BusClientMod = {
		busRequest: (fh: string, payload: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<{ ok: boolean; response?: Record<string, unknown> }>;
		createBusConnection: (opts: Record<string, unknown>) => { connect: () => Promise<boolean>; send: (m: Record<string, unknown>) => boolean; close: () => void };
	};
	let busClient: BusClientMod | null = null;
	if (!boardUrl && fleetHome) {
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
	}

	// Byte-offset cursor for automatic mid-run inbox steering.
	// Start at current EOF (unless PI_BOARD_START_OFFSET overrides) so new workers
	// joining an existing session board do not get flooded with stale @all broadcasts.
	let inboxOffset = (() => {
		const rawStart = process.env.PI_BOARD_START_OFFSET;
		if (rawStart !== undefined && /^\d+$/.test(rawStart.trim())) {
			return clampBoardOffset(Number(rawStart.trim()));
		}
		if (boardFile) {
			try {
				return existsSync(boardFile) ? statSync(boardFile).size : 0;
			} catch {
				return 0;
			}
		}
		return 0;
	})();

	const seenPushedIds = new Set<string>();
	const deliverPushedEntry = (rawEntry: BoardEntry, evOffset: number) => {
		if (evOffset > inboxOffset) inboxOffset = evOffset;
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
	};

	let busSub: { connect: () => Promise<boolean>; send: (m: Record<string, unknown>) => boolean; close: () => void } | null = null;
	if (!boardUrl && busClient && boardId) {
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
					deliverPushedEntry(msg.entry as BoardEntry, evOffset);
				},
			});
			void busSub.connect();
		} catch {
			busSub = null;
		}
	}

	// Remote SSH reverse-tunnel SSE subscriber (`PI_BOARD_URL` -> `<1ms` live push!)
	let sseReq: http.ClientRequest | null = null;
	let sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let sseClosed = false;
	let sseBackoffMs = 250;

	const startRemoteSse = () => {
		if (!boardUrl || sseClosed) return;
		let parsed: URL;
		try {
			parsed = new URL(`/events?board=${encodeURIComponent(boardId)}`, `${boardUrl}/`);
		} catch {
			return;
		}
		const transport = parsed.protocol === "https:" ? https : http;
		const headers: Record<string, string> = { Accept: "text/event-stream" };
		if (boardToken) headers.Authorization = `Bearer ${boardToken}`;
		const req = transport.request(parsed, { method: "GET", headers }, (res) => {
			if ((res.statusCode ?? 0) !== 200) {
				res.resume();
				scheduleSseReconnect();
				return;
			}
			sseBackoffMs = 250;
			let sseBuf = "";
			let curEvent = "";
			res.setEncoding("utf8");
			res.on("data", (chunk: string) => {
				sseBuf += chunk;
				let nl = sseBuf.indexOf("\n");
				while (nl !== -1) {
					const line = sseBuf.slice(0, nl).replace(/\r$/, "");
					sseBuf = sseBuf.slice(nl + 1);
					if (line.startsWith("event:")) {
						curEvent = line.slice(6).trim();
					} else if (line.startsWith("data:")) {
						if (curEvent === "board_event") {
							try {
								const msg = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
								if (msg && msg.entry && typeof msg.entry === "object") {
									const evOffset = typeof msg.offset === "number" ? msg.offset : 0;
									deliverPushedEntry(msg.entry as BoardEntry, evOffset);
								}
							} catch {
								/* ignore malformed frame */
							}
						}
					} else if (line === "") {
						curEvent = "";
					}
					nl = sseBuf.indexOf("\n");
				}
				if (sseBuf.length > 256 * 1024) sseBuf = "";
			});
			res.on("end", () => scheduleSseReconnect());
			res.on("error", () => scheduleSseReconnect());
		});
		req.on("error", () => scheduleSseReconnect());
		req.end();
		sseReq = req;
	};

	const scheduleSseReconnect = () => {
		if (sseClosed || sseReconnectTimer) return;
		const delay = sseBackoffMs;
		sseBackoffMs = Math.min(3_000, Math.round(sseBackoffMs * 1.6));
		sseReconnectTimer = setTimeout(() => {
			sseReconnectTimer = null;
			startRemoteSse();
		}, delay);
		sseReconnectTimer.unref?.();
	};

	if (boardUrl) startRemoteSse();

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
		if (boardUrl) {
			const res = await httpJsonRequest(
				boardUrl,
				`/board/read?board=${encodeURIComponent(boardId)}&since_offset=${inboxOffset}&limit=32`,
				boardToken,
				"GET",
				undefined,
				1_500,
			);
			if (!res.ok || !res.data || !Array.isArray(res.data.entries)) return undefined;
			const nextOff = typeof res.data.next_offset === "number" ? res.data.next_offset : inboxOffset;
			if (nextOff > inboxOffset) inboxOffset = nextOff;
			const rawEntries = (res.data.entries as BoardEntry[]).filter(
				(e) => !e.id || !seenPushedIds.has(e.id),
			);
			const unread = filterBoardEntries(rawEntries, {
				mention: agentId,
				excludeSender: agentId,
				excludeSilent: true,
				allowDirectSilent: true,
				limit: 16,
			});
			if (unread.entries.length === 0) return undefined;
			for (const e of unread.entries) {
				if (e.id) seenPushedIds.add(e.id);
			}
			pi.sendUserMessage(formatBoardInbox(unread.entries), { deliverAs: "steer" });
			return undefined;
		}
		if (!boardFile || !existsSync(boardFile)) return undefined;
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
			// 1. Remote SSH reverse-tunnel HTTP publish (`PI_BOARD_URL`)
			let published = false;
			if (boardUrl) {
				const res = await httpJsonRequest(
					boardUrl,
					"/board/post",
					boardToken,
					"POST",
					{ board_id: boardId, entry: record },
					3_000,
				);
				if (res.ok) {
					published = true;
					if (res.data && typeof res.data.offset === "number" && res.data.offset > inboxOffset) {
						inboxOffset = res.data.offset;
					}
				} else if (!boardFile) {
					throw new Error(`Remote board_post failed (${res.error || `HTTP ${res.status}`})`);
				}
			}
			// 2. Local Zig `pi-busd` IPC publish
			if (!published && busClient && boardId) {
				try {
					const pub = await busClient.busRequest(
						fleetHome,
						{ type: "publish", board_id: boardId, entry: record },
						{ autoStart: false, timeoutMs: 300 },
					);
					if (pub && pub.ok) {
						published = true;
						if (pub.response && typeof pub.response.offset === "number" && pub.response.offset > inboxOffset) {
							inboxOffset = pub.response.offset;
						}
					}
				} catch {
					published = false;
				}
			}
			// 3. Fallback lock-free O_APPEND disk WAL
			if (!published && boardFile) {
				mkdirSync(dirname(boardFile), { recursive: true });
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
			const since = clampBoardOffset(raw.since_offset ?? 0);
			let range: { entries: BoardEntry[]; nextOffset: number };
			if (boardUrl) {
				const res = await httpJsonRequest(
					boardUrl,
					`/board/read?board=${encodeURIComponent(boardId)}&since_offset=${since}&limit=${Math.min(MAX_BOARD_READ_LIMIT, Math.max(1, raw.limit ?? 100))}`,
					boardToken,
					"GET",
					undefined,
					3_000,
				);
				if (!res.ok || !res.data || !Array.isArray(res.data.entries)) {
					if (boardFile) {
						range = readBoardRange(boardFile, since);
					} else {
						throw new Error(`Remote board_read failed (${res.error || `HTTP ${res.status}`})`);
					}
				} else {
					range = {
						entries: res.data.entries as BoardEntry[],
						nextOffset: typeof res.data.next_offset === "number" ? res.data.next_offset : since,
					};
				}
			} else {
				range = readBoardRange(boardFile, since);
			}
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
		sseClosed = true;
		if (sseReconnectTimer) {
			clearTimeout(sseReconnectTimer);
			sseReconnectTimer = null;
		}
		if (sseReq) {
			try { sseReq.destroy(); } catch { /* ignore */ }
			sseReq = null;
		}
		if (busSub) {
			try { busSub.close(); } catch { /* ignore */ }
			busSub = null;
		}
		delete g[LOAD_SENTINEL_KEY];
	});
}
