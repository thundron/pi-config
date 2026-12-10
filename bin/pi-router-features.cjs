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

// Linear-time ReDoS-safe keyword patterns (canonical word-boundary lists aligned with CDEngine r3.3).
const RE_EXPLICIT_TEST_CMD = /\b(cargo\s+test|pytest|npm\s+test|pnpm\s+test|yarn\s+test|node\s+--test|go\s+test|zig\s+(?:build\s+)?test|ctest|mvn\s+test|gradle\s+test|vitest|jest|mocha)\b/i;

const KW_UNSAFE = ["unsafe", "ffi", 'extern "c"', "raw pointer", "transmute", "allocator", "mmap", "lifetime", "lifetimes", "borrow checker", "segfault", "use-after-free", "buffer", "overflow", "memory", "pointer", "pointers"];
const KW_CONC = ["mutex", "atomic", "atomics", "lock-free", "deadlock", "deadlocks", "race", "race condition", "data race", "async", "await", "concurrent", "concurrency", "semaphore", "thread", "threads", "signal", "timeout", "timeouts", "parallel"];
const KW_GPU = ["wgsl", "cuda", "spir-v", "shader", "shaders", "kernel", "kernels", "simd", "avx", "fft", "matrix", "tensor", "tensors", "algorithm", "algorithms", "complexity", "optimize", "optimization"];
const KW_SEC = ["auth", "oauth", "jwt", "authentication", "authorize", "authorization", "crypto", "cipher", "sandbox", "permission", "permissions", "privilege", "injection", "sandbox escape", "shell escape", "vulnerability", "vulnerabilities", "sanitize", "certificate", "credential", "credentials", "csrf", "xss"];
const KW_PARSE = ["parser", "parsers", "parse", "parsing", "ast", "lexer", "grammar", "generic", "generics", "template", "templates", "compiler", "macro", "macros", "schema", "typecheck", "typeerror"];
const KW_MECH = ["ci status", "tail log", "wait for ci", "poll status", "boilerplate", "normalize csv", ".env.example", "run formatter", "auto-format"];
const KW_RECON = ["find all callers", "call graph", "read-only", "summarize", "inspect", "explain", "where is", "audit"];
const KW_AMB = ["redesign", "architect", "architecture", "improve", "refactor the", "best approach", "strategy"];

