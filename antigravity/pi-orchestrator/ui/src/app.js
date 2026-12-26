import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";

const app = new App({ name: "Pi Swarm", version: "1.2.0" }, {});

const state = {
	caps: { message: false, updateModelContext: false, serverTools: true },
	live: true,
	inFlight: false,
	activeView: "roster", // "roster" | "board" | "ownership"
	inspectorTab: "timeline", // "timeline" | "result" | "diff" | "artifacts" | "guardrails"
	sourceKey: "live", // "live" | "run:<run_id>"
	selectedAgentId: null,
	selectedRunId: null,
	selectedBoardId: null,
	timelineFilter: "all", // "all" | "tools" | "output" | "errors"
	timelineQuery: "",
	boardFilter: "all", // "all" | "coordinator" | "<sender>"
	composerMode: "board", // "board" | "rpc"
	rpcBehavior: "steer", // "steer" | "follow_up" | "prompt"
	snapshot: null,
	detail: null,
	detailKey: "",
	eventsOffset: 0,
	events: [],
	streamTail: "",
	streamChars: 0,
	partialResult: false,
	resultText: "",
	boardOffset: 0,
	boardEntries: [],
	boardArtifacts: [],
	toast: "",
};

let pollTimer = null;
let toastTimer = null;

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
	const s = n / 1000;
	if (s < 60) return `${s.toFixed(1)}s`;
	const m = Math.floor(s / 60);
	const rem = Math.round(s % 60);
	return `${m}m ${rem}s`;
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
	return `$${v.toFixed(3)}`;
}

function fmtTime(iso) {
	if (!iso) return "";
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return String(iso).slice(11, 19);
	return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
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
			showToast("File preview unavailable in this surface (Global view has no side pane)", true);
		}
	} catch {
		showToast("Host does not support opening files in side pane", true);
	}
}

function currentAgentsList() {
	if (!state.snapshot) return [];
	if (state.sourceKey === "live") {
		return state.snapshot.live_agents || [];
	}
	if (state.sourceKey.startsWith("run:")) {
		const rid = state.sourceKey.slice(4);
		const run = (state.snapshot.disk_runs || []).find((r) => r.run_id === rid);
		return run ? run.agents : [];
	}
	return [];
}

function selectedAgentSummary() {
	const list = currentAgentsList();
	return list.find((a) => a.agent_id === state.selectedAgentId) || null;
}

function applySnapshot(snap) {
	if (!snap) return;
	state.snapshot = snap;
	if (snap.focus_board_id) state.selectedBoardId = snap.focus_board_id;
	if (snap.focus_agent_id) {
		state.selectedAgentId = snap.focus_agent_id;
		state.sourceKey = "live";
	}
	// If live session is empty and disk runs exist on first open, show live by default unless none exist
	const liveAgents = snap.live_agents || [];
	if (state.sourceKey === "live" && liveAgents.length === 0 && !state.selectedAgentId && (snap.disk_runs || []).length > 0) {
		state.sourceKey = `run:${snap.disk_runs[0].run_id}`;
	}
	const list = currentAgentsList();
	if (list.length > 0 && !list.some((a) => a.agent_id === state.selectedAgentId)) {
		state.selectedAgentId = list[0].agent_id;
		state.selectedRunId = list[0].run_id || null;
	}
	if (!state.selectedBoardId && (snap.boards || []).length > 0) {
		state.selectedBoardId = snap.boards[0].board_id;
	}
	renderAll();
}

async function callAppTool(name, args) {
	const res = await app.callServerTool({ name, arguments: args || {} });
	if (res && res.isError) {
		const txt = (res.content && res.content[0] && res.content[0].text) || "Tool error";
		throw new Error(txt);
	}
	return res?.structuredContent ?? null;
}

async function refreshSnapshot() {
	if (state.inFlight) return;
	state.inFlight = true;
	try {
		const snap = await callAppTool("pi_ui_snapshot", { include_disk_runs: true });
		if (snap) applySnapshot(snap);
		await Promise.all([refreshWorkerDetail(false), refreshBoardTail(false)]);
	} catch (err) {
		showToast(err instanceof Error ? err.message : String(err), true);
	} finally {
		state.inFlight = false;
	}
}

