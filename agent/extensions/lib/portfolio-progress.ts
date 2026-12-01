import { randomUUID } from "node:crypto";
import {
	closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { isAbsolute } from "node:path";
import { TextDecoder } from "node:util";

export const PORTFOLIO_PROGRESS_STATES = ["working", "blocked", "ready-for-review"] as const;
export const PORTFOLIO_PROGRESS_MESSAGE_MAX = 512;
const MAX_RECORD_BYTES = 4096; // Covers 6 JSON bytes per UTF-16 code unit plus the envelope.

export interface PortfolioProgress {
	state: typeof PORTFOLIO_PROGRESS_STATES[number];
	message: string;
}

function parseProgress(value: unknown): PortfolioProgress {
	if (value === null || typeof value !== "object") throw new Error("Expected a progress record");
	const keys = Object.keys(value);
	if (keys.length !== 2 || !keys.includes("state") || !keys.includes("message")) {
		throw new Error("Expected only state and message");
	}
	const raw = value as Record<string, unknown>;
	const state = PORTFOLIO_PROGRESS_STATES.find((allowed) => allowed === raw.state);
	if (!state) throw new Error("Invalid portfolio progress state");
	const message = raw.message;
	if (typeof message !== "string") throw new Error("Expected a progress message string");
	if (message.length > PORTFOLIO_PROGRESS_MESSAGE_MAX) {
		throw new Error(`Progress message exceeds ${PORTFOLIO_PROGRESS_MESSAGE_MAX} UTF-16 code units`);
	}
	return { state, message };
}

/** A short, advisory snapshot only. The supervisor owns the path and the lease. */
export function writePortfolioProgress(path: string, value: unknown): void {
	if (!isAbsolute(path)) throw new Error("Portfolio progress path must be absolute");
	const json = JSON.stringify(parseProgress(value));
	const temp = `${path}.${randomUUID()}.tmp`;
	const fd = openSync(temp, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, json, "utf8");
		} finally {
			closeSync(fd);
		}
		// Same directory: replace atomically, or keep the old snapshot intact
		// (e.g. if Windows denies replacement while another program holds it).
		renameSync(temp, path);
	} catch (error) {
		try {
			unlinkSync(temp);
		} catch {
			// Best effort: abandoned temp files are never read as progress.
		}
		throw error;
	}
}

/** Ignore missing, unavailable, or malformed advisory progress. Read at most 4 KiB + 1 byte. */
export function readPortfolioProgress(path: string): PortfolioProgress | undefined {
	try {
		if (!lstatSync(path).isFile()) return undefined;
		// Check the opened descriptor as well; on POSIX avoid following a link
		// or blocking on a FIFO substituted after lstat.
		const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile()) return undefined;
			if (stat.size > MAX_RECORD_BYTES) return undefined;
			const buffer = Buffer.alloc(MAX_RECORD_BYTES + 1);
			let size = 0;
			while (size < buffer.length) {
				const count = readSync(fd, buffer, size, buffer.length - size, null);
				if (count === 0) break;
				size += count;
			}
			if (size > MAX_RECORD_BYTES) return undefined;
			const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
			return parseProgress(JSON.parse(text));
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}
}
