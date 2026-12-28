// Crisp pixel-art SVG avatars, safe pure-DOM rich Markdown renderer,
// and interactive Hive (hexagonal) & Mentions (directed) SVG graph renderers.

const SVG_NS = "http://www.w3.org/2000/svg";

const AGENT_PALETTES = [
	{ bg: "rgba(236, 72, 153, 0.16)", body: "#ec4899", hi: "#f9a8d4", dark: "#9d174d", eye: "#0a0a0c" }, // pink
	{ bg: "rgba(45, 212, 191, 0.16)", body: "#2dd4bf", hi: "#99f6e4", dark: "#115e59", eye: "#0a0a0c" }, // mint
	{ bg: "rgba(96, 165, 250, 0.16)", body: "#60a5fa", hi: "#bfdbfe", dark: "#1e40af", eye: "#0a0a0c" }, // sky
	{ bg: "rgba(167, 139, 250, 0.16)", body: "#a78bfa", hi: "#ddd6fe", dark: "#5b21b6", eye: "#0a0a0c" }, // violet
	{ bg: "rgba(251, 146, 60, 0.16)", body: "#fb923c", hi: "#fed7aa", dark: "#9a3412", eye: "#0a0a0c" }, // coral
	{ bg: "rgba(163, 230, 53, 0.16)", body: "#a3e635", hi: "#d9f99d", dark: "#3f6212", eye: "#0a0a0c" }, // lime
	{ bg: "rgba(244, 114, 182, 0.16)", body: "#f472b6", hi: "#fbcfe8", dark: "#831843", eye: "#0a0a0c" }, // rose
	{ bg: "rgba(56, 189, 248, 0.16)", body: "#38bdf8", hi: "#bae6fd", dark: "#075985", eye: "#0a0a0c" }, // cyan
];

const COORD_PALETTE = {
	bg: "rgba(251, 191, 36, 0.14)",
	body: "#f59e0b",
	hi: "#fde68a",
	dark: "#78350f",
	wing: "#e2e8f0",
	eye: "#0a0a0c",
};

// 10x10 pixel-art sprites ('.' transparent, 'B' body, 'H' highlight, 'D' dark, 'W' wing/accent, 'E' eye)
const BEE_SPRITE = [
	"...H..H...",
	"..WW..WW..",
	"..WW..WW..",
	"..BBBBBB..",
	".BBEBBDBB.",
	".BBEBBDBB.",
	".BBBBBBDB.",
	"..BBDDBB..",
	"...BBBB...",
	"..........",
];

const WORKER_SPRITES = [
	[
		"..H....H..",
		"...B..B...",
		"..BBBBBB..",
		".BBEBBBEB.",
		".BBBBBBBB.",
		".BBDDBDBB.",
		"..BBBBBB..",
		"..D....D..",
		"..........",
		"..........",
	],
	[
		"....HH....",
		"...BBBB...",
		"..BHHHHB..",
		".BBEBBBEB.",
		".BBBBBBBB.",
		".BBBBBBBB.",
		"..B.BB.B..",
		"..D....D..",
		"..........",
		"..........",
	],
	[
		"..WW..WW..",
		"..BBBBBB..",
		".BHHHHHHB.",
		".BBEBBBEB.",
		".BBBBBBBB.",
		"..BBDDBB..",
		"..B....B..",
		".D......D.",
		"..........",
		"..........",
	],
];

function hashStr(str) {
	let h = 2166136261;
	const s = String(str || "");
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}

export function getAgentPalette(agentId) {
	if (String(agentId || "").toLowerCase() === "coordinator") return COORD_PALETTE;
	return AGENT_PALETTES[hashStr(agentId) % AGENT_PALETTES.length];
}

export function svgEl(tag, attrs = {}) {
	const el = document.createElementNS(SVG_NS, tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (v !== undefined && v !== null) el.setAttribute(k, String(v));
	}
	return el;
}

export function createAvatarSvg(agentId, size = 28, opts = {}) {
	const isCoord = String(agentId || "").toLowerCase() === "coordinator";
	const pal = getAgentPalette(agentId);
	const grid = isCoord ? BEE_SPRITE : WORKER_SPRITES[hashStr(agentId) % WORKER_SPRITES.length];
	const svg = svgEl("svg", {
		width: size,
		height: size,
		viewBox: "0 0 14 14",
		"shape-rendering": "crispEdges",
		class: opts.dim ? "avatar-svg dim" : "avatar-svg",
	});
	if (!opts.bare) {
		svg.appendChild(
			svgEl("rect", {
				x: 0.5,
				y: 0.5,
				width: 13,
				height: 13,
				rx: 3,
				fill: pal.bg,
				stroke: "rgba(255,255,255,0.08)",
				"stroke-width": 0.5,
			}),
		);
	}
	const colorMap = {
		B: pal.body,
		H: pal.hi,
		D: pal.dark,
		W: pal.wing || pal.hi,
		E: pal.eye,
	};
	for (let r = 0; r < grid.length; r++) {
		const row = grid[r];
		for (let c = 0; c < row.length; c++) {
			const ch = row[c];
			if (ch === ".") continue;
			const fill = colorMap[ch];
			if (!fill) continue;
			svg.appendChild(svgEl("rect", { x: c + 2, y: r + 2, width: 1, height: 1, fill }));
		}
	}
	return svg;
}

const FILE_LIKE_RE = /^(?:[A-Za-z]:[\\/]|[\w.-]+[\\/])[\w./\\-]+(?::\d+(?:-\d+)?)?$/;

