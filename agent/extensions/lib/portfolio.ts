// Pure planning/admission core: no Pi hooks, processes, worktrees, or persistence.
export interface PortfolioAssignment {
	deliverable: string;
	fixed: string[];
	provisional: string[];
	acceptance: string[];
}

export interface PortfolioDesign {
	revision: number;
	capacity: number;
	acceptance?: string;
	components: { id: string; parent?: string }[];
	items: {
		id: string;
		component: string;
		writes: string[];
		needs: string[];
		// Optional for older designs and checkpoints; required by the runtime to launch work.
		assignment?: PortfolioAssignment;
	}[];
}

export type Milestone =
	| { state: "active" }
	| { state: "blocked" | "collected" | "verified"; evidence: string };

export interface Portfolio {
	readonly design: PortfolioDesign;
	readonly milestones: ReadonlyMap<string, Milestone>;
}

function index<T extends { id: string }>(entities: T[]): Map<string, T> {
	const result = new Map<string, T>();
	for (const entity of entities) {
		if (!/^[a-z][a-z0-9-]{0,63}$/.test(entity.id)) throw new Error(`Invalid ID: ${entity.id}`);
		if (result.has(entity.id)) throw new Error(`Duplicate ID: ${entity.id}`);
		result.set(entity.id, entity);
	}
	return result;
}

// With the item bound below, a repeated leaf-removal pass is bounded without recursion.
function assertAcyclic(edges: Map<string, readonly string[]>): void {
	const remaining = new Set(edges.keys());
	for (const dependencies of edges.values()) {
		for (const id of dependencies) {
			if (!remaining.has(id)) throw new Error(`Unknown dependency: ${id}`);
		}
	}
	while (remaining.size !== 0) {
		const size = remaining.size;
		for (const id of remaining) {
			if (edges.get(id)!.every((dependency) => !remaining.has(dependency))) remaining.delete(id);
		}
		if (remaining.size === size) throw new Error("Dependency cycle");
	}
}

// Write claims are portable repo-relative paths, not glob patterns. Matching is
// deliberately case-insensitive even on POSIX to avoid Windows-only collisions.
function canonicalClaim(path: string): string {
	if (path.length > 512) throw new Error("Write claim is too long");
	for (const segment of path.split("/")) {
		if (!/^[a-z0-9_.-]*[a-z0-9_-]$/i.test(segment)) throw new Error(`Invalid write claim: ${path}`);
		if (/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(segment)) throw new Error(`Invalid write claim: ${path}`);
	}
	return path.toLowerCase();
}

