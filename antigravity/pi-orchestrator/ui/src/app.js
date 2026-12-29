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
	activeAttentionThreads,
	countOlderAttention,
	isRecentAttention,
	resolvedThreadDoneMs,
	renderTerritoryView,
	renderTimelineView,
} from "./spatial-views.js";

const APP_VERSION = "1.12.0";
const app = new App({ name: "Pi Swarm Studio", version: APP_VERSION }, {});

const state = {
	snapshot: null,
	snapshotStale: false,
	snapshotPolling: null,
	sending: false,
	lens: "canvas", // "canvas" | "timeline" | "territory" | "board"
	canvasLayout: "orbit", // "orbit" | "hive" | "mentions"
	hideInactive: true, // Calm idle default (matches regular /swarm); toggle History to show completed outer ring
	legendCollapsed: typeof window !== "undefined" && window.innerWidth < 640,
	legendUserToggled: false,
	expandAll: true,
	replayMode: false,
	selectedWorkspace: "", // "" = All / auto (only switchable when 2+ distinct workspaces exist)
	workspaceUserChosen: false,
	lastHostWorkspaceId: "",

	// Timeline lens controls
	timelineRange: "wave",
	timelineZoom: 1,

	// Territory lens controls
	territoryMode: "files",
	territoryMetric: "cost",

	// Replay scrubber
	replayLive: true,
	replayIndex: 0,
	replayEntryId: null,
	replayPlaying: false,
	replayTimer: null,
	replaySpeed: 1,

	// Board state
	selectedBoardId: "",
	pinnedBoardId: "",
	boardGen: 0,
	boardPolling: null,
	boardRev: 0,
	boardOffset: 0,
	boardEntries: [],
	boardLocks: new Map(),
	boardError: "",
	boardSearch: "",
	boardFrom: "",
	boardTo: "",
	boardFollow: true,
	boardNearBottom: true,
	unreadBoardCount: 0,
	draftsByBoard: new Map(),
	boardFiltersOpen: false,
	tickerExpanded: false,

	// Slide-Over Inspector Drawer state
	drawerAgentId: "",
	drawerRunId: "",
	drawerSession: null,
	drawerGen: 0,
	drawerFetching: null,
	drawerCloseTimer: null,
	drawerAbortTimer: null,
	drawerIsHistorical: false,
	drawerTab: "timeline",
	detail: null,
	detailRev: 0,
	eventsRev: 0,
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
	boardRenderedKey: "",
	boardAuthorsKey: "",
	boardChipsKey: "",
	boardLocksKey: "",
	drawerHeaderKey: "",
	drawerBodyKey: "",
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
let menuDocTimer = null;
let activeMenuAnchor = null;

function isPopoverOpen(id) {
	const pop = $(id);
	return Boolean(pop && !pop.classList.contains("hidden"));
}

function setHelpOpen(open, restoreFocus = false) {
	const pop = $("helpPopover");
	if (!pop) return;
	if (open) closeGlassMenu();
	pop.classList.toggle("hidden", !open);
	const button = $("helpBtn");
	button?.setAttribute("aria-expanded", String(open));
	if (restoreFocus) button?.focus();
}

function closeGlassMenu(restoreFocus = false) {
	if (restoreFocus) activeMenuAnchor?.focus?.();
	clearTimeout(menuDocTimer);
	menuDocTimer = null;
	activeMenuAnchor = null;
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

function openGlassMenu(anchor, items, onSelect, opts = {}) {
	const pop = $("glassMenu");
	const anchorEl = anchor?.getBoundingClientRect ? anchor : anchor?.element;
	const r = anchorEl?.getBoundingClientRect() || anchor?.rect;
	if (!pop || !r) return;
	const anchorKey = anchorEl || opts.anchorKey;
	const wasSame = isPopoverOpen("glassMenu") && activeMenuAnchor === anchorKey;
	closeGlassMenu();
	if (wasSame) return;
	setHelpOpen(false);
	activeMenuAnchor = anchorKey;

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
		if (it.dot) {
			const dot = document.createElement("span");
			dot.className = `gm-dot ${it.dot}`;
			dot.setAttribute("aria-hidden", "true");
			if (["running", "idle", "done", "timeout", "error"].includes(it.dot)) dot.style.backgroundColor = `var(--status-${it.dot})`;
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
	pop.style.maxHeight = `min(320px, ${Math.max(0, (window.innerHeight || 640) - 20)}px)`;
	const vw = window.innerWidth || 960;
	const vh = window.innerHeight || 640;
	const popW = pop.offsetWidth || 220;
	const popH = pop.offsetHeight || 200;
	const left = Math.max(10, Math.min(vw - popW - 10, opts.align === "right" ? r.right - popW : r.left));
	const fitsBelow = r.bottom + 6 + popH <= vh - 12;
	const top = fitsBelow ? r.bottom + 6 : Math.max(10, r.top - popH - 6);
	pop.style.left = `${left}px`;
	pop.style.top = `${top}px`;
	if (opts.focus) pop.querySelector(".gm-item")?.focus({ preventScroll: true });

	const onDocClick = (ev) => {
		if (!pop.contains(ev.target) && !anchorEl?.contains(ev.target)) closeGlassMenu();
	};
	menuDocTimer = setTimeout(() => {
		menuDocTimer = null;
		document.addEventListener("pointerdown", onDocClick);
	}, 0);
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

// ── ORIGIN METADATA PROTOCOL (TOOL-AGNOSTIC JUMP & SESSION SURFACES) ─────────

const ORIGIN_CLIENT_LABELS = {
	antigravity: "Antigravity",
	pi: "Pi CLI",
	"pi-cli": "Pi CLI",
	"claude-code": "Claude Code",
	claude: "Claude",
	cursor: "Cursor",
	codex: "Codex",
	vscode: "VS Code",
	windsurf: "Windsurf",
};

function formatOriginClient(client) {
	const raw = String(client || "").trim();
	if (!raw) return "";
	const low = raw.toLowerCase();
	if (ORIGIN_CLIENT_LABELS[low]) return ORIGIN_CLIENT_LABELS[low];
	return raw.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function getSessionForHandle(handle, boardId = state.selectedBoardId) {
	const target = String(handle || "").trim().toLowerCase();
	if (!target || target === "system") return null;
	const sessions = Array.isArray(state.snapshot?.sessions) ? state.snapshot.sessions : [];
	const targetBoard = String(boardId || "").trim().toLowerCase();
	let best = null;
	let bestScore = -1;
	for (const s of sessions) {
		if (!s || String(s.handle || "").trim().toLowerCase() !== target) continue;
		const boardMatch = targetBoard && String(s.board_id || "").trim().toLowerCase() === targetBoard ? 4 : 0;
		const activeBonus = s.state === "active" ? 2 : 0;
		const watcherBonus = s.watcher_alive ? 1 : 0;
		const score = boardMatch + activeBonus + watcherBonus;
		const ts = Date.parse(s.updated_at || "") || 0;
		const bestTs = best ? (Date.parse(best.updated_at || "") || 0) : -1;
		if (score > bestScore || (score === bestScore && ts > bestTs)) {
			best = s;
			bestScore = score;
		}
	}
	return best;
}

function hasJumpableOrigin(origin) {
	if (!origin || typeof origin !== "object") return false;
	return Boolean(
		(typeof origin.web_url === "string" && /^https?:\/\//i.test(origin.web_url.trim()))
		|| (typeof origin.transcript_path === "string" && origin.transcript_path.trim())
		|| (typeof origin.deep_link === "string" && origin.deep_link.trim())
		|| (typeof origin.session_id === "string" && origin.session_id.trim()),
	);
}

function makeOriginPill(origin) {
	const label = formatOriginClient(origin?.client);
	if (!label) return null;
	const pill = document.createElement("span");
	const low = String(origin.client || "").toLowerCase();
	pill.className = `origin-pill ${low === "pi" || low === "pi-cli" ? "is-pi" : ""}`.trim();
	pill.textContent = label;
	if (origin.session_title) pill.title = `${label}: ${origin.session_title}`;
	return pill;
}

async function copyOriginText(text, successMsg) {
	try {
		await navigator.clipboard.writeText(text);
		showToast(successMsg);
	} catch {
		showToast(text);
	}
}

function openOriginJumpMenu(anchor, handle, origin, fallbackCwd = "") {
	if (!hasJumpableOrigin(origin)) return;
	const toolLabel = formatOriginClient(origin.client) || "Tool";
	const items = [];
	const webUrl = typeof origin.web_url === "string" ? origin.web_url.trim() : "";
	const transcriptPath = typeof origin.transcript_path === "string" ? origin.transcript_path.trim() : "";
	const deepLink = typeof origin.deep_link === "string" ? origin.deep_link.trim() : "";
	const sessionId = typeof origin.session_id === "string" ? origin.session_id.trim() : "";

	if (/^https?:\/\//i.test(webUrl)) {
		items.push({ value: "web", label: `Open in ${toolLabel} ↗`, meta: "browser" });
	}
	if (transcriptPath) {
		items.push({ value: "transcript", label: "Open transcript in side pane ↗", meta: transcriptPath.split(/[\\/]/).pop() });
	}
	if (deepLink) {
		const linkLabel = origin.session_title ? `${handle} — ${origin.session_title}` : `@${handle}`;
		items.push({ value: "copy_md", label: "Copy clickable chat link", meta: `[${linkLabel}](…)` });
		items.push({ value: "copy_uri", label: "Copy raw session URI", meta: deepLink.length > 26 ? `${deepLink.slice(0, 26)}…` : deepLink });
	} else if (sessionId) {
		items.push({ value: "copy_id", label: "Copy session ID", meta: sessionId.slice(0, 14) });
	}
	if (items.length === 0) return;

	const header = origin.session_title
		? `@${handle} · ${toolLabel} (${origin.session_title})`
		: `@${handle} · ${toolLabel}`;
	openGlassMenu(anchor, items, async (val) => {
		if (val === "web") {
			try {
				await app.openLink({ url: webUrl });
			} catch {
				await copyOriginText(webUrl, `Copied URL: ${webUrl}`);
			}
		} else if (val === "transcript") {
			await openFileInHost(transcriptPath, fallbackCwd);
		} else if (val === "copy_md") {
			const md = `[@${handle}](${deepLink})`;
			await copyOriginText(md, `Copied ${md}`);
		} else if (val === "copy_uri") {
			await copyOriginText(deepLink, `Copied ${deepLink}`);
		} else if (val === "copy_id") {
			await copyOriginText(sessionId, `Copied session ID ${sessionId}`);
		}
	}, { header, align: "left", focus: true });
}

function makeOriginJumpButton(handle, origin, fallbackCwd = "") {
	if (!hasJumpableOrigin(origin)) return null;
	const toolLabel = formatOriginClient(origin.client) || "origin";
	const btn = document.createElement("button");
	btn.type = "button";
	btn.className = "origin-jump-btn";
	btn.textContent = "↗";
	btn.title = `Open or copy ${toolLabel} session link for @${handle}`;
	btn.setAttribute("aria-label", `Jump to @${handle} (${toolLabel})`);
	btn.addEventListener("click", (ev) => {
		ev.stopPropagation();
		openOriginJumpMenu(btn, handle, origin, fallbackCwd);
	});
	return btn;
}

function agentRecencyMs(a) {
	const raw = a && (a.updated_at || a.ended_at || a.started_at);
	const t = raw ? Date.parse(raw) : 0;
	return Number.isFinite(t) ? t : 0;
}

function normalizeRepoPath(cwd) {
	const raw = String(cwd || "").trim().replace(/\\/g, "/");
	const root = /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+\/?|\/)/i.exec(raw)?.[0] || "";
	const parts = [];
	for (const part of raw.slice(root.length).split("/")) {
		if (!part || part === ".") continue;
		if (part !== "..") parts.push(part);
		else if (parts.length && parts.at(-1) !== "..") parts.pop();
		else if (!root) parts.push(part);
	}
	return parts.length && root && !root.endsWith("/")
		? `${root}/${parts.join("/")}` : root + parts.join("/");
}

function normalizeRepoKey(cwd, worktree) {
	return normalizeRepoPath(cwd || worktree).toLowerCase();
}

function repoBasename(cwd) {
	return cwd.split("/").at(-1) || cwd;
}

function isActiveAgent(a) {
	return a?.status === "running" || a?.status === "idle";
}

function getAllRunsUnfiltered(snap = state.snapshot) {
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
			const key = JSON.stringify([a.run_id || "", id.toLowerCase(),
				a.run_id ? "" : normalizeRepoKey(a.repo_cwd || a.cwd, a.worktree),
				a.run_id ? "" : String(a.board_id || "").toLowerCase()]);
			const prev = byKey.get(key);
			if (!prev || (Boolean(prev.from_disk) !== Boolean(a.from_disk)
				? !a.from_disk
				: agentRecencyMs(a) > agentRecencyMs(prev))) {
				byKey.set(key, { ...a, agent_id: id });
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
		return Number(isActiveAgent(b)) - Number(isActiveAgent(a)) || agentRecencyMs(b) - agentRecencyMs(a);
	});
	return merged;
}

let snapshotCache;

function makeRunProjection(runs) {
	const byAgentId = new Map();
	for (const a of runs) {
		const id = a.agent_id.toLowerCase();
		const prev = byAgentId.get(id);
		// Runs are ordered active first, then newest first within each status group.
		// For controls, a persisted process must never mask the server's actual worker.
		if (!prev || (prev.from_disk && !a.from_disk)) byAgentId.set(id, a);
	}
	return { allRuns: runs, agentsById: byAgentId, agents: Array.from(byAgentId.values()) };
}

function getSnapshotCache(snap = state.snapshot) {
	if (snapshotCache?.snapshot === snap) return snapshotCache;
	const runs = getAllRunsUnfiltered(snap);
	// Live runs report the launch directory; older disk records may report the
	// effective checkout. Only alias checkouts whose actual base is known.
	const checkoutBases = new Map();
	for (const a of runs) {
		const checkout = normalizeRepoKey(a.worktree);
		const base = normalizeRepoPath(a.repo_cwd || a.cwd);
		const baseKey = normalizeRepoKey(base);
		if (!checkout || !baseKey || baseKey === checkout || baseKey.startsWith(`${checkout}/`)) continue;
		if (!checkoutBases.has(checkout)) checkoutBases.set(checkout, base);
		else if (normalizeRepoKey(checkoutBases.get(checkout)) !== baseKey) checkoutBases.set(checkout, null);
	}
	const grouped = new Map();
	const workspaceKeys = new Map();
	for (const a of runs) {
		const checkout = normalizeRepoKey(a.worktree);
		const cwdKey = normalizeRepoKey(a.cwd);
		const knownBase = checkout && (!cwdKey || cwdKey === checkout || cwdKey.startsWith(`${checkout}/`))
			? checkoutBases.get(checkout) : "";
		const cwd = a.repo_cwd || knownBase || a.cwd;
		const id = normalizeRepoKey(cwd, a.worktree);
		workspaceKeys.set(a, id);
		if (!id) continue;
		const path = normalizeRepoPath(cwd || a.worktree);
		if (!grouped.has(id)) grouped.set(id, { id, path, label: repoBasename(path), count: 0, active: 0, runs: [] });
		const workspace = grouped.get(id);
		workspace.runs.push(a);
		workspace.count += 1;
		if (!a.from_disk && isActiveAgent(a)) workspace.active += 1;
	}
	const workspaces = Array.from(grouped.values());
	const sameNames = new Map();
	for (const w of workspaces) {
		const low = w.label.toLowerCase();
		if (!sameNames.has(low)) sameNames.set(low, []);
		sameNames.get(low).push(w);
	}
	for (const group of sameNames.values()) {
		if (group.length < 2) continue;
		for (const w of group) {
			const parents = w.path.split("/").slice(0, -1);
			let depth = 1;
			while (depth < parents.length && group.some((other) => other !== w
				&& other.path.toLowerCase().split("/").slice(-depth - 1, -1).join("/") === parents.slice(-depth).join("/").toLowerCase())) depth++;
			w.label += ` (${parents.slice(-depth).join("/") || "/"})`;
		}
	}
	const byWorkspace = new Map(workspaces.map((w) => [w.id, makeRunProjection(w.runs)]));
	const boardsById = new Map((snap?.boards || []).filter((b) => b.board_id)
		.map((b) => [b.board_id.toLowerCase(), b.board_id]));
	snapshotCache = { snapshot: snap, ...makeRunProjection(runs), workspaces, workspaceKeys, byWorkspace, boardsById };
	return snapshotCache;
}

const emptyProjection = makeRunProjection([]);

function getScopedProjection() {
	const cache = getSnapshotCache();
	return state.selectedWorkspace ? (cache.byWorkspace.get(state.selectedWorkspace) || emptyProjection) : cache;
}

function getAllRuns() {
	return getScopedProjection().allRuns;
}

function getUniqueAgents() {
	return getScopedProjection().agents;
}

function getAllAgentsById(agentId) {
	return getScopedProjection().agentsById.get(String(agentId || "").toLowerCase()) || null;
}

function workspaceKeyForAgent(a) {
	return getSnapshotCache().workspaceKeys.get(a) || normalizeRepoKey(a?.repo_cwd || a?.cwd, a?.worktree);
}

function matchWorkspaceByPath(workspaces, rawPath) {
	const key = normalizeRepoKey(rawPath);
	if (!key) return "";
	const exact = workspaces.find((w) => w.id === key);
	if (exact) return exact.id;
	const related = workspaces.find((w) => key.startsWith(`${w.id}/`) || w.id.startsWith(`${key}/`));
	return related ? related.id : "";
}

function matchWorkspaceByBoard(snap, workspaces, byWorkspace, boardId) {
	const low = String(boardId || "").trim().toLowerCase();
	if (!low) return "";
	const boardMeta = (snap?.boards || []).find((b) => String(b?.board_id || "").toLowerCase() === low);
	if (boardMeta) {
		const byMeta = matchWorkspaceByPath(workspaces, boardMeta.repo_cwd || boardMeta.cwd);
		if (byMeta) return byMeta;
	}
	for (const w of workspaces) {
		const runs = byWorkspace.get(w.id)?.allRuns || [];
		if (runs.some((a) => String(a.board_id || "").toLowerCase() === low)) return w.id;
	}
	return "";
}

function resolveHostWorkspaceId(snap, workspaces) {
	const roots = Array.isArray(snap?.host_workspaces) ? snap.host_workspaces : [];
	for (const r of roots) {
		const id = matchWorkspaceByPath(workspaces, r);
		if (id) return id;
	}
	return "";
}

function resolveDefaultWorkspace(snap, fromOpenUi = false) {
	const { workspaces, byWorkspace } = getSnapshotCache(snap);
	if (workspaces.length < 2) return "";
	if (fromOpenUi && snap?.focus_cwd) {
		const byFocusCwd = matchWorkspaceByPath(workspaces, snap.focus_cwd);
		if (byFocusCwd) return byFocusCwd;
	}
	if (fromOpenUi && snap?.focus_board_id) {
		const byFocusBoard = matchWorkspaceByBoard(snap, workspaces, byWorkspace, snap.focus_board_id);
		if (byFocusBoard) return byFocusBoard;
	}
	const hostWs = resolveHostWorkspaceId(snap, workspaces);
	if (hostWs) return hostWs;
	if (typeof snap?.ui_prefs?.selected_workspace === "string") {
		const pref = snap.ui_prefs.selected_workspace;
		if (pref === "") return "";
		const byPref = matchWorkspaceByPath(workspaces, pref);
		if (byPref) return byPref;
	}
	return (workspaces.find((w) => w.active > 0) || workspaces[0])?.id || "";
}

function resolveActiveBoardId(snap, preferPinned = false) {
	const { workspaces, byWorkspace, boardsById } = getSnapshotCache(snap);
	const workspaceId = state.selectedWorkspace || (workspaces.length === 1 ? workspaces[0].id : "");
	if (!state.selectedWorkspace) {
		// Aggregate browsing keeps whichever board was visible when leaving a workspace.
		if (workspaces.length >= 2 && state.selectedBoardId && !preferPinned) return state.selectedBoardId;
		if (state.pinnedBoardId) return state.pinnedBoardId;
	}
	if (workspaceId) {
		const counts = new Map();
		for (const a of byWorkspace.get(workspaceId)?.allRuns || []) {
			if (!a.board_id) continue;
			const low = a.board_id.toLowerCase();
			const board = counts.get(low) || { id: boardsById.get(low) || a.board_id, count: 0 };
			board.count += 1;
			counts.set(low, board);
		}
		let mostCommon;
		for (const board of counts.values()) {
			if (!mostCommon || board.count > mostCommon.count) mostCommon = board;
		}
		return mostCommon?.id || (snap?.boards || []).find((b) => b.board_id
			&& normalizeRepoKey(b.repo_cwd || b.cwd, b.worktree) === workspaceId)?.board_id || "";
	}
	return boardsById.get(snap?.active_board_id?.toLowerCase()) || boardsById.values().next().value || "";
}

function needsWorkspaceSelection() {
	return !state.selectedWorkspace && getSnapshotCache().workspaces.length >= 2;
}

function canPostToBoard() {
	return Boolean(state.selectedBoardId) && !needsWorkspaceSelection() && !state.snapshotStale;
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

function showHoverCard(agentOrId, pos) {
	const agent = typeof agentOrId === "string" ? getAllAgentsById(agentOrId) : agentOrId;
	const session = !agent && typeof agentOrId === "string" ? getSessionForHandle(agentOrId) : null;
	const card = $("hoverCard");
	if (!card) return;
	if ((!agent && !session) || !pos) {
		lastHoverAgentKey = "";
		card.classList.add("hidden");
		return;
	}

	if (session && !agent) {
		const sKey = JSON.stringify(["session", session.conversation_id, session.handle, session.state, session.watcher_alive, session.origin]);
		if (sKey !== lastHoverAgentKey) {
			lastHoverAgentKey = sKey;
			card.textContent = "";
			const top = document.createElement("div");
			top.className = "hc-top";
			top.appendChild(createAvatarSvg(session.handle, 26));
			const titles = document.createElement("div");
			titles.className = "hc-titles";
			const name = document.createElement("div");
			name.className = "hc-name";
			name.textContent = `@${session.handle}`;
			const meta = document.createElement("div");
			meta.className = "hc-meta";
			meta.textContent = `${session.state || "active"} · council session${session.watcher_alive ? " · watcher live" : ""}`;
			titles.append(name, meta);
			top.appendChild(titles);
			card.appendChild(top);

			if (session.origin?.client) {
				const org = document.createElement("div");
				org.className = "hc-origin";
				const clientLbl = formatOriginClient(session.origin.client);
				org.textContent = session.origin.session_title ? `Origin: ${clientLbl} · ${session.origin.session_title}` : `Origin: ${clientLbl}`;
				card.appendChild(org);
			}
			const hint = document.createElement("div");
			hint.className = "hc-hint";
			hint.textContent = "Click to inspect session & links";
			card.appendChild(hint);
		}
	} else {
		const key = JSON.stringify([agent.agent_id, agent.run_id, agent.status, agent.role, agent.model,
			agent.task_title, agent.last_tool, agent.turns, agent.tool_calls, agent.elapsed_ms,
			agent.cost_usd, agent._focusFile, agent.allow_write, agent.origin]);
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

			const org = document.createElement("div");
			org.className = "hc-origin";
			org.textContent = `Origin: ${formatOriginClient(agent.origin?.client || "pi")}`;
			card.appendChild(org);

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
	}

	const vw = window.innerWidth || 960;
	const vh = window.innerHeight || 640;
	card.classList.remove("hidden");
	card.style.maxWidth = `${Math.max(0, vw - 16)}px`;
	const cardW = card.offsetWidth;
	const cardH = card.offsetHeight;
	const left = Math.max(8, Math.min(vw - cardW - 8, pos.x + 16));
	const topY = Math.max(8, Math.min(vh - cardH - 8, pos.y - 12));
	card.style.left = `${left}px`;
	card.style.top = `${topY}px`;
}

// ── DELTA-ONLY HEADER HUD ────────────────────────────────────────────────────

function recentAttentionAgents(agents = getUniqueAgents()) {
	const activeThreads = activeAttentionThreads(agents);
	const resolvedDone = resolvedThreadDoneMs(agents);
	const now = Date.now();
	return agents.filter((a) => isRecentAttention(a, activeThreads, now, resolvedDone));
}

function renderHeaderHud() {
	const snap = state.snapshot;
	const agents = getUniqueAgents();
	const running = agents.filter((a) => !a.from_disk && a.status === "running").length;
	const idle = agents.filter((a) => !a.from_disk && a.status === "idle").length;
	const livePill = $("livePill");
	if (livePill) {
		const isLive = Boolean(snap && !state.snapshotStale && running > 0);
		const isReady = Boolean(snap && !state.snapshotStale && running === 0 && idle > 0);
		livePill.classList.toggle("idle", Boolean(snap && !state.snapshotStale && !isLive && !isReady));
		livePill.classList.toggle("running", isLive);
		livePill.classList.toggle("ready", isReady);
		livePill.classList.toggle("stale", state.snapshotStale);
		livePill.classList.toggle("connecting", !snap && !state.snapshotStale);
		setText(livePill.querySelector(".live-text"), state.snapshotStale ? "Stale" : !snap ? "Connecting…"
			: isLive ? "Live" : idle ? `Ready (${idle} idle)` : "Idle");
	}
	const attentionPill = $("hudAttentionPill");
	if (attentionPill) {
		const attention = recentAttentionAgents(agents);
		attentionPill.classList.toggle("hidden", attention.length === 0);
		setText(attentionPill, `${attention.length} ${attention.length === 1 ? "issue" : "issues"}`);
		attentionPill.title = attention.length ? `Inspect @${attention[0].agent_id}` : "";
	}
	if (!snap) return;

	const boards = snap.boards || [];
	const metaTitle = (snap.meta?.title || "").trim();
	const isRawBoardName = Boolean(metaTitle && boards.some((b) => b.board_id === metaTitle));
	const firstCwd = getAllRuns()[0]?.cwd || "";
	const wsName = repoBasename(normalizeRepoPath(firstCwd));
	const displayTitle = (!isRawBoardName && metaTitle) || wsName || "Pi Swarm";

	const brand = $("brandLogo");
	if (brand && brand.childElementCount === 0) {
		brand.appendChild(createAvatarSvg("coordinator", 24));
	}

	const wsList = getSnapshotCache().workspaces;
	const selectedWsObj = wsList.find((w) => w.id === state.selectedWorkspace);
	const singleWsLabel = wsList.length === 1 ? wsList[0].label : "";
	const baseTitle = selectedWsObj
		? selectedWsObj.label
		: state.selectedWorkspace ? `${state.selectedWorkspace} (unavailable)`
		: (wsList.length >= 2 ? "All workspaces" : (singleWsLabel || displayTitle));
	const titleEl = $("swarmTitle");
	if (titleEl) {
		const switchable = wsList.length >= 2 || Boolean(state.selectedWorkspace && !selectedWsObj);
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

	const active = running + idle;
	const done = agents.filter((a) => a.status === "done").length;
	const total = agents.length;
	const totalCost = getAllRuns().reduce((acc, a) => acc + (Number(a.cost_usd) || 0), 0);
	const maxSlots = Number.isInteger(snap.kpis?.max_concurrent) ? snap.kpis.max_concurrent : 48;
	const showCap = maxSlots > 0 && active >= Math.ceil(maxSlots * 0.75);
	const activeLabel = showCap ? `${active}/${maxSlots}` : `${active} live`;
	const activeColor = showCap ? "#fbbf24" : running ? "#4ade80" : idle ? "#60a5fa" : "#71717a";
	const activeKey = `${activeLabel}|${activeColor}|${maxSlots}`;
	if (activeKey !== state.hudActiveKey) {
		state.hudActiveKey = activeKey;
		const activeDial = $("dialActive");
		if (activeDial) {
			activeDial.textContent = "";
			activeDial.appendChild(createProgressRingSvg(active, Math.max(1, maxSlots || Math.max(active, 12)), 17, activeColor));
			const span = document.createElement("span");
			span.textContent = activeLabel;
			activeDial.appendChild(span);
			activeDial.classList.toggle("is-hot", running > 0);
			activeDial.title = maxSlots > 0
				? `${active} active worker(s) (safety breaker: ${maxSlots})`
				: `${active} active worker(s) (unlimited)`;
		}
	}

	const doneKey = `${done}/${total}`;
	if (doneKey !== state.hudDoneKey) {
		state.hudDoneKey = doneKey;
		const doneDial = $("dialDone");
		if (doneDial) {
			doneDial.textContent = "";
			doneDial.appendChild(createProgressRingSvg(done, Math.max(1, total), 17, "#818cf8"));
			const span = document.createElement("span");
			span.textContent = doneKey;
			doneDial.appendChild(span);
		}
	}

	setText($("dialCost"), fmtCost(totalCost));

	const mismatchPill = $("serverMismatchPill");
	if (mismatchPill) {
		const srvVer = typeof snap.server_version === "string" ? snap.server_version : "";
		const verMismatch = Boolean(srvVer && srvVer !== APP_VERSION);
		const stale = Boolean(snap.server_stale);
		const showReload = verMismatch || stale;
		mismatchPill.classList.toggle("hidden", !showReload);
		if (showReload) {
			setText(mismatchPill, verMismatch ? `v${srvVer} ↻` : "Update ↻");
			mismatchPill.title = verMismatch
				? `UI is v${APP_VERSION}, running MCP server is v${srvVer}. Toggle Plugins → pi-orchestrator off/on to reload.`
				: "pi-mcp.cjs updated on disk (auto hot-swaps when idle, or toggle Plugins → pi-orchestrator off/on).";
		}
	}

	setText($("boardTabCount"), state.boardEntries.length > 0 ? String(state.boardEntries.length) : "");
}

// ── LENS 1: RETAINED-MODE SPATIAL CANVAS ─────────────────────────────────────

const CANVAS_LAYOUT_GUIDES = {
	orbit: "Active workers & recent issues orbit the Coordinator · Click any card to inspect or steer",
	hive: "Workers grouped by thread/wave · Click a sprite to inspect, or +N to expand",
	mentions: "Who messaged whom on the shared board · Blue arrows highlight live/replayed traffic",
};

function renderCanvasLegend() {
	const legend = $("canvasLegend");
	legend?.classList.toggle("is-collapsed", state.legendCollapsed);
	$("canvasLegendToggle")?.setAttribute("aria-expanded", String(!state.legendCollapsed));
	setText(legend?.querySelector(".cl-desc"), CANVAS_LAYOUT_GUIDES[state.canvasLayout]);
}

function openThreadMenu(thread, anchor) {
	showHoverCard(null, null);
	const items = (thread.allMembers || thread.members || []).map((member) => {
		const a = getAllAgentsById(typeof member === "string" ? member : member?.agent_id || member?.id);
		if (!a) return null;
		const status = a.status || "Unknown";
		const dot = ["running", "idle", "done"].includes(status) ? status
			: ["timeout", "stalled"].includes(status) ? "timeout"
			: ["error", "verify_failed", "auth_error"].includes(status) ? "error" : "dim";
		return { value: a, label: `@${a.agent_id}`, avatarId: a.agent_id, dot,
			meta: status[0].toUpperCase() + status.slice(1).replace(/_/g, " ") };
	}).filter(Boolean);
	if (!items.length) return;
	openGlassMenu(anchor, items, (a) => openDrawer(a.agent_id, "", a.run_id),
		{ header: thread.name, anchorKey: `hive:${thread.name}:${items[0].value.agent_id}`, focus: true });
}

function syncCanvasLens() {
	const agents = getUniqueAgents();
	const entries = state.boardEntries;
	const maxIdx = Math.max(0, entries.length - 1);
	setReplayCursor(state.replayLive ? maxIdx : state.replayIndex);
	const stepsUpToCursor = entries.length > 0 ? entries.slice(0, state.replayIndex + 1) : [];
	const activeStep = entries[state.replayIndex] || null;

	canvasEngine?.sync({
		agents,
		boardParticipants: getBoardParticipantSet(),
		activeStep,
		stepsUpToCursor,
		layout: state.canvasLayout,
		hideInactive: state.replayMode ? false : state.hideInactive,
		expandAll: state.expandAll,
		replayMode: state.replayMode,
		replayPlaying: state.replayPlaying,
		selectedId: state.drawerAgentId,
	});

	updateCanvasControls(entries, activeStep, agents);
	updateZoomLabel();
}

function updateZoomLabel() {
	if (!canvasEngine) return;
	setText($("zoomPct"), `${Math.round(canvasEngine.getScale() * 100)}%`);
}

function updateCanvasControls(entries, activeStep, agents = getUniqueAgents()) {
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
	const hasLiveWorkers = agents.some(isActiveAgent);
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
					syncCanvasLens();
				});
				right.appendChild(xBtn);
			}
			hdr.append(left, right);

			const md = document.createElement("div");
			md.className = "rsc-body";
			renderRichMarkdown(md, activeStep.message || "", {
				onFileClick: (fp) => openFileInHost(fp, getBoardMessageCwd(activeStep.sender)),
			});
			card.append(hdr, md);
		}
	}

	document.querySelectorAll(".layout-btn").forEach((b) => {
		b.classList.toggle("active", b.dataset.layout === state.canvasLayout);
	});
	const historyBtn = $("optHideInactive");
	const olderIssues = countOlderAttention(agents);
	historyBtn?.classList.toggle("active", !state.hideInactive);
	historyBtn?.setAttribute("aria-pressed", String(!state.hideInactive));
	setText(historyBtn, olderIssues ? `History · ${olderIssues} ${olderIssues === 1 ? "issue" : "issues"}` : "History");
	$("optExpandAll")?.classList.toggle("active", state.expandAll);
	$("mentionsArcCapsule")?.classList.toggle("hidden", state.canvasLayout === "hive");
	renderCanvasLegend();
}

// ── LENS 2: PERFETTO TIMELINE (FINGERPRINT-GUARDED) ───────────────────────────

function renderTimelineLens(force = false) {
	const mount = $("timelineMount");
	if (!mount) return;

	document.querySelectorAll(".tl-range-btn").forEach((b) => {
		b.classList.toggle("active", b.dataset.tlrange === state.timelineRange);
	});
	document.querySelectorAll(".tl-zoom-btn").forEach((b) => {
		b.classList.toggle("active", Number(b.dataset.tlzoom) === state.timelineZoom);
	});

	const runs = getAllRuns();
	const now = Date.now();
	const lastHour = state.timelineRange === "1h" || state.timelineRange === "hour";
	const key = JSON.stringify({
		r: state.timelineRange,
		z: state.timelineZoom,
		w: mount.clientWidth,
		b: [state.boardGen, state.boardRev],
		clock: runs.some(isActiveAgent) ? Math.floor(now / 5000) : 0,
		spans: runs.map((a) => {
			const end = Date.parse(a.ended_at || a.updated_at || "") || (Date.parse(a.started_at || "") + (a.elapsed_ms || 5000));
			return [a.agent_id, a.run_id, workspaceKeyForAgent(a), a.board_id, a.status, a.turns, a.tool_calls,
				a.cost_usd, a.started_at, a.updated_at, a.ended_at, isActiveAgent(a) ? 0 : a.elapsed_ms,
				lastHour && !isActiveAgent(a) && end >= now - 3_600_000];
		}),
	});
	if (!force && key === state.timelineKey) return;
	state.timelineKey = key;
	showHoverCard(null, null);

	renderTimelineView(mount, {
		allRuns: runs,
		boardEntries: state.boardEntries,
		boardId: state.selectedBoardId,
		workspaceKeyForAgent,
		timeRange: state.timelineRange,
		zoom: state.timelineZoom,
		onSelectAgent: (id, runId) => openDrawer(id, "", runId),
		onHoverAgent: (agent, pos) => showHoverCard(agent, pos),
	});
}

// ── LENS 3: TERRITORY TREEMAP (FINGERPRINT-GUARDED) ──────────────────────────

function renderTerritoryLens(force = false) {
	const mount = $("territoryMount");
	if (!mount) return;
	const cache = getSnapshotCache();
	const agents = state.selectedWorkspace ? getUniqueAgents() : [
		...Array.from(cache.byWorkspace.values()).flatMap((projection) => projection.agents),
		...makeRunProjection(cache.allRuns.filter((a) => !workspaceKeyForAgent(a))).agents,
	];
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
			for (const p of a.allow_write) {
				const repo = workspaceKeyForAgent(a);
				const path = normalizeRepoPath(p);
				ownedSet.add(JSON.stringify([repo, /^[a-z]:\/|^\/\//i.test(repo) ? path.toLowerCase() : path]));
			}
		}
	}
	$("terrMetricGroup")?.classList.toggle("hidden", state.territoryMode === "files");
	setText($("terrSummary"), `${ownedSet.size} owned files · ${activeWriters} live writer${activeWriters === 1 ? "" : "s"}`);

	const key = JSON.stringify({
		m: state.territoryMode,
		mt: state.territoryMetric,
		w: mount.clientWidth,
		agents: agents.map((a) => [a.agent_id, a.run_id, workspaceKeyForAgent(a), a.status, a.turns,
			a.cost_usd, a.elapsed_ms, a.tool_calls, a.allow_write]),
	});
	if (!force && key === state.territoryKey) return;
	state.territoryKey = key;

	renderTerritoryView(mount, {
		agents,
		mode: state.territoryMode,
		metric: state.territoryMetric,
		workspaceKeyForAgent,
		onSelectAgent: (id, tab, runId) => openDrawer(id, tab, runId),
		onOpenFile: (path, cwd) => openFileInHost(path, cwd),
		onHoverAgent: (agent, pos) => showHoverCard(agent, pos),
	});
}

// ── LENS 4: APPEND-ONLY DELTA BOARD FEED (ZERO SELECTION / SCROLL LOSS!) ─────

function getBoardParticipantsList() {
	const participants = new Set(["coordinator"]);
	for (const a of getRunsOnSelectedBoard()) participants.add(a.agent_id);
	for (const e of state.boardEntries) {
		if (e.sender) participants.add(e.sender);
		for (const m of e.mentions || []) if (m !== "all") participants.add(m);
	}
	return Array.from(participants);
}

function getRunsOnSelectedBoard() {
	const board = state.selectedBoardId.toLowerCase();
	return board ? getAllRuns().filter((a) => a.board_id?.toLowerCase() === board) : [];
}

function getBoardAuthors(runs = getRunsOnSelectedBoard()) {
	const authors = new Map();
	const latest = getSnapshotCache().agentsById;
	for (const a of runs) {
		const id = a.agent_id.toLowerCase();
		if (id === "system" || id === "coordinator") continue;
		if (!authors.has(id)) authors.set(id, a);
		else if (authors.get(id) && workspaceKeyForAgent(authors.get(id)) !== workspaceKeyForAgent(a)) authors.set(id, null);
	}
	for (const [id, a] of authors) {
		// With no run ID, the server can only return its current run for this name.
		if (a && !a.run_id && a !== latest.get(id)) authors.set(id, null);
	}
	return authors;
}

function getBoardMessageCwd(sender) {
	const boardRuns = getRunsOnSelectedBoard();
	const author = getBoardAuthors(boardRuns).get(String(sender || "").toLowerCase());
	const repos = new Set(boardRuns.map(workspaceKeyForAgent));
	return author?.cwd || (repos.size === 1 ? boardRuns[0]?.cwd : "") || "";
}

function boardIsNearBottom(feed) {
	return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 48;
}

function renderBoardJump() {
	const button = $("boardJumpNew");
	const n = state.unreadBoardCount;
	button?.classList.toggle("hidden", n === 0);
	setText(button, n ? `↓ ${n} new ${n === 1 ? "message" : "messages"}` : "");
}

function jumpToLatestBoardPost(feed = $("boardFeed")) {
	if (!feed) return;
	feed.scrollTop = feed.scrollHeight;
	state.boardNearBottom = true;
	state.unreadBoardCount = 0;
	renderBoardJump();
}

function matchesBoardFilter(e, from = state.boardFrom.toLowerCase(), to = state.boardTo.toLowerCase(),
	q = state.boardSearch.trim().toLowerCase()) {
	if (from && String(e.sender || "coordinator").toLowerCase() !== from) return false;
	if (to && !(e.mentions || []).some((m) => m.toLowerCase() === to || m.toLowerCase() === "all")) return false;
	return !q || `${e.sender} ${(e.mentions || []).join(" ")} ${e.message}`.toLowerCase().includes(q);
}

function recordBoardArrivals(additions) {
	const feed = $("boardFeed");
	if (state.lens === "board" && feed) state.boardNearBottom = boardIsNearBottom(feed);
	if ((!state.boardFollow || !state.boardNearBottom) && state.boardRev !== 0) {
		state.unreadBoardCount += additions.filter((e) => matchesBoardFilter(e)).length;
		renderBoardJump();
	}
}

function boardEntryKey(entry) {
	return entry?.id ?? entry ?? null;
}

let boardRows = new Map();
let boardNotice = null;

function updatePostAuthorButton(button, authors) {
	const sender = button.dataset.sender;
	const author = authors.get(sender);
	const session = !author ? getSessionForHandle(sender, state.selectedBoardId) : null;
	button.disabled = !author && !session;
	button.onclick = button.disabled ? null : () => {
		const liveAuthor = getBoardAuthors().get(sender);
		if (liveAuthor) {
			openDrawer(liveAuthor.agent_id, "", liveAuthor.run_id);
			return;
		}
		const liveSession = getSessionForHandle(sender, state.selectedBoardId);
		if (liveSession) openSessionDrawer(liveSession);
	};

	const row = button.closest?.(".post-row");
	const who = row?.querySelector?.(".post-who");
	if (who) {
		who.querySelectorAll(".origin-pill, .origin-jump-btn").forEach((el) => el.remove());
		const origin = session?.origin || (author ? {
			client: author.origin?.client || "pi",
			session_id: author.origin?.session_id || author.run_id || author.agent_id,
			session_title: author.origin?.session_title,
			deep_link: author.origin?.deep_link,
			web_url: author.origin?.web_url,
			transcript_path: author.origin?.transcript_path || author.events_path || author.session_file || "",
		} : null);
		if (origin && sender !== "system") {
			const anchor = who.querySelector(".post-sender")?.nextSibling || null;
			const pill = makeOriginPill(origin);
			if (pill) who.insertBefore(pill, anchor);
			const jumpBtn = makeOriginJumpButton(session?.handle || author?.agent_id || sender, origin, session?.workspace || author?.cwd || getBoardMessageCwd(sender));
			if (jumpBtn) who.insertBefore(jumpBtn, anchor);
		}
	}
}

function inferLockFactFromEntry(entry) {
	if (entry?.facts?.lock?.resource && entry?.facts?.lock?.action) return entry.facts.lock;
	const clean = String(entry?.message || "").replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]+`/g, " ");
	const re = /\b([A-Z][A-Z0-9_]{1,39})_(CLAIM|FREE|RELEASE)\b/g;
	const byRes = new Map();
	let m = re.exec(clean);
	while (m !== null) {
		const res = m[1].toLowerCase();
		const act = m[2].toUpperCase() === "CLAIM" ? "claim" : "release";
		if (!byRes.has(res)) byRes.set(res, new Set());
		byRes.get(res).add(act);
		m = re.exec(clean);
	}
	if (byRes.size !== 1) return null;
	const [[resource, actions]] = byRes.entries();
	if (actions.size !== 1) return null;
	return { resource, action: Array.from(actions)[0] };
}

function foldBoardLocks(entries, resetFromLocks = null) {
	if (Array.isArray(resetFromLocks)) {
		state.boardLocks = new Map();
		for (const lk of resetFromLocks) {
			if (lk?.resource) state.boardLocks.set(String(lk.resource).toLowerCase(), lk);
		}
		return;
	}
	for (const e of entries) {
		const lock = inferLockFactFromEntry(e);
		if (!lock) continue;
		const key = lock.resource.toLowerCase();
		if (lock.action === "claim") {
			state.boardLocks.set(key, {
				resource: key,
				holder: String(e.sender || "coordinator"),
				ts: e.ts || "",
				seq: e.seq,
			});
		} else if (lock.action === "release") {
			state.boardLocks.delete(key);
		}
	}
}

function renderBoardLocksBar(authors) {
	const bar = $("boardLocksBar");
	if (!bar) return;
	const locks = Array.from(state.boardLocks.values());
	const locksKey = JSON.stringify(locks.map((l) => [l.resource, l.holder, l.ts]));
	if (locksKey === state.boardLocksKey) return;
	state.boardLocksKey = locksKey;
	if (locks.length === 0) {
		bar.classList.add("hidden");
		bar.textContent = "";
		return;
	}
	bar.classList.remove("hidden");
	bar.textContent = "";
	const lbl = document.createElement("span");
	lbl.className = "locks-bar-lbl";
	lbl.textContent = "Active locks";
	bar.appendChild(lbl);
	for (const lk of locks) {
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = "lock-pill";
		btn.title = `Held by @${lk.holder}${lk.ts ? ` since ${fmtClock(lk.ts)}` : ""} — click to inspect`;
		const dot = document.createElement("span");
		dot.className = "lock-dot";
		dot.setAttribute("aria-hidden", "true");
		const txt = document.createElement("span");
		txt.textContent = `${lk.resource.toUpperCase()} · @${lk.holder}`;
		btn.append(dot, txt);
		btn.addEventListener("click", () => {
			const h = String(lk.holder || "").toLowerCase();
			const liveAuthor = authors.get(h);
			if (liveAuthor) openDrawer(liveAuthor.agent_id, "", liveAuthor.run_id);
			else {
				const sess = getSessionForHandle(h, state.selectedBoardId);
				if (sess) openSessionDrawer(sess);
			}
		});
		bar.appendChild(btn);
	}
}

function buildFactsChipsEl(facts, sender) {
	if (!facts || typeof facts !== "object") return null;
	const wrap = document.createElement("div");
	wrap.className = "post-facts";
	if (facts.sha) {
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = "fact-chip fact-sha";
		btn.title = "Copy commit SHA";
		btn.textContent = `sha ${facts.sha}`;
		btn.addEventListener("click", () => {
			void navigator.clipboard?.writeText?.(facts.sha).then(() => showToast(`Copied ${facts.sha}`)).catch(() => {});
		});
		wrap.appendChild(btn);
	}
	if (facts.tests) {
		const pill = document.createElement("span");
		const low = String(facts.tests).toLowerCase();
		const isFail = /\bfail|\berr/i.test(low) && !/\b0\s*fail|\b0\s*err/i.test(low);
		const isPass = !isFail && /\bpass|\bok\b/i.test(low);
		pill.className = `fact-chip ${isFail ? "fact-fail" : isPass ? "fact-pass" : "fact-meta"}`;
		pill.textContent = facts.tests;
		wrap.appendChild(pill);
	}
	if (facts.lock && facts.lock.resource && facts.lock.action) {
		const pill = document.createElement("span");
		const claimed = facts.lock.action === "claim";
		pill.className = `fact-chip ${claimed ? "fact-lock-claim" : "fact-lock-release"}`;
		pill.textContent = `${facts.lock.resource.toUpperCase()} ${claimed ? "claimed" : "released"}`;
		wrap.appendChild(pill);
	}
	if (Array.isArray(facts.files)) {
		const cwd = getBoardMessageCwd(sender);
		for (const fp of facts.files.slice(0, 8)) {
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = "fact-chip fact-file";
			btn.title = `Open ${fp}`;
			btn.textContent = fp;
			btn.addEventListener("click", () => openFileInHost(fp.replace(/:\d+(?:-\d+)?$/, ""), cwd));
			wrap.appendChild(btn);
		}
	}
	if (facts.metrics && typeof facts.metrics === "object") {
		for (const [k, v] of Object.entries(facts.metrics).slice(0, 8)) {
			const pill = document.createElement("span");
			pill.className = "fact-chip fact-metric";
			pill.textContent = `${k}=${v}`;
			wrap.appendChild(pill);
		}
	}
	return wrap.childElementCount > 0 ? wrap : null;
}

function buildPostRowEl(e, globalIdx, authors) {
	const row = document.createElement("article");
	row.className = "post-row";
	const avBtn = document.createElement("button");
	avBtn.type = "button";
	avBtn.className = "post-av-btn";
	avBtn.dataset.sender = String(e.sender || "coordinator").toLowerCase();
	avBtn.setAttribute("aria-label", `Inspect @${e.sender || "coordinator"}`);
	avBtn.appendChild(createAvatarSvg(e.sender || "coordinator", 26));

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
	const message = e.message || "";
	renderRichMarkdown(content, message, { onFileClick: (fp) => openFileInHost(fp, getBoardMessageCwd(e.sender)) });

	body.append(head, content);
	const factsEl = buildFactsChipsEl(e.facts, e.sender);
	if (factsEl) body.appendChild(factsEl);
	if (message.length > 320 || message.split(/\r?\n/, 6).length > 5) {
		const toggle = document.createElement("button");
		toggle.type = "button";
		toggle.className = "post-toggle";
		const setExpanded = (expanded) => {
			content.classList.toggle("is-clamped", !expanded);
			toggle.setAttribute("aria-expanded", String(expanded));
			toggle.textContent = expanded ? "Show less" : "Show more";
		};
		setExpanded(false);
		toggle.addEventListener("click", () => setExpanded(content.classList.contains("is-clamped")));
		body.appendChild(toggle);
	}
	row.append(avBtn, body);
	updatePostAuthorButton(avBtn, authors);
	return row;
}

function renderBoardLens() {
	const authors = getBoardAuthors();
	const entries = state.boardEntries;
	const pList = getBoardParticipantsList();

	setText($("boardFromBtn"), state.boardFrom ? `From ${state.boardFrom} ▾` : "From anyone ▾");
	setText($("boardToBtn"), state.boardTo ? `To ${state.boardTo} ▾` : "To anyone ▾");
	renderBoardLocksBar(authors);

	const counts = new Map();
	for (const e of entries) {
		const s = String(e.sender || "coordinator");
		counts.set(s, (counts.get(s) || 0) + 1);
	}
	const chips = pList.map((name) => [name, counts.get(name) || 0])
		.filter(([name, count]) => count || name === "coordinator" || isActiveAgent(authors.get(name.toLowerCase())));
	const chipsKey = JSON.stringify([state.boardFrom, chips]);
	if (chipsKey !== state.boardChipsKey) {
		state.boardChipsKey = chipsKey;
		const chipsEl = $("boardChips");
		if (chipsEl) {
			chipsEl.textContent = "";
			for (const [name, c] of chips) {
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
	}

	const feed = $("boardFeed");
	const q = state.boardSearch.trim().toLowerCase();
	const from = state.boardFrom.toLowerCase();
	const to = state.boardTo.toLowerCase();
	const key = JSON.stringify([state.boardGen, state.boardRev, state.boardError, from, to, q]);
	if (!feed) return;
	const sessionsSig = (state.snapshot?.sessions || []).map((s) => `${s.handle}:${s.board_id}:${s.state}:${s.origin?.client || ""}:${s.origin?.deep_link || ""}`);
	const authorsKey = JSON.stringify([Array.from(authors, ([id, a]) => [id, Boolean(a), a?.events_path || a?.session_file || ""]), sessionsSig]);
	if (authorsKey !== state.boardAuthorsKey) {
		state.boardAuthorsKey = authorsKey;
		for (const row of boardRows.values()) updatePostAuthorButton(row.firstElementChild, authors);
	}
	if (key === state.boardRenderedKey) return;
	state.boardRenderedKey = key;
	const shouldFollow = state.boardFollow && state.boardNearBottom;
	const nextRows = new Map();
	entries.forEach((entry, index) => {
		if (!matchesBoardFilter(entry, from, to, q)) return;
		const id = boardEntryKey(entry);
		if (!nextRows.has(id)) nextRows.set(id, boardRows.get(id) || buildPostRowEl(entry, index + 1, authors));
	});
	for (const [id, row] of boardRows) {
		if (!nextRows.has(id)) row.remove();
	}
	boardRows = nextRows;
	boardNotice?.remove();
	boardNotice = null;
	let cursor = feed.firstChild;
	let inserted = false;
	for (const row of boardRows.values()) {
		if (row === cursor) cursor = row.nextSibling;
		else {
			feed.insertBefore(row, cursor);
			inserted = true;
		}
	}
	if (state.boardError || boardRows.size === 0) {
		boardNotice = document.createElement("div");
		boardNotice.className = state.boardError ? "d-err-box" : "empty-lens";
		boardNotice.textContent = state.boardError ? `Board poll error: ${state.boardError}`
			: !state.selectedBoardId ? "No active swarm board for this workspace."
			: from || to || q ? "No board messages match the current filters." : "No board messages yet.";
		feed.prepend(boardNotice);
	}
	if (inserted && shouldFollow) jumpToLatestBoardPost(feed);
	else state.boardNearBottom = boardIsNearBottom(feed);
}

// ── DELTA-GUARDED SLIDE-OVER INSPECTOR DRAWER ────────────────────────────────

function historicalChip() {
	const chip = document.createElement("span");
	chip.className = "status-pill st-historical";
	chip.textContent = "Historical run (read-only)";
	return chip;
}

function updateDrawerTabs() {
	document.querySelectorAll(".drawer-tab").forEach((b) => {
		b.classList.toggle("active", b.dataset.dtab === state.drawerTab);
	});
}

function openSessionDrawer(session) {
	if (!session || !session.handle) return;
	const reqGen = ++state.drawerGen;
	clearTimeout(state.drawerCloseTimer);
	state.drawerCloseTimer = null;
	clearDrawerAbort();
	showHoverCard(null, null);
	closeGlassMenu();
	setHelpOpen(false);

	state.drawerAgentId = "";
	state.drawerRunId = "";
	state.drawerIsHistorical = false;
	state.drawerSession = session;
	state.detail = null;
	state.drawerHeaderKey = "";
	state.drawerBodyKey = "";

	document.querySelector(".drawer-tabs")?.classList.add("hidden");
	const footer = $("drawerFooter");
	setText(footer, "");
	footer?.classList.add("hidden");

	const bd = $("drawerBackdrop");
	bd?.classList.remove("hidden");
	requestAnimationFrame(() => {
		if (reqGen === state.drawerGen) bd?.classList.add("open");
	});
	renderSessionDrawer();
	if (state.lens === "canvas") syncCanvasLens();
}

function renderSessionDrawer() {
	const base = state.drawerSession;
	if (!base) return;
	const fresh = getSessionForHandle(base.handle, base.board_id || state.selectedBoardId) || base;
	state.drawerSession = fresh;
	const origin = fresh.origin || { client: state.snapshot?.mcp_client || "" };

	const hKey = JSON.stringify(["session", fresh.conversation_id, fresh.handle, fresh.state, fresh.watcher_alive, origin]);
	if (hKey !== state.drawerHeaderKey) {
		state.drawerHeaderKey = hKey;
		const header = $("drawerHeaderInfo");
		if (header) {
			header.textContent = "";
			header.appendChild(createAvatarSvg(fresh.handle, 30));
			const meta = document.createElement("div");
			meta.className = "dh-meta";
			const top = document.createElement("div");
			top.className = "dh-name";
			const identity = document.createElement("span");
			identity.className = "dh-identity";
			identity.textContent = `@${fresh.handle}`;
			top.appendChild(identity);
			const st = document.createElement("span");
			st.className = `status-pill ${fresh.state === "active" ? "st-running" : "st-done"}`;
			st.textContent = fresh.state || "active";
			top.appendChild(st);
			const pill = makeOriginPill(origin);
			if (pill) top.appendChild(pill);
			const jumpBtn = makeOriginJumpButton(fresh.handle, origin, fresh.workspace || "");
			if (jumpBtn) top.appendChild(jumpBtn);
			const sub = document.createElement("div");
			sub.className = "dh-sub";
			const parts = [
				"council session",
				fresh.watcher_alive ? `watcher pid ${fresh.watcher_pid || "live"}` : "watcher offline",
				fresh.board_id ? `board:${fresh.board_id}` : "",
			].filter(Boolean);
			sub.textContent = parts.join(" · ");
			meta.append(top, sub);
			header.appendChild(meta);
		}
	}

	const myPosts = state.boardEntries
		.filter((e) => String(e.sender || "").toLowerCase() === String(fresh.handle || "").toLowerCase())
		.slice(-10)
		.reverse();
	const bKey = JSON.stringify(["session-body", hKey, myPosts.map((p) => p.id || p.seq)]);
	const body = $("drawerBody");
	if (body && bKey !== state.drawerBodyKey) {
		state.drawerBodyKey = bKey;
		body.textContent = "";

		const actions = document.createElement("div");
		actions.className = "d-toolbar";
		const mkBtn = (label, fn, cls = "action-btn") => {
			const b = document.createElement("button");
			b.type = "button";
			b.className = cls;
			b.textContent = label;
			b.addEventListener("click", fn);
			return b;
		};
		if (origin.web_url && /^https?:\/\//i.test(origin.web_url)) {
			actions.appendChild(mkBtn(`Open in ${formatOriginClient(origin.client) || "Tool"} ↗`, async () => {
				try { await app.openLink({ url: origin.web_url }); } catch { await copyOriginText(origin.web_url, `Copied ${origin.web_url}`); }
			}, "action-btn primary"));
		}
		if (origin.transcript_path) {
			actions.appendChild(mkBtn("Open transcript ↗", () => openFileInHost(origin.transcript_path, fresh.workspace || ""), "action-btn primary"));
		}
		if (origin.deep_link) {
			actions.appendChild(mkBtn("Copy conversation:// link", () => copyOriginText(`[@${fresh.handle}](${origin.deep_link})`, `Copied [@${fresh.handle}](${origin.deep_link})`)));
		}
		actions.appendChild(mkBtn(`Mention @${fresh.handle}`, () => {
			closeDrawer();
			switchLens("board");
			const inp = $("composerInput");
			if (inp) {
				const prefix = `@${fresh.handle} `;
				if (!inp.value.startsWith(prefix)) inp.value = prefix + inp.value;
				inp.focus();
				resizeBoardComposer();
			}
		}));
		body.appendChild(actions);

		const kv = document.createElement("div");
		kv.className = "d-kv";
		const rows = [
			["Origin", formatOriginClient(origin.client) || "Unknown"],
			["Session Title", origin.session_title || "—"],
			["Session URI", origin.deep_link || origin.session_id || fresh.conversation_id || "—"],
			["State", fresh.state || "active"],
			["Watcher", fresh.watcher_alive ? `Live (PID ${fresh.watcher_pid || "?"})` : "Not attached"],
			["Board", fresh.board_id || "—"],
			["Workspace", fresh.workspace || "—"],
			["Updated", fresh.updated_at ? fmtClock(fresh.updated_at) : "—"],
		];
		for (const [k, v] of rows) {
			const r = document.createElement("div");
			r.className = "d-kv-row";
			const kEl = document.createElement("span");
			kEl.className = "d-kv-k";
			kEl.textContent = k;
			const vEl = document.createElement("span");
			vEl.className = "d-kv-v";
			vEl.textContent = String(v);
			r.append(kEl, vEl);
			kv.appendChild(r);
		}
		body.appendChild(kv);

		const heading = document.createElement("div");
		heading.className = "ev-sum";
		heading.textContent = `Recent Board posts (${myPosts.length})`;
		body.appendChild(heading);

		if (myPosts.length === 0) {
			const empty = document.createElement("div");
			empty.className = "d-empty";
			empty.textContent = `No recent Board posts from @${fresh.handle}.`;
			body.appendChild(empty);
		} else {
			const list = document.createElement("div");
			list.className = "d-timeline";
			for (const p of myPosts) {
				const row = document.createElement("div");
				row.className = "ev-row";
				const sum = document.createElement("div");
				sum.className = "ev-sum";
				sum.textContent = `#${p.seq || "?"} · ${fmtClock(p.ts)}${p.mentions?.length ? ` → ${p.mentions.map((m) => `@${m}`).join(" ")}` : ""}`;
				const det = document.createElement("div");
				det.className = "d-result-md";
				renderRichMarkdown(det, p.message || "", { onFileClick: (fp) => openFileInHost(fp, fresh.workspace || "") });
				row.append(sum, det);
				list.appendChild(row);
			}
			body.appendChild(list);
		}
	}
}

