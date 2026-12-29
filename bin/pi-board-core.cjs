"use strict";

// Shared lock-free byte-offset swarm board storage & parsing core.
// Single source of truth used by pi-mcp.cjs, pi-mcp-policy.cjs, pi-watch.cjs,
// and agent/extensions/board.ts (eliminates schema & limit drift across tools).

const { closeSync, existsSync, openSync, readSync, statSync } = require("node:fs");
const { join } = require("node:path");

const MAX_BOARD_MESSAGE_BYTES = 8_192;
const MAX_BOARD_READ_LIMIT = 100;
const DEFAULT_BOARD_READ_LIMIT = 40;
const MAX_UI_BOARD_READ_LIMIT = 500;
const DEFAULT_UI_BOARD_READ_LIMIT = 200;
const MAX_BOARD_WINDOW_BYTES = 512 * 1024;
const VALID_BOARD_KINDS = new Set(["brief", "message", "status", "blocker", "handoff", "result", "steer", "system"]);
const VALID_LOCK_ACTIONS = new Set(["claim", "release"]);
const SAFE_FACT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_SHA_RE = /^[A-Za-z0-9._-]{4,64}$/;
const MAX_FACT_FILES = 16;
const MAX_FACT_METRICS = 16;
const URGENT_TEXT_RE = /(?:\[(?:BLOCKED|BLOCKER|QUESTION|HELP|URGENT)\]|^\s*(?:BLOCKED|BLOCKER|QUESTION|URGENT)\s*:)/i;
const URGENT_CAPS_RE = /\bURGENT\b/;
const HANDOFF_TEXT_RE = /\[HANDOFF\]/i;
const STATUS_TEXT_RE = /\[(?:STATUS|CLAIM|FREE|FYI)\]/i;
const LOCK_TOKEN_RE = /\b([A-Z][A-Z0-9_]{1,39})_(CLAIM|FREE|RELEASE)\b/g;
const PROTOCOL_PREFIX_RE = /^\s*(?:\[?PROTO:V-WIRE\/1\]?|V-WIRE\/1)\s*(?:\|\s*)?/i;
const SNAKE_PIPE_PROSE_RE = /[A-Za-z0-9]+_[A-Za-z0-9]+_[A-Za-z0-9]+\|/;
const MD_HEADER_RE = /^#{1,3}\s/m;
const FENCED_CODE_RE = /```[\s\S]*?```/g;
const INLINE_CODE_RE = /`[^`\n]+`/g;
const MENTION_RE = /(?:^|[^A-Za-z0-9_@])@([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?![A-Za-z0-9._/-])/g;
const IGNORED_MENTION_RE = /^(?:0x[0-9a-f]+|\d+)$/i;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getBoardFilePath(fleetHome, boardId) {
  return join(fleetHome, "boards", `${boardId}.jsonl`);
}

function normalizeMentionToken(raw) {
  return String(raw || "").trim().toLowerCase().replace(/\.+$/, "");
}

function stripCodeSpans(text) {
  return String(text || "").replace(FENCED_CODE_RE, " ").replace(INLINE_CODE_RE, " ");
}

function validateBoardFacts(raw) {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isPlainObject(raw)) return { ok: false, error: "facts must be a JSON object" };
  const out = {};

  if (raw.sha !== undefined) {
    if (typeof raw.sha !== "string" || !SAFE_SHA_RE.test(raw.sha.trim())) {
      return { ok: false, error: "facts.sha must be 4-64 ASCII alphanumeric/._- characters" };
    }
    out.sha = raw.sha.trim();
  }

  if (raw.tests !== undefined) {
    if (typeof raw.tests !== "string" || !raw.tests.trim() || raw.tests.trim().length > 160) {
      return { ok: false, error: "facts.tests must be a non-empty string (<= 160 chars)" };
    }
    out.tests = raw.tests.trim();
  }

  if (raw.files !== undefined) {
    if (!Array.isArray(raw.files) || raw.files.length > MAX_FACT_FILES) {
      return { ok: false, error: `facts.files must be an array of at most ${MAX_FACT_FILES} strings` };
    }
    const files = [];
    for (let i = 0; i < raw.files.length; i++) {
      if (typeof raw.files[i] !== "string" || !raw.files[i].trim() || raw.files[i].trim().length > 260) {
        return { ok: false, error: `facts.files[${i}] must be a non-empty string (<= 260 chars)` };
      }
      const f = raw.files[i].trim();
      if (!files.includes(f)) files.push(f);
    }
    if (files.length > 0) out.files = files;
  }

  if (raw.metrics !== undefined) {
    if (!isPlainObject(raw.metrics)) {
      return { ok: false, error: "facts.metrics must be a JSON object of scalar values" };
    }
    const entries = Object.entries(raw.metrics);
    if (entries.length > MAX_FACT_METRICS) {
      return { ok: false, error: `facts.metrics exceeds maximum of ${MAX_FACT_METRICS} keys` };
    }
    const metrics = {};
    for (const [k, v] of entries) {
      if (!SAFE_FACT_KEY_RE.test(k)) {
        return { ok: false, error: `facts.metrics key "${k}" must match ${SAFE_FACT_KEY_RE.source}` };
      }
      if (typeof v === "number") {
        if (!Number.isFinite(v)) return { ok: false, error: `facts.metrics.${k} must be a finite number` };
        metrics[k] = v;
      } else if (typeof v === "boolean") {
        metrics[k] = v;
      } else if (typeof v === "string" && v.trim().length > 0 && v.trim().length <= 120) {
        metrics[k] = v.trim();
      } else {
        return { ok: false, error: `facts.metrics.${k} must be a non-empty string (<= 120 chars), finite number, or boolean` };
      }
    }
    if (Object.keys(metrics).length > 0) out.metrics = metrics;
  }

  if (raw.lock !== undefined) {
    if (!isPlainObject(raw.lock)) {
      return { ok: false, error: "facts.lock must be an object with { resource, action }" };
    }
    const res = typeof raw.lock.resource === "string" ? raw.lock.resource.trim().toLowerCase() : "";
    if (!res || !SAFE_FACT_KEY_RE.test(res)) {
      return { ok: false, error: "facts.lock.resource must be a valid identifier (1-64 ASCII chars)" };
    }
    const action = typeof raw.lock.action === "string" ? raw.lock.action.trim().toLowerCase() : "";
    if (!VALID_LOCK_ACTIONS.has(action)) {
      return { ok: false, error: 'facts.lock.action must be "claim" or "release"' };
    }
    out.lock = { resource: res, action };
  }

  return { ok: true, value: Object.keys(out).length > 0 ? out : undefined };
}

function sanitizeBoardFacts(raw) {
  if (!isPlainObject(raw)) return undefined;
  const out = {};
  if (typeof raw.sha === "string" && SAFE_SHA_RE.test(raw.sha.trim())) out.sha = raw.sha.trim();
  if (typeof raw.tests === "string" && raw.tests.trim() && raw.tests.trim().length <= 160) out.tests = raw.tests.trim();
  if (Array.isArray(raw.files)) {
    const files = [];
    for (const item of raw.files) {
      if (files.length >= MAX_FACT_FILES) break;
      if (typeof item === "string" && item.trim() && item.trim().length <= 260) {
        const clean = item.trim();
        if (!files.includes(clean)) files.push(clean);
      }
    }
    if (files.length > 0) out.files = files;
  }
  if (isPlainObject(raw.metrics)) {
    const metrics = {};
    let count = 0;
    for (const [k, v] of Object.entries(raw.metrics)) {
      if (count >= MAX_FACT_METRICS) break;
      if (!SAFE_FACT_KEY_RE.test(k)) continue;
      if ((typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean") {
        metrics[k] = v;
        count += 1;
      } else if (typeof v === "string" && v.trim() && v.trim().length <= 120) {
        metrics[k] = v.trim();
        count += 1;
      }
    }
    if (count > 0) out.metrics = metrics;
  }
  if (isPlainObject(raw.lock)) {
    const res = typeof raw.lock.resource === "string" ? raw.lock.resource.trim().toLowerCase() : "";
    const action = typeof raw.lock.action === "string" ? raw.lock.action.trim().toLowerCase() : "";
    if (res && SAFE_FACT_KEY_RE.test(res) && VALID_LOCK_ACTIONS.has(action)) {
      out.lock = { resource: res, action };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function inferLockFromMessage(message) {
  const clean = stripCodeSpans(message);
  LOCK_TOKEN_RE.lastIndex = 0;
  const byResource = new Map();
  let match = LOCK_TOKEN_RE.exec(clean);
  while (match !== null) {
    const resource = match[1].toLowerCase();
    const action = match[2].toUpperCase() === "CLAIM" ? "claim" : "release";
    if (!byResource.has(resource)) byResource.set(resource, new Set());
    byResource.get(resource).add(action);
    match = LOCK_TOKEN_RE.exec(clean);
  }
  if (byResource.size !== 1) return undefined;
  const [[resource, actions]] = byResource.entries();
  if (actions.size !== 1) return undefined;
  return { resource, action: Array.from(actions)[0] };
}

function inferBoardMetadata(message, explicitKind, explicitFacts) {
  const clean = stripCodeSpans(message);
  const inferredLock = explicitFacts && explicitFacts.lock ? undefined : inferLockFromMessage(message);
  let facts = explicitFacts ? { ...explicitFacts } : undefined;
  if (inferredLock) {
    facts = facts ? { ...facts, lock: inferredLock } : { lock: inferredLock };
  }

  let kind = explicitKind;
  if (!kind) {
    if (URGENT_TEXT_RE.test(clean)) kind = "blocker";
    else if (HANDOFF_TEXT_RE.test(clean)) kind = "handoff";
    else if (STATUS_TEXT_RE.test(clean) || (facts && facts.lock && !/\[(?:ASK|FIX|DONE)\]/i.test(clean))) kind = "status";
    else kind = "message";
  }
  return { kind, facts };
}

function stripProtocolPrefix(message) {
  return String(message || "").replace(PROTOCOL_PREFIX_RE, "").trim();
}

function formatBoardFactsInline(facts) {
  if (!isPlainObject(facts)) return "";
  const parts = [];
  if (facts.sha) parts.push(`sha=${facts.sha}`);
  if (facts.tests) parts.push(`tests=${facts.tests}`);
  if (Array.isArray(facts.files) && facts.files.length > 0) parts.push(`files=${facts.files.join(",")}`);
  if (facts.lock && facts.lock.resource && facts.lock.action) {
    parts.push(`lock=${facts.lock.resource}:${facts.lock.action}`);
  }
  if (isPlainObject(facts.metrics)) {
    for (const [k, v] of Object.entries(facts.metrics)) {
      parts.push(`${k}=${v}`);
    }
  }
  return parts.join(" ");
}

function formatShortClock(ts) {
  const s = String(ts || "");
  const tIdx = s.indexOf("T");
  if (tIdx >= 0 && s.length >= tIdx + 9) return s.slice(tIdx + 1, tIdx + 9);
  return s;
}

function formatBoardEntryCompact(entry) {
  const ref = Number.isInteger(entry.seq) && entry.seq > 0 ? `#${entry.seq}` : `@${entry.offset ?? 0}`;
  const clk = formatShortClock(entry.ts);
  const kindTag = entry.kind && entry.kind !== "message" ? ` ${entry.kind}` : "";
  const body = stripProtocolPrefix(entry.message).replace(/\s*\r?\n\s*/g, " / ");
  const factsStr = formatBoardFactsInline(entry.facts);
  return `[${ref} ${clk}${kindTag}] @${entry.sender}: ${body}${factsStr ? ` | ${factsStr}` : ""}`;
}

