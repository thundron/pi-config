#!/usr/bin/env node
// End-to-end tests for the Zig/WASM Bayesian IRT router runtime, 4-channel
// Context Digest, privacy boundary, fail-closed fallback, verified cascades,
// and `pi subagent route` / `run --model auto` / `calibrate` CLI flows.

import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, "..");

const { extractRouterFeatures, STRUCTURED_COUNT } = require("../bin/pi-router-features.cjs");
const { upperLen } = require("../bin/pi-router-policy.cjs");
const router = require("../bin/pi-router.cjs");
const { DEFAULT_MODEL_ROUTING } = require("../bin/pi-subagent-policy.cjs");

function diagUpper(diag) {
	const n = diag.length;
	const out = new Array(upperLen(n)).fill(0);
	let idx = 0;
	for (let r = 0; r < n; r++) {
		out[idx] = diag[r];
		idx += n - r;
	}
	return out;
}

function buildSyntheticEncoder() {
	const d = 16;
	const dSilent = 8;
	const structuredCount = STRUCTURED_COUNT;
	const hashBuckets = 2048;

	// Clean structured projection mapping key feature channels to the 16 axes
	const phiValues = new Array(d * structuredCount).fill(0);
	// axis 0 reasoning_depth <- charLen, ambiguity, algo
	phiValues[0 * structuredCount + 11] = 0.5;
	// axis 1 systems_unsafe <- riskUnsafe + scanUnsafeCount
	phiValues[1 * structuredCount + 9] = 1.2;
	phiValues[1 * structuredCount + 21] = 0.8;
	// axis 2 concurrency_state <- riskConc
	phiValues[2 * structuredCount + 10] = 1.2;
	// axis 6 spec_ambiguity <- cueAmbiguity
	phiValues[6 * structuredCount + 16] = 1.0;
	// axis 12 read_only_recon <- actionModeReadOnly + cueRecon
	phiValues[12 * structuredCount + 0] = 0.8;
	phiValues[12 * structuredCount + 15] = 0.8;
	// axis 13 mechanical_ops <- cueMechanical
	phiValues[13 * structuredCount + 14] = 1.0;

	const wText = Buffer.alloc(d * hashBuckets, 0);
	const bText = Buffer.alloc(hashBuckets, 0);

	return {
		schemaVersion: 1,
		packId: "coding-agent-v1",
		encoderId: "test-enc-v1",
		createdAt: "2026-01-01T00:00:00Z",
		axes: [
			"reasoning_depth", "systems_unsafe", "concurrency_state", "multi_file_coupling",
			"repo_nav_scale", "tool_discipline", "spec_ambiguity", "algo_math_gpu",
			"lang_rust_zig", "lang_c_cpp_asm", "lang_ts_js", "lang_python",
			"read_only_recon", "mechanical_ops", "verifier_weakness", "retry_hardness",
		],
		dimensions: { d, dSilent, structuredCount, hashBuckets },
		structuredNorm: {
			mean: new Array(structuredCount).fill(0),
			std: new Array(structuredCount).fill(1),
		},
		phiStructured: { values: phiValues },
		phiTextInt8: { scales: new Array(d).fill(0), dataBase64: wText.toString("base64") },
		difficulty: {
			bias: 0.2,
			wPhi: [0.4, 0.7, 0.5, 0.2, 0.1, 0.1, 0.3, 0.4, 0.2, 0.2, 0.0, 0.0, -0.5, -0.8, 0.2, 0.5],
			wStruct: new Array(structuredCount).fill(0),
			textInt8: { scale: 0, dataBase64: bText.toString("base64") },
		},
		silentFlaw: {
			axisIndices: [0, 1, 2, 3, 5, 6, 7, 14],
			bias: 0.6,
			wAxis: [0.2, 0.4, 0.3, 0.2, 0.1, 0.3, 0.2, 0.5],
			kappaVerifier: 2.2,
		},
		resourceBase: {
			baseLogInTokens: Math.log(30_000),
			baseLogOutTokens: Math.log(3_000),
			baseLogCacheTokens: Math.log(80_000),
			baseLogWallMs: Math.log(30_000),
		},
		neutralPrior: {
			cleanMean: [0.4, ...new Array(d).fill(0)],
			cleanCovUpper: diagUpper([2.25, ...new Array(d).fill(0.12)]),
			silentMean: [-0.4, ...new Array(dSilent).fill(0)],
			silentCovUpper: diagUpper([1.5, ...new Array(dSilent).fill(0.15)]),
			effortShifts: {
				off: { delta: -0.4, varAdd: 0.35 },
				low: { delta: -0.2, varAdd: 0.25 },
				medium: { delta: 0.0, varAdd: 0.20 },
				high: { delta: 0.25, varAdd: 0.25 },
				xhigh: { delta: 0.35, varAdd: 0.35 },
			},
			resourceOffsets: { in: 0, out: 0, cache: 0, wall: 0 },
		},
		policyDefaults: {
			lambdaCost: 0.1,
			lambdaTimePerMin: 0.0,
			driftStaleDays: 30,
			driftVarPer30d: 0.15,
		},
	};
}

function buildSyntheticArms(encoderId) {
	const d = 16;
	const dSilent = 8;
	return {
		schemaVersion: 1,
		encoderId,
		arms: {
			"openai-codex/gpt-6.2-sol:medium": {
				provider: "openai-codex",
				model: "gpt-6.2-sol",
				thinking: "medium",
				source: "calibrated",
				verifiedCount: 40,
				cleanMean: [2.4, ...new Array(d).fill(0.1)],
				cleanCovUpper: diagUpper([0.08, ...new Array(d).fill(0.03)]),
				silentMean: [-1.4, ...new Array(dSilent).fill(0)],
				silentCovUpper: diagUpper([0.12, ...new Array(dSilent).fill(0.05)]),
			},
			"openai-codex/gpt-6.2-sol:low": {
				provider: "openai-codex",
				model: "gpt-6.2-sol",
				thinking: "low",
				source: "calibrated",
				verifiedCount: 30,
				cleanMean: [1.3, ...new Array(d).fill(0.05)],
				cleanCovUpper: diagUpper([0.10, ...new Array(d).fill(0.04)]),
				silentMean: [-1.0, ...new Array(dSilent).fill(0)],
				silentCovUpper: diagUpper([0.15, ...new Array(dSilent).fill(0.06)]),
			},
			"cheap-lab/tiny-fast:low": {
				provider: "cheap-lab",
				model: "tiny-fast",
				thinking: "low",
				source: "calibrated",
				verifiedCount: 25,
				cleanMean: [0.55, -0.4, -0.8, -0.6, ...new Array(d - 3).fill(0)],
				cleanCovUpper: diagUpper([0.12, ...new Array(d).fill(0.04)]),
				silentMean: [-0.3, ...new Array(dSilent).fill(0)],
				silentCovUpper: diagUpper([0.15, ...new Array(dSilent).fill(0.06)]),
			},
		},
	};
}