function openDrawer(agentId, preferredTab = "", runId = "") {
	if (!agentId) return;
	const known = getAllAgentsById(agentId);
	if (!known && !runId) {
		const session = getSessionForHandle(agentId, state.selectedBoardId);
		if (session) {
			openSessionDrawer(session);
			return;
		}
		if (agentId.toLowerCase() === "coordinator") return;
	}
	if (agentId.toLowerCase() === "coordinator") return;
	const reqGen = ++state.drawerGen;
	clearTimeout(state.drawerCloseTimer);
	state.drawerCloseTimer = null;
	clearDrawerAbort();
	showHoverCard(null, null);
	closeGlassMenu();
	setHelpOpen(false);
	const latest = getSnapshotCache().agentsById.get(agentId.toLowerCase());
	const isHistorical = Boolean(runId && (latest?.from_disk || runId !== latest?.run_id));
	const smartTab = preferredTab || (isHistorical || !isActiveAgent(runId ? latest : known) ? "result" : "timeline");

	state.drawerSession = null;
	state.drawerAgentId = agentId;
	state.drawerRunId = runId || known?.run_id || "";
	state.drawerIsHistorical = isHistorical;
	state.drawerTab = smartTab;
	state.detail = null;
	state.eventsOffset = 0;
	state.eventsList = [];
	state.streamTail = "";
	state.resultText = "";
	state.drawerHeaderKey = "";
	state.drawerBodyKey = "";

	document.querySelector(".drawer-tabs")?.classList.remove("hidden");
	const header = $("drawerHeaderInfo");
	setText(header, `Loading ${agentId}…`);
	if (isHistorical) header?.appendChild(historicalChip());
	setText($("drawerBody"), "");
	const footer = $("drawerFooter");
	setText(footer, "");
	footer?.classList.add("hidden");
	updateDrawerTabs();
	const bd = $("drawerBackdrop");
	bd?.classList.remove("hidden");
	requestAnimationFrame(() => {
		if (reqGen === state.drawerGen) bd?.classList.add("open");
	});

	if (state.lens === "canvas") syncCanvasLens();
	return refreshDrawerDetail(smartTab === "diff");
}

