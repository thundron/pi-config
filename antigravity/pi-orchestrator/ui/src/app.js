// Pi Swarm Studio — Spatial Mission Control MCP App UI (v1.4.0)
// Zero-list default: Canvas (Orbit / Hive / Mentions) · Timeline (Swimlanes) · Territory (Treemap) · Board
// Every Pi Swarm superpower preserved in a sleek Slide-Over Inspector Drawer & Floating Quick-Steer Dock.

import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import {
	createAvatarSvg,
	createMemberPill,
	createProgressRingSvg,
	renderRichMarkdown,
} from "./render-helpers.js";
import {
	renderSpatialCanvas,
	renderTerritoryView,
	renderTimelineView,
} from "./spatial-views.js";

const app = new App({ name: "Pi Swarm Studio", version: "1.4.0" }, {});

const state = {
	snapshot: null,
	lens: "canvas", // "canvas" | "timeline" | "territory" | "board"
	canvasLayout: "orbit", // "orbit" | "hive" | "mentions"
	canvasViewports: {
		orbit: { tx: 0, ty: 0, scale: 1, nodeOffsets: new Map(), initialized: false },
		hive: { tx: 0, ty: 0, scale: 1, nodeOffsets: new Map(), initialized: false },
		mentions: { tx: 0, ty: 0, scale: 1, nodeOffsets: new Map(), initialized: false },
	},
	hideInactive: false,
	expandAll: true,

	// Territory lens controls
	territoryMode: "files", // "files" | "spend"
	territoryMetric: "cost", // "cost" | "duration" | "turns"

	// Replay scrubber (used on Canvas)
	replayLive: true,
	replayIndex: 0,
	replayPlaying: false,
	replayTimer: null,
	replaySpeed: 1,
	lastCanvasSvg: null,

	// Board state
	selectedBoardId: "",
	boardOffset: 0,
	boardEntries: [],
	boardSearch: "",
	boardFrom: "",
	boardTo: "",
	boardFollow: true,
	boardFiltersOpen: false,
	composerMode: "board", // "board" | "rpc"

	// Slide-Over Inspector Drawer state
	drawerAgentId: "",
	drawerRunId: "",
	drawerTab: "timeline", // "timeline" | "result" | "diff" | "artifacts" | "guardrails"
	detail: null,
	eventsOffset: 0,
	eventsList: [],
	streamTail: "",
	resultText: "",
	timelineFilter: "all",
	timelineSearch: "",

	// Host capabilities
	caps: {},
	pollTimer: null,
	toastTimer: null,
	lastCanvasKey: "",
};

const $ = (id) => document.getElementById(id);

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

// All recent runs (not deduplicated — used by Timeline swimlanes)
function getAllRuns() {
	const snap = state.snapshot;
	if (!snap) return [];
	if (Array.isArray(snap.recent_agents) && snap.recent_agents.length > 0) return snap.recent_agents;
	return snap.live_agents || [];
}

// Deduplicated agents (latest entry per agent_id — used by Canvas & Territory)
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
			if (curLive && !prevLive) seen.set(key, { ...a, agent_id: id });
		}
	}
	return Array.from(seen.values());
}

function getAllAgentsById(agentId) {
	const low = String(agentId || "").toLowerCase();
	return getUniqueAgents().find((a) => a.agent_id.toLowerCase() === low) || null;
}

// ── FLOATING HOVER MICRO-CARD (ZERO CANVAS CLUTTER) ──────────────────────────

