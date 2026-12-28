// Retained-Mode Spatial Engine & Visual Lenses for Pi Swarm Studio (v1.6.0):
// 1. SpatialCanvasEngine — true keyed retained-mode SVG scene graph:
//    - Nodes & edges are created ONCE and mutated strictly by delta (ZERO full redraws!)
//    - Pointer capture NEVER drops mid-drag, even as live telemetry & board arcs arrive
//    - Connected radial tethers AND curved @mention bezier arcs bend live at 60fps while dragging
//    - ResizeObserver keeps exact pixel-accurate viewBox & preserves world center (zero boot jump!)
// 2. Perfetto-inspired Live Swimlane & Concurrency Waterfall (preserves scroll + hover playhead)
// 3. Deduplicated Squarified Codebase Territory & Spend/Duration Treemap
// Pure DOM + SVG (zero innerHTML on untrusted text, 100% CSP-clean).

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
	return tail.length > 18 ? `${tail.slice(0, 17)}…` : tail;
}

export function shortStatusLabel(a) {
	if (a.status === "running") {
		if (a.last_tool) {
			const clean = String(a.last_tool).replace(/:\s*/, " · ");
			return clean.length > 21 ? `${clean.slice(0, 20)}…` : clean;
		}
		if ((a.stream_chars || 0) > 50) return `Streaming ${(a.stream_chars / 1000).toFixed(1)}k`;
		if ((a.events_bytes || 0) > 0) return `Active · ${(a.events_bytes / 1024).toFixed(0)}KB`;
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

function statusTextColor(status) {
	if (status === "running") return "#6ee7b7";
	if (status === "idle") return "#7dd3fc";
	if (status === "timeout" || status === "stalled") return "#fcd34d";
	if (status === "error" || status === "auth_error" || status === "verify_failed") return "#fca5a5";
	return "#8b8b96";
}

function hexPath(cx, cy, r) {
	const pts = [];
	for (let i = 0; i < 6; i++) {
		const a = (Math.PI / 3) * i;
		pts.push(`${i === 0 ? "M" : "L"}${(cx + r * Math.cos(a)).toFixed(1)},${(cy + r * Math.sin(a)).toFixed(1)}`);
	}
	return `${pts.join(" ")} Z`;
}

function setAttrIfDiff(el, name, val) {
	const s = val === undefined || val === null ? null : String(val);
	if (s === null) {
		if (el.hasAttribute(name)) el.removeAttribute(name);
	} else if (el.getAttribute(name) !== s) {
		el.setAttribute(name, s);
	}
}

function setTextIfDiff(el, text) {
	const s = String(text ?? "");
	if (el.textContent !== s) el.textContent = s;
}

function computeBezierArc(pA, pB, fromId, toId) {
	const dx = pB.x - pA.x;
	const dy = pB.y - pA.y;
	const dist = Math.hypot(dx, dy) || 1;
	const nx = -dy / dist;
	const ny = dx / dist;
	const bend = Math.min(50, Math.max(20, dist * 0.14));
	const startPad = fromId === "coordinator" ? 56 : 66;
	const endPad = toId === "coordinator" ? 58 : 78;
	const sx = pA.x + (dx / dist) * startPad;
	const sy = pA.y + (dy / dist) * startPad;
	const ex = pB.x - (dx / dist) * endPad;
	const ey = pB.y - (dy / dist) * endPad;
	const cx = (sx + ex) / 2 + nx * bend;
	const cy = (sy + ey) / 2 + ny * bend;
	return `M ${sx.toFixed(1)},${sy.toFixed(1)} Q ${cx.toFixed(1)},${cy.toFixed(1)} ${ex.toFixed(1)},${ey.toFixed(1)}`;
}

// ── 1. RETAINED-MODE SPATIAL CANVAS ENGINE ───────────────────────────────────

const POD_W = 192;
const POD_H = 74;

export class SpatialCanvasEngine {
	constructor(mountEl, callbacks) {
		this.mountEl = mountEl;
		this.callbacks = callbacks || {};
		this.layout = "orbit";
		this.vw = 0;
		this.vh = 0;

		// Persistent Orbit scene graph (created ONCE, never torn down during polls!)
		this.orbitStage = null;
		this.orbitSvg = null;
		this.worldG = null;
		this.radarLayer = null;
		this.tetherLayer = null;
		this.commLayer = null;
		this.nodeLayer = null;
		this.coordNode = null;
		this.innerRingEl = null;
		this.outerRingEl = null;
		this.innerRingLbl = null;
		this.outerRingLbl = null;

		// Keyed retained scene maps (state-driven auto-layout — zero manual pod dragging!)
		this.pods = new Map(); // lowId -> { g, agent, targetX, targetY, fromX, fromY, x, y, els }
		this.tethers = new Map(); // lowId -> <line>
		this.commArcs = new Map(); // "from->to" -> { path, packet, anim, from, to }
		this.hoveredId = null;
		this.animRaf = 0;
		this.animStart = 0;

		// Viewport transform for Orbit
		this.vp = { tx: 0, ty: 0, scale: 1, fitted: false, fittedCount: -1 };

		// Secondary stage for Hive / Mentions (also persistent pan/zoom!)
		this.altStage = null;
		this.altInner = null;
		this.altSvg = null;
		this.altVp = { tx: 0, ty: 0, scale: 1 };
		this.lastAltKey = "";
		this.lastData = null;

		this._initOrbitDom();
		this._initAltDom();
		this._attachResizeObserver();
	}

	_initOrbitDom() {
		const stage = document.createElement("div");
		stage.className = "spatial-stage";
		const svg = svgEl("svg", { class: "spatial-svg", width: "100%", height: "100%" });

		const defs = svgEl("defs");
		const coordGlow = svgEl("radialGradient", { id: "coord-glow", cx: "50%", cy: "50%", r: "50%" });
		coordGlow.append(
			svgEl("stop", { offset: "0%", "stop-color": "#fbbf24", "stop-opacity": "0.2" }),
			svgEl("stop", { offset: "60%", "stop-color": "#f59e0b", "stop-opacity": "0.05" }),
			svgEl("stop", { offset: "100%", "stop-color": "#f59e0b", "stop-opacity": "0" }),
		);
		defs.appendChild(coordGlow);

		const mkArrow = (id, fill, size) => {
			const m = svgEl("marker", { id, viewBox: "0 0 10 10", refX: 8, refY: 5, markerWidth: size, markerHeight: size, orient: "auto-start-reverse" });
			m.appendChild(svgEl("path", { d: "M 0 1.5 L 8.5 5 L 0 8.5 z", fill }));
			return m;
		};
		defs.append(mkArrow("orbit-arrow-blue", "#60a5fa", 6), mkArrow("orbit-arrow-dim", "rgba(161,161,170,0.42)", 5));
		svg.appendChild(defs);

		const world = svgEl("g", { class: "spatial-world" });
		const radar = svgEl("g", { class: "radar-layer" });
		radar.appendChild(svgEl("circle", { cx: 0, cy: 0, r: 98, fill: "url(#coord-glow)" }));
		this.innerRingEl = svgEl("ellipse", { cx: 0, cy: 0, rx: 0, ry: 0, fill: "none", stroke: "rgba(52, 211, 153, 0.11)", "stroke-width": 1, "stroke-dasharray": "4 6", class: "hidden" });
		this.outerRingEl = svgEl("ellipse", { cx: 0, cy: 0, rx: 0, ry: 0, fill: "none", stroke: "rgba(255,255,255,0.045)", "stroke-width": 1, "stroke-dasharray": "2 8", class: "hidden" });
		this.innerRingLbl = svgEl("text", { x: 0, y: 0, "text-anchor": "middle", fill: "rgba(52, 211, 153, 0.38)", "font-size": 9, "font-weight": 600, "letter-spacing": "0.14em", "font-family": "var(--mono)", class: "hidden" });
		this.innerRingLbl.textContent = "ACTIVE";
		this.outerRingLbl = svgEl("text", { x: 0, y: 0, "text-anchor": "middle", fill: "rgba(255, 255, 255, 0.22)", "font-size": 9, "font-weight": 600, "letter-spacing": "0.14em", "font-family": "var(--mono)", class: "hidden" });
		this.outerRingLbl.textContent = "COMPLETED";
		radar.append(this.innerRingEl, this.outerRingEl, this.innerRingLbl, this.outerRingLbl);

		const tetherLayer = svgEl("g", { class: "tether-layer" });
		const commLayer = svgEl("g", { class: "comm-layer" });
		const nodeLayer = svgEl("g", { class: "node-layer" });

		// Persistent Coordinator hex core
		const coordHexR = 54;
		const coordG = svgEl("g", { class: "orbit-coord-node" });
		coordG.appendChild(svgEl("path", { d: hexPath(0, 0, coordHexR + 7), fill: "none", stroke: "rgba(251, 191, 36, 0.15)", "stroke-width": 1 }));
		const coordFill = svgEl("path", { d: hexPath(0, 0, coordHexR), fill: "#131317", stroke: "rgba(255,255,255,0.16)", "stroke-width": 1.6 });
		const coordProg = svgEl("path", { d: hexPath(0, 0, coordHexR), fill: "none", stroke: "#4ade80", "stroke-width": 2.4, "stroke-linecap": "round", "stroke-dasharray": `0 ${coordHexR * 6}` });
		coordG.append(coordFill, coordProg);
		embedPixelSpriteInSvg(coordG, "coordinator", -15, -24, 30);
		const cLbl = svgEl("text", { x: 0, y: 20, "text-anchor": "middle", fill: "#f4f4f5", "font-size": 11, "font-weight": 700 });
		cLbl.textContent = "Coordinator";
		const cSub = svgEl("text", { x: 0, y: 33, "text-anchor": "middle", fill: "#71717a", "font-size": 9.5, "font-family": "var(--mono)" });
		coordG.append(cLbl, cSub);
		nodeLayer.appendChild(coordG);

		world.append(radar, tetherLayer, commLayer, nodeLayer);
		svg.appendChild(world);
		stage.appendChild(svg);
		this.mountEl.appendChild(stage);

		this.orbitStage = stage;
		this.orbitSvg = svg;
		this.worldG = world;
		this.radarLayer = radar;
		this.tetherLayer = tetherLayer;
		this.commLayer = commLayer;
		this.nodeLayer = nodeLayer;
		this.coordNode = { g: coordG, fill: coordFill, prog: coordProg, sub: cSub, perim: coordHexR * 6 };

		// Pan & Cursor-Centered Zoom (attached ONCE for lifetime of studio!)
		let pan = null;
		stage.addEventListener("pointerdown", (ev) => {
			if (ev.button !== 0) return;
			if (ev.target.closest?.(".worker-pod")) return;
			stage.setPointerCapture?.(ev.pointerId);
			stage.classList.add("panning");
			pan = { x: ev.clientX, y: ev.clientY, tx: this.vp.tx, ty: this.vp.ty };
		});
		stage.addEventListener("pointermove", (ev) => {
			if (!pan) return;
			this.vp.tx = pan.tx + (ev.clientX - pan.x);
			this.vp.ty = pan.ty + (ev.clientY - pan.y);
			this._applyTransform();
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
				const nextScale = Math.max(0.4, Math.min(2.4, this.vp.scale * factor));
				const ratio = nextScale / this.vp.scale;
				this.vp.tx = mx - (mx - this.vp.tx) * ratio;
				this.vp.ty = my - (my - this.vp.ty) * ratio;
				this.vp.scale = nextScale;
				this._applyTransform();
			},
			{ passive: false },
		);
	}

	_initAltDom() {
		const stage = document.createElement("div");
		stage.className = "spatial-stage hidden";
		const inner = document.createElement("div");
		inner.className = "spatial-embedded-wrap";
		stage.appendChild(inner);
		this.mountEl.appendChild(stage);
		this.altStage = stage;
		this.altInner = inner;

		let pan = null;
		stage.addEventListener("pointerdown", (ev) => {
			if (ev.button !== 0) return;
			if (ev.target.closest?.(".graph-node-hit")) return;
			stage.setPointerCapture?.(ev.pointerId);
			stage.classList.add("panning");
			pan = { x: ev.clientX, y: ev.clientY, tx: this.altVp.tx, ty: this.altVp.ty };
		});
		stage.addEventListener("pointermove", (ev) => {
			if (!pan) return;
			this.altVp.tx = pan.tx + (ev.clientX - pan.x);
			this.altVp.ty = pan.ty + (ev.clientY - pan.y);
			this._applyAltTransform();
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
				this.altVp.scale = Math.max(0.5, Math.min(2.2, this.altVp.scale * factor));
				this._applyAltTransform();
			},
			{ passive: false },
		);
	}

	_attachResizeObserver() {
		const updateSize = (w, h) => {
			const nw = Math.round(w);
			const nh = Math.round(h);
			if (nw < 80 || nh < 80) return;
			const prevW = this.vw;
			const prevH = this.vh;
			this.vw = nw;
			this.vh = nh;
			setAttrIfDiff(this.orbitSvg, "viewBox", `0 0 ${nw} ${nh}`);

			if (this.vp.fitted && prevW > 0 && prevH > 0) {
				// Preserve exact world center when user resizes pane — NEVER jump or wipe pan/zoom!
				this.vp.tx += (nw - prevW) / 2;
				this.vp.ty += (nh - prevH) / 2;
				this._applyTransform();
			} else if (!this.vp.fitted) {
				this.fitToContent();
			}
		};

		if (typeof ResizeObserver !== "undefined") {
			this.ro = new ResizeObserver((entries) => {
				for (const e of entries) {
					updateSize(e.contentRect.width, e.contentRect.height);
				}
			});
			this.ro.observe(this.mountEl);
		}
		const r = this.mountEl.getBoundingClientRect();
		if (r.width >= 80 && r.height >= 80) updateSize(r.width, r.height);
	}

	_applyTransform() {
		setAttrIfDiff(
			this.worldG,
			"transform",
			`translate(${this.vp.tx.toFixed(1)},${this.vp.ty.toFixed(1)}) scale(${this.vp.scale.toFixed(3)})`,
		);
		this.callbacks.onZoomChange?.(this.getScale());
	}

	_applyAltTransform() {
		this.altInner.style.transform = `translate(${this.altVp.tx}px, ${this.altVp.ty}px) scale(${this.altVp.scale})`;
		this.callbacks.onZoomChange?.(this.getScale());
	}

	getScale() {
		return this.layout === "orbit" ? this.vp.scale : this.altVp.scale;
	}

	getActiveSvg() {
		return this.layout === "orbit" ? this.orbitSvg : this.altSvg;
	}

	zoomBy(factor) {
		if (this.layout === "orbit") {
			const cx = (this.vw || 800) / 2;
			const cy = (this.vh || 500) / 2;
			const nextScale = Math.max(0.4, Math.min(2.4, this.vp.scale * factor));
			const ratio = nextScale / this.vp.scale;
			this.vp.tx = cx - (cx - this.vp.tx) * ratio;
			this.vp.ty = cy - (cy - this.vp.ty) * ratio;
			this.vp.scale = nextScale;
			this._applyTransform();
		} else {
			this.altVp.scale = Math.max(0.5, Math.min(2.2, this.altVp.scale * factor));
			this._applyAltTransform();
		}
	}

	fitToContent() {
		if (this.layout !== "orbit") {
			this.altVp = { tx: 0, ty: 0, scale: 1 };
			this._applyAltTransform();
			return;
		}
		if (this.vw < 80 || this.vh < 80) {
			const r = this.mountEl.getBoundingClientRect();
			if (r.width >= 80 && r.height >= 80) {
				this.vw = Math.round(r.width);
				this.vh = Math.round(r.height);
				setAttrIfDiff(this.orbitSvg, "viewBox", `0 0 ${this.vw} ${this.vh}`);
			} else {
				return; // ResizeObserver will fit immediately once pane finishes mounting!
			}
		}

		let minX = -70;
		let maxX = 70;
		let minY = -70;
		let maxY = 70;
		for (const p of this.pods.values()) {
			const px = p.targetX ?? p.x;
			const py = p.targetY ?? p.y;
			minX = Math.min(minX, px - POD_W / 2 - 16);
			maxX = Math.max(maxX, px + POD_W / 2 + 16);
			minY = Math.min(minY, py - POD_H / 2 - 16);
			maxY = Math.max(maxY, py + POD_H / 2 + 16);
		}
		const contentW = Math.max(240, maxX - minX);
		const contentH = Math.max(200, maxY - minY);
		const padTop = 58;
		const padBottom = 82;
		const padSide = 32;
		const availW = Math.max(180, this.vw - padSide * 2);
		const availH = Math.max(160, this.vh - padTop - padBottom);
		const fitScale = Math.min(1.06, Math.max(0.44, Math.min(availW / contentW, availH / contentH)));
		const cx = (minX + maxX) / 2;
		const cy = (minY + maxY) / 2;
		this.vp.scale = fitScale;
		this.vp.tx = this.vw / 2 - cx * fitScale;
		this.vp.ty = padTop + availH / 2 - cy * fitScale;
		this.vp.fitted = true;
		this.vp.fittedCount = this.pods.size;
		this._applyTransform();
	}

	_startGlideAnimation() {
		if (this.animRaf) cancelAnimationFrame(this.animRaf);
		const DURATION = 420;
		this.animStart = performance.now();
		const tick = (now) => {
			const t = Math.min(1, (now - this.animStart) / DURATION);
			// Cubic ease-out for calm physical deceleration
			const ease = 1 - Math.pow(1 - t, 3);
			for (const entry of this.pods.values()) {
				entry.x = entry.fromX + (entry.targetX - entry.fromX) * ease;
				entry.y = entry.fromY + (entry.targetY - entry.fromY) * ease;
				this._applyPodPosition(entry);
			}
			this._updateAllEdgeGeometry();
			if (t < 1) {
				this.animRaf = requestAnimationFrame(tick);
			} else {
				this.animRaf = 0;
			}
		};
		this.animRaf = requestAnimationFrame(tick);
	}

	_applyPodPosition(entry) {
		setAttrIfDiff(
			entry.g,
			"transform",
			`translate(${(entry.x - POD_W / 2).toFixed(1)},${(entry.y - POD_H / 2).toFixed(1)})`,
		);
	}

	_getNodePoint(lowId) {
		if (lowId === "coordinator") return { x: 0, y: 0 };
		const p = this.pods.get(lowId);
		return p ? { x: p.x, y: p.y } : null;
	}

	_updateEdgesForPod(lowId) {
		const p = this.pods.get(lowId);
		if (!p) return;
		const tether = this.tethers.get(lowId);
		if (tether) {
			setAttrIfDiff(tether, "x2", p.x.toFixed(1));
			setAttrIfDiff(tether, "y2", p.y.toFixed(1));
		}
		for (const arc of this.commArcs.values()) {
			if (arc.from !== lowId && arc.to !== lowId) continue;
			const pA = this._getNodePoint(arc.from);
			const pB = this._getNodePoint(arc.to);
			if (!pA || !pB) continue;
			const dStr = computeBezierArc(pA, pB, arc.from, arc.to);
			setAttrIfDiff(arc.path, "d", dStr);
			if (arc.anim) setAttrIfDiff(arc.anim, "path", dStr);
		}
	}

	_updateAllEdgeGeometry() {
		for (const [lowId, p] of this.pods.entries()) {
			const tether = this.tethers.get(lowId);
			if (tether) {
				setAttrIfDiff(tether, "x2", p.x.toFixed(1));
				setAttrIfDiff(tether, "y2", p.y.toFixed(1));
			}
		}
		for (const arc of this.commArcs.values()) {
			const pA = this._getNodePoint(arc.from);
			const pB = this._getNodePoint(arc.to);
			if (!pA || !pB) continue;
			const dStr = computeBezierArc(pA, pB, arc.from, arc.to);
			setAttrIfDiff(arc.path, "d", dStr);
			if (arc.anim) setAttrIfDiff(arc.anim, "path", dStr);
		}
	}

	_applyHoverHighlight() {
		const low = this.hoveredId;
		for (const [k, line] of this.tethers.entries()) {
			line.style.opacity = !low ? "" : (k === low ? "1" : "0.16");
		}
		for (const arc of this.commArcs.values()) {
			arc.path.style.opacity = !low ? "" : (arc.from === low || arc.to === low ? "1" : "0.16");
		}
	}

	_createPod(a) {
		const lowId = a.agent_id.toLowerCase();
		const pal = getAgentPalette(a.agent_id);
		const g = svgEl("g", { class: "worker-pod", "data-agent-id": a.agent_id });

		const pulse = svgEl("rect", {
			x: -5, y: -5, width: POD_W + 10, height: POD_H + 10, rx: 16,
			fill: "none", stroke: "rgba(52, 211, 153, 0.36)", "stroke-width": 1.4,
			class: "pod-pulse-ring hidden",
		});
		const bg = svgEl("rect", { x: 0, y: 0, width: POD_W, height: POD_H, rx: 12, fill: "#121216", stroke: "rgba(255,255,255,0.09)", "stroke-width": 1.1 });
		const topRail = svgEl("rect", { x: 12, y: 0.6, width: POD_W - 24, height: 1.5, rx: 1, fill: pal.body, opacity: "0.35" });
		const avWell = svgEl("rect", { x: 10, y: 12, width: 34, height: 34, rx: 9, fill: pal.bg, stroke: "rgba(255,255,255,0.08)", "stroke-width": 1 });

		g.append(pulse, bg, topRail, avWell);
		embedPixelSpriteInSvg(g, a.agent_id, 15, 17, 24);

		const stDot = svgEl("circle", { cx: 41, cy: 43, r: 4.5, fill: "#52525b", stroke: "#121216", "stroke-width": 2 });
		const nameEl = svgEl("text", { x: 54, y: 25, fill: "#f4f4f5", "font-size": 12.5, "font-weight": 700 });
		const nameStr = a.agent_id.length > 15 ? `${a.agent_id.slice(0, 14)}…` : a.agent_id;
		nameEl.textContent = nameStr;

		const statEl = svgEl("text", { x: 54, y: 41, fill: "#8b8b96", "font-size": 10.5, "font-family": "var(--mono)" });

		// Equalizer group (toggled via class, never recreated!)
		const eq = svgEl("g", { transform: `translate(${POD_W - 24}, 14)`, class: "pod-eq hidden" });
		eq.append(
			svgEl("rect", { x: 0, y: 4, width: 2.5, height: 10, rx: 1, fill: "#34d399", class: "eq-b1" }),
			svgEl("rect", { x: 5, y: 1, width: 2.5, height: 13, rx: 1, fill: "#34d399", class: "eq-b2" }),
			svgEl("rect", { x: 10, y: 6, width: 2.5, height: 8, rx: 1, fill: "#34d399", class: "eq-b3" }),
		);

		// Done check seal (toggled via class, never recreated!)
		const doneSeal = svgEl("g", { class: "hidden" });
		doneSeal.append(
			svgEl("circle", { cx: POD_W - 16, cy: 19, r: 6.5, fill: "rgba(74, 222, 128, 0.14)", stroke: "rgba(74, 222, 128, 0.42)", "stroke-width": 1 }),
			svgEl("path", { d: `M ${POD_W - 19} 19 L ${POD_W - 17} 21.2 L ${POD_W - 13} 16.8`, fill: "none", stroke: "#4ade80", "stroke-width": 1.5, "stroke-linecap": "round", "stroke-linejoin": "round" }),
		);

		const footLeft = svgEl("text", { x: 12, y: POD_H - 11, fill: "#686873", "font-size": 9.5, "font-family": "var(--mono)" });
		const footRight = svgEl("text", { x: POD_W - 12, y: POD_H - 11, "text-anchor": "end", fill: "#686873", "font-size": 9.5, "font-family": "var(--mono)" });
		const energyBar = svgEl("rect", { x: 12, y: POD_H - 3.5, width: POD_W - 24, height: 2, rx: 1, fill: "#52525b", opacity: "0.45" });

		g.append(stDot, nameEl, statEl, eq, doneSeal, footLeft, footRight, energyBar);

		const entry = {
			lowId,
			agent: a,
			g,
			fromX: 0,
			fromY: 0,
			targetX: 0,
			targetY: 0,
			x: 0,
			y: 0,
			isNew: true,
			els: { pulse, bg, topRail, stDot, nameEl, statEl, eq, doneSeal, footLeft, footRight, energyBar },
		};

		// Clean instant click-to-inspect (zero manual dragging!)
		g.addEventListener("click", (ev) => {
			ev.stopPropagation();
			this.callbacks.onSelectAgent?.(entry.agent.agent_id);
		});
		g.addEventListener("pointerenter", (ev) => {
			this.hoveredId = lowId;
			this._applyHoverHighlight();
			this.callbacks.onHoverAgent?.(entry.agent, { x: ev.clientX, y: ev.clientY });
		});
		g.addEventListener("pointermove", (ev) => {
			this.callbacks.onHoverAgent?.(entry.agent, { x: ev.clientX, y: ev.clientY });
		});
		g.addEventListener("pointerleave", () => {
			if (this.hoveredId === lowId) {
				this.hoveredId = null;
				this._applyHoverHighlight();
			}
			this.callbacks.onHoverAgent?.(null, null);
		});

		this.nodeLayer.appendChild(g);
		return entry;
	}

	_updatePodVisuals(entry, a, isSel, hasActivePeers) {
		entry.agent = a;
		const isRun = a.status === "running";
		const isIdle = a.status === "idle";
		const isDone = a.status === "done";
		const isRetired = !isRun && !isIdle;
		const stColor = statusStroke(a.status);
		const e = entry.els;

		entry.g.classList.toggle("is-running", isRun);
		entry.g.classList.toggle("is-retired", isRetired);
		entry.g.classList.toggle("is-selected", isSel);

		e.pulse.classList.toggle("hidden", !isRun);
		e.eq.classList.toggle("hidden", !isRun);
		e.doneSeal.classList.toggle("hidden", !isDone);
		e.stDot.classList.toggle("hidden", isDone);

		setAttrIfDiff(e.bg, "fill", isRun ? "#131816" : (isSel ? "#181820" : "#121216"));
		setAttrIfDiff(e.bg, "stroke", isSel ? "#60a5fa" : (isRun ? "rgba(52,211,153,0.48)" : "rgba(255,255,255,0.09)"));
		setAttrIfDiff(e.bg, "stroke-width", isSel ? 1.8 : 1.1);
		setAttrIfDiff(e.topRail, "opacity", isRun || isIdle ? "0.8" : "0.24");
		setAttrIfDiff(e.stDot, "fill", stColor);
		setAttrIfDiff(e.nameEl, "fill", isRun || isIdle ? "#f4f4f5" : "#a1a1aa");

		const sl = shortStatusLabel(a);
		setTextIfDiff(e.statEl, sl.length > 20 ? `${sl.slice(0, 19)}…` : sl);
		setAttrIfDiff(e.statEl, "fill", statusTextColor(a.status));

		const filesN = Array.isArray(a.allow_write) ? a.allow_write.length : 0;
		const rawFoot = filesN > 0 ? `${filesN}f · ${shortModel(a.model)}` : shortModel(a.model);
		setTextIfDiff(e.footLeft, rawFoot.length > 20 ? `${rawFoot.slice(0, 19)}…` : rawFoot);
		setTextIfDiff(e.footRight, fmtDur(a.elapsed_ms));

		setAttrIfDiff(e.energyBar, "fill", stColor);
		setAttrIfDiff(e.energyBar, "opacity", isRun ? "0.78" : (isDone ? "0.42" : "0.52"));
		e.energyBar.classList.toggle("pod-energy-bar", isRun);
	}

	sync(opts) {
		this.lastData = opts;
		const {
			agents,
			boardParticipants,
			activeStep,
			stepsUpToCursor,
			layout,
			hideInactive,
			expandAll,
			replayMode,
			selectedId,
		} = opts;

		const prevLayout = this.layout;
		this.layout = layout || "orbit";

		this.orbitStage.classList.toggle("hidden", this.layout !== "orbit");
		this.altStage.classList.toggle("hidden", this.layout === "orbit");

		if (this.layout !== "orbit") {
			const altKey = JSON.stringify({
				layout: this.layout,
				hideInactive,
				expandAll,
				stepId: activeStep?.id || "",
				stepCount: (stepsUpToCursor || []).length,
				roster: agents.map((a) => [a.agent_id, a.status, a.thread || a.board_id || a.role]),
			});
			if (altKey !== this.lastAltKey || prevLayout !== this.layout) {
				this.lastAltKey = altKey;
				const doneIds = new Set(agents.filter((a) => a.status === "done").map((a) => a.agent_id.toLowerCase()));
				if (this.layout === "hive") {
					const groupMap = new Map();
					for (const a of agents) {
						const k = a.thread || a.board_id || a.role || "Swarm";
						if (!groupMap.has(k)) groupMap.set(k, { name: k, members: [] });
						groupMap.get(k).members.push(a.agent_id);
					}
					this.altSvg = renderHiveSvg(this.altInner, {
						threads: Array.from(groupMap.values()),
						activeStep,
						doneIds,
						totalTasks: agents.length,
						doneTasks: doneIds.size,
						onSelectMember: (id) => this.callbacks.onSelectAgent?.(id),
					});
				} else {
					const nodes = [
						{ id: "coordinator", active: true },
						...agents.map((a) => ({ id: a.agent_id, active: a.status === "running" || a.status === "idle" })),
					];
					this.altSvg = renderMentionsSvg(this.altInner, {
						nodes,
						stepsUpToCursor,
						activeStep,
						hideInactive,
						expandAll,
						onSelectMember: (id) => this.callbacks.onSelectAgent?.(id),
					});
				}
				this._applyAltTransform();
			}
			return;
		}

		// ── RETAINED-MODE STATE-DRIVEN AUTO-LAYOUT FOR ORBIT ──
		// Inner orbit = Active (running/idle) + Attention (timeout/error/stalled/auth_error, spotlighted at top!)
		// Outer orbit = Completed (done/stopped/aborted), softly dimmed
		const isAttention = (st) => st === "error" || st === "timeout" || st === "stalled" || st === "auth_error" || st === "verify_failed";
		const activeList = agents.filter((a) => a.status === "running" || a.status === "idle");
		const attentionList = hideInactive ? [] : agents.filter((a) => isAttention(a.status)).slice(0, 3);
		const innerOrbitList = [...attentionList, ...activeList];

		const completedPool = agents.filter((a) => a.status !== "running" && a.status !== "idle" && !isAttention(a.status));
		const boardSet = boardParticipants || new Set();
		completedPool.sort((a, b) => {
			const ab = boardSet.has(a.agent_id.toLowerCase()) ? 1 : 0;
			const bb = boardSet.has(b.agent_id.toLowerCase()) ? 1 : 0;
			if (ab !== bb) return bb - ab;
			return (Date.parse(b.updated_at || "") || 0) - (Date.parse(a.updated_at || "") || 0);
		});
		const outerOrbitList = hideInactive ? [] : completedPool.slice(0, innerOrbitList.length > 0 ? 8 : 10);
		const visibleWorkers = [...innerOrbitList, ...outerOrbitList];
		const visibleSet = new Set(visibleWorkers.map((a) => a.agent_id.toLowerCase()));

		// Collision-free polar radii
		const minRadiusForCount = (n, baseMin) => {
			if (n <= 1) return baseMin;
			return Math.max(baseMin, Math.ceil((n * (POD_W * 0.96 + 34)) / (2 * Math.PI)));
		};
		const innerR = innerOrbitList.length > 0 ? minRadiusForCount(innerOrbitList.length, 188) : 0;
		const outerR = outerOrbitList.length > 0
			? Math.max(innerOrbitList.length > 0 ? innerR + 156 : 196, minRadiusForCount(outerOrbitList.length, 224))
			: 0;

		// Update radar rings & etched semantic labels strictly in place
		this.innerRingEl.classList.toggle("hidden", innerR <= 0);
		this.innerRingLbl.classList.toggle("hidden", innerR <= 0);
		if (innerR > 0) {
			const rx = (innerR * 1.24).toFixed(1);
			const ry = (innerR * 0.86).toFixed(1);
			setAttrIfDiff(this.innerRingEl, "rx", rx);
			setAttrIfDiff(this.innerRingEl, "ry", ry);
			setAttrIfDiff(this.innerRingLbl, "y", (Number(ry) + 14).toFixed(1));
			setTextIfDiff(this.innerRingLbl, activeList.length > 0 ? "ACTIVE" : "NEEDS ATTENTION");
		}
		this.outerRingEl.classList.toggle("hidden", outerR <= 0);
		this.outerRingLbl.classList.toggle("hidden", outerR <= 0);
		if (outerR > 0) {
			const rx = (outerR * 1.24).toFixed(1);
			const ry = (outerR * 0.86).toFixed(1);
			setAttrIfDiff(this.outerRingEl, "rx", rx);
			setAttrIfDiff(this.outerRingEl, "ry", ry);
			setAttrIfDiff(this.outerRingLbl, "y", (Number(ry) + 15).toFixed(1));
		}

		// Update Coordinator hex core in place
		const totalTasks = agents.length;
		const doneTasks = agents.filter((a) => a.status === "done").length;
		const isSwarmActive = activeList.length > 0;
		setAttrIfDiff(this.coordNode.fill, "stroke", isSwarmActive ? "rgba(251, 191, 36, 0.58)" : "rgba(255,255,255,0.16)");
		setAttrIfDiff(this.coordNode.prog, "stroke", isSwarmActive ? "#4ade80" : "rgba(161, 161, 170, 0.35)");
		const frac = totalTasks > 0 ? Math.min(1, doneTasks / totalTasks) : 0;
		setAttrIfDiff(this.coordNode.prog, "stroke-dasharray", `${(this.coordNode.perim * frac).toFixed(1)} ${this.coordNode.perim.toFixed(1)}`);
		setTextIfDiff(
			this.coordNode.sub,
			isSwarmActive
				? `${activeList.length} live · ${doneTasks}/${totalTasks}`
				: (totalTasks > 0 ? `Idle · ${doneTasks}/${totalTasks}` : "Idle"),
		);

		// Compute target semantic polar positions for visible workers
		const targetPos = new Map();
		const placeRing = (list, radius, phase) => {
			const n = list.length;
			for (let i = 0; i < n; i++) {
				const a = list[i];
				const ang = -Math.PI / 2 + phase + (2 * Math.PI * i) / n;
				targetPos.set(a.agent_id.toLowerCase(), {
					x: Math.cos(ang) * radius * 1.24,
					y: Math.sin(ang) * radius * 0.86,
				});
			}
		};
		if (innerOrbitList.length > 0) {
			const phase = attentionList.length > 0 ? 0 : (innerOrbitList.length === 4 ? Math.PI / 4 : 0);
			placeRing(innerOrbitList, innerR, phase);
			placeRing(outerOrbitList, outerR, Math.PI / Math.max(4, outerOrbitList.length));
		} else {
			placeRing(outerOrbitList, outerR, 0);
		}

		// 1. Remove pods & tethers that left the visible set
		for (const [lowId, entry] of this.pods.entries()) {
			if (!visibleSet.has(lowId)) {
				entry.g.remove();
				this.pods.delete(lowId);
				const t = this.tethers.get(lowId);
				if (t) {
					t.remove();
					this.tethers.delete(lowId);
				}
			}
		}

		// 2. Upsert pods & tethers — smoothly glide any pod whose semantic target moved!
		const hadPodsBefore = this.pods.size > 0;
		let needsGlide = false;
		for (const a of visibleWorkers) {
			const lowId = a.agent_id.toLowerCase();
			let entry = this.pods.get(lowId);
			if (!entry) {
				entry = this._createPod(a);
				this.pods.set(lowId, entry);
			}

			const tp = targetPos.get(lowId) || { x: 0, y: 0 };
			if (entry.isNew) {
				entry.isNew = false;
				// First-boot roster appears immediately in place; later newly spawned workers glide out from Coordinator!
				entry.fromX = hadPodsBefore ? 0 : tp.x;
				entry.fromY = hadPodsBefore ? 0 : tp.y;
				entry.x = entry.fromX;
				entry.y = entry.fromY;
				entry.targetX = tp.x;
				entry.targetY = tp.y;
				this._applyPodPosition(entry);
				if (hadPodsBefore) needsGlide = true;
			} else if (Math.hypot(tp.x - entry.targetX, tp.y - entry.targetY) > 1) {
				entry.fromX = entry.x;
				entry.fromY = entry.y;
				entry.targetX = tp.x;
				entry.targetY = tp.y;
				needsGlide = true;
			}

			const isSel = Boolean(selectedId && selectedId.toLowerCase() === lowId);
			this._updatePodVisuals(entry, a, isSel, innerOrbitList.length > 0 && !isAttention(a.status));

			// Upsert radial tether
			let tether = this.tethers.get(lowId);
			if (!tether) {
				tether = svgEl("line", { x1: 0, y1: 0, class: "spatial-edge", "data-edge-node": lowId });
				this.tetherLayer.appendChild(tether);
				this.tethers.set(lowId, tether);
			}
			const isRun = a.status === "running";
			const isAttn = isAttention(a.status);
			setAttrIfDiff(tether, "x2", entry.x.toFixed(1));
			setAttrIfDiff(tether, "y2", entry.y.toFixed(1));
			setAttrIfDiff(tether, "stroke", isRun ? "rgba(52, 211, 153, 0.26)" : (isAttn ? "rgba(251, 191, 36, 0.34)" : "rgba(255,255,255,0.05)"));
			setAttrIfDiff(tether, "stroke-width", isRun || isAttn ? 1.4 : 1);
			setAttrIfDiff(tether, "stroke-dasharray", isRun || isAttn ? null : "3 6");
		}

		// 3. Upsert curved @mention communication arcs strictly by delta!
		const edgeCounts = new Map();
		for (const st of stepsUpToCursor || []) {
			const from = String(st.sender || "coordinator").toLowerCase();
			for (const m of st.mentions || []) {
				const ml = String(m).toLowerCase();
				if (ml === "all") {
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
					const k = `${from}->${ml}`;
					const cur = edgeCounts.get(k) || { from, to: ml, count: 0, viaAll: false };
					cur.count += 1;
					cur.viaAll = false;
					edgeCounts.set(k, cur);
				}
			}
		}

		const activeKeys = new Set();
		// Animate glowing packets ONLY during explicit Time-Travel Replay or genuinely fresh (<20s) live traffic!
		const stepAgeMs = activeStep && activeStep.ts ? Math.max(0, Date.now() - (Date.parse(activeStep.ts) || 0)) : Infinity;
		const shouldAnimateStep = Boolean(activeStep && (replayMode || (activeList.length > 0 && stepAgeMs < 20_000)));
		if (shouldAnimateStep) {
			const from = String(activeStep.sender || "coordinator").toLowerCase();
			for (const m of activeStep.mentions || []) {
				const ml = String(m).toLowerCase();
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

		// Remove stale arcs
		for (const [k, arc] of this.commArcs.entries()) {
			if (!edgeCounts.has(k) || !this._getNodePoint(arc.from) || !this._getNodePoint(arc.to)) {
				arc.path.remove();
				arc.packet?.remove();
				this.commArcs.delete(k);
			}
		}

		// Add or delta-update arcs
		for (const [k, e] of edgeCounts.entries()) {
			const pA = this._getNodePoint(e.from);
			const pB = this._getNodePoint(e.to);
			if (!pA || !pB) continue;
			const isHi = activeKeys.has(k);
			const dStr = computeBezierArc(pA, pB, e.from, e.to);

			let arc = this.commArcs.get(k);
			if (!arc) {
				const path = svgEl("path", { fill: "none", class: "spatial-edge", "data-edge-from": e.from, "data-edge-to": e.to });
				this.commLayer.appendChild(path);
				arc = { path, packet: null, anim: null, from: e.from, to: e.to };
				this.commArcs.set(k, arc);
			}
			setAttrIfDiff(arc.path, "d", dStr);
			setAttrIfDiff(arc.path, "stroke", isHi ? "#60a5fa" : "rgba(148, 163, 184, 0.16)");
			setAttrIfDiff(arc.path, "stroke-width", isHi ? 2.2 : Math.min(2.0, 0.9 + e.count * 0.25));
			setAttrIfDiff(arc.path, "stroke-dasharray", e.viaAll ? "4 4" : null);
			setAttrIfDiff(arc.path, "marker-end", isHi ? "url(#orbit-arrow-blue)" : "url(#orbit-arrow-dim)");

			if (isHi && !arc.packet) {
				const pulse = svgEl("circle", { r: 3.5, fill: "#93c5fd" });
				const anim = svgEl("animateMotion", { dur: "1.6s", repeatCount: "indefinite", path: dStr });
				pulse.appendChild(anim);
				this.commLayer.appendChild(pulse);
				arc.packet = pulse;
				arc.anim = anim;
			} else if (isHi && arc.anim) {
				setAttrIfDiff(arc.anim, "path", dStr);
			} else if (!isHi && arc.packet) {
				arc.packet.remove();
				arc.packet = null;
				arc.anim = null;
			}
		}

		// Trigger smooth 420ms cubic-out glide if any worker changed state ring or joined!
		if (needsGlide) this._startGlideAnimation();

		// Fit on initial mount (including 0-pod idle Coordinator) and once when transitioning 0 -> N pods
		if (!this.vp.fitted || (this.vp.fittedCount === 0 && this.pods.size > 0)) {
			this.fitToContent();
		}
	}
}

// ── 2. PERFETTO-INSPIRED LIVE SWIMLANE & CONCURRENCY TIMELINE ────────────────

export function renderTimelineView(mountEl, opts) {
	const { allRuns, boardEntries, timeRange = "wave", zoom = 1, onSelectAgent, onHoverAgent } = opts;

	// Preserve scroll position cleanly across live updates!
	const prevTrackWrap = mountEl.querySelector(".tl-track-wrap");
	const savedScrollLeft = prevTrackWrap ? prevTrackWrap.scrollLeft : 0;
	const savedScrollTop = mountEl.scrollTop;

	mountEl.textContent = "";

	const now = Date.now();
	const rawSpans = [];
	for (const a of allRuns || []) {
		const startMs = a.started_at ? Date.parse(a.started_at) : (a.updated_at ? Date.parse(a.updated_at) - (a.elapsed_ms || 30_000) : now - 60_000);
		const endMs = a.ended_at ? Date.parse(a.ended_at) : (a.status === "running" || a.status === "idle" ? now : startMs + Math.max(2000, a.elapsed_ms || 5000));
		if (Number.isNaN(startMs) || Number.isNaN(endMs)) continue;
		rawSpans.push({ agent: a, id: a.agent_id, startMs, endMs: Math.max(startMs + 1000, endMs) });
	}

	if (rawSpans.length === 0) {
		const empty = document.createElement("div");
		empty.className = "empty-lens";
		empty.textContent = "No worker execution spans yet — spawn a Pi wave to watch live parallel swimlanes.";
		mountEl.appendChild(empty);
		return;
	}

	const globalMax = Math.max(...rawSpans.map((s) => s.endMs));
	const cutoffMs = timeRange === "wave" ? globalMax - 20 * 60_000 : (timeRange === "1h" ? globalMax - 60 * 60_000 : 0);
	const spans = cutoffMs > 0 ? rawSpans.filter((s) => s.endMs >= cutoffMs) : rawSpans;
	const effectiveSpans = spans.length > 0 ? spans : rawSpans;

	const laneMap = new Map();
	for (const sp of effectiveSpans) {
		if (!laneMap.has(sp.id)) laneMap.set(sp.id, { id: sp.id, latest: sp.agent, spans: [], maxEnd: 0, totalCost: 0, totalMs: 0 });
		const ln = laneMap.get(sp.id);
		ln.spans.push(sp);
		ln.maxEnd = Math.max(ln.maxEnd, sp.endMs);
		ln.totalCost += Number(sp.agent.cost_usd) || 0;
		ln.totalMs += Math.max(0, sp.endMs - sp.startMs);
		if (sp.endMs >= ln.maxEnd) ln.latest = sp.agent;
	}
	const lanes = Array.from(laneMap.values())
		.sort((a, b) => {
			const aRun = a.latest.status === "running" || a.latest.status === "idle" ? 1 : 0;
			const bRun = b.latest.status === "running" || b.latest.status === "idle" ? 1 : 0;
			if (aRun !== bRun) return bRun - aRun;
			return b.maxEnd - a.maxEnd;
		})
		.slice(0, 20);

	let minTs = Infinity;
	let maxTs = -Infinity;
	let hasLive = false;
	for (const ln of lanes) {
		for (const sp of ln.spans) {
			if (sp.startMs < minTs) minTs = sp.startMs;
			if (sp.endMs > maxTs) maxTs = sp.endMs;
			if (sp.agent.status === "running" || sp.agent.status === "idle") hasLive = true;
		}
	}
	if (hasLive && now > maxTs) maxTs = now;
	const padMs = Math.max(5_000, (maxTs - minTs) * 0.04);
	const winStart = minTs - padMs;
	const winEnd = maxTs + padMs;
	const winSpan = Math.max(10_000, winEnd - winStart);

	const wrap = document.createElement("div");
	wrap.className = "tl-shell";
	mountEl.appendChild(wrap);

	const GUTTER = 198;
	const baseW = Math.max(520, Math.round((mountEl.getBoundingClientRect().width || 920) - GUTTER - 6));
	const CHART_W = Math.round(baseW * Math.max(1, zoom));
	const toX = (ms) => ((ms - winStart) / winSpan) * CHART_W;

	const topStrip = document.createElement("div");
	topStrip.className = "tl-top-strip";
	const topMeta = document.createElement("div");
	topMeta.className = "tl-gutter tl-top-meta";

	const buckets = 96;
	const conc = [];
	const cumCost = [];
	let peakConc = 1;
	let maxCost = 0.001;
	for (let i = 0; i <= buckets; i++) {
		const t = winStart + (winSpan * i) / buckets;
		let c = 0;
		let costSoFar = 0;
		for (const sp of effectiveSpans) {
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

	const sparkScroll = document.createElement("div");
	sparkScroll.className = "tl-spark-scroll";
	const sparkH = 70;
	const sparkSvg = svgEl("svg", { width: CHART_W, height: sparkH, class: "tl-spark-svg" });
	const sDefs = svgEl("defs");
	const areaGrad = svgEl("linearGradient", { id: "conc-grad", x1: "0", y1: "0", x2: "0", y2: "1" });
	areaGrad.append(
		svgEl("stop", { offset: "0%", "stop-color": "#34d399", "stop-opacity": "0.34" }),
		svgEl("stop", { offset: "100%", "stop-color": "#34d399", "stop-opacity": "0.02" }),
	);
	sDefs.appendChild(areaGrad);
	sparkSvg.appendChild(sDefs);

	const cPts = conc.map((p, idx) => `${((idx / buckets) * CHART_W).toFixed(1)},${(sparkH - 14 - (p.c / peakConc) * (sparkH - 24)).toFixed(1)}`);
	sparkSvg.appendChild(svgEl("path", { d: `M 0,${sparkH - 14} L ${cPts.join(" L ")} L ${CHART_W},${sparkH - 14} Z`, fill: "url(#conc-grad)" }));
	sparkSvg.appendChild(svgEl("path", { d: `M ${cPts.join(" L ")}`, fill: "none", stroke: "#34d399", "stroke-width": 1.6 }));

	const costPts = cumCost.map((p, idx) => `${((idx / buckets) * CHART_W).toFixed(1)},${(sparkH - 14 - (p.cost / maxCost) * (sparkH - 24)).toFixed(1)}`);
	sparkSvg.appendChild(svgEl("path", { d: `M ${costPts.join(" L ")}`, fill: "none", stroke: "#fbbf24", "stroke-width": 1.3, "stroke-dasharray": "3 3", opacity: "0.85" }));

	const visiblePosts = (boardEntries || []).filter((e) => {
		const t = Date.parse(e.ts);
		return !Number.isNaN(t) && t >= winStart && t <= winEnd;
	});
	for (const post of visiblePosts) {
		const px = toX(Date.parse(post.ts));
		sparkSvg.appendChild(svgEl("rect", { x: (px - 3).toFixed(1), y: 4, width: 6, height: 6, transform: `rotate(45 ${px.toFixed(1)} 7)`, fill: "#60a5fa", opacity: "0.9" }));
	}

	const tickCount = Math.min(12, Math.max(5, Math.round(CHART_W / 140)));
	for (let i = 0; i <= tickCount; i++) {
		const tx = (CHART_W * i) / tickCount;
		const tVal = winStart + (winSpan * i) / tickCount;
		const lbl = svgEl("text", { x: Math.min(CHART_W - 26, Math.max(24, tx)), y: sparkH - 2, "text-anchor": "middle", fill: "#686873", "font-size": 9.5, "font-family": "var(--mono)" });
		lbl.textContent = shortClock(tVal);
		sparkSvg.appendChild(lbl);
	}

	if (hasLive) {
		const nx = toX(now);
		sparkSvg.appendChild(svgEl("line", { x1: nx.toFixed(1), y1: 0, x2: nx.toFixed(1), y2: sparkH - 14, stroke: "#34d399", "stroke-width": 1.2, "stroke-dasharray": "2 2" }));
	}

	const sparkCursor = svgEl("line", { x1: -10, y1: 0, x2: -10, y2: sparkH, stroke: "rgba(96,165,250,0.75)", "stroke-width": 1, class: "tl-cursor" });
	sparkSvg.appendChild(sparkCursor);
	sparkScroll.appendChild(sparkSvg);
	topStrip.appendChild(sparkScroll);
	wrap.appendChild(topStrip);

	const body = document.createElement("div");
	body.className = "tl-body";
	wrap.appendChild(body);

	const ROW_H = 44;
	const lanesH = lanes.length * ROW_H + 8;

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

	const trackWrap = document.createElement("div");
	trackWrap.className = "tl-track-wrap";
	const trackSvg = svgEl("svg", { width: CHART_W, height: lanesH, class: "tl-track-svg" });
	const tDefs = svgEl("defs");
	const stripe = svgEl("pattern", { id: "run-stripes", width: 10, height: 10, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" });
	stripe.appendChild(svgEl("rect", { width: 10, height: 10, fill: "rgba(52,211,153,0.20)" }));
	stripe.appendChild(svgEl("line", { x1: 0, y1: 0, x2: 0, y2: 10, stroke: "rgba(52,211,153,0.40)", "stroke-width": 4 }));
	tDefs.appendChild(stripe);
	trackSvg.appendChild(tDefs);

	for (let i = 0; i <= tickCount; i++) {
		const gx = (CHART_W * i) / tickCount;
		trackSvg.appendChild(svgEl("line", { x1: gx, y1: 0, x2: gx, y2: lanesH, stroke: "rgba(255,255,255,0.04)", "stroke-width": 1 }));
	}

	lanes.forEach((ln, idx) => {
		const y = idx * ROW_H;
		trackSvg.appendChild(svgEl("line", { x1: 0, y1: y + ROW_H, x2: CHART_W, y2: y + ROW_H, stroke: "rgba(255,255,255,0.045)", "stroke-width": 1 }));
		for (const sp of ln.spans) {
			const x1 = Math.max(0, toX(sp.startMs));
			const x2 = Math.min(CHART_W, toX(sp.endMs));
			const bw = Math.max(12, x2 - x1);
			const by = y + 9;
			const bh = ROW_H - 18;
			const a = sp.agent;
			const pal = getAgentPalette(a.agent_id);
			const isRun = a.status === "running";
			const stCol = statusStroke(a.status);

			const bg = svgEl("g", { class: "tl-bar-hit" });
			bg.appendChild(svgEl("rect", { x: x1.toFixed(1), y: by, width: bw.toFixed(1), height: bh, rx: 6, fill: isRun ? "url(#run-stripes)" : pal.bg, stroke: stCol, "stroke-width": isRun ? 1.5 : 1.1 }));

			const turns = Math.min(28, a.turns || 0);
			if (turns > 1 && bw > 40) {
				for (let t = 1; t < turns; t++) {
					const nx = x1 + (bw * t) / turns;
					bg.appendChild(svgEl("line", { x1: nx.toFixed(1), y1: by + 5, x2: nx.toFixed(1), y2: by + bh - 5, stroke: "rgba(255,255,255,0.14)", "stroke-width": 1 }));
				}
			}

			if (bw >= 72) {
				const lbl = svgEl("text", { x: (x1 + 8).toFixed(1), y: by + bh / 2 + 3.5, fill: "#f4f4f5", "font-size": 10, "font-family": "var(--mono)" });
				const txt = shortStatusLabel(a);
				const maxChars = Math.floor((bw - 14) / 6.1);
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

	for (const post of visiblePosts) {
		const px = toX(Date.parse(post.ts));
		const fromIdx = laneIndexById.get(String(post.sender || "").toLowerCase());
		for (const m of post.mentions || []) {
			const toIdx = laneIndexById.get(String(m).toLowerCase());
			if (toIdx === undefined) continue;
			const y1 = fromIdx !== undefined ? fromIdx * ROW_H + ROW_H / 2 : 4;
			const y2 = toIdx * ROW_H + ROW_H / 2;
			const bend = Math.min(28, Math.abs(y2 - y1) * 0.25 + 8);
			trackSvg.appendChild(svgEl("path", { d: `M ${px.toFixed(1)},${y1.toFixed(1)} Q ${(px + bend).toFixed(1)},${((y1 + y2) / 2).toFixed(1)} ${px.toFixed(1)},${y2.toFixed(1)}`, fill: "none", stroke: "rgba(96, 165, 250, 0.55)", "stroke-width": 1.4 }));
			trackSvg.appendChild(svgEl("circle", { cx: px.toFixed(1), cy: y2.toFixed(1), r: 3, fill: "#60a5fa" }));
		}
	}

	if (hasLive) {
		const nx = toX(now);
		trackSvg.appendChild(svgEl("line", { x1: nx.toFixed(1), y1: 0, x2: nx.toFixed(1), y2: lanesH, stroke: "#34d399", "stroke-width": 1.3, "stroke-dasharray": "3 3" }));
	}

	const playhead = svgEl("line", { x1: -10, y1: 0, x2: -10, y2: lanesH, stroke: "rgba(96,165,250,0.75)", "stroke-width": 1, class: "tl-cursor" });
	trackSvg.appendChild(playhead);

	const scrubPill = document.createElement("div");
	scrubPill.className = "tl-scrub-pill hidden";
	trackWrap.appendChild(trackSvg);
	trackWrap.appendChild(scrubPill);
	body.appendChild(trackWrap);

	trackWrap.scrollLeft = savedScrollLeft;
	sparkScroll.scrollLeft = savedScrollLeft;
	mountEl.scrollTop = savedScrollTop;

	trackWrap.addEventListener("scroll", () => {
		sparkScroll.scrollLeft = trackWrap.scrollLeft;
	});

	const updatePlayhead = (ev) => {
		const r = trackSvg.getBoundingClientRect();
		const x = Math.max(0, Math.min(CHART_W, ev.clientX - r.left));
		playhead.setAttribute("x1", x.toFixed(1));
		playhead.setAttribute("x2", x.toFixed(1));
		sparkCursor.setAttribute("x1", x.toFixed(1));
		sparkCursor.setAttribute("x2", x.toFixed(1));
		const tMs = winStart + (x / CHART_W) * winSpan;
		const activeAtT = effectiveSpans.filter((sp) => sp.startMs <= tMs && sp.endMs >= tMs).length;
		scrubPill.textContent = `${fmtClock(tMs)} · ${activeAtT} running`;
		scrubPill.style.left = `${Math.min(CHART_W - 146, Math.max(6, x + 8))}px`;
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

function prettyDirBreadcrumb(dir) {
	const cleaned = String(dir || "root").replace(/^crates\//, "").replace(/\/src$/, "");
	return cleaned.split("/").join(" / ");
}

export function renderTerritoryView(mountEl, opts) {
	const { agents, mode, metric, onSelectAgent, onOpenFile, onHoverAgent } = opts;
	mountEl.textContent = "";

	const rect = mountEl.getBoundingClientRect();
	const W = Math.max(580, Math.round(rect.width || 920));
	const H = Math.max(320, Math.round((rect.height || 500) - 56));

	const byPath = new Map();
	const scouts = [];
	const sortedAgents = [...(agents || [])].sort((a, b) => {
		const ar = a.status === "running" || a.status === "idle" ? 1 : 0;
		const br = b.status === "running" || b.status === "idle" ? 1 : 0;
		if (ar !== br) return br - ar;
		return (Date.parse(b.updated_at || "") || 0) - (Date.parse(a.updated_at || "") || 0);
	});

	for (const a of sortedAgents) {
		const paths = Array.isArray(a.allow_write) ? a.allow_write.filter(Boolean) : [];
		if (paths.length === 0) {
			scouts.push(a);
		} else {
			for (const p of paths) {
				const clean = String(p).replace(/\\/g, "/");
				const key = clean.toLowerCase();
				if (byPath.has(key)) continue;
				const parts = clean.split("/");
				const dir = parts.length > 1 ? parts.slice(0, Math.min(3, parts.length - 1)).join("/") : "root";
				const base = parts[parts.length - 1] || clean;
				byPath.set(key, {
					path: clean,
					dir: prettyDirBreadcrumb(dir),
					base,
					agent: a,
					weight: Math.max(1.5, (a.turns || 1) + (a.tool_calls || 0) * 0.4 + (a.status === "running" ? 12 : 0)),
				});
			}
		}
	}

	const fileOwned = Array.from(byPath.values());
	const effectiveMode = mode === "files" && fileOwned.length === 0 ? "spend" : mode;
	const container = document.createElement("div");
	container.className = "terr-canvas";
	container.style.width = `${W}px`;
	container.style.height = `${H}px`;
	mountEl.appendChild(container);

	if (effectiveMode === "files") {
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

			const innerW = Math.max(0, dr.w - 14);
			const innerH = Math.max(0, dr.h - 30);
			const fileRects = computeSquarifiedTreemap(dr.item.files, 3, 24, innerW, innerH);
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

				if (fr.w > 86 && fr.h > 44) {
					const top = document.createElement("div");
					top.className = "terr-block-head";
					top.appendChild(createAvatarSvg(a.agent_id, 17, { bare: true }));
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

				if (fr.w > 125 && fr.h > 78) {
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
				block.addEventListener("pointerenter", (ev) => onHoverAgent?.({ ...a, _focusFile: f.path }, { x: ev.clientX, y: ev.clientY }));
				block.addEventListener("pointermove", (ev) => onHoverAgent?.({ ...a, _focusFile: f.path }, { x: ev.clientX, y: ev.clientY }));
				block.addEventListener("pointerleave", () => onHoverAgent?.(null, null));
				groupEl.appendChild(block);
			}
			container.appendChild(groupEl);
		}
	} else {
		const items = sortedAgents.map((a) => {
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
			head.appendChild(createAvatarSvg(a.agent_id, r.h > 80 ? 22 : 17, { bare: true }));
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
			if (r.w > 128 && r.h > 90) {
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