function closeDrawer() {
	const reqGen = ++state.drawerGen;
	state.drawerAgentId = "";
	state.drawerRunId = "";
	state.drawerSession = null;
	state.detail = null;
	clearDrawerAbort();
	clearTimeout(state.drawerCloseTimer);
	const bd = $("drawerBackdrop");
	bd?.classList.remove("open");
	state.drawerCloseTimer = setTimeout(() => {
		if (reqGen !== state.drawerGen) return;
		state.drawerCloseTimer = null;
		bd?.classList.add("hidden");
	}, 160);
	if (state.lens === "canvas") syncCanvasLens();
}

function refreshDrawerDetail(includeDiff = false) {
	if (!state.drawerAgentId) return;
	const reqGen = state.drawerGen;
	const wantDiff = includeDiff || state.drawerTab === "diff";
	const pending = state.drawerFetching;
	if (pending) {
		if (pending.gen === reqGen && (!wantDiff || pending.wantDiff)) return pending.promise;
		// Coalesce a newer drawer or a diff tab opened during a non-diff fetch.
		return pending.promise.then(() => {
			if (reqGen === state.drawerGen) return refreshDrawerDetail(state.drawerTab === "diff");
		});
	}
	const reqAgent = state.drawerAgentId;
	const reqRun = state.drawerRunId;
	const offset = state.eventsOffset;
	const promise = Promise.resolve().then(async () => {
		if (reqGen !== state.drawerGen) return;
		try {
			const res = await app.callServerTool({
				name: "pi_ui_worker_detail",
				arguments: { agent_id: reqAgent, run_id: reqRun || undefined, events_offset: offset, include_diff: wantDiff },
			});
			if (reqGen !== state.drawerGen) return;
			const sc = res?.structuredContent;
			if (res?.isError || !sc?.agent || sc.error) {
				throw new Error(sc?.error || res?.content?.[0]?.text || "Worker detail unavailable");
			}
			if ((sc.agent.agent_id || "").toLowerCase() !== reqAgent.toLowerCase() || (reqRun && sc.agent.run_id !== reqRun)) {
				throw new Error("The requested run is no longer available.");
			}
			if (!reqRun && sc.agent.run_id) state.drawerRunId = sc.agent.run_id;
			if (sc.agent.from_disk) state.drawerIsHistorical = true;
			const detail = !wantDiff && state.detail?.git ? { ...sc, git: state.detail.git } : sc;
			applyDrawerDetail(detail, offset);
			renderDrawer();
		} catch (err) {
			if (reqGen !== state.drawerGen || state.detail) return;
			setText($("drawerBody"), err?.message || "Worker detail unavailable");
		}
	}).finally(() => { state.drawerFetching = null; });
	state.drawerFetching = { gen: reqGen, wantDiff, promise };
	return promise;
}

