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

export function createMemberPill(agentId, onClick) {
	const btn = document.createElement("button");
	btn.type = "button";
	btn.className = "member-pill";
	btn.appendChild(createAvatarSvg(agentId, 16, { bare: true }));
	const span = document.createElement("span");
	span.textContent = agentId;
	btn.appendChild(span);
	if (onClick) {
		btn.addEventListener("click", (ev) => {
			ev.stopPropagation();
			onClick(agentId);
		});
	}
	return btn;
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

export function renderRichMarkdown(container, rawText, opts = {}) {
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
			appendInlineFormatted(li, bulletMatch[1], opts.onFileClick);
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
		appendInlineFormatted(p, line, opts.onFileClick);
		container.appendChild(p);
		i += 1;
	}
	flushList();
}

export function createProgressRingSvg(done, total, size = 18) {
	const r = 7;
	const circ = 2 * Math.PI * r;
	const frac = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0;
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
				stroke: "#4ade80",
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

function hexPoints(cx, cy, r) {
	const pts = [];
	for (let k = 0; k < 6; k++) {
		const angle = ((60 * k - 90) * Math.PI) / 180;
		pts.push([cx + r * Math.cos(angle), cy + r * Math.sin(angle)]);
	}
	return pts;
}

function hexPathD(pts) {
	return `${pts.map(([x, y], idx) => `${idx === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ")} Z`;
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
	container.textContent = "";
	const { threads, activeStep, doneIds, totalTasks, doneTasks, onSelectMember } = data;
	const groupList = threads.length > 0 ? threads.slice(0, 6) : [{ name: "Swarm", members: [] }];

	const W = 720;
	const hexR = groupList.length <= 2 ? 78 : 66;
	const coordCx = W / 2;
	const topY = 98;
	const coordCy = topY + hexR * 1.98;
	const H = coordCy + hexR + 34;

	const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "graph-svg" });
	const defs = svgEl("defs");
	const markerBlue = svgEl("marker", {
		id: "arrow-blue",
		viewBox: "0 0 10 10",
		refX: 8,
		refY: 5,
		markerWidth: 6,
		markerHeight: 6,
		orient: "auto-start-reverse",
	});
	markerBlue.appendChild(svgEl("path", { d: "M 0 1.5 L 8.5 5 L 0 8.5 z", fill: "#60a5fa" }));
	defs.appendChild(markerBlue);
	svg.appendChild(defs);

	const memberCoords = new Map();
	memberCoords.set("coordinator", { x: coordCx, y: coordCy - 10 });

	const drawHex = (cx, cy, r, frac, label, sublabel) => {
		const pts = hexPoints(cx, cy, r);
		const d = hexPathD(pts);
		const perim = 6 * r;
		svg.appendChild(
			svgEl("path", {
				d,
				fill: "#111114",
				stroke: "rgba(255,255,255,0.10)",
				"stroke-width": 1.4,
			}),
		);
		if (frac > 0) {
			svg.appendChild(
				svgEl("path", {
					d,
					fill: "none",
					stroke: "#4ade80",
					"stroke-width": 2.2,
					"stroke-dasharray": `${(perim * frac).toFixed(1)} ${perim.toFixed(1)}`,
				}),
			);
		}
		if (label) {
			const t = svgEl("text", {
				x: cx,
				y: cy - r + 26,
				"text-anchor": "middle",
				fill: "#e4e4e7",
				"font-size": 11,
				"font-weight": 700,
			});
			t.textContent = label.length > 20 ? `${label.slice(0, 19)}…` : label;
			svg.appendChild(t);
		}
		if (sublabel) {
			const st = svgEl("text", {
				x: cx,
				y: cy - r + 40,
				"text-anchor": "middle",
				fill: "#71717a",
				"font-size": 10,
			});
			st.textContent = sublabel;
			svg.appendChild(st);
		}
	};

	// Upper thread hexes
	const spacing = Math.min(hexR * 2.08, (W - 140) / Math.max(1, groupList.length));
	const startX = W / 2 - ((groupList.length - 1) * spacing) / 2;

	groupList.forEach((grp, idx) => {
		const cx = startX + idx * spacing;
		const cy = topY;
		const members = grp.members || [];
		const grpDone = members.filter((m) => doneIds.has(m)).length;
		const frac = members.length > 0 ? grpDone / members.length : 0;
		drawHex(cx, cy, hexR, frac, grp.name, `${grpDone}/${members.length}`);

		const cols = Math.min(3, Math.max(1, members.length));
		const gapX = 36;
		members.slice(0, 6).forEach((m, mi) => {
			const row = Math.floor(mi / cols);
			const col = mi % cols;
			const rowCount = Math.min(cols, members.length - row * cols);
			const mx = cx - ((rowCount - 1) * gapX) / 2 + col * gapX;
			const my = cy + 6 + row * 34;
			memberCoords.set(m.toLowerCase(), { x: mx, y: my });

			const mg = svgEl("g", { class: "graph-node-hit" });
			mg.addEventListener("click", () => onSelectMember?.(m));
			embedPixelSpriteInSvg(mg, m, mx - 11, my - 11, 22);
			if (doneIds.has(m)) {
				mg.appendChild(svgEl("circle", { cx: mx + 10, cy: my - 9, r: 2.5, fill: "#4ade80" }));
			}
			const lbl = svgEl("text", {
				x: mx,
				y: my + 18,
				"text-anchor": "middle",
				fill: "#a1a1aa",
				"font-size": 9.5,
			});
			lbl.textContent = m.length > 10 ? `${m.slice(0, 9)}…` : m;
			mg.appendChild(lbl);
			svg.appendChild(mg);
		});
	});

	// Coordinator hex at bottom
	const overallFrac = totalTasks > 0 ? doneTasks / totalTasks : 0;
	drawHex(coordCx, coordCy, hexR, overallFrac, "", "");
	const coordG = svgEl("g", { class: "graph-node-hit" });
	embedPixelSpriteInSvg(coordG, "coordinator", coordCx - 16, coordCy - 24, 32);
	const cTitle = svgEl("text", {
		x: coordCx,
		y: coordCy + 20,
		"text-anchor": "middle",
		fill: "#f4f4f5",
		"font-size": 11.5,
		"font-weight": 700,
	});
	cTitle.textContent = "Coordinator";
	const cSub = svgEl("text", {
		x: coordCx,
		y: coordCy + 34,
		"text-anchor": "middle",
		fill: "#71717a",
		"font-size": 10,
	});
	cSub.textContent = `${doneTasks} of ${totalTasks} done`;
	coordG.append(cTitle, cSub);
	svg.appendChild(coordG);

	// Curved blue message arc for the active scrubbed step
	if (activeStep) {
		const fromKey = String(activeStep.sender || "coordinator").toLowerCase();
		const fromPt = memberCoords.get(fromKey) || memberCoords.get("coordinator");
		const targets =
			activeStep.mentions && activeStep.mentions.length > 0
				? activeStep.mentions.filter((m) => m !== "all")
				: [fromKey === "coordinator" ? "" : "coordinator"];
		for (const rawT of targets.slice(0, 3)) {
			if (!rawT) continue;
			const toPt = memberCoords.get(rawT.toLowerCase());
			if (!toPt || (toPt.x === fromPt.x && toPt.y === fromPt.y)) continue;
			const midX = (fromPt.x + toPt.x) / 2 + 24;
			const midY = (fromPt.y + toPt.y) / 2;
			svg.appendChild(
				svgEl("path", {
					d: `M ${fromPt.x.toFixed(1)},${fromPt.y.toFixed(1)} Q ${midX.toFixed(1)},${midY.toFixed(1)} ${toPt.x.toFixed(1)},${toPt.y.toFixed(1)}`,
					fill: "none",
					stroke: "#60a5fa",
					"stroke-width": 1.8,
					"marker-end": "url(#arrow-blue)",
				}),
			);
			svg.appendChild(svgEl("circle", { cx: fromPt.x, cy: fromPt.y, r: 2.8, fill: "#60a5fa" }));
		}
	}

	container.appendChild(svg);
	return svg;
}

