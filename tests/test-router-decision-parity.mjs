#!/usr/bin/env node
// Cross-runtime decision & score parity test: verifies that pi-config/bin/pi-router.cjs
// and CDEngine/packs/coding-agent-v1/reference_loader.py compute identical features,
// calibrated pass/silent-flaw probabilities (<1e-12), and identical routing decisions
// (direct / cascade / abstain + exact stage1 -> stage2 pairs) across 20 diverse briefs.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const router = require("../bin/pi-router.cjs");
const policy = require("../bin/pi-router-policy.cjs");

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const agentDir = join(repoRoot, "agent");
const packDir = resolve(repoRoot, "..", "CDEngine", "packs", "coding-agent-v1");

if (!existsSync(join(packDir, "reference_loader.py"))) {
	console.log("SKIP: sibling CDEngine pack not present at", packDir);
	process.exit(0);
}

const BRIEFS = [
	"Fix a typo in README.md",
	"Rename variable foo to bar in src/utils.py",
	"Add unit tests for date formatting in test_dates.py",
	"Fix unsafe raw pointer aliasing bug in src/ring.rs",
	"Write a CUDA kernel for sparse matrix multiplication with shared memory tiling in kernels/spmm.cu",
	"Fix SQL injection and JWT signature verification bypass in auth/middleware.go",
	"Refactor the multi-threaded lock-free skip list in include/skiplist.hpp (C++)",
	"Build a React dashboard component with TypeScript and Tailwind CSS",
	"Optimize PostgreSQL query planner join order for analytics/report.sql",
	"Fix race condition in Go channel worker pool causing deadlock in pkg/worker/pool.go",
	"Implement OAuth2 PKCE flow and CSRF token validation in src/auth.ts",
	"Debug intermittent segmentation fault in Zig allocator src/arena.zig",
	"Add pagination to REST API endpoint GET /api/v1/users in app/routes.py",
	"Fix memory leak in C++ ring buffer destructor src/ring.cpp",
	"Add dark mode CSS variables to styles/theme.css",
	"Implement Ed25519 signature verification in Rust crypto/verify.rs without unsafe",
	"Fix deadlock in Java ConcurrentHashMap cache eviction in CacheManager.java",
	"Write a bash script to rotate nginx logs daily",
	"Fix off-by-one bug in binary search in algo/search.py",
	"Migrate database schema from v2 to v3 with zero-downtime backfill in migrations/003.sql",
];

// Verify agent/ pack matches CDEngine pack byte-for-byte
for (const fn of ["router-core.wasm", "router-encoder.json", "router-arms.json"]) {
	const a = readFileSync(join(agentDir, fn));
	const b = readFileSync(join(packDir, fn));
	assert.equal(Buffer.compare(a, b), 0, `${fn} differs between pi-config/agent and CDEngine pack`);
}

const cfg = JSON.parse(readFileSync(join(packDir, "config.json"), "utf8"));
const allArms = cfg.arms.map((a) => a.key);
const priceModels = cfg.referencePrices.models;
const packCosts = {};
for (const key of allArms) {
	const base = key.split(":")[0];
	let best = null;
	for (const [mk, mv] of Object.entries(priceModels)) {
		if (mk !== "default" && (base === mk || base.startsWith(mk)) && (!best || mk.length > best[0].length)) {
			best = [mk, mv];
		}
	}
	packCosts[key] = (best ? best[1] : priceModels.default).estCostPerTaskUsd;
}

const noAvoidRouting = { providers: {} };
const piRuns = { verified: [], bare: [], unverified: [] };