function applyDrawerDetail(detail, offset) {
	const prev = state.detail;
	let changed = !prev || detail.stream_chars !== prev.stream_chars || detail.stderr_tail !== prev.stderr_tail
		|| detail.git?.diff_patch !== prev.git?.diff_patch || detail.git?.diff_stat !== prev.git?.diff_stat
		|| detail.git?.files_changed?.join("\n") !== prev.git?.files_changed?.join("\n")
		|| detail.artifacts?.length !== prev.artifacts?.length
		|| detail.artifacts?.some((art, i) => art.path !== prev.artifacts?.[i]?.path || art.dataUrl !== prev.artifacts?.[i]?.dataUrl);
	state.detail = detail;
	if (Array.isArray(detail.events)) {
		const events = detail.events.filter((event) => event.offset == null || event.offset >= offset);
		if (events.length) {
			state.eventsList = state.eventsList.concat(events).slice(-500);
			state.eventsRev++;
		}
	}
	if (Number.isFinite(detail.next_events_offset)) state.eventsOffset = Math.max(offset, detail.next_events_offset);
	if (detail.stream_tail) {
		state.streamTail = (state.streamTail + detail.stream_tail).slice(-16384);
		changed = true;
	}
	if (typeof detail.result === "string" && (!detail.partial_result || detail.result.length >= state.resultText.length)
		&& detail.result !== state.resultText) {
		state.resultText = detail.result;
		changed = true;
	}
	if (changed) state.detailRev++;
}

