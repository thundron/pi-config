// Retained-Mode Spatial Engine & Visual Lenses for Pi Swarm Studio (v1.6.0):
// 1. SpatialCanvasEngine — true keyed retained-mode SVG scene graph:
//    - Nodes & edges are created ONCE and mutated strictly by delta (ZERO full redraws!)
//    - Pointer capture NEVER drops mid-drag, even as live telemetry & board arcs arrive
//    - Connected radial tethers AND curved @mention bezier arcs bend live at 60fps while dragging
//    - Independent cameras fit measured world bounds around live overlays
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

function isError(status) {
	return status === "error" || status === "auth_error" || status === "verify_failed";
}

function isAttention(status) {
	return isError(status) || status === "timeout" || status === "stalled";
}

function isActive(status) {
	return status === "running" || status === "idle";
}

function workspaceKey(a) {
	if (a.workspaceKey) return String(a.workspaceKey);
	const path = String(a.repo_cwd || a.cwd || a.worktree || "").replace(/\\/g, "/").replace(/\/+$/, "");
	return (/^[a-z]:\//i.test(path) || path.startsWith("//") ? path.toLowerCase() : path)
		|| String(a.board_id || "").toLowerCase();
}

function threadKey(a) {
	return JSON.stringify([a.board_id?.toLowerCase() || workspaceKey(a), a.thread || null, a.thread ? null : a.board_id || a.role || "Swarm"]);
}

function agentRecencyMs(a) {
	return Date.parse(a.updated_at || a.ended_at || a.started_at || "") || 0;
}

export function activeAttentionThreads(agents) {
	// Never let an unthreaded live worker keep every old failure on its board visible.
	return new Set(agents.filter((a) => a.thread && isActive(a.status)).map(threadKey));
}

export function resolvedThreadDoneMs(agents) {
	// Track the newest successful (`done`) worker timestamp per named thread so an
	// earlier failed attempt that was already retried and succeeded in the same
	// thread (e.g. w8a failed -> w8b done) is demoted to History automatically.
	const map = new Map();
	for (const a of agents) {
		if (!a.thread || a.status !== "done") continue;
		const k = threadKey(a);
		const t = agentRecencyMs(a);
		if (t > (map.get(k) || 0)) map.set(k, t);
	}
	return map;
}

export function isRecentAttention(a, activeThreadSet = new Set(), nowMs = Date.now(), resolvedDoneMap = null) {
	if (!isAttention(a.status)) return false;
	const tk = threadKey(a);
	if (activeThreadSet.has(tk)) return true;
	if (a.thread && resolvedDoneMap && (resolvedDoneMap.get(tk) || 0) > agentRecencyMs(a)) {
		return false;
	}
	return nowMs - agentRecencyMs(a) <= 30 * 60_000;
}

export function countOlderAttention(agents = []) {
	const activeThreadSet = activeAttentionThreads(agents);
	const resolvedDoneMap = resolvedThreadDoneMs(agents);
	const nowMs = Date.now();
	return agents.filter((a) => isAttention(a.status) && !isRecentAttention(a, activeThreadSet, nowMs, resolvedDoneMap)).length;
}

function statusStroke(status) {
	if (status === "running") return "#34d399";
	if (status === "idle") return "#38bdf8";
	if (status === "done") return "#4ade80";
	if (status === "timeout" || status === "stalled") return "#fbbf24";
	if (isError(status)) return "#f87171";
	return "#52525b";
}

function statusTextColor(status) {
	if (status === "running") return "#6ee7b7";
	if (status === "idle") return "#7dd3fc";
	if (status === "timeout" || status === "stalled") return "#fcd34d";
	if (isError(status)) return "#fca5a5";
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

const POD_W = 192;
const POD_H = 74;
const POD_SEPARATION_X = 216;
const POD_SEPARATION_Y = 98;
const COORD_R = 54;
const HEX_NORMALS = Array.from({ length: 6 }, (_, i) => {
	const angle = Math.PI / 6 + (Math.PI / 3) * i;
	return [Math.cos(angle), Math.sin(angle)];
});

function rayExitDistance(id, ux, uy) {
	const clearance = 8;
	if (id === "coordinator") {
		const facing = Math.max(...HEX_NORMALS.map(([nx, ny]) => ux * nx + uy * ny));
		return (COORD_R * Math.sqrt(3) / 2 + clearance) / facing;
	}
	return Math.min((POD_W / 2 + clearance) / Math.abs(ux), (POD_H / 2 + clearance) / Math.abs(uy));
}

function computeBezierArc(pA, pB, fromId, toId) {
	const dx = pB.x - pA.x;
	const dy = pB.y - pA.y;
	const dist = Math.hypot(dx, dy);
	if (dist === 0) return "";
	const ux = dx / dist;
	const uy = dy / dist;
	const bend = Math.min(50, Math.max(20, dist * 0.14));
	const startPad = rayExitDistance(fromId, ux, uy);
	const endPad = rayExitDistance(toId, -ux, -uy);
	if (dist <= startPad + endPad) return "";
	const sx = pA.x + ux * startPad;
	const sy = pA.y + uy * startPad;
	const ex = pB.x - ux * endPad;
	const ey = pB.y - uy * endPad;
	const cx = (sx + ex) / 2 - uy * bend;
	const cy = (sy + ey) / 2 + ux * bend;
	return `M ${sx.toFixed(1)},${sy.toFixed(1)} Q ${cx.toFixed(1)},${cy.toFixed(1)} ${ex.toFixed(1)},${ey.toFixed(1)}`;
}

function ringDirections(count, phase) {
	return Array.from({ length: count }, (_, i) => {
		const angle = -Math.PI / 2 + phase + (2 * Math.PI * i) / count;
		return { x: 1.24 * Math.cos(angle), y: 0.86 * Math.sin(angle) };
	});
}

function minRingRadius(directions, base) {
	let radius = base;
	for (let i = 0; i < directions.length; i++) {
		for (let j = 0; j < i; j++) {
			const dx = Math.abs(directions[i].x - directions[j].x);
			const dy = Math.abs(directions[i].y - directions[j].y);
			radius = Math.max(radius, Math.min(POD_SEPARATION_X / dx, POD_SEPARATION_Y / dy));
		}
	}
	return Math.ceil(radius);
}

// Open interval of t values for which |origin + t * direction| < clearance.
function collisionInterval(origin, direction, clearance) {
	if (Math.abs(direction) < 1e-12) return Math.abs(origin) < clearance ? [-Infinity, Infinity] : [Infinity, -Infinity];
	const a = (-clearance - origin) / direction;
	const b = (clearance - origin) / direction;
	return [Math.min(a, b), Math.max(a, b)];
}

function collisionWindow(x, y, dx, dy) {
	const [xLo, xHi] = collisionInterval(x, dx, POD_SEPARATION_X);
	const [yLo, yHi] = collisionInterval(y, dy, POD_SEPARATION_Y);
	return [Math.max(xLo, yLo), Math.min(xHi, yHi)];
}

function separateOuterRing(radius, directions, innerPoints) {
	const intervals = [];
	for (const d of directions) {
		for (const p of innerPoints) {
			const [lo, hi] = collisionWindow(-p.x, -p.y, d.x, d.y);
			if (lo < hi && hi > radius) intervals.push([lo, hi]);
		}
	}
	intervals.sort((a, b) => a[0] - b[0]);
	for (const [lo, hi] of intervals) {
		if (lo >= radius) break;
		if (radius < hi) radius = Math.ceil(hi);
	}
	return radius;
}

function truncateSvgLabel(el, text, charBudget, pixelBudget) {
	const chars = Array.from(text);
	let length = chars.length;
	if (length > charBudget) length = charBudget - 1;
	while (length >= 0) {
		setTextIfDiff(el, length < chars.length ? `${chars.slice(0, length).join("")}…` : text);
		if ((el.getComputedTextLength?.() || 0) <= pixelBudget) break;
		length--;
	}
}

// Middle-ellipsis truncation for agent IDs so distinguishing suffixes (-w8a vs -w8b, -diag)
// stay readable instead of getting clipped off the right edge.
function truncateMiddleSvgLabel(el, text, charBudget, pixelBudget) {
	const chars = Array.from(text);
	if (chars.length <= charBudget) {
		setTextIfDiff(el, text);
		if ((el.getComputedTextLength?.() || 0) <= pixelBudget) return;
	}
	let keep = Math.min(chars.length - 1, Math.max(4, charBudget - 1));
	while (keep >= 4) {
		const tail = Math.max(3, Math.min(6, Math.floor(keep * 0.42)));
		const head = Math.max(2, keep - tail);
		const candidate = `${chars.slice(0, head).join("")}…${chars.slice(chars.length - tail).join("")}`;
		setTextIfDiff(el, candidate);
		if ((el.getComputedTextLength?.() || 0) <= pixelBudget) return;
		keep--;
	}
	truncateSvgLabel(el, text, charBudget, pixelBudget);
}

const OVERLAY_SELECTOR = ".canvas-bottom-bar, .comms-ticker, .canvas-goal-caption, .replay-step-card, #canvasLegend";
const FIT_MARGIN = 12;

function rectBounds(x, y, width, height) {
	return { minX: x, minY: y, maxX: x + width, maxY: y + height };
}

function viewBoxBounds(svg) {
	const [x, y, w, h] = (svg?.getAttribute("viewBox") || "").trim().split(/[\s,]+/).map(Number);
	return w > 0 && h > 0 ? rectBounds(x, y, w, h) : null;
}

// ── 1. RETAINED-MODE SPATIAL CANVAS ENGINE ───────────────────────────────────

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

		this.cameras = {
			orbit: { tx: 0, ty: 0, scale: 1, fitted: false, userMoved: false, fittedCount: -1 },
			hive: { tx: 0, ty: 0, scale: 1, fitted: false, userMoved: false },
			mentions: { tx: 0, ty: 0, scale: 1, fitted: false, userMoved: false },
		};
		this.insetTop = 0;
		this.insetBottom = 0;
		this.overlayRoot = mountEl.closest(".canvas-pane") || mountEl.parentElement || mountEl;
		this.motionPreference = window.matchMedia?.("(prefers-reduced-motion: reduce)");
		this.motionPreference?.addEventListener?.("change", () => {
			if (this.lastData) this.sync(this.lastData);
		});
		this.stepExpiryTimer = null;

		// Secondary stage for Hive / Mentions (rendered into a common world surface)
		this.altStage = null;
		this.altInner = null;
		this.altSvg = null;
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
		const coordHexR = COORD_R;
		const coordG = svgEl("g", { class: "orbit-coord-node" });
		coordG.appendChild(svgEl("path", { d: hexPath(0, 0, coordHexR + 7), fill: "none", stroke: "rgba(251, 191, 36, 0.15)", "stroke-width": 1 }));
		const coordFill = svgEl("path", { d: hexPath(0, 0, coordHexR), fill: "#131317", stroke: "rgba(255,255,255,0.16)", "stroke-width": 1.6 });
		const coordProg = svgEl("path", { d: hexPath(0, 0, coordHexR), fill: "none", stroke: "#4ade80", "stroke-width": 2.4, "stroke-linecap": "round", "stroke-dasharray": `0 ${coordHexR * 6}` });
		coordG.append(coordFill, coordProg);
		embedPixelSpriteInSvg(coordG, "coordinator", -15, -24, 30);
		const cLbl = svgEl("text", { x: 0, y: 20, "text-anchor": "middle", fill: "#f4f4f5", "font-size": 11, "font-weight": 700 });
		cLbl.textContent = "Coordinator";
		const cSub = svgEl("text", { x: 0, y: 33, "text-anchor": "middle", fill: "#9494a3", "font-size": 9.5, "font-family": "var(--mono)" });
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

		this._attachCameraControls(stage, ".worker-pod");
	}

	_initAltDom() {
		const stage = document.createElement("div");
		stage.className = "spatial-stage hidden";
		const inner = document.createElement("div");
		inner.className = "spatial-embedded-wrap";
		Object.assign(inner.style, { display: "block", transformOrigin: "0 0" });
		stage.appendChild(inner);
		this.mountEl.appendChild(stage);
		this.altStage = stage;
		this.altInner = inner;
		this._attachCameraControls(stage, ".graph-node-hit");
	}

	_attachCameraControls(stage, nodeSelector) {
		let pan = null;
		stage.addEventListener("pointerdown", (ev) => {
			if (ev.button !== 0 || pan || ev.target.closest?.(nodeSelector)) return;
			const cam = this.cameras[this.layout];
			stage.setPointerCapture?.(ev.pointerId);
			stage.classList.add("panning");
			pan = { id: ev.pointerId, cam, x: ev.clientX, y: ev.clientY, tx: cam.tx, ty: cam.ty };
		});
		stage.addEventListener("pointermove", (ev) => {
			if (!pan || ev.pointerId !== pan.id || pan.cam !== this.cameras[this.layout]) return;
			const dx = ev.clientX - pan.x;
			const dy = ev.clientY - pan.y;
			if (!dx && !dy && !pan.cam.userMoved) return;
			pan.cam.userMoved = true;
			pan.cam.tx = pan.tx + dx;
			pan.cam.ty = pan.ty + dy;
			this._applyTransform();
		});
		const endPan = (ev) => {
			if (!pan || ev.pointerId !== pan.id) return;
			pan = null;
			stage.classList.remove("panning");
		};
		stage.addEventListener("pointerup", endPan);
		stage.addEventListener("pointercancel", endPan);
		stage.addEventListener("lostpointercapture", endPan);
		stage.addEventListener("wheel", (ev) => {
			ev.preventDefault();
			if (!ev.deltaY) return;
			const r = stage.getBoundingClientRect();
			this._zoomAt(ev.deltaY < 0 ? 1.12 : 1 / 1.12, ev.clientX - r.left, ev.clientY - r.top);
		}, { passive: false });
	}

	_measureViewport() {
		const r = this.mountEl.getBoundingClientRect();
		let top = 0;
		let bottom = 0;
		for (const overlay of this.overlayRoot.querySelectorAll(OVERLAY_SELECTOR)) {
			const box = overlay.getBoundingClientRect();
			if (!box.height || box.bottom <= r.top || box.top >= r.bottom || box.right <= r.left || box.left >= r.right) continue;
			if (overlay.classList.contains("canvas-bottom-bar")) bottom = Math.max(bottom, r.bottom - box.top);
			else top = Math.max(top, box.bottom - r.top);
		}
		const changed = r.width !== this.vw || r.height !== this.vh || top !== this.insetTop || bottom !== this.insetBottom;
		this.vw = r.width;
		this.vh = r.height;
		this.insetTop = top;
		this.insetBottom = bottom;
		if (r.width > 0 && r.height > 0) setAttrIfDiff(this.orbitSvg, "viewBox", `0 0 ${r.width} ${r.height}`);
		return changed;
	}

	_attachResizeObserver() {
		const resize = () => {
			const changed = this._measureViewport();
			const cam = this.cameras[this.layout];
			if (!cam.userMoved && (changed || !cam.fitted)) this._fitCamera();
		};
		if (typeof ResizeObserver !== "undefined") {
			this.ro = new ResizeObserver(resize);
			this.ro.observe(this.mountEl);
			for (const overlay of this.overlayRoot.querySelectorAll(OVERLAY_SELECTOR)) this.ro.observe(overlay);
		} else {
			window.addEventListener("resize", resize);
		}
		resize();
	}

	_applyTransform() {
		const { tx, ty, scale } = this.cameras[this.layout];
		if (this.layout === "orbit") {
			setAttrIfDiff(this.worldG, "transform", `translate(${tx},${ty}) scale(${scale})`);
		} else {
			this.altInner.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
		}
		this.callbacks.onZoomChange?.(scale);
	}

	getScale() {
		return this.cameras[this.layout].scale;
	}

	getActiveSvg() {
		return this.layout === "orbit" ? this.orbitSvg : this.altSvg;
	}

	_zoomAt(factor, px, py) {
		const cam = this.cameras[this.layout];
		// Both toolbar and wheel zoom must respect fits smaller than the normal floor.
		const nextScale = Math.max(Math.min(0.2, cam.fitScale || 0.2), Math.min(2.5, cam.scale * factor));
		const ratio = nextScale / cam.scale;
		cam.tx = px - (px - cam.tx) * ratio;
		cam.ty = py - (py - cam.ty) * ratio;
		cam.scale = nextScale;
		cam.userMoved = true;
		this._applyTransform();
	}

	zoomBy(factor) {
		this._measureViewport();
		this._zoomAt(factor, this.vw / 2, (this.insetTop + this.vh - this.insetBottom) / 2);
	}

	fitToContent() {
		const cam = this.cameras[this.layout];
		cam.userMoved = false;
		cam.fitted = false;
		this._measureViewport();
		this._fitCamera();
	}

	_orbitBounds() {
		const bounds = rectBounds(-98, -98, 196, 196); // Includes the Coordinator halo.
		const include = (x, y, w, h) => {
			bounds.minX = Math.min(bounds.minX, x);
			bounds.minY = Math.min(bounds.minY, y);
			bounds.maxX = Math.max(bounds.maxX, x + w);
			bounds.maxY = Math.max(bounds.maxY, y + h);
		};
		for (const p of this.pods.values()) {
			include(p.targetX - POD_W / 2 - 6, p.targetY - POD_H / 2 - 6, POD_W + 12, POD_H + 12);
		}
		for (const [ring, label] of [[this.innerRingEl, this.innerRingLbl], [this.outerRingEl, this.outerRingLbl]]) {
			if (ring.classList.contains("hidden")) continue;
			const rx = Number(ring.getAttribute("rx")) + 1;
			const ry = Number(ring.getAttribute("ry")) + 1;
			include(-rx, -ry, 2 * rx, 2 * ry);
			const w = label.getComputedTextLength?.() || label.textContent.length * 7;
			include(-w / 2, Number(label.getAttribute("y")) - 10, w, 13);
		}
		return bounds;
	}

	_altBounds() {
		const b = this.altSvg?.__worldBounds;
		if (b) {
			const minX = b.minX ?? b.x;
			const minY = b.minY ?? b.y;
			const maxX = b.maxX ?? minX + b.width;
			const maxY = b.maxY ?? minY + b.height;
			if (Number.isFinite(minX) && Number.isFinite(minY) && maxX > minX && maxY > minY) return { minX, minY, maxX, maxY };
		}
		return viewBoxBounds(this.altSvg);
	}

	_sizeAltSurface() {
		const b = viewBoxBounds(this.altSvg) || this._altBounds();
		if (!b) return;
		// Set a 1:1 world-unit surface before applying the camera. The CSS 780px cap and
		// implicit flex centering would otherwise make the camera's scale and origin wrong.
		Object.assign(this.altSvg.style, {
			position: "absolute", left: `${b.minX}px`, top: `${b.minY}px`,
			width: `${b.maxX - b.minX}px`, height: `${b.maxY - b.minY}px`, maxWidth: "none",
		});
	}

	_fitCamera() {
		const cam = this.cameras[this.layout];
		const availW = this.vw - FIT_MARGIN * 2;
		const availH = this.vh - this.insetTop - this.insetBottom - FIT_MARGIN * 2;
		if (availW <= 0 || availH <= 0) return;
		const b = this.layout === "orbit" ? this._orbitBounds() : this._altBounds();
		if (!b) return;
		const scale = Math.min(1.06, availW / (b.maxX - b.minX), availH / (b.maxY - b.minY));
		cam.fitScale = scale;
		cam.scale = scale;
		cam.tx = this.vw / 2 - ((b.minX + b.maxX) / 2) * scale;
		cam.ty = FIT_MARGIN + this.insetTop + availH / 2 - ((b.minY + b.maxY) / 2) * scale;
		cam.fitted = true;
		if (this.layout === "orbit") cam.fittedCount = this.pods.size;
		this._applyTransform();
	}

	_snapPodsToTargets() {
		if (this.animRaf) cancelAnimationFrame(this.animRaf);
		this.animRaf = 0;
		for (const entry of this.pods.values()) {
			entry.x = entry.fromX = entry.targetX;
			entry.y = entry.fromY = entry.targetY;
			this._applyPodPosition(entry);
		}
		this._updateAllEdgeGeometry();
	}

	_startGlideAnimation() {
		if (this.animRaf) cancelAnimationFrame(this.animRaf);
		const entries = [...this.pods.values()];
		// Every entry shares this new animation clock, including unchanged targets.
		for (const entry of entries) {
			entry.fromX = entry.x;
			entry.fromY = entry.y;
		}
		if (this.motionPreference?.matches) return this._snapPodsToTargets();
		// All pods share the same easing, so test separation along the full interpolation.
		for (let i = 0; i < entries.length; i++) {
			for (let j = 0; j < i; j++) {
				const a = entries[i];
				const b = entries[j];
				const x = a.fromX - b.fromX;
				const y = a.fromY - b.fromY;
				const [lo, hi] = collisionWindow(x, y, a.targetX - b.targetX - x, a.targetY - b.targetY - y);
				if (Math.max(0, lo) < Math.min(1, hi)) return this._snapPodsToTargets();
			}
		}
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
			if (arc.anim) {
				setAttrIfDiff(arc.packet, "visibility", dStr ? null : "hidden");
				if (dStr) setAttrIfDiff(arc.anim, "path", dStr);
			}
		}
	}

	_clearHover() {
		this.hoveredId = null;
		this._applyHoverHighlight();
		this.callbacks.onHoverAgent?.(null, null);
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
		g.setAttribute("aria-label", a.agent_id);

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

		const footLeft = svgEl("text", { x: 12, y: POD_H - 11, fill: "#9494a3", "font-size": 9.5, "font-family": "var(--mono)" });
		const footRight = svgEl("text", { x: POD_W - 12, y: POD_H - 11, "text-anchor": "end", fill: "#9494a3", "font-size": 9.5, "font-family": "var(--mono)" });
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
			if (this.hoveredId !== lowId) {
				this.hoveredId = lowId;
				this._applyHoverHighlight();
			}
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

	_updatePodVisuals(entry, a, isSel) {
		entry.agent = a;
		const isRun = a.status === "running";
		const isIdle = a.status === "idle";
		const isDone = a.status === "done";
		const isRetired = isDone || a.status === "stopped" || a.status === "aborted";
		const isAttn = isAttention(a.status);
		const stColor = statusStroke(a.status);
		const e = entry.els;
		const showMotion = isRun && !this.motionPreference?.matches;
		const nameKey = `${showMotion}|${isDone}|${a.agent_id}`;
		if (entry.nameKey !== nameKey) {
			entry.nameKey = nameKey;
			truncateMiddleSvgLabel(e.nameEl, a.agent_id, showMotion ? 14 : 17, showMotion || isDone ? 108 : 126);
		}

		entry.g.classList.toggle("is-running", isRun);
		entry.g.classList.toggle("is-retired", isRetired);
		entry.g.classList.toggle("is-selected", isSel);

		e.pulse.classList.toggle("hidden", !showMotion);
		e.eq.classList.toggle("hidden", !showMotion);
		e.doneSeal.classList.toggle("hidden", !isDone);
		e.stDot.classList.toggle("hidden", isDone);

		setAttrIfDiff(e.bg, "fill", isRun ? "#131816" : (isSel ? "#181820" : "#121216"));
		setAttrIfDiff(e.bg, "stroke", isSel ? "#60a5fa" : (isRun ? "rgba(52,211,153,0.48)" : "rgba(255,255,255,0.09)"));
		setAttrIfDiff(e.bg, "stroke-width", isSel ? 1.8 : 1.1);
		setAttrIfDiff(e.topRail, "opacity", isRun || isIdle ? "0.8" : "0.24");
		setAttrIfDiff(e.stDot, "fill", stColor);
		setAttrIfDiff(e.nameEl, "fill", isRun || isIdle || isAttn ? "#f4f4f5" : "#a1a1aa");

		const sl = shortStatusLabel(a);
		setTextIfDiff(e.statEl, sl.length > 20 ? `${sl.slice(0, 19)}…` : sl);
		setAttrIfDiff(e.statEl, "fill", statusTextColor(a.status));

		const hostTag = a.host ? `@${a.host}` : "";
		const turnsTag = !hostTag && !isDone && (a.turns || 0) > 0 ? `${a.turns}t` : "";
		const prefix = hostTag || turnsTag;
		const rawFoot = prefix ? `${prefix} · ${shortModel(a.model)}` : shortModel(a.model);
		const duration = fmtDur(a.elapsed_ms);
		if (entry.footKey !== `${rawFoot}|${duration}`) {
			entry.footKey = `${rawFoot}|${duration}`;
			setTextIfDiff(e.footRight, duration);
			const durationW = e.footRight.getComputedTextLength?.() || duration.length * 6;
			truncateSvgLabel(e.footLeft, rawFoot, 20, POD_W - 32 - durationW);
		}

		setAttrIfDiff(e.energyBar, "fill", stColor);
		setAttrIfDiff(e.energyBar, "opacity", isRun ? "0.78" : (isDone ? "0.42" : "0.52"));
		e.energyBar.classList.toggle("pod-energy-bar", showMotion);
	}

	sync(opts) {
		this.lastData = opts;
		const {
			agents = [],
			boardParticipants,
			activeStep,
			stepsUpToCursor = [],
			layout,
			hideInactive = true,
			expandAll,
			replayMode,
			replayPlaying,
			selectedId,
		} = opts;

		const prevLayout = this.layout;
		this.layout = Object.hasOwn(this.cameras, layout) ? layout : "orbit";
		const layoutChanged = prevLayout !== this.layout;
		if (layoutChanged) {
			this._clearHover();
			if (prevLayout === "orbit") {
				if (this.animRaf) this._snapPodsToTargets();
				for (const arc of this.commArcs.values()) {
					arc.packet?.remove();
					arc.packet = arc.anim = null;
				}
			} else if (this.layout === "orbit") {
				this.altInner.textContent = "";
				this.altSvg = null;
			}
		}
		this.orbitStage.classList.toggle("hidden", this.layout !== "orbit");
		this.altStage.classList.toggle("hidden", this.layout === "orbit");
		const viewportChanged = this._measureViewport();
		const cam = this.cameras[this.layout];

		const nowMs = Date.now();
		const runningList = agents.filter((a) => a.status === "running");
		const stepAgeMs = activeStep?.ts ? nowMs - Date.parse(activeStep.ts) : Infinity;
		const freshLiveStep = runningList.length > 0 && stepAgeMs >= 0 && stepAgeMs < 20_000;
		const prefersReducedMotion = Boolean(this.motionPreference?.matches);
		const shouldHighlightStep = Boolean(activeStep && (replayMode || freshLiveStep));
		// Paused replay and reduced-motion users still see the selected edge, without a moving packet.
		const shouldAnimateStep = Boolean(shouldHighlightStep && !prefersReducedMotion && (!replayMode || replayPlaying));
		if (this.stepExpiryTimer !== null) clearTimeout(this.stepExpiryTimer);
		this.stepExpiryTimer = !replayMode && freshLiveStep
			? setTimeout(() => this.sync(this.lastData), 20_000 - stepAgeMs)
			: null;

		const activeThreadSet = activeAttentionThreads(agents);
		const resolvedDoneMap = resolvedThreadDoneMs(agents);
		const liveAttention = (a) => isRecentAttention(a, activeThreadSet, nowMs, resolvedDoneMap);
		if (this.layout !== "orbit") {
			const visible = hideInactive ? agents.filter((a) => isActive(a.status) || liveAttention(a)) : agents;
			const altKey = JSON.stringify({
				layout: this.layout,
				hideInactive,
				expandAll,
				replayMode,
				shouldAnimateStep,
				shouldHighlightStep,
				activeStep: activeStep && [activeStep.id, activeStep.ts, activeStep.sender, activeStep.mentions, activeStep.message],
				steps: stepsUpToCursor.map((st) => [st.id, st.sender, st.mentions]),
				roster: agents.map((a) => [a.agent_id, a.run_id, a.status, a.thread, threadKey(a), a.role]),
				visible: visible.map((a) => a.agent_id),
			});
			const rebuild = altKey !== this.lastAltKey || layoutChanged;
			if (rebuild) {
				this.lastAltKey = altKey;
				if (!layoutChanged) this.callbacks.onHoverAgent?.(null, null);
				const common = {
					activeStep,
					hideInactive,
					replayMode,
					// These renderers use their legacy flag for static blue highlighting, not SMIL.
					shouldAnimateStep: shouldHighlightStep,
					onSelectMember: (id) => this.callbacks.onSelectAgent?.(id),
					onHoverAgent: (idOrAgent, pos) => this.callbacks.onHoverAgent?.(idOrAgent, pos),
				};
				if (this.layout === "hive") {
					const groupMap = new Map();
					for (const a of agents) {
						const k = threadKey(a);
						if (!groupMap.has(k)) groupMap.set(k, {
							name: a.thread || a.board_id || a.role || "Swarm", members: [], allMembers: [],
							totalCount: 0, doneCount: 0, activeCount: 0,
						});
						const thread = groupMap.get(k);
						thread.allMembers.push(a.agent_id);
						thread.totalCount++;
						if (a.status === "done") thread.doneCount++;
						if (isActive(a.status)) thread.activeCount++;
					}
					for (const a of visible) groupMap.get(threadKey(a)).members.push(a.agent_id);
					const doneIds = new Set(agents.filter((a) => a.status === "done").map((a) => a.agent_id.toLowerCase()));
					this.altSvg = renderHiveSvg(this.altInner, {
						...common,
						threads: Array.from(groupMap.values()).filter((thread) => thread.members.length > 0),
						onExpandThread: (thread, anchor) => this.callbacks.onExpandThread?.(thread, anchor),
						agentsById: new Map(agents.map((a) => [a.agent_id.toLowerCase(), a])),
						doneIds,
						totalTasks: agents.length,
						doneTasks: doneIds.size,
					});
				} else {
					const nodes = [
						{ id: "coordinator", status: "coordinator", active: true, role: "coordinator" },
						...visible.map((a) => ({ id: a.agent_id, status: a.status, active: isActive(a.status), role: a.role, agent: a })),
					];
					this.altSvg = renderMentionsSvg(this.altInner, {
						...common,
						nodes,
						stepsUpToCursor,
						expandAll,
					});
				}
				this._sizeAltSurface();
			}
			if (!cam.userMoved && (rebuild || viewportChanged || !cam.fitted)) this._fitCamera();
			else if (rebuild) this._applyTransform();
			return;
		}

		// Inner orbit: active workers and errors. Outer orbit: settled history.
		const activeList = agents.filter((a) => isActive(a.status));
		const attentionList = agents.filter((a) => hideInactive ? liveAttention(a) : isAttention(a.status));
		const innerOrbitList = [...attentionList, ...activeList];

		const completedPool = agents.filter((a) => !isActive(a.status) && !isAttention(a.status));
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

		const innerPhase = !attentionList.length && innerOrbitList.length === 4 ? Math.PI / 4 : 0;
		const innerDirs = ringDirections(innerOrbitList.length, innerPhase);
		const outerDirs = ringDirections(outerOrbitList.length, innerDirs.length ? Math.PI / Math.max(4, outerOrbitList.length) : 0);
		const innerR = innerDirs.length ? minRingRadius(innerDirs, 188) : 0;
		const innerPoints = innerDirs.map((d) => ({ x: d.x * innerR, y: d.y * innerR }));
		const outerR = outerDirs.length
			? separateOuterRing(minRingRadius(outerDirs, Math.max(224, innerR + 156)), outerDirs, innerPoints)
			: 0;
		const outerPoints = outerDirs.map((d) => ({ x: d.x * outerR, y: d.y * outerR }));
		const labelBaseline = (points, ringBottom) => Math.max(ringBottom + 15, ...points.map((p) => p.y + POD_H / 2 + 20));

		// Update radar rings & etched semantic labels strictly in place
		this.innerRingEl.classList.toggle("hidden", innerR <= 0);
		this.innerRingLbl.classList.toggle("hidden", innerR <= 0);
		if (innerR > 0) {
			const rx = (innerR * 1.24).toFixed(1);
			const ry = (innerR * 0.86).toFixed(1);
			setAttrIfDiff(this.innerRingEl, "rx", rx);
			setAttrIfDiff(this.innerRingEl, "ry", ry);
			setAttrIfDiff(this.innerRingLbl, "y", labelBaseline(innerPoints, Number(ry)).toFixed(1));
			setTextIfDiff(this.innerRingLbl, attentionList.length
				? (activeList.length ? "ACTIVE & ATTENTION" : "NEEDS ATTENTION") : "ACTIVE");
			setAttrIfDiff(
				this.innerRingLbl,
				"fill",
				attentionList.length
					? (activeList.length ? "rgba(251, 191, 36, 0.72)" : "rgba(248, 113, 113, 0.78)")
					: "rgba(52, 211, 153, 0.42)",
			);
		}
		this.outerRingEl.classList.toggle("hidden", outerR <= 0);
		this.outerRingLbl.classList.toggle("hidden", outerR <= 0);
		if (outerR > 0) {
			const rx = (outerR * 1.24).toFixed(1);
			const ry = (outerR * 0.86).toFixed(1);
			setAttrIfDiff(this.outerRingEl, "rx", rx);
			setAttrIfDiff(this.outerRingEl, "ry", ry);
			setAttrIfDiff(this.outerRingLbl, "y", labelBaseline(outerPoints, Number(ry)).toFixed(1));
		}

		// Update Coordinator hex core in place
		const totalTasks = agents.length;
		const doneTasks = agents.filter((a) => a.status === "done").length;
		const isSwarmActive = runningList.length > 0;
		setAttrIfDiff(this.coordNode.fill, "stroke", isSwarmActive ? "rgba(251, 191, 36, 0.58)" : "rgba(255,255,255,0.16)");
		setAttrIfDiff(this.coordNode.prog, "stroke", isSwarmActive ? "#4ade80" : "rgba(161, 161, 170, 0.35)");
		const frac = totalTasks > 0 ? Math.min(1, doneTasks / totalTasks) : 0;
		setAttrIfDiff(this.coordNode.prog, "stroke-dasharray", `${(this.coordNode.perim * frac).toFixed(1)} ${this.coordNode.perim.toFixed(1)}`);
		setTextIfDiff(
			this.coordNode.sub,
			isSwarmActive ? `${runningList.length} live` : (totalTasks > 0 ? `Idle · ${doneTasks}/${totalTasks}` : "Idle"),
		);

		// Compute target semantic polar positions for visible workers
		const targetPos = new Map();
		innerOrbitList.forEach((a, i) => targetPos.set(a.agent_id.toLowerCase(), innerPoints[i]));
		outerOrbitList.forEach((a, i) => targetPos.set(a.agent_id.toLowerCase(), outerPoints[i]));

		// 1. Remove pods & tethers that left the visible set
		let podsRemoved = false;
		for (const [lowId, entry] of this.pods.entries()) {
			if (!visibleSet.has(lowId)) {
				podsRemoved = true;
				entry.g.remove();
				this.pods.delete(lowId);
				const t = this.tethers.get(lowId);
				if (t) {
					t.remove();
					this.tethers.delete(lowId);
				}
			}
		}

		if (podsRemoved && this.hoveredId) this._clearHover();
		// 2. Upsert pods & tethers — smoothly glide any pod whose semantic target moved!
		const hadPodsBefore = this.pods.size > 0;
		let needsGlide = false;
		let podsAdded = false;
		for (const a of visibleWorkers) {
			const lowId = a.agent_id.toLowerCase();
			let entry = this.pods.get(lowId);
			if (!entry) {
				entry = this._createPod(a);
				this.pods.set(lowId, entry);
				podsAdded = true;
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
			} else if (tp.x !== entry.targetX || tp.y !== entry.targetY) {
				entry.targetX = tp.x;
				entry.targetY = tp.y;
				needsGlide = true;
			}

			const isSel = Boolean(selectedId && selectedId.toLowerCase() === lowId);
			this._updatePodVisuals(entry, a, isSel);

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
			const tetherColor = isError(a.status) ? "rgba(248,113,113,0.45)"
				: isAttn ? "rgba(251,191,36,0.45)" : isRun ? "rgba(52,211,153,0.26)" : "rgba(255,255,255,0.05)";
			setAttrIfDiff(tether, "stroke", tetherColor);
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
		if (shouldHighlightStep) {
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
			if (!pA || !pB || e.from === e.to) continue;
			const isHi = activeKeys.has(k);
			const dStr = computeBezierArc(pA, pB, e.from, e.to);
			const animate = isHi && shouldAnimateStep;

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

			if (animate && !arc.packet) {
				const pulse = svgEl("circle", { r: 3.5, fill: "#93c5fd", "pointer-events": "none", visibility: dStr ? undefined : "hidden" });
				const anim = svgEl("animateMotion", { dur: "1.6s", repeatCount: "indefinite", path: dStr || "M 0,0 L 0,0" });
				pulse.appendChild(anim);
				this.commLayer.appendChild(pulse);
				arc.packet = pulse;
				arc.anim = anim;
			} else if (animate && arc.anim) {
				setAttrIfDiff(arc.packet, "visibility", dStr ? null : "hidden");
				if (dStr) setAttrIfDiff(arc.anim, "path", dStr);
			} else if (arc.packet) {
				arc.packet.remove();
				arc.packet = null;
				arc.anim = null;
			}
		}

		this._applyHoverHighlight();
		if (needsGlide) this._startGlideAnimation();
		else if (prefersReducedMotion && this.animRaf) this._snapPodsToTargets();

		if (!cam.userMoved && (layoutChanged || viewportChanged || !cam.fitted || cam.fittedCount !== this.pods.size || podsAdded || podsRemoved || needsGlide)) {
			this._fitCamera();
		} else if (layoutChanged) {
			this._applyTransform();
		}
	}
}

// ── 2. PERFETTO-INSPIRED LIVE SWIMLANE & CONCURRENCY TIMELINE ────────────────

const TIMELINE_STATUS = {
	running: { label: "Running", color: "#4ade80" },
	idle: { label: "Idle", color: "#60a5fa" },
	done: { label: "Done", color: "#9494a3" },
	timeout: { label: "Timeout / stalled", color: "#fbbf24" },
	error: { label: "Error", color: "#f87171" },
	other: { label: "Other", color: "#9494a3" },
};
const BOARD_EVENT_COLOR = "#a5b4fc";

function timelineStatus(status) {
	if (isError(status)) return "error";
	if (isAttention(status)) return "timeout";
	return status === "running" || status === "idle" || status === "done" ? status : "other";
}

export function renderTimelineView(mountEl, opts) {
	const { allRuns, boardEntries, boardId, timeRange = "wave", zoom = 1, workspaceKeyForAgent = workspaceKey, onSelectAgent, onHoverAgent } = opts;

	// Preserve scroll position cleanly across live updates!
	const prevTrackWrap = mountEl.querySelector(".tl-track-wrap");
	const savedScrollLeft = prevTrackWrap ? prevTrackWrap.scrollLeft : 0;
	const savedScrollTop = mountEl.scrollTop;

	mountEl.textContent = "";

	const now = Date.now();
	const lastHour = timeRange === "1h" || timeRange === "hour";
	const rawSpans = [];
	for (const a of allRuns || []) {
		const elapsedMs = a.elapsed_ms == null ? NaN : Number(a.elapsed_ms);
		const reportedEnd = Date.parse(a.ended_at || "");
		const lastUpdate = Date.parse(a.updated_at || "");
		const reportedStart = Date.parse(a.started_at || "");
		const knownEnd = Number.isFinite(reportedEnd) ? reportedEnd : isActive(a.status) ? now : lastUpdate;
		const startMs = Number.isFinite(reportedStart) ? reportedStart
			: (Number.isFinite(knownEnd) ? knownEnd : now) - (Number.isFinite(elapsedMs) ? elapsedMs : 30_000);
		const endMs = Number.isFinite(reportedEnd) || isActive(a.status) ? knownEnd
			: Number.isFinite(elapsedMs) ? startMs + elapsedMs
				: Number.isFinite(lastUpdate) ? lastUpdate : startMs + 5000;
		if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) continue;
		const id = a.agent_id;
		const workspace = workspaceKeyForAgent(a) || workspaceKey(a);
		rawSpans.push({ agent: a, id, laneKey: `${workspace}::${id.toLowerCase()}`, startMs, endMs });
	}

	const globalMax = rawSpans.reduce((max, s) => Math.max(max, s.endMs), -Infinity);
	const cutoffMs = lastHour ? now - 3_600_000 : timeRange === "wave" ? globalMax - 20 * 60_000 : -Infinity;
	const spans = rawSpans.filter((s) => s.endMs >= cutoffMs && (!lastHour || s.startMs <= now));
	if (spans.length === 0) {
		const empty = document.createElement("div");
		empty.className = "empty-lens";
		empty.textContent = lastHour ? "No runs in the last hour — switch to All Runs"
			: "No worker execution spans yet — spawn a Pi wave to watch live parallel swimlanes.";
		mountEl.appendChild(empty);
		return;
	}

	const laneMap = new Map();
	for (const sp of spans) {
		if (!laneMap.has(sp.laneKey)) laneMap.set(sp.laneKey, { id: sp.id, latest: sp.agent, spans: [], maxEnd: -Infinity, totalCost: 0, totalMs: 0 });
		const ln = laneMap.get(sp.laneKey);
		ln.spans.push(sp);
		ln.maxEnd = Math.max(ln.maxEnd, sp.endMs);
		ln.totalCost += Number(sp.agent.cost_usd) || 0;
		ln.totalMs += Math.max(0, sp.endMs - sp.startMs);
		if (sp.endMs >= ln.maxEnd) ln.latest = sp.agent;
	}
	const lanes = Array.from(laneMap.values())
		.sort((a, b) => {
			const aRun = a.latest.status === "running" ? 2 : a.latest.status === "idle" ? 1 : 0;
			const bRun = b.latest.status === "running" ? 2 : b.latest.status === "idle" ? 1 : 0;
			if (aRun !== bRun) return bRun - aRun;
			return b.maxEnd - a.maxEnd;
		})
		.slice(0, 20);

	const runningNow = new Set(spans.filter((sp) => sp.agent.status === "running" && !sp.agent.ended_at).map((sp) => sp.laneKey)).size;
	const minTs = spans.reduce((min, sp) => Math.min(min, sp.startMs), Infinity);
	const maxTs = spans.reduce((max, sp) => Math.max(max, sp.endMs), runningNow ? now : -Infinity);
	const rangeStart = lastHour ? cutoffMs : -Infinity;
	const padMs = Math.max(5_000, (maxTs - Math.max(minTs, rangeStart)) * 0.04);
	const winStart = Math.max(rangeStart, minTs - padMs);
	const winEnd = maxTs + padMs;
	const winSpan = winEnd - winStart;

	const wrap = document.createElement("div");
	wrap.className = "tl-shell";
	mountEl.appendChild(wrap);

	const mountWidth = mountEl.clientWidth || mountEl.getBoundingClientRect().width;
	const compact = mountWidth < 520;
	const GUTTER = compact ? 118 : 198;
	const baseW = Math.max(520, Math.floor(Math.min(1180, mountWidth) - GUTTER - 6));
	const CHART_W = Math.round(baseW * Math.max(1, zoom));
	const toX = (ms) => ((ms - winStart) / winSpan) * CHART_W;

	const topStrip = document.createElement("div");
	topStrip.className = "tl-top-strip";
	const topMeta = document.createElement("div");
	topMeta.className = "tl-gutter tl-top-meta";
	topMeta.style.width = `${GUTTER}px`;
	if (compact) topMeta.style.paddingInline = "8px";

	const statusCounts = { running: 0, idle: 0, done: 0, timeout: 0, error: 0, other: 0 };
	const changes = new Map();
	for (const sp of spans) {
		statusCounts[timelineStatus(sp.agent.status)]++;
		const start = Math.max(winStart, sp.startMs);
		const end = Math.min(lastHour ? now : winEnd, sp.endMs);
		if (start >= end) continue;
		changes.set(start, (changes.get(start) || 0) + 1);
		changes.set(end, (changes.get(end) || 0) - 1);
	}
	// Sweep exact half-open execution intervals regardless of their terminal status, including offscreen lanes.
	const conc = [{ t: winStart, c: 0 }];
	let peakConc = 0;
	let parallel = 0;
	for (const [t, delta] of [...changes].sort(([a], [b]) => a - b)) {
		if (!delta) continue;
		conc.push({ t, c: parallel });
		parallel += delta;
		peakConc = Math.max(peakConc, parallel);
		conc.push({ t, c: parallel });
	}
	conc.push({ t: winEnd, c: parallel });

	const buckets = 96;
	const cumCost = [];
	let maxCost = 0;
	for (let i = 0; i <= buckets; i++) {
		const t = winStart + (winSpan * i) / buckets;
		let costSoFar = 0;
		for (const sp of spans) {
			if (sp.endMs <= t) costSoFar += Number(sp.agent.cost_usd) || 0;
			else if (sp.startMs < t) {
				const frac = (t - sp.startMs) / Math.max(1, sp.endMs - sp.startMs);
				costSoFar += (Number(sp.agent.cost_usd) || 0) * frac;
			}
		}
		cumCost.push({ t, cost: costSoFar });
		maxCost = Math.max(maxCost, costSoFar);
	}

	const mTitle = document.createElement("div");
	mTitle.className = "tl-strip-title";
	mTitle.textContent = "Concurrency & Burn";
	const mSub = document.createElement("div");
	mSub.className = "tl-strip-sub";
	mSub.textContent = `Peak parallel: ${peakConc} · ${fmtCost(maxCost)} · ${fmtDur(winSpan)}`;
	const runStats = document.createElement("div");
	runStats.className = "tl-status-counts";
	const liveStat = document.createElement("span");
	liveStat.textContent = `Running now: ${runningNow}`;
	liveStat.style.color = TIMELINE_STATUS.running.color;
	runStats.appendChild(liveStat);
	for (const [state, { label, color }] of Object.entries(TIMELINE_STATUS)) {
		const count = statusCounts[state];
		if (!count || state === "running") continue;
		const stat = document.createElement("span");
		stat.textContent = `${count} ${label.toLowerCase()}`;
		stat.style.color = color;
		runStats.append(" · ", stat);
	}
	topMeta.append(mTitle, mSub, runStats);
	topStrip.appendChild(topMeta);

	const sparkScroll = document.createElement("div");
	sparkScroll.className = "tl-spark-scroll";
	const sparkH = 70;
	const sparkSvg = svgEl("svg", { width: CHART_W, height: sparkH, class: "tl-spark-svg" });
	const sDefs = svgEl("defs");
	const areaGrad = svgEl("linearGradient", { id: "conc-grad", x1: "0", y1: "0", x2: "0", y2: "1" });
	areaGrad.append(
		svgEl("stop", { offset: "0%", "stop-color": TIMELINE_STATUS.running.color, "stop-opacity": "0.34" }),
		svgEl("stop", { offset: "100%", "stop-color": TIMELINE_STATUS.running.color, "stop-opacity": "0.02" }),
	);
	sDefs.appendChild(areaGrad);
	sparkSvg.appendChild(sDefs);

	const cPts = conc.map((p) => `${toX(p.t).toFixed(1)},${(sparkH - 14 - (p.c / (peakConc || 1)) * (sparkH - 24)).toFixed(1)}`);
	sparkSvg.appendChild(svgEl("path", { d: `M 0,${sparkH - 14} L ${cPts.join(" L ")} L ${CHART_W},${sparkH - 14} Z`, fill: "url(#conc-grad)" }));
	sparkSvg.appendChild(svgEl("path", { d: `M ${cPts.join(" L ")}`, fill: "none", stroke: TIMELINE_STATUS.running.color, "stroke-width": 1.6 }));

	const costPts = cumCost.map((p, idx) => `${((idx / buckets) * CHART_W).toFixed(1)},${(sparkH - 14 - (p.cost / (maxCost || 1)) * (sparkH - 24)).toFixed(1)}`);
	sparkSvg.appendChild(svgEl("path", { d: `M ${costPts.join(" L ")}`, fill: "none", stroke: "#fbbf24", "stroke-width": 1.3, "stroke-dasharray": "3 3", opacity: "0.85" }));

	const visiblePosts = (boardEntries || []).filter((e) => {
		const t = Date.parse(e.ts);
		return !Number.isNaN(t) && t >= winStart && t <= winEnd;
	});
	for (const post of visiblePosts) {
		const px = toX(Date.parse(post.ts));
		sparkSvg.appendChild(svgEl("rect", { x: (px - 3).toFixed(1), y: 4, width: 6, height: 6, transform: `rotate(45 ${px.toFixed(1)} 7)`, fill: BOARD_EVENT_COLOR, opacity: "0.9" }));
	}

	const tickCount = Math.min(12, Math.max(5, Math.round(CHART_W / 140)));
	for (let i = 0; i <= tickCount; i++) {
		const tx = (CHART_W * i) / tickCount;
		const tVal = winStart + (winSpan * i) / tickCount;
		const lbl = svgEl("text", { x: Math.min(CHART_W - 26, Math.max(24, tx)), y: sparkH - 2, "text-anchor": "middle", fill: "#9494a3", "font-size": 9.5, "font-family": "var(--mono)" });
		lbl.textContent = shortClock(tVal);
		sparkSvg.appendChild(lbl);
	}

	if (runningNow) {
		const nx = toX(now);
		sparkSvg.appendChild(svgEl("line", { x1: nx.toFixed(1), y1: 0, x2: nx.toFixed(1), y2: sparkH - 14, stroke: TIMELINE_STATUS.running.color, "stroke-width": 1.2, "stroke-dasharray": "2 2" }));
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
	gutterCol.style.width = `${GUTTER}px`;
	const boardLaneIndexById = new Map();
	const boardKey = String(boardId || "").toLowerCase();
	lanes.forEach((ln, idx) => {
		// Board entries only identify workers by name. Don't draw ambiguous cross-repo links.
		if (!boardKey || ln.spans.some((sp) => sp.agent.board_id?.toLowerCase() === boardKey)) {
			const id = ln.id.toLowerCase();
			boardLaneIndexById.set(id, boardLaneIndexById.has(id) ? undefined : idx);
		}
		const row = document.createElement("button");
		row.type = "button";
		row.className = "tl-lane-label";
		row.title = ln.latest.cwd ? `${ln.id} · ${ln.latest.cwd}` : ln.id;
		row.style.height = `${ROW_H}px`;
		if (compact) {
			row.style.paddingInline = "8px";
			row.style.gap = "5px";
		}
		row.appendChild(createAvatarSvg(ln.id, compact ? 18 : 22));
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
		row.addEventListener("click", () => onSelectAgent?.(ln.latest.agent_id, ln.latest.run_id));
		gutterCol.appendChild(row);
	});
	body.appendChild(gutterCol);

	const trackWrap = document.createElement("div");
	trackWrap.className = "tl-track-wrap";
	const trackSvg = svgEl("svg", { width: CHART_W, height: lanesH, class: "tl-track-svg" });
	const tDefs = svgEl("defs");
	const stripe = svgEl("pattern", { id: "run-stripes", width: 10, height: 10, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" });
	stripe.appendChild(svgEl("rect", { width: 10, height: 10, fill: TIMELINE_STATUS.running.color, "fill-opacity": 0.20 }));
	stripe.appendChild(svgEl("line", { x1: 0, y1: 0, x2: 0, y2: 10, stroke: TIMELINE_STATUS.running.color, "stroke-opacity": 0.40, "stroke-width": 4 }));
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
			const status = timelineStatus(a.status);
			const isRun = status === "running";
			const stCol = TIMELINE_STATUS[status].color;

			const bg = svgEl("g", { class: "tl-bar-hit" });
			bg.appendChild(svgEl("rect", { x: x1.toFixed(1), y: by, width: bw.toFixed(1), height: bh, rx: 6, fill: isRun ? "url(#run-stripes)" : `${stCol}33`, stroke: stCol, "stroke-width": isRun ? 1.5 : 1.1 }));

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

			bg.addEventListener("click", () => onSelectAgent?.(a.agent_id, a.run_id));
			bg.addEventListener("pointerenter", (ev) => onHoverAgent?.(a, { x: ev.clientX, y: ev.clientY }));
			bg.addEventListener("pointermove", (ev) => onHoverAgent?.(a, { x: ev.clientX, y: ev.clientY }));
			bg.addEventListener("pointerleave", () => onHoverAgent?.(null, null));
			trackSvg.appendChild(bg);
		}
	});

	for (const post of visiblePosts) {
		const px = toX(Date.parse(post.ts));
		const fromIdx = boardLaneIndexById.get(String(post.sender || "").toLowerCase());
		for (const m of post.mentions || []) {
			const toIdx = boardLaneIndexById.get(String(m).toLowerCase());
			if (toIdx === undefined) continue;
			const y1 = fromIdx !== undefined ? fromIdx * ROW_H + ROW_H / 2 : 4;
			const y2 = toIdx * ROW_H + ROW_H / 2;
			const bend = Math.min(28, Math.abs(y2 - y1) * 0.25 + 8);
			trackSvg.appendChild(svgEl("path", { d: `M ${px.toFixed(1)},${y1.toFixed(1)} Q ${(px + bend).toFixed(1)},${((y1 + y2) / 2).toFixed(1)} ${px.toFixed(1)},${y2.toFixed(1)}`, fill: "none", stroke: BOARD_EVENT_COLOR, "stroke-opacity": 0.55, "stroke-width": 1.4, "pointer-events": "none" }));
			trackSvg.appendChild(svgEl("circle", { cx: px.toFixed(1), cy: y2.toFixed(1), r: 3, fill: BOARD_EVENT_COLOR, "pointer-events": "none" }));
		}
	}

	if (runningNow) {
		const nx = toX(now);
		trackSvg.appendChild(svgEl("line", { x1: nx.toFixed(1), y1: 0, x2: nx.toFixed(1), y2: lanesH, stroke: TIMELINE_STATUS.running.color, "stroke-width": 1.3, "stroke-dasharray": "3 3", "pointer-events": "none" }));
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

	let playheadClientX = null;
	const renderPlayhead = () => {
		if (playheadClientX === null) return;
		const r = trackSvg.getBoundingClientRect();
		const x = Math.max(0, Math.min(CHART_W, playheadClientX - r.left));
		playhead.setAttribute("x1", x.toFixed(1));
		playhead.setAttribute("x2", x.toFixed(1));
		sparkCursor.setAttribute("x1", x.toFixed(1));
		sparkCursor.setAttribute("x2", x.toFixed(1));
		const tMs = winStart + (x / CHART_W) * winSpan;
		const activeAtT = spans.filter((sp) => sp.startMs <= tMs && tMs < sp.endMs && (!lastHour || tMs < now)).length;
		scrubPill.textContent = `${fmtClock(tMs)} · ${activeAtT} parallel`;
		const edge = 6;
		scrubPill.style.maxWidth = `${Math.max(0, trackWrap.clientWidth - edge * 2)}px`;
		scrubPill.style.overflow = "hidden";
		scrubPill.style.textOverflow = "ellipsis";
		scrubPill.classList.remove("hidden");
		const minLeft = trackWrap.scrollLeft + edge;
		const maxLeft = trackWrap.scrollLeft + trackWrap.clientWidth - scrubPill.offsetWidth - edge;
		scrubPill.style.left = `${Math.max(minLeft, Math.min(maxLeft, x + 8))}px`;
	};
	trackWrap.addEventListener("scroll", () => {
		sparkScroll.scrollLeft = trackWrap.scrollLeft;
		renderPlayhead();
	});
	const updatePlayhead = (ev) => {
		playheadClientX = ev.clientX;
		renderPlayhead();
	};
	const hidePlayhead = () => {
		playheadClientX = null;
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

function territoryStatusDot(agent, size = 7) {
	const dot = document.createElement("span");
	dot.className = "terr-status-dot";
	dot.style.background = agent.status === "done" ? "#71717a" : statusStroke(agent.status);
	if (size !== 7) {
		dot.style.width = `${size}px`;
		dot.style.height = `${size}px`;
	}
	dot.title = (agent.status || "Unknown status").replace(/_/g, " ");
	dot.setAttribute("role", "img");
	dot.setAttribute("aria-label", dot.title);
	return dot;
}

function territoryTileStatus(block, agent, w, h) {
	block.classList.toggle("is-running", agent.status === "running");
	const sz = Math.max(1, Math.min(7, w - 2, h - 2));
	const dot = territoryStatusDot(agent, sz);
	const inset = Math.max(0, Math.min(8, (Math.min(w, h) - sz) / 2));
	dot.style.top = dot.style.right = `${inset}px`;
	block.style.paddingRight = `${inset + sz + 4}px`;
	block.appendChild(dot);
}

function territoryMetrics(agent, metric) {
	let value;
	let valLabel;
	let floor;
	if (metric === "cost") {
		value = Math.max(0, Number(agent.cost_usd) || 0);
		valLabel = fmtCost(value);
		floor = 0.005;
	} else if (metric === "duration") {
		value = Math.max(0, Number(agent.elapsed_ms) || 0);
		valLabel = fmtDur(value);
		floor = 1000;
	} else {
		value = Math.max(0, (Number(agent.turns) || 0) + (Number(agent.tool_calls) || 0) * 0.5);
		valLabel = `${agent.turns || 0}t · ${agent.tool_calls || 0} tools`;
		floor = 1;
	}
	return { agent, weight: Math.max(floor, value), value, valLabel };
}

function renderTerritoryList(container, items, { onSelectAgent, onOpenFile, onHoverAgent }) {
	const ranked = [...items].sort((a, b) => b.value - a.value);
	const max = ranked[0]?.value || 1;
	const list = document.createElement("ol");
	list.className = "terr-list";
	for (const item of ranked) {
		const { agent, path, base, valLabel, value } = item;
		const row = document.createElement("li");
		row.className = "terr-list-row";
		const main = document.createElement("button");
		main.type = "button";
		main.className = "terr-list-main";
		main.title = path ? `${path} · ${agent.agent_id}` : agent.agent_id;
		const meta = document.createElement("span");
		meta.className = "terr-list-meta";
		const label = document.createElement("span");
		label.className = "terr-list-label";
		label.textContent = base || agent.agent_id;
		const val = document.createElement("span");
		val.className = "terr-list-value";
		val.textContent = valLabel;
		meta.append(createAvatarSvg(agent.agent_id, 17, { bare: true }), territoryStatusDot(agent), label, val);
		const track = document.createElement("span");
		track.className = "terr-list-track";
		track.setAttribute("aria-hidden", "true");
		const bar = document.createElement("span");
		bar.className = "terr-list-bar";
		bar.style.width = `${100 * value / max}%`;
		track.appendChild(bar);
		main.append(meta, track);
		main.addEventListener("click", () => onSelectAgent?.(agent.agent_id, path ? "diff" : undefined, agent.run_id));
		row.appendChild(main);
		if (path) {
			const open = document.createElement("button");
			open.type = "button";
			open.className = "terr-mini-btn terr-list-open";
			open.textContent = "Open file";
			open.setAttribute("aria-label", `Open ${path}`);
			open.addEventListener("click", () => onOpenFile?.(path, agent.cwd));
			row.appendChild(open);
		}
		const hoverAgent = path ? { ...agent, _focusFile: path } : agent;
		row.addEventListener("pointerenter", (ev) => onHoverAgent?.(hoverAgent, { x: ev.clientX, y: ev.clientY }));
		row.addEventListener("pointermove", (ev) => onHoverAgent?.(hoverAgent, { x: ev.clientX, y: ev.clientY }));
		row.addEventListener("pointerleave", () => onHoverAgent?.(null, null));
		list.appendChild(row);
	}
	container.appendChild(list);
}

export function renderTerritoryView(mountEl, opts) {
	const { agents, mode, metric, workspaceKeyForAgent = workspaceKey, onSelectAgent, onOpenFile, onHoverAgent } = opts;
	const W = Math.max(260, mountEl.clientWidth - 4);
	const H = Math.max(320, mountEl.clientHeight - 56);
	const compact = W < 420;
	const savedScrollTop = mountEl.scrollTop;
	mountEl.textContent = "";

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
			const workspace = workspaceKeyForAgent(a) || workspaceKey(a);
			for (const p of paths) {
				const clean = String(p).replace(/\\/g, "/");
				const key = `${workspace}::${clean.toLowerCase()}`;
				if (byPath.has(key)) continue;
				const parts = clean.split("/");
				const dir = parts.length > 1 ? parts.slice(0, Math.min(3, parts.length - 1)).join("/") : "root";
				const base = parts[parts.length - 1] || clean;
				byPath.set(key, {
					path: clean,
					workspace,
					workspaceLabel: workspace.split("/").filter(Boolean).pop() || a.board_id || "workspace",
					dirKey: `${workspace}::${dir}`,
					dir: prettyDirBreadcrumb(dir),
					base,
					agent: a,
					weight: Math.max(1.5, (a.turns || 1) + (a.tool_calls || 0) * 0.4 + (a.status === "running" ? 12 : 0)),
				});
			}
		}
	}

	const fileOwned = Array.from(byPath.values());
	const multiWorkspace = new Set(fileOwned.map((f) => f.workspace)).size > 1;
	const needsSpendFallback = mode === "files" && fileOwned.length === 0;
	const effectiveMode = needsSpendFallback ? "spend" : mode;
	const agentItems = effectiveMode === "files" ? [] : sortedAgents.map((a) => territoryMetrics(a, needsSpendFallback ? "cost" : metric));
	let dirRects = [];
	if (!compact && effectiveMode === "files") {
		const dirMap = new Map();
		for (const f of fileOwned) {
			if (!dirMap.has(f.dirKey)) {
				const title = multiWorkspace ? `${f.workspaceLabel} · ${f.dir}` : f.dir;
				dirMap.set(f.dirKey, { dir: title, files: [], weight: 0 });
			}
			const g = dirMap.get(f.dirKey);
			g.files.push(f);
			g.weight += f.weight;
		}
		const dirGroups = Array.from(dirMap.values());
		const totalWeight = dirGroups.reduce((s, g) => s + g.weight, 0);
		// Ensure secondary workspaces/dirs never collapse into unreadable 1-letter slivers.
		const minShare = dirGroups.length > 1 && dirGroups.length <= 5 ? totalWeight * 0.14 : 0;
		const weightedGroups = dirGroups.map((g) => ({ ...g, weight: Math.max(g.weight, minShare) }));
		dirRects = computeSquarifiedTreemap(weightedGroups, 0, 0, W, H)
			.map((rect) => ({ ...rect, innerW: Math.max(0, rect.w - 14), innerH: Math.max(0, rect.h - 30) }));
	}
	const useList = compact || dirRects.some(({ innerW, innerH }) => innerW < 64 || innerH < 36);
	if (needsSpendFallback) {
		const notice = document.createElement("div");
		notice.className = "terr-notice";
		notice.textContent = "No file write scopes in current view — showing spend by agent";
		mountEl.appendChild(notice);
	}
	const container = document.createElement("div");
	container.className = "terr-canvas";
	container.style.width = `${W}px`;
	if (!useList) container.style.height = `${H}px`;
	mountEl.appendChild(container);

	if (effectiveMode !== "files" && agentItems.length === 0) {
		const empty = document.createElement("div");
		empty.className = "empty-lens";
		empty.textContent = "No worker activity yet.";
		container.appendChild(empty);
	} else if (useList) {
		const items = effectiveMode === "files"
			? fileOwned.map((f) => ({ ...f, value: f.weight, valLabel: `${Number(f.weight.toFixed(1))} score` }))
			: agentItems;
		renderTerritoryList(container, items, opts);
	} else if (effectiveMode === "files") {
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

			const fileRects = computeSquarifiedTreemap(dr.item.files, 3, 24, dr.innerW, dr.innerH);
			for (const fr of fileRects) {
				const f = fr.item;
				const a = f.agent;
				const block = document.createElement("div");
				block.className = "terr-block";
				block.title = `${f.path} · ${a.agent_id} (${a.status || "unknown"})`;
				const gap = Math.min(3, fr.w / 4, fr.h / 4);
				const w = fr.w - gap * 2;
				const h = fr.h - gap * 2;
				block.style.left = `${fr.x + gap}px`;
				block.style.top = `${fr.y + gap}px`;
				block.style.width = `${w}px`;
				block.style.height = `${h}px`;
				block.style.background = "var(--surface)";
				territoryTileStatus(block, a, w, h);

				if (fr.w > 86 && fr.h > 44) {
					const top = document.createElement("div");
					top.className = "terr-block-head";
					top.appendChild(createAvatarSvg(a.agent_id, 17, { bare: true }));
					const owner = document.createElement("span");
					owner.className = "terr-owner";
					owner.textContent = a.agent_id;
					top.appendChild(owner);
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
						onSelectAgent?.(a.agent_id, "diff", a.run_id);
					});
					actions.append(openBtn, diffBtn);
					block.appendChild(actions);
				}

				block.addEventListener("click", () => onSelectAgent?.(a.agent_id, "diff", a.run_id));
				block.addEventListener("pointerenter", (ev) => onHoverAgent?.({ ...a, _focusFile: f.path }, { x: ev.clientX, y: ev.clientY }));
				block.addEventListener("pointermove", (ev) => onHoverAgent?.({ ...a, _focusFile: f.path }, { x: ev.clientX, y: ev.clientY }));
				block.addEventListener("pointerleave", () => onHoverAgent?.(null, null));
				groupEl.appendChild(block);
			}
			container.appendChild(groupEl);
		}
	} else {
		const rects = computeSquarifiedTreemap(agentItems, 0, 0, W, H);
		for (const r of rects) {
			const a = r.item.agent;
			const block = document.createElement("div");
			block.className = "terr-block";
			block.title = `${a.agent_id} (${a.status || "unknown"}) · ${r.item.valLabel}`;
			const gap = Math.min(4, r.w / 4, r.h / 4);
			const w = r.w - gap * 2;
			const h = r.h - gap * 2;
			block.style.left = `${r.x + gap}px`;
			block.style.top = `${r.y + gap}px`;
			block.style.width = `${w}px`;
			block.style.height = `${h}px`;
			block.style.background = "var(--surface)";
			territoryTileStatus(block, a, w, h);

			const head = document.createElement("div");
			head.className = "terr-block-head";
			head.appendChild(createAvatarSvg(a.agent_id, r.h > 80 ? 22 : 17, { bare: true }));
			const nm = document.createElement("span");
			nm.className = "terr-owner";
			nm.textContent = a.agent_id;
			head.appendChild(nm);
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

			block.addEventListener("click", () => onSelectAgent?.(a.agent_id, undefined, a.run_id));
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
			chip.className = s.status === "running" ? "terr-scout-chip live" : "terr-scout-chip";
			chip.append(createAvatarSvg(s.agent_id, 15, { bare: true }), territoryStatusDot(s));
			const t = document.createElement("span");
			t.textContent = `${s.agent_id} · ${fmtCost(s.cost_usd)}`;
			chip.appendChild(t);
			chip.addEventListener("click", () => onSelectAgent?.(s.agent_id, undefined, s.run_id));
			dock.appendChild(chip);
		}
		mountEl.appendChild(dock);
	}
	mountEl.scrollTop = savedScrollTop;
}