function appendInlineFormatted(parent, text, onFileClick) {
	// Tokenize inline code (`...`), bold (**...**), and @mentions cleanly without innerHTML
	const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|(?:^|(?<=[\s(\[]))@[A-Za-z0-9][A-Za-z0-9._-]{0,63})/g;
	let last = 0;
	let match;
	while ((match = tokenRe.exec(text)) !== null) {
		if (match.index > last) {
			parent.appendChild(document.createTextNode(text.slice(last, match.index)));
		}
		const tok = match[0];
		if (tok.startsWith("`") && tok.endsWith("`")) {
			const inner = tok.slice(1, -1);
			if (onFileClick && FILE_LIKE_RE.test(inner)) {
				const btn = document.createElement("button");
				btn.type = "button";
				btn.className = "md-code clickable";
				btn.textContent = inner;
				btn.title = `Open ${inner} in Antigravity`;
				btn.addEventListener("click", (ev) => {
					ev.stopPropagation();
					onFileClick(inner.replace(/:\d+(?:-\d+)?$/, ""));
				});
				parent.appendChild(btn);
			} else {
				const code = document.createElement("code");
				code.className = "md-code";
				code.textContent = inner;
				parent.appendChild(code);
			}
		} else if (tok.startsWith("**") && tok.endsWith("**")) {
			const strong = document.createElement("strong");
			strong.textContent = tok.slice(2, -2);
			parent.appendChild(strong);
		} else if (tok.startsWith("@")) {
			const badge = document.createElement("span");
			badge.className = tok.toLowerCase() === "@all" ? "md-mention all" : "md-mention";
			badge.textContent = tok;
			parent.appendChild(badge);
		}
		last = match.index + tok.length;
	}
	if (last < text.length) {
		parent.appendChild(document.createTextNode(text.slice(last)));
	}
}

export function renderRichMarkdown(container, rawText, optsOrFn) {
	const onFileClick = typeof optsOrFn === "function" ? optsOrFn : optsOrFn?.onFileClick;
	container.textContent = "";
	const str = String(rawText || "").trim();
	if (!str) return;

	const lines = str.split(/\r?\n/);
	let i = 0;
	let currentList = null;

	const flushList = () => {
		if (currentList) {
			container.appendChild(currentList);
			currentList = null;
		}
	};

	while (i < lines.length) {
		const line = lines[i];
		if (line.trim().startsWith("```")) {
			flushList();
			const codeLines = [];
			i += 1;
			while (i < lines.length && !lines[i].trim().startsWith("```")) {
				codeLines.push(lines[i]);
				i += 1;
			}
			const pre = document.createElement("pre");
			pre.className = "md-pre";
			pre.textContent = codeLines.join("\n");
			container.appendChild(pre);
			i += 1;
			continue;
		}

		const bulletMatch = line.match(/^\s*[-*•]\s+(.*)$/);
		if (bulletMatch) {
			if (!currentList) {
				currentList = document.createElement("ul");
				currentList.className = "md-ul";
			}
			const li = document.createElement("li");
			appendInlineFormatted(li, bulletMatch[1], onFileClick);
			currentList.appendChild(li);
			i += 1;
			continue;
		}

		flushList();
		if (line.trim().length === 0) {
			i += 1;
			continue;
		}

		const p = document.createElement("p");
		p.className = "md-p";
		appendInlineFormatted(p, line, onFileClick);
		container.appendChild(p);
		i += 1;
	}
	flushList();
}

export function createProgressRingSvg(value, max, size = 18, strokeColor = "#4ade80") {
	const r = 7;
	const circ = 2 * Math.PI * r;
	const frac = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
	const svg = svgEl("svg", { width: size, height: size, viewBox: "0 0 18 18", class: "prog-ring" });
	svg.appendChild(
		svgEl("circle", {
			cx: 9,
			cy: 9,
			r,
			fill: "none",
			stroke: "rgba(255,255,255,0.14)",
			"stroke-width": 2,
		}),
	);
	if (frac > 0) {
		svg.appendChild(
			svgEl("circle", {
				cx: 9,
				cy: 9,
				r,
				fill: "none",
				stroke: strokeColor,
				"stroke-width": 2,
				"stroke-linecap": "round",
				"stroke-dasharray": `${(circ * frac).toFixed(2)} ${circ.toFixed(2)}`,
				transform: "rotate(-90 9 9)",
			}),
		);
	}
	return svg;
}

// ─── Graph Renderers (Hive Hex Honeycomb + Mentions Directed Graph) ────────

const COORDINATOR = "coordinator";
const MUTED_STATUS = "#71717a";
const ACTIVE_EDGE = "#60a5fa";
const GRAPH_PADDING = 56;
const STATUS_COLORS = {
	running: "#4ade80",
	idle: "#60a5fa",
	error: "#f87171",
	auth_error: "#f87171",
	verify_failed: "#f87171",
	timeout: "#fbbf24",
	stalled: "#fbbf24",
};
const THREAD_STATUS_PRIORITY = ["error", "auth_error", "verify_failed", "timeout", "stalled", "running", "idle"];
const HEX_NORMALS = Array.from({ length: 6 }, (_, k) => [Math.cos(k * Math.PI / 3), Math.sin(k * Math.PI / 3)]);
let graphMarkerId = 0;

function idKey(id) {
	return String(id ?? "").toLowerCase();
}

function statusColor(status) {
	return Object.hasOwn(STATUS_COLORS, status) ? STATUS_COLORS[status] : MUTED_STATUS;
}

function truncateLabel(text, limit) {
	const chars = Array.from(text);
	return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : text;
}

function shortWorkerLabels(ids, limit) {
	const familyOf = (id) => id.match(/^[^-_]+[-_]/)?.[0];
	const families = new Map();
	for (const id of ids) {
		const family = familyOf(id);
		if (!family) continue;
		if (!families.has(family)) families.set(family, []);
		families.get(family).push(id);
	}
	const prefixes = new Map();
	for (const [family, members] of families) {
		if (members.length < 2) continue;
		let prefix = members[0];
		for (const id of members) {
			let i = 0;
			while (i < prefix.length && i < id.length - 1 && prefix[i] === id[i]) i++;
			prefix = prefix.slice(0, i);
		}
		prefixes.set(family, prefix.slice(0, Math.max(prefix.lastIndexOf("-"), prefix.lastIndexOf("_")) + 1));
	}
	return ids.map((id) => truncateLabel(id.slice(prefixes.get(familyOf(id))?.length ?? 0), limit));
}

function appendTitle(parent, text) {
	const title = svgEl("title");
	title.textContent = text;
	parent.appendChild(title);
}

function appendStatusMark(parent, status, x, y, radius = 2.8) {
	if (status === "done") {
		parent.appendChild(svgEl("path", {
			d: `M ${x - 3} ${y} l 2 2 l 4 -4`,
			fill: "none", stroke: MUTED_STATUS, "stroke-width": 1.5,
			"stroke-linecap": "round", "stroke-linejoin": "round",
		}));
	} else if (Object.hasOwn(STATUS_COLORS, status)) {
		parent.appendChild(svgEl("circle", { cx: x, cy: y, r: radius, fill: statusColor(status) }));
	}
}

function bindGraphNode(el, id, onSelectMember, onHoverAgent) {
	el.addEventListener("click", () => onSelectMember?.(id));
	if (onHoverAgent) {
		const hover = (ev) => onHoverAgent(id, { x: ev.clientX, y: ev.clientY });
		el.addEventListener("pointerenter", hover);
		el.addEventListener("pointermove", hover);
		el.addEventListener("pointerleave", () => onHoverAgent(null, null));
	}
}

function createGraphScene(container) {
	container.textContent = "";
	const svg = svgEl("svg", { class: "graph-svg" });
	const defs = svgEl("defs");
	const edgeLayer = svgEl("g", { "pointer-events": "none" });
	const nodeLayer = svgEl("g");
	const badgeLayer = svgEl("g", { "pointer-events": "none" });
	const labelWidths = [];
	const routeBounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
	const includePoint = ({ x, y }) => {
		routeBounds.minX = Math.min(routeBounds.minX, x);
		routeBounds.minY = Math.min(routeBounds.minY, y);
		routeBounds.maxX = Math.max(routeBounds.maxX, x);
		routeBounds.maxY = Math.max(routeBounds.maxY, y);
	};

	svg.append(defs, edgeLayer, nodeLayer, badgeLayer);
	return {
		edgeLayer,
		nodeLayer,
		badgeLayer,
		badgeBoxes: [],
		includePoint,
		arrow(color) {
			const id = `graph-arrow-${++graphMarkerId}`;
			const marker = svgEl("marker", {
				id, viewBox: "0 0 10 10", refX: 8.5, refY: 5,
				markerUnits: "userSpaceOnUse", markerWidth: 6, markerHeight: 6, orient: "auto",
			});
			marker.appendChild(svgEl("path", { d: "M 0 1.5 L 8.5 5 L 0 8.5 Z", fill: color }));
			defs.appendChild(marker);
			return `url(#${id})`;
		},
		text(parent, text, attrs, maxWidth) {
			const el = svgEl("text", { "text-anchor": "middle", ...attrs });
			el.textContent = text;
			parent.appendChild(el);
			if (maxWidth !== undefined) labelWidths.push([el, maxWidth]);
		},
		mount({ minX, minY, maxX, maxY }) {
			minX = Math.min(minX, routeBounds.minX);
			minY = Math.min(minY, routeBounds.minY);
			maxX = Math.max(maxX, routeBounds.maxX);
			maxY = Math.max(maxY, routeBounds.maxY);
			const world = {
				minX: minX - GRAPH_PADDING, minY: minY - GRAPH_PADDING,
				width: maxX - minX + 2 * GRAPH_PADDING, height: maxY - minY + 2 * GRAPH_PADDING,
			};
			svg.__worldBounds = world;
			svg.setAttribute("viewBox", `${world.minX} ${world.minY} ${world.width} ${world.height}`);
			container.appendChild(svg);
			// Measure as a batch before changing attributes to avoid per-label reflows.
			const oversized = labelWidths.filter(([label, maxWidth]) => label.getComputedTextLength?.() > maxWidth);
			for (const [label, maxWidth] of oversized) {
				label.setAttribute("textLength", maxWidth);
				label.setAttribute("lengthAdjust", "spacingAndGlyphs");
			}
			return svg;
		},
	};
}

function hexPathD({ x, y, r }) {
	const a = Math.sqrt(3) * r / 2;
	return `M ${x} ${y - r} L ${x + a} ${y - r / 2} L ${x + a} ${y + r / 2} L ${x} ${y + r} L ${x - a} ${y + r / 2} L ${x - a} ${y - r / 2} Z`;
}

function hexRayDistance(node, ux, uy) {
	const projection = Math.max(...HEX_NORMALS.map(([nx, ny]) => ux * nx + uy * ny));
	return (Math.sqrt(3) * node.r / 2 + 8) / projection;
}

function capsuleRayDistance(node, ux, uy) {
	const r = node.h / 2 + 6;
	const c = node.w / 2 - node.h / 2;
	const ax = Math.abs(ux);
	const ay = Math.abs(uy);
	return r * ax / Math.max(1e-6, ay) <= c
		? r / ay
		: c * ax + Math.sqrt(Math.max(0, r * r - c * c * uy * uy));
}

function perimeterPoint(node, toward, rayDistance) {
	const dx = toward.x - node.x;
	const dy = toward.y - node.y;
	const len = Math.hypot(dx, dy);
	const ux = dx / len;
	const uy = dy / len;
	const t = rayDistance(node, ux, uy);
	return { x: node.x + ux * t, y: node.y + uy * t };
}

const pointDist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
const mixPoint = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

function pointToSegmentDist(p, a, b) {
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy);
	return pointDist(p, mixPoint(a, b, Math.max(0, Math.min(1, t))));
}

