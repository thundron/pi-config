#!/usr/bin/env node
// Aggregates privacy-clean `~/.pi/fleet/router-ledger.jsonl` telemetry into
// console tables, aggregate-only JSON, and standalone SVG comparison charts
// (Actual Spend vs. Counterfactual Baseline, Live Calibration / ECE, Outcomes).
//
// Usage:
//   node scripts/router-report.mjs [--input <ledger.jsonl>] [--out-dir <dir>] [--json]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

function parseArgs(argv) {
	const opts = {
		input: join(process.env.PI_FLEET_HOME || join(homedir(), ".pi", "fleet"), "router-ledger.jsonl"),
		outDir: null,
		json: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--json") opts.json = true;
		else if (a === "--input" && i + 1 < argv.length) opts.input = resolve(argv[++i]);
		else if (a === "--out-dir" && i + 1 < argv.length) opts.outDir = resolve(argv[++i]);
		else if (a === "--help" || a === "-h") {
			console.log("Usage: node scripts/router-report.mjs [--input <router-ledger.jsonl>] [--out-dir <dir>] [--json]");
			process.exit(0);
		}
	}
	return opts;
}

function escXml(str) {
	return String(str)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function loadLedgerRows(filePath) {
	if (!existsSync(filePath)) return [];
	const raw = readFileSync(filePath, "utf8").trim();
	if (!raw) return [];
	const rows = [];
	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const obj = JSON.parse(line);
			if (obj && typeof obj === "object") rows.push(obj);
		} catch {
			/* ignore malformed line */
		}
	}
	return rows;
}

export function aggregateLedger(rows) {
	const byDecision = {};
	const byRisk = {};
	const byOutcome = {};
	const byStopReason = {};
	const byArm = {};
	const calBins = Array.from({ length: 5 }, (_, i) => ({
		lo: i * 0.2,
		hi: (i + 1) * 0.2,
		n: 0,
		predSum: 0,
		obsSum: 0,
	}));

	let totalCostUsd = 0;
	let totalWallMs = 0;
	let matchedBaselineRows = 0;
	let matchedActualCostUsd = 0;
	let matchedBaselineCostUsd = 0;
	let verifiedRows = 0;
	let verifiedClean = 0;
	let failovers = 0;
	let runawayStops = 0;

	for (const r of rows) {
		const dec = r.decision || "unknown";
		const risk = r.risk_class || "unknown";
		const out = r.outcome || "unknown";
		const arm = r.arm || "unknown";
		const cost = Number(r.cost_usd || 0);
		const wall = Number(r.wall_ms || 0);

		totalCostUsd += cost;
		totalWallMs += wall;
		byDecision[dec] = (byDecision[dec] || 0) + 1;
		byOutcome[out] = (byOutcome[out] || 0) + 1;
		if (r.stop_reason) {
			byStopReason[r.stop_reason] = (byStopReason[r.stop_reason] || 0) + 1;
			if (r.stop_reason === "budget_exceeded" || r.stop_reason === "turn_limit" || r.stop_reason === "stalled") {
				runawayStops += 1;
			}
		}
		if (r.stage === "failover") failovers += 1;

		if (!byRisk[risk]) {
			byRisk[risk] = {
				n: 0,
				actualCostUsd: 0,
				baselineCostUsd: 0,
				matchedBaseline: 0,
				verified: 0,
				cleanPass: 0,
			};
		}
		const rk = byRisk[risk];
		rk.n += 1;
		rk.actualCostUsd += cost;

		if (!byArm[arm]) {
			byArm[arm] = { n: 0, verified: 0, cleanPass: 0, silentFlaw: 0, honestFail: 0, costUsd: 0, wallMs: 0 };
		}
		const ar = byArm[arm];
		ar.n += 1;
		ar.costUsd += cost;
		ar.wallMs += wall;

		if (typeof r.baseline_est_cost_usd === "number" && Number.isFinite(r.baseline_est_cost_usd) && r.baseline_est_cost_usd > 0) {
			matchedBaselineRows += 1;
			matchedActualCostUsd += cost;
			matchedBaselineCostUsd += r.baseline_est_cost_usd;
			rk.matchedBaseline += 1;
			rk.baselineCostUsd += r.baseline_est_cost_usd;
		}

		if (r.verified) {
			verifiedRows += 1;
			rk.verified += 1;
			ar.verified += 1;
			const isClean = out === "clean_pass";
			if (isClean) {
				verifiedClean += 1;
				rk.cleanPass += 1;
				ar.cleanPass += 1;
			} else if (out === "silent_flaw") {
				ar.silentFlaw += 1;
			} else if (out === "honest_fail") {
				ar.honestFail += 1;
			}
			if (typeof r.pred_p_clean === "number" && Number.isFinite(r.pred_p_clean)) {
				const idx = Math.min(4, Math.max(0, Math.floor(r.pred_p_clean * 5)));
				calBins[idx].n += 1;
				calBins[idx].predSum += r.pred_p_clean;
				calBins[idx].obsSum += isClean ? 1 : 0;
			}
		}
	}

	let ece = null;
	const calTotal = calBins.reduce((s, b) => s + b.n, 0);
	if (calTotal > 0) {
		ece = calBins.reduce((s, b) => {
			if (b.n === 0) return s;
			return s + (b.n / calTotal) * Math.abs(b.predSum / b.n - b.obsSum / b.n);
		}, 0);
	}

	const savingsPct =
		matchedBaselineCostUsd > 0
			? ((matchedBaselineCostUsd - matchedActualCostUsd) / matchedBaselineCostUsd) * 100
			: null;

	return {
		totalRuns: rows.length,
		verifiedRuns: verifiedRows,
		verifiedCleanRate: verifiedRows > 0 ? verifiedClean / verifiedRows : null,
		totalCostUsd: Number(totalCostUsd.toFixed(6)),
		totalWallMs,
		matchedBaselineRows,
		matchedActualCostUsd: Number(matchedActualCostUsd.toFixed(6)),
		matchedBaselineCostUsd: Number(matchedBaselineCostUsd.toFixed(6)),
		savingsPct: savingsPct !== null ? Number(savingsPct.toFixed(2)) : null,
		ece: ece !== null ? Number(ece.toFixed(4)) : null,
		failovers,
		runawayStops,
		byDecision,
		byOutcome,
		byStopReason,
		byRisk,
		byArm,
		calibrationBins: calBins.map((b) => ({
			range: `${Math.round(b.lo * 100)}-${Math.round(b.hi * 100)}%`,
			n: b.n,
			meanPred: b.n > 0 ? Number((b.predSum / b.n).toFixed(4)) : null,
			obsRate: b.n > 0 ? Number((b.obsSum / b.n).toFixed(4)) : null,
		})),
	};
}

