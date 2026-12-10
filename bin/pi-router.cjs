"use strict";

// Thin runtime shell for the universal Zig/WASM Bayesian IRT router.
//   - Loads portable `agent/router-core.wasm` (zero WASI/host imports)
//   - Loads & validates `agent/router-encoder.json` + `agent/router-arms.json`
//     + local-only `~/.pi/agent/router-arms.local.json`
//   - Fails closed to static `agent/model-routing.json` if any artifact or WASM load fails
//   - Never writes prompts, file contents, or brief hashes to `router-ledger.jsonl`

const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} = require("node:fs");
const { randomBytes } = require("node:crypto");
const { homedir } = require("node:os");
const { dirname, join, resolve } = require("node:path");
const { extractRouterFeatures } = require("./pi-router-features.cjs");
const {
	AUTH_FAILED_TTL_MS,
	AUTH_READY_TTL_MS,
	isAuthErrorText,
	isProviderHealthFresh,
	parseAuthCheckJson,
} = require("./pi-subagent-policy.cjs");
const {
	classifyTaskRisk,
	evaluateDriftAction,
	selectRoutingAction,
	shouldStopCalibration,
	shouldUpdateQualityPosterior,
	upperLen,
	validateArmsArtifact,
	validateEncoderArtifact,
} = require("./pi-router-policy.cjs");

const MAX_LOCAL_ARMS_BYTES = 4 * 1024 * 1024;
const MAX_LEDGER_LINE_BYTES = 16 * 1024;
const DEFAULT_MIN_VAR = 0.001;
const DEFAULT_MAX_VAR = 4.0;
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh"];
const PROVIDER_ALIASES = {
	"openai-codex": ["openai"],
	"google-gemini-cli": ["google"],
	"google-antigravity": ["google"],
};
const ALIAS_HARNESS_VAR_ADD = 0.04;

let cachedWasmPath = null;
let cachedWasmExports = null;
const unmanagedAuthCache = new Map();

function getAgentDir() {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function getFleetHome() {
	return process.env.PI_FLEET_HOME || join(homedir(), ".pi", "fleet");
}

function resolveFirstExisting(candidates) {
	for (const p of candidates) {
		if (p && existsSync(p)) return p;
	}
	return null;
}

function loadWasmCore(agentDir = getAgentDir()) {
	const wasmPath = resolveFirstExisting([
		process.env.PI_ROUTER_WASM_FILE,
		join(agentDir, "router-core.wasm"),
		join(__dirname, "..", "agent", "router-core.wasm"),
		join(__dirname, "..", "router", "zig-out", "bin", "router-core.wasm"),
	]);
	if (!wasmPath) return null;
	if (cachedWasmExports && cachedWasmPath === wasmPath) return cachedWasmExports;
	try {
		const bytes = readFileSync(wasmPath);
		const mod = new WebAssembly.Module(bytes);
		const inst = new WebAssembly.Instance(mod, {});
		const ex = inst.exports;
		if (typeof ex.router_abi_version !== "function" || ex.router_abi_version() !== 1) {
			return null;
		}
		cachedWasmPath = wasmPath;
		cachedWasmExports = ex;
		return ex;
	} catch {
		return null;
	}
}

function readJsonChecked(filePath, maxBytes = 8 * 1024 * 1024) {
	if (!filePath || !existsSync(filePath)) return null;
	try {
		const st = statSync(filePath);
		if (!st.isFile() || st.size > maxBytes) return null;
		return JSON.parse(readFileSync(filePath, "utf8"));
	} catch {
		return null;
	}
}

function loadRouterArtifacts(agentDir = getAgentDir()) {
	const encoderPath = resolveFirstExisting([
		process.env.PI_ROUTER_ENCODER_FILE,
		join(agentDir, "router-encoder.json"),
		join(__dirname, "..", "agent", "router-encoder.json"),
	]);
	const encoder = readJsonChecked(encoderPath);
	const encCheck = validateEncoderArtifact(encoder);
	if (!encCheck.ok) {
		return { ok: false, reason: `encoder invalid or missing (${encCheck.reason})` };
	}

	const { d, dSilent } = encoder.dimensions;
	const mergedArms = {};

	const openArmsPath = resolveFirstExisting([
		process.env.PI_ROUTER_ARMS_FILE,
		join(agentDir, "router-arms.json"),
		join(__dirname, "..", "agent", "router-arms.json"),
	]);
	const openArms = readJsonChecked(openArmsPath);
	if (openArms) {
		const check = validateArmsArtifact(openArms, encoder.encoderId, d, dSilent);
		if (check.ok) {
			Object.assign(mergedArms, openArms.arms);
		} else {
			process.stderr.write(`pi router: ignoring committed router-arms.json (${check.reason})\n`);
		}
	}

	// Verify pack SHA-256 contentHashes fail-closed for shipped public packs and whenever config accompanies the pack.
	const encDir = encoderPath ? resolve(dirname(encoderPath)) : null;
	const configPath = encDir ? resolveFirstExisting([join(encDir, "router-config.json"), join(encDir, "config.json")]) : null;
	const requireHashes = typeof encoder.encoderId === "string" && encoder.encoderId.startsWith("coding-agent-v1-public-");
	if (requireHashes && !configPath) {
		return { ok: false, reason: "missing router-config.json / config.json for public pack hash verification" };
	}
	const cfgDoc = configPath ? readJsonChecked(configPath) : null;
	if (configPath && (!cfgDoc || !cfgDoc.contentHashes || typeof cfgDoc.contentHashes !== "object")) {
		return { ok: false, reason: "invalid or missing contentHashes in router-config.json" };
	}
	if (cfgDoc && cfgDoc.contentHashes && typeof cfgDoc.contentHashes === "object") {
		const sha256File = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
		const wasmPath = resolveFirstExisting([
			process.env.PI_ROUTER_WASM_FILE,
			join(agentDir, "router-core.wasm"),
			join(__dirname, "..", "agent", "router-core.wasm"),
		]);
		const checks = [
			["encoderSha256", encoderPath, true],
			["armsSha256", openArmsPath, openArmsPath && resolve(dirname(openArmsPath)) === encDir],
			["wasmSha256", wasmPath, wasmPath && resolve(dirname(wasmPath)) === encDir],
		];
		for (const [field, filePath, samePack] of checks) {
			if (!samePack || !filePath || !existsSync(filePath)) continue;
			const expected = cfgDoc.contentHashes[field];
			if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) {
				return { ok: false, reason: `missing or malformed contentHashes.${field}` };
			}
			const actual = sha256File(filePath);
			if (actual !== expected) {
				return { ok: false, reason: `${field} SHA-256 mismatch (expected ${expected}, got ${actual})` };
			}
		}
	}

	const localArmsPath = process.env.PI_ROUTER_LOCAL_ARMS_FILE || join(agentDir, "router-arms.local.json");
	const localArms = readJsonChecked(localArmsPath, MAX_LOCAL_ARMS_BYTES);
	if (localArms) {
		const check = validateArmsArtifact(localArms, encoder.encoderId, d, dSilent);
		if (check.ok) {
			Object.assign(mergedArms, localArms.arms);
		} else {
			process.stderr.write(
				`pi router: ignoring corrupt/stale router-arms.local.json (${check.reason}; run "pi subagent calibrate --refit" or recalibrate live models)\n`,
			);
		}
	}

	return { ok: true, encoder, arms: mergedArms, localArmsPath, referencePrices: cfgDoc?.referencePrices || null };
}

function align16(n) {
	return (n + 15) & ~15;
}