function showHoverCard(agent, pos) {
	const card = $("hoverCard");
	if (!card) return;
	if (!agent || !pos) {
		card.classList.add("hidden");
		return;
	}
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

	if (agent.task_title && agent.task_title !== agent.agent_id) {
		const task = document.createElement("div");
		task.className = "hc-task";
		task.textContent = agent.task_title;
		card.appendChild(task);
	}

	const stats = document.createElement("div");
	stats.className = "hc-stats";
	const chips = [
		`${agent.turns || 0} turns`,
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

	if (Array.isArray(agent.allow_write) && agent.allow_write.length > 0) {
		const scope = document.createElement("div");
		scope.className = "hc-scope";
		scope.textContent = `Owns: ${agent.allow_write.slice(0, 3).join(", ")}${agent.allow_write.length > 3 ? ` +${agent.allow_write.length - 3}` : ""}`;
		card.appendChild(scope);
	}

	const hint = document.createElement("div");
	hint.className = "hc-hint";
	hint.textContent = "Click to inspect · Drag to arrange";
	card.appendChild(hint);

	const vw = window.innerWidth || 960;
	const vh = window.innerHeight || 640;
	const left = Math.min(vw - 296, Math.max(12, pos.x + 16));
	const topY = Math.min(vh - 180, Math.max(60, pos.y - 12));
	card.style.left = `${left}px`;
	card.style.top = `${topY}px`;
	card.classList.remove("hidden");
}

// ── HEADER HUD RENDERING ─────────────────────────────────────────────────────

function renderHeaderHud() {
	const snap = state.snapshot;
	if (!snap) return;

	const titleEl = $("swarmTitle");
	if (titleEl) titleEl.textContent = snap.meta?.title || state.selectedBoardId || "Pi Swarm";

	const agents = getUniqueAgents();
	const active = agents.filter((a) => a.status === "running" || a.status === "idle").length;
	const done = agents.filter((a) => a.status === "done").length;
	const total = agents.length;
	const totalCost = getAllRuns().reduce((acc, a) => acc + (Number(a.cost_usd) || 0), 0);
	const maxSlots = snap.kpis?.max_concurrent || 12;

	// Brand bee icon (once)
	const brand = $("brandLogo");
	if (brand && brand.childElementCount === 0) {
		brand.appendChild(createAvatarSvg("coordinator", 24));
	}

	// Telemetry micro-dials
	const activeDial = $("dialActive");
	if (activeDial) {
		activeDial.textContent = "";
		activeDial.appendChild(createProgressRingSvg(active, maxSlots, 18));
		const span = document.createElement("span");
		span.textContent = `${active}/${maxSlots}`;
		activeDial.appendChild(span);
		activeDial.classList.toggle("is-hot", active > 0);
	}

	const doneDial = $("dialDone");
	if (doneDial) {
		doneDial.textContent = "";
		doneDial.appendChild(createProgressRingSvg(done, Math.max(1, total), 18));
		const span = document.createElement("span");
		span.textContent = `${done}/${total}`;
		doneDial.appendChild(span);
	}

	const costEl = $("dialCost");
	if (costEl) costEl.textContent = fmtCost(totalCost);

	const livePill = $("livePill");
	if (livePill) {
		livePill.classList.toggle("idle", active === 0);
		livePill.querySelector(".live-text").textContent = active > 0 ? "Live" : "Idle";
	}

	// Board badge on Board lens tab
	const bc = $("boardTabCount");
	if (bc) bc.textContent = state.boardEntries.length > 0 ? String(state.boardEntries.length) : "";

	// Board selector dropdown
	const sel = $("boardSelect");
	const boards = snap.boards || [];
	if (sel) {
		const curKey = boards.map((b) => b.board_id).join(",");
		if (sel.dataset.keys !== curKey) {
			sel.dataset.keys = curKey;
			sel.textContent = "";
			if (boards.length === 0) {
				const opt = document.createElement("option");
				opt.value = "";
				opt.textContent = "No board";
				sel.appendChild(opt);
			} else {
				for (const b of boards) {
					const opt = document.createElement("option");
					opt.value = b.board_id;
					opt.textContent = b.board_id;
					sel.appendChild(opt);
				}
			}
		}
		if (state.selectedBoardId && sel.value !== state.selectedBoardId) {
			sel.value = state.selectedBoardId;
		}
		sel.classList.toggle("hidden", boards.length === 0);
	}
}

// ── LENS 1: SPATIAL CANVAS ───────────────────────────────────────────────────

function renderCanvasLens(force = false) {
	const mount = $("canvasMount");
	if (!mount) return;
	const agents = getUniqueAgents();
	const entries = state.boardEntries;
	const maxIdx = Math.max(0, entries.length - 1);
	if (state.replayLive) state.replayIndex = maxIdx;
	state.replayIndex = Math.max(0, Math.min(maxIdx, state.replayIndex));

	const stepsUpToCursor = entries.length > 0 ? entries.slice(0, state.replayIndex + 1) : [];
	const activeStep = entries.length > 0 ? entries[state.replayIndex] : null;

	// Avoid needless full SVG rebuild if nothing changed during an idle poll
	const key = JSON.stringify({
		layout: state.canvasLayout,
		hide: state.hideInactive,
		exp: state.expandAll,
		sel: state.drawerAgentId,
		idx: state.replayIndex,
		ec: entries.length,
		agents: agents.map((a) => [a.agent_id, a.status, a.turns, a.tool_calls, a.stream_chars, a.events_bytes, a.last_tool]),
	});
	if (!force && key === state.lastCanvasKey) {
		updateCanvasControls(entries, activeStep);
		return;
	}
	state.lastCanvasKey = key;

	const vp = state.canvasViewports[state.canvasLayout];
	state.lastCanvasSvg = renderSpatialCanvas(mount, {
		agents,
		boardEntries: entries,
		activeStep,
		stepsUpToCursor,
		layout: state.canvasLayout,
		hideInactive: state.hideInactive,
		expandAll: state.expandAll,
		viewport: vp,
		selectedId: state.drawerAgentId,
		onSelectAgent: (id, tab) => openDrawer(id, tab),
		onViewportChange: () => updateZoomLabel(),
		onHoverAgent: (agent, pos) => showHoverCard(agent, pos),
	});

	updateCanvasControls(entries, activeStep);
	updateZoomLabel();
}

function updateZoomLabel() {
	const lbl = $("zoomPct");
	if (!lbl) return;
	const vp = state.canvasViewports[state.canvasLayout];
	lbl.textContent = `${Math.round((vp?.scale || 1) * 100)}%`;
}

function updateCanvasControls(entries, activeStep) {
	const slider = $("replaySlider");
	if (slider) {
		slider.max = String(Math.max(0, entries.length - 1));
		slider.value = String(state.replayIndex);
		slider.disabled = entries.length <= 1;
	}
	const playBtn = $("replayPlay");
	if (playBtn) playBtn.textContent = state.replayPlaying ? "❚❚" : "▶";
	const liveBtn = $("replayLiveBtn");
	if (liveBtn) liveBtn.classList.toggle("active", state.replayLive);

	const info = $("replayStamp");
	if (info) {
		if (!activeStep) {
			info.textContent = "No board events";
		} else {
			info.textContent = `#${state.replayIndex + 1}/${entries.length} · ${fmtClock(activeStep.ts)} (${fmtDelta(entries[0]?.ts, activeStep.ts)})`;
		}
	}

	// Floating compact comms ticker chip (shows the active/scrubbed board message cleanly without a list wall!)
	const ticker = $("commsTicker");
	if (ticker) {
		if (!activeStep) {
			ticker.classList.add("hidden");
		} else {
			ticker.classList.remove("hidden");
			ticker.textContent = "";
			ticker.appendChild(createAvatarSvg(activeStep.sender || "coordinator", 18, { bare: true }));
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
			preview.textContent = firstLine.length > 92 ? `${firstLine.slice(0, 91)}…` : firstLine;
			ticker.appendChild(preview);
		}
	}

	// Layout pill active state
	document.querySelectorAll(".layout-btn").forEach((b) => {
		b.classList.toggle("active", b.dataset.layout === state.canvasLayout);
	});
	$("optHideInactive")?.classList.toggle("active", state.hideInactive);
	$("optExpandAll")?.classList.toggle("active", state.expandAll);
}

// ── LENS 2: PERFETTO SWIMLANE TIMELINE ───────────────────────────────────────

function renderTimelineLens() {
	const mount = $("timelineMount");
	if (!mount) return;
	renderTimelineView(mount, {
		allRuns: getAllRuns(),
		boardEntries: state.boardEntries,
		onSelectAgent: (id) => openDrawer(id),
		onHoverAgent: (agent, pos) => showHoverCard(agent, pos),
	});
}

// ── LENS 3: SQUARIFIED CODEBASE TERRITORY ────────────────────────────────────

function renderTerritoryLens() {
	const mount = $("territoryMount");
	if (!mount) return;
	document.querySelectorAll(".terr-mode-btn").forEach((b) => {
		b.classList.toggle("active", b.dataset.tmode === state.territoryMode);
	});
	document.querySelectorAll(".terr-metric-btn").forEach((b) => {
		b.classList.toggle("active", b.dataset.tmetric === state.territoryMetric);
	});
	const metricBar = $("terrMetricGroup");
	const hasFiles = getUniqueAgents().some((a) => Array.isArray(a.allow_write) && a.allow_write.length > 0);
	if (metricBar) metricBar.classList.toggle("hidden", state.territoryMode === "files" && hasFiles);

	renderTerritoryView(mount, {
		agents: getUniqueAgents(),
		mode: state.territoryMode,
		metric: state.territoryMetric,
		onSelectAgent: (id, tab) => openDrawer(id, tab),
		onOpenFile: (path, cwd) => openFileInHost(path, cwd),
		onHoverAgent: (agent, pos) => showHoverCard(agent, pos),
	});
}

// ── LENS 4: EDITORIAL BOARD ──────────────────────────────────────────────────

function renderBoardLens() {
	const agents = getUniqueAgents();
	const entries = state.boardEntries;

	// Populate From / To filters
	const participants = new Set(["coordinator"]);
	for (const a of agents) participants.add(a.agent_id);
	for (const e of entries) {
		if (e.sender) participants.add(e.sender);
		for (const m of e.mentions || []) if (m !== "all") participants.add(m);
	}
	const pList = Array.from(participants);

	const populateSelect = (sel, allLabel, prefix, current) => {
		if (!sel) return;
		const key = pList.join(",");
		if (sel.dataset.keys !== key) {
			sel.dataset.keys = key;
			sel.textContent = "";
			const o0 = document.createElement("option");
			o0.value = "";
			o0.textContent = allLabel;
			sel.appendChild(o0);
			for (const name of pList) {
				const o = document.createElement("option");
				o.value = name;
				o.textContent = `${prefix} ${name}`;
				sel.appendChild(o);
			}
		}
		if (sel.value !== current) sel.value = current;
	};
	populateSelect($("boardFrom"), "From anyone", "From", state.boardFrom);
	populateSelect($("boardTo"), "To anyone", "To", state.boardTo);

	// Activity chips
	const counts = new Map();
	for (const e of entries) {
		const s = String(e.sender || "coordinator");
		counts.set(s, (counts.get(s) || 0) + 1);
	}
	const chipsEl = $("boardChips");
	if (chipsEl) {
		chipsEl.textContent = "";
		for (const name of pList) {
			const c = counts.get(name) || 0;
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
				renderBoardLens();
			});
			chipsEl.appendChild(btn);
		}
	}

	// Filtered feed
	const q = state.boardSearch.trim().toLowerCase();
	const filtered = entries.filter((e) => {
		if (state.boardFrom && String(e.sender || "").toLowerCase() !== state.boardFrom.toLowerCase()) return false;
		if (state.boardTo) {
			const tgt = state.boardTo.toLowerCase();
			const ms = (e.mentions || []).map((m) => m.toLowerCase());
			if (!ms.includes(tgt) && !ms.includes("all")) return false;
		}
		if (q && !`${e.sender} ${(e.mentions || []).join(" ")} ${e.message}`.toLowerCase().includes(q)) return false;
		return true;
	});

	const feed = $("boardFeed");
	if (feed) {
		feed.textContent = "";
		if (filtered.length === 0) {
			const empty = document.createElement("div");
			empty.className = "empty-lens";
			empty.textContent = state.selectedBoardId ? "No board messages match the current filters." : "No active swarm board yet.";
			feed.appendChild(empty);
		} else {
			filtered.forEach((e) => {
				const globalIdx = entries.indexOf(e) + 1;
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
				if (e.mentions && e.mentions.length > 0) {
					const arrow = document.createElement("span");
					arrow.className = "post-arrow";
					arrow.textContent = `→ ${e.mentions.map((m) => `@${m}`).join(" ")}`;
					who.appendChild(arrow);
				}
				const meta = document.createElement("span");
				meta.className = "post-time";
				meta.textContent = `#${globalIdx} · ${fmtClock(e.ts)}`;
				head.append(who, meta);

				const content = document.createElement("div");
				content.className = "post-content";
				const cwdForSender = getAllAgentsById(e.sender)?.cwd || agents[0]?.cwd || "";
				renderRichMarkdown(content, e.message || "", (fp) => openFileInHost(fp, cwdForSender));

				body.append(head, content);
				row.append(avBtn, body);
				feed.appendChild(row);
			});
			if (state.boardFollow) feed.scrollTop = feed.scrollHeight;
		}
	}

	// RPC target dropdown
	const rpcTarget = $("composerTarget");
	if (rpcTarget) {
		const rpcAgents = agents.filter((a) => a.mode === "rpc" && (a.status === "running" || a.status === "idle"));
		rpcTarget.textContent = "";
		if (rpcAgents.length === 0) {
			const o = document.createElement("option");
			o.value = "";
			o.textContent = "No live RPC worker";
			rpcTarget.appendChild(o);
		} else {
			for (const a of rpcAgents) {
				const o = document.createElement("option");
				o.value = a.agent_id;
				o.textContent = `${a.agent_id} (${a.status})`;
				rpcTarget.appendChild(o);
			}
		}
		rpcTarget.classList.toggle("hidden", state.composerMode !== "rpc");
		$("composerBehavior")?.classList.toggle("hidden", state.composerMode !== "rpc");
	}
}