function getMutableDrawerAgent(gen = state.drawerGen) {
	const detailAgent = state.detail?.agent;
	if (gen !== state.drawerGen || !detailAgent || state.drawerIsHistorical || !state.drawerRunId) return null;
	const latest = getSnapshotCache().agentsById.get(state.drawerAgentId.toLowerCase());
	if (!latest || latest.from_disk || latest.run_id !== state.drawerRunId || detailAgent.run_id !== latest.run_id) return null;
	return latest;
}

function canActOnDrawerAgent(agent) {
	return canPostToBoard() && Boolean(agent?.board_id)
		&& agent.board_id.toLowerCase() === state.selectedBoardId.toLowerCase();
}

function updateDrawerAbortButton(button = $("drawerAbort")) {
	const confirming = state.drawerAbortTimer !== null;
	button?.classList.toggle("confirming", confirming);
	setText(button, confirming ? `Confirm abort ${state.drawerAgentId}?` : "Abort worker");
}

function clearDrawerAbort() {
	clearTimeout(state.drawerAbortTimer);
	state.drawerAbortTimer = null;
	updateDrawerAbortButton();
}

function handleDrawerAbort(gen) {
	if (gen !== state.drawerGen) return;
	const agent = getMutableDrawerAgent(gen);
	if (!canActOnDrawerAgent(agent) || !isActiveAgent(agent) || state.drawerTab !== "guardrails") {
		clearDrawerAbort();
		return;
	}
	if (state.drawerAbortTimer !== null) {
		clearDrawerAbort();
		void runUiAction({ action: "abort", agent_id: agent.agent_id });
	} else {
		state.drawerAbortTimer = setTimeout(clearDrawerAbort, 4000);
		updateDrawerAbortButton();
	}
}

