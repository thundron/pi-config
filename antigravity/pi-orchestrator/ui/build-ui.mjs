#!/usr/bin/env node
// Bundles ui/src/app.js + ui/src/render-helpers.js + @modelcontextprotocol/ext-apps
// into a single self-contained, CSP-clean HTML document at ../dist/app.html.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(__dirname, "..", "dist");
mkdirSync(outDir, { recursive: true });

const nodePaths = [
	join(__dirname, "node_modules"),
	join(homedir(), ".gemini", "config", "plugins", "thinking-trace", "node_modules"),
].filter((p) => existsSync(p));

let esbuild;
for (const base of nodePaths) {
	const candidate = join(base, "esbuild", "lib", "main.js");
	if (existsSync(candidate)) {
		esbuild = await import(pathToFileURL(candidate).href);
		break;
	}
}
if (!esbuild) {
	esbuild = await import("esbuild");
}

const built = await esbuild.build({
	entryPoints: [join(__dirname, "src", "app.js")],
	bundle: true,
	format: "esm",
	minify: true,
	target: ["es2022"],
	nodePaths,
	write: false,
});

const jsBundle = built.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Pi Swarm</title>
<style>
  :root {
    --bg: var(--color-background-primary, #0a0a0c);
    --surface: var(--color-background-secondary, #121215);
    --surface2: var(--color-background-tertiary, #1a1a1f);
    --fg: var(--color-text-primary, #f4f4f5);
    --fg2: var(--color-text-secondary, #a1a1aa);
    --fg3: var(--color-text-tertiary, #71717a);
    --bd: var(--color-border-primary, rgba(255, 255, 255, 0.10));
    --bd2: var(--color-border-secondary, rgba(255, 255, 255, 0.06));
    --ok: var(--color-text-success, #4ade80);
    --blue: var(--color-text-info, #60a5fa);
    --warn: var(--color-text-warning, #fbbf24);
    --err: var(--color-text-danger, #f87171);
    --code-bg: rgba(99, 132, 255, 0.14);
    --code-fg: #93b4ff;
    --font: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif);
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { height: 100%; background: var(--bg); color: var(--fg); font-family: var(--font); font-size: 13px; line-height: 1.5; -webkit-font-smoothing: antialiased; overflow: hidden; }
  button, input, select { font-family: inherit; color: inherit; }

  .shell { display: flex; flex-direction: column; height: 100%; width: 100%; }
  .header-wrap { border-bottom: 1px solid var(--bd2); padding: 14px 20px 0; flex: 0 0 auto; }
  .header-inner { max-width: 780px; margin: 0 auto; }
  .title-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
  .swarm-title { font-size: 15px; font-weight: 700; letter-spacing: -0.01em; color: var(--fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .title-right { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
  .header-stats { font-size: 11.5px; color: var(--fg3); font-family: var(--mono); }
  .board-picker { background: transparent; color: var(--fg2); border: 1px solid var(--bd2); border-radius: 6px; padding: 2px 7px; font-size: 11.5px; max-width: 150px; cursor: pointer; }
  .board-picker:hover { border-color: var(--bd); color: var(--fg); }
  .live-btn { background: transparent; border: none; display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--fg3); cursor: pointer; padding: 2px 4px; }
  .live-btn.on { color: var(--fg2); }
  .live-dot { width: 6px; height: 6px; border-radius: 999px; background: var(--fg3); }
  .live-btn.on .live-dot { background: var(--ok); box-shadow: 0 0 6px rgba(74, 222, 128, 0.7); }

  .utabs { display: flex; gap: 20px; }
  .utab { background: transparent; border: none; border-bottom: 2px solid transparent; padding: 6px 2px 9px; font-size: 13px; font-weight: 500; color: var(--fg2); cursor: pointer; display: inline-flex; align-items: center; gap: 6px; transition: color 120ms ease; }
  .utab:hover { color: var(--fg); }
  .utab.active { color: var(--fg); font-weight: 600; border-bottom-color: var(--fg); }
  .utab-cnt { color: var(--fg3); font-size: 12px; font-weight: 500; }

  .content { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 18px 20px 24px; }
  .col { max-width: 780px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
  .col-full { max-width: 780px; margin: 0 auto; height: 100%; display: flex; flex-direction: column; gap: 12px; }

  .card { background: var(--surface); border: 1px solid var(--bd2); border-radius: 10px; padding: 14px 16px; }
  .eyebrow { font-size: 10px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--fg3); margin-bottom: 5px; }
  .goal-title { font-size: 14.5px; font-weight: 700; color: var(--fg); margin-bottom: 3px; }
  .goal-sub { font-size: 12.5px; color: var(--fg2); }

  .card.collapsible { padding: 0; overflow: hidden; }
  .card-head-btn { width: 100%; background: transparent; border: none; padding: 13px 16px; display: flex; align-items: center; justify-content: space-between; gap: 12px; cursor: pointer; text-align: left; }
  .card-head-btn:hover { background: rgba(255, 255, 255, 0.02); }
  .row-left, .row-right { display: flex; align-items: center; gap: 9px; min-width: 0; }
  .prog-text { font-size: 13px; color: var(--fg2); }
  .prog-text strong { color: var(--fg); font-weight: 700; }
  .chev { color: var(--fg3); font-size: 13px; line-height: 1; }
  .muted { color: var(--fg3); font-size: 12px; }
  .mono { font-family: var(--mono); }

  .task-rows { border-top: 1px solid var(--bd2); display: flex; flex-direction: column; }
  .task-row { display: flex; align-items: center; gap: 11px; padding: 11px 16px; cursor: pointer; transition: background 120ms ease; }
  .task-row + .task-row { border-top: 1px solid var(--bd2); }
  .task-row:hover { background: rgba(255, 255, 255, 0.025); }
  .task-mid { flex: 1 1 auto; min-width: 0; }
  .task-title { font-size: 13px; font-weight: 600; color: var(--fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .task-sub { font-size: 12px; color: var(--fg3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 1px; }

  .st-glyph { width: 17px; height: 17px; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; font-size: 10px; font-weight: 700; flex: 0 0 auto; }
  .st-glyph.done { background: rgba(74, 222, 128, 0.14); color: var(--ok); }
  .st-glyph.running { background: rgba(96, 165, 250, 0.16); color: var(--blue); animation: pulse 1.4s infinite; }
  .st-glyph.idle { background: rgba(96, 165, 250, 0.12); color: var(--blue); }
  .st-glyph.stopped { background: rgba(255, 255, 255, 0.07); color: var(--fg3); }
  .st-glyph.error { background: rgba(248, 113, 113, 0.16); color: var(--err); }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }

  .member-pill { display: inline-flex; align-items: center; gap: 6px; background: var(--surface2); border: 1px solid var(--bd2); border-radius: 999px; padding: 3px 9px 3px 5px; font-size: 11.5px; font-weight: 500; color: var(--fg); cursor: pointer; flex-shrink: 0; }
  .member-pill:hover { border-color: var(--bd); }
  .avatar-svg { border-radius: 7px; flex-shrink: 0; display: block; }
  .avatar-svg.dim { opacity: 0.62; }

  .sec-title { font-size: 13px; font-weight: 700; color: var(--fg); margin-top: 6px; }
  .thread-card { padding: 0; overflow: hidden; }
  .sdot { width: 7px; height: 7px; border-radius: 999px; background: var(--fg3); flex-shrink: 0; }
  .sdot.running, .sdot.done { background: var(--ok); }
  .thread-name { font-size: 13.5px; font-weight: 700; color: var(--fg); }
  .mini-bar { width: 34px; height: 4px; border-radius: 999px; background: rgba(255, 255, 255, 0.10); overflow: hidden; }
  .mini-bar-fill { height: 100%; background: var(--ok); border-radius: 999px; }
  .thread-rows { border-top: 1px solid var(--bd2); padding: 6px 0; }
  .thread-row { display: flex; align-items: center; gap: 10px; padding: 7px 16px; cursor: pointer; }
  .thread-row:hover { background: rgba(255, 255, 255, 0.025); }
  .thread-task { flex: 1; min-width: 0; font-size: 12.5px; color: var(--fg2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  .team-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 10px; }
  .team-card { display: flex; align-items: center; gap: 13px; padding: 12px 14px; }
  .team-card.clickable { cursor: pointer; }
  .team-card.clickable:hover { border-color: var(--bd); }
  .team-name { font-size: 13.5px; font-weight: 700; color: var(--fg); }
  .team-sub { font-size: 12px; color: var(--fg3); font-family: var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 200px; }

  /* Board */
  .search-row { display: flex; gap: 8px; align-items: center; }
  .search-wrap { flex: 1; position: relative; display: flex; align-items: center; }
  .search-ico { position: absolute; left: 11px; color: var(--fg3); pointer-events: none; font-size: 13px; }
  .search-input { width: 100%; background: var(--surface); border: 1px solid var(--bd2); border-radius: 8px; padding: 8px 12px 8px 32px; font-size: 12.5px; color: var(--fg); outline: none; }
  .search-input:focus { border-color: var(--bd); }
  .icon-btn { background: var(--surface); border: 1px solid var(--bd2); border-radius: 8px; width: 34px; height: 34px; display: inline-flex; align-items: center; justify-content: center; color: var(--fg2); cursor: pointer; }
  .icon-btn:hover { border-color: var(--bd); color: var(--fg); }

  .filter-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
  .filter-left { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .quiet-sel { background: var(--surface); border: 1px solid var(--bd2); border-radius: 7px; padding: 5px 10px; font-size: 12px; color: var(--fg2); cursor: pointer; }
  .quiet-sel:hover { border-color: var(--bd); color: var(--fg); }
  .switch-lbl { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; color: var(--fg2); cursor: pointer; user-select: none; }
  .switch { appearance: none; width: 28px; height: 16px; border-radius: 999px; background: rgba(255, 255, 255, 0.14); position: relative; cursor: pointer; transition: background 140ms ease; }
  .switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 12px; height: 12px; border-radius: 999px; background: var(--fg2); transition: transform 140ms ease, background 140ms ease; }
  .switch:checked { background: rgba(255, 255, 255, 0.85); }
  .switch:checked::after { transform: translateX(12px); background: #0a0a0c; }

  .chips-row { display: flex; gap: 6px; flex-wrap: wrap; }
  .act-chip { background: var(--surface); border: 1px solid var(--bd2); border-radius: 999px; padding: 3px 10px; font-size: 11.5px; color: var(--fg2); cursor: pointer; display: inline-flex; align-items: center; gap: 5px; }
  .act-chip:hover { border-color: var(--bd); color: var(--fg); }
  .act-chip.active { background: var(--surface2); border-color: var(--fg2); color: var(--fg); }
  .act-cnt { color: var(--fg3); font-family: var(--mono); font-size: 11px; }

  .board-feed { flex: 1 1 auto; overflow-y: auto; display: flex; flex-direction: column; gap: 20px; padding: 6px 2px 12px; }
  .post-row { display: flex; gap: 12px; align-items: flex-start; }
  .post-col { flex: 1; min-width: 0; }
  .post-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; }
  .post-who { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
  .post-sender { background: transparent; border: none; font-size: 13px; font-weight: 700; color: var(--fg); cursor: pointer; padding: 0; }
  .post-sender:hover { text-decoration: underline; }
  .post-meta { font-size: 11.5px; color: var(--fg3); font-family: var(--mono); flex-shrink: 0; }
  .post-body { font-size: 13px; color: #d4d4d8; line-height: 1.56; word-break: break-word; }
  .post-body.clamped { max-height: 155px; overflow: hidden; mask-image: linear-gradient(180deg, #000 68%, transparent 100%); -webkit-mask-image: linear-gradient(180deg, #000 68%, transparent 100%); }
  .link-more { background: transparent; border: none; color: var(--fg3); font-size: 11.5px; cursor: pointer; padding: 4px 0 0; }
  .link-more:hover { color: var(--fg); }

  /* Rich Markdown */
  .md-p { margin-bottom: 6px; }
  .md-p:last-child { margin-bottom: 0; }
  .md-ul { padding-left: 18px; margin: 6px 0; display: flex; flex-direction: column; gap: 5px; }
  .md-ul li::marker { color: var(--fg3); }
  .md-code { background: var(--code-bg); color: var(--code-fg); font-family: var(--mono); font-size: 11.5px; padding: 1px 5px; border-radius: 4px; border: none; }
  .md-code.clickable { cursor: pointer; }
  .md-code.clickable:hover { background: rgba(99, 132, 255, 0.24); text-decoration: underline; }
  .md-mention { background: rgba(255, 255, 255, 0.08); color: var(--fg); font-weight: 600; padding: 1px 6px; border-radius: 4px; font-size: 12px; }
  .md-mention.all { background: rgba(251, 191, 36, 0.16); color: var(--warn); }
  .md-pre { background: #0c0c0f; border: 1px solid var(--bd2); border-radius: 7px; padding: 9px 11px; font-family: var(--mono); font-size: 11.5px; white-space: pre-wrap; word-break: break-word; overflow-x: auto; margin: 6px 0; color: #d4d4d8; }
  .err-pre { color: var(--err); border-color: rgba(248, 113, 113, 0.3); }

  /* Flush bottom composer inside Board */
  .composer { display: flex; align-items: center; gap: 7px; padding-top: 10px; border-top: 1px solid var(--bd2); flex-shrink: 0; }
  .seg { display: inline-flex; background: var(--surface); border: 1px solid var(--bd2); border-radius: 7px; padding: 2px; }
  .seg-btn { background: transparent; border: none; border-radius: 5px; padding: 4px 9px; font-size: 11.5px; font-weight: 600; color: var(--fg3); cursor: pointer; }
  .seg-btn.active { background: var(--surface2); color: var(--fg); }
  .seg-btn:disabled { opacity: 0.38; cursor: default; }
  .composer-input { flex: 1; background: var(--surface); border: 1px solid var(--bd2); border-radius: 8px; padding: 7px 11px; font-size: 12.5px; color: var(--fg); outline: none; }
  .composer-input:focus { border-color: var(--bd); }
  .btn { background: var(--surface); border: 1px solid var(--bd2); border-radius: 7px; padding: 6px 11px; font-size: 12px; font-weight: 600; color: var(--fg2); cursor: pointer; }
  .btn:hover:not(:disabled) { border-color: var(--bd); color: var(--fg); }
  .btn.primary { background: var(--fg); color: #0a0a0c; border-color: var(--fg); }
  .btn.primary:hover { opacity: 0.9; }
  .btn.danger { color: var(--err); border-color: rgba(248, 113, 113, 0.3); }

  /* Members */
  .member-row { display: flex; align-items: center; gap: 13px; padding: 11px 8px; border-radius: 9px; transition: background 120ms ease; }
  .member-row.clickable { cursor: pointer; }
  .member-row.clickable:hover { background: rgba(255, 255, 255, 0.03); }
  .av-wrap { position: relative; flex-shrink: 0; }
  .av-live-dot { position: absolute; right: -2px; bottom: -2px; width: 10px; height: 10px; border-radius: 999px; background: var(--ok); border: 2px solid var(--bg); }
  .av-live-dot.idle { background: var(--blue); }
  .member-mid { flex: 1; min-width: 0; }
  .member-l1 { display: flex; align-items: baseline; gap: 8px; overflow: hidden; }
  .member-name { font-size: 13.5px; font-weight: 700; color: var(--fg); flex-shrink: 0; }
  .member-state-blue { font-size: 12px; font-weight: 600; color: var(--blue); }
  .member-task-inline { font-size: 12.5px; color: var(--fg3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .member-l2 { font-size: 12.5px; color: var(--fg3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 2px; }
  .member-right { font-size: 11.5px; color: var(--fg3); font-family: var(--mono); flex-shrink: 0; }
  .hairline { height: 1px; background: var(--bd2); margin: 10px 0; }
  .retired-head { width: 100%; background: transparent; border: none; padding: 6px 8px; display: flex; align-items: center; justify-content: space-between; font-size: 11px; font-weight: 700; letter-spacing: 0.07em; color: var(--fg3); cursor: pointer; }
  .retired-head:hover { color: var(--fg2); }

  /* Graph */
  .scrubber-bar { display: flex; align-items: center; gap: 8px; }
  .tr-btn { background: transparent; border: none; color: var(--fg2); width: 24px; height: 24px; border-radius: 6px; cursor: pointer; font-size: 11px; display: inline-flex; align-items: center; justify-content: center; }
  .tr-btn:hover { background: var(--surface); color: var(--fg); }
  .tr-btn.play { background: var(--surface2); border: 1px solid var(--bd2); color: var(--fg); width: 28px; height: 26px; }
  .slider { flex: 1; accent-color: #f4f4f5; height: 3px; cursor: pointer; }
  .snap-live { background: transparent; border: none; font-size: 12px; color: var(--fg3); cursor: pointer; display: inline-flex; align-items: center; gap: 5px; }
  .snap-live.active { color: var(--fg); }

  .graph-controls { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; font-size: 12px; }
  .graph-right { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .graph-meta { color: var(--fg2); font-size: 12px; }
  .export-btn { background: transparent; border: none; color: var(--fg3); font-size: 11.5px; cursor: pointer; padding: 2px 0; align-self: flex-start; }
  .export-btn:hover { color: var(--fg); }

  .graph-stage { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 8px 0; }
  .graph-svg { width: 100%; max-width: 720px; height: auto; display: block; }
  .graph-node-hit { cursor: pointer; }
  .graph-legend { display: flex; align-items: center; justify-content: center; gap: 16px; flex-wrap: wrap; font-size: 11.5px; color: var(--fg3); }
  .lg-line { display: inline-block; width: 14px; height: 2px; vertical-align: middle; margin-right: 4px; }
  .lg-line.green { background: var(--ok); }
  .lg-line.blue { background: var(--blue); }
  .lg-line.amber { border-top: 2px dashed var(--warn); height: 0; }
  .lg-pill { background: var(--surface2); border: 1px solid var(--bd2); border-radius: 4px; padding: 1px 6px; color: var(--fg2); font-family: var(--mono); font-size: 11px; }
  .graph-detail { background: var(--surface); border: 1px solid var(--bd2); border-radius: 10px; padding: 14px 16px; }

  /* Slide-Over Detail Drawer */
  .drawer-backdrop { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.52); opacity: 0; pointer-events: none; transition: opacity 160ms ease; z-index: 30; }
  .drawer-backdrop.open { opacity: 1; pointer-events: auto; }
  .drawer { position: fixed; top: 0; right: 0; bottom: 0; width: min(560px, 94vw); background: var(--bg); border-left: 1px solid var(--bd); transform: translateX(100%); transition: transform 180ms ease; z-index: 35; display: flex; flex-direction: column; }
  .drawer.open { transform: translateX(0); }
  .drawer-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 14px 16px; border-bottom: 1px solid var(--bd2); }
  .drawer-who { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .drawer-title { font-size: 14px; font-weight: 700; color: var(--fg); }
  .drawer-sub { font-size: 11.5px; color: var(--fg3); font-family: var(--mono); }
  .drawer-acts { display: flex; align-items: center; gap: 6px; }
  .dtabs { display: flex; gap: 14px; padding: 0 16px; border-bottom: 1px solid var(--bd2); }
  .dtab { background: transparent; border: none; border-bottom: 2px solid transparent; padding: 8px 2px; font-size: 12px; font-weight: 600; color: var(--fg3); cursor: pointer; }
  .dtab.active { color: var(--fg); border-bottom-color: var(--fg); }
  .drawer-body { flex: 1; overflow-y: auto; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }

  .tl-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .search-sm { flex: 1 1 130px; background: var(--surface); border: 1px solid var(--bd2); border-radius: 7px; padding: 5px 9px; font-size: 12px; color: var(--fg); outline: none; }
  .ev-item { background: var(--surface); border: 1px solid var(--bd2); border-radius: 8px; padding: 8px 10px; display: flex; flex-direction: column; gap: 5px; }
  .ev-item.error { border-color: rgba(248, 113, 113, 0.35); }
  .ev-h { display: flex; align-items: center; gap: 7px; font-size: 12px; color: var(--fg2); }
  .ev-tag { font-family: var(--mono); font-size: 10.5px; background: var(--surface2); padding: 1px 6px; border-radius: 4px; color: var(--fg); }
  .ev-sum { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ev-det summary { font-size: 11px; color: var(--fg3); cursor: pointer; }
  .resume-row { display: flex; gap: 6px; margin-top: 8px; }

  .diff-box { background: #0c0c0f; border: 1px solid var(--bd2); border-radius: 8px; padding: 8px 10px; font-family: var(--mono); font-size: 11px; overflow-x: auto; }
  .diff-line { white-space: pre; }
  .diff-line.add { color: var(--ok); background: rgba(74, 222, 128, 0.08); }
  .diff-line.del { color: var(--err); background: rgba(248, 113, 113, 0.08); }
  .diff-line.hunk { color: var(--blue); font-weight: 700; }

  .art-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 10px; }
  .art-card { background: var(--surface); border: 1px solid var(--bd2); border-radius: 8px; padding: 8px; display: flex; flex-direction: column; gap: 6px; }
  .art-card img { width: 100%; height: auto; border-radius: 5px; }
  .art-card figcaption { font-family: var(--mono); font-size: 10.5px; color: var(--fg3); word-break: break-all; }

  .kv-table { width: 100%; border-collapse: collapse; font-size: 12px; }
  .kv-table td { border-bottom: 1px solid var(--bd2); padding: 6px 4px; vertical-align: top; }
  .kv-k { width: 118px; color: var(--fg3); font-family: var(--mono); font-size: 11.5px; }
  .kv-v { font-family: var(--mono); color: var(--fg2); word-break: break-all; }

  .muted-empty { text-align: center; padding: 26px 14px; color: var(--fg3); font-size: 12.5px; }
  .toast { position: fixed; right: 16px; bottom: 16px; background: var(--surface2); color: var(--fg); border: 1px solid var(--bd); border-radius: 8px; padding: 7px 12px; font-size: 12px; opacity: 0; pointer-events: none; transition: opacity 150ms ease; z-index: 50; }
  .toast.show { opacity: 1; }
  .toast.err { border-color: rgba(248, 113, 113, 0.5); color: var(--err); }
</style>
</head>
<body>
<div class="shell">
  <header class="header-wrap">
    <div class="header-inner">
      <div class="title-row">
        <div id="swarmTitle" class="swarm-title">Pi Swarm</div>
        <div class="title-right">
          <span id="headerStats" class="header-stats"></span>
          <select id="boardPicker" class="board-picker" aria-label="Board"></select>
          <button id="liveToggle" class="live-btn on" type="button"><span class="live-dot"></span>Live</button>
        </div>
      </div>
      <nav class="utabs">
        <button class="utab active" type="button" data-tab="overview">Overview</button>
        <button class="utab" type="button" data-tab="board">Board <span id="tabBoardCount" class="utab-cnt">0</span></button>
        <button class="utab" type="button" data-tab="members">Members <span id="tabMembersCount" class="utab-cnt">1</span></button>
        <button class="utab" type="button" data-tab="graph">Graph</button>
      </nav>
    </div>
  </header>

  <main class="content">
    <div id="viewOverview" class="col"></div>

    <div id="viewBoard" class="col-full" style="display:none">
      <div class="search-row">
        <div class="search-wrap">
          <span class="search-ico">⌕</span>
          <input id="boardSearchInput" class="search-input" type="search" placeholder="Search" />
        </div>
        <button id="boardFilterToggle" class="icon-btn" type="button" title="Toggle filters">≡</button>
      </div>
      <div id="boardFilterBar" class="filter-bar">
        <div class="filter-left">
          <select id="boardFromSel" class="quiet-sel"></select>
          <select id="boardToSel" class="quiet-sel"></select>
        </div>
        <label class="switch-lbl"><input id="boardFollowSwitch" class="switch" type="checkbox" checked /> Follow</label>
      </div>
      <div id="boardChips" class="chips-row"></div>
      <div id="boardFeed" class="board-feed"></div>
      <div class="composer">
        <div class="seg">
          <button id="modeBoardBtn" class="seg-btn active" type="button">Board</button>
          <button id="modeRpcBtn" class="seg-btn" type="button" disabled>RPC</button>
        </div>
        <select id="rpcBehaviorSel" class="quiet-sel" style="display:none">
          <option value="steer">steer</option>
          <option value="follow_up">follow_up</option>
          <option value="prompt">prompt</option>
        </select>
        <input id="composerInput" class="composer-input" type="text" placeholder="Post to shared board (@all or @worker-id)…" />
        <button id="composerSendBtn" class="btn primary" type="button">Send</button>
      </div>
    </div>

    <div id="viewMembers" class="col" style="display:none">
      <div class="search-wrap">
        <span class="search-ico">⌕</span>
        <input id="memberSearchInput" class="search-input" type="search" placeholder="Search members" />
      </div>
      <div id="membersList"></div>
    </div>

    <div id="viewGraph" class="col" style="display:none">
      <div class="scrubber-bar">
        <button id="graphFirstBtn" class="tr-btn" type="button" title="Start">⏮</button>
        <button id="graphPrevBtn" class="tr-btn" type="button" title="Previous">‹</button>
        <button id="graphPlayBtn" class="tr-btn play" type="button" title="Play / Pause">▶</button>
        <button id="graphNextBtn" class="tr-btn" type="button" title="Next">›</button>
        <input id="graphSlider" class="slider" type="range" min="0" max="0" value="0" />
        <button id="graphLiveBtn" class="snap-live active" type="button">● Live</button>
      </div>
      <div class="graph-controls">
        <span id="graphMeta" class="graph-meta">0 of 0</span>
        <div class="graph-right">
          <div class="seg">
            <button id="modeHiveBtn" class="seg-btn active" type="button">Hive</button>
            <button id="modeMentionsBtn" class="seg-btn" type="button">Mentions</button>
          </div>
          <span id="mentionsExtras" style="display:none; align-items:center; gap:10px;">
            <label class="switch-lbl"><input id="hideInactiveSwitch" class="switch" type="checkbox" /> Hide inactive</label>
            <label class="switch-lbl"><input id="expandAllSwitch" class="switch" type="checkbox" /> Expand @all</label>
          </span>
          <select id="pacingSel" class="quiet-sel">
            <option value="even">Even pacing</option>
            <option value="realtime">Real time</option>
          </select>
          <select id="speedSel" class="quiet-sel">
            <option value="0.5">0.5×</option>
            <option value="1" selected>1×</option>
            <option value="2">2×</option>
            <option value="4">4×</option>
          </select>
        </div>
      </div>
      <button id="exportSvgBtn" class="export-btn" type="button" style="display:none">↓ Export SVG</button>
      <div class="graph-stage">
        <div id="graphCanvas" style="width:100%"></div>
        <div id="graphLegend" class="graph-legend"></div>
      </div>
      <div id="graphDetailCard" class="graph-detail" style="display:none"></div>
    </div>
  </main>
</div>

<div id="drawerBackdrop" class="drawer-backdrop"></div>
<aside id="drawer" class="drawer" aria-label="Member details">
  <div class="drawer-head">
    <div class="drawer-who">
      <div id="drawerAvatar"></div>
      <div>
        <div id="drawerTitle" class="drawer-title">@worker</div>
        <div id="drawerSub" class="drawer-sub"></div>
      </div>
    </div>
    <div class="drawer-acts">
      <div id="drawerActions" style="display:flex; gap:6px;"></div>
      <button id="drawerCloseBtn" class="icon-btn" type="button" title="Close">✕</button>
    </div>
  </div>
  <div class="dtabs">
    <button class="dtab active" type="button" data-dtab="timeline">Timeline</button>
    <button class="dtab" type="button" data-dtab="result">Result</button>
    <button class="dtab" type="button" data-dtab="diff">Scoped Diff</button>
    <button class="dtab" type="button" data-dtab="artifacts">Artifacts</button>
    <button class="dtab" type="button" data-dtab="guardrails">Guardrails</button>
  </div>
  <div id="drawerBody" class="drawer-body"></div>
</aside>

<div id="toast" class="toast"></div>
<script type="module">${jsBundle}</script>
</body>
</html>
`;

const outPath = join(outDir, "app.html");
writeFileSync(outPath, html, "utf8");
console.log(`Built ${outPath} (${html.length.toLocaleString()} bytes)`);