// ── SLIDE-OVER INSPECTOR DRAWER (ALL PI SWARM SUPERPOWERS) ───────────────────

async function openDrawer(agentId, preferredTab = "timeline") {
	if (!agentId || agentId.toLowerCase() === "coordinator") return;
	showHoverCard(null, null);
	const known = getAllAgentsById(agentId);
	state.drawerAgentId = agentId;
	state.drawerRunId = known?.run_id || "";
	state.drawerTab = preferredTab || "timeline";
	state.detail = null;
	state.eventsOffset = 0;
	state.eventsList = [];
	state.streamTail = "";
	state.resultText = "";
	$("drawerBackdrop")?.classList.remove("hidden");
	renderDrawer();
	if (state.lens === "canvas") renderCanvasLens(true);
	await refreshDrawerDetail(preferredTab === "diff");
}

function closeDrawer() {
	state.drawerAgentId = "";
	state.drawerRunId = "";
	$("drawerBackdrop")?.classList.add("hidden");
	if (state.lens === "canvas") renderCanvasLens(true);
}

async function refreshDrawerDetail(includeDiff = false) {
	if (!state.drawerAgentId) return;
	try {
		const res = await app.callServerTool({
			name: "pi_ui_worker_detail",
			arguments: {
				agent_id: state.drawerAgentId,
				run_id: state.drawerRunId || undefined,
				events_offset: state.eventsOffset,
				include_diff: includeDiff || state.drawerTab === "diff",
			},
		});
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
		renderDrawer();
	} catch {
		/* retry on next poll */
	}
}