function obstacleFor(node) {
	const { x, y, r, w, h } = node;
	// Use the hex's actual faces for rerouting: the broader chord-test circles
	// overlap in the honeycomb, even where there's a usable gap between faces.
	const apothem = r * Math.sqrt(3) / 2;
	const planes = r
		? HEX_NORMALS.map(([nx, ny]) => [nx, ny, apothem + 4])
		: [[1, 0, w / 2 + 5], [-1, 0, w / 2 + 5], [0, 1, h / 2 + 5], [0, -1, h / 2 + 5]];
	// Visibility waypoints have 4 extra units of clearance for rounding bends.
	const corners = r
		? HEX_NORMALS.map(([nx, ny]) => {
			const size = (apothem + 8) * 2 / Math.sqrt(3);
			return { x: x + ny * size, y: y - nx * size };
		})
		: [-1, 1].flatMap((sx) => [-1, 1].map((sy) => ({ x: x + sx * (w / 2 + 9), y: y + sy * (h / 2 + 9) })));
	return { node, planes, corners };
}

function planeOffset(obstacle, [nx, ny, limit], point) {
	return nx * (point.x - obstacle.node.x) + ny * (point.y - obstacle.node.y) - limit;
}

function segmentHitsObstacle(a, b, obstacle) {
	let enter = 0;
	let exit = 1;
	for (const plane of obstacle.planes) {
		const u = planeOffset(obstacle, plane, a);
		const v = planeOffset(obstacle, plane, b);
		if (u > 0 && v > 0) return false;
		if (u > 0) enter = Math.max(enter, u / (u - v));
		else if (v > 0) exit = Math.min(exit, u / (u - v));
		if (enter > exit) return false;
	}
	return true;
}

