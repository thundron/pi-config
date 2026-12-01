import { createPortfolio, type Milestone, type Portfolio, type PortfolioAssignment, type PortfolioDesign } from "./portfolio.ts";

function byId<T extends { id: string }>(entries: readonly T[]): ReadonlyMap<string, T> {
	return new Map(entries.map((entry) => [entry.id, entry]));
}

// Claims and prerequisites are sets; presentation order is not a shape change.
function sameMembers(left: readonly string[], right: readonly string[]): boolean {
	const members = new Set(left);
	const other = new Set(right);
	return members.size === other.size && [...other].every((id) => members.has(id));
}

// Assignment lists are part of the ordered worker brief, not sets.
function sameLines(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((line, index) => line === right[index]);
}

function sameAssignment(left: PortfolioAssignment | undefined, right: PortfolioAssignment | undefined): boolean {
	if (left === undefined) return right === undefined;
	if (right === undefined) return false;
	return left.deliverable === right.deliverable
		&& sameLines(left.fixed, right.fixed)
		&& sameLines(left.provisional, right.provisional)
		&& sameLines(left.acceptance, right.acceptance);
}

function propagate<T extends { id: string }>(
	invalid: Set<string>, entries: readonly T[], upstream: (entry: T) => readonly string[],
): void {
	let size: number;
	do {
		size = invalid.size;
		for (const entry of entries) {
			if (upstream(entry).some((id) => invalid.has(id))) invalid.add(entry.id);
		}
	} while (invalid.size !== size);
}

/** Adopt a validated revision, retaining only milestones unaffected by the change. */
export function revisePortfolio(previous: Portfolio, next: PortfolioDesign, changed: readonly string[]): Portfolio {
	const { design } = createPortfolio(next);
	if (design.revision <= previous.design.revision) throw new Error("New revision must be higher than the current revision");
	for (const [id, milestone] of previous.milestones) {
		if (milestone.state === "active") throw new Error(`Cannot revise with an active lease: ${id}`);
	}

	const oldComponents = byId(previous.design.components);
	const newComponents = byId(design.components);
	const oldItems = byId(previous.design.items);
	const newItems = byId(design.items);
	const invalidComponents = new Set<string>();
	const invalidItems = new Set<string>();
	for (const id of changed) {
		const component = oldComponents.has(id) || newComponents.has(id);
		const item = oldItems.has(id) || newItems.has(id);
		if (component) invalidComponents.add(id);
		if (item) invalidItems.add(id);
		if (!component && !item) throw new Error(`Unknown changed ID: ${id}`);
	}

	for (const [id, old] of oldComponents) {
		const current = newComponents.get(id);
		if (!current || old.parent !== current.parent) invalidComponents.add(id);
	}
	for (const id of newComponents.keys()) {
		if (!oldComponents.has(id)) invalidComponents.add(id);
	}
	propagate(invalidComponents, [...previous.design.components, ...design.components],
		(component) => component.parent === undefined ? [] : [component.parent]);

	for (const [id, old] of oldItems) {
		const current = newItems.get(id);
		if (!current || old.component !== current.component || !sameMembers(old.writes, current.writes)
			|| !sameMembers(old.needs, current.needs) || !sameAssignment(old.assignment, current.assignment)) invalidItems.add(id);
	}
	for (const id of newItems.keys()) {
		if (!oldItems.has(id)) invalidItems.add(id);
	}
	const items = [...previous.design.items, ...design.items];
	for (const item of items) {
		if (invalidComponents.has(item.component)) invalidItems.add(item.id);
	}
	// Use both snapshots so removing a prerequisite cannot hide its former dependents.
	propagate(invalidItems, items, (item) => item.needs);

	const milestones = new Map<string, Milestone>();
	for (const [id, milestone] of previous.milestones) {
		if (newItems.has(id) && !invalidItems.has(id)) milestones.set(id, { ...milestone });
	}
	return { design, milestones };
}