function renderDrawer() {
	const d = state.detail;
	const a = d?.agent || getAllAgentsById(state.drawerAgentId);
	if (!a) return;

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

	document.querySelectorAll(".drawer-tab").forEach((b) => {
		b.classList.toggle("active", b.dataset.dtab === state.drawerTab);
	});

	const body = $("drawerBody");
	if (!body) return;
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
				renderDrawer();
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
			renderDrawer();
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

		// Warm Resume footer
		if (a.session_file && a.status !== "running" && a.status !== "idle") {
			const resBox = document.createElement("div");
			resBox.className = "d-resume-box";
			const inp = document.createElement("input");
			inp.type = "text";
			inp.className = "d-input";
			inp.placeholder = `Warm-resume ${a.agent_id} (reuses prompt cache)…`;
			const btn = mkBtn("Warm Resume", async () => {
				const txt = inp.value.trim();
				if (!txt) return;
				await runUiAction({ action: "resume", agent_id: a.agent_id, instruction: txt });
				inp.value = "";
			});
			btn.classList.add("primary");
			resBox.append(inp, btn);
			body.appendChild(resBox);
		}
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
			const ab = document.createElement("button");
			ab.type = "button";
			ab.className = "action-btn danger";
			ab.textContent = "Abort worker";
			ab.addEventListener("click", () => runUiAction({ action: "abort", agent_id: a.agent_id }));
			ctrl.appendChild(ab);
			if (a.mode === "rpc") {
				const cl = document.createElement("button");
				cl.type = "button";
				cl.className = "action-btn";
				cl.textContent = "Close RPC";
				cl.addEventListener("click", () => runUiAction({ action: "close", agent_id: a.agent_id }));
				ctrl.appendChild(cl);
			}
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
		renderCanvasLens(true);
		return;
	}
	const delay = Math.max(240, Math.round(950 / (state.replaySpeed || 1)));
	state.replayTimer = setTimeout(() => {
		state.replayIndex = Math.min(entries.length - 1, state.replayIndex + 1);
		renderCanvasLens(true);
		scheduleReplayTick();
	}, delay);
}

