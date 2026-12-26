// Visual spatial lenses for Pi Swarm Studio:
// 1. Interactive Pan/Zoom/Drag Spatial Canvas (Orbit / Hive / Mentions) with animated comms arcs
// 2. Perfetto-inspired Live Swimlane & Concurrency Waterfall Timeline
// 3. Squarified Codebase Territory & Spend/Duration Treemap
// Pure DOM + SVG (zero innerHTML on untrusted text, 100% CSP-clean, zero external deps).

import {
	computeSquarifiedTreemap,
	createAvatarSvg,
	embedPixelSpriteInSvg,
	getAgentPalette,
	renderHiveSvg,
	renderMentionsSvg,
	svgEl,
} from "./render-helpers.js";

function fmtCost(v) {
	const n = Number(v) || 0;
	if (n <= 0) return "$0";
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
	if (m < 60) return `${m}m${rem ? ` ${rem}s` : ""}`;
	const h = Math.floor(m / 60);
	return `${h}h ${m % 60}m`;
}

function fmtClock(isoOrMs) {
	if (!isoOrMs) return "";
	const d = new Date(isoOrMs);
	if (Number.isNaN(d.getTime())) return "";
	return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
}

function shortClock(ms) {
	const d = new Date(ms);
	if (Number.isNaN(d.getTime())) return "";
	return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function shortModel(m) {
	if (!m) return "auto";
	const tail = String(m).includes("/") ? String(m).split("/").pop() : String(m);
	return tail.length > 20 ? `${tail.slice(0, 19)}…` : tail;
}

function shortStatusLabel(a) {
	if (a.status === "running") {
		if (a.last_tool) {
			const t = String(a.last_tool).split(":")[0].trim();
			return `${t}…`;
		}
		if ((a.stream_chars || 0) > 0) return `Streaming ${(a.stream_chars / 1000).toFixed(1)}k`;
		if ((a.events_bytes || 0) > 0) return `Working · ${(a.events_bytes / 1024).toFixed(0)}KB`;
		return "Thinking…";
	}
	if (a.status === "idle") return "Idle · RPC ready";
	if (a.status === "done") return `${a.turns || 0}t · ${fmtCost(a.cost_usd)}`;
	if (a.status === "timeout") return "Timed out";
	if (a.status === "aborted") return "Aborted";
	if (a.status === "stopped") return "Stopped";
	if (a.status === "auth_error") return "Auth error";
	return a.status || "settled";
}

function statusStroke(status) {
	if (status === "running") return "#34d399";
	if (status === "idle") return "#38bdf8";
	if (status === "done") return "#4ade80";
	if (status === "timeout" || status === "stalled") return "#fbbf24";
	if (status === "error" || status === "auth_error" || status === "verify_failed") return "#f87171";
	return "#52525b";
}

function hexPoints(cx, cy, r) {
	const pts = [];
	for (let i = 0; i < 6; i++) {
		const a = (Math.PI / 3) * i;
		pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
	}
	return pts;
}

function hexPath(cx, cy, r) {
	return `${hexPoints(cx, cy, r).map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ")} Z`;
}

// ── 1. SPATIAL MISSION CONTROL CANVAS ────────────────────────────────────────
// Preserves pan, zoom, and custom node drag offsets across live polls!

export function renderSpatialCanvas(mountEl, opts) {
	const {
		agents, // deduplicated workers (latest per agent_id)
		boardEntries,
		activeStep,
		stepsUpToCursor,
		layout, // "orbit" | "hive" | "mentions"
		hideInactive,
		expandAll,
		viewport, // { tx, ty, scale, nodeOffsets: Map<id, {dx, dy}>, initialized: bool }
		selectedId,
		onSelectAgent,
		onViewportChange,
		onHoverAgent,
	} = opts;

	mountEl.textContent = "";

	// Hive & Mentions reuse our crisp SVGs wrapped in the same pan/zoom viewport
	if (layout === "hive" || layout === "mentions") {
		const stage = document.createElement("div");
		stage.className = "spatial-stage";
		const inner = document.createElement("div");
		inner.className = "spatial-embedded-wrap";
		inner.style.transform = `translate(${viewport.tx}px, ${viewport.ty}px) scale(${viewport.scale})`;
		stage.appendChild(inner);
		mountEl.appendChild(stage);

		const doneIds = new Set(agents.filter((a) => a.status === "done").map((a) => a.agent_id.toLowerCase()));
		let svgRef = null;
		if (layout === "hive") {
			const groupMap = new Map();
			for (const a of agents) {
				const k = a.thread || a.board_id || a.role || "Swarm";
				if (!groupMap.has(k)) groupMap.set(k, { name: k, members: [] });
				groupMap.get(k).members.push(a.agent_id);
			}
			const threads = Array.from(groupMap.values());
			svgRef = renderHiveSvg(inner, {
				threads,
				activeStep,
				doneIds,
				totalTasks: agents.length,
				doneTasks: doneIds.size,
				onSelectMember: (id) => onSelectAgent?.(id),
			});
		} else {
			const nodes = [
				{ id: "coordinator", active: true },
				...agents.map((a) => ({ id: a.agent_id, active: a.status === "running" || a.status === "idle" })),
			];
			svgRef = renderMentionsSvg(inner, {
				nodes,
				stepsUpToCursor,
				activeStep,
				hideInactive,
				expandAll,
				onSelectMember: (id) => onSelectAgent?.(id),
			});
		}
		attachPanZoom(stage, inner, viewport, onViewportChange);
		return svgRef;
	}

	// ── ORBIT SPATIAL MISSION CONTROL ──
	const stage = document.createElement("div");
	stage.className = "spatial-stage";
	mountEl.appendChild(stage);

	const rect = mountEl.getBoundingClientRect();
	const vw = Math.max(680, Math.round(rect.width || 960));
	const vh = Math.max(420, Math.round(rect.height || 580));

	if (!viewport.initialized) {
		viewport.tx = vw / 2;
		viewport.ty = vh / 2 - 14;
		viewport.scale = 1;
		viewport.initialized = true;
	}

	const svg = svgEl("svg", {
		class: "spatial-svg",
		width: "100%",
		height: "100%",
		viewBox: `0 0 ${vw} ${vh}`,
	});
	stage.appendChild(svg);

	const defs = svgEl("defs");
	// Subtle radial glow for coordinator & active workers
	const coordGlow = svgEl("radialGradient", { id: "coord-glow", cx: "50%", cy: "50%", r: "50%" });
	coordGlow.append(
		svgEl("stop", { offset: "0%", "stop-color": "#fbbf24", "stop-opacity": "0.22" }),
		svgEl("stop", { offset: "60%", "stop-color": "#f59e0b", "stop-opacity": "0.06" }),
		svgEl("stop", { offset: "100%", "stop-color": "#f59e0b", "stop-opacity": "0" }),
	);
	defs.appendChild(coordGlow);

	const runGlow = svgEl("radialGradient", { id: "run-glow", cx: "50%", cy: "50%", r: "50%" });
	runGlow.append(
		svgEl("stop", { offset: "0%", "stop-color": "#34d399", "stop-opacity": "0.24" }),
		svgEl("stop", { offset: "100%", "stop-color": "#34d399", "stop-opacity": "0" }),
	);
	defs.appendChild(runGlow);

	const arrowBlue = svgEl("marker", {
		id: "orbit-arrow-blue",
		viewBox: "0 0 10 10",
		refX: 8,
		refY: 5,
		markerWidth: 6,
		markerHeight: 6,
		orient: "auto-start-reverse",
	});
	arrowBlue.appendChild(svgEl("path", { d: "M 0 1.5 L 8.5 5 L 0 8.5 z", fill: "#60a5fa" }));
	defs.appendChild(arrowBlue);

	const arrowDim = svgEl("marker", {
		id: "orbit-arrow-dim",
		viewBox: "0 0 10 10",
		refX: 8,
		refY: 5,
		markerWidth: 5,
		markerHeight: 5,
		orient: "auto-start-reverse",
	});
	arrowDim.appendChild(svgEl("path", { d: "M 0 1.5 L 8.5 5 L 0 8.5 z", fill: "rgba(161,161,170,0.45)" }));
	defs.appendChild(arrowDim);

	svg.appendChild(defs);

	// World transform group
	const world = svgEl("g", {
		class: "spatial-world",
		transform: `translate(${viewport.tx.toFixed(1)},${viewport.ty.toFixed(1)}) scale(${viewport.scale.toFixed(3)})`,
	});
	svg.appendChild(world);

	// Partition workers: active (running/idle) on inner priority ring; recent settled on calm outer ring
	const activeList = agents.filter((a) => a.status === "running" || a.status === "idle");
	const retiredList = agents.filter((a) => a.status !== "running" && a.status !== "idle").slice(0, 14);
	const visibleWorkers = hideInactive ? activeList : [...activeList, ...retiredList];

	const innerR = activeList.length <= 4 ? 205 : Math.min(255, 195 + activeList.length * 10);
	const outerR = activeList.length > 0 ? innerR + 148 : (retiredList.length <= 6 ? 215 : 275);

	// Subtle orbital radar rings centered at (0,0)
	const radarLayer = svgEl("g", { class: "radar-layer" });
	radarLayer.appendChild(svgEl("circle", { cx: 0, cy: 0, r: 96, fill: "url(#coord-glow)" }));
	radarLayer.appendChild(
		svgEl("circle", {
			cx: 0,
			cy: 0,
			r: innerR,
			fill: "none",
			stroke: "rgba(255,255,255,0.055)",
			"stroke-width": 1,
			"stroke-dasharray": "4 6",
		}),
	);
	if (visibleWorkers.length > activeList.length && activeList.length > 0) {
		radarLayer.appendChild(
			svgEl("circle", {
				cx: 0,
				cy: 0,
				r: outerR,
				fill: "none",
				stroke: "rgba(255,255,255,0.035)",
				"stroke-width": 1,
				"stroke-dasharray": "2 8",
			}),
		);
	}
	world.appendChild(radarLayer);

	// Compute deterministic polar coordinates (plus user drag offsets)
	const positions = new Map();
	positions.set("coordinator", { x: 0, y: 0 });

	function placeRing(list, radius, phaseOffset) {
		const n = list.length;
		if (n === 0) return;
		for (let i = 0; i < n; i++) {
			const a = list[i];
			const angle = -Math.PI / 2 + phaseOffset + (2 * Math.PI * i) / n;
			// Elliptical aspect ratio matches widescreen panes much better than tall circles!
			const baseX = Math.cos(angle) * radius * 1.24;
			const baseY = Math.sin(angle) * radius * 0.88;
			const off = viewport.nodeOffsets.get(a.agent_id) || { dx: 0, dy: 0 };
			positions.set(a.agent_id.toLowerCase(), {
				x: baseX + off.dx,
				y: baseY + off.dy,
				baseX,
				baseY,
				agent: a,
			});
		}
	}

	if (activeList.length > 0) {
		placeRing(activeList, innerR, 0);
		placeRing(retiredList, outerR, Math.PI / Math.max(4, retiredList.length));
	} else {
		placeRing(retiredList, outerR, 0);
	}

	// Build edges from board messages up to cursor (plus subtle radial spokes from Coordinator to every worker)
	const edgeLayer = svgEl("g", { class: "edge-layer" });
	world.appendChild(edgeLayer);

	// Subtle radial tethers for every worker pod
	for (const a of visibleWorkers) {
		const pt = positions.get(a.agent_id.toLowerCase());
		if (!pt) continue;
		const isRun = a.status === "running";
		const tether = svgEl("line", {
			x1: 0,
			y1: 0,
			x2: pt.x.toFixed(1),
			y2: pt.y.toFixed(1),
			stroke: isRun ? "rgba(52, 211, 153, 0.22)" : "rgba(255,255,255,0.055)",
			"stroke-width": isRun ? 1.4 : 1,
			"stroke-dasharray": isRun ? undefined : "3 5",
			"data-edge-node": a.agent_id.toLowerCase(),
		});
		edgeLayer.appendChild(tether);
	}

	// Tally real board communication arcs up to cursor
	const edgeCounts = new Map();
	for (const st of stepsUpToCursor || []) {
		const from = String(st.sender || "coordinator").toLowerCase();
		const mentions = Array.isArray(st.mentions) ? st.mentions.map((m) => m.toLowerCase()) : [];
		for (const m of mentions) {
			if (m === "all") {
				if (expandAll) {
					for (const a of visibleWorkers) {
						const to = a.agent_id.toLowerCase();
						if (to !== from) {
							const k = `${from}->${to}`;
							const cur = edgeCounts.get(k) || { from, to, count: 0, viaAll: true };
							cur.count += 1;
							edgeCounts.set(k, cur);
						}
					}
				}
			} else {
				const k = `${from}->${m}`;
				const cur = edgeCounts.get(k) || { from, to: m, count: 0, viaAll: false };
				cur.count += 1;
				cur.viaAll = false;
				edgeCounts.set(k, cur);
			}
		}
	}

	// Highlighted edge(s) for active replay step or most recent board message
	const activeKeys = new Set();
	if (activeStep) {
		const from = String(activeStep.sender || "coordinator").toLowerCase();
		for (const m of activeStep.mentions || []) {
			const ml = m.toLowerCase();
			if (ml === "all") {
				if (expandAll) {
					for (const a of visibleWorkers) {
						if (a.agent_id.toLowerCase() !== from) activeKeys.add(`${from}->${a.agent_id.toLowerCase()}`);
					}
				}
			} else {
				activeKeys.add(`${from}->${ml}`);
			}
		}
	}

	let pathIdx = 0;
	for (const [k, e] of edgeCounts.entries()) {
		const pA = positions.get(e.from);
		const pB = positions.get(e.to);
		if (!pA || !pB) continue;
		const isHi = activeKeys.has(k);
		const dx = pB.x - pA.x;
		const dy = pB.y - pA.y;
		const dist = Math.hypot(dx, dy) || 1;
		const nx = -dy / dist;
		const ny = dx / dist;
		const bend = Math.min(48, Math.max(18, dist * 0.14));
		const startPad = e.from === "coordinator" ? 56 : 64;
		const endPad = e.to === "coordinator" ? 58 : 74;
		const sx = pA.x + (dx / dist) * startPad;
		const sy = pA.y + (dy / dist) * startPad;
		const ex = pB.x - (dx / dist) * endPad;
		const ey = pB.y - (dy / dist) * endPad;
		const cx = (sx + ex) / 2 + nx * bend;
		const cy = (sy + ey) / 2 + ny * bend;

		const pid = `comm-arc-${++pathIdx}`;
		const dStr = `M ${sx.toFixed(1)},${sy.toFixed(1)} Q ${cx.toFixed(1)},${cy.toFixed(1)} ${ex.toFixed(1)},${ey.toFixed(1)}`;
		edgeLayer.appendChild(
			svgEl("path", {
				id: pid,
				d: dStr,
				fill: "none",
				stroke: isHi ? "#60a5fa" : "rgba(96, 165, 250, 0.28)",
				"stroke-width": isHi ? 2.2 : Math.min(2.6, 1 + e.count * 0.35),
				"stroke-dasharray": e.viaAll ? "4 4" : undefined,
				"marker-end": isHi ? "url(#orbit-arrow-blue)" : "url(#orbit-arrow-dim)",
				"data-edge-from": e.from,
				"data-edge-to": e.to,
			}),
		);

		// Animated light packet gliding along active comms arc!
		if (isHi) {
			const pulse = svgEl("circle", { r: 3.4, fill: "#93c5fd", class: "comm-packet" });
			const anim = svgEl("animateMotion", {
				dur: "1.6s",
				repeatCount: "indefinite",
				path: dStr,
			});
			pulse.appendChild(anim);
			edgeLayer.appendChild(pulse);
		}
	}

	// ── COORDINATOR CORE HEX AT (0,0) ──
	const nodeLayer = svgEl("g", { class: "node-layer" });
	world.appendChild(nodeLayer);

	const totalTasks = agents.length;
	const doneTasks = agents.filter((a) => a.status === "done").length;
	const coordHexR = 54;
	const coordG = svgEl("g", { class: "orbit-coord-node" });
	coordG.appendChild(
		svgEl("path", {
			d: hexPath(0, 0, coordHexR + 6),
			fill: "none",
			stroke: "rgba(251, 191, 36, 0.16)",
			"stroke-width": 1,
		}),
	);
	coordG.appendChild(
		svgEl("path", {
			d: hexPath(0, 0, coordHexR),
			fill: "#131317",
			stroke: activeList.length > 0 ? "rgba(251, 191, 36, 0.55)" : "rgba(255,255,255,0.16)",
			"stroke-width": 1.6,
		}),
	);
	if (totalTasks > 0 && doneTasks > 0) {
		const perim = coordHexR * 6;
		const frac = Math.min(1, doneTasks / totalTasks);
		coordG.appendChild(
			svgEl("path", {
				d: hexPath(0, 0, coordHexR),
				fill: "none",
				stroke: "#4ade80",
				"stroke-width": 2.4,
				"stroke-dasharray": `${(perim * frac).toFixed(1)} ${perim.toFixed(1)}`,
				"stroke-linecap": "round",
			}),
		);
	}
	embedPixelSpriteInSvg(coordG, "coordinator", -15, -24, 30);
	const cLbl = svgEl("text", {
		x: 0,
		y: 20,
		"text-anchor": "middle",
		fill: "#f4f4f5",
		"font-size": 11,
		"font-weight": 700,
	});
	cLbl.textContent = "Coordinator";
	coordG.appendChild(cLbl);
	const cSub = svgEl("text", {
		x: 0,
		y: 33,
		"text-anchor": "middle",
		fill: "#71717a",
		"font-size": 9.5,
		"font-family": "var(--mono)",
	});
	cSub.textContent = activeList.length > 0 ? `${activeList.length} live · ${doneTasks}/${totalTasks}` : `${doneTasks}/${totalTasks} done`;
	coordG.appendChild(cSub);
	nodeLayer.appendChild(coordG);

	// ── WORKER PODS ──
	const POD_W = 186;
	const POD_H = 74;

	for (const a of visibleWorkers) {
		const pt = positions.get(a.agent_id.toLowerCase());
		if (!pt) continue;
		const pal = getAgentPalette(a.agent_id);
		const isRun = a.status === "running";
		const isIdle = a.status === "idle";
		const isDone = a.status === "done";
		const isSel = selectedId && selectedId === a.agent_id;
		const stColor = statusStroke(a.status);

		const pod = svgEl("g", {
			class: `worker-pod ${isRun ? "is-running" : ""} ${isSel ? "is-selected" : ""}`,
			transform: `translate(${(pt.x - POD_W / 2).toFixed(1)},${(pt.y - POD_H / 2).toFixed(1)})`,
			"data-agent-id": a.agent_id,
		});

		// Breathing aura for running pods
		if (isRun) {
			pod.appendChild(
				svgEl("rect", {
					x: -5,
					y: -5,
					width: POD_W + 10,
					height: POD_H + 10,
					rx: 16,
					fill: "none",
					stroke: "rgba(52, 211, 153, 0.35)",
					"stroke-width": 1.4,
					class: "pod-pulse-ring",
				}),
			);
		}

		// Architectural glass card body
		pod.appendChild(
			svgEl("rect", {
				x: 0,
				y: 0,
				width: POD_W,
				height: POD_H,
				rx: 12,
				fill: isRun ? "#131716" : (isSel ? "#17171d" : "#121216"),
				stroke: isSel ? "#60a5fa" : (isRun ? "rgba(52,211,153,0.48)" : "rgba(255,255,255,0.09)"),
				"stroke-width": isSel ? 1.8 : 1.1,
			}),
		);

		// Subtle colored top accent hairline matching worker's palette
		pod.appendChild(
			svgEl("rect", {
				x: 12,
				y: 0.6,
				width: POD_W - 24,
				height: 1.5,
				rx: 1,
				fill: pal.body,
				opacity: isRun || isIdle ? "0.75" : "0.32",
			}),
		);

		// Avatar well + pixel-art sprite
		pod.appendChild(
			svgEl("rect", {
				x: 10,
				y: 12,
				width: 34,
				height: 34,
				rx: 9,
				fill: pal.bg,
				stroke: "rgba(255,255,255,0.07)",
				"stroke-width": 1,
			}),
		);
		embedPixelSpriteInSvg(pod, a.agent_id, 15, 17, 24);

		// Status corner dot on avatar
		pod.appendChild(
			svgEl("circle", {
				cx: 41,
				cy: 43,
				r: 4.5,
				fill: stColor,
				stroke: "#121216",
				"stroke-width": 2,
			}),
		);

		// Agent handle
		const nameStr = a.agent_id.length > 14 ? `${a.agent_id.slice(0, 13)}…` : a.agent_id;
		const nameEl = svgEl("text", {
			x: 54,
			y: 25,
			fill: isRun || isIdle ? "#f4f4f5" : "#d4d4d8",
			"font-size": 12.5,
			"font-weight": 700,
		});
		nameEl.textContent = nameStr;
		pod.appendChild(nameEl);

		// Compact live 2-word status (zero paragraphs!)
		const statEl = svgEl("text", {
			x: 54,
			y: 41,
			fill: isRun ? "#6ee7b7" : (isIdle ? "#7dd3fc" : (a.status === "timeout" ? "#fcd34d" : (a.status === "error" || a.status === "auth_error" ? "#fca5a5" : "#8b8b96"))),
			"font-size": 10.5,
			"font-family": "var(--mono)",
		});
		const sl = shortStatusLabel(a);
		statEl.textContent = sl.length > 18 ? `${sl.slice(0, 17)}…` : sl;
		pod.appendChild(statEl);

		// Live equalizer bars in top-right when running, or checkmark when done
		if (isRun) {
			const eq = svgEl("g", { transform: `translate(${POD_W - 24}, 14)`, class: "pod-eq" });
			eq.appendChild(svgEl("rect", { x: 0, y: 4, width: 2.5, height: 10, rx: 1, fill: "#34d399", class: "eq-b1" }));
			eq.appendChild(svgEl("rect", { x: 5, y: 1, width: 2.5, height: 13, rx: 1, fill: "#34d399", class: "eq-b2" }));
			eq.appendChild(svgEl("rect", { x: 10, y: 6, width: 2.5, height: 8, rx: 1, fill: "#34d399", class: "eq-b3" }));
			pod.appendChild(eq);
		} else if (isDone) {
			const chk = svgEl("circle", { cx: POD_W - 16, cy: 19, r: 6.5, fill: "rgba(74, 222, 128, 0.14)", stroke: "rgba(74, 222, 128, 0.45)", "stroke-width": 1 });
			pod.appendChild(chk);
			pod.appendChild(svgEl("path", { d: `M ${POD_W - 19} 19 L ${POD_W - 17} 21.2 L ${POD_W - 13} 16.8`, fill: "none", stroke: "#4ade80", "stroke-width": 1.5, "stroke-linecap": "round", "stroke-linejoin": "round" }));
		}

		// Bottom micro-telemetry strip: model + scope/duration
		const footLeft = svgEl("text", {
			x: 12,
			y: POD_H - 9,
			fill: "#686873",
			"font-size": 9.5,
			"font-family": "var(--mono)",
		});
		const filesN = Array.isArray(a.allow_write) ? a.allow_write.length : 0;
		footLeft.textContent = filesN > 0 ? `${filesN} file${filesN > 1 ? "s" : ""} · ${shortModel(a.model)}` : shortModel(a.model);
		pod.appendChild(footLeft);

		const footRight = svgEl("text", {
			x: POD_W - 12,
			y: POD_H - 9,
			"text-anchor": "end",
			fill: "#686873",
			"font-size": 9.5,
			"font-family": "var(--mono)",
		});
		footRight.textContent = fmtDur(a.elapsed_ms);
		pod.appendChild(footRight);

		// Drag individual pod OR click to open Inspector Drawer
		let dragState = null;
		pod.addEventListener("pointerdown", (ev) => {
			if (ev.button !== 0) return;
			ev.stopPropagation();
			pod.setPointerCapture?.(ev.pointerId);
			const curOff = viewport.nodeOffsets.get(a.agent_id) || { dx: 0, dy: 0 };
			dragState = {
				startX: ev.clientX,
				startY: ev.clientY,
				origDx: curOff.dx,
				origDy: curOff.dy,
				moved: false,
			};
		});
		pod.addEventListener("pointermove", (ev) => {
			if (!dragState) return;
			const dx = (ev.clientX - dragState.startX) / viewport.scale;
			const dy = (ev.clientY - dragState.startY) / viewport.scale;
			if (Math.hypot(dx, dy) > 4) dragState.moved = true;
			if (dragState.moved) {
				const nextDx = dragState.origDx + dx;
				const nextDy = dragState.origDy + dy;
				viewport.nodeOffsets.set(a.agent_id, { dx: nextDx, dy: nextDy });
				const nx = pt.baseX + nextDx;
				const ny = pt.baseY + nextDy;
				pod.setAttribute("transform", `translate(${(nx - POD_W / 2).toFixed(1)},${(ny - POD_H / 2).toFixed(1)})`);
				// Live-update radial tether while dragging
				const tether = edgeLayer.querySelector(`line[data-edge-node="${CSS.escape(a.agent_id.toLowerCase())}"]`);
				if (tether) {
					tether.setAttribute("x2", nx.toFixed(1));
					tether.setAttribute("y2", ny.toFixed(1));
				}
			}
		});
		pod.addEventListener("pointerup", (ev) => {
			if (!dragState) return;
			const wasClick = !dragState.moved;
			dragState = null;
			pod.releasePointerCapture?.(ev.pointerId);
			if (wasClick) onSelectAgent?.(a.agent_id);
		});

		// Floating glass hover micro-card
		pod.addEventListener("pointerenter", (ev) => {
			onHoverAgent?.(a, { x: ev.clientX, y: ev.clientY });
		});
		pod.addEventListener("pointermove", (ev) => {
			if (!dragState) onHoverAgent?.(a, { x: ev.clientX, y: ev.clientY });
		});
		pod.addEventListener("pointerleave", () => {
			onHoverAgent?.(null, null);
		});

		nodeLayer.appendChild(pod);
	}

	// Pan & cursor-centered zoom on the canvas stage
	attachSvgPanZoom(stage, svg, world, viewport, onViewportChange);
	return svg;
}

function attachSvgPanZoom(stage, svg, worldG, viewport, onViewportChange) {
	let pan = null;
	const apply = () => {
		worldG.setAttribute("transform", `translate(${viewport.tx.toFixed(1)},${viewport.ty.toFixed(1)}) scale(${viewport.scale.toFixed(3)})`);
		onViewportChange?.(viewport);
	};
	stage.addEventListener("pointerdown", (ev) => {
		if (ev.button !== 0) return;
		if (ev.target.closest?.(".worker-pod")) return;
		stage.setPointerCapture?.(ev.pointerId);
		stage.classList.add("panning");
		pan = { x: ev.clientX, y: ev.clientY, tx: viewport.tx, ty: viewport.ty };
	});
	stage.addEventListener("pointermove", (ev) => {
		if (!pan) return;
		viewport.tx = pan.tx + (ev.clientX - pan.x);
		viewport.ty = pan.ty + (ev.clientY - pan.y);
		apply();
	});
	const endPan = (ev) => {
		if (!pan) return;
		pan = null;
		stage.releasePointerCapture?.(ev.pointerId);
		stage.classList.remove("panning");
	};
	stage.addEventListener("pointerup", endPan);
	stage.addEventListener("pointercancel", endPan);
	stage.addEventListener(
		"wheel",
		(ev) => {
			ev.preventDefault();
			const r = svg.getBoundingClientRect();
			const mx = ev.clientX - r.left;
			const my = ev.clientY - r.top;
			const factor = ev.deltaY < 0 ? 1.12 : 0.89;
			const nextScale = Math.max(0.42, Math.min(2.4, viewport.scale * factor));
			const ratio = nextScale / viewport.scale;
			viewport.tx = mx - (mx - viewport.tx) * ratio;
			viewport.ty = my - (my - viewport.ty) * ratio;
			viewport.scale = nextScale;
			apply();
		},
		{ passive: false },
	);
}

function attachPanZoom(stage, innerEl, viewport, onViewportChange) {
	let pan = null;
	const apply = () => {
		innerEl.style.transform = `translate(${viewport.tx}px, ${viewport.ty}px) scale(${viewport.scale})`;
		onViewportChange?.(viewport);
	};
	stage.addEventListener("pointerdown", (ev) => {
		if (ev.button !== 0) return;
		if (ev.target.closest?.(".graph-node-hit")) return;
		stage.setPointerCapture?.(ev.pointerId);
		stage.classList.add("panning");
		pan = { x: ev.clientX, y: ev.clientY, tx: viewport.tx, ty: viewport.ty };
	});
	stage.addEventListener("pointermove", (ev) => {
		if (!pan) return;
		viewport.tx = pan.tx + (ev.clientX - pan.x);
		viewport.ty = pan.ty + (ev.clientY - pan.y);
		apply();
	});
	const endPan = (ev) => {
		if (!pan) return;
		pan = null;
		stage.releasePointerCapture?.(ev.pointerId);
		stage.classList.remove("panning");
	};
	stage.addEventListener("pointerup", endPan);
	stage.addEventListener("pointercancel", endPan);
	stage.addEventListener(
		"wheel",
		(ev) => {
			ev.preventDefault();
			const factor = ev.deltaY < 0 ? 1.1 : 0.9;
			viewport.scale = Math.max(0.5, Math.min(2.2, viewport.scale * factor));
			apply();
		},
		{ passive: false },
	);
}

// ── 2. PERFETTO-INSPIRED LIVE SWIMLANE & CONCURRENCY TIMELINE ────────────────

export function renderTimelineView(mountEl, opts) {
	const { allRuns, boardEntries, onSelectAgent, onHoverAgent } = opts;
	mountEl.textContent = "";

	const now = Date.now();
	// Normalize spans with real timestamps
	const spans = [];
	for (const a of allRuns || []) {
		const startMs = a.started_at ? Date.parse(a.started_at) : (a.updated_at ? Date.parse(a.updated_at) - (a.elapsed_ms || 30_000) : now - 60_000);
		const endMs = a.ended_at ? Date.parse(a.ended_at) : (a.status === "running" || a.status === "idle" ? now : startMs + Math.max(2000, a.elapsed_ms || 5000));
		if (Number.isNaN(startMs) || Number.isNaN(endMs)) continue;
		spans.push({
			agent: a,
			id: a.agent_id,
			startMs,
			endMs: Math.max(startMs + 1000, endMs),
		});
	}

	if (spans.length === 0) {
		const empty = document.createElement("div");
		empty.className = "empty-lens";
		empty.textContent = "No worker execution spans yet — spawn a Pi wave to watch live parallel swimlanes.";
		mountEl.appendChild(empty);
		return;
	}

	// Group spans into per-agent lanes (sorted by most recently active first)
	const laneMap = new Map();
	for (const sp of spans) {
		if (!laneMap.has(sp.id)) laneMap.set(sp.id, { id: sp.id, latest: sp.agent, spans: [], maxEnd: 0, totalCost: 0, totalMs: 0 });
		const ln = laneMap.get(sp.id);
		ln.spans.push(sp);
		ln.maxEnd = Math.max(ln.maxEnd, sp.endMs);
		ln.totalCost += Number(sp.agent.cost_usd) || 0;
		ln.totalMs += Math.max(0, sp.endMs - sp.startMs);
		if (sp.endMs >= ln.maxEnd) ln.latest = sp.agent;
	}
	const lanes = Array.from(laneMap.values()).sort((a, b) => {
		const aRun = a.latest.status === "running" || a.latest.status === "idle" ? 1 : 0;
		const bRun = b.latest.status === "running" || b.latest.status === "idle" ? 1 : 0;
		if (aRun !== bRun) return bRun - aRun;
		return b.maxEnd - a.maxEnd;
	}).slice(0, 18);

	// Time window spans the visible lanes + recent board messages within window
	let minTs = Infinity;
	let maxTs = -Infinity;
	for (const ln of lanes) {
		for (const sp of ln.spans) {
			if (sp.startMs < minTs) minTs = sp.startMs;
			if (sp.endMs > maxTs) maxTs = sp.endMs;
		}
	}
	if (!Number.isFinite(minTs) || !Number.isFinite(maxTs)) {
		minTs = now - 60_000;
		maxTs = now;
	}
	const padMs = Math.max(5_000, (maxTs - minTs) * 0.04);
	const winStart = minTs - padMs;
	const winEnd = maxTs + padMs;
	const winSpan = Math.max(10_000, winEnd - winStart);

	const wrap = document.createElement("div");
	wrap.className = "tl-shell";
	mountEl.appendChild(wrap);

	const GUTTER = 198;
	const CHART_W = Math.max(560, Math.round((mountEl.getBoundingClientRect().width || 920) - GUTTER - 44));
	const toX = (ms) => ((ms - winStart) / winSpan) * CHART_W;

	// ── TOP CONCURRENCY & COST SPARK-AREA STRIP ──
	const topStrip = document.createElement("div");
	topStrip.className = "tl-top-strip";
	const topMeta = document.createElement("div");
	topMeta.className = "tl-gutter tl-top-meta";
	const buckets = 90;
	const conc = [];
	const cumCost = [];
	let peakConc = 1;
	let maxCost = 0.001;
	for (let i = 0; i <= buckets; i++) {
		const t = winStart + (winSpan * i) / buckets;
		let c = 0;
		let costSoFar = 0;
		for (const sp of spans) {
			if (sp.startMs <= t && sp.endMs >= t) c += 1;
			if (sp.endMs <= t) costSoFar += Number(sp.agent.cost_usd) || 0;
			else if (sp.startMs < t) {
				const frac = (t - sp.startMs) / Math.max(1, sp.endMs - sp.startMs);
				costSoFar += (Number(sp.agent.cost_usd) || 0) * frac;
			}
		}
		conc.push({ t, c });
		cumCost.push({ t, cost: costSoFar });
		if (c > peakConc) peakConc = c;
		if (costSoFar > maxCost) maxCost = costSoFar;
	}

	const mTitle = document.createElement("div");
	mTitle.className = "tl-strip-title";
	mTitle.textContent = "Concurrency & Burn";
	const mSub = document.createElement("div");
	mSub.className = "tl-strip-sub";
	mSub.textContent = `Peak ${peakConc} parallel · ${fmtCost(maxCost)} · ${fmtDur(winEnd - winStart)}`;
	topMeta.append(mTitle, mSub);
	topStrip.appendChild(topMeta);

	const sparkH = 68;
	const sparkSvg = svgEl("svg", { width: CHART_W, height: sparkH, class: "tl-spark-svg" });
	const sDefs = svgEl("defs");
	const areaGrad = svgEl("linearGradient", { id: "conc-grad", x1: "0", y1: "0", x2: "0", y2: "1" });
	areaGrad.append(
		svgEl("stop", { offset: "0%", "stop-color": "#34d399", "stop-opacity": "0.35" }),
		svgEl("stop", { offset: "100%", "stop-color": "#34d399", "stop-opacity": "0.02" }),
	);
	sDefs.appendChild(areaGrad);
	sparkSvg.appendChild(sDefs);

	// Concurrency area polygon
	const cPts = conc.map((p, idx) => `${((idx / buckets) * CHART_W).toFixed(1)},${(sparkH - 12 - (p.c / peakConc) * (sparkH - 22)).toFixed(1)}`);
	sparkSvg.appendChild(
		svgEl("path", {
			d: `M 0,${sparkH - 12} L ${cPts.join(" L ")} L ${CHART_W},${sparkH - 12} Z`,
			fill: "url(#conc-grad)",
		}),
	);
	sparkSvg.appendChild(
		svgEl("path", {
			d: `M ${cPts.join(" L ")}`,
			fill: "none",
			stroke: "#34d399",
			"stroke-width": 1.6,
		}),
	);

	// Cumulative cost amber curve
	const costPts = cumCost.map((p, idx) => `${((idx / buckets) * CHART_W).toFixed(1)},${(sparkH - 12 - (p.cost / maxCost) * (sparkH - 22)).toFixed(1)}`);
	sparkSvg.appendChild(
		svgEl("path", {
			d: `M ${costPts.join(" L ")}`,
			fill: "none",
			stroke: "#fbbf24",
			"stroke-width": 1.3,
			"stroke-dasharray": "3 3",
			opacity: "0.85",
		}),
	);

	// Board post diamonds along top rail
	const visiblePosts = (boardEntries || []).filter((e) => {
		const t = Date.parse(e.ts);
		return !Number.isNaN(t) && t >= winStart && t <= winEnd;
	});
	for (const post of visiblePosts) {
		const px = toX(Date.parse(post.ts));
		sparkSvg.appendChild(
			svgEl("rect", {
				x: (px - 3).toFixed(1),
				y: 4,
				width: 6,
				height: 6,
				transform: `rotate(45 ${px.toFixed(1)} 7)`,
				fill: "#60a5fa",
				opacity: "0.85",
			}),
		);
	}

	// Time axis tick labels
	const tickCount = 6;
	for (let i = 0; i <= tickCount; i++) {
		const tx = (CHART_W * i) / tickCount;
		const tVal = winStart + (winSpan * i) / tickCount;
		const lbl = svgEl("text", {
			x: Math.min(CHART_W - 26, Math.max(24, tx)),
			y: sparkH - 1,
			"text-anchor": "middle",
			fill: "#686873",
			"font-size": 9.5,
			"font-family": "var(--mono)",
		});
		lbl.textContent = shortClock(tVal);
		sparkSvg.appendChild(lbl);
	}

	// Shared interactive playhead line inside sparkSvg
	const sparkCursor = svgEl("line", { x1: -10, y1: 0, x2: -10, y2: sparkH, stroke: "rgba(96,165,250,0.7)", "stroke-width": 1, class: "tl-cursor" });
	sparkSvg.appendChild(sparkCursor);
	topStrip.appendChild(sparkSvg);
	wrap.appendChild(topStrip);

	// ── SWIMLANE BODY (Synchronized SVG tracks + gutter) ──
	const body = document.createElement("div");
	body.className = "tl-body";
	wrap.appendChild(body);

	const ROW_H = 44;
	const lanesH = lanes.length * ROW_H + 8;

	// Left gutter rows
	const gutterCol = document.createElement("div");
	gutterCol.className = "tl-gutter-col";
	const laneIndexById = new Map();
	lanes.forEach((ln, idx) => {
		laneIndexById.set(ln.id.toLowerCase(), idx);
		const row = document.createElement("button");
		row.type = "button";
		row.className = "tl-lane-label";
		row.style.height = `${ROW_H}px`;
		row.appendChild(createAvatarSvg(ln.id, 22));
		const info = document.createElement("div");
		info.className = "tl-lane-info";
		const nm = document.createElement("div");
		nm.className = "tl-lane-name";
		nm.textContent = ln.id;
		const meta = document.createElement("div");
		meta.className = "tl-lane-meta";
		meta.textContent = `${fmtDur(ln.totalMs)} · ${fmtCost(ln.totalCost)}`;
		info.append(nm, meta);
		row.appendChild(info);
		row.addEventListener("click", () => onSelectAgent?.(ln.id));
		gutterCol.appendChild(row);
	});
	body.appendChild(gutterCol);

	// Right SVG tracks
	const trackWrap = document.createElement("div");
	trackWrap.className = "tl-track-wrap";
	const trackSvg = svgEl("svg", { width: CHART_W, height: lanesH, class: "tl-track-svg" });
	const tDefs = svgEl("defs");
	const stripe = svgEl("pattern", { id: "run-stripes", width: 10, height: 10, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" });
	stripe.appendChild(svgEl("rect", { width: 10, height: 10, fill: "rgba(52,211,153,0.22)" }));
	stripe.appendChild(svgEl("line", { x1: 0, y1: 0, x2: 0, y2: 10, stroke: "rgba(52,211,153,0.38)", "stroke-width": 4 }));
	tDefs.appendChild(stripe);
	trackSvg.appendChild(tDefs);

	// Vertical time gridlines
	for (let i = 0; i <= tickCount; i++) {
		const gx = (CHART_W * i) / tickCount;
		trackSvg.appendChild(svgEl("line", { x1: gx, y1: 0, x2: gx, y2: lanesH, stroke: "rgba(255,255,255,0.04)", "stroke-width": 1 }));
	}

	// Horizontal lane stripes + execution bars
	lanes.forEach((ln, idx) => {
		const y = idx * ROW_H;
		trackSvg.appendChild(
			svgEl("line", { x1: 0, y1: y + ROW_H, x2: CHART_W, y2: y + ROW_H, stroke: "rgba(255,255,255,0.045)", "stroke-width": 1 }),
		);

		for (const sp of ln.spans) {
			const x1 = Math.max(0, toX(sp.startMs));
			const x2 = Math.min(CHART_W, toX(sp.endMs));
			const bw = Math.max(10, x2 - x1);
			const by = y + 9;
			const bh = ROW_H - 18;
			const a = sp.agent;
			const pal = getAgentPalette(a.agent_id);
			const isRun = a.status === "running";
			const stCol = statusStroke(a.status);

			const bg = svgEl("g", { class: "tl-bar-hit" });
			bg.appendChild(
				svgEl("rect", {
					x: x1.toFixed(1),
					y: by,
					width: bw.toFixed(1),
					height: bh,
					rx: 6,
					fill: isRun ? "url(#run-stripes)" : pal.bg,
					stroke: stCol,
					"stroke-width": isRun ? 1.5 : 1.1,
				}),
			);

			// Subtle internal turn notches so you visually feel execution cadence
			const turns = Math.min(24, a.turns || 0);
			if (turns > 1 && bw > 36) {
				for (let t = 1; t < turns; t++) {
					const nx = x1 + (bw * t) / turns;
					bg.appendChild(
						svgEl("line", {
							x1: nx.toFixed(1),
							y1: by + 5,
							x2: nx.toFixed(1),
							y2: by + bh - 5,
							stroke: "rgba(255,255,255,0.14)",
							"stroke-width": 1,
						}),
					);
				}
			}

			// Inside-bar ultra-short label if bar is wide enough
			if (bw >= 72) {
				const lbl = svgEl("text", {
					x: (x1 + 8).toFixed(1),
					y: by + bh / 2 + 3.5,
					fill: "#f4f4f5",
					"font-size": 10,
					"font-family": "var(--mono)",
				});
				const txt = shortStatusLabel(a);
				const maxChars = Math.floor((bw - 14) / 6.2);
				lbl.textContent = txt.length > maxChars ? `${txt.slice(0, Math.max(2, maxChars - 1))}…` : txt;
				bg.appendChild(lbl);
			}

			bg.addEventListener("click", () => onSelectAgent?.(a.agent_id));
			bg.addEventListener("pointerenter", (ev) => onHoverAgent?.(a, { x: ev.clientX, y: ev.clientY }));
			bg.addEventListener("pointermove", (ev) => onHoverAgent?.(a, { x: ev.clientX, y: ev.clientY }));
			bg.addEventListener("pointerleave", () => onHoverAgent?.(null, null));
			trackSvg.appendChild(bg);
		}
	});

	// Cross-lane board @mention connectors at exact timestamps
	for (const post of visiblePosts) {
		const px = toX(Date.parse(post.ts));
		const fromIdx = laneIndexById.get(String(post.sender || "").toLowerCase());
		for (const m of post.mentions || []) {
			const toIdx = laneIndexById.get(String(m).toLowerCase());
			if (toIdx === undefined) continue;
			const y1 = fromIdx !== undefined ? fromIdx * ROW_H + ROW_H / 2 : 4;
			const y2 = toIdx * ROW_H + ROW_H / 2;
			const bend = Math.min(28, Math.abs(y2 - y1) * 0.25 + 8);
			trackSvg.appendChild(
				svgEl("path", {
					d: `M ${px.toFixed(1)},${y1.toFixed(1)} Q ${(px + bend).toFixed(1)},${((y1 + y2) / 2).toFixed(1)} ${px.toFixed(1)},${y2.toFixed(1)}`,
					fill: "none",
					stroke: "rgba(96, 165, 250, 0.55)",
					"stroke-width": 1.4,
				}),
			);
			trackSvg.appendChild(svgEl("circle", { cx: px.toFixed(1), cy: y2.toFixed(1), r: 3, fill: "#60a5fa" }));
		}
	}

	// Interactive scrubbing playhead
	const playhead = svgEl("line", { x1: -10, y1: 0, x2: -10, y2: lanesH, stroke: "rgba(96,165,250,0.75)", "stroke-width": 1, class: "tl-cursor" });
	trackSvg.appendChild(playhead);

	const scrubPill = document.createElement("div");
	scrubPill.className = "tl-scrub-pill hidden";
	trackWrap.appendChild(trackSvg);
	trackWrap.appendChild(scrubPill);
	body.appendChild(trackWrap);

	const updatePlayhead = (ev) => {
		const r = trackSvg.getBoundingClientRect();
		const x = Math.max(0, Math.min(CHART_W, ev.clientX - r.left));
		playhead.setAttribute("x1", x.toFixed(1));
		playhead.setAttribute("x2", x.toFixed(1));
		sparkCursor.setAttribute("x1", x.toFixed(1));
		sparkCursor.setAttribute("x2", x.toFixed(1));
		const tMs = winStart + (x / CHART_W) * winSpan;
		const activeAtT = spans.filter((sp) => sp.startMs <= tMs && sp.endMs >= tMs).length;
		scrubPill.textContent = `${fmtClock(tMs)} · ${activeAtT} running`;
		scrubPill.style.left = `${Math.min(CHART_W - 140, Math.max(6, x + 8))}px`;
		scrubPill.classList.remove("hidden");
	};
	const hidePlayhead = () => {
		playhead.setAttribute("x1", "-10");
		playhead.setAttribute("x2", "-10");
		sparkCursor.setAttribute("x1", "-10");
		sparkCursor.setAttribute("x2", "-10");
		scrubPill.classList.add("hidden");
	};
	trackSvg.addEventListener("pointermove", updatePlayhead);
	trackSvg.addEventListener("pointerleave", hidePlayhead);
	sparkSvg.addEventListener("pointermove", updatePlayhead);
	sparkSvg.addEventListener("pointerleave", hidePlayhead);
}

// ── 3. SQUARIFIED CODEBASE TERRITORY & SPEND TREEMAP ─────────────────────────

export function renderTerritoryView(mountEl, opts) {
	const { agents, mode, metric, onSelectAgent, onOpenFile, onHoverAgent } = opts;
	mountEl.textContent = "";

	const rect = mountEl.getBoundingClientRect();
	const W = Math.max(620, Math.round(rect.width || 920));
	const H = Math.max(360, Math.round((rect.height || 520) - 74));

	// Build Territory items
	const fileOwned = [];
	const scouts = [];
	for (const a of agents || []) {
		const paths = Array.isArray(a.allow_write) ? a.allow_write.filter(Boolean) : [];
		if (paths.length === 0) {
			scouts.push(a);
		} else {
			for (const p of paths) {
				const clean = String(p).replace(/\\/g, "/");
				const parts = clean.split("/");
				const dir = parts.length > 1 ? parts.slice(0, Math.min(2, parts.length - 1)).join("/") : "root";
				const base = parts[parts.length - 1] || clean;
				fileOwned.push({
					path: clean,
					dir,
					base,
					agent: a,
					weight: Math.max(1, (a.turns || 1) + (a.tool_calls || 0) * 0.4 + (a.status === "running" ? 8 : 0)),
				});
			}
		}
	}

	const effectiveMode = mode === "files" && fileOwned.length === 0 ? "spend" : mode;
	const container = document.createElement("div");
	container.className = "terr-canvas";
	container.style.width = `${W}px`;
	container.style.height = `${H}px`;
	mountEl.appendChild(container);

	if (effectiveMode === "files") {
		// Group files by directory for architectural nested treemap
		const dirMap = new Map();
		for (const f of fileOwned) {
			if (!dirMap.has(f.dir)) dirMap.set(f.dir, { dir: f.dir, files: [], weight: 0 });
			const g = dirMap.get(f.dir);
			g.files.push(f);
			g.weight += f.weight;
		}
		const dirRects = computeSquarifiedTreemap(Array.from(dirMap.values()), 0, 0, W, H);
		for (const dr of dirRects) {
			const groupEl = document.createElement("div");
			groupEl.className = "terr-dir-frame";
			groupEl.style.left = `${dr.x + 4}px`;
			groupEl.style.top = `${dr.y + 4}px`;
			groupEl.style.width = `${Math.max(0, dr.w - 8)}px`;
			groupEl.style.height = `${Math.max(0, dr.h - 8)}px`;

			const header = document.createElement("div");
			header.className = "terr-dir-title";
			header.textContent = dr.item.dir;
			groupEl.appendChild(header);

			const innerW = Math.max(0, dr.w - 16);
			const innerH = Math.max(0, dr.h - 32);
			const fileRects = computeSquarifiedTreemap(dr.item.files, 4, 24, innerW, innerH);
			for (const fr of fileRects) {
				const f = fr.item;
				const a = f.agent;
				const pal = getAgentPalette(a.agent_id);
				const isRun = a.status === "running";
				const block = document.createElement("div");
				block.className = `terr-block ${isRun ? "is-running" : ""}`;
				block.style.left = `${fr.x + 3}px`;
				block.style.top = `${fr.y + 3}px`;
				block.style.width = `${Math.max(0, fr.w - 6)}px`;
				block.style.height = `${Math.max(0, fr.h - 6)}px`;
				block.style.background = pal.bg;
				block.style.borderColor = isRun ? "#34d399" : `${pal.body}55`;

				if (fr.w > 90 && fr.h > 46) {
					const top = document.createElement("div");
					top.className = "terr-block-head";
					top.appendChild(createAvatarSvg(a.agent_id, 18, { bare: true }));
					const owner = document.createElement("span");
					owner.className = "terr-owner";
					owner.textContent = a.agent_id;
					top.appendChild(owner);
					if (isRun) {
						const dot = document.createElement("span");
						dot.className = "terr-live-dot";
						top.appendChild(dot);
					}
					block.appendChild(top);
				}

				const fname = document.createElement("div");
				fname.className = "terr-file-name";
				fname.textContent = f.base;
				block.appendChild(fname);

				if (fr.w > 130 && fr.h > 78) {
					const sub = document.createElement("div");
					sub.className = "terr-sub";
					sub.textContent = `${shortStatusLabel(a)} · ${fmtDur(a.elapsed_ms)}`;
					block.appendChild(sub);

					const actions = document.createElement("div");
					actions.className = "terr-quick-actions";
					const openBtn = document.createElement("button");
					openBtn.type = "button";
					openBtn.className = "terr-mini-btn";
					openBtn.textContent = "Open file";
					openBtn.addEventListener("click", (ev) => {
						ev.stopPropagation();
						onOpenFile?.(f.path, a.cwd);
					});
					const diffBtn = document.createElement("button");
					diffBtn.type = "button";
					diffBtn.className = "terr-mini-btn";
					diffBtn.textContent = "Diff";
					diffBtn.addEventListener("click", (ev) => {
						ev.stopPropagation();
						onSelectAgent?.(a.agent_id, "diff");
					});
					actions.append(openBtn, diffBtn);
					block.appendChild(actions);
				}

				block.addEventListener("click", () => onSelectAgent?.(a.agent_id, "diff"));
				block.addEventListener("pointerenter", (ev) => onHoverAgent?.(a, { x: ev.clientX, y: ev.clientY }));
				block.addEventListener("pointermove", (ev) => onHoverAgent?.(a, { x: ev.clientX, y: ev.clientY }));
				block.addEventListener("pointerleave", () => onHoverAgent?.(null, null));
				groupEl.appendChild(block);
			}
			container.appendChild(groupEl);
		}
	} else {
		// Activity & Spend Squarified Treemap across ALL workers
		const items = (agents || []).map((a) => {
			let weight = 1;
			let valLabel = "";
			if (metric === "cost") {
				weight = Math.max(0.005, Number(a.cost_usd) || 0.005);
				valLabel = fmtCost(a.cost_usd);
			} else if (metric === "duration") {
				weight = Math.max(1000, Number(a.elapsed_ms) || 1000);
				valLabel = fmtDur(a.elapsed_ms);
			} else {
				weight = Math.max(1, (Number(a.turns) || 0) + (Number(a.tool_calls) || 0) * 0.5);
				valLabel = `${a.turns || 0}t · ${a.tool_calls || 0} tools`;
			}
			return { agent: a, weight, valLabel };
		});

		if (items.length === 0) {
			const empty = document.createElement("div");
			empty.className = "empty-lens";
			empty.textContent = "No worker activity yet.";
			container.appendChild(empty);
			return;
		}

		const rects = computeSquarifiedTreemap(items, 0, 0, W, H);
		for (const r of rects) {
			const a = r.item.agent;
			const pal = getAgentPalette(a.agent_id);
			const isRun = a.status === "running";
			const block = document.createElement("div");
			block.className = `terr-block ${isRun ? "is-running" : ""}`;
			block.style.left = `${r.x + 4}px`;
			block.style.top = `${r.y + 4}px`;
			block.style.width = `${Math.max(0, r.w - 8)}px`;
			block.style.height = `${Math.max(0, r.h - 8)}px`;
			block.style.background = pal.bg;
			block.style.borderColor = isRun ? "#34d399" : `${pal.body}55`;

			const head = document.createElement("div");
			head.className = "terr-block-head";
			head.appendChild(createAvatarSvg(a.agent_id, r.h > 80 ? 24 : 18, { bare: true }));
			const nm = document.createElement("span");
			nm.className = "terr-owner";
			nm.textContent = a.agent_id;
			head.appendChild(nm);
			if (isRun) {
				const dot = document.createElement("span");
				dot.className = "terr-live-dot";
				head.appendChild(dot);
			}
			block.appendChild(head);

			if (r.w > 84 && r.h > 52) {
				const val = document.createElement("div");
				val.className = "terr-big-metric";
				val.textContent = r.item.valLabel;
				block.appendChild(val);
			}
			if (r.w > 130 && r.h > 92) {
				const sub = document.createElement("div");
				sub.className = "terr-sub";
				sub.textContent = `${shortModel(a.model)} · ${a.status}`;
				block.appendChild(sub);
			}

			block.addEventListener("click", () => onSelectAgent?.(a.agent_id));
			block.addEventListener("pointerenter", (ev) => onHoverAgent?.(a, { x: ev.clientX, y: ev.clientY }));
			block.addEventListener("pointermove", (ev) => onHoverAgent?.(a, { x: ev.clientX, y: ev.clientY }));
			block.addEventListener("pointerleave", () => onHoverAgent?.(null, null));
			container.appendChild(block);
		}
	}

	// Read-only scouts dock strip when in File Ownership mode
	if (effectiveMode === "files" && scouts.length > 0) {
		const dock = document.createElement("div");
		dock.className = "terr-scouts-dock";
		const lbl = document.createElement("span");
		lbl.className = "terr-scouts-label";
		lbl.textContent = `Read-only scouts (${scouts.length})`;
		dock.appendChild(lbl);
		for (const s of scouts.slice(0, 12)) {
			const chip = document.createElement("button");
			chip.type = "button";
			chip.className = `terr-scout-chip ${s.status === "running" ? "live" : ""}`;
			chip.appendChild(createAvatarSvg(s.agent_id, 15, { bare: true }));
			const t = document.createElement("span");
			t.textContent = `${s.agent_id} · ${fmtCost(s.cost_usd)}`;
			chip.appendChild(t);
			chip.addEventListener("click", () => onSelectAgent?.(s.agent_id));
			dock.appendChild(chip);
		}
		mountEl.appendChild(dock);
	}
}
