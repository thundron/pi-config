// Pi Swarm Studio — Retained-Mode Spatial Mission Control MCP App UI (v1.6.0)
// True keyed retained scene graph on Canvas (zero drag loss, zero boot jump, live edge bending)
// + delta-only reconciliation across Header HUD, Board Feed, Inspector Drawer, Timeline, and Territory.

import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import {
	createAvatarSvg,
	createProgressRingSvg,
	renderRichMarkdown,
} from "./render-helpers.js";
import {
	SpatialCanvasEngine,
	renderTerritoryView,
	renderTimelineView,
} from "./spatial-views.js";

const APP_VERSION = "1.11.0";
const app = new App({ name: "Pi Swarm Studio", version: APP_VERSION }, {});

const state = {
	snapshot: null,
	lens: "canvas", // "canvas" | "timeline" | "territory" | "board"
	canvasLayout: "orbit", // "orbit" | "hive" | "mentions"
	hideInactive: true, // Calm idle default (matches regular /swarm); toggle History to show completed outer ring
	expandAll: true,
	replayMode: false,
	selectedWorkspace: "", // "" = All / auto (only switchable when 2+ distinct workspaces exist)

	// Timeline lens controls
	timelineRange: "wave",
	timelineZoom: 1,
	timelineHovering: false,

	// Territory lens controls
	territoryMode: "files",
	territoryMetric: "cost",

	// Replay scrubber
	replayLive: true,
	replayIndex: 0,
	replayPlaying: false,
	replayTimer: null,
	replaySpeed: 1,

	// Board state
	selectedBoardId: "",
	boardOffset: 0,
	boardEntries: [],
	boardError: "",
	boardSearch: "",
	boardFrom: "",
	boardTo: "",
	boardFollow: true,
	boardFiltersOpen: false,
	tickerExpanded: false,

	// Slide-Over Inspector Drawer state
	drawerAgentId: "",
	drawerRunId: "",
	drawerTab: "timeline",
	detail: null,
	eventsOffset: 0,
	eventsList: [],
	streamTail: "",
	resultText: "",
	timelineFilter: "all",
	timelineSearch: "",

	// Delta fingerprints (prevent redundant DOM churn!)
	hudActiveKey: "",
	hudDoneKey: "",
	tickerKey: "",
	replayCardKey: "",
	boardFilterKey: "",
	boardRenderedCount: 0,
	boardChipsKey: "",
	drawerHeaderKey: "",
	drawerBodyKey: "",
	drawerFooterKey: "",
	timelineKey: "",
	territoryKey: "",

	caps: {},
	pollTimer: null,
	toastTimer: null,
};

const $ = (id) => document.getElementById(id);
let canvasEngine = null;

function setText(el, val) {
	if (!el) return;
	const s = String(val ?? "");
	if (el.textContent !== s) el.textContent = s;
}

function fmtCost(v) {
	const n = Number(v) || 0;
	if (n <= 0) return "$0.00";
	if (n < 0.01) return `$${n.toFixed(4)}`;
	return `$${n.toFixed(2)}`;
}