function exportCanvasSvg() {
	const svg = state.lastCanvasSvg;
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
			showToast(res.structuredContent?.error || "Action failed", true);
			return false;
		}
		showToast(`✓ ${args.action}`);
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
	if (snap.focus_board_id && snap.focus_board_id !== state.selectedBoardId) {
		state.selectedBoardId = snap.focus_board_id;
		state.boardOffset = 0;
		state.boardEntries = [];
	} else if (!state.selectedBoardId && boards.length > 0) {
		state.selectedBoardId = boards[0].board_id;
	}
	if (snap.focus_agent_id && !state.drawerAgentId) {
		void openDrawer(snap.focus_agent_id);
	}
	renderAll();
}

async function pollSnapshot() {
	try {
		const res = await app.callServerTool({ name: "pi_ui_snapshot", arguments: { include_disk_runs: true } });
		if (res?.structuredContent) applySnapshot(res.structuredContent);
	} catch {
		/* silent retry */
	}
}

async function pollBoard() {
	if (!state.selectedBoardId) return;
	try {
		const res = await app.callServerTool({
			name: "pi_ui_board_tail",
			arguments: { board_id: state.selectedBoardId, since_offset: state.boardOffset, limit: 200 },
		});
		const sc = res?.structuredContent;
		if (!sc) return;
		if (Array.isArray(sc.entries) && sc.entries.length > 0) {
			state.boardEntries.push(...sc.entries);
			if (state.boardEntries.length > 400) state.boardEntries = state.boardEntries.slice(-400);
			if (state.replayLive) state.replayIndex = Math.max(0, state.boardEntries.length - 1);
		}
		if (typeof sc.next_offset === "number") state.boardOffset = sc.next_offset;
		renderHeaderHud();
		if (state.lens === "canvas") renderCanvasLens();
		if (state.lens === "timeline") renderTimelineLens();
		if (state.lens === "board") renderBoardLens();
	} catch {
		/* silent retry */
	}
}

