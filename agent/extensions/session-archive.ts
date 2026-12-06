/**
 * session-archive — keep session files small without losing history.
 *
 * On every compaction, the entries before the compaction's first kept entry
 * move losslessly into zstd chunks beside the session file, and the live file
 * is atomically replaced by the kept entries plus a few carried-forward state
 * entries. Resuming then parses only what the model context can reach.
 *
 *   <session>.archive/index.json         generations, in order
 *   <session>.archive/0001.jsonl.zst     original lines, byte for byte
 *
 * The session_archive_search tool and /session-archive command search the
 * archive; /session-archive restore merges it back. Navigating /tree onto a
 * branch the live file no longer holds restores automatically.
 *
 * The replacement is checked by loading it with Pi's own SessionManager. An
 * unknown session format or entry shape skips archiving rather than guessing.
 */

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createRestoreFilter, planArchive, type ArchiveEntry } from "./lib/session-archive.ts";

/** Uncompressed bytes per zstd frame, so search and restore stay bounded. */
const FRAME_BYTES = 64 * 1024 * 1024;
const ZSTD_LEVEL = 3;
const RENAME_ATTEMPTS = 20;
const RENAME_DELAY_MS = 50;
const MAX_SEARCH_RESULTS = 50;
const MAX_TOOL_OUTPUT = 16 * 1024;

interface Generation {
	chunk: string;
	compactionId: string;
	firstKeptEntryId: string;
	firstKeptParentId: string | null;
	entries: number;
	bytes: number;
	/** Compressed length of each frame; every frame ends on a line boundary. */
	frames: number[];
	archivedAt: string;
}

interface ArchiveIndex {
	version: 1;
	generations: Generation[];
}

function archiveDir(sessionFile: string): string {
	return join(dirname(sessionFile), `${basename(sessionFile, ".jsonl")}.archive`);
}