for (const brief of BRIEFS) {
	// Regime A: Verified (verifyCmd => vs=1.0; both must cascade identically!)
	const rVer = router.routeTask({
		instruction: brief,
		actionMode: "reversible_write",
		verifyCmd: "pytest",
		agentDir,
		routing: noAvoidRouting,
		candidateArms: allArms,
		costs: packCosts,
		allowAvoid: true,
		skipReconCheck: true,
	});
	const riskVer = policy.RISK_PROFILES[rVer.riskClass];
	piRuns.verified.push({
		decision: rVer.decision,
		selected: rVer.selected,
		cascade: rVer.cascade,
		riskClass: rVer.riskClass,
		betaLcb: riskVer.betaLcb,
		silentCap: riskVer.silentCap,
		cleanFloor: riskVer.cleanFloor,
		top: rVer.candidates.slice(0, 5).map((c) => ({
			arm: c.arm.key,
			pPred: c.score.pCleanPred,
			pLcb: c.score.pCleanLcb,
			pSilentPred: c.score.pSilentPred,
			pSilentUcb: c.score.pSilentUcb,
			estCost: c.score.estCostUsd,
			utility: c.utility,
		})),
	});

	// Regime B: Bare standalone brief (no verifyCmd => vs=0.65; neither cascades!)
	const rBare = router.routeTask({
		instruction: brief,
		agentDir,
		routing: noAvoidRouting,
		candidateArms: allArms,
		costs: packCosts,
		allowAvoid: true,
		skipReconCheck: true,
	});
	const riskBare = policy.RISK_PROFILES[rBare.riskClass];
	piRuns.bare.push({
		decision: rBare.decision,
		selected: rBare.selected,
		cascade: rBare.cascade,
		betaLcb: riskBare.betaLcb,
		silentCap: riskBare.silentCap,
		cleanFloor: riskBare.cleanFloor,
	});

	// Regime C: Explicitly unverified (verifierStrength=0.0; neither cascades!)
	const rUnv = router.routeTask({
		instruction: brief,
		actionMode: "reversible_write",
		verifierStrength: 0.0,
		agentDir,
		routing: noAvoidRouting,
		candidateArms: allArms,
		costs: packCosts,
		allowAvoid: true,
		skipReconCheck: true,
	});
	const riskUnv = policy.RISK_PROFILES[rUnv.riskClass];
	piRuns.unverified.push({
		decision: rUnv.decision,
		selected: rUnv.selected,
		cascade: rUnv.cascade,
		betaLcb: riskUnv.betaLcb,
		silentCap: riskUnv.silentCap,
		cleanFloor: riskUnv.cleanFloor,
	});
}

const pyCode = `
import json, sys
sys.path.insert(0, sys.argv[1])
from reference_loader import BayesianIrtRouter

r = BayesianIrtRouter.from_safetensors(sys.argv[1])
payload = json.loads(sys.stdin.read())
briefs = payload["briefs"]
pi_runs = payload["piRuns"]
pack_costs = payload["packCosts"]
out = {"verified": [], "bare": [], "unverified": []}

for i, b in enumerate(briefs):
    pv = pi_runs["verified"][i]
    o_ver = r.route(
        b,
        costs=pack_costs,
        has_verifier=True,
        beta_lcb=pv["betaLcb"],
        max_silent_ucb=pv["silentCap"],
        min_clean_lcb=pv["cleanFloor"],
    )
    by_arm = {c["arm"]: c for c in o_ver["candidates"]}
    out["verified"].append({
        "decision": o_ver["decision"],
        "selected": o_ver["selected"],
        "cascade": o_ver["cascade"],
        "byArm": {t["arm"]: by_arm[t["arm"]] for t in pv["top"]},
    })

    pb = pi_runs["bare"][i]
    o_bare = r.route(
        b,
        costs=pack_costs,
        beta_lcb=pb["betaLcb"],
        max_silent_ucb=pb["silentCap"],
        min_clean_lcb=pb["cleanFloor"],
    )
    out["bare"].append({
        "decision": o_bare["decision"],
        "selected": o_bare["selected"],
        "cascade": o_bare["cascade"],
    })

    pu = pi_runs["unverified"][i]
    o_unv = r.route(
        b,
        costs=pack_costs,
        has_verifier=False,
        beta_lcb=pu["betaLcb"],
        max_silent_ucb=pu["silentCap"],
        min_clean_lcb=pu["cleanFloor"],
    )
    out["unverified"].append({
        "decision": o_unv["decision"],
        "selected": o_unv["selected"],
        "cascade": o_unv["cascade"],
    })

print(json.dumps(out))
`;

