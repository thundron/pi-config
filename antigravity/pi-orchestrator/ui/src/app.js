import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import {
	createAvatarSvg,
	createMemberPill,
	createProgressRingSvg,
	renderHiveSvg,
	renderMentionsSvg,
	renderRichMarkdown,
} from "./render-helpers.js";

const app = new App({ name: "Pi Swarm", version: "1.3.0" }, {});

const state = {
	caps: { message: false, updateModelContext: false, serverTools: true },
	live: true,
	inFlight: false,
	activeTab: "overview", // "overview" | "board" | "members" | "graph"
	sourceMode: "recent", // "recent" | "live" | "board:<id>"
	selectedBoardId: null,
	// Overview UI state
	tasksOpen: true,
	collapsedThreads: new Set(),
	// Board UI state
	boardSearch: "",
	boardFrom: "",
	boardTo: "",
	boardFollow: true,
	boardFiltersOpen: true,
	boardOffset: 0,
	boardEntries: [],
	boardArtifacts: [],
	expandedPosts: new Set(),
	composerMode: "board", // "board" | "rpc"
	rpcBehavior: "steer",
	// Members UI state
	memberSearch: "",
	retiredOpen: true,
	// Graph UI state
	graphMode: "hive", // "hive" | "mentions"
	graphHideInactive: false,
	graphExpandAll: false,
	graphPacing: "even", // "even" | "realtime"
	graphSpeed: 1,
	graphPlaying: false,
	graphFollowLive: true,
	graphIndex: 0,
	// Slide-over Detail Drawer state
	drawerAgentId: null,
	drawerRunId: null,
	drawerTab: "timeline", // "timeline" | "result" | "diff" | "artifacts" | "guardrails"
	timelineFilter: "all",
	timelineQuery: "",
	detail: null,
	detailKey: "",
	eventsOffset: 0,
	events: [],
	streamTail: "",
	streamChars: 0,
	partialResult: false,
	resultText: "",
	// Snapshot
	snapshot: null,
};

let pollTimer = null;
let playTimer = null;
let toastTimer = null;
let lastGraphSvg = null;

function $(id) {
	return document.getElementById(id);
}

function showToast(msg, isErr = false) {
	const el = $("toast");
	if (!el) return;
	el.textContent = msg;
	el.className = isErr ? "toast show err" : "toast show";
	if (toastTimer) clearTimeout(toastTimer);
	toastTimer = setTimeout(() => {
		el.className = "toast";
	}, 3200);
}

