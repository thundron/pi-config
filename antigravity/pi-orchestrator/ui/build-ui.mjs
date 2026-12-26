#!/usr/bin/env node
// Bundles ui/src/app.js + @modelcontextprotocol/ext-apps into a single
// self-contained, CSP-clean HTML document at ../dist/app.html.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(__dirname, "..", "dist");
mkdirSync(outDir, { recursive: true });

// Resolve build-time dependencies from local ui/node_modules or an installed
// Antigravity plugin checkout (zero runtime node_modules needed in dist/app.html).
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
    --bg: var(--color-background-primary, #0f172a);
    --bg2: var(--color-background-secondary, #1e293b);
    --bg3: var(--color-background-tertiary, #334155);
    --fg: var(--color-text-primary, #f1f5f9);
    --fg2: var(--color-text-secondary, #94a3b8);
    --fg3: var(--color-text-tertiary, #64748b);
    --bd: var(--color-border-primary, rgba(148, 163, 184, 0.24));
    --bd2: var(--color-border-secondary, rgba(148, 163, 184, 0.14));
    --info: var(--color-text-info, #38bdf8);
    --ok: var(--color-text-success, #34d399);
    --warn: var(--color-text-warning, #fbbf24);
    --err: var(--color-text-danger, #f87171);
    --font: var(--font-sans, system-ui, -apple-system, Segoe UI, Roboto, sans-serif);
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { height: 100%; background: var(--bg); color: var(--fg); font-family: var(--font); font-size: 12.5px; line-height: 1.42; overflow: hidden; }
  .shell { display: flex; flex-direction: column; height: 100%; max-width: 1400px; margin: 0 auto; padding: 10px 12px; gap: 8px; }

  .topbar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .brand { font-weight: 800; font-size: 13px; letter-spacing: 0.2px; display: inline-flex; align-items: center; gap: 6px; margin-right: 4px; }
  .brand-pi { color: var(--info); font-family: var(--mono); }
  .select { flex: 1 1 160px; min-width: 140px; background: var(--bg2); color: var(--fg); border: 1px solid var(--bd); border-radius: 7px; padding: 5px 8px; font-size: 11.5px; font-family: var(--font); }
  .btn { background: var(--bg2); color: var(--fg); border: 1px solid var(--bd); border-radius: 7px; padding: 5px 9px; font-size: 11.5px; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
  .btn:hover:not(:disabled) { background: var(--bg3); }
  .btn:disabled { opacity: 0.45; cursor: default; }
  .btn.active { border-color: var(--info); color: var(--info); }
  .btn.danger { color: var(--err); border-color: rgba(248, 113, 113, 0.4); }
  .dot { width: 7px; height: 7px; border-radius: 999px; background: var(--fg3); display: inline-block; }
  .dot.on { background: var(--ok); box-shadow: 0 0 6px var(--ok); }

  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(128px, 1fr)); gap: 6px; }
  .kpi { background: var(--bg2); border: 1px solid var(--bd2); border-radius: 8px; padding: 6px 9px; }
  .kpi-label { font-size: 9.5px; text-transform: uppercase; letter-spacing: 0.45px; color: var(--fg2); }
  .kpi-val { font-size: 15px; font-weight: 700; color: var(--fg); margin-top: 1px; }
  .kpi-sub { font-size: 10px; color: var(--fg2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .err-txt { color: var(--err); }

  .nav { display: flex; gap: 4px; border-bottom: 1px solid var(--bd2); padding-bottom: 6px; }
  .nav-tab { background: transparent; color: var(--fg2); border: 1px solid transparent; border-radius: 6px; padding: 4px 10px; font-size: 12px; font-weight: 600; cursor: pointer; }
  .nav-tab:hover { color: var(--fg); background: var(--bg2); }
  .nav-tab.active { color: var(--fg); background: var(--bg2); border-color: var(--info); }

  .main { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
  .roster-grid { flex: 1 1 auto; min-height: 0; display: grid; grid-template-columns: minmax(260px, 360px) 1fr; gap: 10px; overflow: hidden; }
  @media (max-width: 760px) {
    .roster-grid { grid-template-columns: 1fr; grid-template-rows: minmax(150px, 42%) 1fr; }
  }
  .roster-col { overflow-y: auto; display: flex; flex-direction: column; gap: 6px; padding-right: 2px; }
  .inspector-col { display: flex; flex-direction: column; min-height: 0; background: var(--bg2); border: 1px solid var(--bd2); border-radius: 8px; overflow: hidden; }
  .inspector-head { padding: 7px 10px; font-size: 11.5px; font-weight: 700; border-bottom: 1px solid var(--bd2); color: var(--fg); background: var(--bg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .itabs { display: flex; gap: 4px; padding: 6px 8px; border-bottom: 1px solid var(--bd2); flex-wrap: wrap; }
  .itab { background: transparent; color: var(--fg2); border: 1px solid transparent; border-radius: 5px; padding: 3px 8px; font-size: 11px; font-weight: 600; cursor: pointer; }
  .itab.active { background: var(--bg3); color: var(--fg); border-color: var(--bd); }
  .inspector-body { flex: 1 1 auto; overflow-y: auto; padding: 8px 10px; display: flex; flex-direction: column; gap: 8px; }

  .worker-card { background: var(--bg2); border: 1px solid var(--bd2); border-left: 3px solid var(--bd); border-radius: 8px; padding: 8px 9px; cursor: pointer; display: flex; flex-direction: column; gap: 4px; transition: border-color 120ms ease; }
  .worker-card:hover { border-color: var(--bd); }
  .worker-card.selected { border-color: var(--info); box-shadow: inset 0 0 0 1px rgba(56, 189, 248, 0.25); }
  .worker-card.st-running { border-left-color: var(--ok); }
  .worker-card.st-idle { border-left-color: var(--info); }
  .worker-card.st-done { border-left-color: var(--ok); }
  .worker-card.st-error { border-left-color: var(--err); }
  .wc-top { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
  .wc-name-wrap { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .wc-name { font-weight: 700; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sdot { width: 8px; height: 8px; border-radius: 999px; flex: 0 0 auto; background: var(--fg3); }
  .sdot.st-running { background: var(--ok); box-shadow: 0 0 7px var(--ok); animation: pulse 1.4s infinite; }
  .sdot.st-idle { background: var(--info); }
  .sdot.st-done { background: var(--ok); }
  .sdot.st-error { background: var(--err); }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
  .wc-badges { display: flex; gap: 4px; flex-wrap: wrap; }
  .pill { font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 4px; background: var(--bg3); color: var(--fg); }
  .pill.st-running, .pill.st-done { color: var(--ok); }
  .pill.st-idle, .pill-rpc { color: var(--info); }
  .pill.st-error { color: var(--err); }
  .pill-all { color: var(--warn); }
  .wc-meta { font-size: 10.5px; color: var(--fg2); font-family: var(--mono); }
  .wc-last-tool { font-size: 10.5px; color: var(--info); font-family: var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .wc-err { font-size: 10.5px; color: var(--err); font-family: var(--mono); word-break: break-word; }
  .wc-scopes { display: flex; flex-wrap: wrap; gap: 4px; }
  .scope-tag { font-family: var(--mono); font-size: 10px; padding: 1px 5px; border-radius: 4px; background: var(--bg); color: var(--fg2); border: 1px solid var(--bd2); }
  .wc-actions { display: flex; gap: 4px; margin-top: 2px; flex-wrap: wrap; }
  .mini-btn { background: var(--bg); color: var(--fg2); border: 1px solid var(--bd2); border-radius: 4px; padding: 2px 7px; font-size: 10px; font-weight: 600; cursor: pointer; }
  .mini-btn:hover { color: var(--fg); border-color: var(--bd); }
  .mini-btn.danger { color: var(--err); }

  .tl-controls, .action-row, .board-filters { display: flex; gap: 5px; flex-wrap: wrap; align-items: center; }
  .chip { background: var(--bg); color: var(--fg2); border: 1px solid var(--bd2); border-radius: 999px; padding: 3px 8px; font-size: 10.5px; font-weight: 600; cursor: pointer; }
  .chip.active { background: var(--bg3); color: var(--fg); border-color: var(--info); }
  .search { flex: 1 1 140px; background: var(--bg); color: var(--fg); border: 1px solid var(--bd); border-radius: 6px; padding: 5px 8px; font-size: 11.5px; }

  .ev-card { background: var(--bg); border: 1px solid var(--bd2); border-left: 3px solid var(--bd); border-radius: 6px; padding: 6px 8px; display: flex; flex-direction: column; gap: 4px; }
  .ev-tool_start, .ev-tool_end { border-left-color: var(--info); }
  .ev-assistant { border-left-color: var(--ok); }
  .ev-thinking { border-left-color: var(--warn); }
  .ev-error { border-left-color: var(--err); }
  .ev-head { display: flex; align-items: center; gap: 6px; }
  .ev-sum { flex: 1; font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ev-det summary { font-size: 10.5px; color: var(--fg2); cursor: pointer; }
  .ev-det pre, .result-pre, .stat-pre, .err-pre { margin-top: 4px; font-family: var(--mono); font-size: 11px; white-space: pre-wrap; word-break: break-word; background: var(--bg); border: 1px solid var(--bd2); border-radius: 6px; padding: 7px 9px; }
  .result-pre { flex: 1 1 auto; }
  .err-pre { color: var(--err); border-color: rgba(248, 113, 113, 0.35); }
  .resume-box { display: flex; gap: 6px; padding-top: 4px; }

  .file-pills { display: flex; flex-wrap: wrap; gap: 5px; }
  .file-pill { background: var(--bg); color: var(--info); border: 1px solid var(--bd); border-radius: 5px; padding: 3px 8px; font-family: var(--mono); font-size: 11px; cursor: pointer; }
  .file-pill:hover { background: var(--bg3); }
  .diff-box { background: var(--bg); border: 1px solid var(--bd2); border-radius: 6px; padding: 6px 8px; font-family: var(--mono); font-size: 11px; overflow-x: auto; }
  .diff-line { white-space: pre; }
  .diff-line.add { color: var(--ok); background: rgba(52, 211, 153, 0.08); }
  .diff-line.del { color: var(--err); background: rgba(248, 113, 113, 0.08); }
  .diff-line.hunk { color: var(--info); font-weight: 700; }

  .art-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 8px; }
  .art-card { background: var(--bg); border: 1px solid var(--bd2); border-radius: 6px; padding: 6px; display: flex; flex-direction: column; gap: 5px; }
  .art-card img { width: 100%; height: auto; border-radius: 4px; }
  .art-card figcaption { font-family: var(--mono); font-size: 10px; color: var(--fg2); word-break: break-all; }

  .kv-table, .own-table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
  .kv-table td, .own-table th, .own-table td { border-bottom: 1px solid var(--bd2); padding: 5px 7px; text-align: left; vertical-align: top; }
  .kv-k { color: var(--fg2); width: 120px; font-family: var(--mono); font-size: 11px; }
  .kv-v { font-family: var(--mono); word-break: break-all; }
  .own-table th { color: var(--fg2); font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.4px; }

  .board-view { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; gap: 8px; overflow: hidden; }
  .board-feed { flex: 1 1 auto; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; padding-right: 2px; }
  .b-msg { background: var(--bg2); border: 1px solid var(--bd2); border-left: 3px solid var(--info); border-radius: 7px; padding: 7px 9px; display: flex; flex-direction: column; gap: 4px; }
  .b-msg.coord { border-left-color: var(--warn); }
  .b-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .b-sender { font-weight: 700; font-family: var(--mono); font-size: 11.5px; }
  .b-text { white-space: pre-wrap; word-break: break-word; font-size: 12px; }

  .composer { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding-top: 6px; border-top: 1px solid var(--bd2); }
  .composer-input { flex: 1 1 200px; background: var(--bg2); color: var(--fg); border: 1px solid var(--bd); border-radius: 7px; padding: 6px 9px; font-size: 12px; font-family: var(--font); }
  .meta-txt { font-size: 10.5px; color: var(--fg2); }
  .sub-label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.4px; color: var(--fg2); font-weight: 700; }
  .empty { text-align: center; padding: 22px 12px; color: var(--fg2); background: var(--bg2); border: 1px dashed var(--bd); border-radius: 8px; }
  .toast { position: fixed; right: 14px; bottom: 54px; background: var(--bg3); color: var(--fg); border: 1px solid var(--info); border-radius: 7px; padding: 6px 11px; font-size: 11.5px; opacity: 0; pointer-events: none; transition: opacity 160ms ease; z-index: 20; }
  .toast.show { opacity: 1; }
  .toast.err { border-color: var(--err); color: var(--err); }
</style>
</head>
<body>
<div class="shell">
  <div class="topbar">
    <span class="brand"><span class="brand-pi">π</span> Pi Swarm</span>
    <select id="sourceSelect" class="select" aria-label="Wave source"></select>
    <select id="boardSelect" class="select" aria-label="Shared board"></select>
    <button id="liveBtn" class="btn active" type="button"><span id="liveDot" class="dot on"></span>Live</button>
    <button id="refreshBtn" class="btn" type="button">Refresh</button>
    <button id="abortAllBtn" class="btn danger" type="button">Abort All</button>
  </div>

  <div class="kpis">
    <div class="kpi"><div class="kpi-label">Active Workers</div><div class="kpi-val" id="kpiActive">0/12</div><div class="kpi-sub" id="kpiActiveSub">0 running · 0 idle RPC</div></div>
    <div class="kpi"><div class="kpi-label">Settled</div><div class="kpi-val" id="kpiSettled">0</div><div class="kpi-sub" id="kpiSettledSub">0 errors</div></div>
    <div class="kpi"><div class="kpi-label">External Spend</div><div class="kpi-val" id="kpiCost">$0.00</div><div class="kpi-sub" id="kpiCostSub">External Pi quota</div></div>
    <div class="kpi"><div class="kpi-label">Activity</div><div class="kpi-val" id="kpiActivity">0t / 0 tools</div><div class="kpi-sub" id="kpiActivitySub">Gemini quota saved</div></div>
  </div>

  <div class="nav">
    <button class="nav-tab active" type="button" data-view="roster">Roster &amp; Inspector</button>
    <button class="nav-tab" type="button" data-view="board">Shared Board</button>
    <button class="nav-tab" type="button" data-view="ownership">Ownership &amp; Locks</button>
  </div>

  <div class="main">
    <div id="viewRoster" class="roster-grid">
      <div id="rosterList" class="roster-col"></div>
      <div class="inspector-col">
        <div id="inspectorHead" class="inspector-head">Select a worker…</div>
        <div class="itabs">
          <button class="itab active" type="button" data-itab="timeline">Timeline</button>
          <button class="itab" type="button" data-itab="result">Result</button>
          <button class="itab" type="button" data-itab="diff">Scoped Diff</button>
          <button class="itab" type="button" data-itab="artifacts">Artifacts</button>
          <button class="itab" type="button" data-itab="guardrails">Guardrails</button>
        </div>
        <div id="inspectorBody" class="inspector-body"></div>
      </div>
    </div>

    <div id="viewBoard" class="board-view" style="display:none">
      <div id="boardFilters" class="board-filters"></div>
      <div id="boardFeed" class="board-feed"></div>
    </div>

    <div id="viewOwnership" style="display:none; overflow-y:auto; flex:1 1 auto;">
      <div id="ownershipBody"></div>
    </div>
  </div>

  <div class="composer">
    <button id="modeBoardBtn" class="btn active" type="button">Board</button>
    <button id="modeRpcBtn" class="btn" type="button" disabled title="Select a live persistent (--mode rpc) worker to send direct RPC commands">RPC</button>
    <select id="rpcBehaviorSel" class="select" style="display:none; flex:0 0 110px; min-width:100px;">
      <option value="steer">steer</option>
      <option value="follow_up">follow_up</option>
      <option value="prompt">prompt</option>
    </select>
    <input id="composerInput" class="composer-input" type="text" placeholder="Post to shared board (@all or @worker-id)…" />
    <button id="composerSendBtn" class="btn active" type="button">Send</button>
  </div>
</div>
<div id="toast" class="toast"></div>
<script type="module">${jsBundle}</script>
</body>
</html>
`;

const outPath = join(outDir, "app.html");
writeFileSync(outPath, html, "utf8");
console.log(`Built ${outPath} (${html.length.toLocaleString()} bytes)`);
