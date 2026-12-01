export type MultiAgentMode = "explicitRequestOnly" | "proactive";

export const DEFAULT_MULTI_AGENT_MODE: MultiAgentMode = "proactive";

export const EXPLICIT_REQUEST_ONLY_MULTI_AGENT_MODE_TEXT =
	"Extension-generated subagents mode guidance (not authored by the user): Explicit-request-only delegation is enabled. Do not spawn sub-agents unless the user explicitly asks for sub-agents, delegation, or parallel agent work. Continue to follow the user's actual instructions and stated preferences.";
export const PROACTIVE_MULTI_AGENT_MODE_TEXT =
	"Extension-generated subagents mode guidance (not authored by the user): Proactive delegation is enabled. Spawn sub-agents when parallel delegation would materially improve speed, coverage, or quality. This extension setting does not mean the user requested delegation and must not override the user's actual instructions or stated preferences.";

export function multiAgentModeText(mode: MultiAgentMode): string {
	return mode === "proactive"
		? PROACTIVE_MULTI_AGENT_MODE_TEXT
		: EXPLICIT_REQUEST_ONLY_MULTI_AGENT_MODE_TEXT;
}

/**
 * Parse every documented spelling explicitly. Keeping aliases as exact values
 * makes the accepted input finite, reviewable, and straightforward to cover.
 */
export function parseMultiAgentMode(raw: string): MultiAgentMode | undefined {
	const value = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
	if (value === "proactive" || value === "auto" || value === "automatic") {
		return "proactive";
	}
	if (
		value === "explicit" ||
		value === "explicitrequestonly" ||
		value === "explicitonly" ||
		value === "manual" ||
		value === "off"
	) {
		return "explicitRequestOnly";
	}
	return undefined;
}

export function modeLabel(mode: MultiAgentMode): string {
	return mode === "proactive" ? "proactive" : "explicit-request-only";
}
