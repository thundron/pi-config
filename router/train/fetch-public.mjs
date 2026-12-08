#!/usr/bin/env node
// Reproducible offline dataset fetcher for Phase 1 & Layer-1 encoder pretraining.
// Downloads strictly public, shared-scaffold multi-lab agent benchmarks into
// gitignored `router/.cache/` (raw dumps are NEVER committed to Git):
//   1. SWE-bench (Multilingual + Verified, mini-SWE-agent v2, 7 labs, USD cost + turns)
//   2. Terminal-Bench 2.0 (Terminus2 + Mux, 6 labs, 3-class clean/honest/silent outcomes)
//   3. Multi-SWE-bench (Rust/C/C++/TS/JS/Go/Java, MopenHands, 7 labs, 3-class outcomes)
// Zero external dependencies; fail-closed integrity checks on upstream metadata.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const cacheDir = resolve(scriptDir, "..", ".cache");
mkdirSync(cacheDir, { recursive: true });

const USER_AGENT = "pi-router-phase1-probe";
const MAX_MSB_FILE_BYTES = 45 * 1024 * 1024; // Skip single 500MB+ diff-bloated files

async function fetchWithRetry(url, retries = 3) {
	for (let attempt = 1; attempt <= retries; attempt++) {
		const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
		if (res.ok) return res;
		if (attempt === retries) throw new Error(`HTTP ${res.status} for ${url}`);
		await new Promise((r) => setTimeout(r, 500 * attempt));
	}
}

async function fetchJson(url) {
	return (await fetchWithRetry(url)).json();
}

async function fetchText(url) {
	return (await fetchWithRetry(url)).text();
}

function normalizeLab(raw) {
	const s = String(raw || "").toLowerCase();
	if (s.includes("anthropic") || s.includes("claude")) return "anthropic";
	if (s.includes("openai") || s.includes("gpt-") || s.includes("o1") || s.includes("o3-")) return "openai";
	if (s.includes("google") || s.includes("gemini")) return "google";
	if (s.includes("deepseek")) return "deepseek";
	if (s.includes("qwen")) return "qwen";
	if (s.includes("llama") || s.includes("meta")) return "meta";
	if (s.includes("doubao") || s.includes("bytedance")) return "bytedance";
	if (s.includes("glm") || s.includes("zhipu") || s.includes("z.ai")) return "zhipu";
	if (s.includes("kimi") || s.includes("moonshot")) return "moonshot";
	if (s.includes("minimax")) return "minimax";
	return "other";
}

function inferSweLanguage(row, splitName) {
	if (splitName === "verified") return "python";
	const hint = `${row.log_parser || ""} ${row.image || ""} ${row.repo || ""} ${row.eval_type || ""}`.toLowerCase();
	if (hint.includes("rust") || hint.includes("cargo")) return "rust";
	if (hint.includes("typescript") || hint.includes("svelte") || hint.includes("vuejs")) return "typescript";
	if (hint.includes("babel") || hint.includes("axios") || hint.includes("javascript") || hint.includes("js_") || hint.includes("node")) return "javascript";
	if (hint.includes("redis") || hint.includes("jq") || hint.includes("valkey")) return "c";
	if (hint.includes("cpp") || hint.includes("c++") || hint.includes("catch2") || hint.includes("fmtlib") || hint.includes("nlohmann")) return "cpp";
	if (hint.includes("golang") || hint.includes("_go") || hint.includes("go_")) return "go";
	if (hint.includes("java") || hint.includes("druid") || hint.includes("lucene") || hint.includes("mockito") || hint.includes("fasterxml")) return "java";
	if (hint.includes("php") || hint.includes("laravel") || hint.includes("briannesbitt")) return "php";
	if (hint.includes("ruby") || hint.includes("jekyll") || hint.includes("fluent") || hint.includes("rubocop") || hint.includes("faker")) return "ruby";
	const m = String(row.patch || "").match(/\+\+\+ b\/[^\n]+\.([a-z0-9]+)\b/i);
	if (m) {
		const map = { rs: "rust", ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript", c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", go: "go", java: "java", php: "php", rb: "ruby", py: "python" };
		if (map[m[1].toLowerCase()]) return map[m[1].toLowerCase()];
	}
	return "other";
}