function decodeInt8Base64(b64, expectedLen) {
	if (typeof b64 !== "string" || b64.length === 0) return new Int8Array(expectedLen);
	const buf = Buffer.from(b64, "base64");
	if (buf.length !== expectedLen) return new Int8Array(expectedLen);
	return new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Computes phi(x) (R^d) and difficulty b(x) via router-core.wasm with zero heap allocs inside WASM.
 */
function encodeTaskWasm(wasm, encoder, structured, briefText) {
	const { d, structuredCount, hashBuckets } = encoder.dimensions;
	const base = wasm.router_scratch_ptr();
	const cap = wasm.router_scratch_len();
	const mem = wasm.memory.buffer;

	// Standardize structured features
	const stdVec = new Float64Array(structuredCount);
	for (let i = 0; i < structuredCount; i++) {
		const raw = i < structured.length ? structured[i] : 0;
		const z = (raw - encoder.structuredNorm.mean[i]) / encoder.structuredNorm.std[i];
		stdVec[i] = Math.min(5.0, Math.max(-5.0, Number.isFinite(z) ? z : 0));
	}

	const textBytes = Buffer.from(briefText || "", "utf8");
	const clampedLen = Math.min(textBytes.length, 65_536);

	const textOff = align16(base);
	const bucketsOff = align16(textOff + Math.max(16, clampedLen));
	const structOff = align16(bucketsOff + hashBuckets * 4);
	const wStructOff = align16(structOff + structuredCount * 8);
	const wTextOff = align16(wStructOff + d * structuredCount * 8);
	const scalesOff = align16(wTextOff + d * hashBuckets);
	const phiOff = align16(scalesOff + d * 8);
	if (phiOff + d * 8 > base + cap) {
		throw new Error("WASM scratch arena overflow");
	}

	new Uint8Array(mem, textOff, clampedLen).set(textBytes.subarray(0, clampedLen));
	wasm.router_hash_brief(textOff, clampedLen, bucketsOff, hashBuckets);

	new Float64Array(mem, structOff, structuredCount).set(stdVec);
	const wStructVals = encoder.phiStructured && Array.isArray(encoder.phiStructured.values)
		? encoder.phiStructured.values
		: new Array(d * structuredCount).fill(0);
	new Float64Array(mem, wStructOff, d * structuredCount).set(wStructVals);

	const wTextI8 = decodeInt8Base64(encoder.phiTextInt8?.dataBase64, d * hashBuckets);
	new Int8Array(mem, wTextOff, d * hashBuckets).set(wTextI8);

	const scales = encoder.phiTextInt8 && Array.isArray(encoder.phiTextInt8.scales)
		? encoder.phiTextInt8.scales
		: new Array(d).fill(0);
	new Float64Array(mem, scalesOff, d).set(scales);

	const rc = wasm.router_project_phi(
		structOff,
		structuredCount,
		wStructOff,
		bucketsOff,
		hashBuckets,
		wTextOff,
		scalesOff,
		d,
		phiOff,
	);
	if (rc !== 0) throw new Error(`router_project_phi failed (${rc})`);

	const phi = Array.from(new Float64Array(mem, phiOff, d));

	// Compute difficulty b(x) = bias + wPhi . phi + wStruct . stdVec + wText . buckets
	let difficulty = Number(encoder.difficulty?.bias || 0);
	if (Array.isArray(encoder.difficulty?.wPhi)) {
		for (let k = 0; k < Math.min(d, encoder.difficulty.wPhi.length); k++) {
			difficulty += encoder.difficulty.wPhi[k] * phi[k];
		}
	}
	if (Array.isArray(encoder.difficulty?.wStruct)) {
		for (let j = 0; j < Math.min(structuredCount, encoder.difficulty.wStruct.length); j++) {
			difficulty += encoder.difficulty.wStruct[j] * stdVec[j];
		}
	}
	if (encoder.difficulty?.textInt8 && encoder.difficulty.textInt8.scale) {
		const bI8 = decodeInt8Base64(encoder.difficulty.textInt8.dataBase64, hashBuckets);
		const buckets = new Float32Array(mem, bucketsOff, hashBuckets);
		let acc = 0;
		for (let b = 0; b < hashBuckets; b++) {
			if (buckets[b] !== 0) acc += buckets[b] * bI8[b];
		}
		difficulty += encoder.difficulty.textInt8.scale * acc;
	}
	difficulty = Math.min(6.0, Math.max(-6.0, Number.isFinite(difficulty) ? difficulty : 0));

	return { phi, stdVec, difficulty };
}

function scoreVectorWasm(wasm, phi, difficulty, mean, covUpper, betaLcb, gammaUcb) {
	const d = phi.length;
	const d1 = d + 1;
	const ulen = upperLen(d1);
	const base = wasm.router_scratch_ptr();
	const mem = wasm.memory.buffer;

	const phiOff = align16(base);
	const meanOff = align16(phiOff + d * 8);
	const covOff = align16(meanOff + d1 * 8);
	const outOff = align16(covOff + ulen * 8);

	new Float64Array(mem, phiOff, d).set(phi);
	new Float64Array(mem, meanOff, d1).set(mean);
	new Float64Array(mem, covOff, ulen).set(covUpper);

	const rc = wasm.router_score_arm(phiOff, d, difficulty, meanOff, covOff, betaLcb, gammaUcb, outOff);
	if (rc !== 0) throw new Error(`router_score_arm failed (${rc})`);

	const out = new Float64Array(mem, outOff, 5);
	return {
		zMean: out[0],
		sigma: out[1],
		pPred: out[2],
		pLcb: out[3],
		pUcb: out[4],
	};
}

function addDiagVariance(covUpper, dim1, alphaAdd, axisAdd) {
	const out = covUpper.slice();
	out[0] = Math.min(DEFAULT_MAX_VAR, out[0] + alphaAdd);
	let idx = dim1;
	for (let r = 1; r < dim1; r++) {
		out[idx] = Math.min(DEFAULT_MAX_VAR, out[idx] + axisAdd);
		idx += dim1 - r;
	}
	return out;
}

function resolveArmPosterior(armKey, provider, model, thinking, armsMap, encoder) {
	const providerCandidates = [provider, ...(PROVIDER_ALIASES[provider] || [])];

	for (let pi = 0; pi < providerCandidates.length; pi++) {
		const candProv = providerCandidates[pi];
		const directKey = pi === 0 ? armKey : `${candProv}/${model}:${thinking}`;
		const direct = armsMap[directKey];
		if (direct) {
			const cleanCovUpper = pi === 0
				? direct.cleanCovUpper
				: addDiagVariance(direct.cleanCovUpper, direct.cleanMean.length, ALIAS_HARNESS_VAR_ADD, 0.002);
			return {
				source: pi === 0 ? (direct.source || "calibrated") : `alias:${candProv}`,
				verifiedCount: Number(direct.verifiedCount || 0),
				cleanMean: direct.cleanMean,
				cleanCovUpper,
				silentMean: direct.silentMean,
				silentCovUpper: direct.silentCovUpper,
				resourceOffsets: direct.resourceOffsets || encoder.neutralPrior.resourceOffsets,
				drift: direct.drift || { cusum: 0, lastVerifiedMs: Date.now() },
			};
		}
	}

	// Hierarchical sibling effort sharing: if another thinking level of the same
	// provider (or canonical provider alias) / model is calibrated, inherit its
	// posterior with effort shift + wider variance.
	const shifts = encoder.neutralPrior.effortShifts || {};
	for (let pi = 0; pi < providerCandidates.length; pi++) {
		const candProv = providerCandidates[pi];
		const aliasExtra = pi === 0 ? 0 : ALIAS_HARNESS_VAR_ADD;
		for (const sibEffort of ["medium", "high", "low", "xhigh", "max", "off"]) {
			if (sibEffort === thinking) continue;
			const sibKey = `${candProv}/${model}:${sibEffort}`;
			const sib = armsMap[sibKey];
			if (!sib) continue;
			const targetShift = shifts[thinking] || { delta: 0, varAdd: 0.35 };
			const sibShift = shifts[sibEffort] || { delta: 0, varAdd: 0.2 };
			const rawDelta = (Number(targetShift.delta) || 0) - (Number(sibShift.delta) || 0);
			// Extrapolating upward to an uncalibrated higher thinking level must stay
			// conservative on LCB: give a modest mean bump while inflating variance so
			// uncalibrated xhigh/high siblings cannot out-LCB an empirically calibrated arm.
			const delta0 = rawDelta > 0 ? rawDelta * 0.35 : rawDelta;
			const varAdd = (Number(targetShift.varAdd) || 0.35) + Math.abs(rawDelta) * 1.2 + aliasExtra;

			const cleanMean = sib.cleanMean.slice();
			cleanMean[0] += delta0;
			// Effort primarily shifts scalar ability (index 0); add full varAdd to alpha
			// and a small axis bump (0.004) so sibling uncertainty stays tight with ||phi||^2.
			const cleanCovUpper = addDiagVariance(sib.cleanCovUpper, cleanMean.length, varAdd, 0.004);
			return {
				source: pi === 0 ? `sibling:${sibEffort}` : `alias:${candProv}:${sibEffort}`,
				verifiedCount: Math.floor((Number(sib.verifiedCount || 0)) / 2),
				cleanMean,
				cleanCovUpper,
				silentMean: sib.silentMean.slice(),
				silentCovUpper: sib.silentCovUpper.slice(),
				resourceOffsets: sib.resourceOffsets || encoder.neutralPrior.resourceOffsets,
				drift: sib.drift || { cusum: 0, lastVerifiedMs: Date.now() },
			};
		}
	}

	// Stage 1: neutral, price-blind, lab-blind prior!
	return {
		source: "neutral_prior",
		verifiedCount: 0,
		cleanMean: encoder.neutralPrior.cleanMean.slice(),
		cleanCovUpper: encoder.neutralPrior.cleanCovUpper.slice(),
		silentMean: encoder.neutralPrior.silentMean.slice(),
		silentCovUpper: encoder.neutralPrior.silentCovUpper.slice(),
		resourceOffsets: encoder.neutralPrior.resourceOffsets || { in: 0, out: 0, cache: 0, wall: 0 },
		drift: { cusum: 0, lastVerifiedMs: Date.now() },
	};
}

const EFFORT_COST_MULT = { off: 0.5, minimal: 0.5, low: 0.7, medium: 1.0, high: 1.5, xhigh: 2.0, max: 2.5 };

function lookupReferencePrice(provider, model, referencePrices) {
	const models = referencePrices && referencePrices.models;
	if (!models || typeof models !== "object") return null;
	const normProv = provider === "openai-codex" ? "openai" : provider;
	const base = `${normProv}/${model}`;
	if (models[base]) return models[base];
	let best = "";
	for (const k of Object.keys(models)) {
		if (k !== "default" && base.startsWith(k) && k.length > best.length) best = k;
	}
	return best ? models[best] : (models.default || null);
}

function estimateCostAndWall(modelMeta, thinking, taskCtx, resourceOffsets, encoder, refPrice = null) {
	const rb = encoder.resourceBase || {};
	const baseIn = Number(rb.baseLogInTokens ?? Math.log(96_986));
	const baseOut = Number(rb.baseLogOutTokens ?? Math.log(14_107));
	const baseCache = Number(rb.baseLogCacheTokens ?? Math.log(1_215_488));
	const baseWall = Number(rb.baseLogWallMs ?? Math.log(45_000));

	const effortMult = EFFORT_COST_MULT[thinking] ?? 1.0;
	const wallEffortLog = { off: -0.35, minimal: -0.35, low: -0.25, medium: 0.0, high: 0.45, xhigh: 1.0, max: 1.0 }[thinking] ?? 0.0;
	const locMult = 0.08 * Math.log1p(taskCtx.targetLoc || 0);
	const off = resourceOffsets || { in: 0, out: 0, cache: 0, wall: 0 };

	const estIn = Math.exp(baseIn + locMult + (Number(off.in) || 0));
	const estOut = Math.exp(baseOut + locMult + (Number(off.out) || 0));
	const estCache = Math.exp(baseCache + locMult + (Number(off.cache) || 0));
	const estWallMs = Math.exp(baseWall + 0.65 * wallEffortLog + locMult + (Number(off.wall) || 0));

	const cost = modelMeta.cost || (refPrice ? { input: refPrice.input, output: refPrice.output, cacheRead: refPrice.cachedInput } : {});
	const rIn = Number(cost.input ?? 2.0);
	const rOut = Number(cost.output ?? 10.0);
	const rCache = Number(cost.cacheRead ?? rIn * 0.1);
	const estCostUsd = 1e-6 * (rIn * estIn + rOut * estOut + rCache * estCache) * effortMult;

	return {
		estCostUsd: Number.isFinite(estCostUsd) ? Math.max(0.0001, estCostUsd) : 0.25,
		estWallMs: Number.isFinite(estWallMs) ? Math.max(1000, estWallMs) : 30_000,
	};
}

function collectAvoidPatterns(routing) {
	const patterns = [];
	if (!routing || !routing.providers) return patterns;
	for (const prov of Object.values(routing.providers)) {
		if (Array.isArray(prov.avoid)) patterns.push(...prov.avoid);
	}
	return patterns;
}

function readProviderHealthMap(fleetHome = getFleetHome()) {
	const healthPath = join(fleetHome, "provider-health.json");
	const doc = readJsonChecked(healthPath, 256 * 1024);
	if (!doc || typeof doc !== "object" || !doc.providers || typeof doc.providers !== "object") {
		return {};
	}
	return doc.providers;
}

function recordProviderHealth(provider, status, reason = "", fleetHome = getFleetHome()) {
	if (!provider || typeof provider !== "string") return;
	const healthPath = join(fleetHome, "provider-health.json");
	const existing = readProviderHealthMap(fleetHome);
	existing[provider] = {
		status,
		checkedAt: Date.now(),
		reason: String(reason || "").slice(0, 200),
	};
	try {
		writeJsonAtomic(healthPath, { schemaVersion: 1, providers: existing });
	} catch {
		/* best-effort local health cache */
	}
}

function getFreshUnhealthyProviders(fleetHome = getFleetHome(), nowMs = Date.now()) {
	const map = readProviderHealthMap(fleetHome);
	const unhealthy = new Set();
	for (const [provider, entry] of Object.entries(map)) {
		if (!isProviderHealthFresh(entry, nowMs, AUTH_READY_TTL_MS, AUTH_FAILED_TTL_MS)) continue;
		if (entry.status !== "ready") unhealthy.add(provider);
	}
	return unhealthy;
}

function checkProviderAuth(provider, opts = {}) {
	if (!provider || typeof provider !== "string") {
		return { ready: true, cached: false, status: "unknown", reason: "" };
	}
	if (process.env.PI_SKIP_AUTH_CHECK === "1") {
		return { ready: true, cached: false, status: "skipped", reason: "" };
	}
	const fleetHome = opts.fleetHome || getFleetHome();
	const now = Date.now();
	if (!opts.forceRefresh) {
		const map = readProviderHealthMap(fleetHome);
		const entry = map[provider];
		if (isProviderHealthFresh(entry, now, AUTH_READY_TTL_MS, AUTH_FAILED_TTL_MS)) {
			return {
				ready: entry.status === "ready",
				cached: true,
				status: entry.status,
				reason: entry.reason || "",
			};
		}
		const unmanagedTs = unmanagedAuthCache.get(provider);
		if (typeof unmanagedTs === "number" && now - unmanagedTs < AUTH_READY_TTL_MS) {
			return { ready: true, cached: true, status: "unmanaged", reason: "" };
		}
	}
	const wrapperPath = opts.wrapperPath || join(__dirname, "pi-wrapper.cjs");
	if (!existsSync(wrapperPath)) {
		return { ready: true, cached: false, status: "unknown", reason: "" };
	}
	const env = { ...process.env };
	delete env.PI_WRAPPER_HOPS;
	const r = spawnSync(
		process.execPath,
		[wrapperPath, "auth", "check", "--provider", provider, "--json"],
		{ encoding: "utf8", timeout: 15_000, windowsHide: true, env },
	);
	const parsed = parseAuthCheckJson(r.stdout);
	if (parsed.status === "ready") {
		unmanagedAuthCache.delete(provider);
		recordProviderHealth(provider, "ready", "", fleetHome);
		return { ready: true, cached: false, status: "ready", reason: "" };
	}
	if (parsed.reason === "provider_not_found") {
		unmanagedAuthCache.set(provider, now);
		return { ready: true, cached: false, status: "unmanaged", reason: "" };
	}
	if (parsed.status === "not_ready" || parsed.status === "invalid") {
		const detail = parsed.reason ? ` (${parsed.reason})` : "";
		const reason = `Provider "${provider}" auth is ${parsed.status}${detail}; run "pi auth login ${provider}".`;
		recordProviderHealth(provider, parsed.status, reason, fleetHome);
		return { ready: false, cached: false, status: parsed.status, reason };
	}
	if (isAuthErrorText(`${r.stderr || ""}\n${r.stdout || ""}`)) {
		const reason = `Provider "${provider}" auth check failed; run "pi auth login ${provider}".`;
		recordProviderHealth(provider, "not_ready", reason, fleetHome);
		return { ready: false, cached: false, status: "not_ready", reason };
	}
	// Unknown output (e.g. older Pi binary or test mock launcher): do not falsely block.
	return { ready: true, cached: false, status: "unknown", reason: "" };
}

function discoverLiveArms(store, armsMap, encoder, providerFilter, unhealthyProviders = new Set()) {
	const out = [];
	const seen = new Set();

	for (const [provider, provObj] of Object.entries(store || {})) {
		if (providerFilter && provider !== providerFilter) continue;
		const models = Array.isArray(provObj?.models) ? provObj.models : [];
		const providerAvailable = !unhealthyProviders.has(provider);
		for (const m of models) {
			if (!m || typeof m.id !== "string") continue;
			const isReasoning = Boolean(m.reasoning);
			const tMap = m.thinkingLevelMap && typeof m.thinkingLevelMap === "object" ? m.thinkingLevelMap : null;
			const baseEfforts = !isReasoning
				? ["off"]
				: EFFORT_LEVELS.filter((e) => !tMap || Object.prototype.hasOwnProperty.call(tMap, e) || e !== "xhigh");
			const efforts = baseEfforts.slice();
			const keyPrefix = `${provider}/${m.id}:`;
			for (const armKey of Object.keys(armsMap || {})) {
				if (armKey.startsWith(keyPrefix)) {
					const eff = armKey.slice(keyPrefix.length);
					if (eff && !efforts.includes(eff)) efforts.push(eff);
				}
			}
			for (const thinking of efforts) {
				const key = `${provider}/${m.id}:${thinking}`;
				if (seen.has(key)) continue;
				seen.add(key);
				const post = resolveArmPosterior(key, provider, m.id, thinking, armsMap, encoder);
				out.push({
					arm: {
						key,
						provider,
						model: m.id,
						thinking,
						available: providerAvailable,
						contextWindow: Number(m.contextWindow || 200_000),
						supportsVision: Array.isArray(m.input) ? m.input.includes("image") : false,
						supportsTools: m.compat?.supportsStrictTools !== false,
						verifiedCount: post.verifiedCount,
						source: post.source,
					},
					modelMeta: m,
					posterior: post,
				});
			}
		}
	}
	return out;
}

function staticFallbackDecision(taskCtx, routing, providerFilter, reason) {
	const providers = routing && routing.providers ? routing.providers : {};
	const provKey = providerFilter && providers[providerFilter]
		? providerFilter
		: (providers["openai-codex"] ? "openai-codex" : Object.keys(providers)[0]);
	const prov = provKey ? providers[provKey] : null;
	const risk = classifyTaskRisk(taskCtx);
	const tierMap = {
		mechanical: "mechanical",
		explore: "explore",
		routine: "routine",
		core: "core",
		high_stakes: "core",
	};
	const targetTier = tierMap[risk.riskClass] || "core";
	const tierRow = prov && Array.isArray(prov.tiers)
		? (prov.tiers.find((t) => t.tier === targetTier) || prov.tiers[0])
		: null;
	const selected = tierRow ? `${provKey}/${tierRow.model}:${tierRow.thinking}` : null;

	return {
		mode: "static_fallback",
		fallbackReason: reason,
		decision: selected ? "direct" : "abstain_or_split",
		riskClass: risk.riskClass,
		reason: `static model-routing.json fallback (${reason})`,
		selected,
		cascade: null,
		safestFallback: selected,
		taskContext: taskCtx,
		topDrivers: [],
		candidates: [],
	};
}

function computeSilentFlawInputs(encoder, phi, verifierStrength) {
	const sfSpec = encoder.silentFlaw || {};
	const sfIndices = Array.isArray(sfSpec.axisIndices)
		? sfSpec.axisIndices
		: Array.from({ length: encoder.dimensions.dSilent }, (_, i) => i);
	const sfPhi = sfIndices.map((idx) => phi[idx] ?? 0);
	const kappaVer = Number(sfSpec.kappaVerifier ?? 2.4);
	let sfDiff = Number(sfSpec.bias ?? 0.8) + kappaVer * verifierStrength;
	if (Array.isArray(sfSpec.wAxis)) {
		for (let i = 0; i < Math.min(sfPhi.length, sfSpec.wAxis.length); i++) {
			sfDiff -= sfSpec.wAxis[i] * sfPhi[i];
		}
	}
	return { sfPhi, sfDiff };
}

function scoreOneArm(wasm, encoder, encoded, sfPhi, sfDiff, risk, taskCtx, armKey, arms, store, referencePrices = null) {
	const parts = parseArmKey(armKey);
	if (!parts) return null;
	const post = resolveArmPosterior(armKey, parts.provider, parts.model, parts.thinking, arms, encoder);
	const cScore = scoreVectorWasm(
		wasm,
		encoded.phi,
		encoded.difficulty,
		post.cleanMean,
		post.cleanCovUpper,
		risk.betaLcb,
		risk.gammaUcb,
	);
	const sScore = scoreVectorWasm(
		wasm,
		sfPhi,
		sfDiff,
		post.silentMean,
		post.silentCovUpper,
		risk.betaLcb,
		risk.betaLcb,
	);
	const pSilentPred = (1 - cScore.pPred) * sScore.pPred;
	const pSilentUcb = (1 - cScore.pLcb) * sScore.pUcb;
	const pHonest = Math.max(0, 1 - cScore.pPred - pSilentPred);
	const models = Array.isArray(store?.[parts.provider]?.models) ? store[parts.provider].models : [];
	const modelMeta = models.find((m) => m && m.id === parts.model) || {};
	const refPrice = lookupReferencePrice(parts.provider, parts.model, referencePrices);
	const econ = estimateCostAndWall(modelMeta, parts.thinking, taskCtx, post.resourceOffsets, encoder, refPrice);
	return {
		zMean: cScore.zMean,
		sigma: cScore.sigma,
		pCleanPred: cScore.pPred,
		pCleanLcb: cScore.pLcb,
		pCleanUcb: cScore.pUcb,
		pHonest,
		pSilentPred,
		pSilentUcb,
		estCostUsd: econ.estCostUsd,
		estWallMs: econ.estWallMs,
	};
}

function selectCounterfactualBaseline(ranked, taskCtx, routing, providerFilter) {
	const staticKey = staticFallbackDecision(taskCtx, routing, providerFilter, "baseline").selected;
	let picked = staticKey ? ranked.find((c) => c.arm.key === staticKey) : null;
	if (!picked) {
		for (const c of ranked) {
			if (!c.arm.available) continue;
			if (!picked || c.score.estCostUsd > picked.score.estCostUsd) picked = c;
		}
	}
	if (!picked) return null;
	return {
		arm: picked.arm.key,
		estCostUsd: picked.score.estCostUsd,
		estWallMs: picked.score.estWallMs,
		pCleanPred: picked.score.pCleanPred,
		pCleanLcb: picked.score.pCleanLcb,
		pSilentUcb: picked.score.pSilentUcb,
	};
}

/**
 * Lightweight (~0.1ms) task encoder for passive Stage-3 online calibration,
 * CUSUM/staleness drift re-calibration, and counterfactual telemetry on explicit-model runs.
 */
function buildPassiveRouteContext(input) {
	try {
		const agentDir = input.agentDir || getAgentDir();
		const wasm = loadWasmCore(agentDir);
		if (!wasm) return null;
		const artifacts = loadRouterArtifacts(agentDir);
		if (!artifacts.ok) return null;
		const { encoder, arms, referencePrices } = artifacts;
		const feat = extractRouterFeatures(input);
		const encoded = encodeTaskWasm(wasm, encoder, feat.structured, feat.briefText);
		const risk = classifyTaskRisk(feat.taskContext);
		const { sfPhi, sfDiff } = computeSilentFlawInputs(encoder, encoded.phi, feat.taskContext.verifierStrength);
		const store = input.modelsStore || readJsonChecked(join(agentDir, "models-store.json")) || {};
		const selectedScore = input.armKey
			? scoreOneArm(wasm, encoder, encoded, sfPhi, sfDiff, risk, feat.taskContext, input.armKey, arms, store, referencePrices)
			: null;
		const baselineKey = input.routing
			? staticFallbackDecision(feat.taskContext, input.routing, input.provider, "baseline").selected
			: null;
		const baselineScore = baselineKey
			? scoreOneArm(wasm, encoder, encoded, sfPhi, sfDiff, risk, feat.taskContext, baselineKey, arms, store, referencePrices)
			: null;
		const baseline = baselineKey && baselineScore
			? {
				arm: baselineKey,
				estCostUsd: baselineScore.estCostUsd,
				estWallMs: baselineScore.estWallMs,
				pCleanPred: baselineScore.pCleanPred,
				pCleanLcb: baselineScore.pCleanLcb,
				pSilentUcb: baselineScore.pSilentUcb,
			}
			: null;
		return {
			mode: "wasm_irt",
			packId: encoder.packId || "coding-agent-v1",
			encoderId: encoder.encoderId,
			decision: "explicit",
			riskClass: risk.riskClass,
			reason: "explicit model selection (passive calibration & telemetry)",
			selected: input.armKey || null,
			selectedScore,
			baseline,
			cascade: null,
			safestFallback: null,
			difficulty: Number(encoded.difficulty.toFixed(3)),
			phi: encoded.phi,
			sfPhi,
			sfDiff,
			taskContext: feat.taskContext,
		};
	} catch {
		return null;
	}
}

/**
 * Main pre-launch routing entry point.
 */
function routeTask(input) {
	const agentDir = input.agentDir || getAgentDir();
	const routing = input.routing || null;
	const feat = extractRouterFeatures(input);
	const wasm = loadWasmCore(agentDir);
	if (!wasm) {
		return staticFallbackDecision(feat.taskContext, routing, input.provider, "router-core.wasm unavailable");
	}
	const artifacts = loadRouterArtifacts(agentDir);
	if (!artifacts.ok) {
		return staticFallbackDecision(feat.taskContext, routing, input.provider, artifacts.reason);
	}

	const { encoder, arms, referencePrices } = artifacts;
	const store = input.modelsStore || readJsonChecked(join(agentDir, "models-store.json")) || {};
	const fleetHome = input.fleetHome || getFleetHome();
	const unhealthy = getFreshUnhealthyProviders(fleetHome);
	if (Array.isArray(input.unhealthyProviders)) {
		for (const p of input.unhealthyProviders) unhealthy.add(p);
	}
	const liveArms = Array.isArray(input.candidateArms)
		? input.candidateArms
			.map((key) => {
				const parts = parseArmKey(key);
				if (!parts) return null;
				const post = resolveArmPosterior(key, parts.provider, parts.model, parts.thinking, arms, encoder);
				return {
					arm: {
						key,
						provider: parts.provider,
						model: parts.model,
						thinking: parts.thinking,
						available: !unhealthy.has(parts.provider),
						contextWindow: 1_000_000,
						supportsVision: true,
						supportsTools: true,
						verifiedCount: post.verifiedCount,
						source: post.source,
					},
					posterior: post,
					modelMeta: {},
				};
			})
			.filter(Boolean)
		: discoverLiveArms(store, arms, encoder, input.provider, unhealthy);
	if (liveArms.length === 0) {
		return staticFallbackDecision(feat.taskContext, routing, input.provider, "no live models found in models-store.json");
	}

	const encoded = encodeTaskWasm(wasm, encoder, feat.structured, feat.briefText);
	const risk = classifyTaskRisk(feat.taskContext);
	const { sfPhi, sfDiff } = computeSilentFlawInputs(encoder, encoded.phi, feat.taskContext.verifierStrength);
	const betaLcb = typeof input.betaLcb === "number" && Number.isFinite(input.betaLcb) ? input.betaLcb : risk.betaLcb;
	const costOverrides = input.costs && typeof input.costs === "object" ? input.costs : null;

	const candidates = liveArms.map((entry) => {
		const cScore = scoreVectorWasm(
			wasm,
			encoded.phi,
			encoded.difficulty,
			entry.posterior.cleanMean,
			entry.posterior.cleanCovUpper,
			betaLcb,
			risk.gammaUcb,
		);
		const sScore = scoreVectorWasm(
			wasm,
			sfPhi,
			sfDiff,
			entry.posterior.silentMean,
			entry.posterior.silentCovUpper,
			betaLcb,
			betaLcb,
		);
		const pSilentPred = (1 - cScore.pPred) * sScore.pPred;
		const pSilentUcb = (1 - cScore.pLcb) * sScore.pUcb;
		const pHonest = Math.max(0, 1 - cScore.pPred - pSilentPred);
		const refPrice = lookupReferencePrice(entry.arm.provider, entry.arm.model, referencePrices);
		const econ = estimateCostAndWall(
			entry.modelMeta,
			entry.arm.thinking,
			feat.taskContext,
			entry.posterior.resourceOffsets,
			encoder,
			refPrice,
		);
		const estCostUsd = costOverrides && typeof costOverrides[entry.arm.key] === "number"
			? costOverrides[entry.arm.key]
			: econ.estCostUsd;

		return {
			arm: entry.arm,
			score: {
				zMean: cScore.zMean,
				sigma: cScore.sigma,
				pCleanPred: cScore.pPred,
				pCleanLcb: cScore.pLcb,
				pCleanUcb: cScore.pUcb,
				pHonest,
				pSilentPred,
				pSilentUcb,
				estCostUsd,
				estWallMs: econ.estWallMs,
			},
		};
	});

	const pd = encoder.policyDefaults || {};
	const hasVerifier = input.hasVerifier !== undefined
		? Boolean(input.hasVerifier)
		: Boolean(input.verifyCmd && String(input.verifyCmd).trim().length > 0);
	const decision = selectRoutingAction(candidates, feat.taskContext, {
		providerFilter: input.provider,
		thinkingFilter: input.thinking || undefined,
		allowAvoid: Boolean(input.allowAvoid),
		avoidPatterns: collectAvoidPatterns(routing),
		budgetUsd: input.budgetUsd,
		maxWallMs: input.maxWallMs,
		lambdaCost: Number(input.lambdaCost ?? pd.lambdaCost ?? 0.10),
		lambdaTimePerMin: Number(input.lambdaTimePerMin ?? pd.lambdaTimePerMin ?? 0.0),
		hasVerifier,
		cascadeCorrSameLab: Number(pd.cascadeLatentCorrSameLab ?? 0.72),
		cascadeCorrCrossLab: Number(pd.cascadeLatentCorrCrossLab ?? 0.66),
		cascadeFailCostMult: Number(pd.cascadeFailCostMult ?? 1.2),
		explore: Boolean(input.explore),
		skipReconCheck: Boolean(input.skipReconCheck),
	});

	const axes = Array.isArray(encoder.axes) ? encoder.axes : [];
	const topDrivers = encoded.phi
		.map((v, i) => ({ axis: axes[i] || `axis_${i}`, value: Number(v.toFixed(3)) }))
		.sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
		.slice(0, 4);

	const ranked = decision.evaluated
		.slice()
		.sort((a, b) => {
			if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
			return b.utility - a.utility;
		});

	const baseline = selectCounterfactualBaseline(ranked, feat.taskContext, routing, input.provider);

	return {
		mode: "wasm_irt",
		packId: encoder.packId || "coding-agent-v1",
		encoderId: encoder.encoderId,
		decision: decision.decision,
		riskClass: decision.riskClass,
		reason: decision.reason,
		selected: decision.selected,
		cascade: decision.cascade,
		safestFallback: decision.safestFallback,
		baseline,
		difficulty: Number(encoded.difficulty.toFixed(3)),
		phi: encoded.phi,
		sfPhi,
		sfDiff,
		topDrivers,
		taskContext: feat.taskContext,
		candidates: ranked,
	};
}

function writeJsonAtomic(filePath, obj) {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
	for (let attempt = 0; attempt < 5; attempt++) {
		try {
			renameSync(tmp, filePath);
			return;
		} catch (err) {
			if (attempt === 4) {
				try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
				throw err;
			}
		}
	}
}

/**
 * Privacy-clean local ledger append + Stage-3 online Bayesian Laplace update.
 * NEVER records prompt text, file contents, or brief hashes.
 */
function recordOutcomeAndUpdate({
	runId,
	agentId,
	armKey,
	routeResult,
	outcomeKind,
	verified,
	costUsd,
	wallMs,
	turns = null,
	toolCalls = null,
	stage = null,
	stopReason = null,
	escalatedFrom = null,
	propensity = 1.0,
	agentDir = getAgentDir(),
	fleetHome = getFleetHome(),
}) {
	// 1. Append privacy-clean ledger record (opaque IDs + numeric/counterfactual summary ONLY)
	try {
		const ledgerPath = join(fleetHome, "router-ledger.jsonl");
		mkdirSync(dirname(ledgerPath), { recursive: true });
		const armScore =
			(Array.isArray(routeResult?.candidates)
				? routeResult.candidates.find((c) => c && c.arm && c.arm.key === armKey)?.score
				: null) ||
			routeResult?.selectedScore ||
			null;
		const baseline = routeResult?.baseline || null;
		const entry = {
			ts: new Date().toISOString(),
			run_id: runId || null,
			agent_id: agentId || null,
			mode: routeResult?.mode || "unknown",
			encoder_id: routeResult?.encoderId || null,
			decision: routeResult?.decision || null,
			risk_class: routeResult?.riskClass || null,
			arm: armKey,
			stage: stage ?? null,
			escalated_from: escalatedFrom || null,
			propensity,
			outcome: outcomeKind,
			verified: Boolean(verified),
			stop_reason: stopReason || null,
			cost_usd: Number(costUsd || 0),
			wall_ms: Number(wallMs || 0),
			turns: typeof turns === "number" ? turns : null,
			tool_calls: typeof toolCalls === "number" ? toolCalls : null,
			difficulty: typeof routeResult?.difficulty === "number" ? routeResult.difficulty : null,
			pred_p_clean: armScore && Number.isFinite(armScore.pCleanPred) ? Number(armScore.pCleanPred.toFixed(4)) : null,
			pred_p_lcb: armScore && Number.isFinite(armScore.pCleanLcb) ? Number(armScore.pCleanLcb.toFixed(4)) : null,
			pred_p_sil_ucb: armScore && Number.isFinite(armScore.pSilentUcb) ? Number(armScore.pSilentUcb.toFixed(4)) : null,
			pred_sigma: armScore && Number.isFinite(armScore.sigma) ? Number(armScore.sigma.toFixed(4)) : null,
			est_cost_usd: armScore && Number.isFinite(armScore.estCostUsd) ? Number(armScore.estCostUsd.toFixed(6)) : null,
			est_wall_ms: armScore && Number.isFinite(armScore.estWallMs) ? Math.round(armScore.estWallMs) : null,
			baseline_arm: baseline ? baseline.arm : null,
			baseline_est_cost_usd: baseline && Number.isFinite(baseline.estCostUsd) ? Number(baseline.estCostUsd.toFixed(6)) : null,
			baseline_est_wall_ms: baseline && Number.isFinite(baseline.estWallMs) ? Math.round(baseline.estWallMs) : null,
			baseline_pred_p_clean: baseline && Number.isFinite(baseline.pCleanPred) ? Number(baseline.pCleanPred.toFixed(4)) : null,
			action_mode: routeResult?.taskContext?.actionMode || null,
			verifier_strength: routeResult?.taskContext?.verifierStrength ?? null,
			target_loc: routeResult?.taskContext?.targetLoc ?? 0,
		};
		const line = `${JSON.stringify(entry)}\n`;
		if (Buffer.byteLength(line, "utf8") <= MAX_LEDGER_LINE_BYTES) {
			appendFileSync(ledgerPath, line, "utf8");
		}
	} catch {
		/* best-effort local ledger */
	}

	// 2. Stage-3 online Bayesian Laplace update strictly for verified outcomes
	if (!shouldUpdateQualityPosterior(outcomeKind, Boolean(verified))) {
		return { updated: false, reason: "unverified_quarantined" };
	}
	if (!routeResult || routeResult.mode !== "wasm_irt" || !Array.isArray(routeResult.phi)) {
		return { updated: false, reason: "no_wasm_route_context" };
	}

	const wasm = loadWasmCore(agentDir);
	const artifacts = loadRouterArtifacts(agentDir);
	if (!wasm || !artifacts.ok) return { updated: false, reason: "artifacts_unavailable" };

	const { encoder, arms, localArmsPath } = artifacts;
	const parts = parseArmKey(armKey);
	if (!parts) return { updated: false, reason: "invalid_arm_key" };

	const post = resolveArmPosterior(armKey, parts.provider, parts.model, parts.thinking, arms, encoder);
	const cleanMean = post.cleanMean.slice();
	const cleanCovUpper = post.cleanCovUpper.slice();
	const d = routeResult.phi.length;
	const d1 = d + 1;
	const ulen = upperLen(d1);

	const before = scoreVectorWasm(wasm, routeResult.phi, routeResult.difficulty, cleanMean, cleanCovUpper, 1.5, 1.0);
	const drift = evaluateDriftAction(
		post.drift || { cusum: 0, lastVerifiedMs: Date.now() },
		before.pPred,
		outcomeKind,
		Date.now(),
		Number(encoder.policyDefaults?.driftStaleDays ?? 30),
	);

	if (drift.inflateCov) {
		const mult = drift.reason === "cusum_drift" ? 2.0 : 1.0;
		const add = drift.reason === "stale" ? Number(encoder.policyDefaults?.driftVarPer30d ?? 0.15) : 0.0;
		let idx = 0;
		for (let r = 0; r < d1; r++) {
			cleanCovUpper[idx] = Math.min(DEFAULT_MAX_VAR, cleanCovUpper[idx] * mult + add);
			idx += d1 - r;
		}
	}

	// Apply 1-step Laplace update in WASM linear memory
	const base = wasm.router_scratch_ptr();
	const mem = wasm.memory.buffer;
	const phiOff = align16(base);
	const meanOff = align16(phiOff + d * 8);
	const covOff = align16(meanOff + d1 * 8);

	new Float64Array(mem, phiOff, d).set(routeResult.phi);
	new Float64Array(mem, meanOff, d1).set(cleanMean);
	new Float64Array(mem, covOff, ulen).set(cleanCovUpper);

	const yClean = outcomeKind === "clean_pass" ? 1.0 : 0.0;
	const rc = wasm.router_laplace_update(phiOff, d, routeResult.difficulty, yClean, meanOff, covOff, DEFAULT_MIN_VAR, DEFAULT_MAX_VAR);
	if (rc !== 0) return { updated: false, reason: `wasm_update_failed_${rc}` };

	const nextCleanMean = Array.from(new Float64Array(mem, meanOff, d1));
	const nextCleanCov = Array.from(new Float64Array(mem, covOff, ulen));

	// Update conditional silent_flaw head when outcome failed
	let nextSilentMean = post.silentMean.slice();
	let nextSilentCov = post.silentCovUpper.slice();
	if (outcomeKind !== "clean_pass" && Array.isArray(routeResult.sfPhi)) {
		const ds = routeResult.sfPhi.length;
		const ds1 = ds + 1;
		const sulen = upperLen(ds1);
		const sPhiOff = align16(base);
		const sMeanOff = align16(sPhiOff + ds * 8);
		const sCovOff = align16(sMeanOff + ds1 * 8);
		new Float64Array(mem, sPhiOff, ds).set(routeResult.sfPhi);
		new Float64Array(mem, sMeanOff, ds1).set(nextSilentMean);
		new Float64Array(mem, sCovOff, sulen).set(nextSilentCov);
		const ySf = outcomeKind === "silent_flaw" ? 1.0 : 0.0;
		if (wasm.router_laplace_update(sPhiOff, ds, routeResult.sfDiff, ySf, sMeanOff, sCovOff, DEFAULT_MIN_VAR, DEFAULT_MAX_VAR) === 0) {
			nextSilentMean = Array.from(new Float64Array(mem, sMeanOff, ds1));
			nextSilentCov = Array.from(new Float64Array(mem, sCovOff, sulen));
		}
	}

	const existingLocal = readJsonChecked(localArmsPath, MAX_LOCAL_ARMS_BYTES);
	const localDoc = existingLocal && existingLocal.schemaVersion === 1 && existingLocal.encoderId === encoder.encoderId && existingLocal.arms
		? existingLocal
		: { schemaVersion: 1, encoderId: encoder.encoderId, arms: {} };

	localDoc.arms[armKey] = {
		provider: parts.provider,
		model: parts.model,
		thinking: parts.thinking,
		source: post.source === "calibrated" ? "calibrated+online" : "online",
		verifiedCount: post.verifiedCount + 1,
		updatedAt: new Date().toISOString(),
		cleanMean: nextCleanMean,
		cleanCovUpper: nextCleanCov,
		silentMean: nextSilentMean,
		silentCovUpper: nextSilentCov,
		resourceOffsets: post.resourceOffsets,
		drift: { cusum: drift.nextCusum, lastVerifiedMs: Date.now() },
	};

	writeJsonAtomic(localArmsPath, localDoc);
	return { updated: true, driftReason: drift.reason, verifiedCount: post.verifiedCount + 1 };
}

function parseArmKey(armKey) {
	if (typeof armKey !== "string") return null;
	const slash = armKey.indexOf("/");
	const colon = armKey.lastIndexOf(":");
	if (slash <= 0 || colon <= slash + 1 || colon === armKey.length - 1) return null;
	return {
		provider: armKey.slice(0, slash),
		model: armKey.slice(slash + 1, colon),
		thinking: armKey.slice(colon + 1),
	};
}

/**
 * Selects next highest Fisher-information CAT probe via router-core.wasm.
 */
function selectNextCatProbeWasm(wasm, candidates, mean, covUpper) {
	const d1 = mean.length;
	const d = d1 - 1;
	const ulen = upperLen(d1);
	const base = wasm.router_scratch_ptr();
	const mem = wasm.memory.buffer;
	const phiOff = align16(base);
	const meanOff = align16(phiOff + d * 8);
	const covOff = align16(meanOff + d1 * 8);

	new Float64Array(mem, meanOff, d1).set(mean);
	new Float64Array(mem, covOff, ulen).set(covUpper);

	let bestIdx = -1;
	let bestGain = -1;
	for (let i = 0; i < candidates.length; i++) {
		new Float64Array(mem, phiOff, d).set(candidates[i].phi);
		const gain = wasm.router_cat_fisher_gain(phiOff, d, candidates[i].difficulty, meanOff, covOff);
		if (gain > bestGain) {
			bestGain = gain;
			bestIdx = i;
		}
	}
	return { index: bestIdx, gain: bestGain };
}

function fitArmMapWasm(wasm, observations, priorMean, priorCovUpper) {
	const d1 = priorMean.length;
	const d = d1 - 1;
	const ulen = upperLen(d1);
	const n = observations.length;
	const base = wasm.router_scratch_ptr();
	const mem = wasm.memory.buffer;

	const phisOff = align16(base);
	const diffsOff = align16(phisOff + Math.max(1, n * d) * 8);
	const ysOff = align16(diffsOff + Math.max(1, n) * 8);
	const pMeanOff = align16(ysOff + Math.max(1, n) * 8);
	const pCovOff = align16(pMeanOff + d1 * 8);
	const oMeanOff = align16(pCovOff + ulen * 8);
	const oCovOff = align16(oMeanOff + d1 * 8);

	const phisFlat = new Float64Array(n * d);
	const diffs = new Float64Array(n);
	const ys = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		phisFlat.set(observations[i].phi, i * d);
		diffs[i] = observations[i].difficulty;
		ys[i] = observations[i].y;
	}
	if (n > 0) {
		new Float64Array(mem, phisOff, n * d).set(phisFlat);
		new Float64Array(mem, diffsOff, n).set(diffs);
		new Float64Array(mem, ysOff, n).set(ys);
	}
	new Float64Array(mem, pMeanOff, d1).set(priorMean);
	new Float64Array(mem, pCovOff, ulen).set(priorCovUpper);

	const rc = wasm.router_fit_arm_map(
		phisOff,
		diffsOff,
		ysOff,
		n,
		d,
		pMeanOff,
		pCovOff,
		oMeanOff,
		oCovOff,
		DEFAULT_MIN_VAR,
		DEFAULT_MAX_VAR,
	);
	if (rc !== 0) throw new Error(`router_fit_arm_map failed (${rc})`);

	return {
		mean: Array.from(new Float64Array(mem, oMeanOff, d1)),
		covUpper: Array.from(new Float64Array(mem, oCovOff, ulen)),
	};
}

