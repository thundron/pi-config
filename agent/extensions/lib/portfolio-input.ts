import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { TextDecoder } from "node:util";
import type { PortfolioAssignment, PortfolioDesign } from "./portfolio.ts";

const MAX_BYTES = 64 * 1024;

function object(value: unknown, at: string, required: string[], optional: string[] = []): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${at} must be an object`);
	}
	for (const key of Object.keys(value)) {
		if (!required.includes(key) && !optional.includes(key)) throw new Error(`${at} has an unknown key`);
	}
	for (const key of required) {
		if (!Object.hasOwn(value, key)) throw new Error(`${at}.${key} is required`);
	}
	return value as Record<string, unknown>;
}

function array(value: unknown, at: string): unknown[] {
	if (!Array.isArray(value)) throw new Error(`${at} must be an array`);
	return value;
}

function string(value: unknown, at: string): string {
	if (typeof value !== "string") throw new Error(`${at} must be a string`);
	return value;
}

function number(value: unknown, at: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${at} must be a finite number`);
	return value;
}

function strings(value: unknown, at: string): string[] {
	return array(value, at).map((entry, i) => string(entry, `${at}[${i}]`));
}

function parseAssignment(value: unknown, at: string): PortfolioAssignment {
	const assignment = object(value, at, ["deliverable", "fixed", "provisional", "acceptance"]);
	return {
		deliverable: string(assignment.deliverable, `${at}.deliverable`),
		fixed: strings(assignment.fixed, `${at}.fixed`),
		provisional: strings(assignment.provisional, `${at}.provisional`),
		acceptance: strings(assignment.acceptance, `${at}.acceptance`),
	};
}

export function parsePortfolioDesign(text: string): PortfolioDesign {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("Portfolio design is not valid JSON");
	}
	const design = object(value, "design", ["revision", "capacity", "components", "items"], ["acceptance"]);
	return {
		...(Object.hasOwn(design, "acceptance") ? { acceptance: string(design.acceptance, "design.acceptance") } : {}),
		revision: number(design.revision, "design.revision"),
		capacity: number(design.capacity, "design.capacity"),
		components: array(design.components, "design.components").map((entry, i) => {
			const at = `design.components[${i}]`;
			const component = object(entry, at, ["id"], ["parent"]);
			const id = string(component.id, `${at}.id`);
			return Object.hasOwn(component, "parent") ? { id, parent: string(component.parent, `${at}.parent`) } : { id };
		}),
		items: array(design.items, "design.items").map((entry, i) => {
			const at = `design.items[${i}]`;
			const item = object(entry, at, ["id", "component", "writes", "needs"], ["assignment"]);
			return {
				id: string(item.id, `${at}.id`),
				component: string(item.component, `${at}.component`),
				writes: strings(item.writes, `${at}.writes`),
				needs: strings(item.needs, `${at}.needs`),
				...(Object.hasOwn(item, "assignment") ? { assignment: parseAssignment(item.assignment, `${at}.assignment`) } : {}),
			};
		}),
	};
}

/** Read a UTF-8 JSON design. Graph and planning constraints belong to createPortfolio. */
export function loadPortfolioDesign(path: string): PortfolioDesign {
	if (!statSync(path).isFile()) throw new Error("Portfolio design must be a regular file");
	// Verify the opened file too. Nonblocking open avoids waiting on a FIFO
	// substituted after stat on platforms that support it.
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw new Error("Portfolio design must be a regular file");
		if (stat.size > MAX_BYTES) throw new Error("Portfolio design exceeds 64 KiB");
		// One extra byte detects growth since fstat without an unbounded read.
		const buffer = Buffer.alloc(MAX_BYTES + 1);
		let size = 0;
		while (size < buffer.length) {
			const count = readSync(fd, buffer, size, buffer.length - size, null);
			if (count === 0) break;
			size += count;
		}
		if (size > MAX_BYTES) throw new Error("Portfolio design exceeds 64 KiB");
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
		} catch {
			throw new Error("Portfolio design is not valid UTF-8");
		}
		return parsePortfolioDesign(text);
	} finally {
		closeSync(fd);
	}
}