function overlaps(left: string, right: string): boolean {
	return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

const MAX_ASSIGNMENT_TEXT_LENGTH = 2_048;
const MAX_ASSIGNMENT_LIST_ENTRIES = 16;

function validateAssignmentText(text: string, at: string): void {
	if (typeof text !== "string") throw new Error(`${at} must be a string`);
	if (text.length > MAX_ASSIGNMENT_TEXT_LENGTH) {
		throw new Error(`${at} exceeds ${MAX_ASSIGNMENT_TEXT_LENGTH} characters`);
	}
	if (!text.trim()) throw new Error(`${at} must not be blank`);
}

function validateAssignment(assignment: PortfolioAssignment, id: string): void {
	const at = `Item ${id} assignment`;
	validateAssignmentText(assignment.deliverable, `${at}.deliverable`);
	for (const field of ["fixed", "provisional", "acceptance"] as const) {
		const entries = assignment[field];
		if (entries.length > MAX_ASSIGNMENT_LIST_ENTRIES) {
			throw new Error(`${at}.${field} exceeds ${MAX_ASSIGNMENT_LIST_ENTRIES} entries`);
		}
		for (const [index, entry] of entries.entries()) validateAssignmentText(entry, `${at}.${field}[${index}]`);
	}
}

export function createPortfolio(input: PortfolioDesign): Portfolio {
	if (!Number.isSafeInteger(input.revision) || input.revision < 1) throw new Error("Invalid revision");
	if (!Number.isInteger(input.capacity) || input.capacity < 1 || input.capacity > 64) throw new Error("Invalid capacity");
	if (input.components.length > 128 || input.items.length > 128) throw new Error("Portfolio exceeds 128 components or items");
	// Check size bounds before cloning the assignment payloads.
	for (const item of input.items) {
		if (item.assignment !== undefined) validateAssignment(item.assignment, item.id);
	}
	const design = structuredClone(input);
	const components = index(design.components);
	const items = index(design.items);
	assertAcyclic(new Map([...components].map(([id, c]) => [id, c.parent === undefined ? [] : [c.parent]])));
	for (const item of items.values()) {
		if (!components.has(item.component)) throw new Error(`Unknown component: ${item.component}`);
		if (item.needs.length > 128 || item.writes.length > 32) throw new Error(`Too many prerequisites or claims: ${item.id}`);
		item.writes = item.writes.map(canonicalClaim);
	}
	assertAcyclic(new Map([...items].map(([id, item]) => [id, item.needs])));
	return { design, milestones: new Map() };
}

function requireRevision(portfolio: Portfolio, revision: number): void {
	if (revision !== portfolio.design.revision) throw new Error("Stale design revision");
}

/** Admit a whole wave or none. Component ancestry never implies a dependency. */
export function dispatch(portfolio: Portfolio, revision: number, ids: readonly string[]): Portfolio {
	requireRevision(portfolio, revision);
	if (ids.length === 0 || ids.length > portfolio.design.capacity) throw new Error("Invalid wave size");
	const items = index(portfolio.design.items);
	const milestones = new Map(portfolio.milestones);
	const active = [...milestones].filter(([, milestone]) => milestone.state === "active");
	if (active.length + ids.length > portfolio.design.capacity) throw new Error("Capacity exhausted");
	const claims = active.flatMap(([id]) => items.get(id)!.writes);
	for (const id of ids) {
		const item = items.get(id);
		if (!item) throw new Error(`Unknown item: ${id}`);
		if (milestones.has(id)) throw new Error(`Item is not pending: ${id}`);
		for (const need of item.needs) {
			if (milestones.get(need)?.state !== "verified") throw new Error(`Unverified prerequisite: ${need}`);
		}
		for (const path of item.writes) {
			if (claims.some((claim) => overlaps(claim, path))) throw new Error(`Conflicting write claim: ${path}`);
		}
		claims.push(...item.writes);
		milestones.set(id, { state: "active" });
	}
	return { design: portfolio.design, milestones };
}

export function recordMilestone(portfolio: Portfolio, revision: number, id: string,
	next: Exclude<Milestone, { state: "active" }>): Portfolio {
	requireRevision(portfolio, revision);
	const requiredPrevious = next.state === "verified" ? "collected" : "active";
	if (portfolio.milestones.get(id)?.state !== requiredPrevious) throw new Error(`Invalid milestone transition: ${id}`);
	if (!next.evidence.trim()) throw new Error("Evidence is required");
	const milestones = new Map(portfolio.milestones);
	milestones.set(id, { ...next });
	return { design: portfolio.design, milestones };
}

export function retryBlocked(portfolio: Portfolio, revision: number, id: string): Portfolio {
	requireRevision(portfolio, revision);
	if (portfolio.milestones.get(id)?.state !== "blocked") throw new Error(`Item is not blocked: ${id}`);
	const milestones = new Map(portfolio.milestones);
	milestones.delete(id);
	return { design: portfolio.design, milestones };
}

export function assertClosable(portfolio: Portfolio, revision: number): void {
	requireRevision(portfolio, revision);
	for (const item of portfolio.design.items) {
		if (portfolio.milestones.get(item.id)?.state !== "verified") throw new Error(`Unverified item: ${item.id}`);
	}
}