function covTrace(covUpper, dim1) {
	let sum = 0;
	let idx = 0;
	for (let r = 0; r < dim1; r++) {
		sum += covUpper[idx];
		idx += dim1 - r;
	}
	return sum;
}

function formatRouteExplanation(res, verbose = false) {
	const lines = [];
	lines.push(`Decision:   ${res.decision} (risk=${res.riskClass}, mode=${res.mode})`);
	if (res.selected) lines.push(`Selected:   ${res.selected}`);
	if (res.cascade) {
		lines.push(`Cascade:    ${res.cascade.stage1} -> verify -> ${res.cascade.stage2}${res.cascade.explored ? " [UCB trial]" : ""}`);
	}
	if (res.safestFallback && res.safestFallback !== res.selected) {
		lines.push(`Fallback:   ${res.safestFallback}`);
	}
	lines.push(`Reason:     ${res.reason}`);
	if (res.taskContext) {
		const tc = res.taskContext;
		lines.push(
			`Context:    action=${tc.actionMode} verifier=${tc.verifierStrength.toFixed(2)} lang=${tc.primaryLanguage} files=${tc.targetFileCount} loc=${tc.targetLoc} ambiguity=${tc.specAmbiguity.toFixed(2)}`,
		);
	}
	if (res.topDrivers && res.topDrivers.length > 0) {
		lines.push(`Drivers:    ${res.topDrivers.map((d) => `${d.axis}=${d.value >= 0 ? "+" : ""}${d.value}`).join("  ")}`);
	}
	if (res.candidates && res.candidates.length > 0) {
		const limit = verbose ? Math.min(12, res.candidates.length) : Math.min(5, res.candidates.length);
		lines.push("");
		lines.push("arm                                   src         pClean  pLCB   pSilUcb  sig   est$    wall   status");
		for (let i = 0; i < limit; i++) {
			const c = res.candidates[i];
			const st = c.eligible ? `ok (u=${c.utility.toFixed(1)})` : `veto:${c.vetoes.join(",")}`;
			lines.push(
				`${c.arm.key.padEnd(37)} ${String(c.arm.source || "").slice(0, 10).padEnd(11)} ${(100 * c.score.pCleanPred).toFixed(0).padStart(4)}%  ${(100 * c.score.pCleanLcb).toFixed(0).padStart(4)}%   ${(100 * c.score.pSilentUcb).toFixed(0).padStart(4)}%   ${c.score.sigma.toFixed(2)}  $${c.score.estCostUsd.toFixed(3).padStart(5)}  ${String(Math.round(c.score.estWallMs / 1000) + "s").padStart(4)}   ${st}`,
			);
		}
	}
	return `${lines.join("\n")}\n`;
}