function renderCostComparisonSvg(summary) {
	const W = 760;
	const H = 380;
	const padL = 70;
	const padR = 30;
	const padT = 68;
	const padB = 64;
	const plotW = W - padL - padR;
	const plotH = H - padT - padB;

	const order = ["mechanical", "explore", "routine", "core", "high_stakes"];
	const entries = order
		.filter((k) => summary.byRisk[k] && summary.byRisk[k].matchedBaseline > 0)
		.map((k) => ({
			label: k,
			actual: summary.byRisk[k].actualCostUsd,
			baseline: summary.byRisk[k].baselineCostUsd,
			n: summary.byRisk[k].matchedBaseline,
		}));

	const maxVal = Math.max(0.01, ...entries.flatMap((e) => [e.actual, e.baseline])) * 1.18;
	const bars = [];
	const groupW = entries.length > 0 ? plotW / entries.length : plotW;
	const barW = Math.min(34, groupW * 0.32);

	for (let i = 0; i < entries.length; i++) {
		const e = entries[i];
		const cx = padL + groupW * (i + 0.5);
		const hBase = (e.baseline / maxVal) * plotH;
		const hAct = (e.actual / maxVal) * plotH;
		const yBase = padT + plotH - hBase;
		const yAct = padT + plotH - hAct;
		bars.push(
			`<rect x="${(cx - barW - 3).toFixed(1)}" y="${yBase.toFixed(1)}" width="${barW.toFixed(1)}" height="${hBase.toFixed(1)}" rx="4" fill="#94a3b8"/>`,
			`<rect x="${(cx + 3).toFixed(1)}" y="${yAct.toFixed(1)}" width="${barW.toFixed(1)}" height="${hAct.toFixed(1)}" rx="4" fill="#2563eb"/>`,
			`<text x="${(cx - barW / 2 - 3).toFixed(1)}" y="${(yBase - 6).toFixed(1)}" text-anchor="middle" font-size="11" fill="#475569">$${e.baseline.toFixed(2)}</text>`,
			`<text x="${(cx + barW / 2 + 3).toFixed(1)}" y="${(yAct - 6).toFixed(1)}" text-anchor="middle" font-size="11" font-weight="600" fill="#1d4ed8">$${e.actual.toFixed(2)}</text>`,
			`<text x="${cx.toFixed(1)}" y="${padT + plotH + 20}" text-anchor="middle" font-size="12" fill="#0f172a">${escXml(e.label)}</text>`,
			`<text x="${cx.toFixed(1)}" y="${padT + plotH + 36}" text-anchor="middle" font-size="10" fill="#64748b">n=${e.n}</text>`,
		);
	}

	const subtitle =
		summary.savingsPct !== null
			? `Matched n=${summary.matchedBaselineRows} | Actual $${summary.matchedActualCostUsd.toFixed(3)} vs Baseline $${summary.matchedBaselineCostUsd.toFixed(3)} (${summary.savingsPct >= 0 ? "-" : "+"}${Math.abs(summary.savingsPct).toFixed(1)}%)`
			: "No counterfactual baseline rows recorded yet";

	return [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="system-ui,-apple-system,Segoe UI,sans-serif">`,
		`<rect width="${W}" height="${H}" rx="12" fill="#ffffff" stroke="#e2e8f0"/>`,
		`<text x="24" y="30" font-size="17" font-weight="700" fill="#0f172a">Live Cost Comparison: Actual Spend vs. Counterfactual Baseline</text>`,
		`<text x="24" y="50" font-size="12" fill="#475569">${escXml(subtitle)}</text>`,
		`<rect x="${W - 240}" y="18" width="12" height="12" rx="2" fill="#94a3b8"/>`,
		`<text x="${W - 222}" y="28" font-size="11" fill="#475569">Static Baseline</text>`,
		`<rect x="${W - 125}" y="18" width="12" height="12" rx="2" fill="#2563eb"/>`,
		`<text x="${W - 107}" y="28" font-size="11" fill="#0f172a">Actual Spend</text>`,
		`<line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="#cbd5e1"/>`,
		`<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#cbd5e1"/>`,
		...bars,
		`</svg>\n`,
	].join("\n");
}

