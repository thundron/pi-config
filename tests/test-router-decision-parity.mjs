#!/usr/bin/env node
// Cross-runtime decision & score parity test: verifies that pi-config/bin/pi-router.cjs
// and CDEngine/packs/coding-agent-v1/reference_loader.py compute identical features,
// calibrated pass/silent-flaw probabilities (<1e-12), and identical routing decisions
// across 20 diverse briefs — including true default-vs-default parity (zero overrides)
// and router-arms.local.json (both synthetic and real ~/.pi/agent/router-arms.local.json).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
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
	if (process.env.PI_ALLOW_MISSING_CDENGINE === "1") {
		console.log("SKIP (PI_ALLOW_MISSING_CDENGINE=1): sibling CDEngine pack not present at", packDir);
		process.exit(0);
	}
	assert.fail(
		`Missing sibling CDEngine pack at ${packDir}. Set PI_ALLOW_MISSING_CDENGINE=1 to explicitly allow skipping cross-repo parity.`,
	);
}

function findPython() {
	for (const cmd of process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]) {
		const probe = spawnSync(cmd, ["--version"], { encoding: "utf8", windowsHide: true });
		if (probe.status === 0) return cmd;
	}
	assert.fail("Neither python3 nor python was found on PATH");
}
const pyBin = findPython();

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

// Verify agent/ pack matches CDEngine pack byte-for-byte (including router-config.json <-> config.json)
for (const [agentFn, packFn] of [
	["router-core.wasm", "router-core.wasm"],
	["router-encoder.json", "router-encoder.json"],
	["router-arms.json", "router-arms.json"],
	["router-config.json", "config.json"],
]) {
	const a = readFileSync(join(agentDir, agentFn));
	const b = readFileSync(join(packDir, packFn));
	assert.equal(Buffer.compare(a, b), 0, `${agentFn} differs between pi-config/agent and CDEngine pack (${packFn})`);
}

const cfg = JSON.parse(readFileSync(join(packDir, "config.json"), "utf8"));
const allArms = cfg.arms.map((a) => a.key);
const priceModels = cfg.referencePrices.models;
const EFFORT_MULT = { off: 0.5, minimal: 0.5, low: 0.7, medium: 1.0, high: 1.5, xhigh: 2.0, max: 2.5 };

function lookupPriceEntry(base) {
	let best = null;
	for (const [mk, mv] of Object.entries(priceModels)) {
		if (mk !== "default" && (base === mk || base.startsWith(mk)) && (!best || mk.length > best[0].length)) {
			best = [mk, mv];
		}
	}
	return best ? best[1] : priceModels.default;
}

const packCosts = {};
const modelsStore = {};
const seenStoreModel = new Set();
for (const key of allArms) {
	const [base, effort = "medium"] = key.split(":");
	const entry = lookupPriceEntry(base);
	packCosts[key] = entry.estCostPerTaskUsd * (EFFORT_MULT[effort] ?? 1.0);
	if (!seenStoreModel.has(base)) {
		seenStoreModel.add(base);
		const slash = base.indexOf("/");
		const prov = base.slice(0, slash);
		const model = base.slice(slash + 1);
		if (!modelsStore[prov]) modelsStore[prov] = { models: [] };
		modelsStore[prov].models.push({
			id: model,
			reasoning: true,
			contextWindow: 500_000,
			cost: {
				input: entry.input,
				output: entry.output,
				cacheRead: entry.cachedInput,
			},
		});
	}
}

const noAvoidRouting = { providers: {} };
const piRuns = { verified: [], verifiedDefaultVs: [], bare: [], unverified: [], defaultDirect: [], defaultCascade: [], candNoCostDirect: [], candNoCostCascade: [] };