function readIndex(dir: string): ArchiveIndex {
	const path = join(dir, "index.json");
	if (!existsSync(path)) return { version: 1, generations: [] };
	const index = JSON.parse(readFileSync(path, "utf8")) as ArchiveIndex;
	if (index.version !== 1) throw new Error(`unsupported archive index version ${String(index.version)}`);
	return index;
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Windows refuses to replace a file another process holds open; retry briefly. */
function replaceFile(from: string, to: string): void {
	for (let attempt = 1; ; attempt++) {
		try {
			renameSync(from, to);
			return;
		} catch (error) {
			const code = (error as { code?: unknown }).code;
			if (attempt >= RENAME_ATTEMPTS || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
			sleepSync(RENAME_DELAY_MS);
		}
	}
}

function writeJsonAtomic(path: string, data: unknown): void {
	const temp = `${path}.tmp`;
	writeFileAll(temp, [Buffer.from(JSON.stringify(data, null, 2))]);
	replaceFile(temp, path);
}

function writeFileAll(path: string, parts: readonly Buffer[]): void {
	const fd = openSync(path, "w");
	try {
		for (const part of parts) writeSync(fd, part);
	} finally {
		closeSync(fd);
	}
}

/** Split a buffer into its non-blank lines without decoding it as one string. */
function splitLines(buffer: Buffer): Buffer[] {
	const lines: Buffer[] = [];
	let start = 0;
	while (start < buffer.length) {
		let end = buffer.indexOf(10, start);
		if (end < 0) end = buffer.length;
		const line = buffer.subarray(start, end);
		if (line.toString("utf8", 0, Math.min(line.length, 64)).trim()) lines.push(line);
		start = end + 1;
	}
	return lines;
}

const LINE_PREFIX = /^\{"type":"[a-z_]+","id":"([^"]+)","parentId":(?:null|"([^"]+)")/;

/** ID and parent of one entry line; pi writes both first, so most need no parse. */
function lineLink(line: Buffer): [unknown, unknown] {
	const prefix = LINE_PREFIX.exec(line.toString("utf8", 0, Math.min(line.length, 200)));
	if (prefix) return [prefix[1], prefix[2] ?? null];
	const { id, parentId } = JSON.parse(line.toString("utf8")) as { id?: unknown; parentId?: unknown };
	return [id, parentId];
}

function lineId(line: Buffer): unknown {
	return lineLink(line)[0];
}

function* frameLines(dir: string, generation: Generation): Generator<string> {
	const chunk = readFileSync(join(dir, generation.chunk));
	let offset = 0;
	for (const length of generation.frames) {
		const text = zstdDecompressSync(chunk.subarray(offset, offset + length)).toString("utf8");
		offset += length;
		for (const line of text.split("\n")) if (line) yield line;
	}
}

function sameContext(a: Pick<SessionManager, "buildContextEntries" | "buildSessionProjection" | "getLeafId" | "getSessionName">, b: typeof a): boolean {
	const ids = (manager: typeof a) => manager.buildContextEntries().map((entry) => entry.id).join("\n");
	const settings = (manager: typeof a) => {
		const { model, thinkingLevel } = manager.buildSessionProjection();
		return `${model?.provider}/${model?.modelId}/${thinkingLevel}`;
	};
	return a.getLeafId() === b.getLeafId() && a.getSessionName() === b.getSessionName() && ids(a) === ids(b) && settings(a) === settings(b);
}

export default function sessionArchive(pi: ExtensionAPI): void {
	const reported = new Set<string>();

	function skip(ctx: ExtensionContext, reason: string): void {
		if (reported.has(reason)) return;
		reported.add(reason);
		if (ctx.hasUI) ctx.ui.notify(`Session archive skipped: ${reason}`, "warning");
	}

	/** Synchronous throughout, so no session write can land between read and replace. */
	function archive(ctx: ExtensionContext, compaction: unknown): void {
		const manager = ctx.sessionManager;
		const sessionFile = manager.getSessionFile();
		if (!sessionFile || !existsSync(sessionFile)) return;
		const file = readFileSync(sessionFile);
		const lines = splitLines(file);
		// After an earlier archive in this process, memory still holds what the
		// file no longer does; the file must hold exactly the rest, in order.
		const fileIds = lines.slice(1).map(lineId);
		const inFile = new Set(fileIds);
		const entries = (manager.getEntries() as unknown as ArchiveEntry[]).filter((entry) => inFile.has(entry.id));
		if (fileIds.length !== entries.length || entries.some((entry, index) => fileIds[index] !== entry.id)) {
			return skip(ctx, "the session file does not match the loaded session");
		}
		const branchIds = new Set(manager.getBranch().map((entry) => entry.id));
		const plan = planArchive(manager.getHeader(), entries, branchIds, compaction);
		if (plan === undefined) return;
		if (typeof plan === "string") return skip(ctx, plan);

		const dir = archiveDir(sessionFile);
		mkdirSync(dir, { recursive: true });
		// Only this session writes here; a temp file is left from a killed write.
		for (const name of readdirSync(dir)) if (name.endsWith(".tmp")) rmSync(join(dir, name), { force: true });
		const index = readIndex(dir);
		const sequence = Math.max(0, ...readdirSync(dir).map((name) => Number.parseInt(name, 10)).filter(Number.isFinite)) + 1;
		const chunk = `${String(sequence).padStart(4, "0")}.jsonl.zst`;
		const frames: Buffer[] = [];
		let bytes = 0;
		let group: Buffer[] = [];
		let groupBytes = 0;
		const flush = () => {
			const plain = Buffer.concat(group);
			const packed = zstdCompressSync(plain, { params: { [zlibConstants.ZSTD_c_compressionLevel]: ZSTD_LEVEL } });
			if (!zstdDecompressSync(packed).equals(plain)) throw new Error("archive frame does not round-trip");
			frames.push(packed);
			group = [];
			groupBytes = 0;
		};
		for (const entryIndex of plan.archived) {
			const line = lines[entryIndex + 1];
			group.push(line, Buffer.from("\n"));
			groupBytes += line.length + 1;
			bytes += line.length + 1;
			if (groupBytes >= FRAME_BYTES) flush();
		}
		if (group.length > 0) flush();

		const keptLines = new Map(plan.kept.map((entryIndex) => [entryIndex, lines[entryIndex + 1]]));
		const liveParts: Buffer[] = [lines[0], Buffer.from("\n")];
		for (const entry of [...plan.carried, plan.firstKept]) liveParts.push(Buffer.from(`${JSON.stringify(entry)}\n`));
		for (const line of keptLines.values()) liveParts.push(line, Buffer.from("\n"));

		const chunkPath = join(dir, chunk);
		const indexBefore = structuredClone(index);
		const liveTemp = `${sessionFile}.archive-tmp`;
		let indexWritten = false;
		try {
			writeFileAll(`${chunkPath}.tmp`, frames);
			writeFileAll(liveTemp, liveParts);
			const reloaded = SessionManager.open(liveTemp, dirname(sessionFile));
			if (!sameContext(reloaded, manager)) throw new Error("the archived session would load a different context");
			// Named last, so a killed archive leaves only temp files behind.
			replaceFile(`${chunkPath}.tmp`, chunkPath);
			index.generations.push({
				chunk,
				compactionId: (compaction as { id: string }).id,
				firstKeptEntryId: plan.firstKept.id,
				firstKeptParentId: plan.firstKeptParentId,
				entries: plan.archived.length,
				bytes,
				frames: frames.map((frame) => frame.length),
				archivedAt: new Date().toISOString(),
			});
			// The index goes first: if the replace never happens, restore still
			// keeps the first copy of each line, so a stale generation is harmless.
			writeJsonAtomic(join(dir, "index.json"), index);
			indexWritten = true;
			if (statSync(sessionFile).size !== file.length) throw new Error("the session file changed while archiving");
			replaceFile(liveTemp, sessionFile);
		} catch (error) {
			rmSync(liveTemp, { force: true });
			rmSync(`${chunkPath}.tmp`, { force: true });
			rmSync(chunkPath, { force: true });
			if (indexWritten) writeJsonAtomic(join(dir, "index.json"), indexBefore);
			return skip(ctx, error instanceof Error ? error.message : String(error));
		}
	}

	/** Merge the archive back into the live file. Returns the restored entry count. */
	function restore(sessionFile: string): number {
		const dir = archiveDir(sessionFile);
		const index = readIndex(dir);
		if (index.generations.length === 0) return 0;
		const originalParents = new Map<string, string | null>();
		for (const generation of index.generations) {
			if (!originalParents.has(generation.firstKeptEntryId)) {
				originalParents.set(generation.firstKeptEntryId, generation.firstKeptParentId);
			}
		}
		const admit = createRestoreFilter(originalParents);
		const live = splitLines(readFileSync(sessionFile));
		const temp = `${sessionFile}.restore-tmp`;
		const fd = openSync(temp, "w");
		let restored = 0;
		try {
			writeSync(fd, Buffer.concat([live[0], Buffer.from("\n")]));
			const write = (line: string) => {
				const kept = admit(line);
				if (kept === undefined) return;
				writeSync(fd, `${kept}\n`);
				restored += 1;
			};
			for (const generation of index.generations) for (const line of frameLines(dir, generation)) write(line);
			for (const line of live.slice(1)) write(line.toString("utf8"));
		} finally {
			closeSync(fd);
		}
		if (SessionManager.open(temp, dirname(sessionFile)).getEntries().length !== restored) {
			rmSync(temp, { force: true });
			throw new Error("the restored session does not load every entry");
		}
		replaceFile(temp, sessionFile);
		// The chunks stay; retiring the index keeps a later archive from repeating them.
		replaceFile(join(dir, "index.json"), join(dir, `index.restored-${Date.now()}.json`));
		return restored;
	}

	function search(sessionFile: string, pattern: string, limit: number): string {
		const dir = archiveDir(sessionFile);
		const index = readIndex(dir);
		if (index.generations.length === 0) return "This session has no archived history.";
		let regex: RegExp;
		try {
			regex = new RegExp(pattern, "i");
		} catch {
			// Not a valid regular expression: search for the literal text.
			regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
		}
		const results: string[] = [];
		let size = 0;
		for (const generation of index.generations) {
			for (const line of frameLines(dir, generation)) {
				const match = regex.exec(line);
				if (!match) continue;
				const { id, type, timestamp } = JSON.parse(line) as { id: string; type: string; timestamp?: string };
				const snippet = line.slice(Math.max(0, match.index - 150), match.index + match[0].length + 150);
				const result = `[${id}] ${type} ${timestamp ?? ""} (${generation.chunk})\n  …${snippet}…`;
				size += result.length;
				if (results.length >= limit || size > MAX_TOOL_OUTPUT) {
					return `${results.join("\n")}\n(more matches; narrow the pattern)`;
				}
				results.push(result);
			}
		}
		return results.length ? results.join("\n") : `No archived entry matches ${pattern}.`;
	}

	pi.on("session_compact", async (event, ctx) => {
		archive(ctx, event.compactionEntry);
	});

	// Pi keeps archived entries in memory until the session is reloaded, also
	// across /reload. A branch reaching them would get children the file cannot
	// parent, so check the file itself rather than state this instance holds.
	pi.on("session_tree", async (_event, ctx) => {
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (!sessionFile || !existsSync(join(archiveDir(sessionFile), "index.json"))) return;
		const parents = new Map(splitLines(readFileSync(sessionFile)).slice(1).map(lineLink));
		let id: unknown = ctx.sessionManager.getLeafId();
		for (let steps = 0; parents.has(id) && steps <= parents.size; steps++) id = parents.get(id);
		if (id === null) return;
		try {
			restore(sessionFile);
			if (ctx.hasUI) ctx.ui.notify("Restored archived history into the session file for this branch.", "info");
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(`Session archive restore failed: ${String(error)}`, "error");
		}
	});

	pi.registerTool({
		name: "session_archive_search",
		label: "Session archive search",
		description:
			"Search this session's archived history (entries from before earlier compactions) by regex or text. Returns entry IDs with snippets.",
		parameters: Type.Object({
			pattern: Type.String({ description: "Regular expression or literal text, case-insensitive" }),
			limit: Type.Optional(Type.Number({ description: `Maximum matches, up to ${MAX_SEARCH_RESULTS}` })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const sessionFile = ctx.sessionManager.getSessionFile();
			const limit = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Math.floor(params.limit ?? 20)));
			const text = sessionFile ? search(sessionFile, params.pattern, limit) : "This session is not saved to a file.";
			return { content: [{ type: "text", text }], details: undefined };
		},
	});

	pi.registerCommand("session-archive", {
		description: "Show, search (search <pattern>), or restore (restore) this session's archived history",
		handler: async (args, ctx) => {
			const sessionFile = ctx.sessionManager.getSessionFile();
			if (!sessionFile) return ctx.ui.notify("This session is not saved to a file.", "info");
			const [action = "", ...rest] = args.trim().split(/\s+/);
			if (action === "search") return ctx.ui.notify(search(sessionFile, rest.join(" "), MAX_SEARCH_RESULTS), "info");
			if (action === "restore") {
				await ctx.waitForIdle();
				const restored = restore(sessionFile);
				if (restored === 0) return ctx.ui.notify("Nothing to restore.", "info");
				// Reload so /tree sees entries archived before this process started.
				await ctx.switchSession(sessionFile);
				return;
			}
			const { generations } = readIndex(archiveDir(sessionFile));
			const entries = generations.reduce((sum, generation) => sum + generation.entries, 0);
			const bytes = generations.reduce((sum, generation) => sum + generation.bytes, 0);
			ctx.ui.notify(
				generations.length
					? `${generations.length} archive generation(s): ${entries} entries, ${(bytes / 1048576).toFixed(1)} MiB uncompressed, in ${archiveDir(sessionFile)}`
					: "This session has no archived history.",
				"info",
			);
		},
	});
}
