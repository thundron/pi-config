/**
 * subagents — pi extension that ports OpenAI Codex's `multi_agents` tool
 * family + `agent-graph-store` topology to pi as a model-driven orchestrator.
 *
 * The parent pi session dispatches sub-agents *as part of its own reasoning*
 * by calling tools (codex's design), instead of being driven externally by a
 * Python supervisor reading a static manifest (the legacy `pi-fleet` design).
 *
 * Naming follows industry standards (Anthropic Claude Code "Subagents";
 * codex `/subagents` slash command). The orchestrator's on-disk state dir
 * is still rooted at `~/.pi/fleet/runs/` so the legacy `pi-fleet status`
 * Python CLI keeps working against runs created by this extension.
 *
 * Because pi doesn't expose in-process agent threads (codex does — they
 * share one Rust process), the port implements sub-agents as child `pi
 * -p --mode json` subprocesses. This sidesteps the upstream `--mode rpc`
 * stream-handling bug and gives the same isolation pi-fleet has, while
 * exposing codex's well-typed tool API to the parent agent.
 *
 * Primitives composed (from pi's extension API):
 *   - pi.registerTool({ name: "subagent_spawn",  … })   — dispatch a sub-agent
 *   - pi.registerTool({ name: "subagent_wait",   … })   — block on sub-agents
 *   - pi.registerTool({ name: "subagent_list",   … })   — introspect topology
 *   - pi.registerTool({ name: "subagent_close",  … })   — graceful close (SIGTERM)
 *   - pi.registerCommand("subagents", …)                — human-facing CLI:
 *       /subagents, /subagents ls, /subagents abort [id|all], /subagents fire <manifest>
 *   - node:child_process.spawn — child pi lifecycle
 *   - ctx.ui.setStatus("subagents", …) — footer visibility
 *
 * Codex mapping (codex-rs/core/src/tools/handlers/multi_agents/*):
 *   spawn        → subagent_spawn
 *   wait         → subagent_wait
 *   close_agent  → subagent_close
 *   send_input   → DEFERRED (requires live IPC; reinstate when pi --mode rpc lands fix)
 *   resume_agent → DEFERRED (subprocess model: re-spawn from saved instruction instead)
 *
 * State layout (back-compat with the legacy `pi-fleet status` Python CLI):
 *   ~/.pi/fleet/runs/<run-id>/
 *     run.json              # { runId, createdAt, parentSessionId, source: "fleet-mode" }
 *     agents/<agentId>/
 *       agent.json          # frozen spawn options
 *       instruction.md      # the brief, frozen
 *       pi.pid              # child process pid
 *       events.jsonl        # raw JSONL stream from child stdout (.zst once settled)
 *       stderr.log          # child stderr
 *       state.json          # live status snapshot (read by /fleet)
 *       result.md           # final assistant text once child exits
 *
 * Each child disables extension discovery and explicitly loads only guardian.ts
 * for role capabilities, guardrails, /done, /halt, and banned-phrase scanning.
 * This is the executable boundary that prevents recursive sub-agent spawning.
 *
 * Author: pi self-replication exercise — codex-rs/core/src/tools/handlers/multi_agents/
 * License: MIT
 */

import { spawn as spawnProc, type ChildProcess } from "node:child_process";
import {
	appendFileSync,
	createReadStream,
	createWriteStream,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { lstat, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { constants as zlibConstants, createZstdCompress, createZstdDecompress } from "node:zlib";
import { execFile as execFileCb } from "node:child_process";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
	DEFAULT_MULTI_AGENT_MODE,
	modeLabel,
	multiAgentModeText,
	parseMultiAgentMode,
	type MultiAgentMode,
} from "./lib/multi-agent-mode.ts";
import {
	MAX_STREAMING_EVENT_BYTES,
	MAX_SUBAGENT_TIMEOUT_MS,
	SUBAGENT_THINKING_LEVELS,
	buildSubagentChildArgv,
	createEventLogFilter,
	isEventLogSettled,
	normalizeSubagentTimeoutMs,
	resolveChildModel,
	resolveChildThinking,
	shouldTimeoutAgent,
	type EventLogAction,
	type SubagentThinkingLevel,
} from "./lib/subagent-safety.ts";

import { assertClosable, createPortfolio, dispatch, recordMilestone, retryBlocked, type Portfolio } from "./lib/portfolio.ts";
import { loadPortfolioDesign } from "./lib/portfolio-input.ts";
import { portfolioCommit, runPortfolioAcceptance, type AcceptanceEvidence } from "./lib/portfolio-acceptance.ts";
import { checkpointPortfolio, restorePortfolioCheckpoint } from "./lib/portfolio-recovery.ts";
import { MAX_PORTFOLIO_TURNS, portfolioFrontier, portfolioWakeKey } from "./lib/portfolio-continuation.ts";
import { revisePortfolio } from "./lib/portfolio-revision.ts";
import { readPortfolioProgress } from "./lib/portfolio-progress.ts";
import { verifyPortfolioDiff } from "./lib/portfolio-diff.ts";
import { captureGoalWorkerUsage } from "./lib/goal-worker-usage.ts";
import {
	buildSubagentPassiveRouteContext,
	checkSubagentProviderAuth,
	createSessionTrajectoryTracker,
	evaluateSubagentRunawayLimit,
	isSubagentAuthError,
	isSubagentPolicyRefusal,
	previewSubagentRoute,
	recordSubagentProviderHealth,
	recordSubagentRouteOutcome,
	resolveAutoSubagentRoute,
	type AutoRouteOutcome,
	type LiveRegistryModel,
	type LiveRunawayVerdict,
} from "./lib/subagent-router.ts";

// Use argv, not shell quoting (cmd.exe takes single quotes literally).
// Isolate from the parent's Windows console and close stdin immediately so git
// cannot inherit/clobber console mode or prompt on CONIN$.
function git(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolveGit, rejectGit) => {
		const child = execFileCb(
			"git",
			args,
			{
				cwd,
				windowsHide: true,
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			},
			(err, stdout, stderr) => {
				if (err) rejectGit(err);
				else resolveGit({ stdout, stderr });
			},
		);
		child.stdin?.end();
	});
}

function killChildTree(child: ChildProcess, signal: NodeJS.Signals): boolean {
	const pid =
		typeof child.pid === "number" && child.pid > 0 && typeof child.spawnfile === "string"
			? child.pid
			: undefined;
	if (process.platform === "win32" && pid) {
		try {
			const sysRoot = process.env.SystemRoot || "C:\\Windows";
			const taskkill = join(sysRoot, "System32", "taskkill.exe");
			// Do not race child.kill() against taskkill /T: terminating the parent
			// first can cause taskkill to miss grandchildren. Use cwd=sysRoot so
			// taskkill never pins a worktree directory handle.
			const killer = spawnProc(taskkill, ["/F", "/T", "/PID", String(pid)], {
				cwd: sysRoot,
				stdio: "ignore",
				windowsHide: true,
			});
			const fallback = () => {
				try {
					child.kill(signal);
				} catch {
					/* already exited */
				}
			};
			killer.once("error", fallback);
			killer.once("exit", (code) => {
				if (code !== 0) fallback();
			});
			return true;
		} catch {
			/* best-effort tree kill; fall back to child.kill below */
		}
	} else if (process.platform !== "win32" && pid) {
		try {
			process.kill(-pid, signal);
			return true;
		} catch {
			/* process group already gone or unavailable; fall back to child.kill below */
		}
	}
	return child.kill(signal);
}

// Opt in per worktree invocation, including the status Git runs internally
// during removal. Do not write to repository, global, or system config.
function worktreeGit(args: string[], cwd: string) {
	return git(process.platform === "win32" ? ["-c", "core.longPaths=true", ...args] : args, cwd);
}

/** Node's spawn() does not apply PATHEXT on Windows, so `spawn("pi")`
 * cannot launch npm's pi.cmd shim. Prefer this repo's Node wrapper there. */
function childPiInvocation(argv: string[]): { command: string; args: string[] } {
	if (process.platform !== "win32") return { command: "pi", args: argv };
	const wrapper = join(homedir(), ".local", "bin", "pi-wrapper.cjs");
	if (existsSync(wrapper)) return { command: process.execPath, args: [wrapper, ...argv] };
	const cli = process.env.APPDATA
		? join(process.env.APPDATA, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js")
		: "";
	if (cli && existsSync(cli)) return { command: process.execPath, args: [cli, ...argv] };
	return { command: "pi", args: argv };
}

// ─── Types ──────────────────────────────────────────────────────────────────

type AgentStatus =
	| "queued"
	| "starting"
	| "streaming"
	| "done"
	| "aborted"
	| "error";

interface MultiAgentModeEntry {
	mode: MultiAgentMode;
	t: number;
}

function findMultiAgentMode(ctx: ExtensionContext): MultiAgentMode {
	let mode: MultiAgentMode = DEFAULT_MULTI_AGENT_MODE;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom_message") continue;
		if (entry.customType !== "subagents/mode") continue;
		const details = entry.details as Partial<MultiAgentModeEntry>;
		if (details.mode === "proactive" || details.mode === "explicitRequestOnly") {
			mode = details.mode;
		}
	}
	return mode;
}

function normalizeSpawnArgs(raw: unknown): Record<string, unknown> {
	const input = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
	const out: Record<string, unknown> = { ...input };
	if (out.instruction === undefined && typeof input.message === "string") out.instruction = input.message;
	if (out.id === undefined && typeof input.task_name === "string") out.id = input.task_name;
	if (out.role === undefined && typeof input.agent_type === "string") out.role = input.agent_type;
	if (out.thinking === undefined && typeof input.reasoning_effort === "string") {
		out.thinking = input.reasoning_effort;
	}
	// Drop Codex-only aliases so the canonical TypeBox schema validates cleanly.
	delete out.message;
	delete out.task_name;
	delete out.agent_type;
	delete out.reasoning_effort;
	return out;
}

/** Codex's `multi_agents/spawn` arg shape, adapted for pi subprocesses. */
interface SpawnArgs {
	instruction: string;
	/** Optional human-readable label. If omitted, auto-assigned as agent-N. */
	id?: string;
	/** Working directory for the child. If `worktree_root` is set, a git worktree is auto-created. */
	cwd?: string;
	/** Auto-create a git worktree at `<root>/<runId>-<id>` and run the child there. */
	worktree_root?: string;
	/**
	 * Exceptional opt-out from automatic terminal cleanup. Ephemeral worktrees are
	 * removed by default as soon as a clean child exits; their branch/commit remains.
	 */
	retain_worktree?: boolean;
	/** Parent SHA / branch to base the worktree on. Defaults to HEAD. */
	parent_ref?: string;
	/** Model to use (overrides parent's default). */
	model?: string;
	/** Thinking level. */
	thinking?: SubagentThinkingLevel;
	/** Provider override. */
	provider?: string;
	/**
	 * Codex agent-role name (see guardian.ts). When set, the child's
	 * `guardian` extension loads `~/.pi/agent/roles/<role>.json` and layers
	 * its `developer_instructions` into the child's system prompt.
	 * codex source: codex-rs/core/src/agent/role.rs (apply_role_to_config)
	 */
	role?: string;
	/** Optional wall-clock limit, bounded to 1 second..24 hours. */
	timeout_ms?: number;
	/** Optional live runaway turn cap (1..500). */
	max_turns?: number;
	/** Optional live consecutive tool-error circuit breaker (1..50). */
	max_error_streak?: number;
	/** Optional verification command for `model: "auto"` (enables verified cascades & Stage-3 learning). */
	verify_cmd?: string;
	/** Optional cost ceiling in USD (routing filter under `model: "auto"` + live runtime spend kill switch). */
	budget_usd?: number;
	/** Allow safe verifier-gated UCB exploration of uncalibrated models under `model: "auto"`. */
	explore?: boolean;
	/** Include models listed under `avoid` in `model-routing.json` when using `model: "auto"`. */
	allow_avoid?: boolean;
	/** Bypass Channel-4 `recon_then_reroute` on ambiguous write briefs under `model: "auto"`. */
	skip_recon?: boolean;
	/** On `abstain_or_split`/`recon_then_reroute`, dispatch the safest eligible fallback instead of throwing. */
	fallback_on_abstain?: boolean;
	/** Extra raw pi CLI args. Use sparingly. */
	extra_args?: string[];
}

/** Persistent record per agent (mirrored to agent.json + state.json on disk). */
interface AgentRecord {
	id: string;
	runId: string;
	status: AgentStatus;
	instruction: string;
	cwd: string;
	worktree?: string;
	retainWorktree?: boolean;
	worktreeCleanedAt?: number;
	worktreeCleanupError?: string;
	model?: string;
	thinking?: string;
	provider?: string;
	role?: string;
	timeoutMs?: number;
	budgetUsd?: number;
	maxTurns?: number;
	maxErrorStreak?: number;
	deadlineAt?: number;
	timedOut: boolean;
	pid?: number;
	startedAt: number;
	endedAt?: number;
	turns?: number;
	toolCalls?: number;
	costUsd?: number;
	resultText?: string;
	errorMessage?: string;
	stopReason?: string;
	baseCommit?: string;
	deliveredCommit?: string;
	routeDecision?: string;
	routeMode?: string;
	routeReason?: string;
	verifyOk?: boolean;
	escalatedFrom?: string;
	extraArgs: string[];
}

/** In-memory handle for a live child + its accumulated state. */
interface LiveAgent {
	record: AgentRecord;
	child?: ChildProcess;
	/** Resolved when the child's agent_end event has been parsed (or it died). */
	completion: Promise<AgentRecord>;
	/** Set by the completion-watcher when it resolves. */
	complete: (rec: AgentRecord) => void;
	settled?: boolean;
	processExited?: boolean;
	exitCode?: number | null;
}

// ─── Constants ──────────────────────────────────────────────────────────────

const FLEET_HOME =
	process.env.PI_FLEET_HOME ?? join(homedir(), ".pi", "fleet");