function fmtDur(ms) {
	const n = Number(ms) || 0;
	if (n <= 0) return "0s";
	if (n < 1000) return `${Math.round(n)}ms`;
	const s = Math.round(n / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	const rem = s % 60;
	return rem ? `${m}m ${rem}s` : `${m}m`;
}

function fmtRelative(iso) {
	if (!iso) return "";
	const ms = Date.now() - Date.parse(iso);
	if (Number.isNaN(ms) || ms < 0) return "just now";
	const s = Math.floor(ms / 1000);
	if (s < 45) return "just now";
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m ago`;
	const h = Math.floor(m / 60);
	if (h < 24) return `${h}h ago`;
	return `${Math.floor(h / 24)}d ago`;
}

function fmtBytes(b) {
	const n = Number(b) || 0;
	if (n < 1024) return `${n} B`;
	return `${(n / 1024).toFixed(1)} KB`;
}

function fmtClock(iso) {
	if (!iso) return "";
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "";
	return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function fmtDelta(firstIso, curIso) {
	const a = Date.parse(firstIso);
	const b = Date.parse(curIso);
	if (Number.isNaN(a) || Number.isNaN(b) || b <= a) return "+0s";
	return `+${fmtDur(b - a)}`;
}

function showToast(msg, isErr = false) {
	const el = $("toast");
	if (!el) return;
	el.textContent = msg;
	el.className = isErr ? "toast show err" : "toast show";
	if (state.toastTimer) clearTimeout(state.toastTimer);
	state.toastTimer = setTimeout(() => {
		el.className = "toast";
	}, 2600);
}

// ── CUSTOM OBSIDIAN GLASS POPOVER MENU ───────────────────────────────────────

let activeMenuCleanup = null;

function closeGlassMenu() {
	if (activeMenuCleanup) {
		activeMenuCleanup();
		activeMenuCleanup = null;
	}
	const pop = $("glassMenu");
	if (pop) {
		pop.classList.add("hidden");
		pop.textContent = "";
	}
}

function openGlassMenu(anchorEl, items, onSelect, opts = {}) {
	const pop = $("glassMenu");
	if (!pop || !anchorEl) return;
	const wasSame = !pop.classList.contains("hidden") && pop.dataset.anchorId === (anchorEl.id || "");
	closeGlassMenu();
	if (wasSame) return;

	pop.dataset.anchorId = anchorEl.id || "";
	pop.textContent = "";

	if (opts.header) {
		const hdr = document.createElement("div");
		hdr.className = "gm-header";
		hdr.textContent = opts.header;
		pop.appendChild(hdr);
	}

	for (const it of items) {
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = `gm-item ${it.active ? "active" : ""}`;

		const left = document.createElement("div");
		left.className = "gm-left";
		if (it.avatarId) left.appendChild(createAvatarSvg(it.avatarId, 16, { bare: true }));
		else if (it.dot) {
			const dot = document.createElement("span");
			dot.className = `gm-dot ${it.dot}`;
			left.appendChild(dot);
		}
		const lbl = document.createElement("span");
		lbl.className = "gm-label";
		lbl.textContent = it.label;
		left.appendChild(lbl);
		btn.appendChild(left);

		if (it.meta || it.active) {
			const right = document.createElement("div");
			right.className = "gm-right";
			if (it.meta) {
				const m = document.createElement("span");
				m.className = "gm-meta";
				m.textContent = it.meta;
				right.appendChild(m);
			}
			if (it.active) {
				const chk = document.createElement("span");
				chk.className = "gm-check";
				chk.textContent = "✓";
				right.appendChild(chk);
			}
			btn.appendChild(right);
		}

		btn.addEventListener("click", (ev) => {
			ev.stopPropagation();
			closeGlassMenu();
			onSelect(it.value);
		});
		pop.appendChild(btn);
	}

	pop.classList.remove("hidden");
	const r = anchorEl.getBoundingClientRect();
	const vw = window.innerWidth || 960;
	const vh = window.innerHeight || 640;
	const popW = Math.max(185, pop.offsetWidth || 220);
	const popH = pop.offsetHeight || 200;
	const left = Math.min(vw - popW - 10, Math.max(10, opts.align === "right" ? r.right - popW : r.left));
	const fitsBelow = r.bottom + 6 + popH <= vh - 12;
	const top = fitsBelow ? r.bottom + 6 : Math.max(10, r.top - popH - 6);
	pop.style.left = `${left}px`;
	pop.style.top = `${top}px`;

	const onDocClick = (ev) => {
		if (!pop.contains(ev.target) && !anchorEl.contains(ev.target)) closeGlassMenu();
	};
	setTimeout(() => document.addEventListener("pointerdown", onDocClick), 0);
	activeMenuCleanup = () => document.removeEventListener("pointerdown", onDocClick);
}

// ── FILE LINK BRIDGE ─────────────────────────────────────────────────────────

function toFileUri(filePath, cwd) {
	if (!filePath) return "";
	let p = String(filePath).trim();
	if (/^file:\/\//i.test(p)) return p;
	const isAbs = /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/");
	if (!isAbs && cwd) {
		p = `${String(cwd).replace(/[\\/]+$/, "")}/${p.replace(/^[\\/]+/, "")}`;
	}
	const norm = p.replace(/\\/g, "/");
	return norm.startsWith("/") ? `file://${encodeURI(norm)}` : `file:///${encodeURI(norm)}`;
}

async function openFileInHost(filePath, cwd) {
	const uri = toFileUri(filePath, cwd);
	if (!uri) return;
	try {
		const res = await app.request({
			method: "com.google.antigravity/toggle-aux-pane",
			params: { tabType: "fileView", uri },
		});
		if (res && res.isError) {
			await navigator.clipboard?.writeText(filePath);
			showToast(`Copied path: ${filePath}`);
		} else {
			showToast(`Opened ${filePath.split(/[\\/]/).pop()}`);
		}
	} catch {
		try {
			await navigator.clipboard?.writeText(filePath);
			showToast(`Copied path: ${filePath}`);
		} catch {
			showToast(filePath);
		}
	}
}

function agentRecencyMs(a) {
	const raw = a && (a.updated_at || a.ended_at || a.started_at);
	const t = raw ? Date.parse(raw) : 0;
	return Number.isFinite(t) ? t : 0;
}

function normalizeWorkspaceName(cwd) {
	if (!cwd) return "";
	const base = String(cwd).replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
	return base.trim();
}

function getAllRunsUnfiltered() {
	const snap = state.snapshot;
	if (!snap) return [];
	// Merge live_agents + recent_agents + disk_runs so older live MCP servers (whose
	// recent_agents sliced the oldest 40 Map entries) still surface active & newest runs!
	const byKey = new Map();
	const addList = (list) => {
		if (!Array.isArray(list)) return;
		for (const a of list) {
			if (!a) continue;
			const id = a.agent_id || a.id;
			if (!id) continue;
			const key = `${a.run_id || ""}::${id.toLowerCase()}`;
			const prev = byKey.get(key);
			if (!prev) {
				byKey.set(key, { ...a, agent_id: id });
			} else {
				const curActive = a.status === "running" || a.status === "idle";
				const prevActive = prev.status === "running" || prev.status === "idle";
				if ((curActive && !prevActive) || (!prev.from_disk && a.from_disk ? false : agentRecencyMs(a) > agentRecencyMs(prev))) {
					byKey.set(key, { ...a, agent_id: id });
				}
			}
		}
	};
	if (Array.isArray(snap.live_agents)) addList([...snap.live_agents].reverse());
	addList(snap.recent_agents);
	if (Array.isArray(snap.disk_runs)) {
		for (const run of snap.disk_runs) addList(run?.agents);
	}
	const merged = Array.from(byKey.values());
	merged.sort((a, b) => {
		const aAct = a.status === "running" || a.status === "idle" ? 1 : 0;
		const bAct = b.status === "running" || b.status === "idle" ? 1 : 0;
		if (aAct !== bAct) return bAct - aAct;
		return agentRecencyMs(b) - agentRecencyMs(a);
	});
	const active = merged.filter((a) => a.status === "running" || a.status === "idle");
	const settled = merged.filter((a) => a.status !== "running" && a.status !== "idle").slice(0, 40);
	return [...active, ...settled];
}

function resolveCanonicalWorkspace(a, baseNames) {
	const raw = normalizeWorkspaceName(a?.cwd);
	if (!raw) return "";
	const low = raw.toLowerCase();
	// Collapse sibling git worktrees like "Victory-spv-opt" into their base repo "Victory" when present.
	for (const base of baseNames) {
		if (low !== base.low && low.startsWith(`${base.low}-`)) return base.label;
	}
	return raw;
}

function getAvailableWorkspaces() {
	const runs = getAllRunsUnfiltered();
	const rawMap = new Map();
	for (const a of runs) {
		const name = normalizeWorkspaceName(a.cwd);
		if (!name) continue;
		const low = name.toLowerCase();
		if (!rawMap.has(low)) rawMap.set(low, { low, label: name, count: 0, active: 0 });
	}
	const baseNames = Array.from(rawMap.values()).sort((a, b) => a.low.length - b.low.length);
	const grouped = new Map();
	for (const a of runs) {
		const label = resolveCanonicalWorkspace(a, baseNames);
		if (!label) continue;
		const low = label.toLowerCase();
		const entry = grouped.get(low) || { id: low, label, count: 0, active: 0 };
		entry.count += 1;
		if (a.status === "running" || a.status === "idle") entry.active += 1;
		grouped.set(low, entry);
	}
	return { list: Array.from(grouped.values()), baseNames };
}

function getAllRuns() {
	const runs = getAllRunsUnfiltered();
	if (!state.selectedWorkspace) return runs;
	const { baseNames } = getAvailableWorkspaces();
	return runs.filter((a) => resolveCanonicalWorkspace(a, baseNames).toLowerCase() === state.selectedWorkspace);
}

function getUniqueAgents() {
	const seen = new Map();
	for (const a of getAllRuns()) {
		const id = a.agent_id || a.id;
		if (!id) continue;
		const key = id.toLowerCase();
		const prev = seen.get(key);
		if (!prev) {
			seen.set(key, { ...a, agent_id: id });
		} else {
			const curLive = a.status === "running" || a.status === "idle";
			const prevLive = prev.status === "running" || prev.status === "idle";
			if ((curLive && !prevLive) || (curLive === prevLive && agentRecencyMs(a) > agentRecencyMs(prev))) {
				seen.set(key, { ...a, agent_id: id });
			}
		}
	}
	return Array.from(seen.values());
}

function getAllAgentsById(agentId) {
	const low = String(agentId || "").toLowerCase();
	return getUniqueAgents().find((a) => a.agent_id.toLowerCase() === low) || null;
}

function getBoardParticipantSet() {
	const set = new Set();
	for (const e of state.boardEntries) {
		if (e.sender) set.add(String(e.sender).toLowerCase());
		for (const m of e.mentions || []) {
			if (m && m !== "all") set.add(String(m).toLowerCase());
		}
	}
	return set;
}

// ── FLOATING HOVER MICRO-CARD ────────────────────────────────────────────────

let lastHoverAgentKey = "";

function showHoverCard(agent, pos) {
	const card = $("hoverCard");
	if (!card) return;
	if (!agent || !pos) {
		lastHoverAgentKey = "";
		card.classList.add("hidden");
		return;
	}

	const key = `${agent.agent_id}|${agent.status}|${agent.last_tool || ""}|${agent.turns}|${agent.tool_calls}|${agent.elapsed_ms}|${agent._focusFile || ""}`;
	if (key !== lastHoverAgentKey) {
		lastHoverAgentKey = key;
		card.textContent = "";

		const top = document.createElement("div");
		top.className = "hc-top";
		top.appendChild(createAvatarSvg(agent.agent_id, 26));
		const titles = document.createElement("div");
		titles.className = "hc-titles";
		const name = document.createElement("div");
		name.className = "hc-name";
		name.textContent = `@${agent.agent_id}`;
		const meta = document.createElement("div");
		meta.className = "hc-meta";
		meta.textContent = `${agent.status} · ${agent.role || "worker"} · ${agent.model || "auto"}`;
		titles.append(name, meta);
		top.appendChild(titles);
		card.appendChild(top);

		if (agent._focusFile) {
			const fp = document.createElement("div");
			fp.className = "hc-scope";
			fp.textContent = agent._focusFile;
			card.appendChild(fp);
		}

		if (agent.task_title && agent.task_title !== agent.agent_id) {
			const task = document.createElement("div");
			task.className = "hc-task";
			task.textContent = agent.task_title;
			card.appendChild(task);
		}

		const stats = document.createElement("div");
		stats.className = "hc-stats";
		const chips = [
			agent.last_tool && agent.status === "running" ? agent.last_tool : `${agent.turns || 0} turns`,
			`${agent.tool_calls || 0} tools`,
			fmtDur(agent.elapsed_ms),
			fmtCost(agent.cost_usd),
		];
		for (const c of chips) {
			const s = document.createElement("span");
			s.className = "hc-chip";
			s.textContent = c;
			stats.appendChild(s);
		}
		card.appendChild(stats);

		if (!agent._focusFile && Array.isArray(agent.allow_write) && agent.allow_write.length > 0) {
			const scope = document.createElement("div");
			scope.className = "hc-scope";
			scope.textContent = `Owns: ${agent.allow_write.slice(0, 2).join(", ")}${agent.allow_write.length > 2 ? ` +${agent.allow_write.length - 2}` : ""}`;
			card.appendChild(scope);
		}

		const hint = document.createElement("div");
		hint.className = "hc-hint";
		hint.textContent = "Click to inspect & steer";
		card.appendChild(hint);
	}

	const vw = window.innerWidth || 960;
	const vh = window.innerHeight || 640;
	const left = Math.min(vw - 300, Math.max(12, pos.x + 16));
	const topY = Math.min(vh - 190, Math.max(58, pos.y - 12));
	card.style.left = `${left}px`;
	card.style.top = `${topY}px`;
	card.classList.remove("hidden");
}

// ── DELTA-ONLY HEADER HUD ────────────────────────────────────────────────────

function renderHeaderHud() {
	const snap = state.snapshot;
	if (!snap) return;

	const boards = snap.boards || [];
	const metaTitle = (snap.meta?.title || "").trim();
	const isRawBoardName = Boolean(metaTitle && boards.some((b) => b.board_id === metaTitle));
	const firstCwd = getAllRuns()[0]?.cwd || "";
	const wsName = firstCwd ? String(firstCwd).replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "" : "";
	const displayTitle = (!isRawBoardName && metaTitle) || wsName || "Pi Swarm";

	const brand = $("brandLogo");
	if (brand && brand.childElementCount === 0) {
		brand.appendChild(createAvatarSvg("coordinator", 24));
	}

	const wsInfo = getAvailableWorkspaces();
	const wsList = wsInfo.list;
	if (state.selectedWorkspace && !wsList.some((w) => w.id === state.selectedWorkspace)) {
		state.selectedWorkspace = "";
	}
	const selectedWsObj = wsList.find((w) => w.id === state.selectedWorkspace);
	const singleWsLabel = wsList.length === 1 ? wsList[0].label : "";
	const baseTitle = selectedWsObj
		? selectedWsObj.label
		: (wsList.length >= 2 ? "All workspaces" : (singleWsLabel || displayTitle));
	const titleEl = $("swarmTitle");
	if (titleEl) {
		const switchable = wsList.length >= 2;
		titleEl.classList.toggle("is-switchable", switchable);
		setText(titleEl, switchable ? `${baseTitle} ▾` : baseTitle);
		titleEl.title = switchable ? "Switch workspace swarm" : "";
	}

	const goalEl = $("canvasGoalCaption");
	const goalText = (snap.meta?.goal || "").trim();
	if (goalEl) {
		setText(goalEl, goalText);
		goalEl.classList.toggle("hidden", !goalText);
	}

	const agents = getUniqueAgents();
	const active = agents.filter((a) => a.status === "running" || a.status === "idle").length;
	const done = agents.filter((a) => a.status === "done").length;
	const total = agents.length;
	const totalCost = getAllRuns().reduce((acc, a) => acc + (Number(a.cost_usd) || 0), 0);
	const maxSlots = snap.kpis?.max_concurrent || 12;

	const activeKey = `${active}/${maxSlots}`;
	if (activeKey !== state.hudActiveKey) {
		state.hudActiveKey = activeKey;
		const activeDial = $("dialActive");
		if (activeDial) {
			activeDial.textContent = "";
			activeDial.appendChild(createProgressRingSvg(active, maxSlots, 17));
			const span = document.createElement("span");
			span.textContent = activeKey;
			activeDial.appendChild(span);
			activeDial.classList.toggle("is-hot", active > 0);
		}
	}

	const doneKey = `${done}/${total}`;
	if (doneKey !== state.hudDoneKey) {
		state.hudDoneKey = doneKey;
		const doneDial = $("dialDone");
		if (doneDial) {
			doneDial.textContent = "";
			doneDial.appendChild(createProgressRingSvg(done, Math.max(1, total), 17));
			const span = document.createElement("span");
			span.textContent = doneKey;
			doneDial.appendChild(span);
		}
	}

	setText($("dialCost"), fmtCost(totalCost));

	const livePill = $("livePill");
	if (livePill) {
		livePill.classList.toggle("idle", active === 0);
		setText(livePill.querySelector(".live-text"), active > 0 ? "Live" : "Idle");
	}

	const mismatchPill = $("serverMismatchPill");
	if (mismatchPill) {
		const srvVer = typeof snap.server_version === "string" ? snap.server_version : "";
		const mismatch = Boolean(srvVer && srvVer !== APP_VERSION);
		mismatchPill.classList.toggle("hidden", !mismatch);
		if (mismatch) {
			setText(mismatchPill, `Server v${srvVer} · reload`);
			mismatchPill.title = `UI is v${APP_VERSION}, running MCP server is v${srvVer}. Restart pi-orchestrator_pi in MCP Servers when active workers finish to enable latest backend features.`;
		}
	}

	setText($("boardTabCount"), state.boardEntries.length > 0 ? String(state.boardEntries.length) : "");
}

// ── LENS 1: RETAINED-MODE SPATIAL CANVAS ─────────────────────────────────────

function syncCanvasLens() {
	if (!canvasEngine) return;
	const agents = getUniqueAgents();
	const entries = state.boardEntries;
	const maxIdx = Math.max(0, entries.length - 1);
	if (state.replayLive) state.replayIndex = maxIdx;
	state.replayIndex = Math.max(0, Math.min(maxIdx, state.replayIndex));

	const stepsUpToCursor = entries.length > 0 ? entries.slice(0, state.replayIndex + 1) : [];
	const activeStep = entries.length > 0 ? entries[state.replayIndex] : null;

	canvasEngine.sync({
		agents,
		boardParticipants: getBoardParticipantSet(),
		activeStep,
		stepsUpToCursor,
		layout: state.canvasLayout,
		hideInactive: state.replayMode ? false : state.hideInactive,
		expandAll: state.expandAll,
		replayMode: state.replayMode,
		selectedId: state.drawerAgentId,
	});

	updateCanvasControls(entries, activeStep);
	updateZoomLabel();
}

function updateZoomLabel() {
	if (!canvasEngine) return;
	setText($("zoomPct"), `${Math.round(canvasEngine.getScale() * 100)}%`);
}

function updateCanvasControls(entries, activeStep) {
	$("broadcastMode")?.classList.toggle("hidden", state.replayMode);
	$("replayBarMode")?.classList.toggle("hidden", !state.replayMode);

	setText($("replayEnterCount"), entries.length > 0 ? String(entries.length) : "");
	$("replayEnterBtn")?.classList.toggle("hidden", entries.length === 0);

	const slider = $("replaySlider");
	if (slider) {
		const maxStr = String(Math.max(0, entries.length - 1));
		if (slider.max !== maxStr) slider.max = maxStr;
		const valStr = String(state.replayIndex);
		if (slider.value !== valStr) slider.value = valStr;
		slider.disabled = entries.length <= 1;
	}
	const playBtn = $("replayPlay");
	if (playBtn) playBtn.dataset.playing = state.replayPlaying ? "1" : "0";
	$("replayLiveBtn")?.classList.toggle("active", state.replayLive);

	setText(
		$("replayStamp"),
		activeStep
			? `#${state.replayIndex + 1}/${entries.length} · ${fmtClock(activeStep.ts)} (${fmtDelta(entries[0]?.ts, activeStep.ts)})`
			: "No events",
	);

	// Delta-guarded Comms Ticker (hidden when swarm is calm/idle with History off)
	const hasLiveWorkers = getUniqueAgents().some((a) => a.status === "running" || a.status === "idle");
	const ticker = $("commsTicker");
	const showTicker = Boolean(activeStep && !state.replayMode && (hasLiveWorkers || !state.hideInactive));
	const nextTickerKey = !showTicker ? "hidden" : `${activeStep.id || state.replayIndex}|${activeStep.sender}|${activeStep.ts}`;
	if (ticker && nextTickerKey !== state.tickerKey) {
		state.tickerKey = nextTickerKey;
		if (nextTickerKey === "hidden") {
			ticker.classList.add("hidden");
		} else {
			ticker.classList.remove("hidden");
			ticker.textContent = "";
			ticker.appendChild(createAvatarSvg(activeStep.sender || "coordinator", 17, { bare: true }));
			const from = document.createElement("span");
			from.className = "ct-from";
			from.textContent = `@${activeStep.sender || "coordinator"}`;
			ticker.appendChild(from);
			if (activeStep.mentions?.length) {
				const arr = document.createElement("span");
				arr.className = "ct-arrow";
				arr.textContent = `→ ${activeStep.mentions.map((m) => `@${m}`).join(" ")}`;
				ticker.appendChild(arr);
			}
			const preview = document.createElement("span");
			preview.className = "ct-msg";
			const firstLine = String(activeStep.message || "").split(/\r?\n/).find((l) => l.trim()) || "";
			preview.textContent = firstLine.length > 84 ? `${firstLine.slice(0, 83)}…` : firstLine;
			ticker.appendChild(preview);
		}
	}

	// Delta-guarded Replay / Expanded Comms Detail Card (never wipes user text selection!)
	const card = $("replayStepCard");
	const showCard = Boolean(activeStep && (state.replayMode || state.tickerExpanded));
	const nextCardKey = showCard ? `${state.replayMode}|${state.replayIndex}|${activeStep.id || activeStep.ts}` : "hidden";
	if (card && nextCardKey !== state.replayCardKey) {
		state.replayCardKey = nextCardKey;
		card.classList.toggle("hidden", !showCard);
		if (showCard && activeStep) {
			card.textContent = "";
			const hdr = document.createElement("div");
			hdr.className = "rsc-head";
			const left = document.createElement("div");
			left.className = "rsc-who";
			left.appendChild(createAvatarSvg(activeStep.sender || "coordinator", 20));
			const sEl = document.createElement("span");
			sEl.className = "rsc-sender";
			sEl.textContent = `@${activeStep.sender || "coordinator"}`;
			left.appendChild(sEl);
			if (activeStep.mentions?.length) {
				const aEl = document.createElement("span");
				aEl.className = "ct-arrow";
				aEl.textContent = `→ ${activeStep.mentions.map((m) => `@${m}`).join(" ")}`;
				left.appendChild(aEl);
			}
			const right = document.createElement("div");
			right.className = "rsc-right";
			const tEl = document.createElement("span");
			tEl.className = "rsc-time";
			tEl.textContent = `#${state.replayIndex + 1} · ${fmtClock(activeStep.ts)}`;
			const openBoardBtn = document.createElement("button");
			openBoardBtn.type = "button";
			openBoardBtn.className = "rsc-link";
			openBoardBtn.textContent = "Board →";
			openBoardBtn.addEventListener("click", () => switchLens("board"));
			right.append(tEl, openBoardBtn);
			if (!state.replayMode) {
				const xBtn = document.createElement("button");
				xBtn.type = "button";
				xBtn.className = "rsc-x";
				xBtn.textContent = "×";
				xBtn.addEventListener("click", () => {
					state.tickerExpanded = false;
					updateCanvasControls(entries, activeStep);
				});
				right.appendChild(xBtn);
			}
			hdr.append(left, right);

			const md = document.createElement("div");
			md.className = "rsc-body";
			const cwd = getAllAgentsById(activeStep.sender)?.cwd || getUniqueAgents()[0]?.cwd || "";
			renderRichMarkdown(md, activeStep.message || "", (fp) => openFileInHost(fp, cwd));
			card.append(hdr, md);
		}
	}

	document.querySelectorAll(".layout-btn").forEach((b) => {
		b.classList.toggle("active", b.dataset.layout === state.canvasLayout);
	});
	$("optHideInactive")?.classList.toggle("active", !state.hideInactive);
	$("optExpandAll")?.classList.toggle("active", state.expandAll);
	$("mentionsArcCapsule")?.classList.toggle("hidden", state.canvasLayout !== "mentions");
}

// ── LENS 2: PERFETTO TIMELINE (FINGERPRINT-GUARDED + HOVER-SAFE) ─────────────

function renderTimelineLens(force = false) {
	const mount = $("timelineMount");
	if (!mount) return;
	if (!force && state.timelineHovering) return;

	document.querySelectorAll(".tl-range-btn").forEach((b) => {
		b.classList.toggle("active", b.dataset.tlrange === state.timelineRange);
	});
	document.querySelectorAll(".tl-zoom-btn").forEach((b) => {
		b.classList.toggle("active", Number(b.dataset.tlzoom) === state.timelineZoom);
	});

	const runs = getAllRuns();
	const key = JSON.stringify({
		r: state.timelineRange,
		z: state.timelineZoom,
		b: state.boardEntries.length,
		spans: runs.map((a) => [a.agent_id, a.status, a.turns, a.ended_at || Math.floor((a.elapsed_ms || 0) / 5000)]),
	});
	if (!force && key === state.timelineKey) return;
	state.timelineKey = key;

	renderTimelineView(mount, {
		allRuns: runs,
		boardEntries: state.boardEntries,
		timeRange: state.timelineRange,
		zoom: state.timelineZoom,
		onSelectAgent: (id) => openDrawer(id),
		onHoverAgent: (agent, pos) => showHoverCard(agent, pos),
	});
}

// ── LENS 3: TERRITORY TREEMAP (FINGERPRINT-GUARDED) ──────────────────────────

function renderTerritoryLens(force = false) {
	const mount = $("territoryMount");
	if (!mount) return;
	const agents = getUniqueAgents();
	document.querySelectorAll(".terr-mode-btn").forEach((b) => {
		b.classList.toggle("active", b.dataset.tmode === state.territoryMode);
	});
	document.querySelectorAll(".terr-metric-btn").forEach((b) => {
		b.classList.toggle("active", b.dataset.tmetric === state.territoryMetric);
	});

	const ownedSet = new Set();
	let activeWriters = 0;
	for (const a of agents) {
		if (Array.isArray(a.allow_write) && a.allow_write.length > 0) {
			if (a.status === "running" || a.status === "idle") activeWriters += 1;
			for (const p of a.allow_write) ownedSet.add(String(p).replace(/\\/g, "/").toLowerCase());
		}
	}
	$("terrMetricGroup")?.classList.toggle("hidden", state.territoryMode === "files" && ownedSet.size > 0);
	setText($("terrSummary"), `${ownedSet.size} owned files · ${activeWriters} live writer${activeWriters === 1 ? "" : "s"}`);

	const key = JSON.stringify({
		m: state.territoryMode,
		mt: state.territoryMetric,
		agents: agents.map((a) => [a.agent_id, a.status, a.turns, a.cost_usd, a.allow_write?.join(",")]),
	});
	if (!force && key === state.territoryKey) return;
	state.territoryKey = key;

	renderTerritoryView(mount, {
		agents,
		mode: state.territoryMode,
		metric: state.territoryMetric,
		onSelectAgent: (id, tab) => openDrawer(id, tab),
		onOpenFile: (path, cwd) => openFileInHost(path, cwd),
		onHoverAgent: (agent, pos) => showHoverCard(agent, pos),
	});
}

// ── LENS 4: APPEND-ONLY DELTA BOARD FEED (ZERO SELECTION / SCROLL LOSS!) ─────

function getBoardParticipantsList() {
	const participants = new Set(["coordinator"]);
	for (const a of getUniqueAgents()) participants.add(a.agent_id);
	for (const e of state.boardEntries) {
		if (e.sender) participants.add(e.sender);
		for (const m of e.mentions || []) if (m !== "all") participants.add(m);
	}
	return Array.from(participants);
}

function buildPostRowEl(e, globalIdx, agents) {
	const row = document.createElement("article");
	row.className = "post-row";
	const avBtn = document.createElement("button");
	avBtn.type = "button";
	avBtn.className = "post-av-btn";
	avBtn.appendChild(createAvatarSvg(e.sender || "coordinator", 26));
	avBtn.addEventListener("click", () => {
		if (e.sender && e.sender.toLowerCase() !== "coordinator") openDrawer(e.sender);
	});

	const body = document.createElement("div");
	body.className = "post-body";
	const head = document.createElement("div");
	head.className = "post-head";
	const who = document.createElement("div");
	who.className = "post-who";
	const senderSpan = document.createElement("span");
	senderSpan.className = "post-sender";
	senderSpan.textContent = `@${e.sender || "coordinator"}`;
	who.appendChild(senderSpan);
	if (e.kind && e.kind !== "message") {
		const kBadge = document.createElement("span");
		kBadge.className = `post-kind kind-${e.kind}`;
		kBadge.textContent = e.kind.toUpperCase();
		who.appendChild(kBadge);
	}
	if (e.mentions && e.mentions.length > 0) {
		const arrow = document.createElement("span");
		arrow.className = "post-arrow";
		arrow.textContent = `→ ${e.mentions.map((m) => `@${m}`).join(" ")}`;
		who.appendChild(arrow);
	}
	const meta = document.createElement("span");
	meta.className = "post-time";
	const seqNum = typeof e.seq === "number" && e.seq > 0 ? e.seq : globalIdx;
	meta.textContent = `#${seqNum} · ${fmtClock(e.ts)}`;
	head.append(who, meta);

	const content = document.createElement("div");
	content.className = "post-content";
	const cwdForSender = getAllAgentsById(e.sender)?.cwd || agents[0]?.cwd || "";
	renderRichMarkdown(content, e.message || "", (fp) => openFileInHost(fp, cwdForSender));

	body.append(head, content);
	row.append(avBtn, body);
	return row;
}

function renderBoardLens(forceRebuild = false) {
	const agents = getUniqueAgents();
	const entries = state.boardEntries;
	const pList = getBoardParticipantsList();

	setText($("boardFromBtn"), state.boardFrom ? `From ${state.boardFrom} ▾` : "From anyone ▾");
	setText($("boardToBtn"), state.boardTo ? `To ${state.boardTo} ▾` : "To anyone ▾");

	const counts = new Map();
	for (const e of entries) {
		const s = String(e.sender || "coordinator");
		counts.set(s, (counts.get(s) || 0) + 1);
	}
	const chipsKey = JSON.stringify([state.boardFrom, pList.map((n) => [n, counts.get(n) || 0])]);
	if (chipsKey !== state.boardChipsKey) {
		state.boardChipsKey = chipsKey;
		const chipsEl = $("boardChips");
		if (chipsEl) {
			chipsEl.textContent = "";
			for (const name of pList) {
				const c = counts.get(name) || 0;
				if (c === 0 && name !== "coordinator" && !agents.some((a) => a.agent_id === name && (a.status === "running" || a.status === "idle"))) {
					continue;
				}
				const btn = document.createElement("button");
				btn.type = "button";
				btn.className = `activity-chip ${state.boardFrom === name ? "active" : ""}`;
				btn.appendChild(createAvatarSvg(name, 14, { bare: true }));
				const nm = document.createElement("span");
				nm.textContent = name;
				const ct = document.createElement("span");
				ct.className = "chip-count";
				ct.textContent = String(c);
				btn.append(nm, ct);
				btn.addEventListener("click", () => {
					state.boardFrom = state.boardFrom === name ? "" : name;
					renderBoardLens(true);
				});
				chipsEl.appendChild(btn);
			}
		}
	}

	const filterKey = `${state.selectedBoardId}|${state.boardError}|${state.boardFrom}|${state.boardTo}|${state.boardSearch.trim().toLowerCase()}`;
	const feed = $("boardFeed");
	if (feed) {
		const q = state.boardSearch.trim().toLowerCase();
		const matchesFilter = (e) => {
			if (state.boardFrom && String(e.sender || "").toLowerCase() !== state.boardFrom.toLowerCase()) return false;
			if (state.boardTo) {
				const tgt = state.boardTo.toLowerCase();
				const ms = (e.mentions || []).map((m) => m.toLowerCase());
				if (!ms.includes(tgt) && !ms.includes("all")) return false;
			}
			if (q && !`${e.sender} ${(e.mentions || []).join(" ")} ${e.message}`.toLowerCase().includes(q)) return false;
			return true;
		};

		const mustRebuild = forceRebuild || filterKey !== state.boardFilterKey || entries.length < state.boardRenderedCount;
		if (mustRebuild) {
			state.boardFilterKey = filterKey;
			state.boardRenderedCount = entries.length;
			feed.textContent = "";
			if (state.boardError) {
				const errBox = document.createElement("div");
				errBox.className = "d-err-box";
				errBox.textContent = `Board poll error: ${state.boardError}`;
				feed.appendChild(errBox);
			}
			const filtered = entries.filter(matchesFilter);
			if (filtered.length === 0) {
				if (!state.boardError) {
					const empty = document.createElement("div");
					empty.className = "empty-lens";
					empty.textContent = state.selectedBoardId ? "No board messages match the current filters." : "No active swarm board yet.";
					feed.appendChild(empty);
				}
			} else {
				for (const e of filtered) {
					feed.appendChild(buildPostRowEl(e, entries.indexOf(e) + 1, agents));
				}
				if (state.boardFollow) feed.scrollTop = feed.scrollHeight;
			}
		} else if (entries.length > state.boardRenderedCount) {
			// Append ONLY newly arrived entries — zero wipe, zero scroll jump, zero selection loss!
			const emptyEl = feed.querySelector(".empty-lens");
			let added = 0;
			for (let i = state.boardRenderedCount; i < entries.length; i++) {
				const e = entries[i];
				if (!matchesFilter(e)) continue;
				if (emptyEl) emptyEl.remove();
				feed.appendChild(buildPostRowEl(e, i + 1, agents));
				added += 1;
			}
			state.boardRenderedCount = entries.length;
			if (added > 0 && state.boardFollow) feed.scrollTop = feed.scrollHeight;
		}
	}
}

// ── DELTA-GUARDED SLIDE-OVER INSPECTOR DRAWER ────────────────────────────────

async function openDrawer(agentId, preferredTab = "") {
	if (!agentId || agentId.toLowerCase() === "coordinator") return;
	showHoverCard(null, null);
	closeGlassMenu();
	const known = getAllAgentsById(agentId);
	const isLive = known && (known.status === "running" || known.status === "idle");
	const smartTab = preferredTab || (isLive ? "timeline" : "result");

	state.drawerAgentId = agentId;
	state.drawerRunId = known?.run_id || "";
	state.drawerTab = smartTab;
	state.detail = null;
	state.eventsOffset = 0;
	state.eventsList = [];
	state.streamTail = "";
	state.resultText = "";
	state.drawerHeaderKey = "";
	state.drawerBodyKey = "";
	state.drawerFooterKey = "";

	const bd = $("drawerBackdrop");
	bd?.classList.remove("hidden");
	requestAnimationFrame(() => bd?.classList.add("open"));

	renderDrawer(true);
	if (state.lens === "canvas") syncCanvasLens();
	await refreshDrawerDetail(smartTab === "diff");
}

function closeDrawer() {
	state.drawerAgentId = "";
	state.drawerRunId = "";
	const bd = $("drawerBackdrop");
	bd?.classList.remove("open");
	setTimeout(() => {
		if (!state.drawerAgentId) bd?.classList.add("hidden");
	}, 160);
	if (state.lens === "canvas") syncCanvasLens();
}

async function refreshDrawerDetail(includeDiff = false) {
	if (!state.drawerAgentId) return;
	const reqAgent = state.drawerAgentId;
	const reqRun = state.drawerRunId;
	try {
		const res = await app.callServerTool({
			name: "pi_ui_worker_detail",
			arguments: {
				agent_id: reqAgent,
				run_id: reqRun || undefined,
				events_offset: state.eventsOffset,
				include_diff: includeDiff || state.drawerTab === "diff",
			},
		});
		if (state.drawerAgentId !== reqAgent || state.drawerRunId !== reqRun) return;
		const sc = res?.structuredContent;
		if (!sc || sc.error) return;
		state.detail = sc;
		if (Array.isArray(sc.events) && sc.events.length > 0) {
			state.eventsList.push(...sc.events);
			if (state.eventsList.length > 500) state.eventsList = state.eventsList.slice(-500);
		}
		if (typeof sc.next_events_offset === "number") state.eventsOffset = sc.next_events_offset;
		if (typeof sc.stream_tail === "string" && sc.stream_tail.length > 0) {
			state.streamTail = (state.streamTail + sc.stream_tail).slice(-16384);
		}
		if (typeof sc.result === "string" && sc.result.length > 0) {
			if (!sc.partial_result || sc.result.length >= state.resultText.length) {
				state.resultText = sc.result;
			}
		}
		renderDrawer(false);
	} catch {
		/* retry on next poll */
	}
}

function renderDrawer(force = false) {
	const d = state.detail;
	const a = d?.agent || getAllAgentsById(state.drawerAgentId);
	if (!a) return;

	// Delta-guarded Drawer Header
	const hKey = `${a.agent_id}|${a.status}|${a.turns}|${a.tool_calls}|${a.cost_usd}|${Math.floor((a.elapsed_ms || 0) / 1000)}`;
	if (force || hKey !== state.drawerHeaderKey) {
		state.drawerHeaderKey = hKey;
		const header = $("drawerHeaderInfo");
		if (header) {
			header.textContent = "";
			header.appendChild(createAvatarSvg(a.agent_id, 30));
			const meta = document.createElement("div");
			meta.className = "dh-meta";
			const top = document.createElement("div");
			top.className = "dh-name";
			top.textContent = `@${a.agent_id}`;
			const badge = document.createElement("span");
			badge.className = `status-pill st-${a.status || "stopped"}`;
			badge.textContent = a.status || "stopped";
			top.appendChild(badge);
			const sub = document.createElement("div");
			sub.className = "dh-sub";
			sub.textContent = `${a.model || "auto"} · ${a.turns || 0}t · ${a.tool_calls || 0} tools · ${fmtCost(a.cost_usd)} · ${fmtDur(a.elapsed_ms)}`;
			meta.append(top, sub);
			header.appendChild(meta);
		}
	}

	document.querySelectorAll(".drawer-tab").forEach((b) => {
		b.classList.toggle("active", b.dataset.dtab === state.drawerTab);
	});

	// Delta-guarded Drawer Body (preserves scroll & text selection when content hasn't changed!)
	const bodyKey = JSON.stringify({
		id: a.agent_id,
		tab: state.drawerTab,
		st: a.status,
		err: a.error || "",
		evN: state.eventsList.length,
		tailLen: state.streamTail.length,
		resLen: state.resultText.length,
		f: state.timelineFilter,
		q: state.timelineSearch,
		diffLen: d?.git?.diff_patch?.length || d?.git?.diff_stat?.length || 0,
		artN: d?.artifacts?.length || 0,
		stderrLen: d?.stderr_tail?.length || 0,
	});

	const body = $("drawerBody");
	if (body && (force || bodyKey !== state.drawerBodyKey)) {
		const savedScrollTop = body.scrollTop;
		const wasAtBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
		state.drawerBodyKey = bodyKey;
		body.textContent = "";

		if (state.drawerTab === "timeline") {
			const bar = document.createElement("div");
			bar.className = "d-toolbar";
			for (const f of ["all", "tools", "output", "errors"]) {
				const b = document.createElement("button");
				b.type = "button";
				b.className = `mini-pill ${state.timelineFilter === f ? "active" : ""}`;
				b.textContent = f[0].toUpperCase() + f.slice(1);
				b.addEventListener("click", () => {
					state.timelineFilter = f;
					renderDrawer(true);
				});
				bar.appendChild(b);
			}
			const inp = document.createElement("input");
			inp.type = "search";
			inp.className = "mini-search";
			inp.placeholder = "Filter events…";
			inp.value = state.timelineSearch;
			inp.addEventListener("input", () => {
				state.timelineSearch = inp.value;
				renderDrawer(true);
			});
			bar.appendChild(inp);
			body.appendChild(bar);

			const list = document.createElement("div");
			list.className = "d-timeline";
			const q = state.timelineSearch.trim().toLowerCase();
			const filtered = state.eventsList.filter((ev) => {
				if (state.timelineFilter === "tools" && ev.kind !== "tool_start" && ev.kind !== "tool_end") return false;
				if (state.timelineFilter === "output" && ev.kind !== "assistant" && ev.kind !== "thinking") return false;
				if (state.timelineFilter === "errors" && ev.kind !== "error") return false;
				if (q && !`${ev.summary} ${ev.detail || ""}`.toLowerCase().includes(q)) return false;
				return true;
			});

			if (filtered.length === 0 && !state.streamTail) {
				const empty = document.createElement("div");
				empty.className = "d-empty";
				empty.textContent = a.status === "running"
					? `Streaming live… (${d?.stream_chars || a.stream_chars || 0} chars)`
					: "No events recorded for this run.";
				list.appendChild(empty);
			} else {
				for (const ev of filtered.slice(-120)) {
					const row = document.createElement("div");
					row.className = `ev-row ev-${ev.kind}`;
					const sum = document.createElement("div");
					sum.className = "ev-sum";
					sum.textContent = ev.summary || ev.kind;
					row.appendChild(sum);
					if (ev.detail) {
						const det = document.createElement("pre");
						det.className = "ev-det";
						det.textContent = ev.detail.slice(0, 1200);
						row.appendChild(det);
					}
					list.appendChild(row);
				}
			}

			if (state.streamTail) {
				const live = document.createElement("div");
				live.className = "ev-row ev-stream";
				const hdr = document.createElement("div");
				hdr.className = "ev-sum";
				hdr.textContent = a.status === "running" ? "Live stream" : "Recovered stream tail";
				const pre = document.createElement("pre");
				pre.className = "ev-det";
				pre.textContent = state.streamTail.slice(-4000);
				live.append(hdr, pre);
				list.appendChild(live);
			}
			body.appendChild(list);
			body.scrollTop = wasAtBottom ? body.scrollHeight : savedScrollTop;
		} else if (state.drawerTab === "result") {
			const actions = document.createElement("div");
			actions.className = "d-toolbar";
			const mkBtn = (label, fn) => {
				const b = document.createElement("button");
				b.type = "button";
				b.className = "action-btn";
				b.textContent = label;
				b.addEventListener("click", fn);
				return b;
			};
			actions.appendChild(
				mkBtn("Copy", async () => {
					try {
						await navigator.clipboard.writeText(state.resultText || "");
						showToast("Copied result");
					} catch {
						showToast("Copy unavailable", true);
					}
				}),
			);
			if (state.caps.updateModelContext) {
				actions.appendChild(
					mkBtn("Attach to prompt", async () => {
						await app.updateModelContext({
							content: [
								{
									type: "text",
									text: `Worker ${a.agent_id} (${a.status}):\n${state.resultText || ""}`,
									_meta: { "com.google.antigravity/ui": { label: `Pi: ${a.agent_id}` } },
								},
							],
						});
						showToast(`Attached ${a.agent_id}`);
					}),
				);
			}
			if (state.caps.message) {
				actions.appendChild(
					mkBtn("Send to chat", async () => {
						await app.sendMessage({
							role: "user",
							content: [{ type: "text", text: `Review Pi worker ${a.agent_id} (${a.status}):\n${(state.resultText || "").slice(0, 3000)}` }],
						});
						showToast("Sent to chat");
					}),
				);
			}
			body.appendChild(actions);

			if (a.error) {
				const err = document.createElement("div");
				err.className = "d-err-box";
				err.textContent = a.error;
				body.appendChild(err);
			}
			const resWrap = document.createElement("div");
			resWrap.className = "d-result-md";
			if (state.resultText) {
				renderRichMarkdown(resWrap, state.resultText, (fp) => openFileInHost(fp, a.cwd));
			} else {
				resWrap.className = "d-empty";
				resWrap.textContent = "No result text yet.";
			}
			body.appendChild(resWrap);
			body.scrollTop = savedScrollTop;
		} else if (state.drawerTab === "diff") {
			const git = d?.git;
			if (!git) {
				const empty = document.createElement("div");
				empty.className = "d-empty";
				empty.textContent = "No scoped git diff (read-only explorer, 0-turn error, or clean scope).";
				body.appendChild(empty);
			} else {
				if (git.files_changed?.length) {
					const filesRow = document.createElement("div");
					filesRow.className = "d-files-row";
					for (const fp of git.files_changed) {
						const b = document.createElement("button");
						b.type = "button";
						b.className = "md-code clickable";
						b.textContent = fp;
						b.addEventListener("click", () => openFileInHost(fp, a.worktree || a.cwd));
						filesRow.appendChild(b);
					}
					body.appendChild(filesRow);
				}
				const pre = document.createElement("pre");
				pre.className = "d-diff-pre";
				pre.textContent = git.diff_patch || git.diff_stat || "No diff patch.";
				body.appendChild(pre);
			}
			body.scrollTop = savedScrollTop;
		} else if (state.drawerTab === "artifacts") {
			const arts = d?.artifacts || [];
			if (arts.length === 0) {
				const empty = document.createElement("div");
				empty.className = "d-empty";
				empty.textContent = "No PNG/JPEG/WebP artifacts referenced by this worker.";
				body.appendChild(empty);
			} else {
				const grid = document.createElement("div");
				grid.className = "d-art-grid";
				for (const art of arts) {
					const fig = document.createElement("figure");
					fig.className = "d-art-card";
					const img = document.createElement("img");
					img.src = art.dataUrl;
					img.alt = art.path;
					const cap = document.createElement("figcaption");
					cap.textContent = art.path;
					fig.append(img, cap);
					grid.appendChild(fig);
				}
				body.appendChild(grid);
			}
		} else if (state.drawerTab === "guardrails") {
			const kv = document.createElement("div");
			kv.className = "d-kv";
			const rows = [
				["Role / Mode", `${a.role || "worker"} · ${a.mode || "oneshot"}`],
				["Model", a.model || "auto"],
				["CWD", a.cwd || "—"],
				["Worktree", a.worktree || "shared tree"],
				["Allow write", a.allow_write?.length ? a.allow_write.join(", ") : "(read-only / none)"],
				["Deny cmds", a.deny_commands?.length ? a.deny_commands.join(", ") : "(none)"],
				["Session", a.session_file || "—"],
			];
			for (const [k, v] of rows) {
				const r = document.createElement("div");
				r.className = "d-kv-row";
				const kl = document.createElement("span");
				kl.className = "d-kv-k";
				kl.textContent = k;
				const vl = document.createElement("code");
				vl.className = "d-kv-v";
				vl.textContent = v;
				r.append(kl, vl);
				kv.appendChild(r);
			}
			body.appendChild(kv);

			const ctrl = document.createElement("div");
			ctrl.className = "d-toolbar";
			if (a.status === "running" || a.status === "idle") {
				const cl = document.createElement("button");
				cl.type = "button";
				cl.className = "action-btn";
				cl.textContent = "Graceful stop";
				cl.addEventListener("click", () => runUiAction({ action: "close", agent_id: a.agent_id }));
				ctrl.appendChild(cl);
				const ab = document.createElement("button");
				ab.type = "button";
				ab.className = "action-btn danger";
				ab.textContent = "Abort worker";
				ab.addEventListener("click", () => runUiAction({ action: "abort", agent_id: a.agent_id }));
				ctrl.appendChild(ab);
			}
			if (ctrl.childElementCount > 0) body.appendChild(ctrl);

			if (d?.stderr_tail) {
				const pre = document.createElement("pre");
				pre.className = "d-diff-pre";
				pre.textContent = d.stderr_tail;
				body.appendChild(pre);
			}
		}
	}

	// Delta-guarded Drawer Footer (unified smart send_input / board_post / warm resume)
	const isLive = a.status === "running" || a.status === "idle";
	const footerKey = `${a.agent_id}|${isLive ? "live" : (a.session_file ? "resume" : "none")}|${a.mode || ""}`;
	const footer = $("drawerFooter");
	if (footer && (force || footerKey !== state.drawerFooterKey)) {
		state.drawerFooterKey = footerKey;
		footer.textContent = "";
		if (isLive || a.session_file) {
			footer.classList.remove("hidden");
			const inp = document.createElement("input");
			inp.type = "text";
			inp.className = "d-input";
			inp.placeholder = isLive
				? (a.mode === "rpc" ? `Steer @${a.agent_id} live…` : `Message @${a.agent_id} (pushed at next turn)…`)
				: `Message @${a.agent_id} (wakes cached session)…`;
			const send = async () => {
				const txt = inp.value.trim();
				if (!txt) return;
				let ok = false;
				if (isLive) {
					ok = a.mode === "rpc"
						? await runUiAction({ action: "send_input", agent_id: a.agent_id, message: txt, behavior: "steer" })
						: await runUiAction({ action: "board_post", board_id: a.board_id || state.selectedBoardId || "default", sender: "coordinator", message: `@${a.agent_id} ${txt}` });
				} else {
					ok = await runUiAction({ action: "resume", agent_id: a.agent_id, instruction: txt });
				}
				if (ok) inp.value = "";
			};
			inp.addEventListener("keydown", (ev) => {
				if (ev.key === "Enter") {
					ev.preventDefault();
					void send();
				}
			});
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = "action-btn primary";
			btn.textContent = isLive ? (a.mode === "rpc" ? "Steer" : "Send") : "Wake";
			btn.addEventListener("click", send);
			footer.append(inp, btn);
		} else {
			footer.classList.add("hidden");
		}
	}
}

// ── REPLAY & EXPORT ──────────────────────────────────────────────────────────

function stopReplay() {
	state.replayPlaying = false;
	if (state.replayTimer) {
		clearTimeout(state.replayTimer);
		state.replayTimer = null;
	}
	updateCanvasControls(state.boardEntries, state.boardEntries[state.replayIndex] || null);
}

function scheduleReplayTick() {
	if (!state.replayPlaying) return;
	const entries = state.boardEntries;
	if (state.replayIndex >= entries.length - 1) {
		state.replayLive = true;
		stopReplay();
		syncCanvasLens();
		return;
	}
	const delay = Math.max(240, Math.round(950 / (state.replaySpeed || 1)));
	state.replayTimer = setTimeout(() => {
		state.replayIndex = Math.min(entries.length - 1, state.replayIndex + 1);
		syncCanvasLens();
		scheduleReplayTick();
	}, delay);
}

function exportCanvasSvg() {
	const svg = canvasEngine?.getActiveSvg();
	if (!svg) return showToast("Nothing to export", true);
	const raw = new XMLSerializer().serializeToString(svg);
	const blob = new Blob([raw], { type: "image/svg+xml;charset=utf-8" });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = `pi-swarm-${state.canvasLayout}.svg`;
	a.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
	showToast(`Exported pi-swarm-${state.canvasLayout}.svg`);
}

// ── SERVER POLLING & ACTIONS ─────────────────────────────────────────────────

async function runUiAction(args) {
	try {
		const res = await app.callServerTool({ name: "pi_ui_action", arguments: args });
		if (res?.isError) {
			const msg = res.structuredContent?.error || res.content?.[0]?.text || "Action failed";
			showToast(msg, true);
			return false;
		}
		const woken = res?.structuredContent?.auto_woken;
		if (Array.isArray(woken) && woken.length > 0) {
			showToast(`✓ Posted · woke ${woken.map((w) => `@${w.agent_id}`).join(", ")}`);
		} else {
			showToast(`✓ ${args.action}`);
		}
		await pollSnapshot();
		await pollBoard();
		if (state.drawerAgentId) await refreshDrawerDetail(state.drawerTab === "diff");
		return true;
	} catch (err) {
		showToast(err?.message || "Action failed", true);
		return false;
	}
}

function applySnapshot(snap) {
	if (!snap) return;
	state.snapshot = snap;
	const boards = snap.boards || [];
	const targetBoard = snap.focus_board_id || snap.active_board_id || (boards[0] ? boards[0].board_id : "");
	if (targetBoard && targetBoard !== state.selectedBoardId) {
		state.selectedBoardId = targetBoard;
		state.boardOffset = 0;
		state.boardEntries = [];
		state.boardError = "";
		state.boardRenderedCount = 0;
		void pollBoard();
	}
	if (snap.focus_agent_id && !state.drawerAgentId) {
		void openDrawer(snap.focus_agent_id);
	}
	renderAll(false);
}

async function pollSnapshot() {
	try {
		const res = await app.callServerTool({ name: "pi_ui_snapshot", arguments: { include_disk_runs: true } });
		if (res?.structuredContent) applySnapshot(res.structuredContent);
	} catch {
		/* silent retry */
	}
}

function getSafeUiBoardLimit() {
	// Stay compatible with older live MCP servers (< 1.10.0) that cap pi_ui_board_tail at 100.
	const sv = state.snapshot?.server_version || "";
	const parts = sv.split(".").map((n) => Number(n));
	if (parts.length >= 2 && (parts[0] > 1 || (parts[0] === 1 && parts[1] >= 10))) return 200;
	return 100;
}

async function pollBoard() {
	const reqBoard = state.selectedBoardId;
	if (!reqBoard) return;
	try {
		const res = await app.callServerTool({
			name: "pi_ui_board_tail",
			arguments: { board_id: reqBoard, since_offset: state.boardOffset, limit: getSafeUiBoardLimit() },
		});
		if (state.selectedBoardId !== reqBoard) return;
		if (res?.isError) {
			const errMsg = res.structuredContent?.error || res.content?.[0]?.text || "pi_ui_board_tail returned an error";
			if (state.boardError !== errMsg) {
				state.boardError = errMsg;
				if (state.lens === "board") renderBoardLens(true);
			}
			return;
		}
		const sc = res?.structuredContent;
		if (!sc) return;
		let hadNew = false;
		if (state.boardError) {
			state.boardError = "";
			hadNew = true;
		}
		if (Array.isArray(sc.entries) && sc.entries.length > 0) {
			state.boardEntries.push(...sc.entries);
			if (state.boardEntries.length > 500) state.boardEntries = state.boardEntries.slice(-500);
			if (state.replayLive) state.replayIndex = Math.max(0, state.boardEntries.length - 1);
			hadNew = true;
		}
		if (typeof sc.next_offset === "number") state.boardOffset = sc.next_offset;
		if (hadNew) {
			renderHeaderHud();
			if (state.lens === "canvas") syncCanvasLens();
			if (state.lens === "timeline") renderTimelineLens(false);
			if (state.lens === "board") renderBoardLens(false);
		}
	} catch (err) {
		const errMsg = err?.message || "Failed to poll board";
		if (state.boardError !== errMsg) {
			state.boardError = errMsg;
			if (state.lens === "board") renderBoardLens(true);
		}
	}
}

function switchLens(lens) {
	state.lens = lens;
	showHoverCard(null, null);
	closeGlassMenu();
	document.querySelectorAll(".lens-btn").forEach((b) => {
		b.classList.toggle("active", b.dataset.lens === lens);
	});
	$("viewCanvas")?.classList.toggle("hidden", lens !== "canvas");
	$("viewTimeline")?.classList.toggle("hidden", lens !== "timeline");
	$("viewTerritory")?.classList.toggle("hidden", lens !== "territory");
	$("viewBoard")?.classList.toggle("hidden", lens !== "board");
	renderAll(true);
}

function renderAll(force = false) {
	renderHeaderHud();
	if (state.lens === "canvas") syncCanvasLens();
	if (state.lens === "timeline") renderTimelineLens(force);
	if (state.lens === "territory") renderTerritoryLens(force);
	if (state.lens === "board") renderBoardLens(force);
}

function scheduleNextPoll() {
	if (state.pollTimer) clearTimeout(state.pollTimer);
	const hasActive = getUniqueAgents().some((a) => a.status === "running" || a.status === "idle");
	const interval = hasActive ? 1600 : 4000;
	state.pollTimer = setTimeout(async () => {
		await pollSnapshot();
		await pollBoard();
		if (state.drawerAgentId) await refreshDrawerDetail(false);
		scheduleNextPoll();
	}, interval);
}

// ── EVENT WIRING ─────────────────────────────────────────────────────────────

function wireEvents() {
	// Instantiate persistent retained-mode SpatialCanvasEngine ONCE!
	const mount = $("canvasMount");
	if (mount) {
		canvasEngine = new SpatialCanvasEngine(mount, {
			onSelectAgent: (id, tab) => openDrawer(id, tab),
			onHoverAgent: (agent, pos) => showHoverCard(agent, pos),
			onZoomChange: () => updateZoomLabel(),
		});
	}

	// Track hover on Timeline so polls never interrupt playhead scrubbing
	const tlMount = $("timelineMount");
	tlMount?.addEventListener("pointerenter", () => { state.timelineHovering = true; });
	tlMount?.addEventListener("pointerleave", () => { state.timelineHovering = false; });

	// Workspace switcher in header (only active when 2+ workspaces exist)
	$("swarmTitle")?.addEventListener("click", (ev) => {
		const { list } = getAvailableWorkspaces();
		if (list.length < 2) return;
		ev.stopPropagation();
		const items = [
			{ value: "", label: "All workspaces", meta: `${list.reduce((s, w) => s + w.count, 0)} runs`, active: !state.selectedWorkspace },
			...list.map((w) => ({
				value: w.id,
				label: w.label,
				meta: w.active > 0 ? `${w.active} live` : `${w.count} runs`,
				dot: w.active > 0 ? "green" : "zinc",
				active: state.selectedWorkspace === w.id,
			})),
		];
		openGlassMenu($("swarmTitle"), items, (v) => {
			state.selectedWorkspace = v;
			renderAll(true);
			canvasEngine?.fitToContent();
		}, { header: "Workspaces" });
	});

	// Lens switcher
	document.querySelectorAll(".lens-btn").forEach((btn) => {
		btn.addEventListener("click", () => switchLens(btn.dataset.lens));
	});

	// Top comms ticker expands floating glass preview card
	$("commsTicker")?.addEventListener("click", () => {
		state.tickerExpanded = !state.tickerExpanded;
		updateCanvasControls(state.boardEntries, state.boardEntries[state.replayIndex] || null);
	});

	// Canvas layout & zoom
	document.querySelectorAll(".layout-btn").forEach((btn) => {
		btn.addEventListener("click", () => {
			state.canvasLayout = btn.dataset.layout;
			syncCanvasLens();
		});
	});
	$("optHideInactive")?.addEventListener("click", () => {
		state.hideInactive = !state.hideInactive;
		syncCanvasLens();
		canvasEngine?.fitToContent();
	});
	$("optExpandAll")?.addEventListener("click", () => {
		state.expandAll = !state.expandAll;
		syncCanvasLens();
	});
	$("zoomIn")?.addEventListener("click", () => canvasEngine?.zoomBy(1.18));
	$("zoomOut")?.addEventListener("click", () => canvasEngine?.zoomBy(0.85));
	$("zoomFit")?.addEventListener("click", () => canvasEngine?.fitToContent());
	$("exportSvgBtn")?.addEventListener("click", exportCanvasSvg);

	// Morphing Center Capsule: Broadcast <-> Time-Travel Replay
	$("replayEnterBtn")?.addEventListener("click", () => {
		state.replayMode = true;
		state.tickerExpanded = false;
		updateCanvasControls(state.boardEntries, state.boardEntries[state.replayIndex] || null);
	});
	$("replayExitBtn")?.addEventListener("click", () => {
		stopReplay();
		state.replayMode = false;
		state.replayLive = true;
		state.replayIndex = Math.max(0, state.boardEntries.length - 1);
		syncCanvasLens();
	});
	$("replayFirst")?.addEventListener("click", () => {
		stopReplay();
		state.replayLive = false;
		state.replayIndex = 0;
		syncCanvasLens();
	});
	$("replayPrev")?.addEventListener("click", () => {
		stopReplay();
		state.replayLive = false;
		state.replayIndex = Math.max(0, state.replayIndex - 1);
		syncCanvasLens();
	});
	$("replayNext")?.addEventListener("click", () => {
		stopReplay();
		state.replayIndex = Math.min(Math.max(0, state.boardEntries.length - 1), state.replayIndex + 1);
		state.replayLive = state.replayIndex >= state.boardEntries.length - 1;
		syncCanvasLens();
	});
	$("replayPlay")?.addEventListener("click", () => {
		if (state.replayPlaying) {
			stopReplay();
		} else {
			if (state.replayIndex >= state.boardEntries.length - 1) state.replayIndex = 0;
			state.replayLive = false;
			state.replayPlaying = true;
			syncCanvasLens();
			scheduleReplayTick();
		}
	});
	$("replaySlider")?.addEventListener("input", (ev) => {
		stopReplay();
		state.replayIndex = Number(ev.target.value) || 0;
		state.replayLive = state.replayIndex >= state.boardEntries.length - 1;
		syncCanvasLens();
	});
	$("replayLiveBtn")?.addEventListener("click", () => {
		stopReplay();
		state.replayLive = true;
		state.replayIndex = Math.max(0, state.boardEntries.length - 1);
		syncCanvasLens();
	});

	// Quick Broadcast input on Canvas
	const sendQuickSteer = async () => {
		const inp = $("quickSteerInput");
		const msg = inp?.value.trim();
		if (!msg) return;
		const boardId = state.selectedBoardId || "default";
		const ok = await runUiAction({ action: "board_post", board_id: boardId, sender: "coordinator", message: msg });
		if (ok) inp.value = "";
	};
	$("quickSteerSend")?.addEventListener("click", sendQuickSteer);
	$("quickSteerInput")?.addEventListener("keydown", (ev) => {
		if (ev.key === "Enter") {
			ev.preventDefault();
			void sendQuickSteer();
		}
	});

	// Timeline controls
	document.querySelectorAll(".tl-range-btn").forEach((btn) => {
		btn.addEventListener("click", () => {
			state.timelineRange = btn.dataset.tlrange;
			renderTimelineLens(true);
		});
	});
	document.querySelectorAll(".tl-zoom-btn").forEach((btn) => {
		btn.addEventListener("click", () => {
			state.timelineZoom = Number(btn.dataset.tlzoom) || 1;
			renderTimelineLens(true);
		});
	});

	// Territory controls
	document.querySelectorAll(".terr-mode-btn").forEach((btn) => {
		btn.addEventListener("click", () => {
			state.territoryMode = btn.dataset.tmode;
			renderTerritoryLens(true);
		});
	});
	document.querySelectorAll(".terr-metric-btn").forEach((btn) => {
		btn.addEventListener("click", () => {
			state.territoryMetric = btn.dataset.tmetric;
			renderTerritoryLens(true);
		});
	});

	// Board filters
	$("boardSearch")?.addEventListener("input", (ev) => {
		state.boardSearch = ev.target.value;
		renderBoardLens(true);
	});
	$("boardFilterToggle")?.addEventListener("click", () => {
		state.boardFiltersOpen = !state.boardFiltersOpen;
		$("boardFiltersRow")?.classList.toggle("hidden", !state.boardFiltersOpen);
		$("boardFilterToggle")?.classList.toggle("active", state.boardFiltersOpen);
	});
	$("boardFromBtn")?.addEventListener("click", (ev) => {
		ev.stopPropagation();
		const items = [
			{ value: "", label: "From anyone", active: !state.boardFrom },
			...getBoardParticipantsList().map((p) => ({ value: p, label: p, avatarId: p, active: state.boardFrom === p })),
		];
		openGlassMenu($("boardFromBtn"), items, (v) => {
			state.boardFrom = v;
			renderBoardLens(true);
		});
	});
	$("boardToBtn")?.addEventListener("click", (ev) => {
		ev.stopPropagation();
		const items = [
			{ value: "", label: "To anyone", active: !state.boardTo },
			...getBoardParticipantsList().map((p) => ({ value: p, label: p, avatarId: p, active: state.boardTo === p })),
		];
		openGlassMenu($("boardToBtn"), items, (v) => {
			state.boardTo = v;
			renderBoardLens(true);
		});
	});
	$("boardFollow")?.addEventListener("change", (ev) => {
		state.boardFollow = ev.target.checked;
	});

	const sendBoardComposer = async () => {
		const inp = $("composerInput");
		const msg = inp?.value.trim();
		if (!msg) return;
		const boardId = state.selectedBoardId || "default";
		const ok = await runUiAction({ action: "board_post", board_id: boardId, sender: "coordinator", message: msg });
		if (ok) inp.value = "";
	};
	$("composerSend")?.addEventListener("click", sendBoardComposer);
	$("composerInput")?.addEventListener("keydown", (ev) => {
		if (ev.key === "Enter" && !ev.shiftKey) {
			ev.preventDefault();
			void sendBoardComposer();
		}
	});

	// Drawer controls
	$("drawerClose")?.addEventListener("click", closeDrawer);
	$("drawerBackdrop")?.addEventListener("click", (ev) => {
		if (ev.target === $("drawerBackdrop")) closeDrawer();
	});
	document.querySelectorAll(".drawer-tab").forEach((btn) => {
		btn.addEventListener("click", () => {
			state.drawerTab = btn.dataset.dtab;
			renderDrawer(true);
			if (state.drawerTab === "diff") void refreshDrawerDetail(true);
		});
	});

	// Keyboard ergonomics
	window.addEventListener("keydown", (ev) => {
		const tag = ev.target?.tagName;
		const typing = tag === "INPUT" || tag === "TEXTAREA";
		if (ev.key === "Escape") {
			closeGlassMenu();
			if (state.drawerAgentId) closeDrawer();
			else if (state.tickerExpanded) {
				state.tickerExpanded = false;
				updateCanvasControls(state.boardEntries, state.boardEntries[state.replayIndex] || null);
			} else if (state.replayMode) {
				$("replayExitBtn")?.click();
			}
			return;
		}
		if (typing) return;
		if (ev.key === "1") switchLens("canvas");
		else if (ev.key === "2") switchLens("timeline");
		else if (ev.key === "3") switchLens("territory");
		else if (ev.key === "4") switchLens("board");
		else if (ev.key === "f" || ev.key === "F") canvasEngine?.fitToContent();
		else if (ev.key === "r" || ev.key === "R") {
			if (state.lens === "canvas" && state.boardEntries.length > 0) {
				state.replayMode = !state.replayMode;
				updateCanvasControls(state.boardEntries, state.boardEntries[state.replayIndex] || null);
			}
		} else if (ev.key === " ") {
			if (state.lens === "canvas" && state.boardEntries.length > 1) {
				ev.preventDefault();
				if (!state.replayMode) state.replayMode = true;
				$("replayPlay")?.click();
			}
		} else if (ev.key === "/") {
			ev.preventDefault();
			if (state.lens === "canvas") {
				state.replayMode = false;
				updateCanvasControls(state.boardEntries, state.boardEntries[state.replayIndex] || null);
				$("quickSteerInput")?.focus();
			} else if (state.lens === "board") {
				$("boardSearch")?.focus();
			}
		}
	});

	// Only re-layout Timeline / Territory on window resize (Canvas is handled cleanly by ResizeObserver!)
	let resizeTimer = null;
	window.addEventListener("resize", () => {
		closeGlassMenu();
		if (resizeTimer) clearTimeout(resizeTimer);
		resizeTimer = setTimeout(() => {
			if (state.lens === "timeline") renderTimelineLens(true);
			else if (state.lens === "territory") renderTerritoryLens(true);
		}, 140);
	});
}

// ── BOOTSTRAP (MCP APPS HANDSHAKE BEFORE connect()) ──────────────────────────

app.ontoolinput = () => {};
app.ontoolresult = (result) => {
	if (result?.structuredContent) applySnapshot(result.structuredContent);
};
app.onhostcontextchanged = (ctx) => {
	if (ctx?.theme) applyDocumentTheme(ctx.theme);
	if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

wireEvents();

(async () => {
	try {
		await app.connect();
		const ctx = app.getHostContext();
		if (ctx?.theme) applyDocumentTheme(ctx.theme);
		if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
		state.caps = app.getHostCapabilities() || {};
	} catch {
		/* standalone preview fallback */
	}
	await pollSnapshot();
	await pollBoard();
	scheduleNextPoll();
})();