async function refreshWorkerDetail(reset) {
	const sel = selectedAgentSummary();
	if (!sel) {
		state.detail = null;
		renderInspector();
		return;
	}
	const key = `${state.sourceKey}::${sel.agent_id}::${sel.run_id || ""}`;
	const isNewTarget = reset || key !== state.detailKey;
	// Once a settled/disk worker has been loaded, skip redundant polls unless user switches to Diff or resets.
	if (!isNewTarget && state.detail && sel.status !== "running" && sel.status !== "idle" && state.inspectorTab !== "diff") {
		return;
	}
	if (isNewTarget) {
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
			agent_id: sel.agent_id,
			run_id: sel.run_id || undefined,
			events_offset: state.eventsOffset,
			include_diff: state.inspectorTab === "diff",
		});
		if (!d) return;
		state.detail = d;
		if (typeof d.next_events_offset === "number" && d.next_events_offset >= state.eventsOffset) {
			state.eventsOffset = d.next_events_offset;
		}
		if (Array.isArray(d.events) && d.events.length > 0) {
			state.events.push(...d.events);
			if (state.events.length > 400) state.events = state.events.slice(-400);
			// Clear live stream tail if a completed assistant message just arrived in this delta.
			if (d.events.some((ev) => ev.kind === "assistant")) {
				state.streamTail = "";
			}
		}
		if (typeof d.stream_tail === "string" && d.stream_tail.length > 0) {
			state.streamTail = (state.streamTail + d.stream_tail).slice(-8192);
		}
		if (typeof d.stream_chars === "number" && d.stream_chars > 0) {
			state.streamChars = Math.max(state.streamChars, d.stream_chars);
		}
		if (d.partial_result) {
			state.partialResult = true;
		}
		if (typeof d.result === "string" && d.result.length > 0) {
			state.resultText = d.result;
		} else if (!state.resultText && state.streamTail) {
			state.resultText = state.streamTail;
		}
		renderInspector();
	} catch {
		/* keep prior detail */
	}
}

async function refreshBoardTail(reset) {
	if (!state.selectedBoardId) {
		state.boardEntries = [];
		state.boardArtifacts = [];
		renderBoard();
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
		}
		if (Array.isArray(b.artifacts) && b.artifacts.length > 0) {
			for (const a of b.artifacts) {
				if (!state.boardArtifacts.some((x) => x.path === a.path)) {
					state.boardArtifacts.push(a);
				}
			}
		}
		renderBoard();
	} catch {
		/* ignore transient read error */
	}
}

async function runAction(payload, successMsg) {
	try {
		await callAppTool("pi_ui_action", payload);
		if (successMsg) showToast(successMsg);
		await refreshSnapshot();
	} catch (err) {
		showToast(err instanceof Error ? err.message : String(err), true);
	}
}

function renderTopBarAndKpis() {
	const snap = state.snapshot;
	const sourceSel = $("sourceSelect");
	const boardSel = $("boardSelect");
	if (!snap) return;

	// Rebuild source selector
	const prevSource = state.sourceKey;
	sourceSel.textContent = "";
	const liveOpt = document.createElement("option");
	liveOpt.value = "live";
	liveOpt.textContent = `Live Session (${(snap.live_agents || []).length} workers)`;
	sourceSel.appendChild(liveOpt);
	for (const run of snap.disk_runs || []) {
		const opt = document.createElement("option");
		opt.value = `run:${run.run_id}`;
		const ids = run.agents.map((a) => a.agent_id).slice(0, 2).join(", ");
		opt.textContent = `Run ${run.run_id} (${ids}) · ${fmtTime(run.updated_at)}`;
		sourceSel.appendChild(opt);
	}
	sourceSel.value = prevSource;

	// Rebuild board selector
	const prevBoard = state.selectedBoardId || "";
	boardSel.textContent = "";
	if ((snap.boards || []).length === 0) {
		const none = document.createElement("option");
		none.value = "";
		none.textContent = "No boards yet";
		boardSel.appendChild(none);
	} else {
		for (const b of snap.boards) {
			const opt = document.createElement("option");
			opt.value = b.board_id;
			opt.textContent = `Board: ${b.board_id} (${(b.bytes / 1024).toFixed(1)} KiB)`;
			boardSel.appendChild(opt);
		}
		boardSel.value = prevBoard;
	}

	// KPI strip (live session or selected disk run)
	const list = currentAgentsList();
	const isLive = state.sourceKey === "live";
	const k = snap.kpis;
	const active = isLive ? k.active : list.filter((a) => a.status === "running" || a.status === "idle").length;
	const running = isLive ? k.running : list.filter((a) => a.status === "running").length;
	const idle = isLive ? k.idle : list.filter((a) => a.status === "idle").length;
	const settled = isLive ? k.settled : list.filter((a) => a.status !== "running" && a.status !== "idle").length;
	const errors = isLive ? k.errors : list.filter((a) => ["error", "timeout", "stalled", "verify_failed"].includes(a.status)).length;
	const cost = isLive ? k.total_cost_usd : list.reduce((s, a) => s + (a.cost_usd || 0), 0);
	const turns = isLive ? k.total_turns : list.reduce((s, a) => s + (a.turns || 0), 0);
	const tools = isLive ? k.total_tool_calls : list.reduce((s, a) => s + (a.tool_calls || 0), 0);

	$("kpiActive").textContent = `${active}/${k.max_concurrent}`;
	$("kpiActiveSub").textContent = `${running} running · ${idle} idle RPC`;
	$("kpiSettled").textContent = String(settled);
	$("kpiSettledSub").textContent = errors > 0 ? `${errors} error(s)` : "0 errors";
	$("kpiSettledSub").className = errors > 0 ? "kpi-sub err-txt" : "kpi-sub";
	$("kpiCost").textContent = fmtCost(cost);
	const provParts = Object.entries(k.cost_by_provider || {}).map(([p, v]) => `${p}: ${fmtCost(v)}`);
	$("kpiCostSub").textContent = provParts.length > 0 ? provParts.join(" · ") : "External Pi quota";
	$("kpiActivity").textContent = `${turns}t / ${tools} tools`;
	$("kpiActivitySub").textContent = `Server v${snap.server_version || "1.2.0"} · Gemini quota saved`;

	$("abortAllBtn").disabled = !isLive || active === 0;
}