const RE_PATH_CANDIDATE = /(?:^|[\s`"'(])([A-Za-z0-9_./-]+\.(?:rs|ts|tsx|js|jsx|mjs|cjs|py|c|h|cc|cxx|cpp|hpp|zig|go|java|kt|scala|rb|php|sh|bash|ps1|wgsl|cu|glsl|hlsl|json|toml|yaml|yml|md|csv|log))\b/g;
const RE_EXT_LANG = /(?<=[A-Za-z0-9_\-/])\.(rs|zig|cpp|cxx|hpp|cc|c|h|tsx|ts|jsx|js|mjs|cjs|py|go|sh|bash|ps1|java|kt|scala|wgsl|cu|glsl|hlsl)(?![A-Za-z0-9_])/gi;
const RE_WORD_LANG = /(?<![A-Za-z0-9_+])(rust|zig|python|typescript|javascript|golang|java|kotlin|scala|c\+\+)(?![A-Za-z0-9_+])/i;

function isWordByte(c) {
	return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95;
}

function containsAnyWordCi(buf, needles) {
	const hlen = buf.length;
	for (let k = 0; k < needles.length; k++) {
		const nb = Buffer.from(needles[k], "utf8");
		const nlen = nb.length;
		if (nlen === 0 || nlen > hlen) continue;
		const leftW = isWordByte(nb[0]);
		const rightW = isWordByte(nb[nlen - 1]);
		const limit = hlen - nlen + 1;
		for (let i = 0; i < limit; i++) {
			if (leftW && i > 0 && isWordByte(buf[i - 1])) continue;
			if (rightW && i + nlen < hlen && isWordByte(buf[i + nlen])) continue;
			let ok = true;
			for (let j = 0; j < nlen; j++) {
				let c = buf[i + j];
				if (c >= 65 && c <= 90) c += 32;
				if (c !== nb[j]) { ok = false; break; }
			}
			if (ok) return true;
		}
	}
	return false;
}

function effectiveLenBytes(buf, maxRun = 16) {
	let total = 0;
	let run1 = 0;
	let run2 = 0;
	for (let i = 0; i < buf.length; i++) {
		const c = buf[i];
		run1 = i >= 1 && c === buf[i - 1] ? run1 + 1 : 1;
		run2 = i >= 2 && c === buf[i - 2] ? run2 + 1 : 1;
		if (run1 <= maxRun && run2 <= maxRun) total++;
	}
	return total;
}

function inferLanguageFromBrief(brief) {
	const counts = new Map();
	const first = new Map();
	RE_EXT_LANG.lastIndex = 0;
	let m;
	while ((m = RE_EXT_LANG.exec(brief)) !== null) {
		const ext = m[1].toLowerCase();
		counts.set(ext, (counts.get(ext) || 0) + 1);
		if (!first.has(ext)) first.set(ext, m.index);
	}
	if (counts.size > 0) {
		let bestExt = null;
		let bestCnt = -1;
		let bestPos = Infinity;
		for (const [ext, cnt] of counts.entries()) {
			const pos = first.get(ext);
			if (cnt > bestCnt || (cnt === bestCnt && pos < bestPos)) {
				bestExt = ext;
				bestCnt = cnt;
				bestPos = pos;
			}
		}
		return extToLanguage(`.${bestExt}`);
	}
	const wm = RE_WORD_LANG.exec(brief);
	if (!wm) return "other";
	const w = wm[1].toLowerCase();
	if (w === "golang") return "go";
	if (w === "c++") return "cpp";
	if (w === "java" || w === "kotlin" || w === "scala") return "jvm";
	return w;
}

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

function resolveActionMode(explicitActionMode, role, hasWorktree, standaloneBriefOnly = false) {
	if (
		explicitActionMode === "read_only" ||
		explicitActionMode === "reversible_write" ||
		explicitActionMode === "irreversible_or_shell"
	) {
		return explicitActionMode;
	}
	if (role === "explorer" || role === "awaiter") return "read_only";
	if (hasWorktree || standaloneBriefOnly) return "reversible_write";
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

function computeVerifierStrength(opts, briefText, digest, standaloneBriefOnly = false) {
	if (opts.verifyCmd && String(opts.verifyCmd).trim().length > 0) return 1.0;
	if (typeof opts.verifierStrength === "number" && Number.isFinite(opts.verifierStrength)) {
		return Math.min(1.0, Math.max(0.0, opts.verifierStrength));
	}
	if (standaloneBriefOnly) return 0.65;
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
 *
 * When invoked in standalone brief-only mode (no `role`, `cwd`, `hasWorktree`,
 * `verifyCmd`, or `verifierStrength`), all 32 slots match CDEngine `extractStructured32`
 * (`src/export.zig` & `reference_loader.py`) identically. When `cwd` or `sessionDigest`
 * are passed by Pi's live orchestrator, optional Channel 2/3 runtime slots are populated.
 */
function extractRouterFeatures(input) {
	const opts = input && typeof input === "object" ? input : {};
	const rawInstruction = String(opts.instruction || "");
	const briefClamped = clampBriefText(rawInstruction);
	const rawBuf = Buffer.from(rawInstruction, "utf8");
	const capped = rawBuf.length > MAX_BRIEF_BYTES ? rawBuf.subarray(0, MAX_BRIEF_BYTES) : rawBuf;

	const standaloneBriefOnly =
		!opts.role &&
		!opts.cwd &&
		opts.hasWorktree === undefined &&
		!opts.verifyCmd &&
		opts.verifierStrength === undefined &&
		!opts.actionMode;

	const actionMode = resolveActionMode(opts.actionMode, opts.role, Boolean(opts.hasWorktree), standaloneBriefOnly);
	const mentionedPaths = extractMentionedPaths(briefClamped);
	const hasCwd = typeof opts.cwd === "string" && opts.cwd.trim().length > 0;
	const digest = scanCodebaseDigest(opts.cwd, mentionedPaths);
	if (!hasCwd || digest.primaryLanguage === "other") {
		const inferred = inferLanguageFromBrief(rawInstruction);
		if (inferred !== "other") digest.primaryLanguage = inferred;
	}
	if (typeof opts.language === "string" && opts.language.trim()) {
		const lg = opts.language.trim().toLowerCase();
		const LANG_ALIASES = {
			rs: "rust", rust: "rust", zig: "zig",
			c: "c", h: "c", cpp: "cpp", "c++": "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp",
			ts: "typescript", tsx: "typescript", typescript: "typescript",
			js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript", javascript: "javascript",
			py: "python", python: "python",
			go: "go", golang: "go", sh: "shell", bash: "shell", ps1: "shell", shell: "shell",
			java: "jvm", kt: "jvm", kotlin: "jvm", scala: "jvm", jvm: "jvm",
			wgsl: "gpu_shader", cu: "gpu_shader", glsl: "gpu_shader", hlsl: "gpu_shader", gpu_shader: "gpu_shader",
		};
		digest.primaryLanguage = LANG_ALIASES[lg] || lg;
	}
	const session = normalizeSessionDigest(opts.sessionDigest);
	const verifierStrength = computeVerifierStrength({ ...opts, actionMode }, briefClamped, digest, standaloneBriefOnly);

	// Exact byte-level structure scan matching CDEngine src/export.zig & reference_loader.py
	let lineCount = 1;
	let backticks = 0;
	let pathTokens = 0;
	let checklistCount = 0;
	let lineStart = true;
	for (let i = 0; i < capped.length; i++) {
		const ch = capped[i];
		if (ch === 10) {
			lineCount++;
			lineStart = true;
			continue;
		}
		if (lineStart && (ch === 45 || ch === 42) && i + 1 < capped.length && capped[i + 1] === 32) {
			checklistCount++;
			lineStart = false;
		} else if (ch !== 32 && ch !== 9) {
			lineStart = false;
		}
		if (i + 2 < capped.length && ch === 96 && capped[i + 1] === 96 && capped[i + 2] === 96) {
			backticks++;
			i += 2;
		}
		if (ch === 47 && i > 0 && i + 1 < capped.length) {
			const p = capped[i - 1];
			const q = capped[i + 1];
			if (
				((p >= 97 && p <= 122) || (p >= 65 && p <= 90) || p === 46 || p === 95) &&
				((q >= 97 && q <= 122) || (q >= 65 && q <= 90) || q === 95)
			) {
				pathTokens++;
			}
		}
	}
	const codeBlockCount = Math.floor(backticks / 2);
	const pathsCapped = Math.min(pathTokens, 64);
	const effLen = effectiveLenBytes(capped);

	const unsafeSignal = containsAnyWordCi(capped, KW_UNSAFE) || digest.unsafeCount > 0 ? 1 : 0;
	const concurrencySignal = containsAnyWordCi(capped, KW_CONC) || digest.concurrencyCount > 0 ? 1 : 0;
	const gpuAlgoSignal = containsAnyWordCi(capped, KW_GPU) || (hasCwd && digest.primaryLanguage === "gpu_shader") ? 1 : 0;
	const securitySignal = containsAnyWordCi(capped, KW_SEC) ? 1 : 0;
	const parserTypeSignal = containsAnyWordCi(capped, KW_PARSE) ? 1 : 0;
	const mechanicalSignal = containsAnyWordCi(capped, KW_MECH) || opts.role === "awaiter" ? 1 : 0;
	const reconSignal = containsAnyWordCi(capped, KW_RECON) || actionMode === "read_only" ? 1 : 0;

	const rawAmbiguity =
		(containsAnyWordCi(capped, KW_AMB) ? 0.5 : 0.0) +
		(pathsCapped === 0 && actionMode !== "read_only" ? 0.35 : 0.0) +
		(checklistCount === 0 && codeBlockCount === 0 && effLen < 180 ? 0.25 : 0.0);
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

	// 32 deterministic structured features matching CDEngine r3.3 schema
	const structured = new Float64Array(STRUCTURED_COUNT);
	// Channel 1: Action / Risk / Brief Structure (0..13)
	structured[0] = actionMode === "read_only" ? 1 : 0;
	structured[1] = actionMode === "reversible_write" ? 1 : 0;
	structured[2] = actionMode === "irreversible_or_shell" ? 1 : 0;
	structured[3] = verifierStrength;
	structured[4] = Math.log1p(effLen);
	structured[5] = Math.log1p(lineCount);
	structured[6] = Math.log1p(codeBlockCount);
	structured[7] = Math.log1p(pathsCapped);
	structured[8] = Math.log1p(Math.min(checklistCount, 64));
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
	structured[22] =
		opts.hasTests !== undefined
			? (opts.hasTests ? 1 : 0)
			: (standaloneBriefOnly || digest.hasTestDir || digest.testMarkerCount > 0 ? 1 : 0);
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