for (const brief of BRIEFS) {
	// Regime A: Verified (verifyCmd => vs=1.0, hasVerifier=true; both must cascade identically!)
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

	// Regime A2: Non-breaking hasVerifier=true at default verifierStrength=0.65 (no verifyCmd)
	const rVerDefVs = router.routeTask({
		instruction: brief,
		hasVerifier: true,
		agentDir,
		routing: noAvoidRouting,
		candidateArms: allArms,
		costs: packCosts,
		allowAvoid: true,
		skipReconCheck: true,
	});
	const riskVerDefVs = policy.RISK_PROFILES[rVerDefVs.riskClass];
	piRuns.verifiedDefaultVs.push({
		decision: rVerDefVs.decision,
		selected: rVerDefVs.selected,
		cascade: rVerDefVs.cascade,
		betaLcb: riskVerDefVs.betaLcb,
		silentCap: riskVerDefVs.silentCap,
		cleanFloor: riskVerDefVs.cleanFloor,
	});

	// Regime B: Bare standalone brief (no verifyCmd => vs=0.65, hasVerifier=false; neither cascades!)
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

	// Regime C: Explicitly unverified (verifierStrength=0.0, hasVerifier=false; neither cascades!)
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

	// Regime D1: True DEFAULT-VS-DEFAULT direct (zero costs/candidateArms/veto overrides!)
	const rDefDir = router.routeTask({
		instruction: brief,
		agentDir,
		routing: noAvoidRouting,
		modelsStore,
		allowAvoid: true,
		skipReconCheck: true,
	});
	piRuns.defaultDirect.push({
		decision: rDefDir.decision,
		selected: rDefDir.selected,
		cascade: rDefDir.cascade,
	});

	// Regime D2: True DEFAULT-VS-DEFAULT verified cascade (zero costs/candidateArms/veto overrides!)
	const rDefCasc = router.routeTask({
		instruction: brief,
		verifyCmd: "pytest",
		agentDir,
		routing: noAvoidRouting,
		modelsStore,
		allowAvoid: true,
		skipReconCheck: true,
	});
	piRuns.defaultCascade.push({
		decision: rDefCasc.decision,
		selected: rDefCasc.selected,
		cascade: rDefCasc.cascade,
	});

	// Regime D3: candidateArms WITHOUT costs and WITHOUT modelsStore (uses router-config.json referencePrices!)
	const rCandDir = router.routeTask({
		instruction: brief,
		agentDir,
		routing: noAvoidRouting,
		candidateArms: allArms,
		allowAvoid: true,
		skipReconCheck: true,
	});
	piRuns.candNoCostDirect.push({ decision: rCandDir.decision, selected: rCandDir.selected });
	const rCandCasc = router.routeTask({
		instruction: brief,
		verifyCmd: "pytest",
		agentDir,
		routing: noAvoidRouting,
		candidateArms: allArms,
		allowAvoid: true,
		skipReconCheck: true,
	});
	piRuns.candNoCostCascade.push({ decision: rCandCasc.decision, selected: rCandCasc.selected, cascade: rCandCasc.cascade });
}

// Regime E: router-arms.local.json parity (synthetic Laplace-updated local arm + real ~/.pi/agent/router-arms.local.json)
const tmpLocalDir = mkdtempSync(join(tmpdir(), "pi-parity-local-"));
let synthLocalRuns = [];
let synthLocalArms = null;
let realLocalRuns = [];
let realLocalArms = null;
let realLocalArmKeys = [];
const realLocalPath = join(homedir(), ".pi", "agent", "router-arms.local.json");

