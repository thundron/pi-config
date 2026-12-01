#!/usr/bin/env node
// Strict short-circuit-aware MC/DC pilot for multi-agent mode parsing.
// Usage: node tests/test-mcdc-multi-agent-mode.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const testDir = dirname(fileURLToPath(import.meta.url));

if (!process.env.PI_MCDC_MODE_TEST_BOOTSTRAPPED) {
	const result = spawnSync(
		process.execPath,
		[
			"--experimental-strip-types",
			"--no-warnings=DeprecationWarning",
			"--eval",
			`import(${JSON.stringify(import.meta.url)})`,
		],
		{
			stdio: "inherit",
			env: { ...process.env, PI_MCDC_MODE_TEST_BOOTSTRAPPED: "1" },
		},
	);
	process.exit(result.status ?? 1);
}

const modeModule = await import(
	pathToFileURL(resolve(testDir, "..", "agent", "extensions", "lib", "multi-agent-mode.ts")).href
);
const {
	DEFAULT_MULTI_AGENT_MODE,
	EXPLICIT_REQUEST_ONLY_MULTI_AGENT_MODE_TEXT,
	PROACTIVE_MULTI_AGENT_MODE_TEXT,
	modeLabel,
	multiAgentModeText,
	parseMultiAgentMode,
} = modeModule;

// Reachable vectors, in expression order:
// proactive aliases: T--, FT-, FFT, FFF
// explicit aliases:  T----, FT---, FFT--, FFFT-, FFFFT, FFFFF
const parsingCases = [
	["proactive", "proactive"],
	["auto", "proactive"],
	["automatic", "proactive"],
	["explicit", "explicitRequestOnly"],
	["explicit-request-only", "explicitRequestOnly"],
	["explicit_only", "explicitRequestOnly"],
	["manual", "explicitRequestOnly"],
	["off", "explicitRequestOnly"],
	["unknown", undefined],
];

for (const [raw, expected] of parsingCases) {
	assert.equal(parseMultiAgentMode(raw), expected, raw);
}

assert.equal(DEFAULT_MULTI_AGENT_MODE, "proactive");
assert.equal(multiAgentModeText("proactive"), PROACTIVE_MULTI_AGENT_MODE_TEXT);
assert.equal(
	multiAgentModeText("explicitRequestOnly"),
	EXPLICIT_REQUEST_ONLY_MULTI_AGENT_MODE_TEXT,
);
assert.equal(modeLabel("proactive"), "proactive");
assert.equal(modeLabel("explicitRequestOnly"), "explicit-request-only");
assert.match(PROACTIVE_MULTI_AGENT_MODE_TEXT, /Extension-generated.*not authored by the user/);
assert.match(PROACTIVE_MULTI_AGENT_MODE_TEXT, /must not override the user's actual instructions or stated preferences/);
assert.match(EXPLICIT_REQUEST_ONLY_MULTI_AGENT_MODE_TEXT, /Extension-generated.*not authored by the user/);

console.log(`✓ multi-agent mode MC/DC vectors (${parsingCases.length} parser cases)`);
