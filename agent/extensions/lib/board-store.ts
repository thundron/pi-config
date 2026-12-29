// Pure shared-board record parsing, byte-offset cursor handling, validation,
// filtering, inbox formatting, and guardian tool merging helpers for dispatched
// Pi subagents. Kept pure and bounded for 100% strict MC/DC verification.

export const BOARD_TOOLS = ["board_post", "board_read"] as const;
export const MAX_BOARD_MESSAGE_BYTES = 8_192;
export const MAX_BOARD_READ_LIMIT = 100;
export const DEFAULT_BOARD_READ_LIMIT = 40;
export const VALID_BOARD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FENCED_CODE_RE = /```[\s\S]*?```/g;
const INLINE_CODE_RE = /`[^`\n]+`/g;
const MENTION_RE = /(?:^|[^A-Za-z0-9_@])@([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?![A-Za-z0-9._/-])/g;
const IGNORED_MENTION_RE = /^(?:0x[0-9a-f]+|\d+)$/i;
const SAFE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_SHA_RE = /^[A-Za-z0-9._-]{4,64}$/;
const PROTOCOL_PREFIX_RE = /^\s*(?:\[?PROTO:V-WIRE\/1\]?|V-WIRE\/1)\s*(?:\|\s*)?/i;
const SNAKE_PIPE_PROSE_RE = /[A-Za-z0-9]+_[A-Za-z0-9]+_[A-Za-z0-9]+\|/;
const MD_HEADER_RE = /^#{1,3}\s/m;
const LOCK_TOKEN_RE = /\b([A-Z][A-Z0-9_]{1,39})_(CLAIM|FREE|RELEASE)\b/g;
const URGENT_TEXT_RE = /(?:\[(?:BLOCKED|BLOCKER|QUESTION|HELP|URGENT)\]|^\s*(?:BLOCKED|BLOCKER|QUESTION)\s*:)/i;
const HANDOFF_TEXT_RE = /\[HANDOFF\]/i;
const STATUS_TEXT_RE = /\[(?:STATUS|CLAIM|FREE|FYI)\]/i;

export interface BoardLockFact {
	resource: string;
	action: "claim" | "release";
}

export interface BoardFacts {
	sha?: string;
	tests?: string;
	files?: string[];
	metrics?: Record<string, string | number | boolean>;
	lock?: BoardLockFact;
}

export interface BoardEntry {
	id: string;
	seq?: number;
	offset: number;
	ts: string;
	sender: string;
	kind?: string;
	silent?: boolean;
	facts?: BoardFacts;
	message: string;
	mentions: string[];
}

export function mergeBoardTools(roleTools: string[] | undefined, boardEnabled: boolean): string[] | undefined {
	if (!roleTools) return undefined;
	if (!boardEnabled || roleTools.length === 0) return roleTools;
	const merged = [...roleTools];
	if (!merged.includes("board_post")) merged.push("board_post");
	if (!merged.includes("board_read")) merged.push("board_read");
	return merged;
}

export function extractMentions(text: string): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	const clean = text.replace(FENCED_CODE_RE, " ").replace(INLINE_CODE_RE, " ");
	MENTION_RE.lastIndex = 0;
	let match = MENTION_RE.exec(clean);
	while (match !== null) {
		const name = match[1].toLowerCase().replace(/\.+$/, "");
		if (!IGNORED_MENTION_RE.test(name) && !seen.has(name)) {
			seen.add(name);
			out.push(name);
		}
		match = MENTION_RE.exec(clean);
	}
	return out;
}

export function sanitizeBoardFacts(raw: unknown): BoardFacts | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	const out: BoardFacts = {};
	if (typeof rec.sha === "string" && SAFE_SHA_RE.test(rec.sha.trim())) out.sha = rec.sha.trim();
	if (typeof rec.tests === "string" && rec.tests.trim().length > 0 && rec.tests.trim().length <= 160) {
		out.tests = rec.tests.trim();
	}
	if (Array.isArray(rec.files)) {
		const files: string[] = [];
		for (const f of rec.files) {
			if (files.length >= 16) break;
			if (typeof f === "string" && f.trim().length > 0 && f.trim().length <= 260) {
				const clean = f.trim();
				if (!files.includes(clean)) files.push(clean);
			}
		}
		if (files.length > 0) out.files = files;
	}
	if (rec.metrics && typeof rec.metrics === "object" && !Array.isArray(rec.metrics)) {
		const metrics: Record<string, string | number | boolean> = {};
		let count = 0;
		for (const [k, v] of Object.entries(rec.metrics as Record<string, unknown>)) {
			if (count >= 16) break;
			if (!SAFE_KEY_RE.test(k)) continue;
			if ((typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean") {
				metrics[k] = v;
				count += 1;
			} else if (typeof v === "string" && v.trim().length > 0 && v.trim().length <= 120) {
				metrics[k] = v.trim();
				count += 1;
			}
		}
		if (count > 0) out.metrics = metrics;
	}
	if (rec.lock && typeof rec.lock === "object" && !Array.isArray(rec.lock)) {
		const lockRec = rec.lock as Record<string, unknown>;
		const resource = typeof lockRec.resource === "string" ? lockRec.resource.trim().toLowerCase() : "";
		const action = typeof lockRec.action === "string" ? lockRec.action.trim().toLowerCase() : "";
		if (SAFE_KEY_RE.test(resource) && (action === "claim" || action === "release")) {
			out.lock = { resource, action };
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

export function inferLockFromMessage(message: string): BoardLockFact | undefined {
	const clean = message.replace(FENCED_CODE_RE, " ").replace(INLINE_CODE_RE, " ");
	LOCK_TOKEN_RE.lastIndex = 0;
	const byRes = new Map<string, Set<"claim" | "release">>();
	let m = LOCK_TOKEN_RE.exec(clean);
	while (m !== null) {
		const res = m[1].toLowerCase();
		const act: "claim" | "release" = m[2].toUpperCase() === "CLAIM" ? "claim" : "release";
		const set = byRes.get(res) ?? new Set<"claim" | "release">();
		set.add(act);
		byRes.set(res, set);
		m = LOCK_TOKEN_RE.exec(clean);
	}
	if (byRes.size !== 1) return undefined;
	const [[resource, actions]] = byRes.entries();
	if (actions.size !== 1) return undefined;
	return { resource, action: Array.from(actions)[0] };
}

export function inferBoardKind(message: string, explicitKind: string | undefined, hasLock: boolean): string {
	if (explicitKind) return explicitKind;
	const clean = message.replace(FENCED_CODE_RE, " ").replace(INLINE_CODE_RE, " ");
	if (URGENT_TEXT_RE.test(clean)) return "blocker";
	if (HANDOFF_TEXT_RE.test(clean)) return "handoff";
	if (STATUS_TEXT_RE.test(clean) || hasLock) return "status";
	return "message";
}

export function checkBoardStyleHint(message: string, hasFacts: boolean): string | undefined {
	const clean = message.replace(FENCED_CODE_RE, " ").replace(INLINE_CODE_RE, " ");
	if (PROTOCOL_PREFIX_RE.test(message)) {
		return "Tip: omit V-WIRE text prefixes; pass structured 'kind' and 'facts' fields instead.";
	}
	if (SNAKE_PIPE_PROSE_RE.test(clean)) {
		return "Tip: use space-separated telegraphic English instead of snake_case_gluing (BPE splits underscore-glued words into ~1.5-2x more tokens).";
	}
	if (message.length > 1500 && MD_HEADER_RE.test(clean)) {
		return `Tip: keep board posts concise and telegraphic (no markdown headers)${hasFacts ? "" : "; put SHA/files/tests/metrics in 'facts'"}.`;
	}
	return undefined;
}

export function formatBoardFactsInline(facts: BoardFacts | undefined): string {
	if (!facts) return "";
	const parts: string[] = [];
	if (facts.sha) parts.push(`sha=${facts.sha}`);
	if (facts.tests) parts.push(`tests=${facts.tests}`);
	if (facts.files && facts.files.length > 0) parts.push(`files=${facts.files.join(",")}`);
	if (facts.lock) parts.push(`lock=${facts.lock.resource}:${facts.lock.action}`);
	if (facts.metrics) {
		for (const [k, v] of Object.entries(facts.metrics)) {
			parts.push(`${k}=${v}`);
		}
	}
	return parts.join(" ");
}

export function validateBoardMessage(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
	if (typeof raw !== "string" || raw.trim().length === 0) {
		return { ok: false, error: "message must be a non-empty string" };
	}
	const trimmed = raw.trim();
	if (Buffer.byteLength(trimmed, "utf8") > MAX_BOARD_MESSAGE_BYTES) {
		return { ok: false, error: `message exceeds maximum of ${MAX_BOARD_MESSAGE_BYTES} UTF-8 bytes` };
	}
	return { ok: true, value: trimmed };
}

export function clampBoardReadLimit(raw: unknown): number {
	if (typeof raw !== "number" || !Number.isInteger(raw)) return DEFAULT_BOARD_READ_LIMIT;
	if (raw < 1) return 1;
	if (raw > MAX_BOARD_READ_LIMIT) return MAX_BOARD_READ_LIMIT;
	return raw;
}

export function clampBoardOffset(raw: unknown): number {
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) return 0;
	return raw;
}

export function parseBoardBuffer(
	buf: Uint8Array,
	startOffset: number,
	droppedPartialHead: boolean,
): { entries: BoardEntry[]; nextOffset: number } {
	const base = clampBoardOffset(startOffset);
	if (buf.length === 0) return { entries: [], nextOffset: base };

	let sliceStart = 0;
	if (droppedPartialHead) {
		const firstNl = buf.indexOf(0x0a);
		if (firstNl === -1) return { entries: [], nextOffset: base + buf.length };
		sliceStart = firstNl + 1;
	}

	const lastNl = buf.lastIndexOf(0x0a);
	if (lastNl < sliceStart) {
		return { entries: [], nextOffset: base + sliceStart };
	}

	const entries: BoardEntry[] = [];
	let pos = sliceStart;
	while (pos <= lastNl) {
		const nl = buf.indexOf(0x0a, pos);
		const lineEnd = nl > pos && buf[nl - 1] === 0x0d ? nl - 1 : nl;
		const line = Buffer.from(buf.buffer, buf.byteOffset + pos, lineEnd - pos).toString("utf8").trim();
		const entryOffset = base + pos;
		pos = nl + 1;
		if (!line) continue;

		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== "object") continue;
		const rec = parsed as Record<string, unknown>;
		if (
			typeof rec.ts !== "string" ||
			typeof rec.sender !== "string" ||
			typeof rec.message !== "string"
		) {
			continue;
		}
		const id = typeof rec.id === "string" && rec.id.length > 0 ? rec.id : `off-${entryOffset}`;
		const seq = typeof rec.seq === "number" && Number.isInteger(rec.seq) && rec.seq > 0 ? rec.seq : undefined;
		const kind = typeof rec.kind === "string" && rec.kind.length > 0 ? rec.kind : undefined;
		const silent = rec.silent === true || kind === "status" ? true : undefined;
		const facts = sanitizeBoardFacts(rec.facts);
		const mentions = Array.isArray(rec.mentions)
			? rec.mentions.filter((m): m is string => typeof m === "string").map((m) => m.toLowerCase().replace(/\.+$/, ""))
			: extractMentions(rec.message);
		entries.push({
			id,
			...(seq !== undefined ? { seq } : {}),
			offset: entryOffset,
			ts: rec.ts,
			sender: rec.sender,
			...(kind ? { kind } : {}),
			...(silent ? { silent } : {}),
			...(facts ? { facts } : {}),
			message: rec.message,
			mentions,
		});
	}

	return { entries, nextOffset: base + lastNl + 1 };
}

export function filterBoardEntries(
	entries: BoardEntry[],
	opts: { limit?: number; mention?: string; excludeSender?: string; excludeSilent?: boolean; allowDirectSilent?: boolean },
): { entries: BoardEntry[]; truncated: boolean } {
	const limit = clampBoardReadLimit(opts.limit);
	const mention = typeof opts.mention === "string" ? opts.mention.trim().toLowerCase() : "";
	const excludeSender = typeof opts.excludeSender === "string" ? opts.excludeSender.trim().toLowerCase() : "";
	const excludeSilent = opts.excludeSilent === true;
	const allowDirectSilent = opts.allowDirectSilent === true;

	const matched: BoardEntry[] = [];
	for (const entry of entries) {
		if (excludeSender && entry.sender.toLowerCase() === excludeSender) continue;
		if (excludeSilent && entry.silent && !(allowDirectSilent && mention && entry.mentions.includes(mention))) continue;
		if (mention && !entry.mentions.includes(mention) && !entry.mentions.includes("all")) continue;
		matched.push(entry);
	}

	const truncated = matched.length > limit;
	const sliced = truncated ? matched.slice(matched.length - limit) : matched;
	return { entries: sliced, truncated };
}

export function formatBoardEntry(entry: BoardEntry): string {
	const ref = entry.seq ? `#${entry.seq}` : `@${entry.offset}`;
	const tIdx = entry.ts.indexOf("T");
	const clk = tIdx >= 0 && entry.ts.length >= tIdx + 9 ? entry.ts.slice(tIdx + 1, tIdx + 9) : entry.ts;
	const kindTag = entry.kind && entry.kind !== "message" ? ` ${entry.kind}` : "";
	const body = entry.message.replace(PROTOCOL_PREFIX_RE, "").trim().replace(/\s*\r?\n\s*/g, " / ");
	const factsStr = formatBoardFactsInline(entry.facts);
	return `[${ref} ${clk}${kindTag}] @${entry.sender}: ${body}${factsStr ? ` | ${factsStr}` : ""}`;
}

export function formatBoardInbox(entries: BoardEntry[]): string {
	if (entries.length === 0) return "";
	const lines = entries.map(formatBoardEntry);
	return [
		"<board_inbox>",
		"New shared-board messages addressed to you or @all:",
		...lines,
		"</board_inbox>",
	].join("\n");
}