try {
	for (const fn of ["router-core.wasm", "router-encoder.json", "router-arms.json", "router-config.json"]) {
		cpSync(join(agentDir, fn), join(tmpLocalDir, fn));
	}
	const encDoc = JSON.parse(readFileSync(join(agentDir, "router-encoder.json"), "utf8"));
	const wasm = router.loadWasmCore(tmpLocalDir);
	const localBaseArm = JSON.parse(readFileSync(join(agentDir, "router-arms.json"), "utf8")).arms["openai/gpt-6-astra:medium"];
	const synthKey = "custom-lab/local-rocket:medium";
	const synthBriefEnc = router.encodeTaskWasm(wasm, encDoc, new Float64Array(encDoc.dimensions.structuredCount), BRIEFS[3]);
	const upd = router.fitArmMapWasm(
		wasm,
		[{ phi: synthBriefEnc.phi, difficulty: synthBriefEnc.difficulty, y: 1.0 }],
		localBaseArm.cleanMean,
		localBaseArm.cleanCovUpper,
	);
	synthLocalArms = {
		[synthKey]: {
			provider: "custom-lab",
			model: "local-rocket",
			thinking: "medium",
			source: "calibrated",
			verifiedCount: 18,
			cleanMean: upd.mean,
			cleanCovUpper: upd.covUpper,
			silentMean: localBaseArm.silentMean.slice(),
			silentCovUpper: localBaseArm.silentCovUpper.slice(),
		},
	};
	writeFileSync(
		join(tmpLocalDir, "router-arms.local.json"),
		JSON.stringify({ schemaVersion: 1, encoderId: encDoc.encoderId, arms: synthLocalArms }, null, 2),
	);
	const synthCandidateArms = [...allArms, synthKey];
	const synthCosts = { ...packCosts, [synthKey]: 0.05 };
	for (const brief of BRIEFS.slice(0, 6)) {
		const rr = router.routeTask({
			instruction: brief,
			verifyCmd: "pytest",
			agentDir: tmpLocalDir,
			routing: noAvoidRouting,
			candidateArms: synthCandidateArms,
			costs: synthCosts,
			allowAvoid: true,
			skipReconCheck: true,
		});
		const rk = policy.RISK_PROFILES[rr.riskClass];
		synthLocalRuns.push({
			decision: rr.decision,
			selected: rr.selected,
			cascade: rr.cascade,
			betaLcb: rk.betaLcb,
			silentCap: rk.silentCap,
			cleanFloor: rk.cleanFloor,
			top: rr.candidates.slice(0, 3).map((c) => ({
				arm: c.arm.key,
				pPred: c.score.pCleanPred,
				pLcb: c.score.pCleanLcb,
				pSilentPred: c.score.pSilentPred,
				pSilentUcb: c.score.pSilentUcb,
			})),
		});
	}

	if (existsSync(realLocalPath)) {
		const realDoc = JSON.parse(readFileSync(realLocalPath, "utf8"));
		if (realDoc && realDoc.encoderId === encDoc.encoderId && realDoc.arms && Object.keys(realDoc.arms).length > 0) {
			realLocalArms = realDoc.arms;
			realLocalArmKeys = Object.keys(realLocalArms);
			const realCosts = {};
			for (const k of realLocalArmKeys) {
				const [base, effort = "medium"] = k.split(":");
				const normBase = base.replace(/^openai-codex\//, "openai/");
				const entry = lookupPriceEntry(normBase);
				realCosts[k] = entry.estCostPerTaskUsd * (EFFORT_MULT[effort] ?? 1.0);
			}
			for (const brief of BRIEFS) {
				const rr = router.routeTask({
					instruction: brief,
					verifyCmd: "pytest",
					agentDir: join(homedir(), ".pi", "agent"),
					routing: noAvoidRouting,
					candidateArms: realLocalArmKeys,
					costs: realCosts,
					allowAvoid: true,
					skipReconCheck: true,
				});
				const rk = policy.RISK_PROFILES[rr.riskClass];
				realLocalRuns.push({
					decision: rr.decision,
					selected: rr.selected,
					cascade: rr.cascade,
					betaLcb: rk.betaLcb,
					silentCap: rk.silentCap,
					cleanFloor: rk.cleanFloor,
					costs: realCosts,
					top: rr.candidates.slice(0, 3).map((c) => ({
						arm: c.arm.key,
						pPred: c.score.pCleanPred,
						pLcb: c.score.pCleanLcb,
						pSilentPred: c.score.pSilentPred,
						pSilentUcb: c.score.pSilentUcb,
					})),
				});
			}
		}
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
out = {
    "verified": [], "verifiedDefaultVs": [], "bare": [], "unverified": [],
    "defaultDirect": [], "defaultCascade": [], "synthLocal": [], "realLocal": [],
}

for i, b in enumerate(briefs):
    pv = pi_runs["verified"][i]
    o_ver = r.route(
        b, costs=pack_costs, has_verifier=True, verifier_strength=1.0,
        beta_lcb=pv["betaLcb"], max_silent_ucb=pv["silentCap"], min_clean_lcb=pv["cleanFloor"],
    )
    by_arm = {c["arm"]: c for c in o_ver["candidates"]}
    out["verified"].append({
        "decision": o_ver["decision"], "selected": o_ver["selected"], "cascade": o_ver["cascade"],
        "byArm": {t["arm"]: by_arm[t["arm"]] for t in pv["top"]},
    })

    pvd = pi_runs["verifiedDefaultVs"][i]
    o_vd = r.route(
        b, costs=pack_costs, has_verifier=True,
        beta_lcb=pvd["betaLcb"], max_silent_ucb=pvd["silentCap"], min_clean_lcb=pvd["cleanFloor"],
    )
    out["verifiedDefaultVs"].append({
        "decision": o_vd["decision"], "selected": o_vd["selected"], "cascade": o_vd["cascade"],
    })

    pb = pi_runs["bare"][i]
    o_bare = r.route(
        b, costs=pack_costs,
        beta_lcb=pb["betaLcb"], max_silent_ucb=pb["silentCap"], min_clean_lcb=pb["cleanFloor"],
    )
    out["bare"].append({
        "decision": o_bare["decision"], "selected": o_bare["selected"], "cascade": o_bare["cascade"],
    })

    pu = pi_runs["unverified"][i]
    o_unv = r.route(
        b, costs=pack_costs, has_verifier=False, verifier_strength=0.0,
        beta_lcb=pu["betaLcb"], max_silent_ucb=pu["silentCap"], min_clean_lcb=pu["cleanFloor"],
    )
    out["unverified"].append({
        "decision": o_unv["decision"], "selected": o_unv["selected"], "cascade": o_unv["cascade"],
    })

    # Regime D: completely bare defaults (zero costs/candidate_arms/veto overrides!)
    o_dd = r.route(b)
    out["defaultDirect"].append({
        "decision": o_dd["decision"], "selected": o_dd["selected"], "cascade": o_dd["cascade"],
    })
    o_dc = r.route(b, has_verifier=True, verifier_strength=1.0)
    out["defaultCascade"].append({
        "decision": o_dc["decision"], "selected": o_dc["selected"], "cascade": o_dc["cascade"],
    })

# Regime E1: synthetic local arms
r_synth = BayesianIrtRouter.from_safetensors(sys.argv[1])
r_synth.arms.update(payload["synthLocalArms"])
synth_costs = dict(pack_costs)
for k in payload["synthLocalArms"]:
    synth_costs[k] = 0.05
for i, sr in enumerate(payload["synthLocalRuns"]):
    o_s = r_synth.route(
        briefs[i], costs=synth_costs, has_verifier=True, verifier_strength=1.0,
        beta_lcb=sr["betaLcb"], max_silent_ucb=sr["silentCap"], min_clean_lcb=sr["cleanFloor"],
    )
    by_arm = {c["arm"]: c for c in o_s["candidates"]}
    out["synthLocal"].append({
        "decision": o_s["decision"], "selected": o_s["selected"], "cascade": o_s["cascade"],
        "byArm": {t["arm"]: by_arm[t["arm"]] for t in sr["top"]},
    })

# Regime E2: real ~/.pi/agent/router-arms.local.json if present
if payload["realLocalArms"]:
    r_real = BayesianIrtRouter.from_safetensors(sys.argv[1])
    r_real.arms.update(payload["realLocalArms"])
    r_keys = list(payload["realLocalArms"].keys())
    for i, rr in enumerate(payload["realLocalRuns"]):
        o_r = r_real.route(
            briefs[i], candidate_arms=r_keys, costs=rr["costs"], has_verifier=True, verifier_strength=1.0,
            beta_lcb=rr["betaLcb"], max_silent_ucb=rr["silentCap"], min_clean_lcb=rr["cleanFloor"],
        )
        by_arm = {c["arm"]: c for c in o_r["candidates"]}
        out["realLocal"].append({
            "decision": o_r["decision"], "selected": o_r["selected"], "cascade": o_r["cascade"],
            "byArm": {t["arm"]: by_arm[t["arm"]] for t in rr["top"]},
        })

print(json.dumps(out))
`;

	const py = spawnSync(pyBin, ["-B", "-c", pyCode, packDir], {
		input: JSON.stringify({
			briefs: BRIEFS,
			piRuns,
			packCosts,
			synthLocalArms,
			synthLocalRuns,
			realLocalArms,
			realLocalRuns,
		}),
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
		// Regime A: Verified (vs=1.0; both must cascade identically on 20/20!)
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

		// Regime A2: Non-breaking has_verifier=True at default vs=0.65
		const pvd = piRuns.verifiedDefaultVs[i];
		const qvd = pyRuns.verifiedDefaultVs[i];
		assert.equal(normDecision(pvd.decision), normDecision(qvd.decision), `verifiedDefaultVs decision mismatch on brief ${i}`);
		assert.equal(pvd.selected, qvd.selected, `verifiedDefaultVs selected mismatch on brief ${i}`);
		assert.equal(pvd.cascade?.stage2 ?? null, qvd.cascade?.stage2 ?? null, `verifiedDefaultVs stage2 mismatch on brief ${i}`);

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

		// Regime D1: True DEFAULT-VS-DEFAULT direct (ZERO overrides!)
		const pdd = piRuns.defaultDirect[i];
		const qdd = pyRuns.defaultDirect[i];
		assert.equal(normDecision(pdd.decision), normDecision(qdd.decision), `default-vs-default direct decision mismatch on brief ${i}: Pi=${pdd.decision}(${pdd.selected}) vs Py=${qdd.decision}(${qdd.selected})`);
		assert.equal(pdd.selected, qdd.selected, `default-vs-default direct selected mismatch on brief ${i}: Pi=${pdd.selected} vs Py=${qdd.selected}`);

		// Regime D2: True DEFAULT-VS-DEFAULT verified cascade (ZERO overrides!)
		const pdc = piRuns.defaultCascade[i];
		const qdc = pyRuns.defaultCascade[i];
		assert.equal(pdc.decision, "cascade", `default-vs-default Pi must cascade on brief ${i}`);
		assert.equal(qdc.decision, "cascade", `default-vs-default Py must cascade on brief ${i}`);
		assert.equal(pdc.cascade.stage1, qdc.cascade.stage1, `default-vs-default cascade stage1 mismatch on brief ${i}: Pi=${pdc.cascade.stage1} vs Py=${qdc.cascade.stage1}`);
		assert.equal(pdc.cascade.stage2, qdc.cascade.stage2, `default-vs-default cascade stage2 mismatch on brief ${i}: Pi=${pdc.cascade.stage2} vs Py=${qdc.cascade.stage2}`);

		// Regime D3: candidateArms with ZERO costs & ZERO modelsStore must STILL match bare Python defaults!
		assert.equal(piRuns.candNoCostDirect[i].selected, qdd.selected, `candNoCost direct mismatch on brief ${i}`);
		assert.equal(piRuns.candNoCostCascade[i].cascade.stage1, qdc.cascade.stage1, `candNoCost cascade stage1 mismatch on brief ${i}`);
		assert.equal(piRuns.candNoCostCascade[i].cascade.stage2, qdc.cascade.stage2, `candNoCost cascade stage2 mismatch on brief ${i}`);
	}

	// Regime E1: Synthetic router-arms.local.json parity
	for (let i = 0; i < synthLocalRuns.length; i++) {
		const ps = synthLocalRuns[i];
		const qs = pyRuns.synthLocal[i];
		assert.equal(normDecision(ps.decision), normDecision(qs.decision), `synth local decision mismatch on brief ${i}`);
		assert.equal(ps.selected, qs.selected, `synth local selected mismatch on brief ${i}`);
		assert.equal(ps.cascade?.stage2 ?? null, qs.cascade?.stage2 ?? null, `synth local stage2 mismatch on brief ${i}`);
		for (const t of ps.top) {
			const qt = qs.byArm[t.arm];
			maxProbDiff = Math.max(maxProbDiff, Math.abs(t.pPred - qt.pPred), Math.abs(t.pLcb - qt.pLcb));
			maxSilentDiff = Math.max(maxSilentDiff, Math.abs(t.pSilentPred - qt.pSilentPred), Math.abs(t.pSilentUcb - qt.pSilentUcb));
		}
	}

	// Regime E2: Real ~/.pi/agent/router-arms.local.json parity (when present)
	for (let i = 0; i < realLocalRuns.length; i++) {
		const pr = realLocalRuns[i];
		const qr = pyRuns.realLocal[i];
		assert.equal(normDecision(pr.decision), normDecision(qr.decision), `real local decision mismatch on brief ${i}`);
		assert.equal(pr.selected, qr.selected, `real local selected mismatch on brief ${i}`);
		assert.equal(pr.cascade?.stage2 ?? null, qr.cascade?.stage2 ?? null, `real local stage2 mismatch on brief ${i}`);
		for (const t of pr.top) {
			const qt = qr.byArm[t.arm];
			maxProbDiff = Math.max(maxProbDiff, Math.abs(t.pPred - qt.pPred), Math.abs(t.pLcb - qt.pLcb));
			maxSilentDiff = Math.max(maxSilentDiff, Math.abs(t.pSilentPred - qt.pSilentPred), Math.abs(t.pSilentUcb - qt.pSilentUcb));
		}
	}

	assert.ok(maxProbDiff < 1e-12, `pPred/pLcb diff too large: ${maxProbDiff}`);
	assert.ok(maxSilentDiff < 1e-12, `pSilentPred/pSilentUcb diff too large: ${maxSilentDiff}`);
	assert.ok(maxDirectUtilDiff < 1e-12, `direct utility diff too large: ${maxDirectUtilDiff}`);
	assert.ok(maxCascUtilDiff < 1e-4, `cascade utility diff too large: ${maxCascUtilDiff}`);

	console.log(
		`✓ Pi vs reference_loader decision parity across 20/20 briefs x 6 regimes (incl. default-vs-default direct & cascade + ${synthLocalRuns.length} synth local + ${realLocalRuns.length} real local arms=${realLocalArmKeys.length}) ` +
		`(maxProbDiff=${maxProbDiff.toExponential(2)}, maxSilentDiff=${maxSilentDiff.toExponential(2)}, maxDirectUtilDiff=${maxDirectUtilDiff.toExponential(2)}, maxCascUtilDiff=${maxCascUtilDiff.toExponential(2)})`,
	);
} finally {
	rmSync(tmpLocalDir, { recursive: true, force: true });
}
