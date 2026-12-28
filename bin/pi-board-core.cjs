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
const URGENT_TEXT_RE = /(?:\[(?:BLOCKED|BLOCKER|QUESTION|HELP|URGENT)\]|^\s*(?:BLOCKED|BLOCKER|QUESTION)\s*:)/i;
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

function extractBoardMentions(text) {
  const seen = new Set();
  const out = [];
  const cleanText = String(text || "").replace(FENCED_CODE_RE, " ").replace(INLINE_CODE_RE, " ");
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
    const mentions = Array.isArray(parsed.mentions)
      ? parsed.mentions.filter((m) => typeof m === "string").map(normalizeMentionToken).filter(Boolean)
      : extractBoardMentions(parsed.message);
    entries.push({
      id,
      ...(seq !== undefined ? { seq } : {}),
      kind,
      ...(silent ? { silent: true } : {}),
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
  return typeof entry.message === "string" && URGENT_TEXT_RE.test(entry.message);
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
  isUrgentBoardEntry,
  parseBoardBuffer,
  filterBoardEntries,
  readBoardRange,
};