function checkBoardStyleHint(message, facts) {
  const raw = String(message || "");
  const clean = stripCodeSpans(raw);
  if (PROTOCOL_PREFIX_RE.test(raw)) {
    return "Tip: omit V-WIRE text prefixes; pass structured 'kind' and 'facts' fields instead.";
  }
  if (SNAKE_PIPE_PROSE_RE.test(clean)) {
    return "Tip: use space-separated telegraphic English instead of snake_case_gluing (BPE splits underscore-glued words into ~1.5-2x more tokens).";
  }
  if (raw.length > 1500 && MD_HEADER_RE.test(clean)) {
    return `Tip: keep board posts concise and telegraphic (no markdown headers)${facts ? "" : "; put SHA/files/tests/metrics in 'facts'"}.`;
  }
  return undefined;
}

function computeActiveLocks(entries) {
  const active = new Map();
  if (!Array.isArray(entries)) return [];
  for (const e of entries) {
    if (!e || typeof e !== "object") continue;
    const lock = (e.facts && e.facts.lock) || inferLockFromMessage(e.message || "");
    if (!lock || !lock.resource) continue;
    if (lock.action === "claim") {
      active.set(lock.resource, {
        resource: lock.resource,
        holder: String(e.sender || "coordinator"),
        ts: e.ts || "",
        seq: e.seq,
        id: e.id,
      });
    } else if (lock.action === "release") {
      active.delete(lock.resource);
    }
  }
  return Array.from(active.values());
}

