import { posix, win32 } from "node:path";

export const SUBAGENT_THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

export type SubagentThinkingLevel = (typeof SUBAGENT_THINKING_LEVELS)[number];

const SUBAGENT_THINKING_SET: ReadonlySet<string> = new Set(SUBAGENT_THINKING_LEVELS);

export interface AgentRoleCapabilities {
	tools?: unknown;
	thinking?: unknown;
}

export const MIN_SUBAGENT_TIMEOUT_MS = 1000;
export const MAX_SUBAGENT_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_SUBAGENT_TOOLS = [
	"read",
	"bash",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
] as const;

const PROTECTED_EXTRA_ARG_FLAGS = new Set([
	"--extension",
	"-e",
	"--no-extensions",
	"-ne",
]);

/**
 * Child extension loading is owned by the orchestrator. Letting a model add an
 * extension would restore subagent_spawn and permit recursive delegation.
 */
export function assertSafeExtraArgs(args: readonly string[]): void {
	for (const arg of args) {
		const normalized = arg.trim().toLowerCase();
		if (
			PROTECTED_EXTRA_ARG_FLAGS.has(normalized) ||
			normalized.startsWith("--extension=") ||
			normalized.startsWith("-e=")
		) {
			throw new Error(`extra_args may not control extension loading: ${arg}`);
		}
	}
}

/**
 * Resolve executable role capabilities. A named role with no valid tool list
 * fails closed. An unnamed sub-agent keeps the bounded worker-compatible set.
 */
export function resolveRoleTools(
	inSubagent: boolean,
	roleName: string,
	role: AgentRoleCapabilities | undefined,
): string[] | undefined {
	if (!inSubagent) return undefined;
	if (!roleName) return [...DEFAULT_SUBAGENT_TOOLS];
	if (!role || !Array.isArray(role.tools)) return [];
	if (!role.tools.every((tool) => typeof tool === "string" && tool.trim().length > 0)) {
		return [];
	}
	return [...new Set(role.tools)];
}

/**
 * Resolve child thinking level: explicit caller selection wins, then a valid
 * default from the role definition; otherwise omit so Pi uses settings.json.
 */
export function resolveChildThinking(
	requested: unknown,
	role: AgentRoleCapabilities | undefined,
): SubagentThinkingLevel | undefined {
	if (typeof requested === "string") {
		const trimmed = requested.trim();
		if (trimmed.length > 0) {
			if (!SUBAGENT_THINKING_SET.has(trimmed)) {
				throw new Error(`Invalid thinking level: ${trimmed}`);
			}
			return trimmed as SubagentThinkingLevel;
		}
	}
	if (typeof role?.thinking === "string" && SUBAGENT_THINKING_SET.has(role.thinking)) {
		return role.thinking as SubagentThinkingLevel;
	}
	return undefined;
}

export function normalizeSubagentTimeoutMs(value: number | undefined): number | undefined {
	if (value === undefined) return undefined;
	if (
		!Number.isFinite(value) ||
		value < MIN_SUBAGENT_TIMEOUT_MS ||
		value > MAX_SUBAGENT_TIMEOUT_MS
	) {
		throw new Error(
			`timeout_ms must be between ${MIN_SUBAGENT_TIMEOUT_MS} and ${MAX_SUBAGENT_TIMEOUT_MS}`,
		);
	}
	return Math.floor(value);
}

export function shouldTimeoutAgent(status: string): boolean {
	return status === "starting" || status === "streaming";
}

interface ModelIdentity {
	provider: string;
	id: string;
}

interface ChildModelRegistry {
	getAll(): readonly ModelIdentity[];
	getAvailable(): readonly ModelIdentity[];
}

export function resolveChildModel(
	requested: { provider?: string; model?: string },
	parent: ModelIdentity | undefined,
	registry: ChildModelRegistry,
): { provider?: string; model?: string } {
	if (requested.provider) {
		if (requested.model) return { provider: requested.provider, model: requested.model };
		if (parent?.provider === requested.provider) return { provider: parent.provider, model: parent.id };
		// Pi's CLI requires --model with --provider. Use the first available
		// model on the requested provider rather than silently switching providers.
		const available = registry.getAvailable().find((model) => model.provider === requested.provider);
		if (!available) throw new Error(`No available model for provider "${requested.provider}"; specify a model or configure provider auth.`);
		return { provider: available.provider, model: available.id };
	}

	if (!requested.model) return { provider: parent?.provider, model: parent?.id };
	// IDs can contain slashes (e.g. gateway models). Only a registered provider
	// prefix denotes an explicit switch, unless it's an exact ID on the parent.
	const separator = requested.model.indexOf("/");
	if (separator > 0) {
		const prefix = requested.model.slice(0, separator);
		const models = registry.getAll();
		const exactParentId = models.find((model) => model.provider === parent?.provider && model.id === requested.model);
		if (!exactParentId) {
			const qualified = models.find((model) => model.provider === prefix);
			if (qualified) return { provider: qualified.provider, model: requested.model.slice(separator + 1) };
		}
	}
	return { provider: parent?.provider, model: requested.model };
}

export interface ChildArgvOptions {
	instruction: string;
	guardianPath: string;
	model?: string;
	thinking?: string;
	provider?: string;
	extraArgs: readonly string[];
}

