// Pure shared-board record parsing, validation, filtering, and guardian tool
// merging helpers for dispatched Pi subagents.
// Kept pure and bounded so every Boolean decision can be verified to 100% MC/DC.

export const BOARD_TOOLS = ["board_post", "board_read"] as const;
export const MAX_BOARD_MESSAGE_BYTES = 8_192;
export const MAX_BOARD_READ_LIMIT = 100;
export const DEFAULT_BOARD_READ_LIMIT = 40;
export const VALID_BOARD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MENTION_RE = /(?:^|[^A-Za-z0-9_])@([A-Za-z0-9][A-Za-z0-9._-]{0,63})/g;

export interface BoardEntry {
	seq: number;
	ts: string;
	sender: string;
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
	MENTION_RE.lastIndex = 0;
	let match = MENTION_RE.exec(text);
	while (match !== null) {
		const name = match[1];
		if (!seen.has(name)) {
			seen.add(name);
			out.push(name);
		}
		match = MENTION_RE.exec(text);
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

export function parseBoardJsonl(content: string): BoardEntry[] {
	const lines = content ? content.split(/\r?\n/) : [];
	const entries: BoardEntry[] = [];
	for (const rawLine of lines) {
		const line = rawLine.trim();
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
			typeof rec.seq !== "number" ||
			!Number.isInteger(rec.seq) ||
			rec.seq < 1 ||
			typeof rec.ts !== "string" ||
			typeof rec.sender !== "string" ||
			typeof rec.message !== "string"
		) {
			continue;
		}
		const mentions = Array.isArray(rec.mentions)
			? rec.mentions.filter((m): m is string => typeof m === "string")
			: extractMentions(rec.message);
		entries.push({
			seq: rec.seq,
			ts: rec.ts,
			sender: rec.sender,
			message: rec.message,
			mentions,
		});
	}
	return entries;
}

export function filterBoardEntries(
	entries: BoardEntry[],
	opts: { sinceSeq?: number; limit?: number; mention?: string },
): { entries: BoardEntry[]; lastSeq: number; truncated: boolean } {
	const sinceSeq = typeof opts.sinceSeq === "number" && opts.sinceSeq > 0 ? opts.sinceSeq : 0;
	const limit = clampBoardReadLimit(opts.limit);
	const mention = typeof opts.mention === "string" && opts.mention.trim().length > 0 ? opts.mention.trim() : "";

	let lastSeq = 0;
	const matched: BoardEntry[] = [];
	for (const entry of entries) {
		if (entry.seq > lastSeq) lastSeq = entry.seq;
		if (entry.seq <= sinceSeq) continue;
		if (mention && !entry.mentions.includes(mention)) continue;
		matched.push(entry);
	}

	const truncated = matched.length > limit;
	const sliced = truncated ? matched.slice(matched.length - limit) : matched;
	return { entries: sliced, lastSeq, truncated };
}

export function formatBoardEntry(entry: BoardEntry): string {
	return `[#${entry.seq} ${entry.ts}] @${entry.sender}: ${entry.message}`;
}
