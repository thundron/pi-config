export interface AgentRoleCapabilities {
	tools?: unknown;
}

export const DEFAULT_SUBAGENT_TIMEOUT_MS = 30 * 60 * 1000;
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

export function normalizeSubagentTimeoutMs(value: number | undefined): number {
	if (value === undefined) return DEFAULT_SUBAGENT_TIMEOUT_MS;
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