export function buildSubagentChildArgv(options: ChildArgvOptions): string[] {
	assertSafeExtraArgs(options.extraArgs);
	const argv = [
		"-p",
		"--mode",
		"json",
		"--no-session",
		"--no-context-files",
		"--no-extensions",
		"--extension",
		options.guardianPath,
		"--no-mcp",
	];
	if (options.model) argv.push("--model", options.model);
	if (options.thinking) argv.push("--thinking", options.thinking);
	if (options.provider) argv.push("--provider", options.provider);
	argv.push(...options.extraArgs, options.instruction);
	return argv;
}

const TERMINAL_AGENT_STATUSES = new Set(["done", "aborted", "error"]);

/** Streaming events past this many bytes per child are not logged. */
export const MAX_STREAMING_EVENT_BYTES = 64 * 1024 * 1024;
/** How long a finished child's log must stay unchanged before compression. */
export const EVENT_LOG_QUIET_MS = 60_000;

export type EventLogAction = "write" | "skip" | "truncate";

/**
 * Bound one child's events.jsonl. Only streaming progress is dropped:
 * message_end and tool_execution_end carry the final content. A hung tool
 * that re-sent the same output several times a second once wrote 5 GB.
 * "truncate" means: log a marker instead of this line, then drop the rest.
 */
export function createEventLogFilter(
	maxStreamingBytes = MAX_STREAMING_EVENT_BYTES,
): (event: unknown, line: string) => EventLogAction {
	const lastUpdates = new Map<string, string>();
	let streamingBytes = 0;
	return (event, line) => {
		const { type, toolCallId } = (event ?? {}) as { type?: unknown; toolCallId?: unknown };
		const callId = typeof toolCallId === "string" ? toolCallId : "";
		if (type === "tool_execution_end" && callId) lastUpdates.delete(callId);
		if (type !== "message_update" && type !== "tool_execution_update") return "write";
		if (type === "tool_execution_update" && callId) {
			if (lastUpdates.get(callId) === line) return "skip";
			lastUpdates.set(callId, line);
		}
		if (streamingBytes > maxStreamingBytes) return "skip";
		streamingBytes += line.length;
		return streamingBytes > maxStreamingBytes ? "truncate" : "write";
	};
}

/**
 * Whether nothing can still append to an agent's events.jsonl. Recorded PIDs
 * are deliberately ignored: one may since belong to an unrelated process. A
 * non-terminal state means its parent died mid-run, so the log must then stay
 * unchanged for longer than any worker deadline.
 */
export function isEventLogSettled(state: unknown, lastWriteMs: number, nowMs: number): boolean {
	const { status, endedAt } = (state ?? {}) as { status?: unknown; endedAt?: unknown };
	const ended = typeof endedAt === "number" && typeof status === "string" && TERMINAL_AGENT_STATUSES.has(status);
	return nowMs - lastWriteMs >= (ended ? EVENT_LOG_QUIET_MS : MAX_SUBAGENT_TIMEOUT_MS);
}

function normalizeComparePath(absPath: string, isWin32: boolean): string {
	const slashed = absPath.replaceAll("\\", "/").replace(/\/+$/, "");
	return isWin32 ? slashed.toLowerCase() : slashed;
}

function globToRegExp(pattern: string, isWin32: boolean): RegExp {
	const escaped = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*\*\//g, "\0")
		.replace(/\*\*/g, "\x01")
		.replace(/\*/g, "[^/]*")
		.replace(/\0/g, "(?:.+/)?")
		.replace(/\x01/g, ".*");
	return new RegExp(`^${escaped}$`, isWin32 ? "i" : "");
}

/**
 * Enforce an optional file-ownership write boundary for edit/write tool calls.
 * Supports exact file paths, directory prefixes, and `*` / `**` globs resolved
 * against the subagent's working directory. Relative rules never match outside cwd.
 */
export function isWritePathAllowed(
	targetPath: string,
	cwd: string,
	allowedEntries: readonly string[],
	isWin32: boolean,
): boolean {
	const trimmedTarget = targetPath.trim();
	if (!trimmedTarget) return false;
	const pathImpl = isWin32 ? win32 : posix;
	const absCwd = pathImpl.resolve(cwd);
	const absTarget = pathImpl.resolve(absCwd, trimmedTarget);
	const normTarget = normalizeComparePath(absTarget, isWin32);
	const relRaw = pathImpl.relative(absCwd, absTarget).replaceAll("\\", "/");
	const insideCwd = relRaw !== ".." && !relRaw.startsWith("../") && !pathImpl.isAbsolute(relRaw);

	let hasRules = false;
	for (const rawEntry of allowedEntries) {
		const entry = rawEntry.trim();
		if (!entry) continue;
		hasRules = true;
		const normalizedEntry = entry.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
		if (normalizedEntry.includes("*")) {
			if (pathImpl.isAbsolute(entry)) {
				if (globToRegExp(normalizeComparePath(entry, isWin32), isWin32).test(normTarget)) return true;
			} else if (insideCwd && globToRegExp(normalizedEntry, isWin32).test(relRaw)) {
				return true;
			}
			continue;
		}
		const normAllowed = normalizeComparePath(pathImpl.resolve(absCwd, entry), isWin32);
		if (normTarget === normAllowed || normTarget.startsWith(`${normAllowed}/`)) return true;
	}
	return !hasRules;
}