function splitBezier(points, t) {
	const left = [points[0]];
	const right = [points.at(-1)];
	while (points.length > 1) {
		points = points.slice(1).map((point, i) => mixPoint(points[i], point, t));
		left.push(points[0]);
		right.push(points.at(-1));
	}
	return [left, right.reverse()];
}

function curveClears(points, obstacle, depth = 0) {
	if (points.length === 2) return !segmentHitsObstacle(...points, obstacle);
	// A Bézier lies inside its control polygon. Split inconclusive hulls; never
	// accept an unverified curve (even if coarse sampling would miss the hit).
	if (obstacle.planes.some((plane) => points.every((p) => planeOffset(obstacle, plane, p) > 0))) return true;
	if (depth === 9 || [points[0], points.at(-1)].some((p) => obstacle.planes.every((plane) => planeOffset(obstacle, plane, p) <= 0))) return false;
	return splitBezier(points, 0.5).every((half) => curveClears(half, obstacle, depth + 1));
}

function curvedEdge(a, b, rayDistance, controls = []) {
	const first = controls[0] ?? b;
	const last = controls.at(-1) ?? a;
	const start = perimeterPoint(a, first, rayDistance);
	const end = perimeterPoint(b, last, rayDistance);
	if (controls.length && (pointDist(a, start) >= pointDist(a, first) || pointDist(b, end) >= pointDist(b, last))) return null;
	return [[start, ...controls, end]];
}

function roundedEdge(a, b, waypoints, rayDistance, radius = 20) {
	const start = perimeterPoint(a, waypoints[0], rayDistance);
	const end = perimeterPoint(b, waypoints.at(-1), rayDistance);
	if (pointDist(a, start) >= pointDist(a, waypoints[0]) || pointDist(b, end) >= pointDist(b, waypoints.at(-1))) return null;
	const points = [start, ...waypoints, end];
	const segments = [];
	let last = start;
	for (let i = 1; i < points.length - 1; i++) {
		const p = points[i];
		const before = pointDist(p, points[i - 1]);
		const after = pointDist(p, points[i + 1]);
		const trim = Math.min(radius, before * 0.42, after * 0.42);
		if (!trim) continue;
		const entry = mixPoint(p, points[i - 1], trim / before);
		const exit = mixPoint(p, points[i + 1], trim / after);
		segments.push([last, entry], [entry, p, exit]);
		last = exit;
	}
	segments.push([last, end]);
	return segments;
}

function visibilityWaypoints(a, b, blockers) {
	// A* on the padded obstacle corners. This handles staggered interior cells
	// where no single bend can reach an exterior corridor without cutting a hex.
	const points = [a, b, ...blockers.flatMap(({ corners }) => corners)];
	const costs = points.map(() => Infinity);
	const scores = costs.slice();
	const parents = [];
	costs[0] = 0;
	scores[0] = pointDist(a, b);
	while (true) {
		let i = -1;
		for (let j = 0; j < scores.length; j++) {
			if (scores[j] < (i < 0 ? Infinity : scores[i])) i = j;
		}
		if (i < 0) return [];
		if (i === 1) {
			const waypoints = [];
			for (let j = parents[1]; j !== 0; j = parents[j]) waypoints.push(points[j]);
			return waypoints.reverse();
		}
		scores[i] = Infinity;
		for (let j = 1; j < points.length; j++) {
			const cost = costs[i] + pointDist(points[i], points[j]);
			if (cost >= costs[j] || blockers.some((o) => segmentHitsObstacle(points[i], points[j], o))) continue;
			parents[j] = i;
			costs[j] = cost;
			scores[j] = cost + pointDist(points[j], b);
		}
	}
}

function createEdgeRouter(nodes, rayDistance, rowPitch) {
	const obstacles = Array.from(nodes, obstacleFor);
	const minX = Math.min(...obstacles.flatMap(({ corners }) => corners.map((p) => p.x))) - 24;
	const maxX = Math.max(...obstacles.flatMap(({ corners }) => corners.map((p) => p.x))) + 24;
	const rows = [...new Set(obstacles.map(({ node }) => node.y))].sort((a, b) => a - b);
	const rowGaps = rows.slice(1).map((y, i) => (y + rows[i]) / 2);
	return {
		obstacles,
		route(a, b, { bend = 0, variant = 0 } = {}) {
			const blockers = obstacles.filter(({ node }) => node !== a && node !== b);
			const clear = (segments) => segments && segments.every((points) => blockers.every((o) => curveClears(points, o)));
			if (a === b) {
				const normals = a.r ? [HEX_NORMALS[4], HEX_NORMALS[5], ...HEX_NORMALS.slice(0, 4)] : [[0, -1], [0, 1], [-1, 0], [1, 0]];
				for (const reach of [a.r ? 46 : 41, a.r ? 17 : 13]) {
					for (let i = 0; i < normals.length; i++) {
						const [nx, ny] = normals[(i + variant) % normals.length];
						const face = a.r ? Math.sqrt(3) * a.r / 2 : nx ? a.w / 2 : a.h / 2;
						const spread = a.r ? 38 : nx ? 10 : a.w / 3;
						const controls = [-spread, spread].map((s) => ({ x: a.x + nx * (face + reach) - ny * s, y: a.y + ny * (face + reach) + nx * s }));
						const loop = curvedEdge(a, b, rayDistance, controls);
						if (clear(loop)) return loop;
					}
				}
				return null;
			}

			const obstructed = blockers.some((o) => o.node.r
				? pointToSegmentDist(o.node, a, b) < o.node.r + 16
				: segmentHitsObstacle(a, b, o));
			const dx = b.x - a.x;
			const dy = b.y - a.y;
			const d = pointDist(a, b);
			const midX = (a.x + b.x) / 2;
			const midY = (a.y + b.y) / 2;
			const preferredSide = variant % 2 ? -1 : 1;
			const arc = (offset) => curvedEdge(a, b, rayDistance, offset
				? [{ x: midX - dy / d * offset, y: midY + dx / d * offset }]
				: []);
			if (!obstructed) {
				const direct = arc(bend || (variant % 2 ? 38 : variant ? -38 : 0));
				if (clear(direct)) return direct;
			} else if (a.r && blockers.every((o) => !segmentHitsObstacle(a, b, o))) {
				// The broad hex test also catches near misses at angled faces. Use
				// a verified shallow arc if the actual inter-cell channel is open.
				for (const offset of [26, -26, 12, -12, 44, -44, 4, -4]) {
					const route = arc(offset * preferredSide);
					if (clear(route)) return route;
				}
			}

			const side = bend && dx ? Math.sign(dx * bend) : -preferredSide;
			const laneOffset = a.r ? Math.max(a.r, b.r) + 22 : rowPitch * 0.52;
			const exterior = [minX, maxX].sort((x1, x2) => Math.abs(x1 - midX) - Math.abs(x2 - midX));
			const horizontalLane = (y) => [{ x: a.x, y }, { x: b.x, y }];
			const corridors = dy === 0 ? [horizontalLane(a.y + side * laneOffset), horizontalLane(a.y - side * laneOffset)] : [];
			if (a.r) {
				const nearGaps = rowGaps.slice().sort((y1, y2) => Math.abs(y1 - midY) - Math.abs(y2 - midY));
				for (const y of nearGaps) if (dx && y !== a.y && y !== b.y) corridors.push(horizontalLane(y));
				if (dy) for (const x of exterior) corridors.push([{ x, y: a.y }, { x, y: b.y }]);
			} else if (dy) {
				if (Math.abs(dy) === rowPitch && dx) corridors.push(horizontalLane(midY));
				// Run in the gaps immediately outside each endpoint's row. Join
				// those lanes through a clear vertical channel or the exterior.
				const y1 = a.y + Math.sign(dy) * laneOffset;
				const y2 = b.y - Math.sign(dy) * laneOffset;
				for (const x of [midX, ...exterior]) {
					if (x !== a.x && x !== b.x) corridors.push([{ x: a.x, y: y1 }, { x, y: y1 }, { x, y: y2 }, { x: b.x, y: y2 }]);
				}
			}
			for (const points of corridors) {
				const route = roundedEdge(a, b, points, rayDistance);
				if (clear(route)) return route;
			}
			for (const offset of [36, -36, 72, -72, 120, -120]) {
				const route = arc(offset);
				if (clear(route)) return route;
			}
			const waypoints = visibilityWaypoints(a, b, blockers);
			for (const radius of [18, 8, 3]) {
				if (!waypoints.length) break;
				const route = roundedEdge(a, b, waypoints, rayDistance, radius);
				if (clear(route)) return route;
			}
			// No collision-free route fits: never draw a misleading arrow through a node.
			return null;
		},
	};
}