const RUNS_DIR = join(FLEET_HOME, "runs");
const DEFAULT_MAX_CONCURRENCY = 16; // codex DEFAULT_AGENT_JOB_CONCURRENCY
const MAX_MAX_CONCURRENCY = 64; // codex MAX_AGENT_JOB_CONCURRENCY
const STATUS_KEY = "subagents";
const GUARDIAN_EXTENSION_PATH = join(
	homedir(),
	".pi",
	"agent",
	"extensions",
	"guardian.ts",
);
/** Marker stamped on every events.jsonl line so legacy pi-fleet replay still works. */
const EVENT_TIMESTAMP_FIELD = "_pi_fleet_t";
/** Settled logs are mostly repeated JSON; level 19 measured 11-14x on real runs. */
const EVENT_LOG_ZSTD_LEVEL = 19;
const EVENT_LOG_TEMP_RE = /^events\.jsonl\.zst\.[0-9a-f-]+\.tmp$/;

// ─── Time / id helpers ──────────────────────────────────────────────────────

function nowMs(): number {
	return Date.now();
}

function pad(n: number, w: number): string {
	const s = String(n);
	return s.length >= w ? s : "0".repeat(w - s.length) + s;
}

/** YYYYMMDD-HHMMSS — matches legacy pi-fleet run-id format. */
function makeRunId(name: string): string {
	const d = new Date();
	const stamp =
		`${d.getFullYear()}${pad(d.getMonth() + 1, 2)}${pad(d.getDate(), 2)}` +
		`-${pad(d.getHours(), 2)}${pad(d.getMinutes(), 2)}${pad(d.getSeconds(), 2)}`;
	const slug = name.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
	return slug ? `${stamp}-${slug}` : stamp;
}

// ─── Filesystem layout ──────────────────────────────────────────────────────

function runDir(runId: string): string {
	return join(RUNS_DIR, runId);
}

function agentDir(runId: string, agentId: string): string {
	return join(runDir(runId), "agents", agentId);
}

function ensureDir(p: string): void {
	if (!existsSync(p)) mkdirSync(p, { recursive: true });
}

function safeWriteJson(path: string, data: unknown): void {
	try {
		ensureDir(dirname(path));
		writeFileSync(path, JSON.stringify(data, null, 2));
	} catch {
		/* ignore — best-effort persistence */
	}
}

function safeAppendLine(path: string, line: string): void {
	try {
		ensureDir(dirname(path));
		appendFileSync(path, line.endsWith("\n") ? line : line + "\n");
	} catch {
		/* ignore */
	}
}

function safeReadJson<T>(path: string): T | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return undefined;
	}
}

function loadRoleSpec(role: string | undefined): { thinking?: unknown } | undefined {
	if (!role || !/^[a-zA-Z0-9_-]+$/.test(role)) return undefined;
	const piHome = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	const parsed = safeReadJson<unknown>(join(piHome, "roles", `${role}.json`));
	return parsed && typeof parsed === "object" ? (parsed as { thinking?: unknown }) : undefined;
}

function formatModelTag(rec: Pick<AgentRecord, "model" | "thinking">): string {
	const model = rec.model ?? "(default)";
	return rec.thinking ? `${model}:${rec.thinking}` : model;
}

function formatMetricsSummary(rec: AgentRecord, now = nowMs()): string {
	const parts: string[] = [formatModelTag(rec)];
	const elapsedSec = Math.max(0, Math.round(((rec.endedAt ?? now) - rec.startedAt) / 1000));
	parts.push(`${elapsedSec}s`);
	if (rec.turns || rec.toolCalls) {
		const t = rec.turns ?? 0;
		const tools = rec.toolCalls ?? 0;
		parts.push(tools > 0 ? `${t}t/${tools}tools` : `${t}t`);
	}
	if (typeof rec.costUsd === "number" && Number.isFinite(rec.costUsd) && rec.costUsd > 0) {
		parts.push(`$${rec.costUsd.toFixed(4)}`);
	}
	return parts.join(" ");
}

function errorCode(error: unknown): unknown {
	return (error as { code?: unknown }).code;
}

/**
 * Replace a settled events.jsonl with events.jsonl.zst. The plain log is
 * removed only after the compressed copy decompresses to the same bytes.
 * Returns false when the plain log is gone, e.g. another parent compressed it.
 */
async function compressEventLog(path: string): Promise<boolean> {
	const packedPath = `${path}.zst`;
	const tempPath = `${packedPath}.${randomUUID()}.tmp`;
	const plain = createHash("sha256");
	const unpacked = createHash("sha256");
	try {
		await pipeline(
			createReadStream(path),
			async function* (chunks: AsyncIterable<Buffer>) {
				for await (const chunk of chunks) {
					plain.update(chunk);
					yield chunk;
				}
			},
			createZstdCompress({ params: { [zlibConstants.ZSTD_c_compressionLevel]: EVENT_LOG_ZSTD_LEVEL } }),
			createWriteStream(tempPath, { flags: "wx" }),
		);
		await pipeline(createReadStream(tempPath), createZstdDecompress(), async (chunks: AsyncIterable<Buffer>) => {
			for await (const chunk of chunks) unpacked.update(chunk);
		});
		if (unpacked.digest("hex") !== plain.digest("hex")) throw new Error(`${packedPath} does not round-trip`);
		await rename(tempPath, packedPath);
	} catch (error) {
		await rm(tempPath, { force: true });
		// Another compressor of this log finished first. On Windows that shows as
		// EPERM: its .zst cannot be replaced, nor its deleted log opened.
		if (errorCode(error) === "ENOENT" || (errorCode(error) === "EPERM" && existsSync(packedPath))) return false;
		throw error;
	}
	// force: a concurrent compressor of the same log may have removed it first.
	await rm(path, { force: true });
	return true;
}

// ─── Worktree helpers ───────────────────────────────────────────────────────

// A pre-existing path can be used as a cwd, but only a worktree we actually
// created in this process is disposable. Remember its identity, not just its name.
const ownedWorktrees = new Map<string, { repoRoot: string; checkoutPath: string; gitDir: string }>();

/**
 * Ensure a git worktree exists at <root>/<runId>-<agentId> based on parentRef
 * (default: HEAD). Returns absolute worktree path. Safe to call when the
 * worktree already exists.
 */
async function ensureWorktree(
	root: string,
	runId: string,
	agentId: string,
	parentRef: string | undefined,
	repoRoot: string,
): Promise<string> {
	const absRoot = isAbsolute(root) ? root : resolve(repoRoot, root);
	const wtPath = join(absRoot, `${runId}-${agentId}`);
	if (existsSync(wtPath)) return wtPath;
	const branch = `fleet-mode/${runId}/${agentId}`;
	const ref = parentRef ?? "HEAD";
	ensureDir(absRoot);
	await worktreeGit(["worktree", "add", "-b", branch, wtPath, ref], repoRoot);
	ownedWorktrees.set(wtPath, {
		repoRoot,
		checkoutPath: await realpath(wtPath),
		gitDir: (await worktreeGit(["rev-parse", "--absolute-git-dir"], wtPath)).stdout,
	});
	return wtPath;
}

async function findRepoRoot(cwd: string): Promise<string> {
	try {
		const { stdout } = await worktreeGit(["rev-parse", "--show-toplevel"], cwd);
		return stdout.trim();
	} catch {
		return cwd;
	}
}

// Git for Windows 2.42 can recurse through directory junctions when deleting
// even an ignored directory. Refuse linked entries rather than trusting that
// Git will unlink them without modifying anything outside the checkout.
async function checkWindowsWorktreeLinks(root: string): Promise<void> {
	const dirs = [root];
	while (dirs.length) {
		const dir = dirs.pop()!;
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isSymbolicLink()) {
				throw new Error(`cannot safely remove worktree with a junction or symbolic link: ${path}`);
			}
			if (entry.isDirectory()) dirs.push(path);
		}
	}
}

/**
 * Remove an extension-created ephemeral worktree after the child exits.
 *
 * A worktree is safe to remove when it holds no *meaningful* uncommitted work:
 * committed work survives on its fleet branch (available for cherry-pick), and
 * gitignored build output (`target/`, `node_modules/`, `dist/`, …) is treated
 * as disposable. Uncommitted tracked changes or new untracked source files
 * fail closed — the worktree is retained and `worktreeCleanupError` is set so
 * the caller can integrate or discard the work deliberately.
 */
async function cleanupEphemeralWorktree(rec: AgentRecord): Promise<void> {
	if (!rec.worktree || rec.retainWorktree || rec.worktreeCleanedAt) return;
	try {
		const owned = ownedWorktrees.get(rec.worktree);
		if (!owned) throw new Error(`not removing a pre-existing worktree or directory: ${rec.worktree}`);
		const entry = await lstat(rec.worktree).catch((err) => {
			if (err.code === "ENOENT") return undefined;
			throw err;
		});
		// Already gone (e.g. removed manually): no checkout left to delete.
		if (!entry) {
			ownedWorktrees.delete(rec.worktree);
			rec.worktreeCleanedAt = nowMs();
			rec.worktreeCleanupError = undefined;
			return;
		}
		if (
			!entry.isDirectory() ||
			(await realpath(rec.worktree)) !== owned.checkoutPath ||
			(await worktreeGit(["rev-parse", "--absolute-git-dir"], rec.worktree)).stdout !== owned.gitDir
		) {
			throw new Error(`worktree identity changed; not removing ${rec.worktree}`);
		}
		// Ignored build output is disposable; tracked and untracked work is not.
		const { stdout: status, stderr } = await worktreeGit(
			["status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none"],
			rec.worktree,
		);
		if (stderr.trim()) throw new Error(`cannot verify worktree status: ${stderr.trim()}`);
		if (status.trim()) {
			throw new Error(
				`uncommitted work in ${rec.worktree}; commit it to the fleet branch, ` +
					"or pass retain_worktree to keep it, then remove it deliberately",
			);
		}
		if (process.platform === "win32") await checkWindowsWorktreeLinks(owned.checkoutPath);
		// Git removes ignored output without --force and rechecks for local
		// changes itself. Do not prune (that would touch other worktree records).
		await worktreeGit(["worktree", "remove", "--", owned.checkoutPath], owned.repoRoot);
		ownedWorktrees.delete(rec.worktree);
		rec.worktreeCleanedAt = nowMs();
		rec.worktreeCleanupError = undefined;
	} catch (err) {
		rec.worktreeCleanupError = err instanceof Error ? err.message : String(err);
	}
}

// ─── Concurrency cap ────────────────────────────────────────────────────────

/** Simple promise-based semaphore. Codex uses futures::FuturesUnordered with a Semaphore. */
class Semaphore {
	private waiters: Array<() => void> = [];
	private active = 0;
	private max: number;
	constructor(initial: number) {
		this.max = initial;
	}
	acquire(): Promise<void> {
		return new Promise<void>((resolve) => {
			this.waiters.push(resolve);
			this.drain();
		});
	}
	release(): void {
		this.active -= 1;
		this.drain();
	}
	resize(newMax: number): void {
		this.max = newMax;
		this.drain();
	}
	private drain(): void {
		while (this.active < this.max) {
			const next = this.waiters.shift();
			if (!next) return;
			// Reserve the lease before the waiting caller resumes.
			this.active += 1;
			next();
		}
	}
}

// ─── Tool schemas (codex-faithful) ─────────────────────────────────────────

const SpawnParams = Type.Object({
	instruction: Type.String({
		description:
			"The brief / task for the sub-agent. This becomes the sub-agent's user prompt.",
	}),
	id: Type.Optional(
		Type.String({
			description:
				"Optional human-readable agent id (e.g. 'P73'). Auto-assigned as agent-N if omitted.",
		}),
	),
	cwd: Type.Optional(
		Type.String({
			description:
				"Working directory for the sub-agent. Defaults to the parent's cwd unless worktree_root is set.",
		}),
	),
	worktree_root: Type.Optional(
		Type.String({
			description:
				"If set, creates a git worktree at <worktree_root>/<runId>-<id> and runs the sub-agent there. Clean terminal worktrees are removed automatically by default; their branch and commits remain.",
		}),
	),
	retain_worktree: Type.Optional(
		Type.Boolean({
			description:
				"Exceptional opt-out from automatic terminal worktree cleanup. Defaults to false; use only for an explicitly long-lived worktree.",
		}),
	),
	parent_ref: Type.Optional(
		Type.String({
			description: "Git ref to base the worktree on. Defaults to HEAD.",
		}),
	),
	model: Type.String({
		minLength: 1,
		maxLength: 512,
		description:
			"Required: choose a task-appropriate model (bare ID on active provider, provider/id, or \"auto\" for the Zig/WASM Bayesian IRT router). " +
			"Codex: gpt-6.2-sol (medium default workhorse, low for explorer/routine), gpt-6-luna (awaiter/non-code only), gpt-6.2-astra (hardest open-ended). " +
			"Anthropic: claude-opus-5-5 (medium core), claude-sonnet-5-5 (low explorer/routine, medium standard), claude-haiku-5-5 (low awaiter/triage), claude-fable-5-2 (hardest open-ended).",
	}),
	thinking: Type.Optional(
		StringEnum(SUBAGENT_THINKING_LEVELS, {
			description:
				"Child thinking level. When omitted, uses the role's default thinking if defined (awaiter/explorer: low, worker: medium), otherwise settings.json defaultThinkingLevel.",
		}),
	),
	provider: Type.Optional(Type.String({ description: "Override the active session provider. Omit to prefer that provider." })),
	role: Type.Optional(
		Type.String({
			description:
				"Agent-role name (codex port). Loads ~/.pi/agent/roles/<name>.json, injects its developer instructions, and enforces its tool allowlist. Unknown or malformed named roles fail closed.",
		}),
	),
	timeout_ms: Type.Optional(
		Type.Integer({
			minimum: 1000,
			maximum: 86_400_000,
			description: "Optional child runtime limit in milliseconds. Omit for no runtime limit.",
		}),
	),
	max_turns: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 500,
			description: "Optional live runaway turn cap (1..500). Terminates the sub-agent before exceeding this turn count.",
		}),
	),
	max_error_streak: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 50,
			description: "Optional consecutive tool-error circuit breaker (1..50). Terminates a stalled sub-agent after this many consecutive tool errors.",
		}),
	),
	verify_cmd: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: 2048,
			description:
				"Optional verification command run in the child cwd after exit. Under model: \"auto\", enables verified two-stage cascades and Stage-3 online posterior updates.",
		}),
	),
	budget_usd: Type.Optional(
		Type.Number({
			minimum: 0.001,
			maximum: 1000,
			description: "Optional max USD budget: filters routing candidates under model: \"auto\" and enforces a live runtime spend kill switch.",
		}),
	),
	explore: Type.Optional(
		Type.Boolean({
			description: "Allow safe verifier-gated UCB trial of uncalibrated models under model: \"auto\".",
		}),
	),
	allow_avoid: Type.Optional(
		Type.Boolean({
			description: "Allow models listed under avoid in model-routing.json under model: \"auto\".",
		}),
	),
	skip_recon: Type.Optional(
		Type.Boolean({
			description: "Skip Channel-4 recon_then_reroute check on ambiguous write briefs under model: \"auto\".",
		}),
	),
	fallback_on_abstain: Type.Optional(
		Type.Boolean({
			description: "On abstain_or_split / recon_then_reroute under model: \"auto\", run the safest eligible fallback instead of throwing.",
		}),
	),
	extra_args: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Additional raw pi CLI args. Extension-loading flags are rejected so children cannot restore recursive spawning.",
		}),
	),
});