function getCalibrationProbesPath(fleetHome = getFleetHome()) {
	return join(fleetHome, "calibration-probes.jsonl");
}

function appendCalibrationProbe(fleetHome, record) {
	try {
		const probesPath = getCalibrationProbesPath(fleetHome);
		mkdirSync(dirname(probesPath), { recursive: true });
		const line = `${JSON.stringify({
			ts: record.ts || new Date().toISOString(),
			armKey: String(record.armKey || ""),
			provider: String(record.provider || ""),
			model: String(record.model || ""),
			thinking: String(record.thinking || "medium"),
			taskId: String(record.taskId || ""),
			outcome: String(record.outcome || ""),
			costUsd: Number(record.costUsd || 0),
			wallMs: Number(record.wallMs || 0),
		})}\n`;
		if (Buffer.byteLength(line, "utf8") <= MAX_LEDGER_LINE_BYTES) {
			appendFileSync(probesPath, line, "utf8");
		}
	} catch {
		/* best-effort local probe persistence */
	}
}

function readCalibrationProbes(fleetHome = getFleetHome()) {
	const probesPath = getCalibrationProbesPath(fleetHome);
	if (!existsSync(probesPath)) return [];
	try {
		const lines = readFileSync(probesPath, "utf8").split(/\r?\n/);
		const out = [];
		for (const raw of lines) {
			const line = raw.trim();
			if (!line) continue;
			try {
				const rec = JSON.parse(line);
				if (rec && typeof rec.armKey === "string" && typeof rec.taskId === "string" && typeof rec.outcome === "string") {
					out.push(rec);
				}
			} catch {
				/* skip malformed line */
			}
		}
		return out;
	} catch {
		return [];
	}
}