function describeEdge(graph, segments) {
	// The control hull encloses every curve extremum, including exterior routes.
	for (const segment of segments) for (const point of segment) graph.includePoint(point);
	const xy = ({ x, y }) => `${x} ${y}`;
	const commands = segments.map(([, ...points]) => `${["L", "Q", "C"][points.length - 1]} ${points.map(xy).join(" ")}`);
	return `M ${xy(segments[0][0])} ${commands.join(" ")}`;
}

function appendEdgeBadge(graph, segments, from, to, obstacles) {
	const [senderShort, targetShort] = shortWorkerLabels([from, to], 11);
	const label = `${senderShort} → ${targetShort}`;
	const width = Array.from(label).length * 6 + 14;
	const height = 17;
	const samples = [];
	let length = 0;
	let last = segments[0][0];
	for (const segment of segments) {
		const count = segment.length === 2 ? 1 : 12;
		for (let i = 1; i <= count; i++) {
			const t = i / count;
			const point = splitBezier(segment, t)[0].at(-1);
			const nextLength = length + pointDist(last, point);
			samples.push({ segment, t, length, nextLength, count });
			length = nextLength;
			last = point;
		}
	}
	const at = (fraction) => {
		const distance = fraction * length;
		const { segment, t, length: previous, nextLength, count } = samples.find((s) => distance <= s.nextLength);
		return splitBezier(segment, t - (nextLength - distance) / Math.max(nextLength - previous, 1e-6) / count)[0].at(-1);
	};
	const midpoints = [0.5, 0.45, 0.55, 0.4, 0.6, 0.33, 0.67, 0.24, 0.76, 0.15, 0.85].map(at);
	const clearsNodes = (p) => obstacles.every((o) => o.planes.some((plane) => (
		planeOffset(o, plane, p) > Math.abs(plane[0]) * width / 2 + Math.abs(plane[1]) * height / 2
	)));
	const clearsBadges = (p) => graph.badgeBoxes.every((box) => (
		Math.abs(p.x - box.x) > (width + box.width) / 2 + 3 || Math.abs(p.y - box.y) > height + 3
	));
	const { x, y } = midpoints.find((p) => clearsBadges(p) && clearsNodes(p))
		?? midpoints.find(clearsBadges) ?? midpoints[0];
	graph.badgeBoxes.push({ x, y, width });
	graph.includePoint({ x: x - width / 2, y: y - height / 2 });
	graph.includePoint({ x: x + width / 2, y: y + height / 2 });
	const badge = svgEl("g", { class: "graph-edge-badge" });
	appendTitle(badge, `${from} → ${to}`);
	badge.appendChild(svgEl("rect", {
		x: x - width / 2, y: y - height / 2, width, height, rx: height / 2,
		fill: "#111118", stroke: ACTIVE_EDGE, "stroke-width": 1,
	}));
	graph.text(badge, label, { x, y: y + 3.2, fill: "#e4e4e7", "font-size": 9.5, "font-family": "var(--mono)" }, width - 12);
	graph.badgeLayer.appendChild(badge);
}

function appendActiveHalo(parent, tag, attrs) {
	for (const [width, opacity] of [[6, 0.16], [1.2, 0.82]]) {
		parent.appendChild(svgEl(tag, { ...attrs, class: "graph-active-halo", fill: "none", stroke: ACTIVE_EDGE, "stroke-width": width, "stroke-opacity": opacity, "pointer-events": "none" }));
	}
}

export function embedPixelSpriteInSvg(parent, agentId, x, y, size) {
	const g = svgEl("g", { transform: `translate(${x.toFixed(1)},${y.toFixed(1)})` });
	const isCoord = String(agentId || "").toLowerCase() === "coordinator";
	const pal = getAgentPalette(agentId);
	const grid = isCoord ? BEE_SPRITE : WORKER_SPRITES[hashStr(agentId) % WORKER_SPRITES.length];
	const cell = size / 10;
	const colorMap = { B: pal.body, H: pal.hi, D: pal.dark, W: pal.wing || pal.hi, E: pal.eye };
	for (let r = 0; r < grid.length; r++) {
		for (let c = 0; c < grid[r].length; c++) {
			const ch = grid[r][c];
			if (ch === ".") continue;
			const fill = colorMap[ch];
			if (!fill) continue;
			g.appendChild(
				svgEl("rect", {
					x: (c * cell).toFixed(2),
					y: (r * cell).toFixed(2),
					width: (cell + 0.1).toFixed(2),
					height: (cell + 0.1).toFixed(2),
					fill,
				}),
			);
		}
	}
	parent.appendChild(g);
}