export function renderMentionsSvg(container, data) {
	container.textContent = "";
	const { nodes, stepsUpToCursor, activeStep, hideInactive, expandAll, onSelectMember } = data;

	// Tally edges up to scrubbed cursor
	const edgeCounts = new Map(); // "a->b" -> { from, to, count, viaAll }
	const activeSet = new Set();
	for (const st of stepsUpToCursor) {
		const from = String(st.sender || "coordinator").toLowerCase();
		activeSet.add(from);
		const mentions = Array.isArray(st.mentions) ? st.mentions.map((m) => m.toLowerCase()) : [];
		const targets = [];
		for (const m of mentions) {
			if (m === "all") {
				if (expandAll) {
					for (const n of nodes) {
						if (n.id.toLowerCase() !== from) targets.push({ to: n.id.toLowerCase(), viaAll: true });
					}
				}
			} else {
				targets.push({ to: m, viaAll: false });
			}
		}
		for (const t of targets) {
			activeSet.add(t.to);
			const key = `${from}->${t.to}`;
			const cur = edgeCounts.get(key) || { from, to: t.to, count: 0, viaAll: t.viaAll };
			cur.count += 1;
			if (!t.viaAll) cur.viaAll = false;
			edgeCounts.set(key, cur);
		}
	}

	const visibleNodes = hideInactive
		? nodes.filter((n) => activeSet.has(n.id.toLowerCase()))
		: nodes;
	const nodeList = visibleNodes.length > 0 ? visibleNodes : [{ id: "coordinator", active: true }];

	const W = 720;
	const H = 230;
	const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "graph-svg" });
	const defs = svgEl("defs");
	const makeArrow = (id, color) => {
		const mk = svgEl("marker", {
			id,
			viewBox: "0 0 10 10",
			refX: 8,
			refY: 5,
			markerWidth: 6,
			markerHeight: 6,
			orient: "auto-start-reverse",
		});
		mk.appendChild(svgEl("path", { d: "M 0 1.5 L 8.5 5 L 0 8.5 z", fill: color }));
		return mk;
	};
	defs.append(makeArrow("m-dim", "#3f3f46"), makeArrow("m-hi", "#f4f4f5"));
	svg.appendChild(defs);

	// Layout: Coordinator centered at top; workers spaced evenly along bottom row
	const coords = new Map();
	const coordNode = nodeList.find((n) => n.id.toLowerCase() === "coordinator");
	const others = nodeList.filter((n) => n.id.toLowerCase() !== "coordinator");
	if (coordNode) coords.set("coordinator", { x: W / 2, y: 42 });
	const rowY = coordNode ? 174 : 115;
	const span = Math.min(540, Math.max(200, others.length * 165));
	const startX = W / 2 - (others.length > 1 ? span / 2 : 0);
	others.forEach((n, idx) => {
		const x = others.length > 1 ? startX + (idx * span) / (others.length - 1) : W / 2;
		coords.set(n.id.toLowerCase(), { x, y: rowY });
	});

	// Identify active step's highlighted edge(s)
	const hiKeys = new Set();
	if (activeStep) {
		const from = String(activeStep.sender || "coordinator").toLowerCase();
		for (const m of activeStep.mentions || []) {
			const ml = m.toLowerCase();
			if (ml === "all") {
				if (expandAll) {
					for (const n of nodeList) {
						if (n.id.toLowerCase() !== from) hiKeys.add(`${from}->${n.id.toLowerCase()}`);
					}
				}
			} else {
				hiKeys.add(`${from}->${ml}`);
			}
		}
	}

	// Draw edges
	for (const [key, e] of edgeCounts.entries()) {
		const a = coords.get(e.from);
		const b = coords.get(e.to);
		if (!a || !b) continue;
		const isHi = hiKeys.has(key);
		const reverseExists = edgeCounts.has(`${e.to}->${e.from}`);
		const dx = b.x - a.x;
		const dy = b.y - a.y;
		const len = Math.hypot(dx, dy) || 1;
		const nx = -dy / len;
		const ny = dx / len;
		const bend = reverseExists ? 26 : 12;
		const pad = 24;
		const sx = a.x + (dx / len) * pad;
		const sy = a.y + (dy / len) * pad;
		const ex = b.x - (dx / len) * pad;
		const ey = b.y - (dy / len) * pad;
		const cx = (sx + ex) / 2 + nx * bend;
		const cy = (sy + ey) / 2 + ny * bend;

		const sw = Math.min(4.5, 1.3 + e.count * 0.55);
		svg.appendChild(
			svgEl("path", {
				d: `M ${sx.toFixed(1)},${sy.toFixed(1)} Q ${cx.toFixed(1)},${cy.toFixed(1)} ${ex.toFixed(1)},${ey.toFixed(1)}`,
				fill: "none",
				stroke: isHi ? "#f4f4f5" : "#3f3f46",
				"stroke-width": isHi ? Math.max(2.2, sw) : sw,
				"stroke-dasharray": e.viaAll ? "4 4" : undefined,
				"marker-end": isHi ? "url(#m-hi)" : "url(#m-dim)",
			}),
		);
		if (isHi) {
			svg.appendChild(svgEl("circle", { cx: sx, cy: sy, r: 3, fill: "#f4f4f5" }));
		}
	}

	// Draw pill nodes
	for (const n of nodeList) {
		const pt = coords.get(n.id.toLowerCase());
		if (!pt) continue;
		const label = n.id.length > 16 ? `${n.id.slice(0, 15)}…` : n.id;
		const pillW = Math.max(92, label.length * 7.2 + 34);
		const pillH = 28;
		const ng = svgEl("g", { class: "graph-node-hit" });
		ng.addEventListener("click", () => onSelectMember?.(n.id));
		const isAlive = n.active || n.id.toLowerCase() === "coordinator";
		ng.appendChild(
			svgEl("rect", {
				x: (pt.x - pillW / 2).toFixed(1),
				y: (pt.y - pillH / 2).toFixed(1),
				width: pillW.toFixed(1),
				height: pillH,
				rx: pillH / 2,
				fill: "#0f0f12",
				stroke: isAlive ? "#e4e4e7" : "rgba(255,255,255,0.28)",
				"stroke-width": isAlive ? 1.5 : 1.1,
				"stroke-dasharray": isAlive ? undefined : "3 3",
			}),
		);
		embedPixelSpriteInSvg(ng, n.id, pt.x - pillW / 2 + 8, pt.y - 8, 16);
		const txt = svgEl("text", {
			x: pt.x + 8,
			y: pt.y + 4,
			"text-anchor": "middle",
			fill: isAlive ? "#f4f4f5" : "#a1a1aa",
			"font-size": 11,
			"font-weight": isAlive ? 700 : 500,
		});
		txt.textContent = label;
		ng.appendChild(txt);
		svg.appendChild(ng);
	}

	container.appendChild(svg);
	return svg;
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
	if (!Array.isArray(items) || items.length === 0 || w <= 1 || h <= 1) return [];
	const weighted = items
		.map((item) => ({ item, weight: Math.max(0.01, Number(item.weight) || 1) }))
		.sort((a, b) => b.weight - a.weight);
	const total = weighted.reduce((acc, it) => acc + it.weight, 0);
	const areaScale = (w * h) / (total || 1);
	const scaled = weighted.map((it) => ({ item: it.item, area: it.weight * areaScale }));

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

	function layoutRow(row) {
		const rowArea = row.reduce((acc, r) => acc + r.area, 0);
		if (rw >= rh) {
			// Vertical strip on left
			const stripW = rh > 0 ? rowArea / rh : 0;
			let cy = ry;
			for (const r of row) {
				const ch = stripW > 0 ? r.area / stripW : 0;
				out.push({ item: r.item, x: rx, y: cy, w: Math.max(0, stripW), h: Math.max(0, ch) });
				cy += ch;
			}
			rx += stripW;
			rw = Math.max(0, rw - stripW);
		} else {
			// Horizontal strip on top
			const stripH = rw > 0 ? rowArea / rw : 0;
			let cx = rx;
			for (const r of row) {
				const cw = stripH > 0 ? r.area / stripH : 0;
				out.push({ item: r.item, x: cx, y: ry, w: Math.max(0, cw), h: Math.max(0, stripH) });
				cx += cw;
			}
			ry += stripH;
			rh = Math.max(0, rh - stripH);
		}
	}

	while (idx < scaled.length) {
		const shortSide = Math.min(rw, rh);
		if (shortSide <= 0.5) break;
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
		layoutRow(row);
	}
	return out;
}
