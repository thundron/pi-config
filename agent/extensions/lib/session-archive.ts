/** The session format this archiver understands. Anything else is skipped. */
export const SESSION_VERSION = 3;

const ENTRY_TYPES = new Set([
	"message",
	"thinking_level_change",
	"model_change",
	"usage",
	"compaction",
	"branch_summary",
	"custom",
	"custom_message",
	"context_edit",
	"label",
	"session_info",
]);

export interface ArchiveEntry {
	type: string;
	id: string;
	parentId: string | null;
	[key: string]: unknown;
}

export interface ArchivePlan {
	/** Indexes into the entries, in file order, that move to the archive. */
	archived: number[];
	/** Indexes of entries that stay in the live file unchanged. */
	kept: number[];
	/** Copies of archived state entries, re-parented into one chain. */
	carried: ArchiveEntry[];
	/** The first kept entry, re-parented onto the carried chain. */
	firstKept: ArchiveEntry;
	firstKeptIndex: number;
	firstKeptParentId: string | null;
}

/**
 * Plan moving everything before a compaction's first kept entry out of the
 * live session file. Returns a reason string when the session is not one this
 * code understands, and undefined when there is nothing to archive.
 *
 * Pi and extensions read some state from the whole branch rather than the
 * model context: settings (model_change, thinking_level_change), extension
 * state (custom, custom_message), the session name (session_info), and the
 * first user message shown by /resume. Those are carried forward. They sit
 * before the first kept entry, so the model context does not change.
 */
export function planArchive(
	header: unknown,
	entries: readonly ArchiveEntry[],
	branchIds: ReadonlySet<string>,
	compaction: unknown,
): ArchivePlan | string | undefined {
	const { type, version } = (header ?? {}) as { type?: unknown; version?: unknown };
	if (type !== "session" || version !== SESSION_VERSION) return `session format ${String(version)} is not ${SESSION_VERSION}`;
	const { type: compactionType, id: compactionId, firstKeptEntryId } = (compaction ?? {}) as Record<string, unknown>;
	if (compactionType !== "compaction" || typeof compactionId !== "string" || typeof firstKeptEntryId !== "string") {
		return "unrecognized compaction entry";
	}
	const unknown = entries.find((entry) => !ENTRY_TYPES.has(entry.type) || typeof entry.id !== "string");
	if (unknown) return `unrecognized entry type ${String(unknown.type)}`;
	const firstKeptIndex = entries.findIndex((entry) => entry.id === firstKeptEntryId);
	if (firstKeptIndex < 0 || !branchIds.has(firstKeptEntryId) || !branchIds.has(compactionId)) {
		return "compaction is not on the current branch";
	}

	// An entry after the first kept one stays only if it descends from it;
	// anything else there is an older branch that starts before it.
	const live = new Set([firstKeptEntryId]);
	const archived: number[] = [];
	const kept: number[] = [];
	// forEach: the planner only runs with a first kept entry, so these never iterate zero times.
	entries.forEach((entry, index) => {
		if (index > firstKeptIndex && entry.parentId !== null && live.has(entry.parentId)) {
			live.add(entry.id);
			kept.push(index);
		} else if (index !== firstKeptIndex) {
			archived.push(index);
		}
	});
	if (archived.length === 0) return undefined;

	const carriedIndexes = new Set<number>();
	const lastOfType = new Map<string, number>();
	let firstUserMessage = -1;
	archived.forEach((index) => {
		const entry = entries[index];
		if (entry.type === "session_info") lastOfType.set(entry.type, index);
		if (index > firstKeptIndex || !branchIds.has(entry.id)) return;
		if (entry.type === "custom" || entry.type === "custom_message") carriedIndexes.add(index);
		if (entry.type === "model_change" || entry.type === "thinking_level_change") lastOfType.set(entry.type, index);
		const role = (entry.message as { role?: unknown } | undefined)?.role;
		if (firstUserMessage < 0 && entry.type === "message" && role === "user") firstUserMessage = index;
	});
	for (const index of lastOfType.values()) carriedIndexes.add(index);
	if (firstUserMessage >= 0) carriedIndexes.add(firstUserMessage);

	let parentId: string | null = null;
	const carried: ArchiveEntry[] = [];
	for (const index of [...carriedIndexes].sort((a, b) => a - b)) {
		carried.push({ ...entries[index], parentId });
		parentId = entries[index].id;
	}
	const original = entries[firstKeptIndex];
	return {
		archived,
		kept,
		carried,
		firstKept: { ...original, parentId },
		firstKeptIndex,
		firstKeptParentId: original.parentId,
	};
}

/**
 * Rebuild the original entries from archive chunks followed by the live file.
 * Feed lines in that order. The first copy of an ID is the original (carried
 * copies come later), and a re-parented entry gets its first recorded parent.
 */
export function createRestoreFilter(
	originalParents: ReadonlyMap<string, string | null>,
): (line: string) => string | undefined {
	const seen = new Set<string>();
	return (line) => {
		const entry = JSON.parse(line) as ArchiveEntry;
		if (seen.has(entry.id)) return undefined;
		seen.add(entry.id);
		const parentId = originalParents.get(entry.id);
		return parentId === undefined || parentId === entry.parentId ? line : JSON.stringify({ ...entry, parentId });
	};
}