export function renderHiveSvg(container, data) {
	const {
		threads = [], agentsById, activeStep, shouldAnimateStep, doneIds = [],
		totalTasks = 0, doneTasks = 0, onSelectMember, onHoverAgent, onExpandThread,
	} = data;
	const groups = threads.length ? threads : [{ name: "Swarm", members: [] }];
	const agents = new Map(Array.from(
		agentsById instanceof Map ? agentsById : Object.entries(agentsById ?? {}),
		([id, agent]) => [idKey(id), agent],
	));
	const legacyDone = agentsById == null ? new Set(Array.from(doneIds ?? [], idKey)) : new Set();
	const graph = createGraphScene(container);
	const { nodeLayer, edgeLayer } = graph;
	const membersById = new Map();

	const R = 112;
	const gap = 20;
	const stroke = 2.2;
	const rEff = R + (gap + stroke) / Math.sqrt(3);
	const pitchX = Math.sqrt(3) * rEff;
	const pitchY = 1.5 * rEff;
	const cols = Math.min(groups.length, groups.length <= 4 ? groups.length : groups.length <= 8 ? Math.ceil(groups.length / 2) : 4);
	const centers = groups.map((_, i) => {
		const row = Math.floor(i / cols);
		return { x: (i % cols + 0.5 * (row & 1)) * pitchX, y: row * pitchY, r: R };
	});
	const maxThreadX = centers.reduce((max, pt) => Math.max(max, pt.x), 0);
	const maxThreadY = centers[centers.length - 1].y;
	for (const pt of centers) pt.x -= maxThreadX / 2;
	const coordR = 62;
	const coord = { x: 0, y: maxThreadY + R + coordR + 48, r: coordR };
	const memberId = (member) => String(member?.agent_id ?? member?.id ?? member ?? "");
	const groupMembers = groups.map((group, i) => {
		for (const member of group.allMembers ?? group.members ?? []) {
			const key = idKey(memberId(member));
			if (key && !membersById.has(key)) membersById.set(key, centers[i]);
		}
		return (group.members ?? []).map(memberId).map((id) => {
			const key = idKey(id);
			if (key && !membersById.has(key)) membersById.set(key, centers[i]);
			const status = idKey(agents.get(key)?.status) || (legacyDone.has(key) ? "done" : "");
			return { id, status };
		});
	});
	membersById.set(COORDINATOR, coord);

	const activeNodes = new Set();
	const sender = String(activeStep?.sender ?? "");
	const from = shouldAnimateStep ? membersById.get(idKey(sender)) : undefined;
	if (from) {
		const router = createEdgeRouter([...centers, coord], hexRayDistance);
		const arrow = graph.arrow(ACTIVE_EDGE);
		const targetedIds = new Set();
		const variants = new Map();
		for (const mention of activeStep.mentions ?? []) {
			const key = idKey(mention);
			const to = key === "all" ? undefined : membersById.get(key);
			if (!to || targetedIds.has(key)) continue;
			targetedIds.add(key);
			const variant = variants.get(to) ?? 0;
			variants.set(to, variant + 1);
			const route = router.route(from, to, { variant });
			if (!route) continue;
			activeNodes.add(from);
			activeNodes.add(to);
			edgeLayer.appendChild(svgEl("path", {
				d: describeEdge(graph, route), fill: "none", stroke: ACTIVE_EDGE, "stroke-width": 1.8, "marker-end": arrow,
			}));
			appendEdgeBadge(graph, route, sender, String(mention), router.obstacles);
		}
	}

	const drawHex = (parent, pt, frac, color) => {
		const d = hexPathD(pt);
		const perim = 6 * pt.r;
		if (activeNodes.has(pt)) appendActiveHalo(parent, "path", { d: hexPathD({ ...pt, r: pt.r + 4 }) });
		parent.appendChild(svgEl("path", {
			d, fill: "#111114", stroke: color, "stroke-width": 1.4, "stroke-opacity": frac > 0 ? 0.55 : 0.85,
		}));
		if (frac > 0) {
			parent.appendChild(svgEl("path", {
				d, fill: "none", stroke: color, "stroke-width": stroke,
				"stroke-dasharray": `${perim * Math.min(1, frac)} ${perim}`,
			}));
		}
	};

	groups.forEach((group, i) => {
		const pt = centers[i];
		const { x, y } = pt;
		const members = groupMembers[i];
		const statuses = new Set(members.map(({ status }) => status));
		const total = group.totalCount ?? members.length;
		const complete = group.doneCount ?? members.filter(({ status }) => status === "done").length;
		const live = group.activeCount ?? members.filter(({ status }) => status === "running" || status === "idle").length;
		const threadStatus = THREAD_STATUS_PRIORITY.find((status) => statuses.has(status));
		const groupEl = svgEl("g");
		const name = String(group.name ?? "Swarm");
		appendTitle(groupEl, name);
		nodeLayer.appendChild(groupEl);
		drawHex(groupEl, pt, total > 0 ? complete / total : 0, statusColor(threadStatus));
		graph.text(groupEl, truncateLabel(name, 19), {
			x, y: y - 56, fill: "#f4f4f5", "font-size": 11.5, "font-weight": 700,
		}, 148);
		graph.text(groupEl, `${live ? `${live} live · ` : ""}${complete}/${total}`, {
			x, y: y - 38, fill: "#9494a3", "font-size": 10,
		}, 148);

		const visible = members.slice(0, 6);
		const labels = shortWorkerLabels(visible.map(({ id }) => id), 8);
		visible.forEach(({ id, status }, index) => {
			const mx = x + (index % 3 - 1) * 62;
			const my = y + (index < 3 ? -4 : 34);
			const member = svgEl("g", { class: "graph-node-hit" });
			appendTitle(member, id);
			bindGraphNode(member, id, onSelectMember, onHoverAgent);
			member.appendChild(svgEl("rect", { x: mx - 27, y: my - 16, width: 54, height: 36, fill: "transparent" }));
			const sprite = svgEl("g", { opacity: status === "done" ? 0.72 : undefined });
			embedPixelSpriteInSvg(sprite, id, mx - 11, my - 16, 22);
			member.appendChild(sprite);
			appendStatusMark(member, status, mx + 12, my - 11);
			graph.text(member, labels[index], {
				x: mx, y: my + 17, fill: "#a1a1aa", "font-size": 9.5, "font-family": "var(--mono)",
			}, 54);
			groupEl.appendChild(member);
		});
		if (members.length > 6) {
			const label = `+${members.length - 6} more`;
			const width = Math.min(86, 20 + 6 * label.length);
			const more = svgEl("g", {
				class: "graph-node-hit hive-more-btn", tabindex: 0, role: "button",
				"aria-label": `Show ${members.length - 6} more workers in ${name}`,
			});
			more.appendChild(svgEl("rect", {
				x: x - width / 2, y: y + 65, width, height: 18, rx: 9, fill: "#27272a",
			}));
			graph.text(more, label, { x, y: y + 77.5, fill: "#d4d4d8", "font-size": 9.5 }, width - 14);
			const expand = (ev) => {
				ev.stopPropagation();
				const rect = ev.currentTarget.getBoundingClientRect();
				const pointer = ev.type === "click" && ev.detail > 0;
				onExpandThread?.(group, {
					x: pointer ? ev.clientX : rect.x + rect.width / 2,
					y: pointer ? ev.clientY : rect.y + rect.height / 2,
					rect,
					element: ev.currentTarget,
				});
			};
			more.addEventListener("click", expand);
			more.addEventListener("keydown", (ev) => {
				if (ev.key !== "Enter" && ev.key !== " ") return;
				ev.preventDefault();
				if (!ev.repeat) expand(ev);
			});
			groupEl.appendChild(more);
		}
	});

	const coordEl = svgEl("g", { class: "graph-node-hit" });
	bindGraphNode(coordEl, COORDINATOR, onSelectMember, onHoverAgent);
	drawHex(coordEl, coord, totalTasks > 0 ? doneTasks / totalTasks : 0, MUTED_STATUS);
	embedPixelSpriteInSvg(coordEl, COORDINATOR, coord.x - 16, coord.y - 24, 32);
	graph.text(coordEl, "Coordinator", {
		x: coord.x, y: coord.y + 20, fill: "#f4f4f5", "font-size": 11.5, "font-weight": 700,
	}, 92);
	graph.text(coordEl, `${doneTasks} of ${totalTasks} done`, {
		x: coord.x, y: coord.y + 34, fill: "#9494a3", "font-size": 10,
	}, 84);
	nodeLayer.appendChild(coordEl);

	const halfWidth = maxThreadX / 2 + Math.sqrt(3) * R / 2;
	return graph.mount({ minX: -halfWidth, minY: -R, maxX: halfWidth, maxY: coord.y + coordR });
}

