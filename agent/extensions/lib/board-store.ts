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

export interface BoardEntry {
	id: string;
	offset: number;
	ts: string;
	sender: string;
	kind?: string;
	silent?: boolean;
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
		const kind = typeof rec.kind === "string" && rec.kind.length > 0 ? rec.kind : undefined;
		const silent = rec.silent === true || kind === "status" ? true : undefined;
		const mentions = Array.isArray(rec.mentions)
			? rec.mentions.filter((m): m is string => typeof m === "string").map((m) => m.toLowerCase().replace(/\.+$/, ""))
			: extractMentions(rec.message);
		entries.push({
			id,
			offset: entryOffset,
			ts: rec.ts,
			sender: rec.sender,
			...(kind ? { kind } : {}),
			...(silent ? { silent } : {}),
			message: rec.message,
			mentions,
		});
	}

	return { entries, nextOffset: base + lastNl + 1 };
}

export function filterBoardEntries(
	entries: BoardEntry[],
	opts: { limit?: number; mention?: string; excludeSender?: string; excludeSilent?: boolean },
): { entries: BoardEntry[]; truncated: boolean } {
	const limit = clampBoardReadLimit(opts.limit);
	const mention = typeof opts.mention === "string" ? opts.mention.trim().toLowerCase() : "";
	const excludeSender = typeof opts.excludeSender === "string" ? opts.excludeSender.trim().toLowerCase() : "";
	const excludeSilent = opts.excludeSilent === true;

	const matched: BoardEntry[] = [];
	for (const entry of entries) {
		if (excludeSender && entry.sender.toLowerCase() === excludeSender) continue;
		if (excludeSilent && entry.silent) continue;
		if (mention && !entry.mentions.includes(mention) && !entry.mentions.includes("all")) continue;
		matched.push(entry);
	}

	const truncated = matched.length > limit;
	const sliced = truncated ? matched.slice(matched.length - limit) : matched;
	return { entries: sliced, truncated };
}

export function formatBoardEntry(entry: BoardEntry): string {
	return `[@${entry.offset} ${entry.ts}] @${entry.sender}: ${entry.message}`;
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
