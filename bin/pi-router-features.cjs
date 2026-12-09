"use strict";

// Bounded pre-launch 4-channel Context Digest extractor for the universal router.
//   Channel 1: Task & Risk Contract (actionMode, verifierStrength, brief signals)
//   Channel 2: Codebase Structural Digest (bounded <=64 stat / <=32 files / <=512 KB, 0 subprocesses)
//   Channel 3: Streaming Session Trajectory Digest (O(1) running counters for 1M-token sessions)
// Channel 4 (`recon_then_reroute`) is decided by bin/pi-router-policy.cjs from these signals.

const { existsSync, readdirSync, readFileSync, statSync } = require("node:fs");
const { extname, isAbsolute, join, relative, resolve } = require("node:path");

const STRUCTURED_COUNT = 32;
const MAX_BRIEF_BYTES = 65_536;
const MAX_STAT_CALLS = 64;
const MAX_DIR_ENTRIES = 256;
const MAX_CODE_SCAN_FILES = 32;
const MAX_CODE_SCAN_BYTES = 512 * 1024;
const MAX_SINGLE_FILE_BYTES = 64 * 1024;

// Linear-time ReDoS-safe keyword patterns (no nested quantifiers).
const RE_EXPLICIT_TEST_CMD = /\b(cargo\s+test|pytest|npm\s+test|pnpm\s+test|yarn\s+test|node\s+--test|go\s+test|zig\s+(?:build\s+)?test|ctest|ctest\b|mvn\s+test|gradle\s+test|vitest|jest|mocha)\b/i;
const RE_UNSAFE_MEM = /\b(unsafe|ffi|extern\s+"C"|raw\s+pointer|transmute|allocator|mmap|lifetime|borrow\s+checker|segfault|use-after-free|overflow|buffer|ub)\b/i;
const RE_CONCURRENCY = /\b(mutex|atomic|lock-free|deadlock|race\s+condition|async|await|semaphore|thread|worktree|process\s+group|signal|sigterm|channel|queue)\b/i;
const RE_GPU_ALGO = /\b(wgsl|cuda|spir-v|shader|kernel|simd|avx|fft|proof|formal|smt|sat\s+solver|myers|interval\s+analysis|dynamic\s+programming|eigen|tensor)\b/i;
const RE_SECURITY = /\b(auth|oauth|jwt|crypto|cipher|sandbox|permission|privilege|injection|sandbox\s+escape|shell\s+escape|trust\s+boundary|secret|credential|api[_-]?key|access[_-]?token|csrf|xss|security\s+audit|vulnerability)\b/i;
const RE_PARSER_TYPE = /\b(parser|parse|ast|lexer|grammar|rfc\s*\d+|generic|template|compiler|macro|schema|type\s+system|semver)\b/i;
const RE_MECHANICAL = /\b(ci\s+status|tail\s+log|wait\s+for\s+ci|poll\s+status|boilerplate|normalize\s+csv|\.env\.example|run\s+formatter|auto-format|triage|extract\s+lines)\b/i;
const RE_RECON = /\b(read-only|find\s+all\s+callers|call\s+graph|trace|summarize|list\s+every|inspect|explain|where\s+is|audit\s+only|do\s+not\s+modify)\b/i;
const RE_AMBIGUOUS = /\b(improve|better|clean\s+up|redesign|architecture|investigate|something|figure\s+out|optimize\s+overall|make\s+it\s+faster)\b/i;
const RE_PATH_CANDIDATE = /(?:^|[\s`"'(])([A-Za-z0-9_./-]+\.(?:rs|ts|tsx|js|jsx|mjs|cjs|py|c|h|cc|cpp|hpp|zig|go|java|kt|scala|rb|php|sh|ps1|wgsl|cu|json|toml|yaml|yml|md|csv|log))\b/g;

const RE_CODE_BRANCH = /\b(if|else|match|switch|for|while|loop|catch|except)\b/g;
const RE_CODE_IMPORT = /^\s*(?:import\b|from\s+\S+\s+import\b|use\s+[A-Za-z_]|#include\b|const\s+.*require\(|@import\()/gm;
const RE_CODE_UNSAFE = /\b(unsafe|transmute|asm!|malloc|calloc|realloc|free\s*\(|uintptr_t|void\s*\*|std::mem::|get_unchecked)\b/g;
const RE_CODE_CONCUR = /\b(Mutex|RwLock|Atomic|Semaphore|AbortController|Promise|async\s+fn|async\s+def|async\s+function|pthread|spawn)\b/g;
const RE_CODE_TEST = /\b(#\[test\]|def\s+test_|assert\b|assert_eq!|describe\(|it\(|test\s+")/g;

function clampBriefText(raw) {
	const s = String(raw || "");
	const buf = Buffer.from(s, "utf8");
	if (buf.length <= MAX_BRIEF_BYTES) return s;
	const head = buf.subarray(0, 48 * 1024).toString("utf8");
	const tail = buf.subarray(buf.length - 16 * 1024).toString("utf8");
	return `${head}\n...\n${tail}`;
}

function resolveActionMode(explicitActionMode, role, hasWorktree) {
	if (
		explicitActionMode === "read_only" ||
		explicitActionMode === "reversible_write" ||
		explicitActionMode === "irreversible_or_shell"
	) {
		return explicitActionMode;
	}
	if (role === "explorer" || role === "awaiter") return "read_only";
	if (hasWorktree) return "reversible_write";
	return "irreversible_or_shell";
}

function extractMentionedPaths(text) {
	const seen = new Set();
	const out = [];
	RE_PATH_CANDIDATE.lastIndex = 0;
	let m;
	while ((m = RE_PATH_CANDIDATE.exec(text)) !== null && out.length < MAX_CODE_SCAN_FILES) {
		const raw = m[1].replace(/^\.\//, "");
		if (!raw || raw.startsWith("http") || seen.has(raw)) continue;
		seen.add(raw);
		out.push(raw);
	}
	return out;
}

function extToLanguage(ext) {
	const e = ext.toLowerCase();
	if (e === ".rs") return "rust";
	if (e === ".zig") return "zig";
	if (e === ".c" || e === ".h") return "c";
	if (e === ".cc" || e === ".cpp" || e === ".cxx" || e === ".hpp") return "cpp";
	if (e === ".ts" || e === ".tsx") return "typescript";
	if (e === ".js" || e === ".jsx" || e === ".mjs" || e === ".cjs") return "javascript";
	if (e === ".py") return "python";
	if (e === ".go") return "go";
	if (e === ".java" || e === ".kt" || e === ".scala") return "jvm";
	if (e === ".wgsl" || e === ".cu" || e === ".glsl" || e === ".hlsl") return "gpu_shader";
	if (e === ".sh" || e === ".ps1" || e === ".bash") return "shell";
	return "other";
}

function countMatches(re, text) {
	re.lastIndex = 0;
	let n = 0;
	while (re.exec(text) !== null) n++;
	return n;
}

/**
 * Channel 2: Bounded static structural digest of `cwd` and explicitly mentioned target files.
 * Zero subprocesses, path-traversal safe, <= 64 stat calls, <= 512 KB total read.
 */
function scanCodebaseDigest(cwd, mentionedPaths) {
	const digest = {
		hasCwd: false,
		hasManifest: false,
		hasTestDir: false,
		targetFileCount: 0,
		targetLoc: 0,
		targetBytes: 0,
		branchCount: 0,
		importCount: 0,
		unsafeCount: 0,
		concurrencyCount: 0,
		testMarkerCount: 0,
		langVotes: {},
		primaryLanguage: "other",
	};

	const voteLang = (lang, weight) => {
		if (!lang || lang === "other") return;
		digest.langVotes[lang] = (digest.langVotes[lang] || 0) + weight;
	};
	for (const p of mentionedPaths) voteLang(extToLanguage(extname(p)), 2);

	if (!cwd || !existsSync(cwd)) {
		digest.primaryLanguage = pickTopLanguage(digest.langVotes);
		return digest;
	}

	const rootAbs = resolve(cwd);
	let statCalls = 0;
	try {
		statCalls++;
		if (!statSync(rootAbs).isDirectory()) {
			digest.primaryLanguage = pickTopLanguage(digest.langVotes);
			return digest;
		}
		digest.hasCwd = true;
	} catch {
		digest.primaryLanguage = pickTopLanguage(digest.langVotes);
		return digest;
	}

	// Shallow root inspection (<= 256 entries, 0 recursion).
	try {
		const entries = readdirSync(rootAbs).slice(0, MAX_DIR_ENTRIES);
		for (const name of entries) {
			if (name === "Cargo.toml") { digest.hasManifest = true; voteLang("rust", 3); }
			else if (name === "build.zig") { digest.hasManifest = true; voteLang("zig", 3); }
			else if (name === "tsconfig.json") { digest.hasManifest = true; voteLang("typescript", 3); }
			else if (name === "package.json") { digest.hasManifest = true; voteLang("javascript", 2); }
			else if (name === "pyproject.toml" || name === "setup.py") { digest.hasManifest = true; voteLang("python", 3); }
			else if (name === "go.mod") { digest.hasManifest = true; voteLang("go", 3); }
			else if (name === "pom.xml" || name === "build.gradle" || name === "build.gradle.kts" || name === "build.sbt") { digest.hasManifest = true; voteLang("jvm", 3); }
			else if (name === "CMakeLists.txt" || name === "Makefile") { digest.hasManifest = true; voteLang("c", 1); }
			else if (name === "tests" || name === "test" || name === "__tests__") { digest.hasTestDir = true; }
		}
	} catch {
		/* unreadable cwd root; degrade gracefully */
	}

	// Scan mentioned repo-relative files strictly inside rootAbs.
	let bytesRead = 0;
	for (const rel of mentionedPaths) {
		if (statCalls >= MAX_STAT_CALLS || digest.targetFileCount >= MAX_CODE_SCAN_FILES) break;
		if (bytesRead >= MAX_CODE_SCAN_BYTES) break;
		const abs = resolve(rootAbs, rel);
		const checkRel = relative(rootAbs, abs);
		if (!checkRel || checkRel.startsWith("..") || isAbsolute(checkRel)) continue;

		let st;
		try {
			statCalls++;
			st = statSync(abs);
		} catch {
			continue;
		}
		if (!st.isFile()) continue;

		digest.targetFileCount++;
		digest.targetBytes += st.size;
		voteLang(extToLanguage(extname(abs)), 4);

		if (st.size === 0 || st.size > MAX_SINGLE_FILE_BYTES) {
			// Estimate LOC for oversized files without blowing our read budget.
			digest.targetLoc += Math.min(20_000, Math.ceil(st.size / 40));
			continue;
		}
		if (bytesRead + st.size > MAX_CODE_SCAN_BYTES) continue;

		try {
			const content = readFileSync(abs, "utf8");
			bytesRead += st.size;
			const lines = content.split("\n").length;
			digest.targetLoc += lines;
			digest.branchCount += countMatches(RE_CODE_BRANCH, content);
			digest.importCount += countMatches(RE_CODE_IMPORT, content);
			digest.unsafeCount += countMatches(RE_CODE_UNSAFE, content);
			digest.concurrencyCount += countMatches(RE_CODE_CONCUR, content);
			digest.testMarkerCount += countMatches(RE_CODE_TEST, content);
		} catch {
			/* ignore unreadable file */
		}
	}

	digest.primaryLanguage = pickTopLanguage(digest.langVotes);
	return digest;
}

function pickTopLanguage(votes) {
	let best = "other";
	let bestScore = 0;
	for (const [lang, score] of Object.entries(votes)) {
		if (score > bestScore || (score === bestScore && lang < best)) {
			best = lang;
			bestScore = score;
		}
	}
	return best;
}

/**
 * Channel 3: Normalizes optional O(1) streaming session trajectory counters so
 * mid-session callers (e.g. pi-bifrost or parent sessions) never overflow a router window.
 */
function normalizeSessionDigest(raw) {
	const s = raw && typeof raw === "object" ? raw : {};
	const num = (v, lo, hi) => {
		const n = Number(v);
		if (!Number.isFinite(n)) return lo;
		return Math.min(hi, Math.max(lo, n));
	};
	return {
		ctxFillRatio: num(s.ctxFillRatio, 0, 1),
		turnIndex: num(s.turnIndex, 0, 10_000),
		toolErrorStreak: num(s.toolErrorStreak, 0, 100),
		testFailStreak: num(s.testFailStreak, 0, 100),
		fileEditThrashCount: num(s.fileEditThrashCount, 0, 100),
		guardianBlockCount: num(s.guardianBlockCount, 0, 100),
		distinctFilesTouched: num(s.distinctFilesTouched, 0, 1000),
		escalationCount: num(s.escalationCount, 0, 20),
		lastErrorTail: typeof s.lastErrorTail === "string" ? s.lastErrorTail.slice(-2048) : "",
	};
}

function computeVerifierStrength(opts, briefText, digest) {
	if (opts.verifyCmd && String(opts.verifyCmd).trim().length > 0) return 1.0;
	if (typeof opts.verifierStrength === "number" && Number.isFinite(opts.verifierStrength)) {
		return Math.min(1.0, Math.max(0.0, opts.verifierStrength));
	}
	const hasExplicitTest = RE_EXPLICIT_TEST_CMD.test(briefText);
	if (hasExplicitTest && (digest.hasManifest || digest.hasTestDir || digest.testMarkerCount > 0)) return 0.7;
	if (hasExplicitTest) return 0.55;
	if (digest.hasTestDir || digest.testMarkerCount > 0) return 0.35;
	if (opts.actionMode === "read_only") return 0.25;
	return 0.0;
}

/**
 * Main entry: extracts the 32-element structured feature vector, bounded brief text,
 * and explainable Context Digest summary from pre-launch inputs.
 */
function extractRouterFeatures(input) {
	const opts = input && typeof input === "object" ? input : {};
	const briefClamped = clampBriefText(opts.instruction || "");
	const actionMode = resolveActionMode(opts.actionMode, opts.role, Boolean(opts.hasWorktree));
	const mentionedPaths = extractMentionedPaths(briefClamped);
	const digest = scanCodebaseDigest(opts.cwd, mentionedPaths);
	const session = normalizeSessionDigest(opts.sessionDigest);
	const verifierStrength = computeVerifierStrength({ ...opts, actionMode }, briefClamped, digest);

	const lineCount = briefClamped ? briefClamped.split("\n").length : 0;
	const codeBlockCount = Math.floor((briefClamped.match(/```/g) || []).length / 2);
	const checklistCount = (briefClamped.match(/^\s*(?:[-*]|\d+\.)\s+/gm) || []).length;

	const unsafeSignal = RE_UNSAFE_MEM.test(briefClamped) || digest.unsafeCount > 0 ? 1 : 0;
	const concurrencySignal = RE_CONCURRENCY.test(briefClamped) || digest.concurrencyCount > 0 ? 1 : 0;
	const gpuAlgoSignal = RE_GPU_ALGO.test(briefClamped) || digest.primaryLanguage === "gpu_shader" ? 1 : 0;
	const securitySignal = RE_SECURITY.test(briefClamped) ? 1 : 0;
	const parserTypeSignal = RE_PARSER_TYPE.test(briefClamped) ? 1 : 0;
	const mechanicalSignal = RE_MECHANICAL.test(briefClamped) || opts.role === "awaiter" ? 1 : 0;
	const reconSignal = RE_RECON.test(briefClamped) || actionMode === "read_only" ? 1 : 0;

	const rawAmbiguity =
		(RE_AMBIGUOUS.test(briefClamped) ? 0.5 : 0.0) +
		(mentionedPaths.length === 0 && actionMode !== "read_only" ? 0.35 : 0.0) +
		(checklistCount === 0 && codeBlockCount === 0 && briefClamped.length < 180 ? 0.25 : 0.0);
	const specAmbiguity = Math.min(1.0, rawAmbiguity);

	const branchDensity = digest.targetLoc > 0 ? Math.min(1.0, digest.branchCount / Math.max(10, digest.targetLoc)) : 0;
	const priorFailedCount = Math.min(10, Math.max(0, Number(opts.priorFailedCount) || 0));
	const estimatedContextTokens = Math.min(
		500_000,
		Math.ceil(briefClamped.length / 4) +
			Math.ceil(digest.targetBytes / 4) +
			Math.round(session.ctxFillRatio * 128_000) +
			(actionMode === "read_only" ? 8_000 : 24_000),
	);

	// 32 deterministic structured features matching SPEC.md encoder dimensions.structuredCount = 32
	const structured = new Float64Array(STRUCTURED_COUNT);
	// Channel 1: Action / Risk / Brief Structure (0..13)
	structured[0] = actionMode === "read_only" ? 1 : 0;
	structured[1] = actionMode === "reversible_write" ? 1 : 0;
	structured[2] = actionMode === "irreversible_or_shell" ? 1 : 0;
	structured[3] = verifierStrength;
	structured[4] = Math.log1p(briefClamped.length);
	structured[5] = Math.log1p(lineCount);
	structured[6] = Math.log1p(codeBlockCount);
	structured[7] = Math.log1p(mentionedPaths.length);
	structured[8] = Math.log1p(checklistCount);
	structured[9] = unsafeSignal;
	structured[10] = concurrencySignal;
	structured[11] = gpuAlgoSignal;
	structured[12] = securitySignal;
	structured[13] = parserTypeSignal;
	// Brief intent & ambiguity (14..17)
	structured[14] = mechanicalSignal;
	structured[15] = reconSignal;
	structured[16] = specAmbiguity;
	structured[17] = Math.log1p(priorFailedCount);
	// Channel 2: Codebase Structural Digest (18..22)
	structured[18] = Math.log1p(digest.targetLoc);
	structured[19] = branchDensity;
	structured[20] = Math.log1p(digest.importCount);
	structured[21] = Math.log1p(digest.unsafeCount + digest.concurrencyCount);
	structured[22] = digest.hasTestDir || digest.testMarkerCount > 0 ? 1 : 0;
	// Language one-hot (23..28)
	const lang = digest.primaryLanguage;
	structured[23] = lang === "rust" || lang === "zig" ? 1 : 0;
	structured[24] = lang === "c" || lang === "cpp" ? 1 : 0;
	structured[25] = lang === "typescript" || lang === "javascript" ? 1 : 0;
	structured[26] = lang === "python" ? 1 : 0;
	structured[27] = lang === "go" || lang === "shell" ? 1 : 0;
	structured[28] = lang === "jvm" || lang === "gpu_shader" ? 1 : 0;
	// Channel 3: Streaming Session Trajectory Digest (29..31)
	structured[29] = session.ctxFillRatio;
	structured[30] = Math.log1p(session.toolErrorStreak + session.testFailStreak + session.guardianBlockCount);
	structured[31] = Math.log1p(session.fileEditThrashCount + session.escalationCount);

	const briefText = session.lastErrorTail
		? `${briefClamped}\n\n[LAST_ERROR]\n${session.lastErrorTail}`
		: briefClamped;

	return {
		structured,
		briefText,
		taskContext: {
			actionMode,
			role: opts.role || null,
			verifierStrength,
			explicitPathCount: mentionedPaths.length,
			targetFileCount: digest.targetFileCount,
			targetLoc: digest.targetLoc,
			primaryLanguage: lang,
			unsafeSignal: Boolean(unsafeSignal),
			concurrencySignal: Boolean(concurrencySignal),
			gpuAlgoSignal: Boolean(gpuAlgoSignal),
			securitySignal: Boolean(securitySignal),
			mechanicalSignal: Boolean(mechanicalSignal),
			reconSignal: Boolean(reconSignal),
			specAmbiguity,
			priorFailedCount,
			estimatedContextTokens,
			requiresVision: Boolean(opts.requiresVision),
			requiresTools: actionMode !== "read_only" || opts.role !== "none",
			sessionThrash: session.fileEditThrashCount + session.toolErrorStreak + session.testFailStreak,
		},
		digest,
		session,
	};
}

module.exports = {
	STRUCTURED_COUNT,
	MAX_BRIEF_BYTES,
	MAX_STAT_CALLS,
	MAX_DIR_ENTRIES,
	MAX_CODE_SCAN_FILES,
	MAX_CODE_SCAN_BYTES,
	clampBriefText,
	resolveActionMode,
	extractMentionedPaths,
	scanCodebaseDigest,
	normalizeSessionDigest,
	extractRouterFeatures,
};