const py = spawnSync("python", ["-B", "-c", pyCode, packDir], {
	input: JSON.stringify({ briefs: BRIEFS, piRuns, packCosts }),
	encoding: "utf8",
	windowsHide: true,
});
assert.equal(py.status, 0, py.stderr || py.stdout);
const pyRuns = JSON.parse(py.stdout);

const normDecision = (d) => (d === "abstain_or_split" ? "abstain" : d);
let maxProbDiff = 0;
let maxSilentDiff = 0;
let maxDirectUtilDiff = 0;
let maxCascUtilDiff = 0;

for (let i = 0; i < BRIEFS.length; i++) {
	// Regime A: Verified (both must cascade identically on 20/20!)
	const pv = piRuns.verified[i];
	const qv = pyRuns.verified[i];
	assert.equal(pv.decision, "cascade", `Pi must cascade on verified brief ${i}: ${BRIEFS[i]}`);
	assert.equal(qv.decision, "cascade", `Python must cascade on verified brief ${i}: ${BRIEFS[i]}`);
	assert.equal(pv.selected, qv.selected, `verified selected mismatch on brief ${i}`);
	assert.equal(pv.cascade.stage1, qv.cascade.stage1, `verified stage1 mismatch on brief ${i}`);
	assert.equal(pv.cascade.stage2, qv.cascade.stage2, `verified stage2 mismatch on brief ${i}`);
	maxCascUtilDiff = Math.max(maxCascUtilDiff, Math.abs(pv.cascade.utility - qv.cascade.utility));
	for (const t of pv.top) {
		const qt = qv.byArm[t.arm];
		maxProbDiff = Math.max(maxProbDiff, Math.abs(t.pPred - qt.pPred), Math.abs(t.pLcb - qt.pLcb));
		maxSilentDiff = Math.max(maxSilentDiff, Math.abs(t.pSilentPred - qt.pSilentPred), Math.abs(t.pSilentUcb - qt.pSilentUcb));
		maxDirectUtilDiff = Math.max(maxDirectUtilDiff, Math.abs(t.utility - qt.utility));
	}

	// Regime B: Bare standalone brief (neither cascades; exact decision + selected parity!)
	const pb = piRuns.bare[i];
	const qb = pyRuns.bare[i];
	assert.notEqual(pb.decision, "cascade", `Pi must not cascade on bare brief ${i}`);
	assert.notEqual(qb.decision, "cascade", `Python must not cascade on bare brief ${i}`);
	assert.equal(normDecision(pb.decision), normDecision(qb.decision), `bare decision mismatch on brief ${i}`);
	assert.equal(pb.selected, qb.selected, `bare selected mismatch on brief ${i}`);

	// Regime C: Unverified (vs=0.0; neither cascades; exact decision + selected parity!)
	const pu = piRuns.unverified[i];
	const qu = pyRuns.unverified[i];
	assert.notEqual(pu.decision, "cascade", `Pi must not cascade on unverified brief ${i}`);
	assert.notEqual(qu.decision, "cascade", `Python must not cascade on unverified brief ${i}`);
	assert.equal(normDecision(pu.decision), normDecision(qu.decision), `unverified decision mismatch on brief ${i}`);
	assert.equal(pu.selected, qu.selected, `unverified selected mismatch on brief ${i}`);
}

assert.ok(maxProbDiff < 1e-12, `pPred/pLcb diff too large: ${maxProbDiff}`);
assert.ok(maxSilentDiff < 1e-12, `pSilentPred/pSilentUcb diff too large: ${maxSilentDiff}`);
assert.ok(maxDirectUtilDiff < 1e-12, `direct utility diff too large: ${maxDirectUtilDiff}`);
assert.ok(maxCascUtilDiff < 1e-4, `cascade utility diff too large: ${maxCascUtilDiff}`);

console.log(
	`✓ Pi vs reference_loader decision parity across 20/20 briefs x 3 verifier regimes ` +
	`(maxProbDiff=${maxProbDiff.toExponential(2)}, maxSilentDiff=${maxSilentDiff.toExponential(2)}, maxDirectUtilDiff=${maxDirectUtilDiff.toExponential(2)}, maxCascUtilDiff=${maxCascUtilDiff.toExponential(2)})`,
);