function renderCalibrationSvg(summary) {
	const W = 520;
	const H = 420;
	const padL = 64;
	const padR = 32;
	const padT = 68;
	const padB = 56;
	const size = Math.min(W - padL - padR, H - padT - padB);
	const xAt = (p) => padL + p * size;
	const yAt = (p) => padT + (1 - p) * size;

	const grid = [];
	for (const p of [0, 0.2, 0.4, 0.6, 0.8, 1.0]) {
		const x = xAt(p);
		const y = yAt(p);
		grid.push(
			`<line x1="${padL}" y1="${y.toFixed(1)}" x2="${(padL + size).toFixed(1)}" y2="${y.toFixed(1)}" stroke="#f1f5f9"/>`,
			`<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${(padT + size).toFixed(1)}" stroke="#f1f5f9"/>`,
			`<text x="${(padL - 8).toFixed(1)}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#64748b">${Math.round(p * 100)}%</text>`,
			`<text x="${x.toFixed(1)}" y="${(padT + size + 18).toFixed(1)}" text-anchor="middle" font-size="11" fill="#64748b">${Math.round(p * 100)}%</text>`,
		);
	}

	const pts = summary.calibrationBins.filter((b) => b.n > 0 && b.meanPred !== null && b.obsRate !== null);
	const poly = pts.map((b) => `${xAt(b.meanPred).toFixed(1)},${yAt(b.obsRate).toFixed(1)}`).join(" ");
	const dots = pts.map((b) => {
		const cx = xAt(b.meanPred);
		const cy = yAt(b.obsRate);
		const r = Math.min(11, 4 + Math.sqrt(b.n));
		return [
			`<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="#2563eb" fill-opacity="0.85" stroke="#ffffff" stroke-width="1.5"/>`,
			`<text x="${cx.toFixed(1)}" y="${(cy - r - 5).toFixed(1)}" text-anchor="middle" font-size="10" fill="#1e293b">n=${b.n}</text>`,
		].join("");
	});

	const subtitle =
		summary.ece !== null
			? `Verified n=${summary.verifiedRuns} | Empirical ECE = ${summary.ece.toFixed(4)} | Clean Pass = ${(100 * (summary.verifiedCleanRate ?? 0)).toFixed(1)}%`
			: "No verified predictions recorded yet";

	return [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="system-ui,-apple-system,Segoe UI,sans-serif">`,
		`<rect width="${W}" height="${H}" rx="12" fill="#ffffff" stroke="#e2e8f0"/>`,
		`<text x="24" y="30" font-size="17" font-weight="700" fill="#0f172a">Live Calibration Reliability Curve</text>`,
		`<text x="24" y="50" font-size="12" fill="#475569">${escXml(subtitle)}</text>`,
		...grid,
		`<line x1="${xAt(0)}" y1="${yAt(0)}" x2="${xAt(1)}" y2="${yAt(1)}" stroke="#94a3b8" stroke-dasharray="5 5" stroke-width="1.5"/>`,
		pts.length >= 2 ? `<polyline fill="none" stroke="#2563eb" stroke-width="2.5" points="${poly}"/>` : "",
		...dots,
		`<text x="${(padL + size / 2).toFixed(1)}" y="${H - 14}" text-anchor="middle" font-size="12" fill="#334155">Predicted P(clean pass)</text>`,
		`<text x="18" y="${(padT + size / 2).toFixed(1)}" text-anchor="middle" font-size="12" fill="#334155" transform="rotate(-90 18 ${(padT + size / 2).toFixed(1)})">Observed Verified Pass Rate</text>`,
		`</svg>\n`,
	].join("\n");
}

function renderOutcomesSvg(summary) {
	const W = 680;
	const H = 320;
	const padL = 145;
	const padR = 60;
	const padT = 64;
	const padB = 28;
	const plotW = W - padL - padR;

	const entries = Object.entries(summary.byOutcome).sort((a, b) => b[1] - a[1]);
	const maxN = Math.max(1, ...entries.map(([, n]) => n));
	const rowH = entries.length > 0 ? Math.min(34, (H - padT - padB) / entries.length) : 30;
	const palette = {
		clean_pass: "#16a34a",
		unverified_done: "#64748b",
		silent_flaw: "#dc2626",
		honest_fail: "#d97706",
		policy_refusal: "#7c3aed",
		auth_error: "#e11d48",
		aborted: "#94a3b8",
	};

	const bars = entries.map(([label, count], idx) => {
		const y = padT + idx * rowH;
		const w = (count / maxN) * plotW;
		const fill = palette[label] || "#2563eb";
		return [
			`<text x="${padL - 10}" y="${(y + rowH * 0.62).toFixed(1)}" text-anchor="end" font-size="12" fill="#0f172a">${escXml(label)}</text>`,
			`<rect x="${padL}" y="${(y + 4).toFixed(1)}" width="${Math.max(2, w).toFixed(1)}" height="${Math.max(12, rowH - 10).toFixed(1)}" rx="4" fill="${fill}"/>`,
			`<text x="${(padL + w + 8).toFixed(1)}" y="${(y + rowH * 0.62).toFixed(1)}" font-size="12" font-weight="600" fill="#334155">${count}</text>`,
		].join("");
	});

	const sub = `Total n=${summary.totalRuns} | Failovers=${summary.failovers} | Runaway Stops=${summary.runawayStops}`;
	return [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="system-ui,-apple-system,Segoe UI,sans-serif">`,
		`<rect width="${W}" height="${H}" rx="12" fill="#ffffff" stroke="#e2e8f0"/>`,
		`<text x="24" y="30" font-size="17" font-weight="700" fill="#0f172a">Live Subagent Outcomes &amp; Safety Interceptions</text>`,
		`<text x="24" y="50" font-size="12" fill="#475569">${escXml(sub)}</text>`,
		...bars,
		`</svg>\n`,
	].join("\n");
}