function ensureDrawerTimeline(body) {
	let bar = body.querySelector(".d-toolbar");
	let list = body.querySelector(".d-timeline");
	if (!list) {
		bar = document.createElement("div");
		bar.className = "d-toolbar";
		for (const filter of ["all", "tools", "output", "errors"]) {
			const b = document.createElement("button");
			b.type = "button";
			b.className = "mini-pill";
			b.dataset.eventFilter = filter;
			b.textContent = filter[0].toUpperCase() + filter.slice(1);
			b.addEventListener("click", () => {
				state.timelineFilter = filter;
				renderDrawer();
			});
			bar.appendChild(b);
		}
		const input = document.createElement("input");
		input.type = "search";
		input.className = "mini-search";
		input.placeholder = "Filter events…";
		input.setAttribute("aria-label", "Filter events");
		input.value = state.timelineSearch;
		input.addEventListener("input", () => {
			state.timelineSearch = input.value;
			renderDrawer();
		});
		bar.appendChild(input);
		list = document.createElement("div");
		list.className = "d-timeline";
		body.replaceChildren(bar, list);
	}
	for (const btn of bar.querySelectorAll("[data-event-filter]")) {
		btn.classList.toggle("active", btn.dataset.eventFilter === state.timelineFilter);
	}
	return list;
}