// ── 1. SWE-bench (Multilingual + Verified, mini-SWE-agent v2) ───────────────

async function fetchSweBench(force) {
	const tasksPath = join(cacheDir, "swebench-tasks.jsonl");
	const outcomesPath = join(cacheDir, "swebench-outcomes.jsonl");
	if (!force && existsSync(tasksPath) && existsSync(outcomesPath)) {
		console.log("[1/3] SWE-bench cache present (use --force to refresh).");
		return;
	}
	console.log("[1/3] Fetching SWE-bench Multilingual (300) + Verified (500)...");
	const fetchHfRows = async (dataset, splitName) => {
		const rows = [];
		for (let offset = 0; ; ) {
			const page = await fetchJson(
				`https://datasets-server.huggingface.co/rows?dataset=${encodeURIComponent(dataset)}&config=default&split=test&offset=${offset}&length=100`,
			);
			const batch = page.rows || [];
			if (batch.length === 0) break;
			for (const { row: r } of batch) {
				rows.push({
					instance_id: r.instance_id,
					split: splitName,
					repo: r.repo || "",
					language: inferSweLanguage(r, splitName),
					problem_statement: String(r.problem_statement || ""),
					hints_text: "",
				});
			}
			offset += batch.length;
			if (offset >= (page.num_rows_total || 0)) break;
		}
		return rows;
	};

	const fetchExp = async (subdir, splitName) => {
		const listing = await fetchJson(`https://api.github.com/repos/SWE-bench/experiments/contents/evaluation/${subdir}`);
		const dirs = listing.filter((e) => e.type === "dir" && e.name.includes("_mini-v2")).map((e) => e.name);
		const outcomes = [];
		for (const dir of dirs) {
			let metaText = "";
			let details;
			try {
				[metaText, details] = await Promise.all([
					fetchText(`https://raw.githubusercontent.com/SWE-bench/experiments/main/evaluation/${subdir}/${dir}/metadata.yaml`),
					fetchJson(`https://raw.githubusercontent.com/SWE-bench/experiments/main/evaluation/${subdir}/${dir}/per_instance_details.json`),
				]);
			} catch {
				continue;
			}
			const entries = Object.entries(details);
			const resolvedCount = entries.reduce((a, [, v]) => a + (v.resolved ? 1 : 0), 0);
			const observedPct = entries.length > 0 ? (100 * resolvedCount) / entries.length : 0;
			const mRes = metaText.match(/^\s*resolved:\s*([0-9.]+)\s*$/m);
			if (mRes && Math.abs(observedPct - Number(mRes[1])) > 5.0) {
				console.error(`  REJECT corrupt ${subdir}/${dir}: details=${observedPct.toFixed(1)}% vs meta=${Number(mRes[1]).toFixed(1)}%`);
				continue;
			}
			const modelId = dir.replace(/^\d+_mini-v[^_]+_/, "").replace(/-high$/, "");
			const lab = normalizeLab(`${metaText} ${modelId}`);
			for (const [instanceId, rec] of entries) {
				const resolved = Boolean(rec.resolved);
				const apiCalls = Number(rec.api_calls ?? 0);
				const cost = Number(rec.cost ?? 0);
				outcomes.push({
					instance_id: instanceId,
					split: splitName,
					scaffold: "mini-swe-agent",
					lab,
					model_id: modelId,
					resolved,
					outcome: resolved ? "clean_pass" : (apiCalls <= 1 ? "honest_fail" : "silent_flaw"),
					api_calls: apiCalls,
					cost_usd: Number.isFinite(cost) ? cost : 0,
				});
			}
		}
		return outcomes;
	};

	const [multiTasks, verTasks, multiOut, verOut] = await Promise.all([
		fetchHfRows("SWE-bench/SWE-bench_Multilingual", "multilingual"),
		fetchHfRows("SWE-bench/SWE-bench_Verified", "verified"),
		fetchExp("multilingual", "multilingual"),
		fetchExp("verified", "verified"),
	]);
	writeFileSync(tasksPath, [...multiTasks, ...verTasks].map((x) => JSON.stringify(x)).join("\n") + "\n");
	writeFileSync(outcomesPath, [...multiOut, ...verOut].map((x) => JSON.stringify(x)).join("\n") + "\n");
	console.log(`  SWE-bench: ${multiTasks.length + verTasks.length} tasks, ${multiOut.length + verOut.length} outcomes.`);
}