function extractBoardMentions(text) {
  const seen = new Set();
  const out = [];
  const cleanText = stripCodeSpans(text);
  MENTION_RE.lastIndex = 0;
  let match = MENTION_RE.exec(cleanText);
  while (match !== null) {
    const name = normalizeMentionToken(match[1]);
    if (!IGNORED_MENTION_RE.test(name) && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
    match = MENTION_RE.exec(cleanText);
  }
  return out;
}

function parseBoardBuffer(buf, startOffset, droppedPartialHead) {
  const base = Number.isInteger(startOffset) && startOffset >= 0 ? startOffset : 0;
  if (buf.length === 0) return { entries: [], nextOffset: base };

  let sliceStart = 0;
  if (droppedPartialHead) {
    const firstNl = buf.indexOf(0x0a);
    if (firstNl === -1) return { entries: [], nextOffset: base + buf.length };
    sliceStart = firstNl + 1;
  }

  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl < sliceStart) {
    return { entries: [], nextOffset: base + sliceStart };
  }

  const entries = [];
  let pos = sliceStart;
  while (pos <= lastNl) {
    const nl = buf.indexOf(0x0a, pos);
    const lineEnd = nl > pos && buf[nl - 1] === 0x0d ? nl - 1 : nl;
    const line = Buffer.from(buf.buffer, buf.byteOffset + pos, lineEnd - pos).toString("utf8").trim();
    const entryOffset = base + pos;
    pos = nl + 1;
    if (!line) continue;

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(parsed)) continue;
    if (
      typeof parsed.ts !== "string" ||
      typeof parsed.sender !== "string" ||
      typeof parsed.message !== "string"
    ) {
      continue;
    }
    const id = typeof parsed.id === "string" && parsed.id.length > 0 ? parsed.id : `off-${entryOffset}`;
    const seq = Number.isInteger(parsed.seq) && parsed.seq > 0 ? parsed.seq : undefined;
    const kind = typeof parsed.kind === "string" && VALID_BOARD_KINDS.has(parsed.kind) ? parsed.kind : "message";
    const silent = Boolean(parsed.silent || kind === "status");
    const facts = sanitizeBoardFacts(parsed.facts);
    const mentions = Array.isArray(parsed.mentions)
      ? parsed.mentions.filter((m) => typeof m === "string").map(normalizeMentionToken).filter(Boolean)
      : extractBoardMentions(parsed.message);
    entries.push({
      id,
      ...(seq !== undefined ? { seq } : {}),
      kind,
      ...(silent ? { silent: true } : {}),
      ...(facts ? { facts } : {}),
      offset: entryOffset,
      ts: parsed.ts,
      sender: parsed.sender,
      message: parsed.message,
      mentions,
    });
  }

  return { entries, nextOffset: base + lastNl + 1 };
}

