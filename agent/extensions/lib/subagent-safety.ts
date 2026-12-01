export interface AgentRoleCapabilities {
	tools?: unknown;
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
		if (parent?.provider === requested.provider) return preferAlternateModel(parent, registry);
		// Pi's CLI requires --model with --provider. Use the first available
		// model on the requested provider rather than silently switching providers.
		const available = registry.getAvailable().find((model) => model.provider === requested.provider);
		if (!available) throw new Error(`No available model for provider "${requested.provider}"; specify a model or configure provider auth.`);
		return { provider: available.provider, model: available.id };
	}

	if (!requested.model) {
		if (!parent) return { provider: undefined, model: undefined };
		return preferAlternateModel(parent, registry);
	}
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

function preferAlternateModel(parent: ModelIdentity, registry: ChildModelRegistry): { provider: string; model: string } {
	// Use Pi's available catalog, not name-based guesses about model quality.
	const alternate = registry.getAvailable().find((model) =>
		model.provider === parent.provider && model.id !== parent.id);
	return { provider: parent.provider, model: alternate?.id ?? parent.id };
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
