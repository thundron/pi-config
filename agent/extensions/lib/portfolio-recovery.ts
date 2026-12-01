import { parsePortfolioDesign } from "./portfolio-input.ts";
import { assertClosable, createPortfolio, dispatch, type Milestone, type Portfolio, type PortfolioDesign } from "./portfolio.ts";

// Structural contract with the acceptance runner; recovery does not invoke it.
export interface AcceptanceEvidence {
	revision: number;
	commit: string;
	check: string;
}

export interface PortfolioCheckpoint {
	version: 1;
	cwd: string;
	design: PortfolioDesign;
	milestones: [string, Milestone][];
	evidence?: AcceptanceEvidence;
}

export function checkpointPortfolio(state: Portfolio, cwd: string, evidence: AcceptanceEvidence | undefined): PortfolioCheckpoint {
	return structuredClone({
		version: 1,
		cwd,
		design: state.design,
		milestones: [...state.milestones],
		...(evidence === undefined ? {} : { evidence }),
	});
}

function object(input: unknown, at: string, keys: readonly string[]): Record<string, unknown> {
	if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error(`${at} must be an object`);
	const own = { ...input } as Record<string, unknown>;
	for (const key of Object.keys(own)) {
		if (!keys.includes(key)) throw new Error(`${at} has an unknown key: ${key}`);
	}
	return own;
}

function nonblank(input: unknown, at: string): string {
	if (typeof input !== "string" || !input.trim()) throw new Error(`${at} must be a nonblank string`);
	return input;
}

function readMilestone(input: unknown, id: string): Milestone {
	const at = `Milestone ${id}`;
	const row = object(input, at, ["state", "evidence"]);
	switch (row.state) {
		case "active":
			if (Object.hasOwn(row, "evidence")) throw new Error(`${at}: active work must not have evidence`);
			return { state: "active" };
		case "blocked":
		case "collected":
		case "verified":
			return { state: row.state, evidence: nonblank(row.evidence, `${at}.evidence`) };
		default:
			throw new Error(`${at} has an invalid state`);
	}
}

function readEvidence(input: unknown, state: Portfolio): AcceptanceEvidence {
	const row = object(input, "Acceptance evidence", ["revision", "commit", "check"]);
	const revision = state.design.revision;
	if (row.revision !== revision) throw new Error("Acceptance evidence revision does not match the design");
	const check = nonblank(row.check, "Acceptance evidence check");
	if (check !== state.design.acceptance) throw new Error("Acceptance evidence check does not match the design");
	const commit = nonblank(row.commit, "Acceptance evidence commit");
	if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) throw new Error("Acceptance evidence must name a full Git commit ID");
	assertClosable(state, revision);
	// The caller must still check this commit against the actual checkout at close.
	return { revision, commit, check };
}

/** Validate a decoded session checkpoint without inspecting the checkout or resuming workers. */
export function restorePortfolioCheckpoint(input: unknown): { state: Portfolio; cwd: string; evidence: AcceptanceEvidence | undefined } {
	const row = object(input, "Portfolio checkpoint", ["version", "cwd", "design", "milestones", "evidence"]);
	if (row.version !== 1) throw new Error("Unsupported portfolio checkpoint version");
	const cwd = nonblank(row.cwd, "Checkpoint cwd");
	if (cwd.includes("\0")) throw new Error("Invalid checkpoint cwd");
	const base = createPortfolio(parsePortfolioDesign(JSON.stringify(row.design)));
	const items = new Map(base.design.items.map((item) => [item.id, item]));
	if (!Array.isArray(row.milestones) || row.milestones.length > items.size) throw new Error("Invalid checkpoint milestone list");

	const milestones = new Map<string, Milestone>();
	const active: string[] = [];
	for (const entry of row.milestones) {
		if (!Array.isArray(entry) || entry.length !== 2) throw new Error("Invalid checkpoint milestone entry");
		const id = nonblank(entry[0], "Milestone ID");
		if (!items.has(id)) throw new Error(`Unknown milestone item: ${id}`);
		if (milestones.has(id)) throw new Error(`Duplicate milestone item: ${id}`);
		const milestone = readMilestone(entry[1], id);
		if (milestone.state === "active") {
			active.push(id);
			milestones.set(id, { state: "blocked", evidence: "Worker interrupted by session restart; reconcile before retrying" });
		} else {
			milestones.set(id, milestone);
		}
	}
	for (const id of milestones.keys()) {
		for (const need of items.get(id)!.needs) {
			if (milestones.get(need)?.state !== "verified") throw new Error(`Unverified prerequisite for ${id}: ${need}`);
		}
	}

	if (active.length > 0) {
		// Check that the persisted active set could have been admitted, using the
		// pure planner (not the extension's dispatch tool). Keep no active leases.
		const verified = new Map([...milestones].filter(([, milestone]) => milestone.state === "verified"));
		dispatch({ design: base.design, milestones: verified }, base.design.revision, active);
	}
	const state: Portfolio = { design: base.design, milestones };
	const evidence = Object.hasOwn(row, "evidence") ? readEvidence(row.evidence, state) : undefined;
	return { state, cwd, evidence };
}