export function renderMentionsSvg(container, data) {
	const {
		nodes = [], stepsUpToCursor = [], activeStep, shouldAnimateStep, expandAll,
		onSelectMember, onHoverAgent,
	} = data;
	const graph = createGraphScene(container);
	const { edgeLayer, nodeLayer } = graph;
	const roster = new Map();
	for (const node of nodes) {
		const id = String(node.id ?? node.agent_id ?? node.agent?.agent_id ?? "");
		const key = idKey(id);
		if (!key || roster.has(key)) continue;
		const status = idKey(node.status ?? node.agent?.status);
		roster.set(key, { id, label: String(node.label ?? (key === COORDINATOR ? "Coordinator" : id)), status });
	}
	if (!roster.has(COORDINATOR)) roster.set(COORDINATOR, { id: COORDINATOR, label: "Coordinator", status: "" });

	const edgeKey = (from, to) => `${from}->${to}`;
	const targetsFor = (step, from) => {
		const targets = new Map();
		for (const mention of step?.mentions ?? []) {
			const key = idKey(mention);
			if (key === "all") {
				if (!expandAll) continue;
				for (const to of roster.keys()) {
					if (to !== from && !targets.has(to)) targets.set(to, true);
				}
			} else if (key) {
				targets.set(key, false);
			}
		}
		return targets;
	};

	// Accumulate historical traffic, then highlight the active step independently of those counts.
	const edgeCounts = new Map();
	for (const step of stepsUpToCursor) {
		const from = idKey(step?.sender);
		if (!from) continue;
		for (const [to, viaAll] of targetsFor(step, from)) {
			const key = edgeKey(from, to);
			const previous = edgeCounts.get(key);
			edgeCounts.set(key, { from, to, count: (previous?.count ?? 0) + 1, viaAll: (previous?.viaAll ?? true) && viaAll });
		}
	}
	const hiKeys = new Set();
	const activeFrom = shouldAnimateStep ? idKey(activeStep?.sender) : "";
	if (activeFrom) {
		for (const [to, viaAll] of targetsFor(activeStep, activeFrom)) {
			const key = edgeKey(activeFrom, to);
			hiKeys.add(key);
			if (!edgeCounts.has(key)) edgeCounts.set(key, { from: activeFrom, to, count: 1, viaAll });
		}
	}

	const nodeWidth = ({ label }) => Math.max(96, Math.min(168, 36 + Math.min(label.length, 16) * 6.5 + 10));
	const gapX = 18;
	const rowPitch = 78;
	const maxRowWidth = 740;
	const coordY = 44;
	const h = 30;
	const coord = roster.get(COORDINATOR);
	const positions = new Map([[COORDINATOR, { ...coord, x: 0, y: coordY, w: nodeWidth(coord), h }]]);
	let row = [];
	let rowWidth = 0;
	let widest = nodeWidth(coord);
	let rowY = coordY;
	const placeRow = () => {
		if (!row.length) return;
		rowY += rowPitch;
		widest = Math.max(widest, rowWidth);
		let left = -rowWidth / 2;
		for (const [key, node, w] of row) {
			positions.set(key, { ...node, x: left + w / 2, y: rowY, w, h });
			left += w + gapX;
		}
		row = [];
		rowWidth = 0;
	};
	for (const [key, node] of roster) {
		if (key === COORDINATOR) continue;
		const w = nodeWidth(node);
		if (row.length && rowWidth + gapX + w > maxRowWidth) placeRow();
		rowWidth += (row.length ? gapX : 0) + w;
		row.push([key, node, w]);
	}
	placeRow();

	const dim = "#3f3f46";
	const dimArrow = graph.arrow(dim);
	const activeArrow = graph.arrow(ACTIVE_EDGE);
	const highlighted = [];
	const activeNodes = new Set();
	const router = createEdgeRouter(positions.values(), capsuleRayDistance, rowPitch);
	for (const [key, edge] of edgeCounts) {
		const a = positions.get(edge.from);
		const b = positions.get(edge.to);
		if (!a || !b) continue;
		const isHi = hiKeys.has(key);
		const bend = edgeCounts.has(edgeKey(edge.to, edge.from)) ? 36 : 0;
		const route = router.route(a, b, { bend });
		if (!route) continue;
		const start = route[0][0];
		const d = describeEdge(graph, route);
		const thickness = Math.min(4.5, 1.3 + edge.count * 0.55);
		const path = svgEl("path", {
			d, fill: "none", stroke: isHi ? ACTIVE_EDGE : dim,
			"stroke-width": isHi ? Math.max(2.2, thickness) : thickness,
			"stroke-dasharray": edge.viaAll ? "4 4" : undefined,
			"marker-end": isHi ? activeArrow : dimArrow,
		});
		if (isHi) {
			activeNodes.add(a);
			activeNodes.add(b);
			highlighted.push(path, svgEl("circle", { cx: start.x, cy: start.y, r: 3, fill: ACTIVE_EDGE }));
			appendEdgeBadge(graph, route, a.id, b.id, router.obstacles);
		} else edgeLayer.appendChild(path);
	}
	edgeLayer.append(...highlighted);

	for (const position of positions.values()) {
		const { id, label, status, x, y, w } = position;
		const left = x - w / 2;
		const node = svgEl("g", { class: "graph-node-hit" });
		appendTitle(node, id);
		bindGraphNode(node, id, onSelectMember, onHoverAgent);
		if (activeNodes.has(position)) appendActiveHalo(node, "rect", { x: left - 3, y: y - h / 2 - 3, width: w + 6, height: h + 6, rx: h / 2 + 3 });
		node.appendChild(svgEl("rect", {
			x: left, y: y - h / 2, width: w, height: h, rx: h / 2,
			fill: "#0f0f12", stroke: statusColor(status), "stroke-width": 1.5,
		}));
		const sprite = svgEl("g", { opacity: status === "done" ? 0.72 : undefined });
		embedPixelSpriteInSvg(sprite, id, left + 8, y - 8, 16);
		node.appendChild(sprite);
		appendStatusMark(node, status, left + w - 12, y, 3);
		graph.text(node, truncateLabel(label, 16), {
			x: x + 5, y: y + 4, fill: status === "done" ? "#a1a1aa" : "#f4f4f5",
			"font-size": 11, "font-weight": status === "running" ? 700 : 500,
		}, w - 46);
		nodeLayer.appendChild(node);
	}

	return graph.mount({ minX: -widest / 2, minY: coordY - h / 2, maxX: widest / 2, maxY: rowY + h / 2 });
}