function fmtMs(ms) {
	const n = Math.max(0, Number(ms) || 0);
	if (n < 1000) return `${Math.round(n)}ms`;
	const s = Math.floor(n / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	const rem = s % 60;
	return `${m}m ${rem}s`;
}

function fmtClock(iso) {
	if (!iso) return "";
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return String(iso).slice(11, 16);
	return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function fmtChars(n) {
	const v = Number(n) || 0;
	if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
	return String(v);
}

function fmtCost(usd) {
	const v = Number(usd) || 0;
	if (v === 0) return "$0.00";
	if (v < 0.01) return `$${v.toFixed(4)}`;
	return `$${v.toFixed(2)}`;
}

function toFileUri(cwd, relOrAbs) {
	let target = String(relOrAbs || "").trim();
	if (!target) return null;
	const isWinAbs = /^[A-Za-z]:[\\/]/.test(target);
	if (!isWinAbs && !target.startsWith("/") && cwd) {
		const sep = cwd.includes("\\") ? "\\" : "/";
		target = `${cwd.replace(/[\\/]+$/, "")}${sep}${target}`;
	}
	const slashed = target.replace(/\\/g, "/");
	if (/^[A-Za-z]:\//.test(slashed)) return `file:///${encodeURI(slashed)}`;
	if (slashed.startsWith("/")) return `file://${encodeURI(slashed)}`;
	return null;
}

async function openFileInHost(cwd, filePath) {
	const uri = toFileUri(cwd, filePath);
	if (!uri) return;
	try {
		const res = await app.request({
			method: "com.google.antigravity/toggle-aux-pane",
			params: { tabType: "fileView", uri },
		});
		if (res && res.isError) {
			showToast("File preview unavailable in this surface", true);
		}
	} catch {
		showToast("Host does not support side-pane file preview", true);
	}
}

function getAllAgents() {
	if (!state.snapshot) return [];
	if (state.sourceMode === "live") return state.snapshot.live_agents || [];
	const all = state.snapshot.recent_agents || state.snapshot.live_agents || [];
	if (state.sourceMode.startsWith("board:")) {
		const bid = state.sourceMode.slice(6);
		const filtered = all.filter((a) => a.board_id === bid);
		return filtered.length > 0 ? filtered : all;
	}
	return all;
}

function getAgentById(agentId) {
	const list = getAllAgents();
	return list.find((a) => a.agent_id === agentId) || null;
}

function defaultCwd() {
	const a = getAllAgents().find((x) => x.cwd);
	return a ? a.cwd : "";
}

function isAgentActive(a) {
	return a && (a.status === "running" || a.status === "idle");
}

function isAgentDone(a) {
	return a && a.status === "done";
}

function latestBoardPostBy(senderId) {
	const low = String(senderId || "").toLowerCase();
	for (let i = state.boardEntries.length - 1; i >= 0; i--) {
		if (String(state.boardEntries[i].sender || "").toLowerCase() === low) {
			return { entry: state.boardEntries[i], num: i + 1 };
		}
	}
	return null;
}

function deriveSwarmTitleAndGoal() {
	const meta = (state.snapshot && state.snapshot.meta) || {};
	const title = meta.title && meta.title !== "Pi Swarm"
		? meta.title
		: (state.selectedBoardId ? `Pi Swarm — ${state.selectedBoardId}` : "Pi Swarm");
	let goal = meta.goal || "";
	if (!goal) {
		const firstCoord = state.boardEntries.find((e) => String(e.sender).toLowerCase() === "coordinator");
		if (firstCoord) {
			goal = firstCoord.message.split(/\r?\n/)[0].replace(/^@\S+\s+/, "").slice(0, 140);
		} else {
			const k = state.snapshot && state.snapshot.kpis;
			goal = k
				? `${k.active}/${k.max_concurrent} active Pi workers · external Codex/Anthropic quota · zero Gemini subagent burn.`
				: "Guardian-enforced parallel Pi worker orchestration.";
		}
	}
	return { title, goal };
}

async function callAppTool(name, args) {
	const res = await app.callServerTool({ name, arguments: args || {} });
	if (res && res.isError) {
		const txt = (res.content && res.content[0] && res.content[0].text) || "Tool error";
		throw new Error(txt);
	}
	return res?.structuredContent ?? null;
}

function applySnapshot(snap) {
	if (!snap) return;
	state.snapshot = snap;
	if (snap.focus_board_id) state.selectedBoardId = snap.focus_board_id;
	if (!state.selectedBoardId && (snap.boards || []).length > 0) {
		state.selectedBoardId = snap.boards[0].board_id;
	}
	if (snap.focus_agent_id && !state.drawerAgentId) {
		openDrawer(snap.focus_agent_id);
	}
	renderAll();
}

async function refreshSnapshot() {
	if (state.inFlight) return;
	state.inFlight = true;
	try {
		const snap = await callAppTool("pi_ui_snapshot", { include_disk_runs: true });
		if (snap) applySnapshot(snap);
		await Promise.all([refreshBoardTail(false), state.drawerAgentId ? refreshDrawerDetail(false) : Promise.resolve()]);
	} catch (err) {
		showToast(err instanceof Error ? err.message : String(err), true);
	} finally {
		state.inFlight = false;
	}
}

async function refreshBoardTail(reset) {
	if (!state.selectedBoardId) {
		state.boardEntries = [];
		state.boardArtifacts = [];
		renderBoard();
		renderGraph();
		return;
	}
	if (reset) {
		state.boardOffset = 0;
		state.boardEntries = [];
		state.boardArtifacts = [];
	}
	try {
		const b = await callAppTool("pi_ui_board_tail", {
			board_id: state.selectedBoardId,
			since_offset: state.boardOffset,
			limit: 100,
		});
		if (!b) return;
		if (typeof b.next_offset === "number" && b.next_offset >= state.boardOffset) {
			state.boardOffset = b.next_offset;
		}
		if (Array.isArray(b.entries) && b.entries.length > 0) {
			state.boardEntries.push(...b.entries);
			if (state.boardEntries.length > 300) state.boardEntries = state.boardEntries.slice(-300);
			if (state.graphFollowLive) {
				state.graphIndex = Math.max(0, buildGraphSteps().length - 1);
			}
		}
		if (Array.isArray(b.artifacts)) {
			for (const a of b.artifacts) {
				if (!state.boardArtifacts.some((x) => x.path === a.path)) state.boardArtifacts.push(a);
			}
		}
		renderHeader();
		renderOverview();
		renderBoard();
		renderMembers();
		renderGraph();
	} catch {
		/* keep existing board */
	}
}

async function refreshDrawerDetail(reset) {
	if (!state.drawerAgentId) return;
	const agent = getAgentById(state.drawerAgentId);
	const runId = state.drawerRunId || (agent && agent.run_id) || undefined;
	const key = `${state.drawerAgentId}::${runId || ""}`;
	const isNew = reset || key !== state.detailKey;
	if (!isNew && state.detail && agent && !isAgentActive(agent) && state.drawerTab !== "diff") {
		return;
	}
	if (isNew) {
		state.detailKey = key;
		state.eventsOffset = 0;
		state.events = [];
		state.streamTail = "";
		state.streamChars = 0;
		state.partialResult = false;
		state.resultText = "";
		state.detail = null;
	}
	try {
		const d = await callAppTool("pi_ui_worker_detail", {
			agent_id: state.drawerAgentId,
			run_id: runId,
			events_offset: state.eventsOffset,
			include_diff: state.drawerTab === "diff",
		});
		if (!d) return;
		state.detail = d;
		if (typeof d.next_events_offset === "number" && d.next_events_offset >= state.eventsOffset) {
			state.eventsOffset = d.next_events_offset;
		}
		if (Array.isArray(d.events) && d.events.length > 0) {
			state.events.push(...d.events);
			if (state.events.length > 400) state.events = state.events.slice(-400);
			if (d.events.some((ev) => ev.kind === "assistant")) state.streamTail = "";
		}
		if (typeof d.stream_tail === "string" && d.stream_tail.length > 0) {
			state.streamTail = (state.streamTail + d.stream_tail).slice(-8192);
		}
		if (typeof d.stream_chars === "number" && d.stream_chars > 0) {
			state.streamChars = Math.max(state.streamChars, d.stream_chars);
		}
		if (d.partial_result) state.partialResult = true;
		if (typeof d.result === "string" && d.result.length > 0) {
			state.resultText = d.result;
		} else if (!state.resultText && state.streamTail) {
			state.resultText = state.streamTail;
		}
		renderDrawer();
	} catch {
		/* keep prior detail */
	}
}

async function runAction(payload, okMsg) {
	try {
		await callAppTool("pi_ui_action", payload);
		if (okMsg) showToast(okMsg);
		await refreshSnapshot();
	} catch (err) {
		showToast(err instanceof Error ? err.message : String(err), true);
	}
}

function openDrawer(agentId, runId) {
	if (!agentId || agentId.toLowerCase() === "coordinator") return;
	const found = getAgentById(agentId);
	state.drawerAgentId = agentId;
	state.drawerRunId = runId || (found && found.run_id) || null;
	$("drawerBackdrop").classList.add("open");
	$("drawer").classList.add("open");
	renderDrawer();
	void refreshDrawerDetail(true);
}

function closeDrawer() {
	state.drawerAgentId = null;
	state.drawerRunId = null;
	$("drawerBackdrop").classList.remove("open");
	$("drawer").classList.remove("open");
}

// ─── Header ────────────────────────────────────────────────────────────────

function renderHeader() {
	const { title } = deriveSwarmTitleAndGoal();
	$("swarmTitle").textContent = title;

	const agents = getAllAgents();
	const activeCount = agents.filter(isAgentActive).length + 1; // +1 Coordinator
	const totalCost = agents.reduce((s, a) => s + (a.cost_usd || 0), 0);
	$("headerStats").textContent = `${fmtCost(totalCost)} · ${agents.filter(isAgentActive).length} active`;

	$("tabBoardCount").textContent = String(state.boardEntries.length);
	$("tabMembersCount").textContent = String(activeCount);

	// Populate quiet board/wave selector
	const sel = $("boardPicker");
	const boards = (state.snapshot && state.snapshot.boards) || [];
	sel.textContent = "";
	if (boards.length === 0) {
		const o = document.createElement("option");
		o.value = "";
		o.textContent = "All recent";
		sel.appendChild(o);
	} else {
		for (const b of boards) {
			const o = document.createElement("option");
			o.value = b.board_id;
			o.textContent = b.board_id;
			sel.appendChild(o);
		}
		sel.value = state.selectedBoardId || boards[0].board_id;
	}
}

// ─── Tab 1: Overview ───────────────────────────────────────────────────────

function statusGlyphEl(status) {
	const span = document.createElement("span");
	if (status === "done") {
		span.className = "st-glyph done";
		span.textContent = "✓";
	} else if (status === "running") {
		span.className = "st-glyph running";
		span.textContent = "●";
	} else if (status === "idle") {
		span.className = "st-glyph idle";
		span.textContent = "○";
	} else if (status === "aborted" || status === "stopped") {
		span.className = "st-glyph stopped";
		span.textContent = "■";
	} else {
		span.className = "st-glyph error";
		span.textContent = "!";
	}
	return span;
}

function buildThreads(agents) {
	const map = new Map();
	for (const a of agents) {
		const name = a.thread || a.board_id || a.role || "General";
		if (!map.has(name)) map.set(name, []);
		map.get(name).push(a);
	}
	return Array.from(map.entries()).map(([name, list]) => ({ name, agents: list }));
}

function renderOverview() {
	const wrap = $("viewOverview");
	wrap.textContent = "";
	const agents = getAllAgents();
	const { title, goal } = deriveSwarmTitleAndGoal();

	// 1. GOAL card
	const goalCard = document.createElement("section");
	goalCard.className = "card";
	const eyebrow = document.createElement("div");
	eyebrow.className = "eyebrow";
	eyebrow.textContent = "GOAL";
	const gTitle = document.createElement("div");
	gTitle.className = "goal-title";
	gTitle.textContent = title;
	const gSub = document.createElement("div");
	gSub.className = "goal-sub";
	gSub.textContent = goal;
	goalCard.append(eyebrow, gTitle, gSub);
	wrap.appendChild(goalCard);

	// 2. Collapsible Tasks Progress card
	const doneCount = agents.filter(isAgentDone).length;
	const runningCount = agents.filter(isAgentActive).length;
	const stoppedCount = agents.length - doneCount - runningCount;

	const progCard = document.createElement("section");
	progCard.className = "card collapsible";
	const progHead = document.createElement("button");
	progHead.type = "button";
	progHead.className = "card-head-btn";
	progHead.addEventListener("click", () => {
		state.tasksOpen = !state.tasksOpen;
		renderOverview();
	});
	const progLeft = document.createElement("div");
	progLeft.className = "row-left";
	progLeft.appendChild(createProgressRingSvg(doneCount, agents.length, 18));
	const pText = document.createElement("span");
	pText.className = "prog-text";
	const pStrong = document.createElement("strong");
	pStrong.textContent = `${doneCount} of ${agents.length}`;
	const parts = [" tasks done"];
	if (runningCount > 0) parts.push(` · ${runningCount} active`);
	if (stoppedCount > 0) parts.push(` · ${stoppedCount} stopped`);
	pText.append(pStrong, document.createTextNode(parts.join("")));
	progLeft.appendChild(pText);
	const chev = document.createElement("span");
	chev.className = "chev";
	chev.textContent = state.tasksOpen ? "⌃" : "⌄";
	progHead.append(progLeft, chev);
	progCard.appendChild(progHead);

	if (state.tasksOpen) {
		const taskList = document.createElement("div");
		taskList.className = "task-rows";
		if (agents.length === 0) {
			const em = document.createElement("div");
			em.className = "muted-empty";
			em.textContent = "No Pi workers spawned yet. Spawn workers via pi_spawn to populate the wave.";
			taskList.appendChild(em);
		} else {
			for (const a of agents.slice(0, 14)) {
				const row = document.createElement("div");
				row.className = "task-row";
				row.addEventListener("click", () => openDrawer(a.agent_id, a.run_id));
				row.appendChild(statusGlyphEl(a.status));

				const mid = document.createElement("div");
				mid.className = "task-mid";
				const t1 = document.createElement("div");
				t1.className = "task-title";
				t1.textContent = a.task_title || a.agent_id;
				const t2 = document.createElement("div");
				t2.className = "task-sub";
				const post = latestBoardPostBy(a.agent_id);
				if (a.status === "running" && a.last_tool) {
					t2.textContent = `${a.last_tool}${a.stream_chars > 0 ? ` · ${fmtChars(a.stream_chars)} chars` : ""}`;
				} else if (post) {
					t2.textContent = post.entry.message.replace(/^@\S+\s+/, "").slice(0, 110);
				} else if (a.error) {
					t2.textContent = a.error.slice(0, 110);
				} else if (a.stream_chars > 0) {
					t2.textContent = `Streamed ${fmtChars(a.stream_chars)} chars (${a.turns || 0}t · ${a.tool_calls || 0} tools)`;
				} else {
					t2.textContent = "No posts yet";
				}
				mid.append(t1, t2);
				row.appendChild(mid);
				row.appendChild(createMemberPill(a.agent_id, () => openDrawer(a.agent_id, a.run_id)));
				taskList.appendChild(row);
			}
		}
		progCard.appendChild(taskList);
	}
	wrap.appendChild(progCard);

	// 3. Threads section
	const threads = buildThreads(agents);
	if (threads.length > 0) {
		const secLbl = document.createElement("h3");
		secLbl.className = "sec-title";
		secLbl.textContent = "Threads";
		wrap.appendChild(secLbl);

		for (const th of threads) {
			const collapsed = state.collapsedThreads.has(th.name);
			const thDone = th.agents.filter(isAgentDone).length;
			const thRun = th.agents.filter(isAgentActive).length;
			const thStop = th.agents.length - thDone - thRun;

			const card = document.createElement("section");
			card.className = "card thread-card";
			const head = document.createElement("button");
			head.type = "button";
			head.className = "card-head-btn";
			head.addEventListener("click", () => {
				if (collapsed) state.collapsedThreads.delete(th.name);
				else state.collapsedThreads.add(th.name);
				renderOverview();
			});

			const left = document.createElement("div");
			left.className = "row-left";
			const dot = document.createElement("span");
			dot.className = thRun > 0 ? "sdot running" : (thDone === th.agents.length ? "sdot done" : "sdot");
			const name = document.createElement("span");
			name.className = "thread-name";
			name.textContent = th.name;
			const sub = document.createElement("span");
			sub.className = "muted";
			sub.textContent = thRun > 0 ? `${thRun} running` : (thStop > 0 ? `${thStop} stopped` : "all done");
			left.append(dot, name, sub);

			const right = document.createElement("div");
			right.className = "row-right";
			const bar = document.createElement("div");
			bar.className = "mini-bar";
			const fill = document.createElement("div");
			fill.className = "mini-bar-fill";
			fill.style.width = `${th.agents.length > 0 ? Math.round((thDone / th.agents.length) * 100) : 0}%`;
			bar.appendChild(fill);
			const frac = document.createElement("span");
			frac.className = "muted mono";
			frac.textContent = `${thDone}/${th.agents.length}`;
			const ch = document.createElement("span");
			ch.className = "chev";
			ch.textContent = collapsed ? "⌄" : "⌃";
			right.append(bar, frac, ch);
			head.append(left, right);
			card.appendChild(head);

			if (!collapsed) {
				const list = document.createElement("div");
				list.className = "thread-rows";
				for (const a of th.agents) {
					const r = document.createElement("div");
					r.className = "thread-row";
					r.addEventListener("click", () => openDrawer(a.agent_id, a.run_id));
					r.appendChild(statusGlyphEl(a.status));
					const txt = document.createElement("span");
					txt.className = "thread-task";
					txt.textContent = a.task_title || a.agent_id;
					r.append(txt, createMemberPill(a.agent_id, () => openDrawer(a.agent_id, a.run_id)));
					list.appendChild(r);
				}
				card.appendChild(list);
			}
			wrap.appendChild(card);
		}
	}

	// 4. The team section
	const teamLbl = document.createElement("h3");
	teamLbl.className = "sec-title";
	teamLbl.textContent = "The team";
	wrap.appendChild(teamLbl);

	const teamGrid = document.createElement("div");
	teamGrid.className = "team-grid";

	// Coordinator card
	const coordCard = document.createElement("div");
	coordCard.className = "card team-card";
	coordCard.appendChild(createAvatarSvg("coordinator", 44));
	const cInfo = document.createElement("div");
	cInfo.className = "team-info";
	const cName = document.createElement("div");
	cName.className = "team-name";
	cName.textContent = "Coordinator";
	const cSub = document.createElement("div");
	cSub.className = "team-sub";
	cSub.textContent = runningCount > 0 ? `orchestrating ${runningCount} active Pi worker(s)` : "pi_orchestrator";
	cInfo.append(cName, cSub);
	coordCard.appendChild(cInfo);
	teamGrid.appendChild(coordCard);

	for (const a of agents.filter(isAgentActive)) {
		const card = document.createElement("div");
		card.className = "card team-card clickable";
		card.addEventListener("click", () => openDrawer(a.agent_id, a.run_id));
		card.appendChild(createAvatarSvg(a.agent_id, 44));
		const info = document.createElement("div");
		info.className = "team-info";
		const nm = document.createElement("div");
		nm.className = "team-name";
		nm.textContent = a.agent_id;
		const sub = document.createElement("div");
		sub.className = "team-sub";
		sub.textContent = a.last_tool
			? a.last_tool
			: (a.stream_chars > 0 ? `streaming ${fmtChars(a.stream_chars)} chars` : (a.status === "idle" ? "RPC idle" : "thinking…"));
		info.append(nm, sub);
		card.appendChild(info);
		teamGrid.appendChild(card);
	}
	wrap.appendChild(teamGrid);
}

// ─── Tab 2: Board ──────────────────────────────────────────────────────────

function renderBoard() {
	const feed = $("boardFeed");
	const chipsEl = $("boardChips");
	const fromSel = $("boardFromSel");
	const toSel = $("boardToSel");
	if (!feed) return;

	// Collect participant roster (coordinator + spawned agents + board senders)
	const counts = new Map([["coordinator", 0]]);
	for (const a of getAllAgents()) counts.set(a.agent_id, 0);
	for (const e of state.boardEntries) {
		counts.set(e.sender, (counts.get(e.sender) || 0) + 1);
	}
	const names = Array.from(counts.keys());

	// Update From / To dropdowns preserving selection
	const fillSelect = (sel, prefix, cur) => {
		sel.textContent = "";
		const any = document.createElement("option");
		any.value = "";
		any.textContent = `${prefix} anyone`;
		sel.appendChild(any);
		for (const n of names) {
			const opt = document.createElement("option");
			opt.value = n;
			opt.textContent = `${prefix} ${n}`;
			sel.appendChild(opt);
		}
		sel.value = cur;
	};
	fillSelect(fromSel, "From", state.boardFrom);
	fillSelect(toSel, "To", state.boardTo);

	// Activity chips
	chipsEl.textContent = "";
	for (const n of names.slice(0, 12)) {
		const chip = document.createElement("button");
		chip.type = "button";
		chip.className = `act-chip${state.boardFrom === n ? " active" : ""}`;
		chip.textContent = `${n} `;
		const cnt = document.createElement("span");
		cnt.className = "act-cnt";
		cnt.textContent = String(counts.get(n) || 0);
		chip.appendChild(cnt);
		chip.addEventListener("click", () => {
			state.boardFrom = state.boardFrom === n ? "" : n;
			renderBoard();
		});
		chipsEl.appendChild(chip);
	}

	const q = state.boardSearch.trim().toLowerCase();
	const filtered = state.boardEntries
		.map((e, idx) => ({ e, num: idx + 1 }))
		.filter(({ e }) => {
			if (state.boardFrom && e.sender !== state.boardFrom) return false;
			if (state.boardTo) {
				const tl = state.boardTo.toLowerCase();
				const ms = (e.mentions || []).map((m) => m.toLowerCase());
				if (!ms.includes(tl) && !ms.includes("all")) return false;
			}
			if (q) {
				const hay = `${e.sender} ${e.message} ${(e.mentions || []).join(" ")}`.toLowerCase();
				if (!hay.includes(q)) return false;
			}
			return true;
		});

	feed.textContent = "";
	if (filtered.length === 0) {
		const em = document.createElement("div");
		em.className = "muted-empty";
		em.textContent = state.selectedBoardId
			? `No matching posts on board "${state.selectedBoardId}".`
			: "No shared board posts yet. Post below to coordinate or steer workers.";
		feed.appendChild(em);
		return;
	}

	const cwd = defaultCwd();
	for (const { e, num } of filtered) {
		const item = document.createElement("article");
		item.className = "post-row";
		const av = createAvatarSvg(e.sender, 28);
		av.addEventListener("click", () => openDrawer(e.sender));
		item.appendChild(av);

		const col = document.createElement("div");
		col.className = "post-col";
		const head = document.createElement("div");
		head.className = "post-head";
		const left = document.createElement("div");
		left.className = "post-who";
		const senderBtn = document.createElement("button");
		senderBtn.type = "button";
		senderBtn.className = "post-sender";
		senderBtn.textContent = `@${e.sender}`;
		senderBtn.addEventListener("click", () => openDrawer(e.sender));
		left.appendChild(senderBtn);

		const mentions = (e.mentions || []).slice(0, 3);
		if (mentions.length > 0) {
			const arrow = document.createElement("span");
			arrow.className = "muted";
			arrow.textContent = " → ";
			const rec = document.createElement("span");
			rec.className = "muted";
			rec.textContent = mentions.map((m) => `@${m}`).join(", ");
			left.append(arrow, rec);
		}
		const meta = document.createElement("span");
		meta.className = "post-meta";
		meta.textContent = `#${num} · ${fmtClock(e.ts)}`;
		head.append(left, meta);
		col.appendChild(head);

		const body = document.createElement("div");
		const isLong = e.message.length > 520 && !state.expandedPosts.has(e.id);
		body.className = isLong ? "post-body clamped" : "post-body";
		renderRichMarkdown(body, e.message, { onFileClick: (p) => void openFileInHost(cwd, p) });
		col.appendChild(body);

		if (e.message.length > 520) {
			const more = document.createElement("button");
			more.type = "button";
			more.className = "link-more";
			more.textContent = isLong ? "Show full post" : "Collapse";
			more.addEventListener("click", () => {
				if (isLong) state.expandedPosts.add(e.id);
				else state.expandedPosts.delete(e.id);
				renderBoard();
			});
			col.appendChild(more);
		}

		item.appendChild(col);
		feed.appendChild(item);
	}

	if (state.boardFollow) {
		feed.scrollTop = feed.scrollHeight;
	}
}

// ─── Tab 3: Members ────────────────────────────────────────────────────────

function renderMembers() {
	const wrap = $("membersList");
	if (!wrap) return;
	wrap.textContent = "";

	const q = state.memberSearch.trim().toLowerCase();
	const agents = getAllAgents().filter((a) => {
		if (!q) return true;
		const hay = `${a.agent_id} ${a.task_title || ""} ${a.model || ""} ${a.role || ""}`.toLowerCase();
		return hay.includes(q);
	});
	const activeWorkers = agents.filter(isAgentActive);
	const retiredWorkers = agents.filter((a) => !isAgentActive(a));

	// Coordinator always in Active (unless filtered out)
	if (!q || "coordinator".includes(q)) {
		const row = document.createElement("div");
		row.className = "member-row";
		const avWrap = document.createElement("div");
		avWrap.className = "av-wrap";
		avWrap.appendChild(createAvatarSvg("coordinator", 38));
		const dot = document.createElement("span");
		dot.className = "av-live-dot";
		avWrap.appendChild(dot);

		const mid = document.createElement("div");
		mid.className = "member-mid";
		const l1 = document.createElement("div");
		l1.className = "member-l1";
		const nm = document.createElement("span");
		nm.className = "member-name";
		nm.textContent = "@coordinator";
		const st = document.createElement("span");
		st.className = "member-state-blue";
		st.textContent = activeWorkers.length > 0 ? "Coordinator · Working" : "Coordinator · Ready";
		l1.append(nm, st);
		const l2 = document.createElement("div");
		l2.className = "member-l2";
		l2.textContent = activeWorkers.length > 0 ? `monitoring ${activeWorkers.length} worker(s)` : "pi-orchestrator";
		mid.append(l1, l2);

		const right = document.createElement("div");
		right.className = "member-right";
		const lastC = latestBoardPostBy("coordinator");
		right.textContent = lastC ? `coordinator · #${lastC.num}` : "coordinator";

		row.append(avWrap, mid, right);
		wrap.appendChild(row);
	}

	for (const a of activeWorkers) {
		wrap.appendChild(buildMemberRow(a, true));
	}

	// Collapsible RETIRED section
	if (retiredWorkers.length > 0) {
		const divider = document.createElement("div");
		divider.className = "hairline";
		wrap.appendChild(divider);

		const rHead = document.createElement("button");
		rHead.type = "button";
		rHead.className = "retired-head";
		rHead.addEventListener("click", () => {
			state.retiredOpen = !state.retiredOpen;
			renderMembers();
		});
		const rLbl = document.createElement("span");
		rLbl.textContent = `RETIRED ${retiredWorkers.length}`;
		const rCh = document.createElement("span");
		rCh.className = "chev";
		rCh.textContent = state.retiredOpen ? "⌃" : "⌄";
		rHead.append(rLbl, rCh);
		wrap.appendChild(rHead);

		if (state.retiredOpen) {
			for (const a of retiredWorkers) {
				wrap.appendChild(buildMemberRow(a, false));
			}
		}
	}
}

function buildMemberRow(a, active) {
	const row = document.createElement("div");
	row.className = "member-row clickable";
	row.addEventListener("click", () => openDrawer(a.agent_id, a.run_id));

	const avWrap = document.createElement("div");
	avWrap.className = "av-wrap";
	avWrap.appendChild(createAvatarSvg(a.agent_id, 38, { dim: !active }));
	if (active) {
		const dot = document.createElement("span");
		dot.className = a.status === "idle" ? "av-live-dot idle" : "av-live-dot";
		avWrap.appendChild(dot);
	}

	const mid = document.createElement("div");
	mid.className = "member-mid";
	const l1 = document.createElement("div");
	l1.className = "member-l1";
	const nm = document.createElement("span");
	nm.className = "member-name";
	nm.textContent = `@${a.agent_id}`;
	l1.appendChild(nm);

	if (active) {
		const st = document.createElement("span");
		st.className = "member-state-blue";
		st.textContent = a.mode === "rpc"
			? (a.status === "idle" ? "RPC · Idle" : "RPC · Working")
			: `${a.role || "Worker"} · Working`;
		l1.appendChild(st);
	} else {
		const tt = document.createElement("span");
		tt.className = "member-task-inline";
		tt.textContent = a.task_title || a.status;
		l1.appendChild(tt);
	}

	const l2 = document.createElement("div");
	l2.className = "member-l2";
	const post = latestBoardPostBy(a.agent_id);
	if (active) {
		const parts = [];
		if (a.last_tool) parts.push(a.last_tool);
		if (a.stream_chars > 0) parts.push(`streaming ${fmtChars(a.stream_chars)} chars`);
		if (typeof a.idle_ms === "number" && a.idle_ms >= 20_000) parts.push(`silent ${fmtMs(a.idle_ms)}`);
		l2.textContent = parts.join(" · ") || "running…";
	} else if (post) {
		l2.textContent = post.entry.message.replace(/^@\S+\s+/, "").slice(0, 120);
	} else if (a.error) {
		l2.textContent = `${a.status}: ${a.error.slice(0, 100)}`;
	} else if (a.stream_chars > 0) {
		l2.textContent = `${a.status}${a.partial_result ? " (partial)" : ""} · ${fmtChars(a.stream_chars)} chars · ${a.turns || 0}t · ${a.tool_calls || 0} tools`;
	} else {
		l2.textContent = "No posts yet";
	}
	mid.append(l1, l2);

	const right = document.createElement("div");
	right.className = "member-right";
	const metaParts = [a.model || "auto"];
	if (a.cost_usd > 0) metaParts.push(fmtCost(a.cost_usd));
	if (post) metaParts.push(`#${post.num}`);
	right.textContent = metaParts.join(" · ");

	row.append(avWrap, mid, right);
	return row;
}

// ─── Tab 4: Graph (Hive + Mentions + Time-Travel Scrubber) ─────────────────

function buildGraphSteps() {
	if (state.boardEntries.length > 0) {
		return state.boardEntries.map((e, idx) => ({
			num: idx + 1,
			ts: e.ts,
			sender: e.sender,
			mentions: e.mentions || [],
			message: e.message,
			doneMember: /\[done\]/i.test(e.message) ? e.sender : null,
		}));
	}
	// Synthesize timeline steps from agents when no board posts exist yet
	const agents = getAllAgents();
	const steps = [];
	agents.forEach((a, idx) => {
		steps.push({
			num: idx + 1,
			ts: a.started_at || a.updated_at || new Date().toISOString(),
			sender: "coordinator",
			mentions: [a.agent_id],
			message: `Dispatched **${a.agent_id}** (${a.role || "worker"} · \`${a.model || "auto"}\`): ${a.task_title || ""}`,
			doneMember: isAgentDone(a) ? a.agent_id : null,
		});
	});
	return steps;
}

function renderGraph() {
	const canvas = $("graphCanvas");
	const detailCard = $("graphDetailCard");
	const legend = $("graphLegend");
	if (!canvas) return;

	const steps = buildGraphSteps();
	const total = steps.length;
	if (state.graphFollowLive || state.graphIndex >= total) {
		state.graphIndex = Math.max(0, total - 1);
	}
	const slider = $("graphSlider");
	slider.max = String(Math.max(0, total - 1));
	slider.value = String(state.graphIndex);

	const cur = total > 0 ? steps[state.graphIndex] : null;
	const t0 = total > 0 ? new Date(steps[0].ts).getTime() : 0;
	const tCur = cur ? new Date(cur.ts).getTime() : 0;
	const deltaMs = tCur > t0 ? tCur - t0 : 0;

	$("graphMeta").textContent = cur
		? `${state.graphIndex + 1} of ${total} · #${cur.num} at ${fmtClock(cur.ts)}${deltaMs > 0 ? ` (+${fmtMs(deltaMs)})` : ""}`
		: "0 of 0 · No events yet";

	$("graphPlayBtn").textContent = state.graphPlaying ? "❚❚" : "▶";
	$("graphLiveBtn").classList.toggle("active", state.graphFollowLive);
	$("modeHiveBtn").classList.toggle("active", state.graphMode === "hive");
	$("modeMentionsBtn").classList.toggle("active", state.graphMode === "mentions");
	$("mentionsExtras").style.display = state.graphMode === "mentions" ? "inline-flex" : "none";
	$("exportSvgBtn").style.display = state.graphMode === "mentions" ? "inline-flex" : "none";

	const agents = getAllAgents();
	const stepsUpTo = total > 0 ? steps.slice(0, state.graphIndex + 1) : [];

	// Determine done set at this point in replay
	const doneIds = new Set();
	for (const st of stepsUpTo) {
		if (st.doneMember) doneIds.add(st.doneMember);
	}
	if (state.graphIndex === total - 1) {
		for (const a of agents) {
			if (isAgentDone(a)) doneIds.add(a.agent_id);
		}
	}

	const allCount = stepsUpTo.filter((s) => (s.mentions || []).includes("all")).length;

	if (state.graphMode === "hive") {
		const threads = buildThreads(agents).map((th) => ({
			name: th.name,
			members: th.agents.map((a) => a.agent_id),
		}));
		lastGraphSvg = renderHiveSvg(canvas, {
			threads,
			activeStep: cur,
			doneIds,
			totalTasks: agents.length,
			doneTasks: doneIds.size,
			onSelectMember: (id) => openDrawer(id),
		});
		legend.innerHTML =
			'<span><i class="lg-line green"></i> Tasks done</span>' +
			'<span><i class="lg-line blue"></i> Message just sent</span>' +
			'<span><i class="lg-line amber dashed"></i> Waiting on</span>';
	} else {
		const nodeMap = new Map([["coordinator", { id: "coordinator", active: true }]]);
		for (const a of agents) {
			nodeMap.set(a.agent_id.toLowerCase(), { id: a.agent_id, active: isAgentActive(a) });
		}
		for (const st of steps) {
			const sKey = String(st.sender || "").toLowerCase();
			if (sKey && !nodeMap.has(sKey)) nodeMap.set(sKey, { id: st.sender, active: false });
			for (const m of st.mentions || []) {
				const mKey = m.toLowerCase();
				if (mKey !== "all" && !nodeMap.has(mKey)) nodeMap.set(mKey, { id: m, active: false });
			}
		}
		lastGraphSvg = renderMentionsSvg(canvas, {
			nodes: Array.from(nodeMap.values()),
			stepsUpToCursor: stepsUpTo,
			activeStep: cur,
			hideInactive: state.graphHideInactive,
			expandAll: state.graphExpandAll,
			onSelectMember: (id) => openDrawer(id),
		});
		legend.innerHTML =
			'<span>→ @mention, width = count</span>' +
			'<span>⇢ via @all</span>' +
			'<span>◌ posted with no mention</span>' +
			`<span class="lg-pill">@all ${allCount}</span><span>@all posts, drawn by Expand @all</span>`;
	}

	// Synchronized Markdown detail card below graph
	detailCard.textContent = "";
	if (!cur) {
		detailCard.style.display = "none";
		return;
	}
	detailCard.style.display = "block";
	const head = document.createElement("div");
	head.className = "post-head";
	const who = document.createElement("div");
	who.className = "post-who";
	const sEl = document.createElement("strong");
	sEl.textContent = cur.sender;
	who.appendChild(sEl);
	if (cur.mentions && cur.mentions.length > 0) {
		const arr = document.createElement("span");
		arr.className = "muted";
		arr.textContent = ` → ${cur.mentions.map((m) => `@${m}`).join(", ")}`;
		who.appendChild(arr);
	}
	const tm = document.createElement("span");
	tm.className = "post-meta";
	tm.textContent = fmtClock(cur.ts);
	head.append(who, tm);
	detailCard.appendChild(head);

	const body = document.createElement("div");
	body.className = "post-body";
	renderRichMarkdown(body, cur.message, { onFileClick: (p) => void openFileInHost(defaultCwd(), p) });
	detailCard.appendChild(body);
}

// ─── Slide-Over Member Detail Drawer (Pi Swarm Superpowers) ────────────────

function renderDiffLines(container, patchText) {
	container.textContent = "";
	for (const line of patchText.split(/\r?\n/)) {
		const div = document.createElement("div");
		div.className =
			line.startsWith("+") && !line.startsWith("+++")
				? "diff-line add"
				: line.startsWith("-") && !line.startsWith("---")
					? "diff-line del"
					: line.startsWith("@@") || line.startsWith("diff ")
						? "diff-line hunk"
						: "diff-line";
		div.textContent = line;
		container.appendChild(div);
	}
}

function renderDrawer() {
	if (!state.drawerAgentId) return;
	const a = getAgentById(state.drawerAgentId) || (state.detail && state.detail.agent);
	const d = state.detail;
	const titleEl = $("drawerTitle");
	const subEl = $("drawerSub");
	const actsEl = $("drawerActions");
	const body = $("drawerBody");
	const avHost = $("drawerAvatar");

	avHost.textContent = "";
	avHost.appendChild(createAvatarSvg(state.drawerAgentId, 34));
	titleEl.textContent = `@${state.drawerAgentId}`;
	subEl.textContent = a
		? `${a.status}${a.partial_result ? " (partial)" : ""} · ${a.model || "auto"} · ${fmtCost(a.cost_usd)} · ${a.turns || 0}t · ${a.tool_calls || 0} tools`
		: "Loading…";

	actsEl.textContent = "";
	if (a && !a.from_disk && isAgentActive(a)) {
		const steerBtn = document.createElement("button");
		steerBtn.type = "button";
		steerBtn.className = "btn";
		steerBtn.textContent = a.mode === "rpc" ? "RPC Steer" : "@Steer";
		steerBtn.addEventListener("click", () => {
			closeDrawer();
			state.composerMode = a.mode === "rpc" ? "rpc" : "board";
			setActiveTab("board");
			if (a.mode !== "rpc") {
				const inp = $("composerInput");
				if (inp && !inp.value.startsWith(`@${a.agent_id}`)) inp.value = `@${a.agent_id} ${inp.value}`;
			}
			renderComposer();
			$("composerInput")?.focus();
		});
		actsEl.appendChild(steerBtn);

		if (a.mode === "rpc") {
			const cBtn = document.createElement("button");
			cBtn.type = "button";
			cBtn.className = "btn";
			cBtn.textContent = "Close";
			cBtn.addEventListener("click", () => void runAction({ action: "close", agent_id: a.agent_id }, `Closing ${a.agent_id}`));
			actsEl.appendChild(cBtn);
		}
		const aBtn = document.createElement("button");
		aBtn.type = "button";
		aBtn.className = "btn danger";
		aBtn.textContent = "Abort";
		aBtn.addEventListener("click", () => void runAction({ action: "abort", agent_id: a.agent_id }, `Aborted ${a.agent_id}`));
		actsEl.appendChild(aBtn);
	}

	document.querySelectorAll(".dtab").forEach((b) => {
		b.classList.toggle("active", b.getAttribute("data-dtab") === state.drawerTab);
	});

	body.textContent = "";
	if (!a) return;

	if (state.drawerTab === "timeline") {
		const bar = document.createElement("div");
		bar.className = "tl-bar";
		for (const [k, lbl] of [["all", "All"], ["tools", "Tools"], ["output", "Output"], ["errors", "Errors"]]) {
			const c = document.createElement("button");
			c.type = "button";
			c.className = `act-chip${state.timelineFilter === k ? " active" : ""}`;
			c.textContent = lbl;
			c.addEventListener("click", () => {
				state.timelineFilter = k;
				renderDrawer();
			});
			bar.appendChild(c);
		}
		const q = document.createElement("input");
		q.type = "search";
		q.className = "search-sm";
		q.placeholder = "Filter timeline…";
		q.value = state.timelineQuery;
		q.addEventListener("input", (e) => {
			state.timelineQuery = e.target.value || "";
			renderDrawer();
		});
		bar.appendChild(q);
		body.appendChild(bar);

		if (state.streamTail && (a.status === "running" || state.partialResult)) {
			const card = document.createElement("div");
			card.className = "ev-item stream";
			const h = document.createElement("div");
			h.className = "ev-h";
			h.textContent = `${a.status === "running" ? "Live stream" : "Partial stream recovered"} · ${fmtChars(state.streamChars || state.streamTail.length)} chars`;
			const md = document.createElement("div");
			md.className = "post-body";
			renderRichMarkdown(md, state.streamTail, { onFileClick: (p) => void openFileInHost(a.cwd, p) });
			card.append(h, md);
			body.appendChild(card);
		}

		const needle = state.timelineQuery.trim().toLowerCase();
		const filtered = state.events.filter((ev) => {
			if (state.timelineFilter === "tools" && ev.kind !== "tool_start" && ev.kind !== "tool_end") return false;
			if (state.timelineFilter === "output" && ev.kind !== "assistant" && ev.kind !== "thinking") return false;
			if (state.timelineFilter === "errors" && ev.kind !== "error") return false;
			if (needle && !`${ev.summary || ""} ${ev.detail || ""} ${ev.thinking || ""}`.toLowerCase().includes(needle)) return false;
			return true;
		});

		if (filtered.length === 0 && !state.streamTail) {
			const em = document.createElement("div");
			em.className = "muted-empty";
			em.textContent = state.events.length === 0 ? "No timeline events recorded yet." : "No events match this filter.";
			body.appendChild(em);
			return;
		}
		for (const ev of filtered.slice(-120).reverse()) {
			const item = document.createElement("div");
			item.className = `ev-item ${ev.kind}`;
			const h = document.createElement("div");
			h.className = "ev-h";
			const tag = document.createElement("span");
			tag.className = "ev-tag";
			tag.textContent = ev.kind;
			const sum = document.createElement("span");
			sum.className = "ev-sum";
			sum.textContent = ev.summary || "";
			h.append(tag, sum);
			item.appendChild(h);
			if (ev.detail || ev.thinking) {
				const det = document.createElement("details");
				det.className = "ev-det";
				const sm = document.createElement("summary");
				sm.textContent = ev.thinking ? "Details & thinking" : "Details";
				const pre = document.createElement("pre");
				pre.className = "md-pre";
				pre.textContent = [ev.thinking ? `[thinking]\n${ev.thinking}` : "", ev.detail || ""].filter(Boolean).join("\n\n");
				det.append(sm, pre);
				item.appendChild(det);
			}
			body.appendChild(item);
		}
		return;
	}

	if (state.drawerTab === "result") {
		const text = state.resultText || (d && d.result) || state.streamTail || "";
		const bar = document.createElement("div");
		bar.className = "tl-bar";
		const copyBtn = document.createElement("button");
		copyBtn.type = "button";
		copyBtn.className = "btn";
		copyBtn.textContent = "Copy";
		copyBtn.addEventListener("click", () => {
			navigator.clipboard?.writeText(text).then(() => showToast("Copied")).catch(() => {});
		});
		bar.appendChild(copyBtn);

		if (state.caps.updateModelContext && text) {
			const att = document.createElement("button");
			att.type = "button";
			att.className = "btn";
			att.textContent = "Attach to prompt";
			att.addEventListener("click", async () => {
				try {
					await app.updateModelContext({
						content: [{
							type: "text",
							text: `Result from Pi worker ${a.agent_id} (${a.status}):\n\n${text.slice(0, 12000)}`,
							_meta: { "com.google.antigravity/ui": { label: `Pi: ${a.agent_id}` } },
						}],
					});
					showToast(`Attached ${a.agent_id}`);
				} catch (err) {
					showToast(err instanceof Error ? err.message : String(err), true);
				}
			});
			bar.appendChild(att);
		}
		if (state.caps.message && text) {
			const snd = document.createElement("button");
			snd.type = "button";
			snd.className = "btn";
			snd.textContent = "Send to chat";
			snd.addEventListener("click", async () => {
				try {
					await app.sendMessage({
						role: "user",
						content: [{ type: "text", text: `Review Pi worker \`${a.agent_id}\` (${a.status}):\n\n${text.slice(0, 6000)}` }],
					});
					showToast("Sent to conversation");
				} catch (err) {
					showToast(err instanceof Error ? err.message : String(err), true);
				}
			});
			bar.appendChild(snd);
		}
		body.appendChild(bar);

		const mdWrap = document.createElement("div");
		mdWrap.className = "post-body";
		if (text) renderRichMarkdown(mdWrap, text, { onFileClick: (p) => void openFileInHost(a.cwd, p) });
		else mdWrap.textContent = a.status === "running" ? "(Still running — inspect Timeline)" : "(No text output)";
		body.appendChild(mdWrap);

		if (!a.from_disk && a.session_file && a.mode !== "rpc" && !isAgentActive(a)) {
			const rBox = document.createElement("div");
			rBox.className = "resume-row";
			const inp = document.createElement("input");
			inp.type = "text";
			inp.className = "search-sm";
			inp.placeholder = `Warm-resume @${a.agent_id} (reuses session & prompt cache)…`;
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = "btn primary";
			btn.textContent = "Resume";
			btn.addEventListener("click", () => {
				const inst = inp.value.trim();
				if (!inst) return;
				inp.value = "";
				void runAction({ action: "resume", agent_id: a.agent_id, instruction: inst }, `Resumed ${a.agent_id}`);
			});
			rBox.append(inp, btn);
			body.appendChild(rBox);
		}
		return;
	}

	if (state.drawerTab === "diff") {
		const git = d && d.git;
		if (!git || (!git.files_changed?.length && !git.diff_stat && !git.diff_patch)) {
			const em = document.createElement("div");
			em.className = "muted-empty";
			em.textContent = "No scoped git changes for this worker.";
			body.appendChild(em);
			return;
		}
		const pills = document.createElement("div");
		pills.className = "tl-bar";
		for (const f of git.files_changed || []) {
			const b = document.createElement("button");
			b.type = "button";
			b.className = "md-code clickable";
			b.textContent = f;
			b.title = "Open in Antigravity";
			b.addEventListener("click", () => void openFileInHost(git.cwd || a.cwd, f));
			pills.appendChild(b);
		}
		body.appendChild(pills);
		if (git.diff_stat) {
			const pre = document.createElement("pre");
			pre.className = "md-pre";
			pre.textContent = git.diff_stat;
			body.appendChild(pre);
		}
		if (git.diff_patch) {
			const box = document.createElement("div");
			box.className = "diff-box";
			renderDiffLines(box, git.diff_patch);
			body.appendChild(box);
		}
		return;
	}

	if (state.drawerTab === "artifacts") {
		const imgs = [...((d && d.artifacts) || []), ...state.boardArtifacts];
		if (imgs.length === 0) {
			const em = document.createElement("div");
			em.className = "muted-empty";
			em.textContent = "No local .png/.jpg/.webp artifacts referenced.";
			body.appendChild(em);
			return;
		}
		const grid = document.createElement("div");
		grid.className = "art-grid";
		for (const img of imgs) {
			const fig = document.createElement("figure");
			fig.className = "art-card";
			const el = document.createElement("img");
			el.src = img.dataUrl;
			el.alt = img.path;
			const cap = document.createElement("figcaption");
			cap.textContent = `${img.path} (${(img.bytes / 1024).toFixed(1)} KiB)`;
			fig.append(el, cap);
			grid.appendChild(fig);
		}
		body.appendChild(grid);
		return;
	}

	// Guardrails tab
	const kv = [
		["agent_id", a.agent_id],
		["run_id", a.run_id || "—"],
		["mode", a.mode || "oneshot"],
		["role", a.role || "(unrestricted)"],
		["cwd", a.cwd || "—"],
		["worktree", a.worktree || "(shared tree)"],
		["allow_write", (a.allow_write || []).join(", ") || "(unrestricted)"],
		["deny_commands", (a.deny_commands || []).join(", ") || "(none)"],
		["no_commit", a.no_commit ? "true" : "false"],
		["session_file", a.session_file || "(none)"],
	];
	const tbl = document.createElement("table");
	tbl.className = "kv-table";
	for (const [k, v] of kv) {
		const tr = document.createElement("tr");
		const td1 = document.createElement("td");
		td1.className = "kv-k";
		td1.textContent = k;
		const td2 = document.createElement("td");
		td2.className = "kv-v";
		td2.textContent = v;
		tr.append(td1, td2);
		tbl.appendChild(tr);
	}
	body.appendChild(tbl);
	if (d && d.stderr_tail) {
		const pre = document.createElement("pre");
		pre.className = "md-pre err-pre";
		pre.textContent = d.stderr_tail;
		body.appendChild(pre);
	}
}

// ─── Composer & Tabs ───────────────────────────────────────────────────────

function renderComposer() {
	const rpcTargets = getAllAgents().filter((a) => !a.from_disk && a.mode === "rpc" && isAgentActive(a));
	const rpcBtn = $("modeRpcBtn");
	const behSel = $("rpcBehaviorSel");
	rpcBtn.disabled = rpcTargets.length === 0;
	if (rpcTargets.length === 0 && state.composerMode === "rpc") state.composerMode = "board";
	$("modeBoardBtn").classList.toggle("active", state.composerMode === "board");
	rpcBtn.classList.toggle("active", state.composerMode === "rpc");
	behSel.style.display = state.composerMode === "rpc" ? "inline-block" : "none";
	$("composerInput").placeholder =
		state.composerMode === "rpc" && rpcTargets[0]
			? `Send live RPC ${state.rpcBehavior} to @${rpcTargets[0].agent_id}…`
			: `Post to board "${state.selectedBoardId || "swarm"}" (@all or @worker-id auto-steers on turn_end)…`;
}

function setActiveTab(tab) {
	state.activeTab = tab;
	document.querySelectorAll(".utab").forEach((b) => {
		b.classList.toggle("active", b.getAttribute("data-tab") === tab);
	});
	$("viewOverview").style.display = tab === "overview" ? "flex" : "none";
	$("viewBoard").style.display = tab === "board" ? "flex" : "none";
	$("viewMembers").style.display = tab === "members" ? "flex" : "none";
	$("viewGraph").style.display = tab === "graph" ? "flex" : "none";
	if (tab === "graph") renderGraph();
	if (tab === "board") renderBoard();
}

function renderAll() {
	renderHeader();
	renderOverview();
	renderBoard();
	renderMembers();
	renderGraph();
	renderComposer();
	if (state.drawerAgentId) renderDrawer();
}

function stopPlayback() {
	state.graphPlaying = false;
	if (playTimer) {
		clearTimeout(playTimer);
		playTimer = null;
	}
	renderGraph();
}

function scheduleNextPlayStep() {
	if (!state.graphPlaying) return;
	const steps = buildGraphSteps();
	if (state.graphIndex >= steps.length - 1) {
		stopPlayback();
		return;
	}
	let delay = Math.round(900 / state.graphSpeed);
	if (state.graphPacing === "realtime" && steps[state.graphIndex + 1]) {
		const dt = new Date(steps[state.graphIndex + 1].ts).getTime() - new Date(steps[state.graphIndex].ts).getTime();
		if (Number.isFinite(dt) && dt > 0) {
			delay = Math.max(250, Math.min(4000, Math.round(dt / state.graphSpeed)));
		}
	}
	playTimer = setTimeout(() => {
		state.graphIndex += 1;
		renderGraph();
		scheduleNextPlayStep();
	}, delay);
}

function syncPolling() {
	$("liveToggle").classList.toggle("on", state.live);
	if (pollTimer) {
		clearInterval(pollTimer);
		pollTimer = null;
	}
	if (state.live) {
		pollTimer = setInterval(() => void refreshSnapshot(), 2500);
	}
}

function wireEvents() {
	document.querySelectorAll(".utab").forEach((b) => {
		b.addEventListener("click", () => setActiveTab(b.getAttribute("data-tab") || "overview"));
	});

	$("liveToggle").addEventListener("click", () => {
		state.live = !state.live;
		syncPolling();
		if (state.live) void refreshSnapshot();
	});

	$("boardPicker").addEventListener("change", (e) => {
		state.selectedBoardId = e.target.value || null;
		renderComposer();
		void refreshBoardTail(true);
	});

	// Board controls
	$("boardSearchInput").addEventListener("input", (e) => {
		state.boardSearch = e.target.value || "";
		renderBoard();
	});
	$("boardFilterToggle").addEventListener("click", () => {
		state.boardFiltersOpen = !state.boardFiltersOpen;
		$("boardFilterBar").style.display = state.boardFiltersOpen ? "flex" : "none";
	});
	$("boardFromSel").addEventListener("change", (e) => {
		state.boardFrom = e.target.value || "";
		renderBoard();
	});
	$("boardToSel").addEventListener("change", (e) => {
		state.boardTo = e.target.value || "";
		renderBoard();
	});
	$("boardFollowSwitch").addEventListener("change", (e) => {
		state.boardFollow = e.target.checked;
		if (state.boardFollow) renderBoard();
	});

	// Composer
	$("modeBoardBtn").addEventListener("click", () => {
		state.composerMode = "board";
		renderComposer();
	});
	$("modeRpcBtn").addEventListener("click", () => {
		state.composerMode = "rpc";
		renderComposer();
	});
	$("rpcBehaviorSel").addEventListener("change", (e) => {
		state.rpcBehavior = e.target.value || "steer";
		renderComposer();
	});
	const sendComposer = () => {
		const inp = $("composerInput");
		const text = (inp.value || "").trim();
		if (!text) return;
		inp.value = "";
		if (state.composerMode === "rpc") {
			const target = getAllAgents().find((a) => !a.from_disk && a.mode === "rpc" && isAgentActive(a));
			if (!target) return;
			void runAction(
				{ action: "send_input", agent_id: target.agent_id, message: text, behavior: state.rpcBehavior },
				`Sent RPC ${state.rpcBehavior} to @${target.agent_id}`,
			);
		} else {
			const bid = state.selectedBoardId || "swarm-board";
			state.selectedBoardId = bid;
			void runAction(
				{ action: "board_post", board_id: bid, sender: "coordinator", message: text },
				`Posted to ${bid}`,
			);
		}
	};
	$("composerSendBtn").addEventListener("click", sendComposer);
	$("composerInput").addEventListener("keydown", (e) => {
		if (e.key === "Enter" && !e.shiftKey) {
			e.preventDefault();
			sendComposer();
		}
	});

	// Members search
	$("memberSearchInput").addEventListener("input", (e) => {
		state.memberSearch = e.target.value || "";
		renderMembers();
	});

	// Graph transport & controls
	$("graphFirstBtn").addEventListener("click", () => {
		stopPlayback();
		state.graphFollowLive = false;
		state.graphIndex = 0;
		renderGraph();
	});
	$("graphPrevBtn").addEventListener("click", () => {
		stopPlayback();
		state.graphFollowLive = false;
		state.graphIndex = Math.max(0, state.graphIndex - 1);
		renderGraph();
	});
	$("graphNextBtn").addEventListener("click", () => {
		stopPlayback();
		const max = Math.max(0, buildGraphSteps().length - 1);
		state.graphIndex = Math.min(max, state.graphIndex + 1);
		state.graphFollowLive = state.graphIndex === max;
		renderGraph();
	});
	$("graphPlayBtn").addEventListener("click", () => {
		if (state.graphPlaying) {
			stopPlayback();
		} else {
			const max = Math.max(0, buildGraphSteps().length - 1);
			if (state.graphIndex >= max) state.graphIndex = 0;
			state.graphFollowLive = false;
			state.graphPlaying = true;
			renderGraph();
			scheduleNextPlayStep();
		}
	});
	$("graphSlider").addEventListener("input", (e) => {
		stopPlayback();
		const idx = Number(e.target.value) || 0;
		const max = Math.max(0, buildGraphSteps().length - 1);
		state.graphIndex = idx;
		state.graphFollowLive = idx >= max;
		renderGraph();
	});
	$("graphLiveBtn").addEventListener("click", () => {
		stopPlayback();
		state.graphFollowLive = true;
		state.graphIndex = Math.max(0, buildGraphSteps().length - 1);
		renderGraph();
	});
	$("modeHiveBtn").addEventListener("click", () => {
		state.graphMode = "hive";
		renderGraph();
	});
	$("modeMentionsBtn").addEventListener("click", () => {
		state.graphMode = "mentions";
		renderGraph();
	});
	$("hideInactiveSwitch").addEventListener("change", (e) => {
		state.graphHideInactive = e.target.checked;
		renderGraph();
	});
	$("expandAllSwitch").addEventListener("change", (e) => {
		state.graphExpandAll = e.target.checked;
		renderGraph();
	});
	$("pacingSel").addEventListener("change", (e) => {
		state.graphPacing = e.target.value || "even";
	});
	$("speedSel").addEventListener("change", (e) => {
		state.graphSpeed = Number(e.target.value) || 1;
	});
	$("exportSvgBtn").addEventListener("click", () => {
		if (!lastGraphSvg) return;
		const xml = new XMLSerializer().serializeToString(lastGraphSvg);
		const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = `pi-swarm-${state.graphMode}.svg`;
		a.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
		showToast("Exported graph SVG");
	});

	// Drawer controls
	$("drawerCloseBtn").addEventListener("click", closeDrawer);
	$("drawerBackdrop").addEventListener("click", closeDrawer);
	document.querySelectorAll(".dtab").forEach((b) => {
		b.addEventListener("click", () => {
			state.drawerTab = b.getAttribute("data-dtab") || "timeline";
			renderDrawer();
			if (state.drawerTab === "diff") void refreshDrawerDetail(false);
		});
	});
}

// Register handlers BEFORE connect()
app.ontoolinput = (params) => {
	const args = params?.arguments || {};
	if (args.board_id) state.selectedBoardId = args.board_id;
	if (args.agent_id) state.drawerAgentId = args.agent_id;
};

app.ontoolresult = (result) => {
	if (result?.structuredContent) {
		applySnapshot(result.structuredContent);
		void refreshBoardTail(true);
	} else {
		void refreshSnapshot();
	}
};

app.onhostcontextchanged = (ctx) => {
	if (ctx?.theme) applyDocumentTheme(ctx.theme);
	if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
	wireEvents();
	setActiveTab("overview");
	await app.connect();
	const caps = app.getHostCapabilities?.() || {};
	state.caps = {
		message: Boolean(caps.message),
		updateModelContext: Boolean(caps.updateModelContext),
		serverTools: caps.serverTools !== false,
	};
	const ctx = app.getHostContext?.();
	if (ctx?.theme) applyDocumentTheme(ctx.theme);
	if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
	syncPolling();
	setTimeout(() => {
		if (!state.snapshot && !state.inFlight) void refreshSnapshot();
	}, 200);
}

void init();