function renderDrawer() {
	if (state.drawerSession) {
		renderSessionDrawer();
		return;
	}
	if (!state.drawerAgentId) return;
	updateDrawerTabs();
	const d = state.detail;
	const a = d?.agent;
	if (!a) return;
	const gen = state.drawerGen;
	const latest = getSnapshotCache().agentsById.get(state.drawerAgentId.toLowerCase());
	if (latest?.run_id && state.drawerRunId && latest.run_id !== state.drawerRunId) state.drawerIsHistorical = true;
	const mutableAgent = getMutableDrawerAgent(gen);
	const showCloseControls = canActOnDrawerAgent(mutableAgent) && isActiveAgent(mutableAgent);
	if (!showCloseControls) clearDrawerAbort();

	const workerOrigin = a.origin || {
		client: "pi",
		session_id: a.run_id || a.agent_id,
		transcript_path: a.events_path || a.session_file || "",
	};
	// Delta-guarded Drawer Header
	const hKey = `${a.agent_id}|${a.status}|${a.turns}|${a.tool_calls}|${a.cost_usd}|${Math.floor((a.elapsed_ms || 0) / 1000)}|${state.drawerIsHistorical}|${workerOrigin.client || ""}|${workerOrigin.transcript_path || ""}`;
	if (hKey !== state.drawerHeaderKey) {
		state.drawerHeaderKey = hKey;
		const header = $("drawerHeaderInfo");
		if (header) {
			header.textContent = "";
			header.appendChild(createAvatarSvg(a.agent_id, 30));
			const meta = document.createElement("div");
			meta.className = "dh-meta";
			const top = document.createElement("div");
			top.className = "dh-name";
			const identity = document.createElement("span");
			identity.className = "dh-identity";
			identity.textContent = `@${a.agent_id}`;
			top.appendChild(identity);
			const badge = document.createElement("span");
			badge.className = `status-pill st-${a.status || "stopped"}`;
			badge.textContent = a.status || "stopped";
			top.appendChild(badge);
			const oPill = makeOriginPill(workerOrigin);
			if (oPill) top.appendChild(oPill);
			const oJump = makeOriginJumpButton(a.agent_id, workerOrigin, a.worktree || a.cwd || "");
			if (oJump) top.appendChild(oJump);
			if (state.drawerIsHistorical) top.appendChild(historicalChip());
			const sub = document.createElement("div");
			sub.className = "dh-sub";
			sub.textContent = `${a.model || "auto"} · ${a.turns || 0}t · ${a.tool_calls || 0} tools · ${fmtCost(a.cost_usd)} · ${fmtDur(a.elapsed_ms)}`;
			meta.append(top, sub);
			header.appendChild(meta);
		}
	}

	// Keep the timeline toolbar mounted even when the event list changes.
	const bodyKey = JSON.stringify({
		id: a.agent_id,
		tab: state.drawerTab,
		st: a.status,
		err: a.error || "",
		detailRev: state.detailRev,
		evRev: state.drawerTab === "timeline" ? state.eventsRev : 0,
		filter: state.drawerTab === "timeline" ? [state.timelineFilter, state.timelineSearch] : null,
		controls: state.drawerTab === "guardrails" ? showCloseControls : null,
	});

	const body = $("drawerBody");
	if (body && bodyKey !== state.drawerBodyKey) {
		const savedScrollTop = body.scrollTop;
		const wasAtBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
		state.drawerBodyKey = bodyKey;
		if (state.drawerTab !== "timeline") body.textContent = "";

		if (state.drawerTab === "timeline") {
			const list = ensureDrawerTimeline(body);
			list.textContent = "";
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
				renderRichMarkdown(resWrap, state.resultText, { onFileClick: (fp) => openFileInHost(fp, a.cwd) });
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
			if (showCloseControls) {
				const cl = document.createElement("button");
				cl.type = "button";
				cl.className = "action-btn";
				cl.textContent = "Graceful stop";
				cl.addEventListener("click", () => {
					const target = getMutableDrawerAgent(gen);
					if (canActOnDrawerAgent(target) && isActiveAgent(target)) {
						void runUiAction({ action: "close", agent_id: target.agent_id });
					}
				});
				ctrl.appendChild(cl);
				const ab = document.createElement("button");
				ab.type = "button";
				ab.id = "drawerAbort";
				ab.className = "action-btn danger";
				updateDrawerAbortButton(ab);
				ab.addEventListener("keydown", (ev) => {
					if (ev.repeat && (ev.key === "Enter" || ev.key === " ")) ev.preventDefault();
				});
				ab.addEventListener("click", (ev) => {
					if (ev.detail <= 1) handleDrawerAbort(gen);
				});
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

	// Reuse the footer input while the same worker's status changes.
	const isLive = isActiveAgent(mutableAgent);
	const showFooter = Boolean(mutableAgent && (isLive || mutableAgent.session_file));
	const footer = $("drawerFooter");
	if (footer) {
		footer.classList.toggle("hidden", !showFooter);
		if (!showFooter) footer.textContent = "";
		else {
			let input = $("drawerDraft");
			let btn = $("drawerSend");
			if (!input || !btn) {
				input = document.createElement("input");
				input.type = "text";
				input.id = "drawerDraft";
				input.className = "d-input";
				btn = document.createElement("button");
				btn.id = "drawerSend";
				btn.type = "button";
				btn.className = "action-btn primary";
				const send = () => submitDraft(input, (message) => {
					const target = getMutableDrawerAgent(gen);
					if (!canActOnDrawerAgent(target)) return null;
					const agent_id = target.agent_id;
					if (isActiveAgent(target)) {
						return target.mode === "rpc"
							? { action: "send_input", agent_id, message, behavior: "steer" }
							: { action: "board_post", board_id: state.selectedBoardId, sender: "coordinator", message: `@${agent_id} ${message}` };
					}
					return target.session_file ? { action: "resume", agent_id, instruction: message } : null;
				});
				wireComposer(input, btn, send);
				footer.replaceChildren(input, btn);
			}
			input.dataset.readyPlaceholder = isLive
				? (mutableAgent.mode === "rpc" ? `Steer @${a.agent_id} live…` : `Message @${a.agent_id} (pushed at next turn)…`)
				: `Message @${a.agent_id} (wakes cached session)…`;
			setText(btn, isLive ? (mutableAgent.mode === "rpc" ? "Steer" : "Send") : "Wake");
		}
	}
	updateComposerControls();
}

// ── REPLAY & EXPORT ──────────────────────────────────────────────────────────

function setReplayCursor(index) {
	state.replayIndex = Math.max(0, Math.min(state.boardEntries.length - 1, index));
	state.replayEntryId = boardEntryKey(state.boardEntries[state.replayIndex]);
}

function stopReplay() {
	state.replayPlaying = false;
	clearTimeout(state.replayTimer);
	state.replayTimer = null;
}

function enterReplay() {
	if (state.boardEntries.length === 0) return;
	stopReplay();
	if (state.replayLive) setReplayCursor(state.boardEntries.length - 1);
	else setReplayCursor(state.replayIndex);
	state.replayLive = false;
	state.replayMode = true;
	state.tickerExpanded = false;
	syncCanvasLens();
}

function exitReplay() {
	stopReplay();
	state.replayMode = false;
	state.replayLive = true;
	setReplayCursor(state.boardEntries.length - 1);
	syncCanvasLens();
}

function toggleReplayPlayback() {
	if (!state.replayMode || state.boardEntries.length <= 1) return;
	if (state.replayPlaying) {
		stopReplay();
		syncCanvasLens();
		return;
	}
	if (state.replayIndex >= state.boardEntries.length - 1) setReplayCursor(0);
	state.replayLive = false;
	state.replayPlaying = true;
	syncCanvasLens();
	scheduleReplayTick();
}

function scheduleReplayTick() {
	if (!state.replayPlaying) return;
	if (state.replayIndex >= state.boardEntries.length - 1) {
		state.replayLive = true;
		stopReplay();
		syncCanvasLens();
		return;
	}
	const delay = Math.max(240, Math.round(950 / (state.replaySpeed || 1)));
	state.replayTimer = setTimeout(() => {
		setReplayCursor(state.replayIndex + 1);
		if (state.replayIndex >= state.boardEntries.length - 1) {
			state.replayLive = true;
			stopReplay();
		}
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

const BOARD_DRAFT_FIELDS = ["composerInput", "quickSteerInput"];

function resizeBoardComposer() {
	const input = $("composerInput");
	if (!input || state.lens !== "board") return;
	input.style.height = "auto";
	input.style.height = `${input.scrollHeight + input.offsetHeight - input.clientHeight}px`;
}

function updateComposerControls() {
	const canPost = canPostToBoard();
	const placeholder = needsWorkspaceSelection() ? "Select a workspace above to post…"
		: state.snapshotStale ? "Snapshot stale; waiting to reconnect…"
		: !state.snapshot ? "Connecting…" : "No board for this workspace…";
	const update = (inputId, btnId, enabled, readyPlaceholder, disabledPlaceholder = placeholder) => {
		const input = $(inputId);
		const btn = $(btnId);
		if (input) {
			input.disabled = !enabled;
			input.placeholder = enabled ? readyPlaceholder : disabledPlaceholder;
		}
		if (btn) btn.disabled = !enabled || state.sending;
	};
	update("quickSteerInput", "quickSteerSend", canPost, "Broadcast @all or @worker…  (/)");
	update("composerInput", "composerSend", canPost, "Post to @worker or @all… (Shift+Enter for newline)");
	update("drawerDraft", "drawerSend", canActOnDrawerAgent(getMutableDrawerAgent()),
		$("drawerDraft")?.dataset.readyPlaceholder || "Message worker…",
		canPost ? "Worker is outside this board scope…" : placeholder);
}

function wireComposer(input, button, send, allowShiftEnter = false) {
	button?.addEventListener("click", send);
	input?.addEventListener("keydown", (ev) => {
		if (ev.key === "Enter" && !ev.isComposing && (!allowShiftEnter || !ev.shiftKey)) {
			ev.preventDefault();
			void send();
		}
	});
}

async function submitDraft(input, makeArgs) {
	if (!input || input.disabled || state.sending) return;
	const draft = input.value;
	const message = draft.trim();
	if (!message) return;
	const args = makeArgs(message);
	if (!args) return;
	const boardGen = state.boardGen;
	const draftBoard = BOARD_DRAFT_FIELDS.includes(input.id) ? state.selectedBoardId.toLowerCase() : "";
	state.sending = true;
	updateComposerControls();
	try {
		if (await runUiAction(args)) {
			const sameScope = draftBoard ? draftBoard === state.selectedBoardId.toLowerCase() : state.boardGen === boardGen;
			if (sameScope && input.value === draft) {
				input.value = "";
				if (input.id === "composerInput") resizeBoardComposer();
			} else if (draftBoard && !sameScope) {
				const saved = state.draftsByBoard.get(draftBoard);
				if (saved?.[input.id] === draft) delete saved[input.id];
			}
		}
	} finally {
		state.sending = false;
		updateComposerControls();
	}
}

function boardPostSenderForUi(message) {
	// Use sender="user" on v1.12+ (or whenever @coordinator is mentioned) so human UI posts
	// wake @coordinator watchers AND trigger dormant @worker auto-wake cleanly.
	if (/(?:^|[^A-Za-z0-9_@])@coordinator\b/i.test(String(message || ""))) return "user";
	const sv = String(state.snapshot?.server_version || "");
	const parts = sv.split(".").map((n) => Number(n));
	if (parts.length >= 2 && (parts[0] > 1 || (parts[0] === 1 && parts[1] >= 12))) return "user";
	return "coordinator";
}

function submitBoardDraft(input) {
	return submitDraft(input, (message) => canPostToBoard()
		? { action: "board_post", board_id: state.selectedBoardId, sender: boardPostSenderForUi(message), message }
		: null);
}

async function runUiAction(args) {
	try {
		const res = await app.callServerTool({ name: "pi_ui_action", arguments: args });
		const data = res?.structuredContent;
		if (!res || res.isError || data?.error) {
			throw new Error(data?.error || res?.content?.[0]?.text || "No action result");
		}
		const labels = { board_post: "Posted", send_input: "Message sent", resume: "Worker resumed", close: "Stop requested", abort: "Abort requested" };
		const outcomes = [labels[args.action] || "Action completed"];
		for (const item of Array.isArray(data?.auto_woken) ? data.auto_woken : []) {
			outcomes.push(`${item.mode === "rpc_prompt" ? "Prompted" : "Woke"} @${item.agent_id}`);
		}
		for (const item of Array.isArray(data?.auto_wake_blocked) ? data.auto_wake_blocked : []) {
			outcomes.push(`Auto-wake blocked for @${item.agent_id}${item.reason ? `: ${item.reason}` : ""}`);
		}
		showToast(outcomes.join(" · "));
		void refreshLiveData();
		return true;
	} catch (err) {
		showToast(`Action failed: ${err?.message || "No response from server"}`, true);
		return false;
	}
}

function switchBoardScope(nextBoardId) {
	if (nextBoardId === state.selectedBoardId) return false;
	if (state.selectedBoardId) {
		const drafts = Object.fromEntries(BOARD_DRAFT_FIELDS.map((id) => [id, $(id)?.value || ""]));
		const key = state.selectedBoardId.toLowerCase();
		if (Object.values(drafts).some(Boolean)) state.draftsByBoard.set(key, drafts);
		else state.draftsByBoard.delete(key);
	}
	state.boardGen++;
	state.selectedBoardId = nextBoardId;
	const nextDrafts = state.draftsByBoard.get(nextBoardId.toLowerCase());
	for (const id of BOARD_DRAFT_FIELDS) {
		const input = $(id);
		if (input) input.value = nextDrafts?.[id] || "";
	}
	state.boardOffset = 0;
	state.boardEntries = [];
	state.boardLocks = new Map();
	state.boardRev = 0;
	state.boardFrom = "";
	state.boardTo = "";
	state.boardError = "";
	state.boardRenderedKey = "";
	state.boardAuthorsKey = "";
	state.boardLocksKey = "";
	state.boardNearBottom = true;
	state.unreadBoardCount = 0;
	state.tickerExpanded = false;
	renderBoardJump();
	resizeBoardComposer();
	clearDrawerAbort();
	$("boardFeed")?.replaceChildren();
	boardRows.clear();
	boardNotice = null;
	showHoverCard(null, null);
	exitReplay();
	updateComposerControls();
	void pollBoard();
	return true;
}

function applySnapshot(snap, fromOpenUi = false) {
	if (!snap || snap.error) return false;
	state.snapshot = snap;
	state.snapshotStale = false;
	if (snap.bus && typeof snap.bus.sse_url === "string" && snap.bus.sse_url) {
		ensureBusSse(snap.bus.sse_url);
	}
	const { workspaces } = getSnapshotCache(snap);
	const hasFocusBoard = Boolean(fromOpenUi && snap.focus_board_id);
	const hasExplicitFocus = Boolean(fromOpenUi && (snap.focus_cwd || snap.focus_board_id));
	if (hasFocusBoard) state.pinnedBoardId = snap.focus_board_id;

	const hostWs = workspaces.length >= 2 ? resolveHostWorkspaceId(snap, workspaces) : "";
	const hostSwitched = Boolean(hostWs && state.lastHostWorkspaceId && hostWs !== state.lastHostWorkspaceId);
	if (hostWs) state.lastHostWorkspaceId = hostWs;

	if (workspaces.length < 2) {
		if (state.selectedWorkspace && !workspaces.some((w) => w.id === state.selectedWorkspace)) {
			state.selectedWorkspace = "";
		}
	} else {
		if (state.selectedWorkspace && !workspaces.some((w) => w.id === state.selectedWorkspace)) {
			state.selectedWorkspace = "";
			state.workspaceUserChosen = false;
		}
		if (hasExplicitFocus) {
			state.selectedWorkspace = resolveDefaultWorkspace(snap, true);
			state.workspaceUserChosen = true;
		} else if (hostSwitched) {
			state.selectedWorkspace = hostWs;
			state.workspaceUserChosen = true;
		} else if (!state.workspaceUserChosen) {
			state.selectedWorkspace = resolveDefaultWorkspace(snap, fromOpenUi);
			state.workspaceUserChosen = true;
		}
	}

	const targetBoard = resolveActiveBoardId(snap, hasFocusBoard);
	const changedBoard = switchBoardScope(targetBoard);
	if (fromOpenUi && snap.focus_agent_id) void openDrawer(snap.focus_agent_id);
	renderAll();
	return changedBoard;
}

function pollSnapshot() {
	if (state.snapshotPolling) return state.snapshotPolling;
	state.snapshotPolling = Promise.resolve().then(async () => {
		try {
			const res = await app.callServerTool({ name: "pi_ui_snapshot", arguments: { include_disk_runs: true } });
			if (!res?.structuredContent || res.isError || res.structuredContent.error) throw new Error("Snapshot unavailable");
			return applySnapshot(res.structuredContent);
		} catch {
			state.snapshotStale = true;
			renderHeaderHud();
			renderDrawer();
			updateComposerControls();
			return false;
		}
	}).finally(() => { state.snapshotPolling = null; });
	return state.snapshotPolling;
}

function getSafeUiBoardLimit() {
	// Stay compatible with older live MCP servers (< 1.10.0) that cap pi_ui_board_tail at 100.
	const sv = state.snapshot?.server_version || "";
	const parts = sv.split(".").map((n) => Number(n));
	if (parts.length >= 2 && (parts[0] > 1 || (parts[0] === 1 && parts[1] >= 10))) return 200;
	return 100;
}

function pollBoard() {
	const reqBoard = state.selectedBoardId;
	if (!reqBoard) return;
	const reqGen = state.boardGen;
	const pending = state.boardPolling;
	if (pending) {
		if (pending.gen === reqGen) return pending.promise;
		return pending.promise.then(() => {
			if (reqGen === state.boardGen) return pollBoard();
		});
	}
	const offset = state.boardOffset;
	const promise = Promise.resolve().then(async () => {
		if (reqGen !== state.boardGen) return;
		try {
			const res = await app.callServerTool({
				name: "pi_ui_board_tail",
				arguments: { board_id: reqBoard, since_offset: offset, limit: getSafeUiBoardLimit() },
			});
			if (reqGen !== state.boardGen) return;
			const sc = res?.structuredContent;
			if (res?.isError || !sc || sc.error) {
				throw new Error(sc?.error || res?.content?.[0]?.text || "Board data unavailable");
			}
			if (sc.board_id && sc.board_id.toLowerCase() !== reqBoard.toLowerCase()) throw new Error("Received the wrong board");
			const hadError = Boolean(state.boardError);
			state.boardError = "";
			if (Number.isFinite(sc.next_offset)) state.boardOffset = Math.max(offset, sc.next_offset);
			if (offset === 0 && Array.isArray(sc.active_locks)) {
				foldBoardLocks([], sc.active_locks);
			}
			if (Array.isArray(sc.entries) && sc.entries.length) {
				const known = new Set(state.boardEntries.map(boardEntryKey));
				const additions = sc.entries.filter((entry) => {
					const id = boardEntryKey(entry);
					if (id == null || known.has(id)) return false;
					known.add(id);
					return true;
				});
				if (additions.length) {
					recordBoardArrivals(additions);
					state.boardEntries = state.boardEntries.concat(additions).slice(-500);
					if (!(offset === 0 && Array.isArray(sc.active_locks))) {
						foldBoardLocks(additions);
					}
					state.boardRev++;
					const anchorIndex = state.replayLive ? state.boardEntries.length - 1
						: state.boardEntries.findIndex((entry) => boardEntryKey(entry) === state.replayEntryId);
					setReplayCursor(anchorIndex); // If the anchor aged out, use the earliest retained post.
					renderHeaderHud();
					if (state.lens === "canvas") syncCanvasLens();
					if (state.lens === "timeline") renderTimelineLens();
					if (state.lens === "board") renderBoardLens();
				}
			}
			if (hadError && state.lens === "board") renderBoardLens();
		} catch (err) {
			if (reqGen !== state.boardGen) return;
			state.boardError = err?.message || "Failed to poll board";
			if (state.lens === "board") renderBoardLens();
		}
	}).finally(() => { state.boardPolling = null; });
	state.boardPolling = { gen: reqGen, promise };
	return promise;
}

async function refreshLiveData() {
	const changedBoard = await pollSnapshot();
	if (!changedBoard) await pollBoard();
	if (state.drawerAgentId) await refreshDrawerDetail();
}

function switchLens(lens) {
	if (state.lens === "board" && lens !== "board") {
		const feed = $("boardFeed");
		if (feed) state.boardNearBottom = boardIsNearBottom(feed);
	}
	if (lens !== "canvas" && state.replayMode) exitReplay();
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
	if (lens === "board") resizeBoardComposer();
	renderAll(true);
}

function renderAll(force = false) {
	renderHeaderHud();
	if (state.lens === "canvas") syncCanvasLens();
	if (state.lens === "timeline") renderTimelineLens(force);
	if (state.lens === "territory") renderTerritoryLens(force);
	if (state.lens === "board") renderBoardLens();
	renderDrawer();
	updateComposerControls();
}

let busSseSource = null;
let busSseUrl = "";
let busSseConnected = false;
let busSseErrors = 0;
let busSseDebounce = null;

function scheduleBusPushRefresh() {
	if (busSseDebounce) return;
	busSseDebounce = setTimeout(() => {
		busSseDebounce = null;
		void refreshLiveData();
	}, 80);
}

function ensureBusSse(url) {
	if (!url || typeof EventSource !== "function") return;
	if (busSseSource && busSseUrl === url) return;
	if (busSseSource) {
		try { busSseSource.close(); } catch { /* ignore */ }
		busSseSource = null;
	}
	busSseUrl = url;
	busSseConnected = false;
	busSseErrors = 0;
	try {
		const es = new EventSource(url);
		busSseSource = es;
		es.addEventListener("connected", () => {
			busSseConnected = true;
			busSseErrors = 0;
		});
		for (const evName of ["board_event", "worker_online", "worker_update", "worker_settled", "presence_update"]) {
			es.addEventListener(evName, () => {
				busSseConnected = true;
				busSseErrors = 0;
				scheduleBusPushRefresh();
			});
		}
		es.onerror = () => {
			busSseConnected = false;
			busSseErrors += 1;
			if (busSseErrors >= 2) {
				// Gracefully fall back to standard MCP polling (e.g. host without localhost CSP).
				try { es.close(); } catch { /* ignore */ }
				if (busSseSource === es) busSseSource = null;
			}
		};
	} catch {
		busSseSource = null;
		busSseConnected = false;
	}
}

function scheduleNextPoll() {
	if (state.pollTimer) clearTimeout(state.pollTimer);
	const hasActive = getUniqueAgents().some((a) => a.status === "running" || a.status === "idle");
	const interval = busSseConnected
		? (hasActive ? 6000 : 12000)
		: (hasActive ? 1600 : 4000);
	state.pollTimer = setTimeout(async () => {
		try {
			await refreshLiveData();
		} finally {
			scheduleNextPoll();
		}
	}, interval);
}

// ── EVENT WIRING ─────────────────────────────────────────────────────────────

function wireEvents() {
	// Instantiate persistent retained-mode SpatialCanvasEngine ONCE!
	const mount = $("canvasMount");
	if (mount) {
		canvasEngine = new SpatialCanvasEngine(mount, {
			onSelectAgent: (id, tab) => openDrawer(id, tab),
			onHoverAgent: showHoverCard,
			onExpandThread: openThreadMenu,
			onZoomChange: () => updateZoomLabel(),
		});
	}

	$("helpBtn")?.addEventListener("click", () => setHelpOpen(!isPopoverOpen("helpPopover")));
	document.addEventListener("pointerdown", (ev) => {
		if (isPopoverOpen("helpPopover") && !$("helpPopover").contains(ev.target) && !$("helpBtn")?.contains(ev.target)) {
			setHelpOpen(false);
		}
	});
	$("hudAttentionPill")?.addEventListener("click", () => {
		const first = recentAttentionAgents()[0];
		if (first) openDrawer(first.agent_id, "", first.run_id);
	});

	// Workspace switcher in header (only active when 2+ workspaces exist)
	$("swarmTitle")?.addEventListener("click", (ev) => {
		const list = getSnapshotCache().workspaces;
		if (list.length < 2 && (!state.selectedWorkspace || list.some((w) => w.id === state.selectedWorkspace))) return;
		ev.stopPropagation();
		const items = [
			{ value: "", label: "All workspaces", meta: `${list.reduce((s, w) => s + w.count, 0)} runs`, active: !state.selectedWorkspace },
			...list.map((w) => ({
				value: w.id,
				label: w.label,
				meta: w.active > 0 ? `${w.active} live` : `${w.count} runs`,
				dot: w.active > 0 ? "live" : "dim",
				active: state.selectedWorkspace === w.id,
			})),
		];
		openGlassMenu($("swarmTitle"), items, (v) => {
			state.workspaceUserChosen = true;
			void app.callServerTool({ name: "pi_ui_action", arguments: { action: "set_workspace", workspace: v } }).catch(() => {});
			if (v === state.selectedWorkspace) return;
			state.selectedWorkspace = v;
			if (state.drawerAgentId) closeDrawer();
			switchBoardScope(resolveActiveBoardId(state.snapshot));
			renderAll(true);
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
			showHoverCard(null, null);
			closeGlassMenu();
			state.canvasLayout = btn.dataset.layout;
			syncCanvasLens();
		});
	});
	$("canvasLegendToggle")?.addEventListener("click", () => {
		state.legendUserToggled = true;
		state.legendCollapsed = !state.legendCollapsed;
		renderCanvasLegend();
	});
	window.addEventListener("resize", () => {
		if (state.legendUserToggled) return;
		const wantCollapsed = window.innerWidth < 640;
		if (state.legendCollapsed !== wantCollapsed) {
			state.legendCollapsed = wantCollapsed;
			renderCanvasLegend();
		}
	});
	$("optHideInactive")?.addEventListener("click", () => {
		state.hideInactive = !state.hideInactive;
		syncCanvasLens();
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
	$("replayEnterBtn")?.addEventListener("click", enterReplay);
	$("replayExitBtn")?.addEventListener("click", exitReplay);
	const seek = (index, followLatest = false) => {
		stopReplay();
		setReplayCursor(index);
		state.replayLive = followLatest && state.replayIndex >= state.boardEntries.length - 1;
		syncCanvasLens();
	};
	$("replayFirst")?.addEventListener("click", () => seek(0));
	$("replayPrev")?.addEventListener("click", () => seek(state.replayIndex - 1));
	$("replayNext")?.addEventListener("click", () => seek(state.replayIndex + 1, true));
	$("replayPlay")?.addEventListener("click", toggleReplayPlayback);
	$("replaySlider")?.addEventListener("input", (ev) => seek(Number(ev.target.value) || 0, true));
	$("replayLiveBtn")?.addEventListener("click", () => seek(state.boardEntries.length - 1, true));

	// Quick Broadcast input on Canvas
	const quickInput = $("quickSteerInput");
	wireComposer(quickInput, $("quickSteerSend"), () => submitBoardDraft(quickInput));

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
		renderBoardLens();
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
			renderBoardLens();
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
			renderBoardLens();
		});
	});
	const boardFeed = $("boardFeed");
	boardFeed?.addEventListener("scroll", () => {
		if (state.lens !== "board") return;
		state.boardNearBottom = boardIsNearBottom(boardFeed);
		if (state.boardNearBottom && state.unreadBoardCount) {
			state.unreadBoardCount = 0;
			renderBoardJump();
		}
	}, { passive: true });
	$("boardJumpNew")?.addEventListener("click", () => jumpToLatestBoardPost());
	$("boardFollow")?.addEventListener("change", (ev) => {
		state.boardFollow = ev.target.checked;
		if (state.boardFollow) jumpToLatestBoardPost();
	});

	const boardInput = $("composerInput");
	boardInput?.addEventListener("input", resizeBoardComposer);
	wireComposer(boardInput, $("composerSend"), () => submitBoardDraft(boardInput), true);

	// Drawer controls
	$("drawerClose")?.addEventListener("click", closeDrawer);
	$("drawerBackdrop")?.addEventListener("click", (ev) => {
		if (ev.target === $("drawerBackdrop")) closeDrawer();
	});
	document.querySelectorAll(".drawer-tab").forEach((btn) => {
		btn.addEventListener("click", () => {
			if (btn.dataset.dtab === state.drawerTab) return;
			clearDrawerAbort();
			state.drawerTab = btn.dataset.dtab;
			renderDrawer();
			if (state.drawerTab === "diff") void refreshDrawerDetail(true);
		});
	});

	// Keyboard ergonomics
	window.addEventListener("keydown", (ev) => {
		if (ev.isComposing || ev.defaultPrevented) return;
		const menuOpen = isPopoverOpen("glassMenu");
		const helpOpen = isPopoverOpen("helpPopover");
		if (ev.key === "Escape") {
			if (menuOpen) closeGlassMenu(true);
			else if (helpOpen) setHelpOpen(false, true);
			else if (state.drawerAbortTimer !== null) clearDrawerAbort();
			else if (state.drawerAgentId || state.drawerSession) closeDrawer();
			else if (state.replayMode) exitReplay();
			else if (state.tickerExpanded) {
				state.tickerExpanded = false;
				syncCanvasLens();
			} else return;
			ev.preventDefault();
			return;
		}
		if (menuOpen || state.drawerAgentId || state.drawerSession || ev.target?.closest?.("input, textarea, select, [contenteditable=true]")) return;
		if (ev.key === "?") {
			ev.preventDefault();
			setHelpOpen(!helpOpen, helpOpen);
			return;
		}
		if (helpOpen) return;
		if (ev.key === "1") switchLens("canvas");
		else if (ev.key === "2") switchLens("timeline");
		else if (ev.key === "3") switchLens("territory");
		else if (ev.key === "4") switchLens("board");
		else if (ev.key === "f" || ev.key === "F") canvasEngine?.fitToContent();
		else if (ev.key === "r" || ev.key === "R") {
			if (state.lens === "canvas") {
				if (state.replayMode) exitReplay();
				else enterReplay();
			}
		} else if (ev.key === " ") {
			const interactive = "button, a, input, textarea, select, [contenteditable=true]";
			if (ev.target?.closest?.(interactive) || document.activeElement?.closest?.(interactive)) return;
			if (!ev.repeat && state.lens === "canvas" && state.boardEntries.length > 1) {
				ev.preventDefault();
				if (!state.replayMode) enterReplay();
				toggleReplayPlayback();
			}
		} else if (ev.key === "/") {
			ev.preventDefault();
			if (state.lens === "canvas") {
				exitReplay();
				$("quickSteerInput")?.focus();
			} else if (state.lens === "board") {
				$("boardSearch")?.focus();
			}
		}
	});

	window.addEventListener("scroll", () => showHoverCard(null, null), { capture: true, passive: true });

	// Immediately catch up when returning from a throttled/backgrounded tab or unfocused pane.
	let lastFocusRefreshAt = 0;
	const refreshOnWake = () => {
		const now = Date.now();
		if (now - lastFocusRefreshAt < 400) return;
		lastFocusRefreshAt = now;
		void refreshLiveData();
	};
	document.addEventListener("visibilitychange", () => {
		if (!document.hidden) refreshOnWake();
	});
	window.addEventListener("focus", refreshOnWake);

	// Only re-layout Timeline / Territory on window resize (Canvas is handled cleanly by ResizeObserver!)
	let resizeTimer = null;
	window.addEventListener("resize", () => {
		closeGlassMenu();
		showHoverCard(null, null);
		if (resizeTimer) clearTimeout(resizeTimer);
		resizeTimer = setTimeout(() => {
			if (state.lens === "timeline") renderTimelineLens(true);
			else if (state.lens === "territory") renderTerritoryLens(true);
			else if (state.lens === "board") resizeBoardComposer();
		}, 140);
	});
}

// ── BOOTSTRAP (MCP APPS HANDSHAKE BEFORE connect()) ──────────────────────────

app.ontoolinput = () => {};
app.ontoolresult = (result) => {
	if (!result?.isError && result?.structuredContent) applySnapshot(result.structuredContent, true);
};
app.onhostcontextchanged = (ctx) => {
	if (ctx?.theme) applyDocumentTheme(ctx.theme);
	if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

wireEvents();
renderAll();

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
	try {
		await refreshLiveData();
	} finally {
		scheduleNextPoll();
	}
})();