/**
 * Bruls-Huizing-van Wijk squarified treemap layout.
 * @param {Array<{weight: number}>} items
 * @param {number} x
 * @param {number} y
 * @param {number} w
 * @param {number} h
 * @returns {Array<{item: any, x: number, y: number, w: number, h: number}>}
 */
export function computeSquarifiedTreemap(items, x, y, w, h) {
	if (!Array.isArray(items) || items.length === 0 || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return [];
	const weighted = items.map((item) => {
		const weight = Number(item.weight ?? 1);
		return { item, weight: Number.isFinite(weight) ? Math.max(0, weight) : 0 };
	});
	// Normalize first so the total cannot overflow. The floor is relative to that
	// total, preserving the layout across units even for small/zero-weight tail items.
	const maxWeight = weighted.reduce((max, entry) => Math.max(max, entry.weight), 0);
	for (const entry of weighted) entry.weight = maxWeight ? entry.weight / maxWeight : 1;
	const floor = weighted.reduce((sum, entry) => sum + entry.weight, 0) * 1e-9;
	for (const entry of weighted) entry.weight = Math.max(floor, entry.weight);
	weighted.sort((a, b) => b.weight - a.weight);
	const suffix = new Array(weighted.length + 1).fill(0);
	for (let i = weighted.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1] + weighted[i].weight;
	const areaScale = (w * h) / suffix[0];
	const scaled = weighted.map(({ item, weight }) => ({ item, weight, area: weight * areaScale }));

	const out = [];
	let rx = x;
	let ry = y;
	let rw = w;
	let rh = h;
	let idx = 0;

	function worstRatio(row, shortSide) {
		if (row.length === 0 || shortSide <= 0) return Infinity;
		let sum = 0;
		let maxA = 0;
		let minA = Infinity;
		for (const r of row) {
			sum += r.area;
			if (r.area > maxA) maxA = r.area;
			if (r.area < minA) minA = r.area;
		}
		if (sum <= 0 || minA <= 0) return Infinity;
		const s2 = shortSide * shortSide;
		return Math.max((s2 * maxA) / (sum * sum), (sum * sum) / (s2 * minA));
	}

	function layoutRow(row, remainingWeight, lastRow) {
		const rowWeight = row.reduce((sum, entry) => sum + entry.weight, 0);
		const stripFraction = lastRow ? 1 : Math.min(1, rowWeight / remainingWeight);
		const vertical = rw >= rh;
		const stripSize = (vertical ? rw : rh) * stripFraction;
		const side = vertical ? rh : rw;
		let offset = 0;
		for (const [i, entry] of row.entries()) {
			const length = side * entry.weight / rowWeight;
			const size = i === row.length - 1 ? side - offset : Math.min(length, side - offset);
			out.push(vertical
				? { item: entry.item, x: rx, y: ry + offset, w: stripSize, h: size }
				: { item: entry.item, x: rx + offset, y: ry, w: size, h: stripSize });
			offset += size;
		}
		if (vertical) {
			rx += stripSize;
			rw -= stripSize;
		} else {
			ry += stripSize;
			rh -= stripSize;
		}
	}

	while (idx < scaled.length) {
		const shortSide = Math.min(rw, rh);
		const remainingWeight = suffix[idx];
		const row = [scaled[idx++]];
		let bestWorst = worstRatio(row, shortSide);
		while (idx < scaled.length) {
			const candidate = [...row, scaled[idx]];
			const nextWorst = worstRatio(candidate, shortSide);
			if (nextWorst <= bestWorst) {
				row.push(scaled[idx++]);
				bestWorst = nextWorst;
			} else {
				break;
			}
		}
		layoutRow(row, remainingWeight, idx === scaled.length);
	}
	return out;
}