// ── 2. Terminal-Bench 2.0 (Terminus2 + Mux, exact 3-class outcomes) ─────────

async function fetchTerminalBench2(force) {
	const tasksPath = join(cacheDir, "tb2-tasks.jsonl");
	const outcomesPath = join(cacheDir, "tb2-outcomes.jsonl");
	if (!force && existsSync(tasksPath) && existsSync(outcomesPath)) {
		console.log("[2/3] Terminal-Bench 2.0 cache present (use --force to refresh).");
		return;
	}
	console.log("[2/3] Fetching Terminal-Bench 2.0 tasks & Terminus2/Mux outcomes...");

	const rootEntries = await fetchJson("https://huggingface.co/api/datasets/harborframework/terminal-bench-2.0/tree/main");
	const taskDirs = rootEntries.filter((e) => e.type === "directory" && !e.path.startsWith(".")).map((e) => e.path);

	const tasks = [];
	// Bounded concurrency = 8
	for (let i = 0; i < taskDirs.length; i += 8) {
		const chunk = taskDirs.slice(i, i + 8);
		const batch = await Promise.all(
			chunk.map(async (name) => {
				try {
					const [instr, toml] = await Promise.all([
						fetchText(`https://huggingface.co/datasets/harborframework/terminal-bench-2.0/resolve/main/${name}/instruction.md`),
						fetchText(`https://huggingface.co/datasets/harborframework/terminal-bench-2.0/resolve/main/${name}/task.toml`).catch(() => ""),
					]);
					const diffMatch = toml.match(/difficulty\s*=\s*"([^"]+)"/);
					const catMatch = toml.match(/category\s*=\s*"([^"]+)"/);
					const tagsMatch = toml.match(/tags\s*=\s*\[([^\]]*)\]/);
					const tags = tagsMatch ? tagsMatch[1].replace(/["'\s]/g, "").toLowerCase() : "";
					let lang = "shell";
					if (tags.includes("rust")) lang = "rust";
					else if (tags.includes("cpp") || tags.includes("c++")) lang = "cpp";
					else if (tags.includes(",c,") || tags.startsWith("c,") || tags === "c") lang = "c";
					else if (tags.includes("typescript")) lang = "typescript";
					else if (tags.includes("javascript")) lang = "javascript";
					else if (tags.includes("python")) lang = "python";
					else if (tags.includes("go")) lang = "go";

					return {
						instance_id: `tb2__${name}`,
						split: "terminal_bench_2",
						repo: `tb2/${catMatch ? catMatch[1] : "general"}/${name}`,
						language: lang,
						category: catMatch ? catMatch[1] : "general",
						difficulty_label: diffMatch ? diffMatch[1] : "unknown",
						problem_statement: instr,
					};
				} catch {
					return null;
				}
			}),
		);
		for (const item of batch) if (item) tasks.push(item);
	}

	const subs = await fetchJson("https://huggingface.co/api/datasets/harborframework/terminal-bench-2-leaderboard/tree/main/submissions/terminal-bench/2.0");
	const sharedSubs = subs
		.filter((e) => e.type === "directory")
		.map((e) => e.path)
		.filter((p) => {
			const name = p.split("/").pop();
			return name.startsWith("Terminus2__") || name.startsWith("Mux__") || name.startsWith("Forge__");
		});

	const outcomes = [];
	for (const subPath of sharedSubs) {
		const subName = subPath.split("/").pop();
		const [scaffold, rawModel] = subName.split("__");
		const lab = normalizeLab(rawModel);
		const modelId = rawModel.toLowerCase();
		try {
			const contents = await fetchJson(`https://huggingface.co/api/datasets/harborframework/terminal-bench-2-leaderboard/tree/main/${subPath}`);
			const runDir = contents.find((e) => e.type === "directory");
			if (!runDir) continue;
			const result = await fetchJson(`https://huggingface.co/datasets/harborframework/terminal-bench-2-leaderboard/resolve/main/${runDir.path}/result.json`);
			const evalObj = Object.values(result?.stats?.evals || {})[0];
			if (!evalObj) continue;

			const excSet = new Set();
			for (const ids of Object.values(evalObj.exception_stats || {})) {
				if (Array.isArray(ids)) for (const tid of ids) excSet.add(tid);
			}
			const rewards = evalObj.reward_stats?.reward || {};
			// Aggregate multi-trial runs per (task, model) so we get clean trial-level records.
			for (const [rKey, trialIds] of Object.entries(rewards)) {
				const rVal = Number(rKey);
				if (!Array.isArray(trialIds)) continue;
				for (const trialId of trialIds) {
					const taskName = String(trialId).split("__")[0];
					const resolved = rVal >= 0.99;
					const isHonestCrash = !resolved && excSet.has(trialId);
					outcomes.push({
						instance_id: `tb2__${taskName}`,
						split: "terminal_bench_2",
						scaffold: scaffold.toLowerCase(),
						lab,
						model_id: modelId,
						resolved,
						outcome: resolved ? "clean_pass" : (isHonestCrash ? "honest_fail" : "silent_flaw"),
						api_calls: 0,
						cost_usd: 0,
					});
				}
			}
		} catch (err) {
			console.error(`  skip TB2 ${subName}: ${err.message}`);
		}
	}

	writeFileSync(tasksPath, tasks.map((x) => JSON.stringify(x)).join("\n") + "\n");
	writeFileSync(outcomesPath, outcomes.map((x) => JSON.stringify(x)).join("\n") + "\n");
	console.log(`  Terminal-Bench 2.0: ${tasks.length} tasks, ${outcomes.length} trial outcomes across ${sharedSubs.length} submissions.`);
}