function statusClass(status) {
	if (status === "running") return "st-running";
	if (status === "idle") return "st-idle";
	if (status === "done") return "st-done";
	if (status === "aborted") return "st-aborted";
	return "st-error";
}

function renderRoster() {
	const listEl = $("rosterList");
	listEl.textContent = "";
	const agents = currentAgentsList();
	if (agents.length === 0) {
		const empty = document.createElement("div");
		empty.className = "empty";
		empty.textContent = "No Pi workers in this view yet. Spawn workers with pi_spawn or pick a historical run above.";
		listEl.appendChild(empty);
		return;
	}

	const sorted = [...agents].sort((a, b) => {
		const rank = (s) => (s === "running" ? 0 : s === "idle" ? 1 : 2);
		return rank(a.status) - rank(b.status);
	});

	for (const a of sorted) {
		const card = document.createElement("div");
		card.className = `worker-card ${statusClass(a.status)}${a.agent_id === state.selectedAgentId ? " selected" : ""}`;
		card.addEventListener("click", () => {
			state.selectedAgentId = a.agent_id;
			state.selectedRunId = a.run_id || null;
			if (a.board_id && !state.selectedBoardId) state.selectedBoardId = a.board_id;
			renderRoster();
			renderComposerControls();
			void refreshWorkerDetail(true);
		});

		const top = document.createElement("div");
		top.className = "wc-top";
		const nameWrap = document.createElement("div");
		nameWrap.className = "wc-name-wrap";
		const dot = document.createElement("span");
		dot.className = `sdot ${statusClass(a.status)}`;
		const name = document.createElement("span");
		name.className = "wc-name";
		name.textContent = a.agent_id;
		nameWrap.append(dot, name);

		const badges = document.createElement("div");
		badges.className = "wc-badges";
		const stPill = document.createElement("span");
		stPill.className = `pill ${statusClass(a.status)}`;
		stPill.textContent = a.status;
		badges.appendChild(stPill);
		if (a.partial_result) {
			const pp = document.createElement("span");
			pp.className = "pill pill-all";
			pp.textContent = "partial";
			badges.appendChild(pp);
		}
		if (a.mode === "rpc") {
			const m = document.createElement("span");
			m.className = "pill pill-rpc";
			m.textContent = "RPC";
			badges.appendChild(m);
		}
		if (a.role) {
			const r = document.createElement("span");
			r.className = "pill";
			r.textContent = a.role;
			badges.appendChild(r);
		}
		top.append(nameWrap, badges);
		card.appendChild(top);

		const meta = document.createElement("div");
		meta.className = "wc-meta";
		const streamPart = a.stream_chars > 0 ? ` · ${fmtChars(a.stream_chars)} chars` : "";
		const activityPart =
			a.status === "running" && typeof a.idle_ms === "number"
				? (a.idle_ms >= 20_000 ? ` · silent ${fmtMs(a.idle_ms)}` : ` · active ${fmtMs(a.idle_ms)} ago`)
				: "";
		meta.textContent = `${a.model || "auto"} · ${a.turns || 0}t · ${a.tool_calls || 0} tools${streamPart} · ${fmtCost(a.cost_usd)} · ${fmtMs(a.elapsed_ms)}${activityPart}`;
		card.appendChild(meta);

		if (a.last_tool) {
			const lt = document.createElement("div");
			lt.className = "wc-last-tool";
			lt.textContent = `last: ${a.last_tool}`;
			card.appendChild(lt);
		}

		if (a.error) {
			const errEl = document.createElement("div");
			errEl.className = "wc-err";
			errEl.textContent = a.error.slice(0, 140);
			card.appendChild(errEl);
		}

		if (Array.isArray(a.allow_write) && a.allow_write.length > 0) {
			const scopes = document.createElement("div");
			scopes.className = "wc-scopes";
			for (const p of a.allow_write.slice(0, 3)) {
				const tag = document.createElement("span");
				tag.className = "scope-tag";
				tag.textContent = p;
				scopes.appendChild(tag);
			}
			if (a.allow_write.length > 3) {
				const more = document.createElement("span");
				more.className = "scope-tag";
				more.textContent = `+${a.allow_write.length - 3}`;
				scopes.appendChild(more);
			}
			card.appendChild(scopes);
		}

		// Live action buttons
		if (!a.from_disk) {
			const acts = document.createElement("div");
			acts.className = "wc-actions";
			if (a.status === "running" || a.status === "idle") {
				const steerBtn = document.createElement("button");
				steerBtn.type = "button";
				steerBtn.className = "mini-btn";
				steerBtn.textContent = a.mode === "rpc" ? "RPC Steer" : "@Steer";
				steerBtn.addEventListener("click", (ev) => {
					ev.stopPropagation();
					state.selectedAgentId = a.agent_id;
					if (a.partial_result) {
			const pp = document.createElement("span");
			pp.className = "pill pill-all";
			pp.textContent = "partial";
			badges.appendChild(pp);
		}
		if (a.mode === "rpc") {
						state.composerMode = "rpc";
					} else {
						state.composerMode = "board";
						if (a.board_id) state.selectedBoardId = a.board_id;
						const input = $("composerInput");
						if (input && !input.value.startsWith(`@${a.agent_id}`)) {
							input.value = `@${a.agent_id} ${input.value}`;
						}
					}
					setActiveView("board");
					renderComposerControls();
					$("composerInput")?.focus();
				});
				acts.appendChild(steerBtn);

				if (a.partial_result) {
			const pp = document.createElement("span");
			pp.className = "pill pill-all";
			pp.textContent = "partial";
			badges.appendChild(pp);
		}
		if (a.mode === "rpc") {
					const closeBtn = document.createElement("button");
					closeBtn.type = "button";
					closeBtn.className = "mini-btn";
					closeBtn.textContent = "Close";
					closeBtn.addEventListener("click", (ev) => {
						ev.stopPropagation();
						void runAction({ action: "close", agent_id: a.agent_id }, `Closing ${a.agent_id}`);
					});
					acts.appendChild(closeBtn);
				}

				const abortBtn = document.createElement("button");
				abortBtn.type = "button";
				abortBtn.className = "mini-btn danger";
				abortBtn.textContent = "Abort";
				abortBtn.addEventListener("click", (ev) => {
					ev.stopPropagation();
					void runAction({ action: "abort", agent_id: a.agent_id }, `Aborted ${a.agent_id}`);
				});
				acts.appendChild(abortBtn);
			} else if (a.session_file && a.mode !== "rpc") {
				const resBtn = document.createElement("button");
				resBtn.type = "button";
				resBtn.className = "mini-btn";
				resBtn.textContent = "Warm Resume";
				resBtn.addEventListener("click", (ev) => {
					ev.stopPropagation();
					state.selectedAgentId = a.agent_id;
					state.inspectorTab = "result";
					renderAll();
					$("resumeInput")?.focus();
				});
				acts.appendChild(resBtn);
			}
			if (acts.childNodes.length > 0) card.appendChild(acts);
		}

		listEl.appendChild(card);
	}
}