const WaitParams = Type.Object({
	wait_for: Type.Optional(StringEnum(["all", "any"] as const, {
		description: "Wait for all named agents (default), or return when any named agent settles. For rolling scheduling pass only uncollected IDs.",
	})),
	agent_ids: Type.Array(Type.String(), {
		description: "Agent ids to wait for. Pass an empty array or omit to wait for all live agents.",
	}),
	timeout_ms: Type.Optional(
		Type.Number({
			description: "Max time to block (default: no timeout). On timeout, partial results are returned.",
		}),
	),
});

const CloseParams = Type.Object({
	agent_ids: Type.Array(Type.String(), {
		description: "Agent ids to close. Pass ['all'] to close every live agent.",
	}),
});

const ListParams = Type.Object({
	status_filter: Type.Optional(
		StringEnum(["queued", "starting", "streaming", "done", "aborted", "error"] as const),
	),
});

// ─── Extension entrypoint ───────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	// One fleet run-id per pi session. Created lazily on first spawn so sessions
	// that never use the tools don't litter ~/.pi/fleet/runs/.
	let runId: string | undefined;
	let parentSessionId: string | undefined;
	let nextAutoId = 1;

	const live = new Map<string, LiveAgent>();
	type OpenPortfolio = { state: Portfolio; agents: Map<string, string>; cwd: string; evidence?: AcceptanceEvidence };
	let portfolio: OpenPortfolio | undefined;
	type Continuation = { remaining: number; seen: Set<string>; ctx: ExtensionContext };
	let continuation: Continuation | undefined;
	const portfolioControl = globalThis as { __piPausePortfolioContinuation?: () => void };
	const disarmPortfolio = () => { continuation = undefined; };
	portfolioControl.__piPausePortfolioContinuation = disarmPortfolio;
	const savePortfolio = (current: OpenPortfolio) => {
		pi.appendEntry("portfolio/checkpoint", checkpointPortfolio(current.state, current.cwd, current.evidence));
	};
	let portfolioSequence = 0;
	const portfolioGeneration = randomUUID().slice(0, 12);
	let startingUnmanaged = 0;
	const portfolioTool = "portfolio_dispatch";
	const portfolioStatusKey = "portfolio";
	const semaphore = new Semaphore(DEFAULT_MAX_CONCURRENCY);
	let currentCap = DEFAULT_MAX_CONCURRENCY;
	let sessionShuttingDown = false;
	let multiAgentMode: MultiAgentMode = DEFAULT_MULTI_AGENT_MODE;
	const trajectory = createSessionTrajectoryTracker();
	const pendingToolMeta = new Map<string, { path?: string; command?: string }>();
	const MAX_PENDING_TOOL_META = 128;

	function runVerifyCmd(verifyCmd: string, cwd: string, timeoutMs = 120_000): Promise<{ ok: boolean; detail: string }> {
		return new Promise((resolveVerify) => {
			const child = spawnProc(verifyCmd, {
				cwd,
				shell: true,
				stdio: ["ignore", "pipe", "pipe"],
				detached: process.platform !== "win32",
				windowsHide: true,
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			});
			let tail = "";
			let timedOut = false;
			let forceKill: ReturnType<typeof setTimeout> | undefined;
			const timer = setTimeout(() => {
				timedOut = true;
				killChildTree(child, "SIGTERM");
				forceKill = setTimeout(() => killChildTree(child, "SIGKILL"), 3_000);
			}, timeoutMs);
			const onData = (chunk: string) => { tail = (tail + chunk).slice(-2048); };
			child.stdout?.setEncoding("utf8");
			child.stderr?.setEncoding("utf8");
			child.stdout?.on("data", onData);
			child.stderr?.on("data", onData);
			child.once("error", (err) => {
				clearTimeout(timer);
				if (forceKill) clearTimeout(forceKill);
				resolveVerify({ ok: false, detail: err.message });
			});
			child.once("close", (code) => {
				clearTimeout(timer);
				if (forceKill) clearTimeout(forceKill);
				resolveVerify({
					ok: !timedOut && code === 0,
					detail: timedOut ? `verify command exceeded ${timeoutMs}ms` : tail.trim() || `exit ${code ?? "null"}`,
				});
			});
		});
	}

	function wakePortfolio(): void {
		const armed = continuation;
		const current = portfolio;
		if (sessionShuttingDown || !armed || !current || armed.remaining === 0) return;
		const { ctx } = armed;
		const compaction = (globalThis as { __piCompactionIntent?: { count: number } }).__piCompactionIntent;
		if (compaction?.count || !ctx.isIdle() || ctx.hasPendingMessages()) return;
		const enabled = pi.getActiveTools();
		if (!enabled.includes(portfolioTool) || !enabled.includes("subagent_wait") || !enabled.includes("subagent_spawn")) return;
		const settled = new Map<string, string>();
		for (const [agent, item] of current.agents) {
			if (live.get(agent)?.settled) settled.set(item, agent);
		}
		const frontier = portfolioFrontier(current.state, settled);
		const key = portfolioWakeKey(frontier);
		if (!key || armed.seen.has(key)) return;
		armed.seen.add(key);
		armed.remaining -= 1;
		try {
			pi.sendMessage({ customType: "portfolio/continue", display: false,
				content: `Portfolio revision ${current.state.design.revision}: ${key}\nAct on the listed frontier: collect settled workers, dispatch independent ready work, or integrate collected results. No new scope. Report concrete blockers and do not claim closure without acceptance.`,
			}, { triggerTurn: true, deliverAs: "followUp" });
		} catch (error) {
			continuation = undefined;
			ctx.ui.notify(`Portfolio continuation paused: ${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	}

	const recomputeMode = (ctx: ExtensionContext): void => {
		multiAgentMode = findMultiAgentMode(ctx);
	};

	// ─── Footer ────────────────────────────────────────────────────────────

	const refreshFooter = (ctx: ExtensionContext): void => {
		// A detached child can finish after Pi has invalidated its tool context.
		if (sessionShuttingDown || !ctx.hasUI) return;
		if (live.size === 0) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const counts: Record<string, number> = {};
		for (const a of live.values()) counts[a.record.status] = (counts[a.record.status] ?? 0) + 1;
		const parts: string[] = [];
		const order: AgentStatus[] = ["streaming", "starting", "queued", "done", "aborted", "error"];
		for (const s of order) if (counts[s]) parts.push(`${counts[s]}${s[0]}`);
		ctx.ui.setStatus(STATUS_KEY, `👥 ${parts.join(" ")}`);
	};

	// ─── Run + agent bootstrapping ─────────────────────────────────────────

	const ensureRun = (ctx: ExtensionContext): string => {
		if (runId) return runId;
		const sessionName = ctx.sessionManager.getSessionName() ?? "session";
		runId = makeRunId(sessionName);
		parentSessionId = ctx.sessionManager.getSessionId();
		const rd = runDir(runId);
		ensureDir(rd);
		safeWriteJson(join(rd, "run.json"), {
			runId,
			createdAt: nowMs(),
			parentSessionId,
			source: "fleet-mode",
			version: 1,
		});
		return runId;
	};

	const persistAgent = (rec: AgentRecord): void => {
		const ad = agentDir(rec.runId, rec.id);
		safeWriteJson(join(ad, "agent.json"), rec);
		safeWriteJson(join(ad, "state.json"), {
			status: rec.status,
			pid: rec.pid,
			startedAt: rec.startedAt,
			endedAt: rec.endedAt,
			model: rec.model,
			thinking: rec.thinking,
			stopReason: rec.stopReason,
			errorMessage: rec.errorMessage,
		});
		if (rec.pid !== undefined) {
			try {
				writeFileSync(join(ad, "pi.pid"), `${rec.pid}\n`);
			} catch {
				/* ignore */
			}
		}
		if (rec.resultText) {
			try {
				writeFileSync(join(ad, "result.md"), rec.resultText);
			} catch {
				/* ignore */
			}
		}
	};

	// ─── Spawn one child pi subprocess ─────────────────────────────────────

	const spawnAgent = async (
		ctx: ExtensionContext,
		args: SpawnArgs,
		launch?: { cwd: string; signal?: AbortSignal; base: string; claims: readonly string[] },
	): Promise<AgentRecord> => {
		// Validate before creating run state or a worktree.
		const timeoutMs = normalizeSubagentTimeoutMs(args.timeout_ms);
		if (args.max_turns !== undefined && (!Number.isInteger(args.max_turns) || args.max_turns < 1 || args.max_turns > 500)) {
			throw new Error("max_turns must be an integer between 1 and 500");
		}
		if (
			args.max_error_streak !== undefined &&
			(!Number.isInteger(args.max_error_streak) || args.max_error_streak < 1 || args.max_error_streak > 50)
		) {
			throw new Error("max_error_streak must be an integer between 1 and 50");
		}
		if (
			args.budget_usd !== undefined &&
			(typeof args.budget_usd !== "number" || !Number.isFinite(args.budget_usd) || args.budget_usd < 0.001 || args.budget_usd > 1000)
		) {
			throw new Error("budget_usd must be a number between 0.001 and 1000");
		}
		if (typeof args.model !== "string" || !args.model.trim()) throw new Error("Choose a model explicitly before spawning a subagent");
		for (const arg of args.extra_args ?? []) {
			if (/^--(?:model|models|provider)(?:=|$)/.test(arg)) throw new Error("Choose the worker model through model and provider, not extra_args");
		}
		const sessionCwd = launch?.cwd ?? ctx.cwd;
		const previewCwd = args.cwd ? (isAbsolute(args.cwd) ? args.cwd : resolve(sessionCwd, args.cwd)) : sessionCwd;

		let model: string | undefined;
		let provider: string | undefined;
		let thinking: SubagentThinkingLevel | undefined;
		let autoMeta: (Extract<AutoRouteOutcome, { ok: true }> & { verifyCmd?: string }) | undefined;
		let passiveSnap: ReturnType<typeof trajectory.snapshot> | undefined;

		const captureTrajectorySnapshot = () => {
			const usage = ctx.getContextUsage?.();
			const ctxFillRatio =
				usage && typeof usage.tokens === "number" && typeof usage.contextWindow === "number" && usage.contextWindow > 0
					? usage.tokens / usage.contextWindow
					: 0;
			return trajectory.snapshot(ctxFillRatio);
		};

		if (args.model.trim().toLowerCase() === "auto") {
			const snap = captureTrajectorySnapshot();
			const routed = resolveAutoSubagentRoute({
				instruction: args.instruction,
				role: args.role,
				cwd: previewCwd,
				hasWorktree: Boolean(args.worktree_root),
				provider: args.provider,
				thinking: args.thinking,
				verifyCmd: args.verify_cmd,
				budgetUsd: args.budget_usd,
				explore: args.explore,
				allowAvoid: args.allow_avoid,
				skipRecon: args.skip_recon,
				fallbackOnAbstain: args.fallback_on_abstain,
				sessionDigest: snap.sessionDigest,
				priorFailedCount: snap.priorFailedCount,
				fleetHome: FLEET_HOME,
				availableModels: ctx.modelRegistry?.getAvailable?.() as readonly LiveRegistryModel[] | undefined,
			});
			if (!routed.ok) throw new Error(routed.message);
			model = routed.model;
			provider = routed.provider;
			thinking = routed.thinking ?? resolveChildThinking(args.thinking, loadRoleSpec(args.role));
			autoMeta = { ...routed, verifyCmd: args.verify_cmd };
		} else {
			const resolved = resolveChildModel({ ...args, model: args.model.trim() }, ctx.model, ctx.modelRegistry);
			model = resolved.model;
			provider = resolved.provider;
			thinking = resolveChildThinking(args.thinking, loadRoleSpec(args.role));
			const auth = checkSubagentProviderAuth(provider, { fleetHome: FLEET_HOME });
			if (!auth.ready) {
				throw new Error(auth.reason || `Provider "${provider}" auth is ${auth.status}; run "pi auth login ${provider}".`);
			}
			passiveSnap = captureTrajectorySnapshot();
		}

		const rid = ensureRun(ctx);
		const id = args.id?.trim() || `agent-${nextAutoId++}`;
		if (live.has(id)) {
			throw new Error(`agent id "${id}" already in use in this run`);
		}
		const recordGoalUsage = captureGoalWorkerUsage(ctx, id);

		// Resolve cwd / worktree.
		let cwd = args.cwd ?? sessionCwd;
		let worktree: string | undefined;
		if (args.worktree_root) {
			const repoRoot = await findRepoRoot(sessionCwd);
			worktree = await ensureWorktree(args.worktree_root, rid, id, args.parent_ref, repoRoot);
			cwd = worktree;
		}
		if (!isAbsolute(cwd)) cwd = resolve(sessionCwd, cwd);

		const ad = agentDir(rid, id);
		ensureDir(ad);
		try {
			writeFileSync(join(ad, "instruction.md"), args.instruction);
		} catch {
			/* ignore */
		}

		const record: AgentRecord = {
			id,
			runId: rid,
			status: "queued",
			instruction: args.instruction,
			cwd,
			worktree,
			retainWorktree: args.retain_worktree ?? false,
			model,
			thinking,
			provider,
			role: args.role,
			timeoutMs,
			budgetUsd: args.budget_usd,
			maxTurns: args.max_turns,
			maxErrorStreak: args.max_error_streak,
			timedOut: false,
			startedAt: nowMs(),
			baseCommit: launch?.base,
			routeDecision: autoMeta?.routeResult.decision,
			routeMode: autoMeta?.routeResult.mode,
			routeReason: autoMeta?.routeResult.reason,
			extraArgs: args.extra_args ?? [],
		};
		persistAgent(record);

		let completeFn!: (rec: AgentRecord) => void;
		const completion = new Promise<AgentRecord>((resolveCompletion) => {
			completeFn = resolveCompletion;
		});

		const liveAgent: LiveAgent = {
			record,
			completion,
			complete: completeFn,
		};
		live.set(id, liveAgent);
		refreshFooter(ctx);

		// Capacity-respecting dispatch: queue under the semaphore, then run.
		(async () => {
			await semaphore.acquire();
			try {
				if (sessionShuttingDown || record.status === "aborted" || launch?.signal?.aborted) {
					record.status = "aborted";
					record.endedAt = nowMs();
					persistAgent(record);
					await cleanupEphemeralWorktree(record);
					persistAgent(record);
					return;
				}
				record.status = "starting";
				persistAgent(record);
				refreshFooter(ctx);

				if (!existsSync(GUARDIAN_EXTENSION_PATH)) {
					throw new Error(`guardian extension not found: ${GUARDIAN_EXTENSION_PATH}`);
				}

				const runChildAttempt = async (
					activeProvider: string | undefined,
					activeModel: string | undefined,
					activeThinking: string | undefined,
					eventsPath: string,
					stderrPath: string,
					limits: { budgetUsd?: number; maxTurns?: number; maxErrorStreak?: number },
				): Promise<{ exitCode: number | null; status: AgentStatus; authFailed: boolean; policyRefused: boolean; stopReason?: string }> => {
					const argv = buildSubagentChildArgv({
						instruction: record.instruction,
						guardianPath: GUARDIAN_EXTENSION_PATH,
						model: activeModel,
						thinking: activeThinking,
						provider: activeProvider,
						extraArgs: record.extraArgs,
					});
					// Strip PI_GUARDIAN_LOADED so the child's guardian.ts isn't disabled.
					const {
						PI_GUARDIAN_LOADED: _drop,
						PI_PORTFOLIO_PROGRESS_FILE: _progress,
						PI_WRAPPER_HOPS: _hops,
						...inheritedEnv
					} = process.env;
					void _drop;
					void _progress;
					void _hops;
					const invocation = childPiInvocation(argv);
					const child = spawnProc(invocation.command, invocation.args, {
						cwd: record.cwd,
						stdio: ["ignore", "pipe", "pipe"],
						detached: process.platform !== "win32",
						windowsHide: true,
						env: {
							...inheritedEnv,
							PI_NO_SPOOF: process.env.PI_NO_SPOOF ?? "0",
							// guardian.ts (new codex-shaped name) picks these up
							PI_GUARDIAN_RUN_ID: rid,
							PI_GUARDIAN_AGENT_ID: id,
							PI_GUARDIAN_RUN_DIR: runDir(rid),
							PI_GUARDIAN_AGENT_DIR: ad,
							...(launch ? { PI_PORTFOLIO_PROGRESS_FILE: join(ad, "portfolio-progress.json") } : {}),
							...(record.role ? { PI_GUARDIAN_ROLE: record.role } : {}),
							// legacy PI_FLEET_* aliases for back-compat with pi-fleet's
							// Python supervisor.
							PI_FLEET_RUN_ID: rid,
							PI_FLEET_AGENT_ID: id,
							PI_FLEET_STATE_DIR: runDir(rid),
							PI_FLEET_AGENT_DIR: ad,
						},
					});
					record.pid = child.pid;
					record.status = "streaming";
					liveAgent.child = child;
					persistAgent(record);
					refreshFooter(ctx);

					let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
					let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
					let runawayTrigger: LiveRunawayVerdict | undefined;
					let stderrTail = "";
					let liveTurns = 0;
					let liveCostUsd = 0;
					let liveErrorStreak = 0;
					const hasLiveLimits =
						limits.budgetUsd !== undefined || limits.maxTurns !== undefined || limits.maxErrorStreak !== undefined;

					const checkRunaway = (state: { costUsd: number; turns: number; errorStreak: number }) => {
						if (!hasLiveLimits || runawayTrigger || record.timedOut || record.status === "aborted") return;
						const verdict = evaluateSubagentRunawayLimit(state, limits);
						if (verdict.stop) {
							runawayTrigger = verdict;
							record.stopReason = verdict.status;
							record.errorMessage = verdict.reason;
							persistAgent(record);
							killChildTree(child, "SIGTERM");
							if (!forceKillTimer) {
								forceKillTimer = setTimeout(() => {
									if (shouldTimeoutAgent(record.status)) killChildTree(child, "SIGKILL");
								}, 5_000);
							}
						}
					};

					attachStdoutWatcher(child, eventsPath, record, recordGoalUsage, stderrPath, (ev) => {
						if (!hasLiveLimits || runawayTrigger) return;
						if (ev.type === "message_end" && ev.message?.role === "assistant") {
							liveTurns += 1;
							const totalCost = ev.message.usage?.cost?.total;
							if (typeof totalCost === "number" && Number.isFinite(totalCost) && totalCost >= 0) {
								liveCostUsd += totalCost;
							}
							const willContinue = ev.message.stopReason === "toolUse";
							checkRunaway({
								costUsd: liveCostUsd,
								turns: willContinue ? liveTurns : Math.max(0, liveTurns - 1),
								errorStreak: liveErrorStreak,
							});
						} else if (ev.type === "tool_execution_start" || ev.type === "turn_start") {
							if (liveTurns > 0) {
								checkRunaway({ costUsd: liveCostUsd, turns: liveTurns, errorStreak: liveErrorStreak });
							}
						} else if (ev.type === "tool_execution_end") {
							liveErrorStreak = ev.isError ? liveErrorStreak + 1 : 0;
							checkRunaway({ costUsd: liveCostUsd, turns: liveTurns, errorStreak: liveErrorStreak });
						}
					});
					attachStderrWatcher(child, stderrPath, (chunk) => {
						stderrTail = (stderrTail + chunk).slice(-4096);
					});
					// "close" follows exit and the end of stdout, so the log is final.
					child.once("close", () => {
						compressEventLog(eventsPath).catch((error) => {
							safeAppendLine(stderrPath, `events compression failed: ${String(error)}`);
						});
					});

					if (timeoutMs !== undefined) {
						record.deadlineAt = nowMs() + timeoutMs;
						persistAgent(record);
						deadlineTimer = setTimeout(() => {
							if (!shouldTimeoutAgent(record.status)) return;
							record.timedOut = true;
							record.stopReason = "timeout";
							record.errorMessage = `child exceeded ${timeoutMs}ms deadline`;
							persistAgent(record);
							killChildTree(child, "SIGTERM");
							if (!forceKillTimer) {
								forceKillTimer = setTimeout(() => {
									if (shouldTimeoutAgent(record.status)) killChildTree(child, "SIGKILL");
								}, 5_000);
							}
						}, timeoutMs);
					}

					const code: number | null = await new Promise((res) => {
						const finish = (c: number | null) => {
							liveAgent.processExited = true;
							liveAgent.exitCode = c;
							res(c);
						};
						child.once("exit", finish);
						child.once("error", () => finish(null));
					});
					clearTimeout(deadlineTimer);
					if (forceKillTimer) clearTimeout(forceKillTimer);

					// Runaway cap or timeout wins over a late graceful agent_end emitted during SIGTERM.
					if (runawayTrigger) {
						record.status = "error";
						record.stopReason = runawayTrigger.status;
						record.errorMessage = runawayTrigger.reason;
					} else if (record.timedOut) {
						record.status = "error";
						record.stopReason = "timeout";
						record.errorMessage = `child exceeded ${record.timeoutMs}ms deadline`;
					// If we didn't already learn the result from events, fall back to exit code.
					} else if (record.status === "streaming") {
						if (code === 0) {
							record.status = "done";
						} else {
							record.status = "error";
							record.errorMessage =
								record.errorMessage ?? `child exited with code ${code ?? "?"}`;
						}
					}

					let authFailed = false;
					let policyRefused = false;
					const errCombined = `${record.errorMessage ?? ""}\n${stderrTail}`;
					if (record.status === "error" && isSubagentAuthError(errCombined)) {
						authFailed = true;
						record.stopReason = "auth_error";
						recordSubagentProviderHealth(activeProvider, "auth_failed", record.errorMessage ?? stderrTail, FLEET_HOME);
					} else if (record.status === "error" && isSubagentPolicyRefusal(errCombined)) {
						policyRefused = true;
						record.stopReason = "policy_refusal";
					}
					return { exitCode: code, status: record.status, authFailed, policyRefused, stopReason: record.stopReason };
				};

				const attemptStart = nowMs();
				let attempt = await runChildAttempt(
					record.provider,
					record.model,
					record.thinking,
					join(ad, "events.jsonl"),
					join(ad, "stderr.log"),
					{
						budgetUsd: args.budget_usd,
						maxTurns: args.max_turns,
						maxErrorStreak: args.max_error_streak,
					},
				);
				let exitCode = attempt.exitCode;
				let currentStatus: AgentStatus = attempt.status;

				// Optional verification command + verified two-stage cascade escalation under `model: "auto"`.
				const verifyCmd = args.verify_cmd;
				let verifyPass: boolean | undefined;
				if (verifyCmd && currentStatus === "done") {
					const vr = await runVerifyCmd(verifyCmd, record.cwd, timeoutMs ?? 120_000);
					verifyPass = vr.ok;
					record.verifyOk = vr.ok;
					if (!vr.ok) {
						record.status = "error";
						currentStatus = "error";
						record.errorMessage = `verify_cmd failed: ${vr.detail}`;
					}
				}

				if (autoMeta) {
					const s1Outcome = attempt.authFailed
						? "auth_error"
						: attempt.policyRefused
							? "policy_refusal"
							: currentStatus === "aborted"
								? "aborted"
								: currentStatus === "done"
									? (verifyCmd ? "clean_pass" : "unverified_done")
									: (verifyPass === false ? "silent_flaw" : "honest_fail");
					// Symmetric verifier-only guard: never update quality posteriors without verifyCmd.
					const s1Verified = !attempt.authFailed && !attempt.policyRefused && currentStatus !== "aborted" && Boolean(verifyCmd);
					recordSubagentRouteOutcome({
						runId: rid,
						agentId: autoMeta.cascadeStage2 ? `${id}-s1` : id,
						armKey: autoMeta.armKey,
						routeResult: autoMeta.routeResult,
						outcomeKind: s1Outcome,
						verified: s1Verified,
						costUsd: record.costUsd ?? 0,
						wallMs: Math.max(0, nowMs() - attemptStart),
						turns: record.turns,
						toolCalls: record.toolCalls,
						stage: 1,
						stopReason: record.stopReason,
						propensity: autoMeta.explored ? 0.5 : 1.0,
						fleetHome: FLEET_HOME,
					});

					const canEscalate =
						Boolean(autoMeta.cascadeStage2)
						&& currentStatus !== "done"
						&& currentStatus !== "aborted"
						&& attempt.stopReason !== "budget_exceeded"
						&& !(attempt.authFailed && autoMeta.cascadeStage2?.provider === record.provider)
						&& !(attempt.policyRefused && autoMeta.cascadeStage2?.provider === record.provider)
						&& !sessionShuttingDown;

					let escalated = false;
					if (canEscalate && autoMeta.cascadeStage2 && checkSubagentProviderAuth(autoMeta.cascadeStage2.provider, { fleetHome: FLEET_HOME }).ready) {
						escalated = true;
						trajectory.onEscalation();
						const s2 = autoMeta.cascadeStage2;
						record.escalatedFrom = autoMeta.armKey;
						record.provider = s2.provider;
						record.model = s2.model;
						record.thinking = s2.thinking;
						record.timedOut = false;
						record.errorMessage = undefined;
						record.stopReason = undefined;
						record.verifyOk = undefined;
						liveAgent.processExited = false;
						if (record.worktree && ownedWorktrees.has(record.worktree)) {
							try {
								await worktreeGit(["reset", "--hard", "HEAD"], record.worktree);
								await worktreeGit(["clean", "-fd"], record.worktree);
							} catch {
								/* best-effort worktree reset before Stage 2 */
							}
						}
						const s2Start = nowMs();
						const s1Cost = record.costUsd ?? 0;
						const remainingBudgetUsd =
							args.budget_usd !== undefined ? Math.max(0.0001, args.budget_usd - s1Cost) : undefined;
						attempt = await runChildAttempt(
							s2.provider,
							s2.model,
							s2.thinking,
							join(ad, "events-s2.jsonl"),
							join(ad, "stderr-s2.log"),
							{
								budgetUsd: remainingBudgetUsd,
								maxTurns: args.max_turns,
								maxErrorStreak: args.max_error_streak,
							},
						);
						exitCode = attempt.exitCode;
						currentStatus = attempt.status;
						let s2VerifyPass: boolean | undefined;
						if (verifyCmd && currentStatus === "done") {
							const vr2 = await runVerifyCmd(verifyCmd, record.cwd, timeoutMs ?? 120_000);
							s2VerifyPass = vr2.ok;
							record.verifyOk = vr2.ok;
							if (!vr2.ok) {
								record.status = "error";
								currentStatus = "error";
								record.errorMessage = `verify_cmd failed on stage 2: ${vr2.detail}`;
							}
						}
						const s2Outcome = attempt.authFailed
							? "auth_error"
							: attempt.policyRefused
								? "policy_refusal"
								: currentStatus === "aborted"
									? "aborted"
									: currentStatus === "done"
										? (verifyCmd ? "clean_pass" : "unverified_done")
										: (s2VerifyPass === false ? "silent_flaw" : "honest_fail");
						const s2Verified = !attempt.authFailed && !attempt.policyRefused && currentStatus !== "aborted" && Boolean(verifyCmd);
						recordSubagentRouteOutcome({
							runId: rid,
							agentId: `${id}-s2`,
							armKey: s2.armKey,
							routeResult: autoMeta.routeResult,
							outcomeKind: s2Outcome,
							verified: s2Verified,
							costUsd: Math.max(0, (record.costUsd ?? 0) - s1Cost),
							wallMs: Math.max(0, nowMs() - s2Start),
							turns: record.turns,
							toolCalls: record.toolCalls,
							stage: 2,
							stopReason: record.stopReason,
							escalatedFrom: autoMeta.armKey,
							propensity: 1.0,
							fleetHome: FLEET_HOME,
						});
					}

					// Prompt-scoped cross-provider failover on provider policy refusal under model: "auto"
					if (!escalated && attempt.policyRefused && !args.provider && record.provider && !sessionShuttingDown) {
						const refusedProvider = record.provider;
						const foRouted = resolveAutoSubagentRoute({
							instruction: args.instruction,
							role: args.role,
							cwd: previewCwd,
							hasWorktree: Boolean(args.worktree_root),
							thinking: args.thinking,
							verifyCmd: args.verify_cmd,
							budgetUsd: args.budget_usd,
							explore: args.explore,
							allowAvoid: args.allow_avoid,
							skipRecon: true,
							fallbackOnAbstain: args.fallback_on_abstain,
							unhealthyProviders: [refusedProvider],
							fleetHome: FLEET_HOME,
							availableModels: ctx.modelRegistry?.getAvailable?.() as readonly LiveRegistryModel[] | undefined,
						});
						if (foRouted.ok && foRouted.provider !== refusedProvider) {
							trajectory.onEscalation();
							record.escalatedFrom = autoMeta.armKey;
							record.provider = foRouted.provider;
							record.model = foRouted.model;
							record.thinking = foRouted.thinking ?? resolveChildThinking(args.thinking, loadRoleSpec(args.role));
							record.timedOut = false;
							record.errorMessage = undefined;
							record.stopReason = undefined;
							record.verifyOk = undefined;
							liveAgent.processExited = false;
							if (record.worktree && ownedWorktrees.has(record.worktree)) {
								try {
									await worktreeGit(["reset", "--hard", "HEAD"], record.worktree);
									await worktreeGit(["clean", "-fd"], record.worktree);
								} catch {
									/* best-effort worktree reset before failover */
								}
							}
							const foStart = nowMs();
							const priorCost = record.costUsd ?? 0;
							const remainingBudgetUsd =
								args.budget_usd !== undefined ? Math.max(0.0001, args.budget_usd - priorCost) : undefined;
							attempt = await runChildAttempt(
								record.provider,
								record.model,
								record.thinking,
								join(ad, "events-failover.jsonl"),
								join(ad, "stderr-failover.log"),
								{
									budgetUsd: remainingBudgetUsd,
									maxTurns: args.max_turns,
									maxErrorStreak: args.max_error_streak,
								},
							);
							exitCode = attempt.exitCode;
							currentStatus = attempt.status;
							let foVerifyPass: boolean | undefined;
							if (verifyCmd && currentStatus === "done") {
								const vrFo = await runVerifyCmd(verifyCmd, record.cwd, timeoutMs ?? 120_000);
								foVerifyPass = vrFo.ok;
								record.verifyOk = vrFo.ok;
								if (!vrFo.ok) {
									record.status = "error";
									currentStatus = "error";
									record.errorMessage = `verify_cmd failed after failover: ${vrFo.detail}`;
								}
							}
							const foOutcome = attempt.authFailed
								? "auth_error"
								: attempt.policyRefused
									? "policy_refusal"
									: currentStatus === "aborted"
										? "aborted"
										: currentStatus === "done"
											? (verifyCmd ? "clean_pass" : "unverified_done")
											: (foVerifyPass === false ? "silent_flaw" : "honest_fail");
							const foVerified = !attempt.authFailed && !attempt.policyRefused && currentStatus !== "aborted" && Boolean(verifyCmd);
							recordSubagentRouteOutcome({
								runId: rid,
								agentId: `${id}-failover`,
								armKey: foRouted.armKey,
								routeResult: foRouted.routeResult,
								outcomeKind: foOutcome,
								verified: foVerified,
								costUsd: Math.max(0, (record.costUsd ?? 0) - priorCost),
								wallMs: Math.max(0, nowMs() - foStart),
								turns: record.turns,
								toolCalls: record.toolCalls,
								stage: "failover",
								stopReason: record.stopReason,
								escalatedFrom: autoMeta.armKey,
								propensity: 1.0,
								fleetHome: FLEET_HOME,
							});
						}
					}
				} else if (record.provider && record.model) {
					// Privacy-clean counterfactual telemetry on ALL explicit runs; Stage-3 calibration
					// & CUSUM/staleness re-calibration only fires when verifyCmd is attached.
					const expArmKey = `${record.provider}/${record.model}:${record.thinking ?? "off"}`;
					const passiveCtx = buildSubagentPassiveRouteContext({
						instruction: args.instruction,
						role: args.role,
						cwd: previewCwd,
						hasWorktree: Boolean(args.worktree_root),
						verifyCmd,
						armKey: expArmKey,
						provider: record.provider,
						sessionDigest: passiveSnap?.sessionDigest,
						priorFailedCount: passiveSnap?.priorFailedCount,
						availableModels: ctx.modelRegistry?.getAvailable?.() as readonly LiveRegistryModel[] | undefined,
					});
					if (passiveCtx) {
						const passiveOutcome = attempt.authFailed
							? "auth_error"
							: attempt.policyRefused
								? "policy_refusal"
								: currentStatus === "aborted"
									? "aborted"
									: currentStatus === "done"
										? (verifyCmd ? "clean_pass" : "unverified_done")
										: (verifyPass === false ? "silent_flaw" : "honest_fail");
						const passiveVerified = !attempt.authFailed && !attempt.policyRefused && currentStatus !== "aborted" && Boolean(verifyCmd);
						recordSubagentRouteOutcome({
							runId: rid,
							agentId: id,
							armKey: expArmKey,
							routeResult: passiveCtx,
							outcomeKind: passiveOutcome,
							verified: passiveVerified,
							costUsd: record.costUsd ?? 0,
							wallMs: Math.max(0, nowMs() - attemptStart),
							turns: record.turns,
							toolCalls: record.toolCalls,
							stage: 1,
							stopReason: record.stopReason,
							propensity: 1.0,
							fleetHome: FLEET_HOME,
						});
					}
				}
				if (launch && currentStatus === "done" && exitCode === 0) {
					const head = await portfolioCommit(record.cwd);
					const branch = (await git(["symbolic-ref", "--quiet", "HEAD"], record.cwd)).stdout.trim();
					if (branch !== `refs/heads/fleet-mode/${rid}/${id}`) throw new Error("Portfolio worker did not deliver on its assigned fleet branch");
					await verifyPortfolioDiff(record.cwd, launch.base, head, launch.claims);
					record.deliveredCommit = head;
				}
				record.endedAt = nowMs();
				persistAgent(record);
				await cleanupEphemeralWorktree(record);
				persistAgent(record);
				refreshFooter(ctx);
			} catch (err) {
				record.status = "error";
				record.errorMessage = err instanceof Error ? err.message : String(err);
				record.endedAt = nowMs();
				persistAgent(record);
				await cleanupEphemeralWorktree(record);
				persistAgent(record);
				refreshFooter(ctx);
			} finally {
				trajectory.onSubagentSettled(record.status);
				semaphore.release();
				liveAgent.settled = true;
				completeFn(record);
				wakePortfolio();
			}
		})();

		return record;
	};

	// ─── Reading the child's JSONL event stream ────────────────────────────

	/**
	 * Maximum buffered bytes between newlines from a child's stdout. If a child
	 * produces a single line longer than this (e.g. broken JSON, binary output,
	 * runaway log), we flush the buffer as one malformed-line entry to disk and
	 * reset, preventing unbounded memory growth.
	 *
	 * 1 MB is generously larger than any pi event we expect (~tens of KB for
	 * agent_end with full message list) but small enough that a misbehaving
	 * child can't OOM the parent.
	 */
	const STDOUT_LINE_BUFFER_CAP = 1024 * 1024;

	function attachStdoutWatcher(
		child: ChildProcess,
		eventsPath: string,
		record: AgentRecord,
		recordGoalUsage: ((event: unknown) => void) | undefined,
		stderrPath: string,
		onEvent?: (ev: {
			type?: string;
			isError?: boolean;
			messages?: unknown[];
			message?: { role?: string; stopReason?: string; usage?: { cost?: { total?: unknown } } };
		}) => void,
	): void {
		ensureDir(dirname(eventsPath));
		const admit = createEventLogFilter();
		let buffer = "";
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			buffer += chunk;
			let nl: number;
			while ((nl = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, nl);
				buffer = buffer.slice(nl + 1);
				if (!line.trim()) continue;
				// Stamp + persist verbatim for legacy pi-fleet replay compatibility.
				let stamped = line;
				let obj;
				let action: EventLogAction = "write";
				try {
					obj = JSON.parse(line);
					action = admit(obj, line);
					obj[EVENT_TIMESTAMP_FIELD] = Date.now() / 1000;
					stamped = JSON.stringify(obj);
					handleChildEvent(obj, record);
					onEvent?.(obj);
				} catch {
					/* malformed JSON — store raw line, ignore */
				}
				if (action === "write") safeAppendLine(eventsPath, stamped);
				if (action === "truncate") {
					safeAppendLine(
						eventsPath,
						JSON.stringify({
							type: "_pi_fleet_events_truncated",
							dropped: ["message_update", "tool_execution_update"],
							afterBytes: MAX_STREAMING_EVENT_BYTES,
							[EVENT_TIMESTAMP_FIELD]: Date.now() / 1000,
						}),
					);
				}
				// Account as messages arrive, including usage before a crash or kill.
				if (!sessionShuttingDown) {
					try {
						recordGoalUsage?.(obj);
					} catch (error) {
						// Keep draining stdout even if the parent could not persist usage.
						safeAppendLine(stderrPath, `goal usage recording failed: ${String(error)}`);
					}
				}
			}
			// DoS guard: if the buffer has grown past the cap with no newline,
			// flush it as one synthetic line and reset. Prevents a misbehaving
			// child (e.g. piping a binary or dropping newlines) from OOMing us.
			if (buffer.length > STDOUT_LINE_BUFFER_CAP) {
				safeAppendLine(
					eventsPath,
					JSON.stringify({
						type: "_pi_fleet_stdout_overflow",
						bytes: buffer.length,
						preview: buffer.slice(0, 200),
						[EVENT_TIMESTAMP_FIELD]: Date.now() / 1000,
					}),
				);
				buffer = "";
			}
		});
	}

	function attachStderrWatcher(
		child: ChildProcess,
		stderrPath: string,
		onChunk?: (chunk: string) => void,
	): void {
		ensureDir(dirname(stderrPath));
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			onChunk?.(chunk);
			safeAppendLine(stderrPath, chunk.replace(/\n$/, ""));
		});
	}

	/**
	 * Inspect a single child event. Tracks live turn/tool/cost telemetry on
	 * message_end/tool_execution_end and extracts final status/result on agent_end.
	 */
	function handleChildEvent(
		ev: {
			type?: string;
			messages?: unknown[];
			message?: { role?: string; usage?: { cost?: { total?: unknown } } };
		},
		rec: AgentRecord,
	): void {
		if (rec.status === "aborted") return;
		if (ev.type === "message_end" && ev.message?.role === "assistant") {
			rec.turns = (rec.turns ?? 0) + 1;
			const totalCost = ev.message.usage?.cost?.total;
			if (typeof totalCost === "number" && Number.isFinite(totalCost) && totalCost >= 0) {
				rec.costUsd = (rec.costUsd ?? 0) + totalCost;
			}
			return;
		}
		if (ev.type === "tool_execution_end") {
			rec.toolCalls = (rec.toolCalls ?? 0) + 1;
			return;
		}
		if (ev.type !== "agent_end" || !Array.isArray(ev.messages)) return;
		const messages = ev.messages as Array<{
			role?: string;
			stopReason?: string;
			errorMessage?: string;
			content?: Array<{ type?: string; text?: string }>;
		}>;
		if (rec.turns === undefined) {
			const assistantTurns = messages.filter((m) => m.role === "assistant").length;
			if (assistantTurns > 0) rec.turns = assistantTurns;
		}
		const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
		if (!lastAssistant) {
			rec.status = "error";
			rec.errorMessage = "child produced no assistant message";
			return;
		}
		rec.stopReason = lastAssistant.stopReason;
		const text = (lastAssistant.content ?? [])
			.filter((c) => c.type === "text" && typeof c.text === "string")
			.map((c) => c.text as string)
			.join("\n");
		rec.resultText = text;
		if (lastAssistant.stopReason === "error" || lastAssistant.stopReason === "aborted") {
			rec.status = lastAssistant.stopReason === "aborted" ? "aborted" : "error";
			rec.errorMessage = lastAssistant.errorMessage;
		} else {
			rec.status = "done";
		}
	}


	// ─── Tool: agent_spawn ─────────────────────────────────────────────────

	pi.registerTool({
		name: "subagent_spawn",
		label: "spawn sub-agent",
		description:
			"Spawn a sub-agent pi process to work on a parallel task. Returns immediately with the sub-agent id and current status. Use subagent_wait to block until it finishes. Optionally creates a git worktree per sub-agent.",
		parameters: SpawnParams,
		prepareArguments: (args: unknown) => normalizeSpawnArgs(args) as never,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				if (portfolio) throw new Error("Use portfolio_dispatch while orchestration is open");
				startingUnmanaged += 1;
				let rec: AgentRecord;
				try {
					rec = await spawnAgent(ctx, params as SpawnArgs);
				} finally {
					startingUnmanaged -= 1;
				}
				return {
					content: [
						{
							type: "text",
							text:
								`Spawned subagent ${rec.id} (status: ${rec.status})\n` +
								`  model:   ${formatModelTag(rec)}${rec.routeDecision ? ` [auto:${rec.routeDecision}]` : ""}\n` +
								`  cwd:     ${rec.cwd}\n` +
								(rec.worktree ? `  worktree: ${rec.worktree}\n` : "") +
								`  events:  ${join(agentDir(rec.runId, rec.id), "events.jsonl")} (events.jsonl.zst after exit: zstd -dc or rg -z)`,
						},
					],
					details: {
						agent_id: rec.id,
						run_id: rec.runId,
						status: rec.status,
						model: rec.model,
						thinking: rec.thinking,
						route_decision: rec.routeDecision,
						route_mode: rec.routeMode,
						cwd: rec.cwd,
						worktree: rec.worktree,
					},
				};
			} catch (err) {
				return {
					content: [
						{ type: "text", text: `subagent_spawn failed: ${err instanceof Error ? err.message : err}` },
					],
					details: { error: String(err) },
					isError: true,
				};
			}
		},
	});

	// ─── Tool: agent_wait ──────────────────────────────────────────────────

	pi.registerTool({
		name: "subagent_wait",
		label: "wait for sub-agents",
		description:
			"Block until the named sub-agents reach a terminal status (done/aborted/error). Pass an empty array or omit agent_ids to wait for all live sub-agents. Returns a summary of each: status, stop reason, and result text.",
		parameters: WaitParams,
		async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
			const args = params as { agent_ids?: string[]; timeout_ms?: number; wait_for?: "all" | "any" };
			const targets = (args.agent_ids && args.agent_ids.length > 0
				? args.agent_ids
				: Array.from(live.keys())
			).map((id) => live.get(id)).filter((v): v is LiveAgent => v !== undefined);

			if (targets.length === 0) {
				return {
					content: [{ type: "text", text: "No live sub-agents to wait for." }],
					details: { agents: [] },
				};
			}

			// `signal` is `AbortSignal | undefined` — only wire abort handling when present.
			const abortPromise: Promise<"abort"> = signal
				? new Promise<"abort">((resolve) => {
						if (signal.aborted) resolve("abort");
						else signal.addEventListener("abort", () => resolve("abort"), { once: true });
					})
				: new Promise<"abort">(() => {}); // never resolves — no abort source
			const timeoutPromise = args.timeout_ms
				? new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), args.timeout_ms))
				: new Promise<never>(() => {});

			const pending = targets.map((a) => a.completion);
			const completions = args.wait_for === "any" ? Promise.race(pending) : Promise.all(pending);
			const winner = await Promise.race([
				completions.then(() => "done" as const),
				abortPromise,
				timeoutPromise,
			]);

			const current = portfolio;
			if (current && !sessionShuttingDown) {
				const revision = current.state.design.revision;
				const before = current.state;
				for (const target of targets) {
					if (!target.settled) continue;
					const { record } = target;
					const item = current.agents.get(record.id);
					if (!item || current.state.milestones.get(item)?.state !== "active") continue;
					const report = progressFor(record);
					const failure = record.worktreeCleanupError ?? record.errorMessage
						?? (report?.state === "blocked" ? `worker reported blocked: ${report.message}` : undefined);
					current.state = recordMilestone(current.state, revision, item, {
						state: record.status === "done" && record.deliveredCommit && !failure ? "collected" : "blocked",
						evidence: `subagent ${record.id}: ${failure ?? record.deliveredCommit ?? `${record.status} (exit code ${target.exitCode ?? "unknown"})`}`,
					});
				}
				if (before !== current.state) savePortfolio(current);
			}
			const records = targets.map((a) => a.record);
			const now = nowMs();
			const lines = [
				`subagent_wait → ${winner}`,
				"",
				...records.map((r) =>
					`  ${r.id.padEnd(12)} ${r.status.padEnd(10)} ${(r.stopReason ?? "").padEnd(8)} ${formatMetricsSummary(r, now)}${
						r.errorMessage ? `  err: ${r.errorMessage.slice(0, 80)}` : ""
					}${r.deliveredCommit ? `  delivery=${r.deliveredCommit}` : ""}${r.worktreeCleanedAt ? "  worktree=cleaned" : ""}${
						r.worktreeCleanupError ? `  WORKTREE_CLEANUP_REQUIRED: ${r.worktreeCleanupError}` : ""
					}`,
				),
				"",
				...records
					.filter((r) => r.resultText)
					.flatMap((r) => [
						`── ${r.id} result ──`,
						r.resultText ?? "",
						"",
					]),
			];
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					reason: winner,
					agents: records.map((r) => ({
						id: r.id,
						status: r.status,
						stopReason: r.stopReason,
						model: r.model,
						thinking: r.thinking,
						elapsedMs: Math.max(0, (r.endedAt ?? now) - r.startedAt),
						turns: r.turns,
						toolCalls: r.toolCalls,
						costUsd: r.costUsd,
						errorMessage: r.errorMessage,
						resultText: r.resultText,
						baseCommit: r.baseCommit,
						deliveredCommit: r.deliveredCommit,
						progress: progressFor(r),
						worktreeCleanedAt: r.worktreeCleanedAt,
						worktreeCleanupError: r.worktreeCleanupError,
					})),
				},
			};
		},
	});

	// ─── Tool: agent_list ──────────────────────────────────────────────────

	pi.registerTool({
		name: "subagent_list",
		label: "list sub-agents",
		description:
			"List all sub-agents in the current run with status, model, and cwd. Optionally filter by status.",
		parameters: ListParams,
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const filter = (params as { status_filter?: AgentStatus }).status_filter;
			const all = Array.from(live.values()).map((a) => a.record);
			const filtered = (filter ? all.filter((r) => r.status === filter) : all)
				.map((record) => ({ ...record, progress: progressFor(record) }));
			const now = nowMs();
			const lines =
				filtered.length === 0
					? ["No sub-agents."]
					: filtered.map(
							(r) =>
								`  ${r.id.padEnd(12)} ${r.status.padEnd(10)} ` +
								`${formatMetricsSummary(r, now).padEnd(32)} ${r.cwd}${r.progress ? ` [worker reports ${r.progress.state}]` : ""}`,
					);
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { run_id: runId, agents: filtered },
			};
		},
	});

	function cancelAgent(agent: LiveAgent): boolean {
		if (agent.settled || agent.processExited) return false;
		if (agent.record.status === "aborted") return false;
		if (agent.child && !killChildTree(agent.child, "SIGTERM")) return false;
		agent.record.status = "aborted";
		persistAgent(agent.record);
		return true;
	}

	// ─── Tool: agent_close ─────────────────────────────────────────────────

	pi.registerTool({
		name: "subagent_close",
		label: "close sub-agents",
		description:
			"Gracefully close (SIGTERM) the named sub-agents. Pass ['all'] to close every live sub-agent. Returns the post-close status of each target.",
		parameters: CloseParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const args = params as { agent_ids: string[] };
			const ids =
				args.agent_ids.length === 1 && args.agent_ids[0] === "all"
					? Array.from(live.keys())
					: args.agent_ids;
			const results: Array<{ id: string; status: AgentStatus; signalled: boolean }> = [];
			for (const id of ids) {
				const la = live.get(id);
				if (!la) {
					results.push({ id, status: "error", signalled: false });
					continue;
				}
				let signalled = false;
				try { signalled = cancelAgent(la); } catch { /* report failure in result */ }
				results.push({ id, status: la.record.status, signalled });
			}
			refreshFooter(ctx);
			return {
				content: [
					{
						type: "text",
						text: results.map((r) => `  ${r.id.padEnd(12)} ${r.status}${r.signalled ? "" : "  (unknown)"}`).join("\n"),
					},
				],
				details: { results },
			};
		},
	});

	// ─── Opt-in portfolio orchestration ──────────────────────────────────────

	const progressFor = (record: AgentRecord) => portfolio?.agents.has(record.id)
		? readPortfolioProgress(join(agentDir(record.runId, record.id), "portfolio-progress.json")) : undefined;

	const portfolioStatus = (withReportText = false) => {
		if (!portfolio) return "No portfolio open.";
		const { design, milestones } = portfolio.state;
		const agentsByItem = new Map([...portfolio.agents].map(([agent, item]) => [item, agent]));
		return [`Portfolio revision ${design.revision} open (capacity ${design.capacity})`,
			portfolio.evidence ? `Acceptance recorded at ${portfolio.evidence.commit}; close checks for staleness.` : "Acceptance not recorded.",
			continuation ? `Continuation: ${continuation.remaining} turns left.` : "Continuation: off.",
			...design.items.map(({ id, component, needs }) => {
				const milestone = milestones.get(id);
				const pending = needs.filter((need) => milestones.get(need)?.state !== "verified");
				const agent = agentsByItem.get(id);
				const record = agent ? live.get(agent) : undefined;
				const progress = record ? progressFor(record.record) : undefined;
				const report = progress ? `; worker reports ${progress.state}${withReportText ? `: ${progress.message.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")}` : ""}` : "";
				const worker = record ? ` [${agent}: ${record.record.status}${record.settled ? ", settled" : ""}${report}]` : "";
				return `${id} (${component}): ${milestone?.state ?? (pending.length ? `waiting for ${pending.join(", ")}` : "ready")}${worker}`;
			}),
		].join("\n");
	};

	pi.registerTool({
		name: portfolioTool,
		label: "dispatch portfolio work",
		description: "Atomically admit a wave against the current design. Choose a task-appropriate model (and optional thinking level) for every item in model_overrides without changing pinned assignments. Collect with subagent_wait. Only available in an open portfolio.",
		defaultActive: false,
		parameters: Type.Object({
			revision: Type.Integer({ minimum: 1 }),
			item_ids: Type.Array(Type.String({ maxLength: 64 }), { minItems: 1, maxItems: 64 }),
			model_overrides: Type.Array(Type.Object({
				id: Type.String({ maxLength: 64 }),
				model: Type.String({
					minLength: 1,
					maxLength: 512,
					description:
						"Bare model ID on session provider, provider/id, or \"auto\" (calibrated Bayesian IRT task router). " +
						"Codex: gpt-6.2-sol (medium core, low routine/explorer), gpt-6-luna (awaiter/non-code), gpt-6.2-astra (hardest). " +
						"Anthropic: claude-opus-5-5 (medium core), claude-sonnet-5-5 (low/medium routine/explorer), claude-haiku-5-5 (low awaiter), claude-fable-5-2 (hardest).",
				}),
				thinking: Type.Optional(StringEnum(SUBAGENT_THINKING_LEVELS, {
					description: "Optional thinking level for this item. Omit to use the item's role default (explorer: low, worker: medium).",
				})),
				verify_cmd: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
				budget_usd: Type.Optional(Type.Number({ minimum: 0.001, maximum: 1000 })),
				max_turns: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
				max_error_streak: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
				fallback_on_abstain: Type.Optional(Type.Boolean()),
			}, { additionalProperties: false }), { minItems: 1, maxItems: 64 }),
		}, { additionalProperties: false }),
		async execute(_id, args, signal, _update, ctx) {
			const current = portfolio;
			if (!current || sessionShuttingDown) throw new Error("No active portfolio");
			if (!pi.getActiveTools().includes("subagent_spawn")) throw new Error("Dispatch requires subagent_spawn to be enabled");
			if (signal?.aborted) throw new Error("Dispatch cancelled before admission");
			type PortfolioModelOverride = {
				id: string;
				model: string;
				thinking?: SubagentThinkingLevel;
				verify_cmd?: string;
				budget_usd?: number;
				max_turns?: number;
				max_error_streak?: number;
				fallback_on_abstain?: boolean;
			};
			const { revision, item_ids, model_overrides = [] } = args as {
				revision: number; item_ids: string[]; model_overrides?: PortfolioModelOverride[];
			};
			const overrides = new Map<string, PortfolioModelOverride>();
			for (const entry of model_overrides) {
				if (!item_ids.includes(entry.id)) throw new Error(`Model override is outside the wave: ${entry.id}`);
				if (overrides.has(entry.id)) throw new Error(`Duplicate model override for ${entry.id}`);
				if (!entry.model.trim()) throw new Error(`Blank model override for ${entry.id}`);
				overrides.set(entry.id, { ...entry, model: entry.model.trim() });
			}
			const admitted = dispatch(current.state, revision, item_ids);
			for (const id of item_ids) {
				if (!overrides.has(id)) throw new Error(`Choose a model explicitly for portfolio item ${id}`);
			}
			const briefs = item_ids.map((id) => {
				const item = admitted.design.items.find((candidate) => candidate.id === id)!;
				if (!item.assignment) throw new Error(`Missing pinned assignment for ${id}; revise the design before dispatch`);
				const { deliverable, fixed, provisional, acceptance } = item.assignment;
				const lines = [
					`Portfolio revision ${revision}; item ${id}; component ${item.component}.`,
					`Deliverable: ${deliverable}`,
					`Write claims: ${item.writes.join(", ") || "none (read-only)"}.`,
					...fixed.map((value) => `Fixed: ${value}`),
					...provisional.map((value) => `Provisional: ${value}`),
					...acceptance.map((value) => `Acceptance: ${value}`),
					"Use portfolio_report for meaningful progress and blockers. A report does not settle your worker. Commit within the stated claims on your assigned branch.",
				];
				const instruction = lines.join("\n");
				if (instruction.length > 12_000) throw new Error(`Pinned assignment for ${id} is too long to launch`);
				return { item, instruction };
			});
			const sequence = ++portfolioSequence;
			savePortfolio({ ...current, state: admitted, evidence: undefined });
			current.state = admitted;
			current.evidence = undefined;
			let parentRef: string | undefined;
			let preflightError: string | undefined;
			try {
				// This wave shares one committed baseline. Verify and commit prerequisite
				// work before admitting dependent items in the next wave.
				parentRef = (await git(["rev-parse", "--verify", "HEAD"], current.cwd)).stdout.trim();
			} catch (error) {
				preflightError = error instanceof Error ? error.message : String(error);
			}
			const results: { item: string; agent?: string; error?: string }[] = [];
			for (const { item, instruction } of briefs) {
				const id = item.id;
				try {
					if (!parentRef) throw new Error(preflightError ?? "Could not resolve worker baseline");
					if (sessionShuttingDown || signal?.aborted) throw new Error("Dispatch cancelled before launch");
					const agentId = `portfolio-${portfolioGeneration}-${sequence}-${id}`;
					const ov = overrides.get(id)!;
					const record = await spawnAgent(ctx, {
						id: agentId, role: item.writes.length === 0 ? "explorer" : "worker", parent_ref: parentRef,
						model: ov.model,
						thinking: ov.thinking,
						verify_cmd: ov.verify_cmd,
						budget_usd: ov.budget_usd,
						max_turns: ov.max_turns,
						max_error_streak: ov.max_error_streak,
						fallback_on_abstain: ov.fallback_on_abstain,
						worktree_root: join(tmpdir(), "pi-portfolio-worktrees"),
						instruction: `${instruction}\nPinned Git base: ${parentRef}`,
					}, { cwd: current.cwd, signal, base: parentRef, claims: item.writes });
					current.agents.set(record.id, id);
					results.push({ item: id, agent: record.id });
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					current.state = recordMilestone(current.state, revision, id, { state: "blocked", evidence: message || "Launch failed" });
					results.push({ item: id, error: message });
				}
			}
			if (!sessionShuttingDown) savePortfolio(current);
			return { content: [{ type: "text", text: JSON.stringify(results) }], details: { results } };
		},
	});

	pi.registerCommand("portfolio", {
		description: "Opt-in orchestration: start <design.json>, status, advance <turns>, pause, revise <path> [--changed id,id], verify <item> <evidence>, retry <item> reconciled, accept, close, abandon",
		async handler(raw, ctx) {
			const [action, ...args] = raw.trim().split(/\s+/);
			try {
				if (!action || action === "status") {
					ctx.ui.notify(portfolioStatus(true), "info");
					return;
				}
				if (action === "start") {
					if (portfolio || startingUnmanaged || [...live.values()].some((agent) => !agent.settled)) {
						throw new Error("Close the existing portfolio and settle ordinary subagents before starting");
					}
					const path = raw.trim().slice(action.length).trim();
					if (!path) throw new Error("Usage: /portfolio start <design.json>");
					const state = createPortfolio(loadPortfolioDesign(resolve(ctx.cwd, path)));
					if (!state.design.items.length) throw new Error("Portfolio must contain work items");
					if (state.design.capacity > currentCap) throw new Error(`Portfolio capacity exceeds the session cap (${currentCap})`);
					const activeTools = pi.getActiveTools();
					if (!activeTools.includes("subagent_spawn") || !activeTools.includes("subagent_wait")) {
						throw new Error("Enable subagent_spawn and subagent_wait before opening a portfolio");
					}
					pi.setActiveTools([...new Set([...activeTools, portfolioTool])]);
					if (!pi.getActiveTools().includes(portfolioTool)) {
						throw new Error("Portfolio dispatch is excluded by this session's tool configuration");
					}
					const opened = { state, agents: new Map<string, string>(), cwd: ctx.cwd };
					try { savePortfolio(opened); } catch (error) {
						pi.setActiveTools(activeTools);
						throw error;
					}
					portfolio = opened;
					if (ctx.hasUI) ctx.ui.setStatus(portfolioStatusKey, `Portfolio r${state.design.revision} open`);
					ctx.ui.notify(portfolioStatus(), "info");
					return;
				}
				if (!portfolio) throw new Error("No portfolio open");
				const current = portfolio;
				const { state } = current;
				const revision = state.design.revision;
				switch (action) {
					case "advance": {
						const turns = Number(args[0]);
						if (args.length !== 1 || !Number.isInteger(turns) || turns < 1 || turns > MAX_PORTFOLIO_TURNS) {
							throw new Error(`Usage: /portfolio advance <1-${MAX_PORTFOLIO_TURNS}>`);
						}
						continuation = { remaining: turns, seen: new Set(), ctx };
						ctx.ui.notify(`Portfolio continuation armed for at most ${turns} turns.`, "info");
						wakePortfolio();
						return;
					}
					case "pause":
						continuation = undefined;
						ctx.ui.notify("Portfolio continuation paused; existing workers are unchanged.", "info");
						return;
					case "revise": {
						const tail = raw.trim().slice(action.length).trim();
						const [path, explicitlyChanged, ...extra] = tail.split(/\s+--changed\s+/);
						if (!path || extra.length) throw new Error("Usage: /portfolio revise <design.json> [--changed id,id]");
						const design = loadPortfolioDesign(resolve(current.cwd, path));
						if (!design.items.length) throw new Error("Portfolio must contain work items");
						if (design.capacity > currentCap) throw new Error(`Portfolio capacity exceeds the session cap (${currentCap})`);
						const revised = revisePortfolio(state, design, explicitlyChanged?.split(",").map((id) => id.trim()) ?? []);
						savePortfolio({ ...current, state: revised, evidence: undefined });
						current.state = revised;
						current.evidence = undefined;
						current.agents.clear();
						continuation = undefined;
						if (ctx.hasUI) ctx.ui.setStatus(portfolioStatusKey, `Portfolio r${revised.design.revision} open`);
						ctx.ui.notify(portfolioStatus(), "info");
						return;
					}
					case "verify": {
						const verified = recordMilestone(state, revision, args[0], { state: "verified", evidence: args.slice(1).join(" ") });
						savePortfolio({ ...current, state: verified, evidence: undefined });
						current.state = verified;
						current.evidence = undefined;
						ctx.ui.notify(portfolioStatus(), "info");
						wakePortfolio();
						return;
					}
					case "retry": {
						if (args.length !== 2 || args[1] !== "reconciled") {
							throw new Error("Inspect the old worker, branch, and worktree before /portfolio retry <item> reconciled");
						}
						const stateAfterRetry = retryBlocked(state, revision, args[0]);
						savePortfolio({ ...current, state: stateAfterRetry, evidence: undefined });
						current.state = stateAfterRetry;
						current.evidence = undefined;
						for (const [agent, item] of current.agents) if (item === args[0]) current.agents.delete(agent);
						ctx.ui.notify(portfolioStatus(), "info");
						wakePortfolio();
						return;
					}
					case "accept": {
						assertClosable(state, revision);
						const check = state.design.acceptance;
						if (!check) throw new Error("This design must declare an acceptance script");
						if (current.evidence) {
							savePortfolio({ ...current, evidence: undefined });
							current.evidence = undefined;
						}
						const evidence = await runPortfolioAcceptance(current.cwd, revision, check);
						if (sessionShuttingDown || portfolio !== current || current.state !== state) return;
						savePortfolio({ ...current, evidence });
						current.evidence = evidence;
						ctx.ui.notify(`Acceptance passed: ${evidence.check} at ${evidence.commit}`, "info");
						return;
					}
					case "close": {
						assertClosable(state, revision);
						const evidence = current.evidence;
						if (!evidence || evidence.revision !== revision || evidence.check !== state.design.acceptance) {
							throw new Error("Run /portfolio accept before closing");
						}
						const commit = await portfolioCommit(current.cwd);
						if (sessionShuttingDown || portfolio !== current || current.state !== state || current.evidence !== evidence) return;
						if (commit !== evidence.commit) throw new Error("Acceptance is stale; run /portfolio accept again");
						break;
					}
					case "abandon":
						if ([...state.milestones.values()].some((item) => item.state === "active")) {
							throw new Error("Cancel or collect active work before abandoning");
						}
						break;
					default:
						throw new Error("Usage: /portfolio start|status|advance|pause|revise|verify|retry|accept|close|abandon");
				}
				pi.appendEntry("portfolio/outcome", { revision, outcome: action, milestones: [...state.milestones], evidence: current.evidence });
				pi.setActiveTools(pi.getActiveTools().filter((name) => name !== portfolioTool));
				portfolio = undefined;
				continuation = undefined;
				if (ctx.hasUI) ctx.ui.setStatus(portfolioStatusKey, undefined);
				ctx.ui.notify(`Portfolio revision ${revision} ${action === "close" ? "verified and closed" : "abandoned without verification"}.`, "info");
			} catch (error) {
				if (!sessionShuttingDown) ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
			}
		},
	});

	// ─── Slash command: /fleet ─────────────────────────────────────────────

	pi.on("before_agent_start", async (event, _ctx) => {
		// Use Pi's extension-owned system section rather than a synthetic user
		// message, so mode policy cannot be mistaken for text authored by the user.
		event.systemPromptOptions.sections.multi_agent_mode = `${multiAgentModeText(multiAgentMode)}\nPrefer passing model "auto" (ideally with verify_cmd and runaway caps like budget_usd / max_turns / max_error_streak) to invoke the calibrated Bayesian IRT task router with automatic provider auth + content-policy failover and verified cascades — or choose every subagent's model and thinking level explicitly based on the task and available model capabilities (check pi --list-models when unsure what is available; never spend Opus/Astra on read-only explorer recon). Prefer the active provider and newest generation (e.g. gpt-6.2-* over older 6.1/6 variants; claude-*-5-5 and claude-fable-5-2 over older 4-*/5 variants). On OpenAI Codex, use gpt-6.2-sol with thinking "medium" as the default coding workhorse (core, parsing, unsafe, concurrency, or edge-case-heavy modules) and gpt-6.2-sol with thinking "low" for well-specified routine modules and explorer lookups; reserve Luna strictly for non-code/mechanical tasks (awaiter, log triage, tiny glue) and avoid Luna for core implementation even at high thinking; reserve gpt-6.2-astra for genuinely hard open-ended problems (GPU kernels, tough algorithmic or proof bugs), not routine modules. On Anthropic, use claude-opus-5-5 with thinking "medium" for core/complex implementation and review, claude-sonnet-5-5 with thinking "low" for explorer lookups and well-specified routine modules (or "medium" for standard work), claude-haiku-5-5 with thinking "low" for non-code/mechanical tasks (awaiter, polling, log triage), and reserve claude-fable-5-2 ("medium"/"high") for the hardest open-ended frontier problems. When thinking is omitted, role defaults apply (awaiter/explorer: low, worker: medium). Reuse the session model when it fits. Switch providers deliberately when there is a concrete benefit and it is authorized. Do not assign one model to an entire wave without considering the individual tasks.`;
		if (portfolio) {
			event.systemPromptOptions.sections.portfolio = `${portfolioStatus()}\nDispatch ready work with portfolio_dispatch and collect it with subagent_wait. Keep unrelated ready lanes moving. Report verification evidence for /portfolio verify; do not claim closure until /portfolio close succeeds.`;
		}
	});

	pi.registerCommand("subagents", {
		description: "Manage parallel sub-agents (codex /subagents port). /subagents, /subagents ls, /subagents route [--role worker|explorer] [--provider <p>] [--verify-cmd <cmd>] [--explain] <brief>, /subagents mode [explicit|proactive], /subagents abort [id|all], /subagents fire <manifest.json>",
		handler: async (rawArgs: string, ctx: ExtensionCommandContext) => {
			const args = rawArgs.trim();
			if (!args || args === "ls" || args === "status") {
				const lines: string[] = [];
				lines.push(`mode: ${modeLabel(multiAgentMode)}`);
				lines.push(`hint: ${multiAgentModeText(multiAgentMode)}`);
				lines.push("");
				if (runId) {
					lines.push(`run: ${runId}`);
					lines.push(`dir: ${runDir(runId)}`);
					lines.push("");
				}
				if (live.size === 0) {
					lines.push("No active sub-agents in this session.");
					lines.push("");
					lines.push("Set the model loose: ask it to call subagent_spawn for parallel work,");
					lines.push("or load a manifest with: /subagents fire <path-to-manifest.json>");
				} else {
					lines.push("sub-agents:");
					for (const a of live.values()) {
						const r = a.record;
						lines.push(
							`  ${r.id.padEnd(14)} ${r.status.padEnd(10)} ${(r.model ?? "(default)").padEnd(22)} ${r.cwd}`,
						);
					}
				}
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			const [sub, ...rest] = args.split(/\s+/);
			const tail = rest.join(" ").trim();

			if (sub === "route") {
				if (!tail) {
					ctx.ui.notify(
						"Usage: /subagents route [--role worker|explorer|awaiter] [--provider <p>] [--verify-cmd <cmd>] [--explain] <brief>",
						"warning",
					);
					return;
				}
				const tokens = rest.slice();
				let role: string | undefined;
				let provider: string | undefined;
				let verifyCmd: string | undefined;
				let explain = false;
				const briefParts: string[] = [];
				for (let i = 0; i < tokens.length; i++) {
					const tok = tokens[i];
					if (tok === "--explain") {
						explain = true;
					} else if (tok === "--role" && i + 1 < tokens.length) {
						role = tokens[++i];
					} else if (tok === "--provider" && i + 1 < tokens.length) {
						provider = tokens[++i];
					} else if ((tok === "--verify-cmd" || tok === "--verify") && i + 1 < tokens.length) {
						verifyCmd = tokens[++i];
					} else {
						briefParts.push(tok);
					}
				}
				const brief = briefParts.join(" ").trim();
				if (!brief) {
					ctx.ui.notify("Usage: /subagents route [--role worker|explorer] [--provider <p>] [--explain] <brief>", "warning");
					return;
				}
				const usage = ctx.getContextUsage?.();
				const ctxFillRatio =
					usage && typeof usage.tokens === "number" && typeof usage.contextWindow === "number" && usage.contextWindow > 0
						? usage.tokens / usage.contextWindow
						: 0;
				const snap = trajectory.snapshot(ctxFillRatio);
				const preview = previewSubagentRoute({
					instruction: brief,
					role,
					provider,
					verifyCmd,
					cwd: ctx.cwd,
					explain,
					sessionDigest: snap.sessionDigest,
					priorFailedCount: snap.priorFailedCount,
					fleetHome: FLEET_HOME,
					availableModels: ctx.modelRegistry?.getAvailable?.() as readonly LiveRegistryModel[] | undefined,
				});
				if (!preview.ok) {
					ctx.ui.notify(preview.message, "warning");
					return;
				}
				ctx.ui.notify(preview.text.trimEnd(), "info");
				return;
			}

			if (sub === "mode") {
				if (!tail) {
					ctx.ui.notify(
						`subagents mode: ${modeLabel(multiAgentMode)}\n\n${multiAgentModeText(multiAgentMode)}\n\nSet with: /subagents mode explicit | proactive`,
						"info",
					);
					return;
				}
				const next = parseMultiAgentMode(tail);
				if (!next) {
					ctx.ui.notify(
						"Usage: /subagents mode explicit | proactive\nAliases: explicit, manual, off, proactive, auto",
						"warning",
					);
					return;
				}
				pi.sendMessage<MultiAgentModeEntry>({
					customType: "subagents/mode",
					content: `subagents mode ${modeLabel(next)}`,
					display: false,
					details: { mode: next, t: Date.now() },
				});
				multiAgentMode = next;
				ctx.ui.notify(`Subagents mode set to ${modeLabel(next)}.`, "info");
				return;
			}

			if (sub === "abort" || sub === "kill") {
				const target = tail || "all";
				const ids =
					target === "all"
						? Array.from(live.keys())
						: [target].flatMap((s) => {
								if (live.has(s)) return [s];
								// Prefix match — pi-fleet behavior
								const matches = Array.from(live.keys()).filter((k) => k.startsWith(s));
								return matches;
							});
				if (ids.length === 0) {
					ctx.ui.notify(`No matching sub-agent for "${target}"`, "warning");
					return;
				}
				let closed = 0;
				for (const id of ids) {
					const la = live.get(id);
					if (!la) continue;
					try {
						if (cancelAgent(la)) closed++;
					} catch {
						/* ignore */
					}
				}
				refreshFooter(ctx);
				ctx.ui.notify(`Aborted ${closed} sub-agent(s): ${ids.join(", ")}`, "info");
				return;
			}

			if (sub === "fire") {
				if (!tail) {
					ctx.ui.notify("Usage: /subagents fire <path-to-manifest.json>", "warning");
					return;
				}
				const manifestPath = isAbsolute(tail) ? tail : resolve(ctx.cwd, tail);
				try {
					if (portfolio) throw new Error("Use portfolio_dispatch while orchestration is open");
					startingUnmanaged += 1;
					try {
						const n = await fireManifest(ctx, manifestPath);
						if (!sessionShuttingDown) ctx.ui.notify(`Fired ${n} sub-agent(s) from ${manifestPath}`, "info");
					} finally {
						startingUnmanaged -= 1;
					}
				} catch (err) {
					if (!sessionShuttingDown) ctx.ui.notify(
						`Manifest fire failed: ${err instanceof Error ? err.message : err}`,
						"error",
					);
				}
				return;
			}

			if (sub === "cap" || sub === "concurrency") {
				const n = Number.parseInt(tail, 10);
				if (!Number.isFinite(n) || n < 1 || n > MAX_MAX_CONCURRENCY) {
					ctx.ui.notify(
						`Invalid concurrency cap. Use an integer in [1, ${MAX_MAX_CONCURRENCY}].`,
						"warning",
					);
					return;
				}
				if (portfolio && n < portfolio.state.design.capacity) {
					ctx.ui.notify("Cap cannot go below the open portfolio's capacity", "warning");
					return;
				}
				currentCap = n;
				semaphore.resize(n);
				ctx.ui.notify(`Concurrency cap set to ${n}.`, "info");
				return;
			}

			ctx.ui.notify(
				`Unknown subcommand: ${sub}\n\nUsage:\n  /subagents               show status\n  /subagents ls            list sub-agents\n  /subagents route [opts] <brief>\n  /subagents mode [explicit|proactive]\n  /subagents abort [id|all]\n  /subagents fire <manifest.json>\n  /subagents cap <N>       set concurrency`,
				"warning",
			);
		},

		getArgumentCompletions: (prefix: string) => {
			const subs = [
				{ value: "ls", description: "list sub-agents" },
				{ value: "route", description: "preview Bayesian IRT router decision for a brief" },
				{ value: "mode", description: "show/set Codex multi-agent mode" },
				{ value: "abort", description: "SIGTERM sub-agent(s)" },
				{ value: "fire", description: "dispatch from a manifest.json" },
				{ value: "cap", description: "set concurrency cap" },
			];
			if (prefix.includes(" ")) return null;
			const p = prefix.trim().toLowerCase();
			return subs
				.filter((s) => s.value.startsWith(p))
				.map((s) => ({ value: s.value, label: s.value, description: s.description }));
		},
	});

	// ─── Manifest backward-compat ──────────────────────────────────────────

	/**
	 * Read a legacy pi-fleet manifest.json and dispatch each agent via spawnAgent.
	 * Schema (subset, the fields we honor):
	 *   {
	 *     "name": "...",
	 *     "parent_sha": "...",
	 *     "concurrency": N,
	 *     "common": {
	 *       "preamble": "path",
	 *       "worktree_root": "rel-to-repo-root",
	 *       "auto_compact_threshold": 0.85
	 *     },
	 *     "agents": [{ "id", "model", "thinking", "provider", "role", "timeout_ms", "brief": "path", "extra_args": [] }]
	 *   }
	 */
	async function fireManifest(ctx: ExtensionContext, manifestPath: string): Promise<number> {
		if (!existsSync(manifestPath)) throw new Error(`manifest not found: ${manifestPath}`);
		const manifest = safeReadJson<{
			name?: string;
			parent_sha?: string;
			concurrency?: number;
			common?: { preamble?: string; worktree_root?: string };
			agents: Array<{
				id?: string;
				model?: string;
				thinking?: string;
				provider?: string;
				role?: string;
				timeout_ms?: number;
				brief: string;
				worktree?: string;
				extra_args?: string[];
			}>;
		}>(manifestPath);
		if (!manifest) throw new Error(`failed to parse manifest: ${manifestPath}`);
		if (!Array.isArray(manifest.agents)) throw new Error("manifest missing 'agents' array");
		if (manifest.agents.some((agent) => typeof agent?.model !== "string" || !agent.model.trim())) {
			throw new Error("Each manifest agent must specify a model explicitly");
		}

		const manifestDir = dirname(manifestPath);
		const preamble = manifest.common?.preamble
			? readFileSync(resolvePath(manifestDir, manifest.common.preamble), "utf8")
			: "";

		if (manifest.concurrency && manifest.concurrency >= 1) {
			currentCap = Math.min(manifest.concurrency, MAX_MAX_CONCURRENCY);
			semaphore.resize(currentCap);
		}

		let n = 0;
		for (const a of manifest.agents) {
			const briefBody = readFileSync(resolvePath(manifestDir, a.brief), "utf8");
			const instruction = preamble ? `${preamble}\n\n---\n\n${briefBody}` : briefBody;
			await spawnAgent(ctx, {
				instruction,
				id: a.id,
				cwd: a.worktree,
				worktree_root: !a.worktree ? manifest.common?.worktree_root : undefined,
				parent_ref: manifest.parent_sha,
				model: a.model,
				thinking: a.thinking as SpawnArgs["thinking"],
				provider: a.provider,
				role: a.role,
				timeout_ms: a.timeout_ms,
				extra_args: a.extra_args,
			});
			n++;
		}
		return n;
	}

	function resolvePath(base: string, p: string): string {
		return isAbsolute(p) ? p : resolve(base, p);
	}

	// ─── Lifecycle ─────────────────────────────────────────────────────────

	/**
	 * Compress the settled logs that earlier sessions left behind. One log at a
	 * time, stopping at shutdown. Returns how many could not be compressed.
	 */
	async function compressSettledEventLogs(): Promise<number> {
		let runs: string[];
		try {
			runs = await readdir(RUNS_DIR);
		} catch (error) {
			if (errorCode(error) === "ENOENT") return 0;
			throw error;
		}
		let failures = 0;
		for (const run of runs) {
			const agentsDir = join(RUNS_DIR, run, "agents");
			let agents: string[];
			try {
				agents = await readdir(agentsDir);
			} catch (error) {
				// A run that never spawned an agent, or a stray file, has no logs.
				if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") continue;
				throw error;
			}
			for (const agent of agents) {
				if (sessionShuttingDown) return failures;
				const ad = join(agentsDir, agent);
				try {
					for (const name of await readdir(ad)) {
						if (!EVENT_LOG_TEMP_RE.test(name)) continue;
						// No compression takes a day: an older temp file is from a parent that died.
						const temp = join(ad, name);
						if (nowMs() - (await stat(temp)).mtimeMs >= MAX_SUBAGENT_TIMEOUT_MS) await rm(temp, { force: true });
					}
					const eventsPath = join(ad, "events.jsonl");
					const { mtimeMs } = await stat(eventsPath);
					if (isEventLogSettled(safeReadJson(join(ad, "state.json")), mtimeMs, nowMs())) {
						await compressEventLog(eventsPath);
					}
				} catch (error) {
					// Already compressed, or removed while we looked.
					if (errorCode(error) === "ENOENT") continue;
					failures += 1;
					safeAppendLine(join(ad, "stderr.log"), `events compression failed: ${String(error)}`);
				}
			}
		}
		return failures;
	}

	pi.on("session_start", async (_event, ctx) => {
		// Resume the plan, never the processes. A restored active item is
		// interrupted, not a lease on a possibly reused OS process ID.
		trajectory.reset();
		pendingToolMeta.clear();
		recomputeMode(ctx);
		refreshFooter(ctx);
		// Only an interactive parent sweeps, so short print-mode runs never start one.
		if (ctx.hasUI) {
			compressSettledEventLogs().then(
				(failures) => {
					if (failures > 0 && !sessionShuttingDown) {
						ctx.ui.notify(`${failures} sub-agent event log(s) could not be compressed; see their stderr.log`, "warning");
					}
				},
				(error) => {
					if (!sessionShuttingDown) ctx.ui.notify(`Sub-agent event log sweep failed: ${String(error)}`, "warning");
				},
			);
		}
		const entry = [...ctx.sessionManager.getBranch()].reverse().find((candidate) =>
			candidate.type === "custom" && (candidate.customType === "portfolio/checkpoint" || candidate.customType === "portfolio/outcome"),
		);
		if (entry?.type !== "custom" || entry.customType !== "portfolio/checkpoint") return;
		try {
			const restored = restorePortfolioCheckpoint(entry.data);
			if (resolve(restored.cwd) !== resolve(ctx.cwd)) throw new Error("Checkpoint belongs to another checkout");
			if (restored.state.design.capacity > currentCap) throw new Error("Checkpoint exceeds the session capacity");
			const activeTools = pi.getActiveTools();
			if (!activeTools.includes("subagent_spawn") || !activeTools.includes("subagent_wait")) {
				throw new Error("Enable subagent_spawn and subagent_wait to restore this portfolio");
			}
			pi.setActiveTools([...new Set([...activeTools, portfolioTool])]);
			if (!pi.getActiveTools().includes(portfolioTool)) throw new Error("Portfolio dispatch is excluded by this session's tool configuration");
			portfolio = { ...restored, agents: new Map() };
			if (ctx.hasUI) {
				ctx.ui.setStatus(portfolioStatusKey, `Portfolio r${restored.state.design.revision} restored`);
				ctx.ui.notify("Portfolio restored. Interrupted workers are blocked; no worker process was resumed.", "info");
			}
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(`Portfolio not restored: ${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	});

	pi.on("turn_end", async () => {
		trajectory.onTurnEnd();
	});

	pi.on("tool_call", async (event) => {
		const input = event.input as { path?: unknown; command?: unknown } | undefined;
		if (!input) return;
		const path = typeof input.path === "string" ? input.path : undefined;
		const command = typeof input.command === "string" ? input.command : undefined;
		if (path || command) {
			pendingToolMeta.set(event.toolCallId, { path, command });
			while (pendingToolMeta.size > MAX_PENDING_TOOL_META) {
				const oldest = pendingToolMeta.keys().next().value;
				if (oldest === undefined) break;
				pendingToolMeta.delete(oldest);
			}
		}
	});

	pi.on("tool_result", async (event) => {
		const meta = pendingToolMeta.get(event.toolCallId);
		pendingToolMeta.delete(event.toolCallId);
		const errorText = event.isError
			? (event.content ?? [])
				.filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof (c as { text?: unknown }).text === "string")
				.map((c) => c.text)
				.join("\n")
			: "";
		trajectory.onToolEnd({
			toolName: event.toolName,
			isError: event.isError,
			path: meta?.path,
			command: meta?.command,
			errorText,
		});
	});

	pi.on("session_tree", async (_event, ctx) => {
		recomputeMode(ctx);
		refreshFooter(ctx);
	});

	pi.on("agent_settled", async (event, ctx) => {
		if (event.aborted) continuation = undefined;
		if (!continuation) return;
		continuation.ctx = ctx;
		wakePortfolio();
	});

	pi.on("session_shutdown", async (event, ctx) => {
		sessionShuttingDown = true;
		continuation = undefined;
		if (portfolioControl.__piPausePortfolioContinuation === disarmPortfolio) delete portfolioControl.__piPausePortfolioContinuation;
		// The worker message and the OS process need not finish at the same time.
		for (const agent of live.values()) {
			try { cancelAgent(agent); } catch { /* shutdown cancellation is best effort */ }
		}
		if (portfolio) {
			const { design, milestones } = portfolio.state;
			pi.setActiveTools(pi.getActiveTools().filter((name) => name !== portfolioTool));
			pi.appendEntry("portfolio/interrupted", {
				revision: design.revision,
				reason: event.reason,
				agents: [...portfolio.agents],
				unverified: design.items.filter(({ id }) => milestones.get(id)?.state !== "verified").map(({ id }) => id),
			});
			portfolio = undefined;
			if (ctx.hasUI) ctx.ui.setStatus(portfolioStatusKey, undefined);
		}
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
	});

	// Stash unused helpers/state-only-vars so TS doesn't flag them.
	void readdirSync;
	void statSync;
	void currentCap;
	void parentSessionId;
}
