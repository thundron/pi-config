#!/usr/bin/env node
// Bundles antigravity/pi-orchestrator/ui/src/app.js + spatial-views.js + render-helpers.js
// + @modelcontextprotocol/ext-apps into a single CSP-clean HTML document at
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
  --surface-glass: rgba(17, 17, 21, 0.84);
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
  -webkit-font-smoothing: antialiased; user-select: none;
}
.hidden { display: none !important; }
button, input, select { font: inherit; color: inherit; }
button { cursor: pointer; }

/* ── STUDIO SHELL ── */
.studio {
  position: relative; width: 100%; height: 100vh;
  display: flex; flex-direction: column; overflow: hidden;
  background: var(--bg);
}

/* ── TOP GLASS HUD BAR ── */
.hud-bar {
  position: relative; z-index: 30; height: 50px; flex-shrink: 0;
  display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 12px;
  padding: 0 16px;
  background: rgba(9, 9, 11, 0.88);
  backdrop-filter: blur(14px);
  border-bottom: 1px solid var(--border);
}
.hud-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
.brand-logo { display: flex; align-items: center; flex-shrink: 0; }
.swarm-title {
  font-size: 13.5px; font-weight: 600; letter-spacing: -0.015em;
  color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.board-select {
  background: var(--surface); border: 1px solid var(--border); border-radius: 7px;
  padding: 3px 8px; font-size: 11.5px; color: var(--text-2); outline: none; max-width: 150px;
}
.board-select:hover { border-color: var(--border-hi); color: var(--text); }

/* 4-Lens Segmented Pill */
.lens-bar {
  display: flex; align-items: center; gap: 2px;
  padding: 3px; border-radius: 10px;
  background: var(--surface); border: 1px solid var(--border);
}
.lens-btn {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 5px 12px; border-radius: 7px; border: none; background: transparent;
  color: var(--text-2); font-size: 12px; font-weight: 500;
  transition: background 140ms ease, color 140ms ease;
}
.lens-btn:hover { color: var(--text); background: rgba(255,255,255,0.04); }
.lens-btn.active {
  background: rgba(255, 255, 255, 0.1); color: var(--text); font-weight: 600;
  box-shadow: inset 0 0 0 1px rgba(255,255,255,0.08);
}
.lens-badge {
  font-size: 10.5px; font-family: var(--mono); color: var(--text-3);
}
.lens-btn.active .lens-badge { color: var(--blue-pill-fg); }

/* Right Telemetry Dials */
.hud-right { display: flex; align-items: center; justify-content: flex-end; gap: 10px; }
.dial-pill {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 3px 9px 3px 6px; border-radius: 999px;
  background: var(--surface); border: 1px solid var(--border);
  font-size: 11.5px; font-family: var(--mono); color: var(--text-2);
}
.dial-pill.is-hot { border-color: rgba(52,211,153,0.35); color: #6ee7b7; }
.cost-pill {
  padding: 4px 9px; border-radius: 999px;
  background: var(--surface); border: 1px solid var(--border);
  font-size: 11.5px; font-family: var(--mono); color: var(--text-2);
}
.live-pill {
  display: inline-flex; align-items: center; gap: 6px;
  font-size: 11.5px; color: var(--emerald); font-weight: 500;
}
.live-pill.idle { color: var(--text-3); }
.live-dot {
  width: 7px; height: 7px; border-radius: 50%; background: var(--emerald);
  box-shadow: 0 0 8px rgba(52, 211, 153, 0.7);
  animation: pulseDot 2s infinite;
}
.live-pill.idle .live-dot { background: var(--text-3); box-shadow: none; animation: none; }
@keyframes pulseDot { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.45; transform: scale(0.85); } }

/* ── MAIN VIEWPORT ── */
.lens-pane { position: relative; flex: 1; min-height: 0; overflow: hidden; display: flex; flex-direction: column; }

/* ── LENS 1: SPATIAL CANVAS ── */
.canvas-pane {
  background-color: var(--bg);
  background-image: radial-gradient(rgba(255, 255, 255, 0.085) 1px, transparent 1px);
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
.worker-pod { cursor: pointer; transition: filter 140ms ease; }
.worker-pod:hover { filter: drop-shadow(0 6px 20px rgba(0, 0, 0, 0.65)); }
.graph-node-hit { cursor: pointer; }
.graph-node-hit:hover { filter: brightness(1.15); }
.pod-pulse-ring { animation: podBreath 2.4s ease-in-out infinite; }
@keyframes podBreath { 0%, 100% { opacity: 0.75; } 50% { opacity: 0.2; } }

/* Live 3-bar equalizer */
.eq-b1 { transform-origin: 1px 14px; animation: eqBounce 0.9s ease-in-out infinite; }
.eq-b2 { transform-origin: 6px 14px; animation: eqBounce 0.7s ease-in-out 0.2s infinite; }
.eq-b3 { transform-origin: 11px 14px; animation: eqBounce 1.1s ease-in-out 0.35s infinite; }
@keyframes eqBounce { 0%, 100% { transform: scaleY(0.45); } 50% { transform: scaleY(1); } }

/* Floating Comms Ticker (top-center subtle pill on Canvas) */
.comms-ticker {
  position: absolute; top: 14px; left: 50%; transform: translateX(-50%); z-index: 20;
  max-width: min(680px, calc(100% - 36px));
  display: flex; align-items: center; gap: 8px;
  padding: 6px 14px; border-radius: 999px;
  background: var(--surface-glass); backdrop-filter: blur(14px);
  border: 1px solid var(--border);
  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.45);
  cursor: pointer; transition: border-color 140ms ease, background 140ms ease;
}
.comms-ticker:hover { border-color: rgba(96,165,250,0.4); background: rgba(24, 24, 31, 0.92); }
.ct-from { font-size: 11.5px; font-weight: 600; color: var(--text); white-space: nowrap; }
.ct-arrow { font-size: 11px; color: var(--blue-pill-fg); white-space: nowrap; }
.ct-msg { font-size: 12px; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* Floating Bottom Control Dock on Canvas */
.canvas-dock {
  position: absolute; bottom: 16px; left: 50%; transform: translateX(-50%); z-index: 22;
  display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px;
  max-width: calc(100% - 28px);
}
.dock-capsule {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 5px 10px; border-radius: 12px;
  background: var(--surface-glass); backdrop-filter: blur(16px);
  border: 1px solid var(--border);
  box-shadow: 0 10px 32px rgba(0, 0, 0, 0.55);
}
.dock-btn {
  padding: 4px 8px; border-radius: 7px; border: 1px solid transparent;
  background: transparent; color: var(--text-2); font-size: 11.5px; font-weight: 500;
  transition: background 120ms, color 120ms;
}
.dock-btn:hover { background: rgba(255,255,255,0.06); color: var(--text); }
.dock-btn.active { background: rgba(255,255,255,0.11); color: var(--text); border-color: rgba(255,255,255,0.08); }
.dock-sep { width: 1px; height: 16px; background: var(--border); }
.replay-slider { width: 110px; accent-color: var(--blue); cursor: pointer; }
.replay-stamp { font-size: 11px; font-family: var(--mono); color: var(--text-3); white-space: nowrap; }
.zoom-pct { font-size: 11px; font-family: var(--mono); color: var(--text-2); min-width: 36px; text-align: center; }

.quick-steer-input {
  width: 170px; transition: width 180ms ease;
  background: transparent; border: none; outline: none;
  font-size: 12px; color: var(--text); padding: 3px 4px;
}
.quick-steer-input:focus { width: 260px; }
.quick-steer-input::placeholder { color: var(--text-3); }

/* ── LENS 2: PERFETTO TIMELINE ── */
.timeline-pane { padding: 16px 20px; overflow: auto; }
.tl-shell {
  max-width: 1180px; width: 100%; margin: 0 auto;
  background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
  overflow: hidden;
}
.tl-top-strip {
  display: flex; align-items: stretch;
  border-bottom: 1px solid var(--border);
  background: rgba(255, 255, 255, 0.015);
}
.tl-gutter { width: 198px; flex-shrink: 0; border-right: 1px solid var(--border); }
.tl-top-meta { padding: 12px 14px; display: flex; flex-direction: column; justify-content: center; gap: 3px; }
.tl-strip-title { font-size: 12px; font-weight: 600; color: var(--text); }
.tl-strip-sub { font-size: 10.5px; font-family: var(--mono); color: var(--text-3); }
.tl-spark-svg { display: block; flex: 1; }
.tl-body { display: flex; align-items: flex-start; position: relative; }
.tl-gutter-col { width: 198px; flex-shrink: 0; border-right: 1px solid var(--border); }
.tl-lane-label {
  width: 100%; display: flex; align-items: center; gap: 9px;
  padding: 0 12px; border: none; border-bottom: 1px solid rgba(255,255,255,0.045);
  background: transparent; text-align: left;
  transition: background 120ms;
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
  background: rgba(17, 17, 21, 0.94); border: 1px solid rgba(96,165,250,0.45);
  font-size: 10.5px; font-family: var(--mono); color: var(--blue-pill-fg);
  white-space: nowrap;
}

/* ── LENS 3: SQUARIFIED TERRITORY TREEMAP ── */
.territory-pane { padding: 14px 20px 18px; display: flex; flex-direction: column; gap: 12px; overflow: hidden; }
.terr-toolbar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-shrink: 0;
  max-width: 1180px; width: 100%; margin: 0 auto;
}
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
  background: rgba(255, 255, 255, 0.02); border: 1px solid var(--border);
  overflow: hidden;
}
.terr-dir-title {
  padding: 5px 10px; font-size: 10.5px; font-family: var(--mono); font-weight: 600;
  color: var(--text-3); letter-spacing: 0.02em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.terr-block {
  position: absolute; border-radius: 9px; border: 1px solid var(--border);
  padding: 9px 11px; overflow: hidden; cursor: pointer;
  display: flex; flex-direction: column; gap: 4px;
  transition: transform 140ms ease, filter 140ms ease, border-color 140ms ease;
}
.terr-block:hover { filter: brightness(1.16); transform: translateY(-1px); z-index: 3; }
.terr-block.is-running { box-shadow: inset 0 0 0 1px rgba(52,211,153,0.45); }
.terr-block-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
.terr-owner { font-size: 11.5px; font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.terr-live-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--emerald); margin-left: auto; animation: pulseDot 1.8s infinite; }
.terr-file-name { font-size: 13px; font-weight: 600; font-family: var(--mono); color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.terr-big-metric { font-size: 18px; font-weight: 700; font-family: var(--mono); color: #fff; letter-spacing: -0.02em; }
.terr-sub { font-size: 10.5px; font-family: var(--mono); color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.terr-quick-actions { margin-top: auto; display: flex; gap: 6px; }
.terr-mini-btn {
  padding: 2px 7px; border-radius: 5px; border: 1px solid rgba(255,255,255,0.14);
  background: rgba(9, 9, 11, 0.55); color: var(--text); font-size: 10.5px;
}
.terr-mini-btn:hover { background: rgba(9, 9, 11, 0.85); border-color: rgba(96,165,250,0.6); color: var(--blue-pill-fg); }
.terr-scouts-dock {
  width: 100%; display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 8px 12px; border-radius: 10px; background: var(--surface); border: 1px solid var(--border);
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
.board-shell {
  width: 100%; max-width: 780px; flex: 1; min-height: 0;
  display: flex; flex-direction: column;
}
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
.icon-btn.active { border-color: rgba(96,165,250,0.45); color: var(--blue-pill-fg); }
.board-filters-row {
  display: flex; align-items: center; gap: 8px; margin-bottom: 10px; flex-wrap: wrap;
}
.filter-sel {
  background: var(--surface); border: 1px solid var(--border); border-radius: 8px;
  padding: 5px 9px; font-size: 12px; color: var(--text-2); outline: none;
}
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
.post-row {
  display: flex; gap: 12px; padding: 14px 0;
  border-bottom: 1px solid rgba(255,255,255,0.055);
}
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
  position: fixed; z-index: 60; width: 282px; pointer-events: none;
  padding: 12px 14px; border-radius: 12px;
  background: rgba(16, 16, 20, 0.95); backdrop-filter: blur(18px);
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.7);
  display: flex; flex-direction: column; gap: 8px;
}
.hc-top { display: flex; align-items: center; gap: 9px; }
.hc-titles { min-width: 0; }
.hc-name { font-size: 13px; font-weight: 700; color: var(--text); }
.hc-meta { font-size: 11px; font-family: var(--mono); color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hc-task { font-size: 12px; color: #d4d4d8; line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.hc-stats { display: flex; flex-wrap: wrap; gap: 5px; }
.hc-chip {
  padding: 2px 7px; border-radius: 5px; background: rgba(255,255,255,0.05);
  font-size: 10.5px; font-family: var(--mono); color: var(--text-2);
}
.hc-scope { font-size: 11px; font-family: var(--mono); color: var(--blue-pill-fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hc-hint { font-size: 10.5px; color: var(--text-3); }

/* ── SLIDE-OVER INSPECTOR DRAWER ── */
.drawer-backdrop {
  position: fixed; inset: 0; z-index: 50;
  background: rgba(0, 0, 0, 0.42); backdrop-filter: blur(3px);
  display: flex; justify-content: flex-end;
}
.drawer-panel {
  width: min(560px, 92vw); height: 100%;
  background: rgba(14, 14, 18, 0.97); border-left: 1px solid var(--border-hi);
  box-shadow: -20px 0 60px rgba(0, 0, 0, 0.7);
  display: flex; flex-direction: column; overflow: hidden;
  user-select: text;
}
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
  background: transparent; color: var(--text-2); font-size: 16px;
}
.drawer-close:hover { background: rgba(255,255,255,0.08); color: var(--text); }
.drawer-tabs {
  display: flex; gap: 4px; padding: 8px 18px; border-bottom: 1px solid var(--border);
}
.drawer-tab {
  padding: 5px 10px; border-radius: 7px; border: none; background: transparent;
  font-size: 12px; color: var(--text-2); font-weight: 500;
}
.drawer-tab:hover { color: var(--text); background: rgba(255,255,255,0.04); }
.drawer-tab.active { background: rgba(255,255,255,0.1); color: var(--text); font-weight: 600; }
.drawer-body { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 18px; display: flex; flex-direction: column; gap: 12px; }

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
.d-resume-box { display: flex; gap: 8px; padding-top: 10px; border-top: 1px solid var(--border); }
.d-input { flex: 1; padding: 6px 10px; border-radius: 8px; background: var(--surface); border: 1px solid var(--border); outline: none; font-size: 12px; }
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

/* Toast */
.toast {
  position: fixed; bottom: 72px; right: 20px; z-index: 80;
  padding: 8px 13px; border-radius: 9px;
  background: rgba(20, 20, 26, 0.96); border: 1px solid var(--border-hi);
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
      <span id="swarmTitle" class="swarm-title">Pi Swarm</span>
      <select id="boardSelect" class="board-select hidden" title="Switch board"></select>
    </div>

    <nav class="lens-bar" aria-label="Visual Lenses">
      <button type="button" class="lens-btn active" data-lens="canvas" title="Spatial Mission Control (1)">Canvas</button>
      <button type="button" class="lens-btn" data-lens="timeline" title="Live Swimlanes & Concurrency (2)">Timeline</button>
      <button type="button" class="lens-btn" data-lens="territory" title="Codebase Ownership & Spend Treemap (3)">Territory</button>
      <button type="button" class="lens-btn" data-lens="board" title="Editorial Board (4)">Board <span id="boardTabCount" class="lens-badge"></span></button>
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
    <div id="commsTicker" class="comms-ticker hidden" title="Click to open Board"></div>
    <div id="canvasMount" class="canvas-mount"></div>

    <div class="canvas-dock">
      <div class="dock-capsule" title="Spatial layout">
        <button type="button" class="dock-btn layout-btn active" data-layout="orbit">Orbit</button>
        <button type="button" class="dock-btn layout-btn" data-layout="hive">Hive</button>
        <button type="button" class="dock-btn layout-btn" data-layout="mentions">Mentions</button>
        <span class="dock-sep"></span>
        <button type="button" id="optHideInactive" class="dock-btn" title="Show only active workers">Live only</button>
        <button type="button" id="optExpandAll" class="dock-btn active" title="Expand @all broadcast arcs">@all</button>
      </div>

      <div class="dock-capsule" title="Time-travel replay">
        <button type="button" id="replayFirst" class="dock-btn" title="First event">|&lt;</button>
        <button type="button" id="replayPrev" class="dock-btn" title="Previous">&lt;</button>
        <button type="button" id="replayPlay" class="dock-btn" title="Play / Pause (Space)">▶</button>
        <button type="button" id="replayNext" class="dock-btn" title="Next">&gt;</button>
        <input type="range" id="replaySlider" class="replay-slider" min="0" max="0" value="0" />
        <button type="button" id="replayLiveBtn" class="dock-btn active">● Live</button>
        <span id="replayStamp" class="replay-stamp"></span>
      </div>

      <div class="dock-capsule" title="Zoom & Export">
        <button type="button" id="zoomOut" class="dock-btn">−</button>
        <span id="zoomPct" class="zoom-pct">100%</span>
        <button type="button" id="zoomIn" class="dock-btn">+</button>
        <button type="button" id="zoomFit" class="dock-btn" title="Reset view (F)">Fit</button>
        <button type="button" id="exportSvgBtn" class="dock-btn" title="Export SVG">↓ SVG</button>
      </div>

      <div class="dock-capsule" title="Broadcast to board (/)">
        <input id="quickSteerInput" type="text" class="quick-steer-input" placeholder="Broadcast @all or @worker…" />
        <button type="button" id="quickSteerSend" class="dock-btn active">Send</button>
      </div>
    </div>
  </section>

  <!-- LENS 2: PERFETTO LIVE SWIMLANE TIMELINE -->
  <section id="viewTimeline" class="lens-pane timeline-pane hidden">
    <div id="timelineMount"></div>
  </section>

  <!-- LENS 3: SQUARIFIED CODEBASE TERRITORY & SPEND TREEMAP -->
  <section id="viewTerritory" class="lens-pane territory-pane hidden">
    <div class="terr-toolbar">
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
        <select id="boardFrom" class="filter-sel"></select>
        <select id="boardTo" class="filter-sel"></select>
        <label class="follow-lbl"><input type="checkbox" id="boardFollow" checked /> Follow</label>
      </div>
      <div id="boardChips" class="board-chips"></div>
      <div id="boardFeed" class="board-feed"></div>
      <div class="composer">
        <div class="seg-group">
          <button type="button" class="dock-btn comp-mode-btn active" data-cmode="board">Board</button>
          <button type="button" class="dock-btn comp-mode-btn" data-cmode="rpc">RPC</button>
        </div>
        <select id="composerTarget" class="filter-sel hidden"></select>
        <select id="composerBehavior" class="filter-sel hidden">
          <option value="steer">steer</option>
          <option value="follow_up">follow_up</option>
          <option value="prompt">prompt</option>
        </select>
        <input id="composerInput" type="text" class="composer-input" placeholder="Post @all or @worker to board…" />
        <button type="button" id="composerSend" class="action-btn primary">Send</button>
      </div>
    </div>
  </section>

  <!-- FLOATING HOVER MICRO-CARD -->
  <div id="hoverCard" class="hover-card hidden"></div>

  <!-- SLIDE-OVER INSPECTOR DRAWER -->
  <div id="drawerBackdrop" class="drawer-backdrop hidden">
    <aside class="drawer-panel" role="dialog" aria-label="Worker Inspector">
      <div class="drawer-head">
        <div id="drawerHeaderInfo" class="dh-info"></div>
        <button type="button" id="drawerClose" class="drawer-close" title="Close (Esc)">×</button>
      </div>
      <div class="drawer-tabs">
        <button type="button" class="drawer-tab active" data-dtab="timeline">Timeline</button>
        <button type="button" class="drawer-tab" data-dtab="result">Result</button>
        <button type="button" class="drawer-tab" data-dtab="diff">Scoped Diff</button>
        <button type="button" class="drawer-tab" data-dtab="artifacts">Artifacts</button>
        <button type="button" class="drawer-tab" data-dtab="guardrails">Guardrails</button>
      </div>
      <div id="drawerBody" class="drawer-body"></div>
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