// ── 3. Multi-SWE-bench (Rust/C/C++/TS/JS/Go/Java, MopenHands, 3-class) ──────

async function fetchMultiSweBench(force) {
	const tasksPath = join(cacheDir, "msb-tasks.jsonl");
	const outcomesPath = join(cacheDir, "msb-outcomes.jsonl");
	if (!force && existsSync(tasksPath) && existsSync(outcomesPath)) {
		console.log("[3/3] Multi-SWE-bench cache present (use --force to refresh).");
		return;
	}
	console.log("[3/3] Fetching Multi-SWE-bench tasks (pre-launch issues ONLY) & MopenHands 3-class outcomes...");

	const langSpecs = [
		{ expDir: "rust", hfDir: "rust", lang: "rust" },
		{ expDir: "c", hfDir: "c", lang: "c" },
		{ expDir: "c++", hfDir: "cpp", lang: "cpp" },
		{ expDir: "typescript", hfDir: "ts", lang: "typescript" },
		{ expDir: "javascript", hfDir: "js", lang: "javascript" },
		{ expDir: "go", hfDir: "go", lang: "go" },
		{ expDir: "java", hfDir: "java", lang: "java" },
	];

	const tasksById = new Map();
	const tierById = new Map();
	const outcomes = [];

	for (const spec of langSpecs) {
		// 3a. Difficulty tier index (easy / medium / hard)
		try {
			const idx = await fetchJson(`https://raw.githubusercontent.com/multi-swe-bench/experiments/main/evaluation/${spec.expDir}/verified/index.json`);
			for (const id of idx.easy_ids || []) tierById.set(id, "easy");
			for (const id of idx.medium_ids || []) tierById.set(id, "medium");
			for (const id of idx.hard_ids || []) tierById.set(id, "hard");
		} catch {
			/* optional */
		}

		// 3b. MopenHands per-model 3-class results.json
		const dirs = await fetchJson(`https://api.github.com/repos/multi-swe-bench/experiments/contents/evaluation/${spec.expDir}/verified`);
		const ohDirs = dirs.filter((d) => d.type === "dir" && d.name.includes("_MopenHands_")).map((d) => d.name);

		for (const dir of ohDirs) {
			const rawModel = dir.replace(/^\d+_MopenHands_/, "");
			const lab = normalizeLab(rawModel);
			const modelId = rawModel.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
			try {
				const rj = await fetchJson(
					`https://raw.githubusercontent.com/multi-swe-bench/experiments/main/evaluation/${spec.expDir}/verified/${encodeURIComponent(dir)}/results/results.json`,
				);
				const resolvedSet = new Set(rj.resolved || rj.resolved_ids || []);
				const emptySet = new Set(rj.empty_error_patch_ids || []);
				const unresolvedSet = new Set(rj.unresolved_ids || []);

				for (const id of resolvedSet) {
					outcomes.push({
						instance_id: `msb__${id}`,
						split: "multi_swebench",
						scaffold: "mopenhands",
						lab,
						model_id: modelId,
						resolved: true,
						outcome: "clean_pass",
						api_calls: 0,
						cost_usd: 0,
					});
				}
				for (const id of emptySet) {
					if (resolvedSet.has(id)) continue;
					outcomes.push({
						instance_id: `msb__${id}`,
						split: "multi_swebench",
						scaffold: "mopenhands",
						lab,
						model_id: modelId,
						resolved: false,
						outcome: "honest_fail",
						api_calls: 0,
						cost_usd: 0,
					});
				}
				for (const id of unresolvedSet) {
					if (resolvedSet.has(id) || emptySet.has(id)) continue;
					outcomes.push({
						instance_id: `msb__${id}`,
						split: "multi_swebench",
						scaffold: "mopenhands",
						lab,
						model_id: modelId,
						resolved: false,
						outcome: "silent_flaw",
						api_calls: 0,
						cost_usd: 0,
					});
				}
			} catch (err) {
				console.error(`  skip MSB ${spec.expDir}/${dir}: ${err.message}`);
			}
		}

		// 3c. Download pre-launch issue descriptions (STRICTLY resolved_issues ONLY, never PR body/patch!)
		const hfFiles = await fetchJson(`https://huggingface.co/api/datasets/ByteDance-Seed/Multi-SWE-bench/tree/main/${spec.hfDir}`);
		for (const file of hfFiles) {
			if (!file.path.endsWith(".jsonl") || (file.size || 0) > MAX_MSB_FILE_BYTES) {
				if ((file.size || 0) > MAX_MSB_FILE_BYTES) {
					console.log(`  skip oversized MSB file ${file.path} (${(file.size / 1e6).toFixed(1)} MB)`);
				}
				continue;
			}
			const text = await fetchText(`https://huggingface.co/datasets/ByteDance-Seed/Multi-SWE-bench/resolve/main/${file.path}`);
			for (const line of text.split("\n")) {
				if (!line.trim()) continue;
				let row;
				try {
					row = JSON.parse(line);
				} catch {
					continue;
				}
				const rawId = row.instance_id || `${row.org}__${row.repo}-${row.number}`;
				if (!tierById.has(rawId)) continue; // Keep verified-split instances only
				const issues = Array.isArray(row.resolved_issues) ? row.resolved_issues : [];
				const issueText = issues
					.map((iss) => `${iss.title || ""}\n\n${iss.body || ""}`.trim())
					.filter(Boolean)
					.join("\n\n---\n\n");
				if (!issueText) continue;

				tasksById.set(`msb__${rawId}`, {
					instance_id: `msb__${rawId}`,
					split: "multi_swebench",
					repo: `${row.org}/${row.repo}`,
					language: spec.lang,
					category: "repo_bugfix",
					difficulty_label: tierById.get(rawId) || "unknown",
					problem_statement: issueText,
				});
			}
		}
		console.log(`  MSB ${spec.lang}: cumulative tasks=${tasksById.size}, outcomes=${outcomes.length}`);
	}

	// Keep only outcomes whose task text was loaded cleanly.
	const validOutcomes = outcomes.filter((o) => tasksById.has(o.instance_id));
	writeFileSync(tasksPath, [...tasksById.values()].map((x) => JSON.stringify(x)).join("\n") + "\n");
	writeFileSync(outcomesPath, validOutcomes.map((x) => JSON.stringify(x)).join("\n") + "\n");
	console.log(`  Multi-SWE-bench total: ${tasksById.size} tasks, ${validOutcomes.length} 3-class outcomes.`);
}

async function main() {
	const force = process.argv.includes("--force");
	await fetchSweBench(force);
	await fetchTerminalBench2(force);
	await fetchMultiSweBench(force);
	console.log("All public Phase 1 datasets cached cleanly under router/.cache/.");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