function main() {
	const opts = parseArgs(process.argv.slice(2));
	const rows = loadLedgerRows(opts.input);
	const summary = aggregateLedger(rows);

	if (opts.outDir) {
		mkdirSync(opts.outDir, { recursive: true });
		writeFileSync(join(opts.outDir, "live-summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
		writeFileSync(join(opts.outDir, "live-cost-comparison.svg"), renderCostComparisonSvg(summary), "utf8");
		writeFileSync(join(opts.outDir, "live-calibration.svg"), renderCalibrationSvg(summary), "utf8");
		writeFileSync(join(opts.outDir, "live-outcomes.svg"), renderOutcomesSvg(summary), "utf8");
	}

	if (opts.json) {
		process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
		return;
	}

	console.log(`Router Telemetry Report (${opts.input})`);
	console.log(`  runs=${summary.totalRuns}  verified=${summary.verifiedRuns}  cleanRate=${summary.verifiedCleanRate !== null ? `${(100 * summary.verifiedCleanRate).toFixed(1)}%` : "n/a"}  ECE=${summary.ece !== null ? summary.ece.toFixed(4) : "n/a"}`);
	console.log(`  totalCost=$${summary.totalCostUsd.toFixed(4)}  matchedBaseline=$${summary.matchedBaselineCostUsd.toFixed(4)}  savings=${summary.savingsPct !== null ? `${summary.savingsPct.toFixed(1)}%` : "n/a"}  failovers=${summary.failovers}  runawayStops=${summary.runawayStops}`);
	if (opts.outDir) {
		console.log(`  wrote SVGs + live-summary.json -> ${opts.outDir}`);
	}
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("router-report.mjs")) {
	main();
}