/**
 * Re-fits local arm posteriors in `router-arms.local.json` from persisted raw
 * calibration probes (`~/.pi/fleet/calibration-probes.jsonl`) under the current
 * encoder in milliseconds with $0 API cost.
 */
function refitLocalArmsFromProbes({ tasks, agentDir = getAgentDir(), fleetHome = getFleetHome() }) {
	const wasm = loadWasmCore(agentDir);
	const artifacts = loadRouterArtifacts(agentDir);
	if (!wasm || !artifacts.ok) {
		return { ok: false, reason: artifacts.ok ? "router-core.wasm unavailable" : artifacts.reason };
	}
	const probes = readCalibrationProbes(fleetHome);
	if (probes.length === 0) {
		return { ok: false, reason: `no saved calibration probes found at ${getCalibrationProbesPath(fleetHome)}` };
	}

	const { encoder, localArmsPath } = artifacts;
	const openArmsPath = resolveFirstExisting([
		process.env.PI_ROUTER_ARMS_FILE,
		join(agentDir, "router-arms.json"),
		join(__dirname, "..", "agent", "router-arms.json"),
	]);
	const openArmsDoc = readJsonChecked(openArmsPath);
	const { d, dSilent } = encoder.dimensions;
	const baseArms = openArmsDoc && validateArmsArtifact(openArmsDoc, encoder.encoderId, d, dSilent).ok
		? openArmsDoc.arms
		: {};

	const encodedByTaskId = new Map();
	for (const task of tasks || []) {
		if (!task || typeof task.id !== "string") continue;
		const feat = extractRouterFeatures({
			instruction: task.instruction,
			role: task.role,
			verifyCmd: task.visibleCheck || "oracle",
			cwd: null,
		});
		const enc = encodeTaskWasm(wasm, encoder, feat.structured, feat.briefText);
		const { sfPhi, sfDiff } = computeSilentFlawInputs(encoder, enc.phi, 0.0);
		encodedByTaskId.set(task.id, { phi: enc.phi, difficulty: enc.difficulty, sfPhi, sfDiff });
	}

	// Keep latest outcome per (armKey, taskId) so re-calibrations cleanly supersede older runs
	const latestByArmTask = new Map();
	for (const p of probes) {
		if (!encodedByTaskId.has(p.taskId)) continue;
		if (p.outcome !== "clean_pass" && p.outcome !== "honest_fail" && p.outcome !== "silent_flaw") continue;
		let taskMap = latestByArmTask.get(p.armKey);
		if (!taskMap) {
			taskMap = new Map();
			latestByArmTask.set(p.armKey, taskMap);
		}
		taskMap.set(p.taskId, p);
	}
	if (latestByArmTask.size === 0) {
		return { ok: false, reason: "saved calibration probes did not match any current benchmark task IDs" };
	}

	const existingLocal = readJsonChecked(localArmsPath, MAX_LOCAL_ARMS_BYTES);
	const localDoc =
		existingLocal && existingLocal.schemaVersion === 1 && existingLocal.encoderId === encoder.encoderId && existingLocal.arms
			? existingLocal
			: { schemaVersion: 1, encoderId: encoder.encoderId, arms: {} };
	const summary = {};
	for (const [armKey, taskMap] of latestByArmTask.entries()) {
		const parts = parseArmKey(armKey);
		if (!parts) continue;
		const prior = resolveArmPosterior(armKey, parts.provider, parts.model, parts.thinking, baseArms, encoder);
		const cleanObs = [];
		const silentObs = [];
		let cleanPasses = 0;
		let silentFlaws = 0;
		let honestFails = 0;
		let latestMs = 0;

		for (const p of taskMap.values()) {
			const encTask = encodedByTaskId.get(p.taskId);
			const tsMs = Date.parse(p.ts);
			if (Number.isFinite(tsMs) && tsMs > latestMs) latestMs = tsMs;
			const isClean = p.outcome === "clean_pass";
			cleanObs.push({ phi: encTask.phi, difficulty: encTask.difficulty, y: isClean ? 1.0 : 0.0 });
			if (isClean) {
				cleanPasses++;
			} else {
				const isSilent = p.outcome === "silent_flaw";
				if (isSilent) silentFlaws++;
				else honestFails++;
				silentObs.push({ phi: encTask.sfPhi, difficulty: encTask.sfDiff, y: isSilent ? 1.0 : 0.0 });
			}
		}

		const cFit = fitArmMapWasm(wasm, cleanObs, prior.cleanMean, prior.cleanCovUpper);
		const sFit = silentObs.length > 0
			? fitArmMapWasm(wasm, silentObs, prior.silentMean, prior.silentCovUpper)
			: { mean: prior.silentMean.slice(), covUpper: prior.silentCovUpper.slice() };

		localDoc.arms[armKey] = {
			provider: parts.provider,
			model: parts.model,
			thinking: parts.thinking,
			source: "calibrated",
			verifiedCount: cleanObs.length,
			updatedAt: new Date().toISOString(),
			cleanMean: cFit.mean,
			cleanCovUpper: cFit.covUpper,
			silentMean: sFit.mean,
			silentCovUpper: sFit.covUpper,
			resourceOffsets: prior.resourceOffsets,
			drift: { cusum: 0, lastVerifiedMs: latestMs || Date.now() },
		};
		summary[armKey] = {
			probes: cleanObs.length,
			clean_passes: cleanPasses,
			silent_flaws: silentFlaws,
			honest_fails: honestFails,
			alpha_clean: Number(cFit.mean[0].toFixed(3)),
			cov_trace: Number(covTrace(cFit.covUpper, cFit.mean.length).toFixed(3)),
		};
	}

	writeJsonAtomic(localArmsPath, localDoc);
	return {
		ok: true,
		encoderId: encoder.encoderId,
		localArmsPath,
		armsRefitted: Object.keys(localDoc.arms).length,
		arms: summary,
	};
}

module.exports = {
	loadWasmCore,
	loadRouterArtifacts,
	encodeTaskWasm,
	scoreVectorWasm,
	computeSilentFlawInputs,
	resolveArmPosterior,
	buildPassiveRouteContext,
	routeTask,
	recordOutcomeAndUpdate,
	parseArmKey,
	selectNextCatProbeWasm,
	fitArmMapWasm,
	covTrace,
	shouldStopCalibration,
	writeJsonAtomic,
	formatRouteExplanation,
	readProviderHealthMap,
	recordProviderHealth,
	getFreshUnhealthyProviders,
	checkProviderAuth,
	getCalibrationProbesPath,
	appendCalibrationProbe,
	readCalibrationProbes,
	refitLocalArmsFromProbes,
};