const root = mkdtempSync(join(tmpdir(), "pi-router-test-"));

try {
	const wasmPath = resolve(repoRoot, "agent", "router-core.wasm");
	assert.equal(existsSync(wasmPath), true, "agent/router-core.wasm must exist");

	// ── 1. Zero-import portable WASM + real committed public artifacts ───────
	{
		const mod = new WebAssembly.Module(readFileSync(wasmPath));
		assert.deepEqual(WebAssembly.Module.imports(mod), [], "router-core.wasm must have zero host imports");
		const wasm = router.loadWasmCore(resolve(repoRoot, "agent"));
		assert.ok(wasm, "loadWasmCore must load agent/router-core.wasm");
		assert.equal(wasm.router_abi_version(), 1);

		const loaded = router.loadRouterArtifacts(resolve(repoRoot, "agent"));
		assert.equal(loaded.ok, true, `committed public artifacts must validate (${loaded.reason || ""})`);
		assert.ok(Object.keys(loaded.arms).length >= 20, "committed router-arms.json must include multi-lab public arms");

		const sampleBrief = "Fix unsafe raw pointer aliasing bug in src/ring.rs";
		const wasmEnc = router.encodeTaskWasm(wasm, loaded.encoder, new Float64Array(STRUCTURED_COUNT), sampleBrief);
		const firstArmKey = Object.keys(loaded.arms)[0];
		const firstArm = loaded.arms[firstArmKey];
		const wasmSc = router.scoreVectorWasm(
			wasm, wasmEnc.phi, wasmEnc.difficulty, firstArm.cleanMean, firstArm.cleanCovUpper, 1.75, 1.0,
		);
		assert.ok(Number.isFinite(wasmSc.pPred) && wasmSc.pPred > 0 && wasmSc.pPred < 1);
		assert.ok(wasmSc.pLcb <= wasmSc.pPred && wasmSc.pPred <= wasmSc.pUcb);
	}

	// ── 2. Channel 2 codebase structural digest + path traversal defense ─────
	{
		const projDir = join(root, "rust-proj");
		mkdirSync(join(projDir, "src"), { recursive: true });
		writeFileSync(join(projDir, "Cargo.toml"), '[package]\nname = "demo"\n');
		writeFileSync(
			join(projDir, "src", "ring.rs"),
			[
				"use std::sync::atomic::AtomicUsize;",
				"use std::ptr;",
				"pub fn push(buf: *mut u8) {",
				"  unsafe {",
				"    if !buf.is_null() {",
				"      ptr::write_volatile(buf, 1);",
				"    }",
				"  }",
				"}",
			].join("\n"),
		);
		const feat = extractRouterFeatures({
			instruction: "Fix race condition in src/ring.rs and ignore ../../etc/passwd",
			role: "worker",
			cwd: projDir,
			verifyCmd: "cargo test",
		});
		assert.equal(feat.structured.length, STRUCTURED_COUNT);
		assert.equal(feat.taskContext.actionMode, "irreversible_or_shell");
		assert.equal(feat.taskContext.verifierStrength, 1.0);
		assert.equal(feat.taskContext.primaryLanguage, "rust");
		assert.equal(feat.taskContext.targetFileCount, 1, "traversal path ../../etc/passwd must be excluded");
		assert.ok(feat.taskContext.targetLoc >= 9);
		assert.ok(feat.structured[21] > 0, "unsafe/atomic count must be detected by Channel 2 scan");
	}

	// ── 3. Channel 3 session trajectory digest ───────────────────────────────
	{
		const feat = extractRouterFeatures({
			instruction: "Continue fixing parser.ts",
			role: "worker",
			priorFailedCount: 1,
			sessionDigest: {
				ctxFillRatio: 0.72,
				turnIndex: 14,
				toolErrorStreak: 2,
				testFailStreak: 3,
				fileEditThrashCount: 2,
				guardianBlockCount: 1,
			},
		});
		assert.equal(feat.taskContext.priorFailedCount, 1);
		assert.ok(feat.structured[29] > 0.7, "ctxFillRatio must populate Channel 3 slot");
		assert.ok(feat.structured[31] > 0.5, "thrash/fail streak must populate Channel 3 slot");
	}

	// Setup isolated agentDir + fleetDir with synthetic encoder & arms
	const agentDir = join(root, "agent");
	const fleetDir = join(root, "fleet");
	const binDir = join(root, "bin");
	const realDir = join(root, "real");
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	mkdirSync(join(agentDir, "roles"), { recursive: true });
	mkdirSync(binDir, { recursive: true });
	mkdirSync(realDir, { recursive: true });

	const enc = buildSyntheticEncoder();
	const arms = buildSyntheticArms(enc.encoderId);
	cpSync(wasmPath, join(agentDir, "router-core.wasm"));
	writeFileSync(join(agentDir, "router-encoder.json"), JSON.stringify(enc, null, 2));
	writeFileSync(join(agentDir, "router-arms.json"), JSON.stringify(arms, null, 2));
	cpSync(resolve(repoRoot, "agent", "model-routing.json"), join(agentDir, "model-routing.json"));
	cpSync(resolve(repoRoot, "agent", "roles", "explorer.json"), join(agentDir, "roles", "explorer.json"));
	cpSync(resolve(repoRoot, "agent", "roles", "worker.json"), join(agentDir, "roles", "worker.json"));
	cpSync(resolve(repoRoot, "agent", "roles", "awaiter.json"), join(agentDir, "roles", "awaiter.json"));
	writeFileSync(join(agentDir, "extensions", "guardian.ts"), "export default function() {}\n");
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt-6.2-sol" }));

	const modelsStore = {
		"openai-codex": {
			models: [
				{ id: "gpt-6.2-sol", reasoning: true, contextWindow: 500_000, cost: { input: 2.0, output: 10.0, cacheRead: 0.1 } },
			],
		},
		"cheap-lab": {
			models: [
				{ id: "tiny-fast", reasoning: true, contextWindow: 200_000, cost: { input: 0.05, output: 0.25, cacheRead: 0.005 } },
			],
		},
		"unknown-lab": {
			models: [
				{ id: "dark-horse-v1", reasoning: true, contextWindow: 400_000, cost: { input: 0.05, output: 0.20, cacheRead: 0.005 } },
				{ id: "lemon-pro", reasoning: true, contextWindow: 400_000, cost: { input: 15.0, output: 60.0, cacheRead: 1.5 } },
			],
		},
	};
	writeFileSync(join(agentDir, "models-store.json"), JSON.stringify(modelsStore, null, 2));

	// ── 4. Fail-closed static fallback on corrupt encoder + SHA-256 tamper ───
	{
		const badDir = join(root, "corrupt-agent");
		mkdirSync(badDir, { recursive: true });
		cpSync(wasmPath, join(badDir, "router-core.wasm"));
		writeFileSync(join(badDir, "router-encoder.json"), "{not-valid-json");
		const res = router.routeTask({
			instruction: "Refactor src/foo.ts",
			role: "worker",
			agentDir: badDir,
			routing: DEFAULT_MODEL_ROUTING,
			modelsStore,
		});
		assert.equal(res.mode, "static_fallback");
		assert.equal(res.decision, "direct");
		assert.equal(res.selected, "openai-codex/gpt-6.2-sol:medium");

		// Tampered router-arms.json against router-config.json contentHashes must fail closed!
		const tamperDir = join(root, "tamper-agent");
		mkdirSync(tamperDir, { recursive: true });
		for (const fn of ["router-core.wasm", "router-encoder.json", "router-arms.json", "router-config.json"]) {
			cpSync(resolve(repoRoot, "agent", fn), join(tamperDir, fn));
		}
		assert.equal(router.loadRouterArtifacts(tamperDir).ok, true, "untampered pack must pass SHA-256 verification");
		const armsRaw = readFileSync(join(tamperDir, "router-arms.json"), "utf8");
		writeFileSync(join(tamperDir, "router-arms.json"), armsRaw + "\n");
		const tamperLoaded = router.loadRouterArtifacts(tamperDir);
		assert.equal(tamperLoaded.ok, false, "tampered router-arms.json must fail SHA-256 check");
		assert.match(tamperLoaded.reason, /armsSha256 SHA-256 mismatch/);
		const tamperRes = router.routeTask({
			instruction: "Refactor src/foo.ts",
			role: "worker",
			agentDir: tamperDir,
			routing: DEFAULT_MODEL_ROUTING,
			modelsStore,
		});
		assert.equal(tamperRes.mode, "static_fallback", "tampered pack must fail closed to static_fallback");

		// Missing contentHashes or missing router-config.json on a public pack must ALSO fail closed!
		writeFileSync(join(tamperDir, "router-arms.json"), armsRaw);
		const cfgNoHashes = JSON.parse(readFileSync(join(tamperDir, "router-config.json"), "utf8"));
		delete cfgNoHashes.contentHashes;
		writeFileSync(join(tamperDir, "router-config.json"), JSON.stringify(cfgNoHashes));
		const noHashLoaded = router.loadRouterArtifacts(tamperDir);
		assert.equal(noHashLoaded.ok, false, "stripped contentHashes must fail closed");
		assert.match(noHashLoaded.reason, /missing contentHashes/);
		rmSync(join(tamperDir, "router-config.json"));
		const noCfgLoaded = router.loadRouterArtifacts(tamperDir);
		assert.equal(noCfgLoaded.ok, false, "missing router-config.json on public pack must fail closed");
		assert.match(noCfgLoaded.reason, /missing router-config\.json/);
	}

	// ── 5. Channel-4 recon_then_reroute vs skipReconCheck ────────────────────
	{
		const resRecon = router.routeTask({
			instruction: "Redesign the overall architecture and decide the best strategy to improve the codebase",
			role: "worker",
			agentDir,
			routing: DEFAULT_MODEL_ROUTING,
			modelsStore,
		});
		assert.equal(resRecon.mode, "wasm_irt");
		assert.equal(resRecon.decision, "recon_then_reroute");
		assert.ok(resRecon.safestFallback);

		const resSkipNoVerify = router.routeTask({
			instruction: "Redesign the overall architecture and decide the best strategy to improve the codebase",
			role: "worker",
			skipReconCheck: true,
			agentDir,
			routing: DEFAULT_MODEL_ROUTING,
			modelsStore: { "unknown-lab": modelsStore["unknown-lab"] },
		});
		assert.equal(resSkipNoVerify.decision, "abstain_or_split", "uncalibrated high-stakes redesign must abstain on safety floors");

		const resSkipVerified = router.routeTask({
			instruction: "Redesign the overall architecture and decide the best strategy to improve the codebase",
			role: "worker",
			verifyCmd: "npm test",
			skipReconCheck: true,
			agentDir,
			routing: DEFAULT_MODEL_ROUTING,
			modelsStore,
		});
		assert.equal(resSkipVerified.decision, "cascade", "with verifyCmd attached, cheaper Stage-1 -> Stage-2 cascade should beat direct expensive arm");
		assert.equal(resSkipVerified.cascade.stage2, "openai-codex/gpt-6.2-sol:medium");
	}

	// ── 6. Privacy boundary + unverified quarantine + online Laplace update ──
	{
		const secretPrompt = "TOP_SECRET_CLIENT_ACME_987654 fix bug in src/billing.ts";
		const routeRes = router.routeTask({
			instruction: secretPrompt,
			role: "worker",
			verifyCmd: "npm test",
			agentDir,
			routing: DEFAULT_MODEL_ROUTING,
			modelsStore,
		});
		assert.equal(routeRes.mode, "wasm_irt");

		// Unverified done must NOT touch router-arms.local.json
		const unv = router.recordOutcomeAndUpdate({
			runId: "run-unv-1",
			agentId: "sub-1",
			armKey: "openai-codex/gpt-6.2-sol:medium",
			routeResult: routeRes,
			outcomeKind: "unverified_done",
			verified: false,
			costUsd: 0.12,
			wallMs: 9000,
			agentDir,
			fleetHome: fleetDir,
		});
		assert.equal(unv.updated, false);
		assert.equal(existsSync(join(agentDir, "router-arms.local.json")), false);

		// Verified clean_pass MUST update router-arms.local.json
		const ver = router.recordOutcomeAndUpdate({
			runId: "run-ver-2",
			agentId: "sub-1",
			armKey: "openai-codex/gpt-6.2-sol:medium",
			routeResult: routeRes,
			outcomeKind: "clean_pass",
			verified: true,
			costUsd: 0.14,
			wallMs: 11000,
			agentDir,
			fleetHome: fleetDir,
		});
		assert.equal(ver.updated, true);
		assert.equal(existsSync(join(agentDir, "router-arms.local.json")), true);

		// Assert privacy invariant on ledger: ZERO secret prompt text, ZERO brief_hash field
		const ledgerText = readFileSync(join(fleetDir, "router-ledger.jsonl"), "utf8");
		assert.equal(ledgerText.includes("TOP_SECRET"), false, "ledger must never contain prompt text");
		assert.equal(ledgerText.includes("ACME"), false, "ledger must never contain client names");
		assert.equal(ledgerText.includes("billing.ts"), false, "ledger must never contain file paths");
		assert.equal(ledgerText.includes("brief_hash"), false, "ledger must never store brief hashes");
	}

	// ── 7. Unknown-lab dark-horse promotion vs overpriced lemon rejection ────
	{
		const wasm = router.loadWasmCore(agentDir);
		const prior = enc.neutralPrior;
		const probeTexts = [
			"Fix unsafe raw pointer aliasing bug in src/mem.rs",
			"Fix deadlock in mutex worker pool in src/pool.rs",
			"Fix off-by-one parsing bug in src/parse.ts",
			"Implement LRU cache eviction in src/cache.py",
			"Fix async cancellation race in src/net.ts",
			"Add streaming parser validation in src/json.c",
			"Fix lock-free ring buffer wraparound in src/ring.zig",
			"Fix permission escape check in src/auth.ts",
			"Optimize DP solver memory bound in src/dp.py",
			"Fix unicode boundary split in src/utf8.rs",
		];
		const encodedProbes = probeTexts.map((txt) => {
			const f = extractRouterFeatures({ instruction: txt, role: "worker", verifyCmd: "test" });
			return router.encodeTaskWasm(wasm, enc, f.structured, f.briefText);
		});

		const dhObs = encodedProbes.concat(encodedProbes).map((p) => ({ phi: p.phi, difficulty: p.difficulty, y: 1.0 }));
		const lemonObs = encodedProbes.map((p) => ({ phi: p.phi, difficulty: p.difficulty, y: 0.0 }));
		const dhFit = router.fitArmMapWasm(wasm, dhObs, prior.cleanMean, prior.cleanCovUpper);
		const lemonFit = router.fitArmMapWasm(wasm, lemonObs, prior.cleanMean, prior.cleanCovUpper);
		assert.ok(dhFit.mean[0] > 2.2, `dark-horse alpha should rise sharply, got ${dhFit.mean[0]}`);
		assert.ok(lemonFit.mean[0] < -1.0, `lemon alpha should drop sharply, got ${lemonFit.mean[0]}`);

		const localPath = join(agentDir, "router-arms.local.json");
		const localDoc = JSON.parse(readFileSync(localPath, "utf8"));
		localDoc.arms["unknown-lab/dark-horse-v1:medium"] = {
			provider: "unknown-lab",
			model: "dark-horse-v1",
			thinking: "medium",
			source: "calibrated",
			verifiedCount: 20,
			cleanMean: dhFit.mean,
			cleanCovUpper: dhFit.covUpper,
			silentMean: [-1.5, ...new Array(8).fill(0)],
			silentCovUpper: diagUpper([0.15, ...new Array(8).fill(0.05)]),
		};
		localDoc.arms["unknown-lab/lemon-pro:medium"] = {
			provider: "unknown-lab",
			model: "lemon-pro",
			thinking: "medium",
			source: "calibrated",
			verifiedCount: 10,
			cleanMean: lemonFit.mean,
			cleanCovUpper: lemonFit.covUpper,
			silentMean: [1.2, ...new Array(8).fill(0)],
			silentCovUpper: diagUpper([0.15, ...new Array(8).fill(0.05)]),
		};
		router.writeJsonAtomic(localPath, localDoc);

		const res = router.routeTask({
			instruction: "Fix parsing bug in src/parser.ts",
			role: "worker",
			verifyCmd: "npm test",
			agentDir,
			routing: DEFAULT_MODEL_ROUTING,
			modelsStore,
		});
		assert.ok(
			res.decision === "direct" || res.decision === "cascade",
			`expected direct or verified cascade with dark-horse Stage 1, got ${res.decision} (${res.reason})`,
		);
		assert.ok(
			res.selected.startsWith("unknown-lab/dark-horse-v1:"),
			`cheap verified dark-horse must win over expensive incumbent (got ${res.selected})`,
		);
		const lemonCand = res.candidates.find((c) => c.arm.key === "unknown-lab/lemon-pro:medium");
		assert.equal(lemonCand.eligible, false, "overpriced lemon must be vetoed");
	}

	// ── 8. End-to-end CLI: route, run --model auto, cascade, calibrate ───────
	{
		for (const name of [
			"pi-wrapper.cjs",
			"pi-wrapper-policy.cjs",
			"pi-subagent.cjs",
			"pi-subagent-policy.cjs",
			"pi-router.cjs",
			"pi-router-policy.cjs",
			"pi-router-features.cjs",
			"pi",
		]) {
			cpSync(resolve(repoRoot, "bin", name), join(binDir, name));
		}
		if (process.platform !== "win32") chmodSync(join(binDir, "pi"), 0o755);
		writeFileSync(join(binDir, "anthropic-prompt.ts"), "export {};\n");

		const realShim = join(realDir, process.platform === "win32" ? "pi.cmd" : "pi");
		writeFileSync(realShim, process.platform === "win32" ? "@exit /b 99\r\n" : "#!/bin/sh\nexit 99\n");
		if (process.platform !== "win32") chmodSync(realShim, 0o755);
		writeFileSync(
			join(realDir, "pi-launcher.js"),
			[
				"const fs = require('node:fs');",
				"const args = process.argv.slice(2);",
				"if (args[0] === 'auth' && args[1] === 'check') {",
				"  const pIdx = args.indexOf('--provider');",
				"  const provider = pIdx >= 0 ? args[pIdx + 1] : '';",
				"  if (process.env.TEST_FAIL_AUTH_PROVIDER && provider === process.env.TEST_FAIL_AUTH_PROVIDER) {",
				"    process.stdout.write(JSON.stringify({ status: 'not_ready', provider, reason: 'token_expired' }) + '\\n');",
				"    process.exit(1);",
				"  }",
				"  process.stdout.write(JSON.stringify({ status: 'ready', provider, authType: 'oauth' }) + '\\n');",
				"  process.exit(0);",
				"}",
				"if (args.some((a) => a.includes('AUTH_FAIL_MIDRUN'))) {",
				"  process.stdout.write(JSON.stringify({",
				"    type: 'message_end',",
				"    message: { role: 'assistant', stopReason: 'error', errorMessage: 'HTTP 401 Unauthorized: OAuth token expired', usage: { cost: { total: 0 } }, content: [] }",
				"  }) + '\\n');",
				"  process.exit(1);",
				"}",
				"const pIdxRun = args.indexOf('--provider');",
				"const runProvider = pIdxRun >= 0 ? args[pIdxRun + 1] : '';",
				"if (args.some((a) => a.includes('POLICY_REFUSE_UNKNOWN_LAB')) && runProvider === 'unknown-lab') {",
				"  process.stdout.write(JSON.stringify({",
				"    type: 'message_end',",
				"    message: { role: 'assistant', stopReason: 'error', errorMessage: 'Codex error: This content was flagged for possible cybersecurity risk.', usage: { cost: { total: 0.01 } }, content: [] }",
				"  }) + '\\n');",
				"  process.exit(1);",
				"}",
				"if (args.some((a) => a.includes('LOOP_MAX_TURNS'))) {",
				"  let n = 0;",
				"  const tick = () => {",
				"    n += 1;",
				"    process.stdout.write(JSON.stringify({",
				"      type: 'message_end',",
				"      message: { role: 'assistant', stopReason: 'toolUse', usage: { cost: { total: 0.002 } }, content: [] }",
				"    }) + '\\n');",
				"    if (n < 10) setTimeout(tick, 40);",
				"  };",
				"  tick();",
				"  setTimeout(() => {}, 15000);",
				"  return;",
				"}",
				"if (args.some((a) => a.includes('LOOP_BUDGET'))) {",
				"  let n = 0;",
				"  const tick = () => {",
				"    n += 1;",
				"    process.stdout.write(JSON.stringify({",
				"      type: 'message_end',",
				"      message: { role: 'assistant', stopReason: 'toolUse', usage: { cost: { total: 0.01 } }, content: [] }",
				"    }) + '\\n');",
				"    if (n < 10) setTimeout(tick, 40);",
				"  };",
				"  tick();",
				"  setTimeout(() => {}, 15000);",
				"  return;",
				"}",
				"if (args.some((a) => a.includes('LOOP_ERROR_STREAK'))) {",
				"  let n = 0;",
				"  const tick = () => {",
				"    n += 1;",
				"    process.stdout.write(JSON.stringify({ type: 'tool_execution_end', toolName: 'bash', isError: true }) + '\\n');",
				"    if (n < 10) setTimeout(tick, 40);",
				"  };",
				"  tick();",
				"  setTimeout(() => {}, 15000);",
				"  return;",
				"}",
				"const mIdx = args.indexOf('--model');",
				"const model = mIdx >= 0 ? args[mIdx + 1] : 'unknown';",
				"if (args.some((a) => a.includes('CASCADE_VERIFY_TEST'))) {",
				"  fs.writeFileSync('stage_result.txt', model === 'tiny-fast' ? 'BUGGY' : 'FIXED');",
				"}",
				"const msg = JSON.stringify({ model, argv: args });",
				"process.stdout.write(JSON.stringify({",
				"  type: 'message_end',",
				"  message: { role: 'assistant', stopReason: 'stop', usage: { cost: { total: 0.01 } }, content: [{ type: 'text', text: msg }] }",
				"}) + '\\n');",
			].join("\n"),
		);

		const wrapper = join(binDir, "pi-wrapper.cjs");
		const env = {
			...process.env,
			PATH: realDir + delimiter + (process.env.PATH ?? ""),
			PI_CODING_AGENT_DIR: agentDir,
			PI_FLEET_HOME: fleetDir,
			PI_ROUTING_BENCHMARKS_DIR: resolve(repoRoot, "benchmarks", "routing"),
			PI_NO_SPOOF: "1",
		};
		delete env.PI_REAL;

		// 8a. `pi subagent route --explain` & `--json`
		const rExplain = spawnSync(
			process.execPath,
			[wrapper, "subagent", "route", "--role", "worker", "--verify-cmd", "npm test", "--explain", "Fix src/parser.ts"],
			{ encoding: "utf8", env, windowsHide: true },
		);
		assert.equal(rExplain.status, 0, rExplain.stderr);
		assert.match(rExplain.stdout, /Decision:\s+(direct|cascade)/);
		assert.match(rExplain.stdout, /dark-horse-v1:/);

		// 8b. `pi subagent run --model auto` exits 3 on recon_then_reroute without --fallback-on-abstain
		const rRecon = spawnSync(
			process.execPath,
			[wrapper, "subagent", "run", "--model", "auto", "--role", "worker", "--json", "Redesign the whole architecture strategy"],
			{ encoding: "utf8", env, windowsHide: true },
		);
		assert.equal(rRecon.status, 3, `expected exit 3 on recon_then_reroute, got ${rRecon.status}`);
		assert.equal(JSON.parse(rRecon.stdout).status, "recon_then_reroute");

		// 8c. `pi subagent run --model auto --fallback-on-abstain` executes safest fallback
		const rFb = spawnSync(
			process.execPath,
			[
				wrapper, "subagent", "run", "--model", "auto", "--role", "worker",
				"--fallback-on-abstain", "--json", "Redesign the whole architecture strategy",
			],
			{ encoding: "utf8", env, windowsHide: true },
		);
		assert.equal(rFb.status, 0, rFb.stderr);
		const fbOut = JSON.parse(rFb.stdout);
		assert.equal(fbOut.status, "done");
		assert.equal(fbOut.model, "gpt-6.2-sol", "safest fallback must pick highest-LCB arm");

		// 8d. `pi subagent calibrate` runs bounded CAT probes against real benchmarks/routing/,
		//     persists raw probe rows, and `calibrate --refit` rebuilds local arms after an encoderId bump ($0)
		const rCal = spawnSync(
			process.execPath,
			[wrapper, "subagent", "calibrate", "mock-lab/probe-model", "--efforts", "low", "--max-probes", "2", "--json"],
			{ encoding: "utf8", env, windowsHide: true },
		);
		assert.equal(rCal.status, 0, rCal.stderr);
		const calOut = JSON.parse(rCal.stdout);
		assert.equal(calOut.status, "calibrated");
		assert.equal(calOut.arms["mock-lab/probe-model:low"].probes, 2);
		const savedLocal = JSON.parse(readFileSync(join(agentDir, "router-arms.local.json"), "utf8"));
		assert.ok(savedLocal.arms["mock-lab/probe-model:low"], "calibrated arm must be persisted locally");
		const savedProbes = router.readCalibrationProbes(fleetDir);
		assert.equal(savedProbes.length, 2, "raw calibration probe outcomes must be persisted for future --refit");

		// Bump encoderId -> local arms become stale -> `calibrate --refit` rebuilds them in ms for $0
		const savedLocalRaw = readFileSync(join(agentDir, "router-arms.local.json"), "utf8");
		const bumpedEnc = { ...enc, encoderId: "test-encoder-v2" };
		writeFileSync(join(agentDir, "router-encoder.json"), JSON.stringify(bumpedEnc, null, 2));
		const rRefit = spawnSync(
			process.execPath,
			[wrapper, "subagent", "calibrate", "--refit", "--json"],
			{ encoding: "utf8", env, windowsHide: true },
		);
		assert.equal(rRefit.status, 0, rRefit.stderr);
		const refitOut = JSON.parse(rRefit.stdout);
		assert.equal(refitOut.status, "refitted");
		assert.equal(refitOut.encoder_id, "test-encoder-v2");
		assert.equal(refitOut.arms_refitted, 1);
		const refittedLocal = JSON.parse(readFileSync(join(agentDir, "router-arms.local.json"), "utf8"));
		assert.equal(refittedLocal.encoderId, "test-encoder-v2");
		assert.ok(refittedLocal.arms["mock-lab/probe-model:low"]);
		// Restore original encoder + local arms for subsequent subtests
		writeFileSync(join(agentDir, "router-encoder.json"), JSON.stringify(enc, null, 2));
		writeFileSync(join(agentDir, "router-arms.local.json"), savedLocalRaw, "utf8");

		// 8d-ii. Provider alias lookup (openai-codex/* -> openai/*) + explicit `-t low` routing + RE_SECURITY precision
		const aliasArmsMap = {
			"openai/gpt-6.1-sol:high": {
				source: "public_benchmark",
				verifiedCount: 202,
				cleanMean: [1.5, ...new Array(16).fill(0)],
				cleanCovUpper: diagUpper([0.04, ...new Array(16).fill(0.01)]),
				silentMean: [0.2, ...new Array(8).fill(0)],
				silentCovUpper: diagUpper([0.15, ...new Array(8).fill(0.03)]),
			},
		};
		const aliasPost = router.resolveArmPosterior("openai-codex/gpt-6.1-sol:high", "openai-codex", "gpt-6.1-sol", "high", aliasArmsMap, enc);
		assert.equal(aliasPost.source, "alias:openai");
		assert.equal(aliasPost.cleanMean[0], 1.5);
		const secFalsePos = extractRouterFeatures({ instruction: "Audit unit tests for lexer token escape handling", role: "worker", hasWorktree: true });
		assert.equal(secFalsePos.taskContext.securitySignal, false, "routine audit/token/escape words must not trigger high_stakes securitySignal");
		const secTruePos = extractRouterFeatures({ instruction: "Fix OAuth JWT credential verification and sandbox escape vulnerability", role: "worker", hasWorktree: true });
		assert.equal(secTruePos.taskContext.securitySignal, true);
		const routeLow = router.routeTask({
			instruction: "Fix parser in src/parser.ts",
			role: "worker",
			thinking: "low",
			verifyCmd: "npm test",
			agentDir,
			fleetHome: fleetDir,
			routing: DEFAULT_MODEL_ROUTING,
			modelsStore,
		});
		assert.ok(
			(routeLow.selected || routeLow.safestFallback || "").endsWith(":low"),
			`expected :low arm when thinking="low" requested, got selected=${routeLow.selected} fallback=${routeLow.safestFallback}`,
		);

		// 8e. Verified two-stage cascade: cheap Stage-1 fails --verify-cmd -> automatic escalation to Stage-2!
		const cascAgentDir = join(root, "cascade-agent");
		const cascWorkDir = join(root, "cascade-work");
		mkdirSync(join(cascAgentDir, "extensions"), { recursive: true });
		mkdirSync(join(cascAgentDir, "roles"), { recursive: true });
		mkdirSync(cascWorkDir, { recursive: true });
		cpSync(wasmPath, join(cascAgentDir, "router-core.wasm"));
		writeFileSync(join(cascAgentDir, "router-encoder.json"), JSON.stringify(enc, null, 2));
		writeFileSync(
			join(cascAgentDir, "router-arms.json"),
			JSON.stringify({
				schemaVersion: 1,
				encoderId: enc.encoderId,
				arms: {
					"cheap-lab/tiny-fast:low": {
						provider: "cheap-lab",
						model: "tiny-fast",
						thinking: "low",
						source: "calibrated",
						verifiedCount: 25,
						// Direct pCleanLcb below routine floor (~0.70) yet pCleanPred ~0.62 -> triggers verified cascade!
						cleanMean: [0.7, ...new Array(16).fill(0)],
						cleanCovUpper: diagUpper([0.12, ...new Array(16).fill(0.03)]),
						silentMean: [-0.8, ...new Array(8).fill(0)],
						silentCovUpper: diagUpper([0.12, ...new Array(8).fill(0.05)]),
					},
					"openai-codex/gpt-6.2-sol:medium": {
						provider: "openai-codex",
						model: "gpt-6.2-sol",
						thinking: "medium",
						source: "calibrated",
						verifiedCount: 40,
						cleanMean: [2.6, ...new Array(16).fill(0)],
						cleanCovUpper: diagUpper([0.08, ...new Array(16).fill(0.03)]),
						silentMean: [-1.5, ...new Array(8).fill(0)],
						silentCovUpper: diagUpper([0.12, ...new Array(8).fill(0.05)]),
					},
				},
			}),
		);
		cpSync(resolve(repoRoot, "agent", "model-routing.json"), join(cascAgentDir, "model-routing.json"));
		cpSync(resolve(repoRoot, "agent", "roles", "worker.json"), join(cascAgentDir, "roles", "worker.json"));
		writeFileSync(join(cascAgentDir, "extensions", "guardian.ts"), "export default function() {}\n");
		writeFileSync(
			join(cascAgentDir, "models-store.json"),
			JSON.stringify({
				"cheap-lab": {
					models: [{ id: "tiny-fast", reasoning: true, contextWindow: 200_000, cost: { input: 0.05, output: 0.2, cacheRead: 0.005 } }],
				},
				"openai-codex": {
					models: [{ id: "gpt-6.2-sol", reasoning: true, contextWindow: 500_000, cost: { input: 20.0, output: 80.0, cacheRead: 2.0 } }],
				},
			}),
		);
		const verifyScript = join(cascWorkDir, "check.cjs");
		writeFileSync(
			verifyScript,
			"const fs=require('node:fs'); process.exit(fs.existsSync('stage_result.txt') && fs.readFileSync('stage_result.txt','utf8')==='FIXED' ? 0 : 1);\n",
		);
		const rCasc = spawnSync(
			process.execPath,
			[
				wrapper, "subagent", "run",
				"--model", "auto",
				"--role", "worker",
				"--cwd", cascWorkDir,
				"--verify-cmd", `"${process.execPath}" "${verifyScript}"`,
				"--json",
				"CASCADE_VERIFY_TEST fix src/app.js",
			],
			{ encoding: "utf8", env: { ...env, PI_CODING_AGENT_DIR: cascAgentDir }, windowsHide: true },
		);
		assert.equal(rCasc.status, 0, rCasc.stderr);
		const cascOut = JSON.parse(rCasc.stdout);
		assert.equal(cascOut.status, "done");
		assert.equal(cascOut.route_decision, "cascade");
		assert.equal(cascOut.cascade_trace.length, 2);
		assert.equal(cascOut.cascade_trace[0].outcome, "silent_flaw");
		assert.equal(cascOut.cascade_trace[1].outcome, "clean_pass");
		assert.equal(cascOut.model, "gpt-6.2-sol");

		// 8f. Auth preflight auto-failover: winning provider reports not_ready -> reroutes cleanly to healthy provider
		{
			const authFleet = join(root, "fleet-auth-failover");
			const rFailover = spawnSync(
				process.execPath,
				[
					wrapper, "subagent", "run",
					"--model", "auto",
					"--role", "worker",
					"--verify-cmd", `"${process.execPath}" -e "process.exit(0)"`,
					"--json",
					"Fix parsing bug in src/parser.ts",
				],
				{
					encoding: "utf8",
					env: { ...env, PI_FLEET_HOME: authFleet, TEST_FAIL_AUTH_PROVIDER: "unknown-lab" },
					windowsHide: true,
				},
			);
			assert.equal(rFailover.status, 0, rFailover.stderr);
			const fo = JSON.parse(rFailover.stdout);
			assert.equal(fo.status, "done");
			assert.notEqual(fo.provider, "unknown-lab", "must fail over away from unauthenticated unknown-lab");
			const health = JSON.parse(readFileSync(join(authFleet, "provider-health.json"), "utf8"));
			assert.equal(health.providers["unknown-lab"].status, "not_ready");
		}

		// 8g. `pi subagent calibrate` fails fast with exit 4 before probe 1 when provider auth is not_ready
		{
			const calFleet = join(root, "fleet-cal-auth");
			const beforeLocal = readFileSync(join(agentDir, "router-arms.local.json"), "utf8");
			const rCalAuth = spawnSync(
				process.execPath,
				[wrapper, "subagent", "calibrate", "stale-lab/model-x", "--efforts", "low", "--max-probes", "4", "--json"],
				{
					encoding: "utf8",
					env: { ...env, PI_FLEET_HOME: calFleet, TEST_FAIL_AUTH_PROVIDER: "stale-lab" },
					windowsHide: true,
				},
			);
			assert.equal(rCalAuth.status, 4, `expected exit 4 on stale auth, got ${rCalAuth.status} (${rCalAuth.stderr})`);
			assert.equal(JSON.parse(rCalAuth.stdout).status, "auth_error");
			assert.equal(readFileSync(join(agentDir, "router-arms.local.json"), "utf8"), beforeLocal);
		}

		// 8h. Mid-run 401 auth error trips provider circuit breaker AND quarantines Bayesian posterior (verified=false)
		{
			const midFleet = join(root, "fleet-mid-auth");
			const beforeLocal = readFileSync(join(agentDir, "router-arms.local.json"), "utf8");
			const rMid = spawnSync(
				process.execPath,
				[
					wrapper, "subagent", "run",
					"--model", "auto",
					"--provider", "openai-codex",
					"--role", "worker",
					"--verify-cmd", `"${process.execPath}" -e "process.exit(0)"`,
					"--json",
					"AUTH_FAIL_MIDRUN fix src/parser.ts",
				],
				{ encoding: "utf8", env: { ...env, PI_FLEET_HOME: midFleet }, windowsHide: true },
			);
			assert.equal(rMid.status, 4, `expected exit 4 on mid-run auth_error, got ${rMid.status}`);
			const midOut = JSON.parse(rMid.stdout);
			assert.equal(midOut.status, "auth_error");
			const health = JSON.parse(readFileSync(join(midFleet, "provider-health.json"), "utf8"));
			assert.equal(health.providers["openai-codex"].status, "auth_failed");
			assert.equal(
				readFileSync(join(agentDir, "router-arms.local.json"), "utf8"),
				beforeLocal,
				"auth_error must NEVER mutate Bayesian quality posteriors",
			);
		}

		// 8i. Live runaway kill switches: --max-turns, --budget-usd, --max-error-streak
		{
			const runFleet = join(root, "fleet-runaway");
			const t0 = Date.now();
			const rTurns = spawnSync(
				process.execPath,
				[wrapper, "subagent", "run", "--model", "gpt-6.2-sol", "--max-turns", "2", "--json", "LOOP_MAX_TURNS"],
				{ encoding: "utf8", env: { ...env, PI_FLEET_HOME: runFleet }, windowsHide: true },
			);
			assert.equal(rTurns.status, 1, rTurns.stderr);
			assert.ok(Date.now() - t0 < 8_000, "turn_limit must terminate quickly");
			assert.equal(JSON.parse(rTurns.stdout).status, "turn_limit");

			const t1 = Date.now();
			const rBudget = spawnSync(
				process.execPath,
				[wrapper, "subagent", "run", "--model", "gpt-6.2-sol", "--budget-usd", "0.015", "--json", "LOOP_BUDGET"],
				{ encoding: "utf8", env: { ...env, PI_FLEET_HOME: runFleet }, windowsHide: true },
			);
			assert.equal(rBudget.status, 1, rBudget.stderr);
			assert.ok(Date.now() - t1 < 8_000, "budget_exceeded must terminate quickly");
			assert.equal(JSON.parse(rBudget.stdout).status, "budget_exceeded");

			const t2 = Date.now();
			const rStreak = spawnSync(
				process.execPath,
				[wrapper, "subagent", "run", "--model", "gpt-6.2-sol", "--max-error-streak", "2", "--json", "LOOP_ERROR_STREAK"],
				{ encoding: "utf8", env: { ...env, PI_FLEET_HOME: runFleet }, windowsHide: true },
			);
			assert.equal(rStreak.status, 1, rStreak.stderr);
			assert.ok(Date.now() - t2 < 8_000, "stalled error streak must terminate quickly");
			assert.equal(JSON.parse(rStreak.stdout).status, "stalled");
		}

		// 8j. Passive online calibration on explicit verified runs + symmetric unverified quarantine + CUSUM drift re-calibration
		{
			const passFleet = join(root, "fleet-passive-cal");
			const rPass = spawnSync(
				process.execPath,
				[
					wrapper, "subagent", "run",
					"--model", "unknown-lab/passive-star:medium",
					"--role", "worker",
					"--verify-cmd", `"${process.execPath}" -e "process.exit(0)"`,
					"--json",
					"Fix off-by-one parsing bug in src/parser.ts",
				],
				{ encoding: "utf8", env: { ...env, PI_FLEET_HOME: passFleet }, windowsHide: true },
			);
			assert.equal(rPass.status, 0, rPass.stderr);
			const localAfterPassive = JSON.parse(readFileSync(join(agentDir, "router-arms.local.json"), "utf8"));
			const passiveArm = localAfterPassive.arms["unknown-lab/passive-star:medium"];
			assert.ok(passiveArm, "explicit verified run must passively create/update local arm posterior");
			assert.equal(passiveArm.verifiedCount, 1);
			assert.equal(passiveArm.source, "online");
			const passLedger = readFileSync(join(passFleet, "router-ledger.jsonl"), "utf8");
			assert.match(passLedger, /"decision":"explicit"/);
			assert.equal(passLedger.includes("parser.ts"), false);

			// Unverified failure (no --verify-cmd) must NOT mutate router-arms.local.json (no failure-only selection bias)
			const beforeUnvFail = readFileSync(join(agentDir, "router-arms.local.json"), "utf8");
			const rUnvFail = spawnSync(
				process.execPath,
				[
					wrapper, "subagent", "run",
					"--model", "openai-codex/gpt-6.2-sol:medium",
					"--role", "worker",
					"--max-turns", "1",
					"--json",
					"LOOP_MAX_TURNS",
				],
				{ encoding: "utf8", env: { ...env, PI_FLEET_HOME: passFleet }, windowsHide: true },
			);
			assert.equal(rUnvFail.status, 1, rUnvFail.stderr);
			assert.equal(
				readFileSync(join(agentDir, "router-arms.local.json"), "utf8"),
				beforeUnvFail,
				"unverified failure must be quarantined symmetrically so quality posteriors are not biased",
			);

			// CUSUM drift re-calibration: unexpected verified failures on a confident arm trigger covariance inflation & re-adaptation
			const driftCtx = router.buildPassiveRouteContext({
				instruction: "Fix off-by-one parsing bug in src/parser.ts",
				role: "worker",
				verifyCmd: "npm test",
				agentDir,
			});
			assert.ok(driftCtx && driftCtx.mode === "wasm_irt");
			const beforeAlpha = JSON.parse(readFileSync(join(agentDir, "router-arms.local.json"), "utf8"))
				.arms["openai-codex/gpt-6.2-sol:medium"].cleanMean[0];
			let triggeredDrift = false;
			for (let k = 0; k < 6; k++) {
				const u = router.recordOutcomeAndUpdate({
					runId: `drift-${k}`,
					agentId: "sub-1",
					armKey: "openai-codex/gpt-6.2-sol:medium",
					routeResult: driftCtx,
					outcomeKind: "silent_flaw",
					verified: true,
					costUsd: 0.05,
					wallMs: 5000,
					agentDir,
					fleetHome: passFleet,
				});
				if (u.driftReason === "cusum_drift") triggeredDrift = true;
			}
			const afterAlpha = JSON.parse(readFileSync(join(agentDir, "router-arms.local.json"), "utf8"))
				.arms["openai-codex/gpt-6.2-sol:medium"].cleanMean[0];
			assert.equal(triggeredDrift, true, "unexpected verified failures must trigger CUSUM drift covariance inflation");
			assert.ok(afterAlpha < beforeAlpha - 0.5, `expected alpha to drop sharply on drift (${beforeAlpha} -> ${afterAlpha})`);
		}

		// 8k. Default `--model auto` (when --model omitted) + automatic cross-provider failover on `policy_refusal`
		{
			const polFleet = join(root, "fleet-policy-failover");
			const beforeDhCount = JSON.parse(readFileSync(join(agentDir, "router-arms.local.json"), "utf8"))
				.arms["unknown-lab/dark-horse-v1:medium"].verifiedCount;
			const rPol = spawnSync(
				process.execPath,
				[
					wrapper, "subagent", "run",
					"--role", "worker",
					"--verify-cmd", `"${process.execPath}" -e "process.exit(0)"`,
					"--json",
					"POLICY_REFUSE_UNKNOWN_LAB fix src/parser.ts",
				],
				{ encoding: "utf8", env: { ...env, PI_FLEET_HOME: polFleet }, windowsHide: true },
			);
			assert.equal(rPol.status, 0, rPol.stderr);
			const polOut = JSON.parse(rPol.stdout);
			assert.equal(polOut.status, "done");
			assert.notEqual(polOut.provider, "unknown-lab", "must auto-failover away from refusing provider");
			assert.equal(polOut.cascade_trace.length, 2);
			assert.equal(polOut.cascade_trace[0].status, "policy_refusal");
			assert.equal(polOut.cascade_trace[1].status, "done");
			const healthAfter = JSON.parse(readFileSync(join(polFleet, "provider-health.json"), "utf8"));
			assert.equal(healthAfter.providers["unknown-lab"].status, "ready", "policy_refusal must NOT poison global provider-health");
			const afterDhCount = JSON.parse(readFileSync(join(agentDir, "router-arms.local.json"), "utf8"))
				.arms["unknown-lab/dark-horse-v1:medium"].verifiedCount;
			assert.equal(afterDhCount, beforeDhCount, "policy_refusal must be quarantined from quality posteriors");

			// 8l. Verify enriched counterfactual & calibration ledger fields + scripts/router-report.mjs SVG export
			const polLedgerPath = join(polFleet, "router-ledger.jsonl");
			const polRows = readFileSync(polLedgerPath, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
			assert.equal(polRows.length, 2);
			assert.equal(polRows[0].stage, 1);
			assert.equal(polRows[1].stage, "failover");
			assert.equal(typeof polRows[0].pred_p_clean, "number");
			assert.equal(typeof polRows[0].baseline_est_cost_usd, "number");
			assert.ok(polRows[0].baseline_arm, "baseline_arm must be logged for counterfactual comparison");

			const reportOutDir = join(root, "report-svgs");
			const rRep = spawnSync(
				process.execPath,
				[resolve(repoRoot, "scripts", "router-report.mjs"), "--input", polLedgerPath, "--out-dir", reportOutDir, "--json"],
				{ encoding: "utf8", windowsHide: true },
			);
			assert.equal(rRep.status, 0, rRep.stderr);
			const repJson = JSON.parse(rRep.stdout);
			assert.equal(repJson.totalRuns, 2);
			assert.equal(repJson.failovers, 1);
			assert.equal(repJson.matchedBaselineRows, 2);
			for (const f of ["live-summary.json", "live-cost-comparison.svg", "live-calibration.svg", "live-outcomes.svg"]) {
				assert.equal(existsSync(join(reportOutDir, f)), true, `missing report output ${f}`);
			}
			assert.match(readFileSync(join(reportOutDir, "live-cost-comparison.svg"), "utf8"), /^<svg /);
		}
	}

	console.log("✓ pi router runtime (WASM parity, 4-channel digest, privacy boundary, dark-horse/lemon, auth + policy_refusal failover, default auto, runaway kill switches, passive calibration + CUSUM drift, counterfactual ledger + report SVGs, CLI route/auto/calibrate) passed");
} finally {
	rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
