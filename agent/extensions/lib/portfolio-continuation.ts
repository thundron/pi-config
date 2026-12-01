import { dispatch, type Portfolio } from "./portfolio.ts";

export const MAX_PORTFOLIO_TURNS = 32;

export interface PortfolioFrontier {
	ready: string[];
	collect: string[];
	integrate: string[];
}

/** An active item retains its lease until its settled result is collected. */
export function portfolioFrontier(state: Portfolio, settled: ReadonlyMap<string, string>): PortfolioFrontier {
	const frontier: PortfolioFrontier = { ready: [], collect: [], integrate: [] };
	for (const item of state.design.items) {
		const progress = state.milestones.get(item.id);
		if (progress?.state === "active") {
			const agent = settled.get(item.id);
			if (agent) frontier.collect.push(agent);
		}
		if (progress?.state === "collected") frontier.integrate.push(item.id);
		if (progress) continue;
		try {
			// Use the admission oracle, including capacity and overlapping claims.
			dispatch(state, state.design.revision, [item.id]);
			frontier.ready.push(item.id);
		} catch {
			// Not admissible in this snapshot. The live dispatcher remains authoritative.
		}
	}
	return frontier;
}

export function portfolioWakeKey(frontier: PortfolioFrontier): string | undefined {
	if (frontier.ready.length === 0 && frontier.collect.length === 0 && frontier.integrate.length === 0) return undefined;
	return JSON.stringify(frontier);
}