function filterBoardEntries(entries, opts) {
  const cap = opts && Number.isInteger(opts.maxLimit) && opts.maxLimit >= 1
    ? opts.maxLimit
    : MAX_BOARD_READ_LIMIT;
  const limit = opts && Number.isInteger(opts.limit) && opts.limit >= 1
    ? Math.min(opts.limit, cap)
    : DEFAULT_BOARD_READ_LIMIT;
  const mentionList = [];
  if (opts && Array.isArray(opts.mentions)) {
    for (const m of opts.mentions) {
      const clean = normalizeMentionToken(m);
      if (clean && !mentionList.includes(clean)) mentionList.push(clean);
    }
  } else if (opts && typeof opts.mention === "string") {
    const clean = normalizeMentionToken(opts.mention);
    if (clean) mentionList.push(clean);
  }
  const includeAll = !(opts && opts.includeAll === false);
  const excludeSilent = Boolean(opts && opts.excludeSilent);
  const excludeSender = opts && typeof opts.excludeSender === "string" ? opts.excludeSender.trim().toLowerCase() : "";
  const skipKindsForSenders = opts && opts.skipKindsForSenders && opts.skipKindsForSenders.senders instanceof Set
    ? opts.skipKindsForSenders
    : null;
  const keepUrgent = !(opts && opts.keepUrgentForSkippedSenders === false);

  const matched = [];
  for (const entry of entries) {
    const senderLow = String(entry.sender || "").toLowerCase();
    if (excludeSender && senderLow === excludeSender) continue;
    if (excludeSilent && (entry.silent || entry.kind === "status")) continue;
    if (skipKindsForSenders && skipKindsForSenders.senders.has(senderLow) && skipKindsForSenders.kinds.has(entry.kind)) {
      if (!(keepUrgent && isUrgentBoardEntry(entry))) continue;
    }
    if (mentionList.length > 0) {
      const hitTarget = mentionList.some((m) => entry.mentions.includes(m));
      const hitAll = includeAll && entry.mentions.includes("all");
      if (!hitTarget && !hitAll) continue;
    }
    matched.push(entry);
  }
  const truncated = matched.length > limit;
  const sliced = truncated ? matched.slice(matched.length - limit) : matched;
  return { entries: sliced, truncated };
}

function isUrgentBoardEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.kind === "blocker") return true;
  return typeof entry.message === "string" && (URGENT_TEXT_RE.test(entry.message) || URGENT_CAPS_RE.test(entry.message));
}

function readBoardRange(boardFile, sinceOffset) {
  const requested = Number.isInteger(sinceOffset) && sinceOffset >= 0 ? sinceOffset : 0;
  if (!boardFile || !existsSync(boardFile)) return { entries: [], nextOffset: requested };
  let size = 0;
  try {
    size = statSync(boardFile).size;
  } catch {
    return { entries: [], nextOffset: requested };
  }
  if (size <= requested) return { entries: [], nextOffset: requested };

  const unread = size - requested;
  let readStart = requested;
  let droppedPartialHead = false;
  if (unread > MAX_BOARD_WINDOW_BYTES) {
    readStart = size - MAX_BOARD_WINDOW_BYTES;
    droppedPartialHead = true;
  }
  const bytesToRead = size - readStart;
  const buf = Buffer.allocUnsafe(bytesToRead);
  let fd;
  try {
    fd = openSync(boardFile, "r");
    let total = 0;
    while (total < bytesToRead) {
      const n = readSync(fd, buf, total, bytesToRead - total, readStart + total);
      if (n <= 0) break;
      total += n;
    }
    return parseBoardBuffer(buf.subarray(0, total), readStart, droppedPartialHead);
  } catch {
    return { entries: [], nextOffset: requested };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

module.exports = {
  MAX_BOARD_MESSAGE_BYTES,
  MAX_BOARD_READ_LIMIT,
  DEFAULT_BOARD_READ_LIMIT,
  MAX_UI_BOARD_READ_LIMIT,
  DEFAULT_UI_BOARD_READ_LIMIT,
  MAX_BOARD_WINDOW_BYTES,
  VALID_BOARD_KINDS,
  getBoardFilePath,
  extractBoardMentions,
  validateBoardFacts,
  sanitizeBoardFacts,
  inferLockFromMessage,
  inferBoardMetadata,
  stripProtocolPrefix,
  formatBoardFactsInline,
  formatBoardEntryCompact,
  checkBoardStyleHint,
  computeActiveLocks,
  isUrgentBoardEntry,
  parseBoardBuffer,
  filterBoardEntries,
  readBoardRange,
};