function switchLens(lens) {
	state.lens = lens;
	showHoverCard(null, null);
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
	if (state.lens === "canvas") renderCanvasLens(force);
	if (state.lens === "timeline") renderTimelineLens();
	if (state.lens === "territory") renderTerritoryLens();
	if (state.lens === "board") renderBoardLens();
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
	// Lens switcher buttons
	document.querySelectorAll(".lens-btn").forEach((btn) => {
		btn.addEventListener("click", () => switchLens(btn.dataset.lens));
	});

	// Clicking comms ticker jumps cleanly to Board
	$("commsTicker")?.addEventListener("click", () => switchLens("board"));

	// Board selector
	$("boardSelect")?.addEventListener("change", (ev) => {
		state.selectedBoardId = ev.target.value;
		state.boardOffset = 0;
		state.boardEntries = [];
		state.replayLive = true;
		state.replayIndex = 0;
		void pollBoard();
	});

	// Canvas layout & zoom controls
	document.querySelectorAll(".layout-btn").forEach((btn) => {
		btn.addEventListener("click", () => {
			state.canvasLayout = btn.dataset.layout;
			renderCanvasLens(true);
		});
	});
	$("optHideInactive")?.addEventListener("click", () => {
		state.hideInactive = !state.hideInactive;
		renderCanvasLens(true);
	});
	$("optExpandAll")?.addEventListener("click", () => {
		state.expandAll = !state.expandAll;
		renderCanvasLens(true);
	});
	$("zoomIn")?.addEventListener("click", () => {
		const vp = state.canvasViewports[state.canvasLayout];
		vp.scale = Math.min(2.4, vp.scale * 1.18);
		renderCanvasLens(true);
	});
	$("zoomOut")?.addEventListener("click", () => {
		const vp = state.canvasViewports[state.canvasLayout];
		vp.scale = Math.max(0.42, vp.scale * 0.85);
		renderCanvasLens(true);
	});
	$("zoomFit")?.addEventListener("click", () => {
		const vp = state.canvasViewports[state.canvasLayout];
		vp.initialized = false;
		vp.tx = 0;
		vp.ty = 0;
		vp.scale = 1;
		vp.nodeOffsets.clear();
		renderCanvasLens(true);
	});
	$("exportSvgBtn")?.addEventListener("click", exportCanvasSvg);

	// Replay controls
	$("replayFirst")?.addEventListener("click", () => {
		stopReplay();
		state.replayLive = false;
		state.replayIndex = 0;
		renderCanvasLens(true);
	});
	$("replayPrev")?.addEventListener("click", () => {
		stopReplay();
		state.replayLive = false;
		state.replayIndex = Math.max(0, state.replayIndex - 1);
		renderCanvasLens(true);
	});
	$("replayNext")?.addEventListener("click", () => {
		stopReplay();
		state.replayIndex = Math.min(Math.max(0, state.boardEntries.length - 1), state.replayIndex + 1);
		state.replayLive = state.replayIndex >= state.boardEntries.length - 1;
		renderCanvasLens(true);
	});
	$("replayPlay")?.addEventListener("click", () => {
		if (state.replayPlaying) {
			stopReplay();
		} else {
			if (state.replayIndex >= state.boardEntries.length - 1) state.replayIndex = 0;
			state.replayLive = false;
			state.replayPlaying = true;
			renderCanvasLens(true);
			scheduleReplayTick();
		}
	});
	$("replaySlider")?.addEventListener("input", (ev) => {
		stopReplay();
		state.replayIndex = Number(ev.target.value) || 0;
		state.replayLive = state.replayIndex >= state.boardEntries.length - 1;
		renderCanvasLens(true);
	});
	$("replayLiveBtn")?.addEventListener("click", () => {
		stopReplay();
		state.replayLive = true;
		state.replayIndex = Math.max(0, state.boardEntries.length - 1);
		renderCanvasLens(true);
	});

	// Floating Quick-Steer / Broadcast pill on Canvas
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

	// Territory controls
	document.querySelectorAll(".terr-mode-btn").forEach((btn) => {
		btn.addEventListener("click", () => {
			state.territoryMode = btn.dataset.tmode;
			renderTerritoryLens();
		});
	});
	document.querySelectorAll(".terr-metric-btn").forEach((btn) => {
		btn.addEventListener("click", () => {
			state.territoryMetric = btn.dataset.tmetric;
			renderTerritoryLens();
		});
	});

	// Board filters & composer
	$("boardSearch")?.addEventListener("input", (ev) => {
		state.boardSearch = ev.target.value;
		renderBoardLens();
	});
	$("boardFilterToggle")?.addEventListener("click", () => {
		state.boardFiltersOpen = !state.boardFiltersOpen;
		$("boardFiltersRow")?.classList.toggle("hidden", !state.boardFiltersOpen);
		$("boardFilterToggle")?.classList.toggle("active", state.boardFiltersOpen);
	});
	$("boardFrom")?.addEventListener("change", (ev) => {
		state.boardFrom = ev.target.value;
		renderBoardLens();
	});
	$("boardTo")?.addEventListener("change", (ev) => {
		state.boardTo = ev.target.value;
		renderBoardLens();
	});
	$("boardFollow")?.addEventListener("change", (ev) => {
		state.boardFollow = ev.target.checked;
	});
	document.querySelectorAll(".comp-mode-btn").forEach((btn) => {
		btn.addEventListener("click", () => {
			state.composerMode = btn.dataset.cmode;
			document.querySelectorAll(".comp-mode-btn").forEach((b) => b.classList.toggle("active", b.dataset.cmode === state.composerMode));
			renderBoardLens();
		});
	});
	const sendBoardComposer = async () => {
		const inp = $("composerInput");
		const msg = inp?.value.trim();
		if (!msg) return;
		let ok = false;
		if (state.composerMode === "rpc") {
			const agentId = $("composerTarget")?.value;
			const behavior = $("composerBehavior")?.value || "steer";
			if (!agentId) return showToast("No live RPC worker", true);
			ok = await runUiAction({ action: "send_input", agent_id: agentId, message: msg, behavior });
		} else {
			const boardId = state.selectedBoardId || "default";
			ok = await runUiAction({ action: "board_post", board_id: boardId, sender: "coordinator", message: msg });
		}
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
			renderDrawer();
			if (state.drawerTab === "diff") void refreshDrawerDetail(true);
		});
	});

	// Keyboard shortcuts (zero clutter, pro ergonomics)
	window.addEventListener("keydown", (ev) => {
		const tag = ev.target?.tagName;
		const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
		if (ev.key === "Escape") {
			if (state.drawerAgentId) closeDrawer();
			return;
		}
		if (typing) return;
		if (ev.key === "1") switchLens("canvas");
		else if (ev.key === "2") switchLens("timeline");
		else if (ev.key === "3") switchLens("territory");
		else if (ev.key === "4") switchLens("board");
		else if (ev.key === "f" || ev.key === "F") $("zoomFit")?.click();
		else if (ev.key === " ") {
			if (state.lens === "canvas" && state.boardEntries.length > 1) {
				ev.preventDefault();
				$("replayPlay")?.click();
			}
		} else if (ev.key === "/") {
			ev.preventDefault();
			if (state.lens === "canvas") $("quickSteerInput")?.focus();
			else if (state.lens === "board") $("boardSearch")?.focus();
		}
	});

	// Re-layout smoothly on pane resize
	let resizeTimer = null;
	window.addEventListener("resize", () => {
		if (resizeTimer) clearTimeout(resizeTimer);
		resizeTimer = setTimeout(() => {
			if (state.lens === "canvas") {
				state.canvasViewports.orbit.initialized = false;
				renderCanvasLens(true);
			} else if (state.lens === "timeline") {
				renderTimelineLens();
			} else if (state.lens === "territory") {
				renderTerritoryLens();
			}
		}, 120);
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
