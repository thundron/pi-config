#!/usr/bin/env node
// Bundles Pi Swarm Studio (v1.5.0) into a single CSP-clean HTML document at
// antigravity/pi-orchestrator/dist/app.html (< 10 MiB, zero external fetches).

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const uiDir = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(uiDir, "..");
const outDir = resolve(pluginDir, "dist");
const outFile = resolve(outDir, "app.html");

const nodeModuleRoots = [
	resolve(uiDir, "node_modules"),
	resolve(process.env.USERPROFILE || process.env.HOME || "", ".gemini", "config", "plugins", "thinking-trace", "node_modules"),
].filter((p) => existsSync(p));

function resolveFromRoots(pkg) {
	for (const root of nodeModuleRoots) {
		try {
			return require.resolve(pkg, { paths: [root] });
		} catch {
			/* try next */
		}
	}
	throw new Error(`Could not resolve "${pkg}" from: ${nodeModuleRoots.join(", ")}`);
}

const esbuild = require(resolveFromRoots("esbuild"));

const result = await esbuild.build({
	entryPoints: [resolve(uiDir, "src/app.js")],
	bundle: true,
	format: "esm",
	platform: "browser",
	target: ["es2022"],
	minify: true,
	write: false,
	nodePaths: nodeModuleRoots,
});

const jsBundle = result.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");