function renderDiffText(container, patchText) {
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

function renderInspector() {
	const head = $("inspectorHead");
	const body = $("inspectorBody");
	const sel = selectedAgentSummary();
	if (!sel) {
		head.textContent = "Select a worker to inspect live timeline, diffs, and guardrails.";
		body.textContent = "";
		return;
	}

	const d = state.detail;
	head.textContent = `${sel.agent_id} · ${sel.status} · ${sel.model || "auto"} · ${fmtCost(sel.cost_usd)}`;

	document.querySelectorAll(".itab").forEach((b) => {
		b.classList.toggle("active", b.getAttribute("data-itab") === state.inspectorTab);
	});

	body.textContent = "";

	if (state.inspectorTab === "timeline") {
		const bar = document.createElement("div");
		bar.className = "tl-controls";
		for (const [key, label] of [["all", "All"], ["tools", "Tools"], ["output", "Output"], ["errors", "Errors"]]) {
			const chip = document.createElement("button");
			chip.type = "button";
			chip.className = `chip${state.timelineFilter === key ? " active" : ""}`;
			chip.textContent = label;
			chip.addEventListener("click", () => {
				state.timelineFilter = key;
				renderInspector();
			});
			bar.appendChild(chip);
		}
		const q = document.createElement("input");
		q.type = "search";
		q.className = "search";
		q.placeholder = "Filter timeline…";
		q.value = state.timelineQuery;
		q.addEventListener("input", (e) => {
			state.timelineQuery = e.target.value || "";
			renderInspector();
		});
		bar.appendChild(q);
		body.appendChild(bar);

		const needle = state.timelineQuery.trim().toLowerCase();
		const filtered = state.events.filter((ev) => {
			if (state.timelineFilter === "tools" && ev.kind !== "tool_start" && ev.kind !== "tool_end") return false;
			if (state.timelineFilter === "output" && ev.kind !== "assistant" && ev.kind !== "thinking") return false;
			if (state.timelineFilter === "errors" && ev.kind !== "error") return false;
			if (needle) {
				const hay = `${ev.summary || ""} ${ev.detail || ""} ${ev.thinking || ""}`.toLowerCase();
				if (!hay.includes(needle)) return false;
			}
			return true;
		});

		if (state.streamTail && (sel.status === "running" || state.partialResult)) {
			const liveCard = document.createElement("div");
			liveCard.className = "ev-card ev-assistant";
			const top = document.createElement("div");
			top.className = "ev-head";
			const tag = document.createElement("span");
			tag.className = "pill pill-all";
			tag.textContent = sel.status === "running" ? "live stream" : "partial stream";
			const sum = document.createElement("span");
			sum.className = "ev-sum";
			sum.textContent = `${fmtChars(state.streamChars || state.streamTail.length)} chars streamed`;
			top.append(tag, sum);
			const pre = document.createElement("pre");
			pre.className = "result-pre";
			pre.textContent = state.streamTail;
			liveCard.append(top, pre);
			body.appendChild(liveCard);
		}

		if (filtered.length === 0) {
			if (!state.streamTail) {
				const empty = document.createElement("div");
				empty.className = "empty";
				empty.textContent = state.events.length === 0
					? "Waiting for events.jsonl entries…"
					: "No timeline events match the current filter.";
				body.appendChild(empty);
			}
			return;
		}

		for (const ev of filtered.slice(-120).reverse()) {
			const item = document.createElement("div");
			item.className = `ev-card ev-${ev.kind}`;
			const top = document.createElement("div");
			top.className = "ev-head";
			const tag = document.createElement("span");
			tag.className = "pill";
			tag.textContent = ev.kind;
			const sum = document.createElement("span");
			sum.className = "ev-sum";
			sum.textContent = ev.summary || "";
			top.append(tag, sum);
			if (ev.costUsd) {
				const c = document.createElement("span");
				c.className = "meta-txt";
				c.textContent = fmtCost(ev.costUsd);
				top.appendChild(c);
			}
			item.appendChild(top);

			if (ev.detail || ev.thinking) {
				const det = document.createElement("details");
				det.className = "ev-det";
				const sm = document.createElement("summary");
				sm.textContent = ev.thinking ? "Details & thinking" : "Details";
				const pre = document.createElement("pre");
				pre.textContent = [ev.thinking ? `[thinking]\n${ev.thinking}` : "", ev.detail || ""].filter(Boolean).join("\n\n");
				det.append(sm, pre);
				item.appendChild(det);
			}
			body.appendChild(item);
		}
		return;
	}

	if (state.inspectorTab === "result") {
		const text = state.resultText || (d && d.result) || state.streamTail || "";
		const bar = document.createElement("div");
		bar.className = "action-row";
		const copyBtn = document.createElement("button");
		copyBtn.type = "button";
		copyBtn.className = "btn";
		copyBtn.textContent = "Copy result";
		copyBtn.addEventListener("click", () => {
			navigator.clipboard?.writeText(text).then(() => showToast("Copied result")).catch(() => {});
		});
		bar.appendChild(copyBtn);

		if (state.caps.updateModelContext && text) {
			const attachBtn = document.createElement("button");
			attachBtn.type = "button";
			attachBtn.className = "btn";
			attachBtn.textContent = "Attach to next prompt";
			attachBtn.addEventListener("click", async () => {
				try {
					await app.updateModelContext({
						content: [{
							type: "text",
							text: `Result from Pi worker ${sel.agent_id} (${sel.status}):\n\n${text.slice(0, 12000)}`,
							_meta: { "com.google.antigravity/ui": { label: `Pi: ${sel.agent_id}`, description: `${sel.status} · ${fmtCost(sel.cost_usd)}` } },
						}],
					});
					showToast(`Attached ${sel.agent_id} to your next prompt`);
				} catch (err) {
					showToast(err instanceof Error ? err.message : String(err), true);
				}
			});
			bar.appendChild(attachBtn);
		}

		if (state.caps.message && text) {
			const sendBtn = document.createElement("button");
			sendBtn.type = "button";
			sendBtn.className = "btn";
			sendBtn.textContent = "Send to chat";
			sendBtn.addEventListener("click", async () => {
				try {
					await app.sendMessage({
						role: "user",
						content: [{ type: "text", text: `Review Pi worker \`${sel.agent_id}\` (${sel.status}) output:\n\n${text.slice(0, 6000)}` }],
					});
					showToast("Sent summary to conversation");
				} catch (err) {
					showToast(err instanceof Error ? err.message : String(err), true);
				}
			});
			bar.appendChild(sendBtn);
		}
		body.appendChild(bar);

		const pre = document.createElement("pre");
		pre.className = "result-pre";
		pre.textContent = text || (sel.status === "running" ? "(Worker still running — check Live Timeline tab)" : "(No text output)");
		body.appendChild(pre);

		// Inline Warm Resume box for settled one-shot workers with a persisted session
		if (!sel.from_disk && sel.session_file && sel.mode !== "rpc" && sel.status !== "running") {
			const box = document.createElement("div");
			box.className = "resume-box";
			const inp = document.createElement("input");
			inp.id = "resumeInput";
			inp.type = "text";
			inp.className = "search";
			inp.placeholder = `Warm-resume ${sel.agent_id} (reuses session & prompt cache)…`;
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = "btn active";
			btn.textContent = "Resume";
			btn.addEventListener("click", () => {
				const inst = inp.value.trim();
				if (!inst) return;
				inp.value = "";
				void runAction({ action: "resume", agent_id: sel.agent_id, instruction: inst }, `Resumed ${sel.agent_id}`);
			});
			box.append(inp, btn);
			body.appendChild(box);
		}
		return;
	}

	if (state.inspectorTab === "diff") {
		const git = d && d.git;
		if (!git || (!git.files_changed?.length && !git.diff_stat && !git.diff_patch)) {
			const empty = document.createElement("div");
			empty.className = "empty";
			empty.textContent = "No scoped git changes detected for this worker yet.";
			body.appendChild(empty);
			return;
		}
		const filesRow = document.createElement("div");
		filesRow.className = "file-pills";
		for (const f of git.files_changed || []) {
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = "file-pill";
			btn.textContent = `📄 ${f}`;
			btn.title = "Open in Antigravity side pane";
			btn.addEventListener("click", () => void openFileInHost(git.cwd || sel.cwd, f));
			filesRow.appendChild(btn);
		}
		body.appendChild(filesRow);

		if (git.diff_stat) {
			const statPre = document.createElement("pre");
			statPre.className = "stat-pre";
			statPre.textContent = git.diff_stat;
			body.appendChild(statPre);
		}
		if (git.diff_patch) {
			const patchEl = document.createElement("div");
			patchEl.className = "diff-box";
			renderDiffText(patchEl, git.diff_patch);
			body.appendChild(patchEl);
		}
		return;
	}

	if (state.inspectorTab === "artifacts") {
		const imgs = [...((d && d.artifacts) || []), ...state.boardArtifacts];
		if (imgs.length === 0) {
			const empty = document.createElement("div");
			empty.className = "empty";
			empty.textContent = "No local .png/.jpg/.webp artifact paths referenced in this worker's output or board.";
			body.appendChild(empty);
			return;
		}
		const grid = document.createElement("div");
		grid.className = "art-grid";
		for (const img of imgs) {
			const fig = document.createElement("figure");
			fig.className = "art-card";
			const image = document.createElement("img");
			image.src = img.dataUrl;
			image.alt = img.path;
			const cap = document.createElement("figcaption");
			cap.textContent = `${img.path} (${(img.bytes / 1024).toFixed(1)} KiB)`;
			fig.append(image, cap);
			grid.appendChild(fig);
		}
		body.appendChild(grid);
		return;
	}

	// Guardrails & stderr tab
	const kv = [
		["agent_id", sel.agent_id],
		["run_id", sel.run_id || "—"],
		["mode", sel.mode || "oneshot"],
		["role", sel.role || "(unrestricted)"],
		["cwd", sel.cwd || "—"],
		["worktree", sel.worktree || "(shared tree)"],
		["branch", sel.branch || "—"],
		["session_file", sel.session_file || "(none)"],
		["allow_write", (sel.allow_write || []).join(", ") || "(unrestricted)"],
		["deny_commands", (sel.deny_commands || []).join(", ") || "(none)"],
		["no_commit", sel.no_commit ? "true" : "false"],
		["route_decision", sel.route_decision || "—"],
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
		const lbl = document.createElement("div");
		lbl.className = "sub-label";
		lbl.textContent = "stderr tail";
		const pre = document.createElement("pre");
		pre.className = "err-pre";
		pre.textContent = d.stderr_tail;
		body.append(lbl, pre);
	}
}

function renderBoard() {
	const feed = $("boardFeed");
	const filtersEl = $("boardFilters");
	feed.textContent = "";
	filtersEl.textContent = "";

	const senders = Array.from(new Set(state.boardEntries.map((e) => e.sender)));
	const chipDefs = [["all", "All"], ["coordinator", "@coordinator"], ...senders.slice(0, 6).map((s) => [`from:${s}`, s])];
	for (const [key, label] of chipDefs) {
		const b = document.createElement("button");
		b.type = "button";
		b.className = `chip${state.boardFilter === key ? " active" : ""}`;
		b.textContent = label;
		b.addEventListener("click", () => {
			state.boardFilter = key;
			renderBoard();
		});
		filtersEl.appendChild(b);
	}

	const entries = state.boardEntries.filter((e) => {
		if (state.boardFilter === "all") return true;
		if (state.boardFilter === "coordinator") return (e.mentions || []).includes("coordinator") || (e.mentions || []).includes("all");
		if (state.boardFilter.startsWith("from:")) return e.sender === state.boardFilter.slice(5);
		return true;
	});

	if (entries.length === 0) {
		const empty = document.createElement("div");
		empty.className = "empty";
		empty.textContent = state.selectedBoardId
			? `No messages on board "${state.selectedBoardId}" yet. Post below to seed or steer workers.`
			: "Select or create a board (pass board_id in pi_spawn) to coordinate workers.";
		feed.appendChild(empty);
		return;
	}

	for (const e of entries) {
		const row = document.createElement("div");
		row.className = `b-msg${e.sender === "coordinator" ? " coord" : ""}`;
		const head = document.createElement("div");
		head.className = "b-head";
		const sender = document.createElement("span");
		sender.className = "b-sender";
		sender.textContent = `@${e.sender}`;
		const ts = document.createElement("span");
		ts.className = "meta-txt";
		ts.textContent = `${fmtTime(e.ts)} · @${e.offset}`;
		head.append(sender, ts);
		if (Array.isArray(e.mentions) && e.mentions.length > 0) {
			for (const m of e.mentions) {
				const mp = document.createElement("span");
				mp.className = m === "all" ? "pill pill-all" : "pill";
				mp.textContent = `@${m}`;
				head.appendChild(mp);
			}
		}
		const text = document.createElement("div");
		text.className = "b-text";
		text.textContent = e.message;
		row.append(head, text);
		feed.appendChild(row);
	}
	feed.scrollTop = feed.scrollHeight;
}

function renderOwnership() {
	const wrap = $("ownershipBody");
	wrap.textContent = "";
	const rows = (state.snapshot && state.snapshot.ownership) || [];
	if (rows.length === 0) {
		const empty = document.createElement("div");
		empty.className = "empty";
		empty.textContent = "No active allow_write / deny_commands / worktree locks in the current session.";
		wrap.appendChild(empty);
		return;
	}
	const tbl = document.createElement("table");
	tbl.className = "own-table";
	const thead = document.createElement("thead");
	thead.innerHTML = "<tr><th>Worker</th><th>Status</th><th>allow_write</th><th>deny_commands</th><th>Isolation</th></tr>";
	tbl.appendChild(thead);
	const tbody = document.createElement("tbody");
	for (const r of rows) {
		const tr = document.createElement("tr");
		const tdW = document.createElement("td");
		tdW.textContent = r.agent_id;
		const tdS = document.createElement("td");
		const sp = document.createElement("span");
		sp.className = `pill ${statusClass(r.status)}`;
		sp.textContent = r.status;
		tdS.appendChild(sp);

		const tdA = document.createElement("td");
		for (const p of r.allow_write || []) {
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = "file-pill";
			btn.textContent = p;
			btn.addEventListener("click", () => void openFileInHost(r.worktree || r.cwd, p));
			tdA.appendChild(btn);
		}
		const tdD = document.createElement("td");
		tdD.textContent = (r.deny_commands || []).join(", ") || "—";
		const tdI = document.createElement("td");
		tdI.textContent = r.worktree ? `worktree (${r.branch || "detached"})` : (r.no_commit ? "shared · no_commit" : "shared");

		tr.append(tdW, tdS, tdA, tdD, tdI);
		tbody.appendChild(tr);
	}
	tbl.appendChild(tbody);
	wrap.appendChild(tbl);
}

function renderComposerControls() {
	const sel = selectedAgentSummary();
	const isLiveRpc = Boolean(sel && !sel.from_disk && sel.mode === "rpc" && (sel.status === "running" || sel.status === "idle"));
	const rpcBtn = $("modeRpcBtn");
	const behSel = $("rpcBehaviorSel");
	if (rpcBtn) {
		rpcBtn.disabled = !isLiveRpc;
		rpcBtn.classList.toggle("active", state.composerMode === "rpc" && isLiveRpc);
	}
	if (!isLiveRpc && state.composerMode === "rpc") {
		state.composerMode = "board";
	}
	$("modeBoardBtn").classList.toggle("active", state.composerMode === "board");
	if (behSel) behSel.style.display = state.composerMode === "rpc" ? "inline-block" : "none";
	const inp = $("composerInput");
	if (inp) {
		inp.placeholder =
			state.composerMode === "rpc" && sel
				? `Send live RPC ${state.rpcBehavior} directly to ${sel.agent_id}…`
				: `Post to board "${state.selectedBoardId || "default"}" (use @all or @worker-id to auto-steer on turn_end)…`;
	}
}

function setActiveView(view) {
	state.activeView = view;
	document.querySelectorAll(".nav-tab").forEach((b) => {
		b.classList.toggle("active", b.getAttribute("data-view") === view);
	});
	$("viewRoster").style.display = view === "roster" ? "grid" : "none";
	$("viewBoard").style.display = view === "board" ? "flex" : "none";
	$("viewOwnership").style.display = view === "ownership" ? "block" : "none";
}

function renderAll() {
	renderTopBarAndKpis();
	renderRoster();
	renderInspector();
	renderBoard();
	renderOwnership();
	renderComposerControls();
}

function syncPolling() {
	$("liveBtn").classList.toggle("active", state.live);
	$("liveDot").classList.toggle("on", state.live);
	if (pollTimer) {
		clearInterval(pollTimer);
		pollTimer = null;
	}
	if (state.live) {
		pollTimer = setInterval(() => void refreshSnapshot(), 2500);
	}
}

function wireEvents() {
	document.querySelectorAll(".nav-tab").forEach((b) => {
		b.addEventListener("click", () => {
			setActiveView(b.getAttribute("data-view") || "roster");
			if (state.activeView === "board") void refreshBoardTail(false);
		});
	});

	document.querySelectorAll(".itab").forEach((b) => {
		b.addEventListener("click", () => {
			state.inspectorTab = b.getAttribute("data-itab") || "timeline";
			renderInspector();
			if (state.inspectorTab === "diff") void refreshWorkerDetail(false);
		});
	});

	$("sourceSelect").addEventListener("change", (e) => {
		state.sourceKey = e.target.value || "live";
		const list = currentAgentsList();
		state.selectedAgentId = list[0]?.agent_id || null;
		state.selectedRunId = list[0]?.run_id || null;
		renderAll();
		void refreshWorkerDetail(true);
	});

	$("boardSelect").addEventListener("change", (e) => {
		state.selectedBoardId = e.target.value || null;
		renderComposerControls();
		void refreshBoardTail(true);
	});

	$("liveBtn").addEventListener("click", () => {
		state.live = !state.live;
		syncPolling();
		if (state.live) void refreshSnapshot();
	});

	$("refreshBtn").addEventListener("click", () => void refreshSnapshot());

	$("abortAllBtn").addEventListener("click", () => {
		void runAction({ action: "abort_all" }, "Aborted all active Pi workers");
	});

	$("modeBoardBtn").addEventListener("click", () => {
		state.composerMode = "board";
		renderComposerControls();
	});

	$("modeRpcBtn").addEventListener("click", () => {
		state.composerMode = "rpc";
		renderComposerControls();
	});

	$("rpcBehaviorSel").addEventListener("change", (e) => {
		state.rpcBehavior = e.target.value || "steer";
		renderComposerControls();
	});

	const submitComposer = () => {
		const inp = $("composerInput");
		const text = (inp.value || "").trim();
		if (!text) return;
		inp.value = "";
		if (state.composerMode === "rpc") {
			const sel = selectedAgentSummary();
			if (!sel) return;
			void runAction(
				{ action: "send_input", agent_id: sel.agent_id, message: text, behavior: state.rpcBehavior },
				`Sent RPC ${state.rpcBehavior} to ${sel.agent_id}`,
			);
		} else {
			const boardId = state.selectedBoardId || "swarm-board";
			state.selectedBoardId = boardId;
			void runAction(
				{ action: "board_post", board_id: boardId, sender: "coordinator", message: text },
				`Posted to board "${boardId}"`,
			);
		}
	};

	$("composerSendBtn").addEventListener("click", submitComposer);
	$("composerInput").addEventListener("keydown", (e) => {
		if (e.key === "Enter" && !e.shiftKey) {
			e.preventDefault();
			submitComposer();
		}
	});
}

// Register handlers BEFORE connect() so no initial notification is missed.
app.ontoolinput = (params) => {
	const args = params?.arguments || {};
	if (args.board_id) state.selectedBoardId = args.board_id;
	if (args.agent_id) state.selectedAgentId = args.agent_id;
};

app.ontoolresult = (result) => {
	if (result?.structuredContent) {
		applySnapshot(result.structuredContent);
		void Promise.all([refreshWorkerDetail(true), refreshBoardTail(true)]);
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
	setActiveView("roster");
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