const css = `
:root {
  --bg: #09090b;
  --surface: #111115;
  --surface-glass: rgba(16, 16, 21, 0.86);
  --surface-hi: #18181f;
  --border: rgba(255, 255, 255, 0.08);
  --border-hi: rgba(255, 255, 255, 0.16);
  --text: #f4f4f5;
  --text-2: #a1a1aa;
  --text-3: #686873;
  --green: #4ade80;
  --emerald: #34d399;
  --blue: #60a5fa;
  --blue-pill-bg: rgba(59, 130, 246, 0.14);
  --blue-pill-fg: #93c5fd;
  --amber: #fbbf24;
  --red: #f87171;
  --font: var(--font-sans, "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  --mono: ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace;
}

* { box-sizing: border-box; margin: 0; padding: 0; }
html, body {
  width: 100%; height: 100%; overflow: hidden;
  background: var(--bg); color: var(--text);
  font-family: var(--font); font-size: 13px; line-height: 1.45;
  font-variant-numeric: tabular-nums;
  -webkit-font-smoothing: antialiased; user-select: none;
}
/* Dark slim custom scrollbars (no white Windows scrollbars!) */
::-webkit-scrollbar { width: 7px; height: 7px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.12); border-radius: 999px; }
::-webkit-scrollbar-thumb:hover { background: rgba(255,255,255,0.22); }

.hidden { display: none !important; }
button, input { font: inherit; color: inherit; }
button { cursor: pointer; }
.ico { width: 14px; height: 14px; stroke: currentColor; fill: none; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; flex-shrink: 0; }

/* ── STUDIO SHELL ── */
.studio {
  position: relative; width: 100%; height: 100vh;
  display: flex; flex-direction: column; overflow: hidden;
  background: var(--bg);
}

/* ── TOP GLASS HUD BAR ── */
.hud-bar {
  position: relative; z-index: 30; height: 50px; flex-shrink: 0;
  display: grid; grid-template-columns: minmax(110px, 1fr) auto minmax(90px, 1fr); align-items: center; gap: 10px;
  padding: 0 14px;
  background: rgba(9, 9, 11, 0.9);
  backdrop-filter: blur(16px);
  border-bottom: 1px solid var(--border);
}
@media (max-width: 960px) {
  #dialDone, #dialCost { display: none; }
}
@media (max-width: 740px) {
  .lens-btn .ico { display: none; }
  .lens-btn { padding: 5px 9px; }
}
.hud-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
.brand-logo { display: flex; align-items: center; flex-shrink: 0; }
.custom-title {
  font-size: 13.5px; font-weight: 600; letter-spacing: -0.015em;
  color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.title-switcher {
  display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 220px;
  padding: 4px 9px; border-radius: 8px;
  background: var(--surface); border: 1px solid var(--border);
  font-size: 12px; font-weight: 500; color: var(--text-2);
  transition: background 120ms, border-color 120ms, color 120ms;
}
.title-switcher.is-primary-title {
  background: transparent; border-color: transparent;
  padding: 4px 8px; font-size: 13.5px; font-weight: 600; color: var(--text);
  letter-spacing: -0.015em;
}
.title-switcher:not(:disabled):hover {
  background: rgba(255, 255, 255, 0.06); border-color: var(--border-hi); color: var(--text);
}
.title-switcher:disabled { cursor: default; }
.title-switcher.is-archive {
  border-color: rgba(251, 191, 36, 0.35); color: #fcd34d; background: rgba(251, 191, 36, 0.08);
}
.back-live-btn {
  padding: 3px 8px; border-radius: 7px; border: 1px solid rgba(52, 211, 153, 0.38);
  background: rgba(52, 211, 153, 0.12); color: #6ee7b7; font-size: 11px; font-weight: 500;
  white-space: nowrap;
}
.back-live-btn:hover { background: rgba(52, 211, 153, 0.22); }
.ts-label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ts-chev { width: 12px; height: 12px; opacity: 0.55; flex-shrink: 0; }

/* 4-Lens Segmented Pill */
.lens-bar {
  display: flex; align-items: center; gap: 2px;
  padding: 3px; border-radius: 10px;
  background: var(--surface); border: 1px solid var(--border);
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.03);
}
.lens-btn {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 5px 11px; border-radius: 7px; border: none; background: transparent;
  color: var(--text-2); font-size: 12px; font-weight: 500;
  transition: background 140ms ease, color 140ms ease;
}
.lens-btn:hover { color: var(--text); background: rgba(255,255,255,0.045); }
.lens-btn.active {
  background: rgba(255, 255, 255, 0.1); color: var(--text); font-weight: 600;
  box-shadow: inset 0 0 0 1px rgba(255,255,255,0.08);
}
.lens-badge { font-size: 10.5px; font-family: var(--mono); color: var(--text-3); }
.lens-btn.active .lens-badge { color: var(--blue-pill-fg); }

/* Right Telemetry Dials */
.hud-right { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.dial-pill {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 3px 9px 3px 5px; border-radius: 999px;
  background: var(--surface); border: 1px solid var(--border);
  font-size: 11.5px; font-family: var(--mono); color: var(--text-2);
}
.dial-pill.is-hot { border-color: rgba(52,211,153,0.38); color: #6ee7b7; }
.cost-pill {
  padding: 4px 9px; border-radius: 999px;
  background: var(--surface); border: 1px solid var(--border);
  font-size: 11.5px; font-family: var(--mono); color: var(--text-2);
}
.live-pill {
  display: inline-flex; align-items: center; gap: 6px;
  font-size: 11.5px; color: var(--emerald); font-weight: 500; padding-left: 2px;
}
.live-pill.idle { color: var(--text-3); }
.live-dot {
  width: 7px; height: 7px; border-radius: 50%; background: var(--emerald);
  box-shadow: 0 0 8px rgba(52, 211, 153, 0.7); animation: pulseDot 2s infinite;
}
.live-pill.idle .live-dot { background: var(--text-3); box-shadow: none; animation: none; }
@keyframes pulseDot { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.45; transform: scale(0.85); } }

/* ── CUSTOM OBSIDIAN GLASS POPOVER MENU ── */
.glass-menu {
  position: fixed; z-index: 90; min-width: 210px; max-width: 310px; max-height: 320px; overflow-y: auto;
  padding: 5px; border-radius: 12px;
  background: rgba(16, 16, 22, 0.96); backdrop-filter: blur(20px);
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 18px 46px rgba(0, 0, 0, 0.75), inset 0 1px 0 rgba(255, 255, 255, 0.06);
  display: flex; flex-direction: column; gap: 2px;
}
.gm-header {
  padding: 5px 9px 4px; font-size: 10.5px; font-weight: 600;
  text-transform: uppercase; letter-spacing: 0.06em; color: var(--text-3);
}
.gm-item {
  width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 7px 9px; border-radius: 8px; border: none; background: transparent;
  color: var(--text-2); font-size: 12px; text-align: left;
  transition: background 100ms, color 100ms;
}
.gm-item:hover { background: rgba(255,255,255,0.07); color: var(--text); }
.gm-item.active { background: rgba(96,165,250,0.12); color: var(--text); font-weight: 600; }
.gm-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
.gm-label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.gm-right { display: flex; align-items: center; gap: 7px; flex-shrink: 0; }
.gm-meta { font-size: 10.5px; font-family: var(--mono); color: var(--text-3); }
.gm-check { color: var(--blue-pill-fg); font-size: 12px; font-weight: 700; }
.gm-dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }
.gm-dot.live { background: var(--emerald); box-shadow: 0 0 6px rgba(52,211,153,0.7); }
.gm-dot.dim { background: rgba(255,255,255,0.2); }

/* ── MAIN VIEWPORT ── */
.lens-pane { position: relative; flex: 1; min-height: 0; overflow: hidden; display: flex; flex-direction: column; }

/* ── LENS 1: SPATIAL CANVAS ── */
.canvas-pane {
  background-color: var(--bg);
  background-image: radial-gradient(rgba(255, 255, 255, 0.08) 1px, transparent 1px);
  background-size: 24px 24px;
}
.canvas-mount { position: absolute; inset: 0; }
.spatial-stage { position: absolute; inset: 0; cursor: grab; overflow: hidden; }
.spatial-stage.panning { cursor: grabbing; }
.spatial-svg { display: block; width: 100%; height: 100%; }
.spatial-embedded-wrap {
  position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
  transform-origin: center center;
}
.graph-svg { width: 100%; max-width: 780px; height: auto; display: block; }
.spatial-edge { transition: opacity 160ms ease; }
.worker-pod { cursor: pointer; transition: opacity 160ms ease, filter 140ms ease; }
.worker-pod.is-retired { opacity: 0.72; }
.worker-pod:hover { opacity: 1; filter: drop-shadow(0 8px 22px rgba(0, 0, 0, 0.68)); }
.graph-node-hit { cursor: pointer; }
.graph-node-hit:hover { filter: brightness(1.15); }
.pod-pulse-ring { animation: podBreath 2.4s ease-in-out infinite; }
@keyframes podBreath { 0%, 100% { opacity: 0.78; } 50% { opacity: 0.18; } }
.pod-energy-bar { animation: podEnergy 1.8s ease-in-out infinite; }
@keyframes podEnergy { 0%, 100% { opacity: 0.9; } 50% { opacity: 0.3; } }

.eq-b1 { transform-origin: 1px 14px; animation: eqBounce 0.9s ease-in-out infinite; }
.eq-b2 { transform-origin: 6px 14px; animation: eqBounce 0.7s ease-in-out 0.2s infinite; }
.eq-b3 { transform-origin: 11px 14px; animation: eqBounce 1.1s ease-in-out 0.35s infinite; }
@keyframes eqBounce { 0%, 100% { transform: scaleY(0.45); } 50% { transform: scaleY(1); } }

/* Floating Comms Ticker (top-center subtle pill) */
.comms-ticker {
  position: absolute; top: 12px; left: 50%; transform: translateX(-50%); z-index: 20;
  max-width: min(620px, calc(100% - 36px));
  display: flex; align-items: center; gap: 8px;
  padding: 5px 13px; border-radius: 999px;
  background: var(--surface-glass); backdrop-filter: blur(16px);
  border: 1px solid var(--border);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.48), inset 0 1px 0 rgba(255,255,255,0.05);
  cursor: pointer; transition: border-color 140ms ease, background 140ms ease;
}
.comms-ticker:hover { border-color: rgba(96,165,250,0.42); background: rgba(22, 22, 29, 0.92); }
.ct-from { font-size: 11.5px; font-weight: 600; color: var(--text); white-space: nowrap; }
.ct-arrow { font-size: 11px; color: var(--blue-pill-fg); white-space: nowrap; }
.ct-msg { font-size: 12px; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* Floating Replay / Expanded Comms Detail Card */
.replay-step-card {
  position: absolute; top: 14px; right: 16px; z-index: 24;
  width: min(400px, calc(100% - 32px)); max-height: min(320px, 46vh);
  display: flex; flex-direction: column;
  background: rgba(15, 15, 20, 0.94); backdrop-filter: blur(18px);
  border: 1px solid rgba(255,255,255,0.12); border-radius: 13px;
  box-shadow: 0 18px 44px rgba(0, 0, 0, 0.65), inset 0 1px 0 rgba(255,255,255,0.06);
  overflow: hidden; user-select: text;
}
.rsc-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 10px 13px; border-bottom: 1px solid var(--border);
}
.rsc-who { display: flex; align-items: center; gap: 7px; min-width: 0; }
.rsc-sender { font-size: 12px; font-weight: 600; color: var(--text); }
.rsc-right { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.rsc-time { font-size: 10.5px; font-family: var(--mono); color: var(--text-3); }
.rsc-link {
  border: none; background: rgba(96,165,250,0.12); color: var(--blue-pill-fg);
  padding: 2px 7px; border-radius: 6px; font-size: 11px; font-weight: 500;
}
.rsc-link:hover { background: rgba(96,165,250,0.22); }
.rsc-x { border: none; background: transparent; color: var(--text-3); font-size: 15px; line-height: 1; padding: 0 3px; }
.rsc-x:hover { color: var(--text); }
.rsc-body { padding: 11px 13px; overflow-y: auto; font-size: 12.5px; color: #d4d4d8; line-height: 1.5; }

/* Collision-Free Responsive Bottom Dock Bar (NEVER overlaps at any width!) */
.canvas-bottom-bar {
  position: absolute; bottom: 14px; left: 14px; right: 14px; z-index: 22;
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  pointer-events: none;
}
.canvas-bottom-bar .dock-capsule { pointer-events: auto; }
@media (max-width: 1040px) {
  .canvas-bottom-bar { justify-content: center; }
}

.dock-capsule {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 4px 7px; border-radius: 11px;
  background: var(--surface-glass); backdrop-filter: blur(16px);
  border: 1px solid var(--border);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255,255,255,0.05);
}
.dock-btn {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 4px 8px; border-radius: 7px; border: 1px solid transparent;
  background: transparent; color: var(--text-2); font-size: 11.5px; font-weight: 500;
  transition: background 120ms, color 120ms;
}
.dock-btn:hover { background: rgba(255,255,255,0.065); color: var(--text); }
.dock-btn.active { background: rgba(255,255,255,0.11); color: var(--text); border-color: rgba(255,255,255,0.08); }
.dock-sep { width: 1px; height: 15px; background: var(--border); margin: 0 2px; }
.replay-slider { width: 108px; accent-color: var(--blue); cursor: pointer; }
.replay-stamp { font-size: 11px; font-family: var(--mono); color: var(--text-3); white-space: nowrap; padding: 0 3px; }
.zoom-pct { font-size: 11px; font-family: var(--mono); color: var(--text-2); min-width: 34px; text-align: center; }

.quick-steer-input {
  width: 195px; transition: width 180ms ease;
  background: transparent; border: none; outline: none;
  font-size: 12px; color: var(--text); padding: 3px 6px;
}
.quick-steer-input:focus { width: 270px; }
.quick-steer-input::placeholder { color: var(--text-3); }

/* Swap play/pause SVG icon cleanly via data-playing */
#replayPlay .ico-pause { display: none; }
#replayPlay[data-playing="1"] .ico-play { display: none; }
#replayPlay[data-playing="1"] .ico-pause { display: block; }

/* ── LENS 2: PERFETTO TIMELINE ── */
.timeline-pane { padding: 14px 20px 18px; display: flex; flex-direction: column; gap: 12px; overflow: hidden; }
.tl-toolbar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  max-width: 1180px; width: 100%; margin: 0 auto; flex-shrink: 0;
}
.tl-legend { display: flex; align-items: center; gap: 12px; font-size: 11px; color: var(--text-3); }
.tl-leg-item { display: inline-flex; align-items: center; gap: 5px; }
.tl-swatch { width: 8px; height: 8px; border-radius: 2px; display: inline-block; }
.tl-mount-scroll { flex: 1; min-height: 0; overflow: auto; }
.tl-shell {
  max-width: 1180px; width: 100%; margin: 0 auto;
  background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
  overflow: hidden;
}
.tl-top-strip { display: flex; align-items: stretch; border-bottom: 1px solid var(--border); background: rgba(255,255,255,0.015); }
.tl-gutter { width: 198px; flex-shrink: 0; border-right: 1px solid var(--border); }
.tl-top-meta { padding: 12px 14px; display: flex; flex-direction: column; justify-content: center; gap: 3px; }
.tl-strip-title { font-size: 12px; font-weight: 600; color: var(--text); }
.tl-strip-sub { font-size: 10.5px; font-family: var(--mono); color: var(--text-3); }
.tl-spark-scroll { flex: 1; overflow: hidden; }
.tl-spark-svg { display: block; }
.tl-body { display: flex; align-items: flex-start; position: relative; }
.tl-gutter-col { width: 198px; flex-shrink: 0; border-right: 1px solid var(--border); }
.tl-lane-label {
  width: 100%; display: flex; align-items: center; gap: 9px;
  padding: 0 12px; border: none; border-bottom: 1px solid rgba(255,255,255,0.045);
  background: transparent; text-align: left; transition: background 120ms;
}
.tl-lane-label:hover { background: rgba(255,255,255,0.04); }
.tl-lane-info { min-width: 0; flex: 1; }
.tl-lane-name { font-size: 12px; font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tl-lane-meta { font-size: 10.5px; font-family: var(--mono); color: var(--text-3); }
.tl-track-wrap { position: relative; flex: 1; overflow-x: auto; }
.tl-track-svg { display: block; }
.tl-bar-hit { cursor: pointer; }
.tl-bar-hit:hover rect { filter: brightness(1.22); }
.tl-cursor { pointer-events: none; }
.tl-scrub-pill {
  position: absolute; top: 6px; z-index: 5; pointer-events: none;
  padding: 3px 8px; border-radius: 6px;
  background: rgba(16, 16, 22, 0.94); border: 1px solid rgba(96,165,250,0.45);
  font-size: 10.5px; font-family: var(--mono); color: var(--blue-pill-fg); white-space: nowrap;
}

/* ── LENS 3: SQUARIFIED TERRITORY TREEMAP ── */
.territory-pane { padding: 14px 20px 18px; display: flex; flex-direction: column; gap: 12px; overflow: hidden; }
.terr-toolbar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-shrink: 0;
  max-width: 1180px; width: 100%; margin: 0 auto;
}
.terr-summary { font-size: 11.5px; font-family: var(--mono); color: var(--text-3); }
.seg-group {
  display: inline-flex; align-items: center; gap: 2px;
  padding: 3px; border-radius: 9px; background: var(--surface); border: 1px solid var(--border);
}
.terr-mount {
  flex: 1; min-height: 0; display: flex; flex-direction: column; align-items: center; gap: 10px;
  max-width: 1180px; width: 100%; margin: 0 auto;
}
.terr-canvas { position: relative; flex-shrink: 0; }
.terr-dir-frame {
  position: absolute; border-radius: 12px;
  background: rgba(255, 255, 255, 0.02); border: 1px solid var(--border); overflow: hidden;
}
.terr-dir-title {
  padding: 5px 10px; font-size: 10.5px; font-family: var(--mono); font-weight: 600;
  color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.terr-block {
  position: absolute; border-radius: 9px; border: 1px solid var(--border);
  padding: 8px 10px; overflow: hidden; cursor: pointer;
  display: flex; flex-direction: column; gap: 3px;
  transition: transform 140ms ease, filter 140ms ease, border-color 140ms ease;
}
.terr-block:hover { filter: brightness(1.16); transform: translateY(-1px); z-index: 3; }
.terr-block.is-running { box-shadow: inset 0 0 0 1px rgba(52,211,153,0.45); }
.terr-block-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
.terr-owner { font-size: 11.5px; font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.terr-live-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--emerald); margin-left: auto; animation: pulseDot 1.8s infinite; }
.terr-file-name { font-size: 12.5px; font-weight: 600; font-family: var(--mono); color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.terr-big-metric { font-size: 17px; font-weight: 700; font-family: var(--mono); color: #fff; letter-spacing: -0.02em; }
.terr-sub { font-size: 10.5px; font-family: var(--mono); color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.terr-quick-actions { margin-top: auto; display: flex; gap: 6px; }
.terr-mini-btn {
  padding: 2px 7px; border-radius: 5px; border: 1px solid rgba(255,255,255,0.14);
  background: rgba(9, 9, 11, 0.58); color: var(--text); font-size: 10.5px;
}
.terr-mini-btn:hover { background: rgba(9, 9, 11, 0.88); border-color: rgba(96,165,250,0.6); color: var(--blue-pill-fg); }
.terr-scouts-dock {
  width: 100%; display: flex; align-items: center; gap: 7px; flex-wrap: wrap;
  padding: 7px 12px; border-radius: 10px; background: var(--surface); border: 1px solid var(--border);
}
.terr-scouts-label { font-size: 11px; color: var(--text-3); font-weight: 500; margin-right: 4px; }
.terr-scout-chip {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 3px 9px; border-radius: 999px;
  background: rgba(255,255,255,0.03); border: 1px solid var(--border);
  font-size: 11px; color: var(--text-2);
}
.terr-scout-chip:hover { border-color: var(--border-hi); color: var(--text); }
.terr-scout-chip.live { border-color: rgba(52,211,153,0.45); color: #6ee7b7; }

/* ── LENS 4: EDITORIAL BOARD ── */
.board-pane { padding: 14px 20px 0; align-items: center; }
.board-shell { width: 100%; max-width: 780px; flex: 1; min-height: 0; display: flex; flex-direction: column; }
.board-search-row { display: flex; gap: 8px; margin-bottom: 10px; }
.search-input {
  flex: 1; padding: 7px 12px; border-radius: 9px;
  background: var(--surface); border: 1px solid var(--border); color: var(--text); outline: none;
}
.search-input:focus { border-color: var(--border-hi); }
.icon-btn {
  padding: 7px 11px; border-radius: 9px; background: var(--surface);
  border: 1px solid var(--border); color: var(--text-2);
}
.icon-btn:hover { color: var(--text); border-color: var(--border-hi); }
.icon-btn.active { border-color: rgba(96,165,250,0.45); color: var(--blue-pill-fg); }
.board-filters-row { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; }
.filter-pill-btn {
  padding: 5px 10px; border-radius: 8px; background: var(--surface);
  border: 1px solid var(--border); font-size: 12px; color: var(--text-2);
}
.filter-pill-btn:hover { border-color: var(--border-hi); color: var(--text); }
.follow-lbl {
  margin-left: auto; display: inline-flex; align-items: center; gap: 6px;
  font-size: 12px; color: var(--text-2); cursor: pointer;
}
.board-chips { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 12px; }
.activity-chip {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 3px 9px; border-radius: 999px;
  background: var(--surface); border: 1px solid var(--border); font-size: 11.5px; color: var(--text-2);
}
.activity-chip:hover { border-color: var(--border-hi); color: var(--text); }
.activity-chip.active { border-color: rgba(96,165,250,0.5); color: var(--blue-pill-fg); }
.chip-count { font-family: var(--mono); font-size: 10.5px; color: var(--text-3); }
.board-feed { flex: 1; min-height: 0; overflow-y: auto; padding-right: 4px; user-select: text; }
.post-row { display: flex; gap: 12px; padding: 14px 0; border-bottom: 1px solid rgba(255,255,255,0.055); }
.post-av-btn { border: none; background: transparent; padding: 0; align-self: flex-start; flex-shrink: 0; }
.post-body { flex: 1; min-width: 0; }
.post-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; margin-bottom: 5px; }
.post-who { display: flex; align-items: baseline; gap: 7px; flex-wrap: wrap; }
.post-sender { font-weight: 600; color: var(--text); }
.post-arrow { font-size: 12px; color: var(--text-3); }
.post-time { font-size: 11px; font-family: var(--mono); color: var(--text-3); white-space: nowrap; }
.post-content { color: #d4d4d8; font-size: 13px; line-height: 1.55; }
.composer {
  display: flex; align-items: center; gap: 8px; padding: 10px 0 14px;
  border-top: 1px solid var(--border); background: var(--bg);
}
.composer-input {
  flex: 1; padding: 8px 12px; border-radius: 9px;
  background: var(--surface); border: 1px solid var(--border); color: var(--text); outline: none;
}
.composer-input:focus { border-color: rgba(96,165,250,0.5); }

/* ── FLOATING HOVER MICRO-CARD ── */
.hover-card {
  position: fixed; z-index: 60; width: 288px; pointer-events: none;
  padding: 12px 14px; border-radius: 12px;
  background: rgba(15, 15, 20, 0.96); backdrop-filter: blur(18px);
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 16px 42px rgba(0, 0, 0, 0.72), inset 0 1px 0 rgba(255,255,255,0.06);
  display: flex; flex-direction: column; gap: 8px;
}
.hc-top { display: flex; align-items: center; gap: 9px; }
.hc-titles { min-width: 0; }
.hc-name { font-size: 13px; font-weight: 700; color: var(--text); }
.hc-meta { font-size: 11px; font-family: var(--mono); color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hc-task { font-size: 12px; color: #d4d4d8; line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.hc-stats { display: flex; flex-wrap: wrap; gap: 5px; }
.hc-chip { padding: 2px 7px; border-radius: 5px; background: rgba(255,255,255,0.055); font-size: 10.5px; font-family: var(--mono); color: var(--text-2); }
.hc-scope { font-size: 11px; font-family: var(--mono); color: var(--blue-pill-fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hc-hint { font-size: 10.5px; color: var(--text-3); }

/* ── SLIDE-OVER INSPECTOR DRAWER ── */
.drawer-backdrop {
  position: fixed; inset: 0; z-index: 50;
  background: rgba(0, 0, 0, 0); backdrop-filter: blur(0px);
  display: flex; justify-content: flex-end;
  transition: background 180ms ease, backdrop-filter 180ms ease;
}
.drawer-backdrop.open { background: rgba(0, 0, 0, 0.44); backdrop-filter: blur(3px); }
.drawer-panel {
  width: min(560px, 92vw); height: 100%;
  background: rgba(14, 14, 18, 0.98); border-left: 1px solid var(--border-hi);
  box-shadow: -20px 0 60px rgba(0, 0, 0, 0.72);
  display: flex; flex-direction: column; overflow: hidden; user-select: text;
  transform: translateX(28px); opacity: 0;
  transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease;
}
.drawer-backdrop.open .drawer-panel { transform: translateX(0); opacity: 1; }
.drawer-head {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 14px 18px; border-bottom: 1px solid var(--border);
}
.dh-info { display: flex; align-items: center; gap: 10px; min-width: 0; }
.dh-meta { min-width: 0; }
.dh-name { display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 700; }
.dh-sub { font-size: 11px; font-family: var(--mono); color: var(--text-3); margin-top: 2px; }
.drawer-close {
  width: 28px; height: 28px; border-radius: 7px; border: 1px solid var(--border);
  background: transparent; color: var(--text-2); display: inline-flex; align-items: center; justify-content: center;
}
.drawer-close:hover { background: rgba(255,255,255,0.08); color: var(--text); }
.drawer-tabs { display: flex; gap: 4px; padding: 8px 18px; border-bottom: 1px solid var(--border); }
.drawer-tab {
  padding: 5px 10px; border-radius: 7px; border: none; background: transparent;
  font-size: 12px; color: var(--text-2); font-weight: 500;
}
.drawer-tab:hover { color: var(--text); background: rgba(255,255,255,0.045); }
.drawer-tab.active { background: rgba(255,255,255,0.1); color: var(--text); font-weight: 600; }
.drawer-body { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 18px; display: flex; flex-direction: column; gap: 12px; }
.drawer-footer {
  display: flex; align-items: center; gap: 8px;
  padding: 11px 18px; border-top: 1px solid var(--border); background: rgba(11, 11, 15, 0.96);
}

.status-pill {
  padding: 1px 7px; border-radius: 999px; font-size: 10.5px; font-family: var(--mono); font-weight: 600;
  background: rgba(255,255,255,0.08); color: var(--text-2);
}
.st-running { background: rgba(52,211,153,0.16); color: #6ee7b7; }
.st-done { background: rgba(74,222,128,0.14); color: #86efac; }
.st-idle { background: rgba(56,189,248,0.16); color: #7dd3fc; }
.st-timeout, .st-stalled { background: rgba(251,191,36,0.16); color: #fcd34d; }
.st-error, .st-auth_error, .st-verify_failed { background: rgba(248,113,113,0.16); color: #fca5a5; }

.d-toolbar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.mini-pill {
  padding: 3px 9px; border-radius: 999px; border: 1px solid var(--border);
  background: transparent; font-size: 11px; color: var(--text-2);
}
.mini-pill.active { background: rgba(96,165,250,0.15); border-color: rgba(96,165,250,0.45); color: var(--blue-pill-fg); }
.mini-search {
  flex: 1; min-width: 120px; padding: 4px 9px; border-radius: 7px;
  background: var(--surface); border: 1px solid var(--border); font-size: 11.5px; outline: none;
}
.action-btn {
  padding: 5px 11px; border-radius: 8px; border: 1px solid var(--border-hi);
  background: var(--surface-hi); color: var(--text); font-size: 11.5px; font-weight: 500;
}
.action-btn:hover { background: rgba(255,255,255,0.11); }
.action-btn.primary { background: rgba(59,130,246,0.22); border-color: rgba(96,165,250,0.5); color: var(--blue-pill-fg); }
.action-btn.danger { background: rgba(248,113,113,0.14); border-color: rgba(248,113,113,0.45); color: #fca5a5; }

.d-timeline { display: flex; flex-direction: column; gap: 6px; }
.ev-row { padding: 8px 10px; border-radius: 8px; background: var(--surface); border: 1px solid var(--border); }
.ev-error { border-color: rgba(248,113,113,0.35); }
.ev-stream { border-color: rgba(52,211,153,0.35); }
.ev-sum { font-size: 12px; font-weight: 600; color: var(--text); }
.ev-det { margin-top: 5px; font-family: var(--mono); font-size: 11px; color: var(--text-2); white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow: auto; }
.d-empty { padding: 28px 12px; text-align: center; color: var(--text-3); font-size: 12.5px; }
.empty-lens { width: 100%; padding: 64px 20px; text-align: center; color: var(--text-3); font-size: 13px; }
.d-err-box { padding: 10px 12px; border-radius: 8px; background: rgba(248,113,113,0.1); border: 1px solid rgba(248,113,113,0.35); color: #fca5a5; font-family: var(--mono); font-size: 11.5px; }
.d-result-md { color: #e4e4e7; font-size: 13px; line-height: 1.55; }
.d-input { flex: 1; padding: 7px 10px; border-radius: 8px; background: var(--surface); border: 1px solid var(--border); outline: none; font-size: 12px; }
.d-input:focus { border-color: rgba(96,165,250,0.5); }
.d-files-row { display: flex; flex-wrap: wrap; gap: 6px; }
.d-diff-pre {
  padding: 12px; border-radius: 9px; background: #0c0c0f; border: 1px solid var(--border);
  font-family: var(--mono); font-size: 11px; color: #d4d4d8; white-space: pre-wrap; word-break: break-word;
}
.d-art-grid { display: grid; grid-template-columns: 1fr; gap: 12px; }
.d-art-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
.d-art-card img { width: 100%; height: auto; display: block; }
.d-art-card figcaption { padding: 7px 10px; font-size: 11px; font-family: var(--mono); color: var(--text-3); }
.d-kv { display: flex; flex-direction: column; gap: 8px; }
.d-kv-row { display: flex; justify-content: space-between; gap: 12px; padding: 7px 10px; border-radius: 8px; background: var(--surface); border: 1px solid var(--border); }
.d-kv-k { font-size: 11.5px; color: var(--text-3); flex-shrink: 0; }
.d-kv-v { font-size: 11.5px; font-family: var(--mono); color: var(--text); text-align: right; word-break: break-all; }

/* Rich Markdown primitives */
.md-p { margin: 0 0 8px; }
.md-p:last-child { margin-bottom: 0; }
.md-ul { margin: 4px 0 8px 18px; }
.md-ul li { margin-bottom: 4px; }
.md-code {
  display: inline; padding: 1px 6px; border-radius: 5px;
  background: var(--blue-pill-bg); color: var(--blue-pill-fg);
  font-family: var(--mono); font-size: 11.5px; border: none;
}
.md-code.clickable { cursor: pointer; }
.md-code.clickable:hover { background: rgba(59, 130, 246, 0.26); text-decoration: underline; }
.md-mention { color: var(--blue-pill-fg); font-weight: 600; }
.md-pre {
  margin: 6px 0 10px; padding: 10px 12px; border-radius: 8px;
  background: #0c0c10; border: 1px solid var(--border);
  font-family: var(--mono); font-size: 11.5px; overflow-x: auto;
}

.toast {
  position: fixed; bottom: 72px; right: 20px; z-index: 85;
  padding: 8px 13px; border-radius: 9px;
  background: rgba(18, 18, 24, 0.96); border: 1px solid var(--border-hi);
  color: var(--text); font-size: 12px; opacity: 0; transform: translateY(8px);
  pointer-events: none; transition: opacity 160ms, transform 160ms;
}
.toast.show { opacity: 1; transform: translateY(0); }
.toast.err { border-color: rgba(248,113,113,0.5); color: #fca5a5; }
`;

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Pi Swarm Studio</title>
<style>${css}</style>
</head>
<body>
<div class="studio">
  <header class="hud-bar">
    <div class="hud-left">
      <div id="brandLogo" class="brand-logo"></div>
      <span id="customSwarmTitle" class="custom-title">Pi Swarm</span>
      <button type="button" id="boardSwitcherBtn" class="title-switcher hidden" title="Active wave & history">
        <span id="boardSwitcherLabel" class="ts-label">Live</span>
        <svg id="boardSwitcherChevron" class="ico ts-chev hidden" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>
      </button>
      <button type="button" id="backToLiveBtn" class="back-live-btn hidden" title="Return to live swarm">Back to Live</button>
    </div>

    <nav class="lens-bar" aria-label="Visual Lenses">
      <button type="button" class="lens-btn active" data-lens="canvas" title="Spatial Mission Control (1)">
        <svg class="ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="9" stroke-dasharray="3 3"/><circle cx="19" cy="7" r="1.5"/><circle cx="5" cy="17" r="1.5"/></svg>
        Canvas
      </button>
      <button type="button" class="lens-btn" data-lens="timeline" title="Live Swimlanes & Concurrency (2)">
        <svg class="ico" viewBox="0 0 24 24"><path d="M3 6h10M7 12h14M5 18h9"/></svg>
        Timeline
      </button>
      <button type="button" class="lens-btn" data-lens="territory" title="Codebase Ownership & Spend Treemap (3)">
        <svg class="ico" viewBox="0 0 24 24"><rect x="3" y="3" width="8" height="10" rx="1.5"/><rect x="13" y="3" width="8" height="6" rx="1.5"/><rect x="13" y="11" width="8" height="10" rx="1.5"/><rect x="3" y="15" width="8" height="6" rx="1.5"/></svg>
        Territory
      </button>
      <button type="button" class="lens-btn" data-lens="board" title="Editorial Board (4)">
        <svg class="ico" viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        Board <span id="boardTabCount" class="lens-badge"></span>
      </button>
    </nav>

    <div class="hud-right">
      <div id="dialActive" class="dial-pill" title="Active / Max concurrent workers"></div>
      <div id="dialDone" class="dial-pill" title="Completed / Total workers"></div>
      <div id="dialCost" class="cost-pill" title="Total spend across visible runs">$0.00</div>
      <div id="livePill" class="live-pill"><span class="live-dot"></span><span class="live-text">Live</span></div>
    </div>
  </header>

  <!-- LENS 1: SPATIAL MISSION CONTROL CANVAS (DEFAULT) -->
  <section id="viewCanvas" class="lens-pane canvas-pane">
    <div id="commsTicker" class="comms-ticker hidden" title="Click to preview message"></div>
    <div id="replayStepCard" class="replay-step-card hidden"></div>
    <div id="canvasMount" class="canvas-mount"></div>

    <!-- Collision-Free Floating Bottom Control Bar -->
    <div class="canvas-bottom-bar">
      <div class="dock-capsule">
        <button type="button" class="dock-btn layout-btn active" data-layout="orbit">Orbit</button>
        <button type="button" class="dock-btn layout-btn" data-layout="hive">Hive</button>
        <button type="button" class="dock-btn layout-btn" data-layout="mentions">Mentions</button>
        <span class="dock-sep"></span>
        <button type="button" id="zoomOut" class="dock-btn" title="Zoom out">−</button>
        <span id="zoomPct" class="zoom-pct">100%</span>
        <button type="button" id="zoomIn" class="dock-btn" title="Zoom in">+</button>
        <button type="button" id="zoomFit" class="dock-btn" title="Auto-fit constellation (F)">Fit</button>
        <button type="button" id="exportSvgBtn" class="dock-btn" title="Export SVG">
          <svg class="ico" viewBox="0 0 24 24"><path d="M12 3v12m0 0l-4-4m4 4l4-4M4 19h16"/></svg>
        </button>
      </div>

      <div id="broadcastMode" class="dock-capsule">
        <input id="quickSteerInput" type="text" class="quick-steer-input" placeholder="Broadcast @all or @worker…  (/)" />
        <button type="button" id="quickSteerSend" class="dock-btn active">Send</button>
        <span class="dock-sep"></span>
        <button type="button" id="replayEnterBtn" class="dock-btn hidden" title="Time-travel replay (R)">
          <svg class="ico" viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>
          Replay <span id="replayEnterCount" class="lens-badge"></span>
        </button>
      </div>

      <div id="replayBarMode" class="dock-capsule hidden">
        <button type="button" id="replayFirst" class="dock-btn" title="First">
          <svg class="ico" viewBox="0 0 24 24"><path d="M6 6v12M18 6l-8 6 8 6z"/></svg>
        </button>
        <button type="button" id="replayPrev" class="dock-btn" title="Previous">
          <svg class="ico" viewBox="0 0 24 24"><path d="M15 18l-6-6 6-6"/></svg>
        </button>
        <button type="button" id="replayPlay" class="dock-btn active" data-playing="0" title="Play / Pause (Space)">
          <svg class="ico ico-play" viewBox="0 0 24 24"><polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none"/></svg>
          <svg class="ico ico-pause" viewBox="0 0 24 24"><rect x="6" y="5" width="4" height="14" fill="currentColor" stroke="none"/><rect x="14" y="5" width="4" height="14" fill="currentColor" stroke="none"/></svg>
        </button>
        <button type="button" id="replayNext" class="dock-btn" title="Next">
          <svg class="ico" viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg>
        </button>
        <input type="range" id="replaySlider" class="replay-slider" min="0" max="0" value="0" />
        <button type="button" id="replayLiveBtn" class="dock-btn active">● Live</button>
        <span id="replayStamp" class="replay-stamp"></span>
        <span class="dock-sep"></span>
        <button type="button" id="replayExitBtn" class="dock-btn" title="Exit replay (Esc)">Done</button>
      </div>

      <div class="dock-capsule">
        <button type="button" id="optHideInactive" class="dock-btn" title="Show only active workers">Live only</button>
        <button type="button" id="optExpandAll" class="dock-btn active" title="Show @all broadcast arcs">@all</button>
      </div>
    </div>
  </section>

  <!-- LENS 2: PERFETTO LIVE SWIMLANE TIMELINE -->
  <section id="viewTimeline" class="lens-pane timeline-pane hidden">
    <div class="tl-toolbar">
      <div style="display:flex;align-items:center;gap:8px;">
        <div class="seg-group">
          <button type="button" class="dock-btn tl-range-btn active" data-tlrange="wave">Active Wave</button>
          <button type="button" class="dock-btn tl-range-btn" data-tlrange="1h">Last Hour</button>
          <button type="button" class="dock-btn tl-range-btn" data-tlrange="all">All Runs</button>
        </div>
        <div class="seg-group">
          <button type="button" class="dock-btn tl-zoom-btn active" data-tlzoom="1">1×</button>
          <button type="button" class="dock-btn tl-zoom-btn" data-tlzoom="2">2×</button>
          <button type="button" class="dock-btn tl-zoom-btn" data-tlzoom="4">4×</button>
        </div>
      </div>
      <div class="tl-legend">
        <span class="tl-leg-item"><span class="tl-swatch" style="background:#34d399;"></span>Running</span>
        <span class="tl-leg-item"><span class="tl-swatch" style="background:#4ade80;"></span>Done</span>
        <span class="tl-leg-item"><span class="tl-swatch" style="background:#fbbf24;"></span>Timeout / Burn $</span>
        <span class="tl-leg-item"><span class="tl-swatch" style="background:#60a5fa;transform:rotate(45deg);"></span>Board msg</span>
      </div>
    </div>
    <div id="timelineMount" class="tl-mount-scroll"></div>
  </section>

  <!-- LENS 3: SQUARIFIED CODEBASE TERRITORY & SPEND TREEMAP -->
  <section id="viewTerritory" class="lens-pane territory-pane hidden">
    <div class="terr-toolbar">
      <div style="display:flex;align-items:center;gap:8px;">
        <div class="seg-group">
          <button type="button" class="dock-btn terr-mode-btn active" data-tmode="files">File Ownership</button>
          <button type="button" class="dock-btn terr-mode-btn" data-tmode="spend">Time &amp; Spend</button>
        </div>
        <div id="terrMetricGroup" class="seg-group hidden">
          <button type="button" class="dock-btn terr-metric-btn active" data-tmetric="cost">By Cost</button>
          <button type="button" class="dock-btn terr-metric-btn" data-tmetric="duration">By Duration</button>
          <button type="button" class="dock-btn terr-metric-btn" data-tmetric="turns">By Turns</button>
        </div>
      </div>
      <div id="terrSummary" class="terr-summary"></div>
    </div>
    <div id="territoryMount" class="terr-mount"></div>
  </section>

  <!-- LENS 4: EDITORIAL BOARD -->
  <section id="viewBoard" class="lens-pane board-pane hidden">
    <div class="board-shell">
      <div class="board-search-row">
        <input id="boardSearch" type="search" class="search-input" placeholder="Search board messages…" />
        <button type="button" id="boardFilterToggle" class="icon-btn" title="Toggle filters">Filters</button>
      </div>
      <div id="boardFiltersRow" class="board-filters-row hidden">
        <button type="button" id="boardFromBtn" class="filter-pill-btn">From anyone ▾</button>
        <button type="button" id="boardToBtn" class="filter-pill-btn">To anyone ▾</button>
        <label class="follow-lbl"><input type="checkbox" id="boardFollow" checked /> Follow</label>
      </div>
      <div id="boardChips" class="board-chips"></div>
      <div id="boardFeed" class="board-feed"></div>
      <div class="composer">
        <div class="seg-group">
          <button type="button" class="dock-btn comp-mode-btn active" data-cmode="board">Board</button>
          <button type="button" class="dock-btn comp-mode-btn" data-cmode="rpc">RPC</button>
        </div>
        <button type="button" id="composerTargetBtn" class="filter-pill-btn hidden">No live RPC ▾</button>
        <button type="button" id="composerBehaviorBtn" class="filter-pill-btn hidden">steer ▾</button>
        <input id="composerInput" type="text" class="composer-input" placeholder="Post @all or @worker to board…" />
        <button type="button" id="composerSend" class="action-btn primary">Send</button>
      </div>
    </div>
  </section>

  <!-- SHARED CUSTOM GLASS POPOVER MENU -->
  <div id="glassMenu" class="glass-menu hidden"></div>

  <!-- FLOATING HOVER MICRO-CARD -->
  <div id="hoverCard" class="hover-card hidden"></div>

  <!-- SLIDE-OVER INSPECTOR DRAWER -->
  <div id="drawerBackdrop" class="drawer-backdrop hidden">
    <aside class="drawer-panel" role="dialog" aria-label="Worker Inspector">
      <div class="drawer-head">
        <div id="drawerHeaderInfo" class="dh-info"></div>
        <button type="button" id="drawerClose" class="drawer-close" title="Close (Esc)">
          <svg class="ico" viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg>
        </button>
      </div>
      <div class="drawer-tabs">
        <button type="button" class="drawer-tab active" data-dtab="timeline">Timeline</button>
        <button type="button" class="drawer-tab" data-dtab="result">Result</button>
        <button type="button" class="drawer-tab" data-dtab="diff">Scoped Diff</button>
        <button type="button" class="drawer-tab" data-dtab="artifacts">Artifacts</button>
        <button type="button" class="drawer-tab" data-dtab="guardrails">Guardrails</button>
      </div>
      <div id="drawerBody" class="drawer-body"></div>
      <div id="drawerFooter" class="drawer-footer hidden"></div>
    </aside>
  </div>

  <div id="toast" class="toast"></div>
</div>
<script type="module">${jsBundle}</script>
</body>
</html>
`;

mkdirSync(outDir, { recursive: true });
writeFileSync(outFile, html, "utf8");
console.log(`Built ${outFile} (${Buffer.byteLength(html, "utf8").toLocaleString()} bytes)`);
