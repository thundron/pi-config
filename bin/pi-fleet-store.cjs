"use strict";

// Shared fleet disk store for pi-mcp.cjs, pi-watch.cjs, and pi-subagent.cjs.
// Single source of truth for PID liveness, bounded file/event reads (including
// transparent .zst decompression), disk run scanning, board listing, and
// per-workspace swarm state (~/.pi/fleet/swarms/<slug>/{swarm,members,plan}.json).

const {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} = require("node:fs");
const { homedir } = require("node:os");
const { createConnection } = require("node:net");
const { join } = require("node:path");
const zlib = require("node:zlib");
const {
  extractTaskTitle,
  parseWorkerEventRecord,
} = require("./pi-mcp-policy.cjs");

const MAX_EVENTS_WINDOW_BYTES = 256 * 1024;
const STALE_PID_MAX_IDLE_MS = 30 * 60_000;
const STALE_SESSION_COMPRESS_AGE_MS = 48 * 3600_000;
const STALE_EVENTS_COMPRESS_AGE_MS = 3600_000;

function getAgentDir() {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function getFleetHome(override) {
  return override || process.env.PI_FLEET_HOME || join(homedir(), ".pi", "fleet");
}

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

function isWorkerDirRecentlyActive(aDir, fallbackMtimeMs) {
  let latestMs = fallbackMtimeMs || 0;
  for (const name of ["events.jsonl", "agent.json", "pi.pid"]) {
    try {
      const m = statSync(join(aDir, name)).mtimeMs;
      if (m > latestMs) latestMs = m;
    } catch { /* ignore */ }
  }
  return Date.now() - latestMs <= STALE_PID_MAX_IDLE_MS;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function readPidFile(filePath) {
  if (!filePath || !existsSync(filePath)) return 0;
  try {
    const n = Number(readFileSync(filePath, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function readHeadFileBounded(filePath, maxBytes) {
  if (!filePath || !existsSync(filePath)) return "";
  try {
    const size = statSync(filePath).size;
    if (size === 0) return "";
    const len = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    const fd = openSync(filePath, "r");
    try {
      let total = 0;
      while (total < len) {
        const n = readSync(fd, buf, total, len - total, total);
        if (n <= 0) break;
        total += n;
      }
      return buf.subarray(0, total).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

function readTailFileBounded(filePath, maxBytes) {
  if (!filePath || !existsSync(filePath)) return "";
  try {
    const size = statSync(filePath).size;
    if (size === 0) return "";
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    const buf = Buffer.allocUnsafe(len);
    const fd = openSync(filePath, "r");
    try {
      let total = 0;
      while (total < len) {
        const n = readSync(fd, buf, total, len - total, start + total);
        if (n <= 0) break;
        total += n;
      }
      return buf.subarray(0, total).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

function parseEventsBufferView(view, readStart, droppedHead) {
  let sliceStart = 0;
  if (droppedHead) {
    const firstNl = view.indexOf(0x0a);
    if (firstNl === -1) return { items: [], nextOffset: readStart + view.length, streamChars: 0, streamTail: "" };
    sliceStart = firstNl + 1;
  }
  const lastNl = view.lastIndexOf(0x0a);
  if (lastNl < sliceStart) return { items: [], nextOffset: readStart + sliceStart, streamChars: 0, streamTail: "" };

  const items = [];
  let streamChars = 0;
  let streamTail = "";
  let pos = sliceStart;
  while (pos <= lastNl) {
    const nl = view.indexOf(0x0a, pos);
    const lineEnd = nl > pos && view[nl - 1] === 0x0d ? nl - 1 : nl;
    const line = view.subarray(pos, lineEnd).toString("utf8");
    const offset = readStart + pos;
    pos = nl + 1;
    const parsed = parseWorkerEventRecord(line);
    if (parsed) {
      items.push({ ...parsed, offset });
      if (parsed.kind === "assistant") streamTail = "";
    } else if (line.includes('"message_update"') && line.includes('"delta"')) {
      try {
        const ev = JSON.parse(line);
        const ae = ev && ev.assistantMessageEvent;
        if (ae && typeof ae.delta === "string" && ae.delta.length > 0) {
          streamChars += ae.delta.length;
          if (ae.type === "text_delta") {
            streamTail = (streamTail + ae.delta).slice(-8192);
          }
        }
      } catch {
        /* ignore */
      }
    }
  }
  return { items, nextOffset: readStart + lastNl + 1, streamChars, streamTail };
}

function readWorkerEventsRange(eventsPath, sinceOffset) {
  const requested = Number.isInteger(sinceOffset) && sinceOffset >= 0 ? sinceOffset : 0;
  if (!eventsPath) return { items: [], nextOffset: requested, streamChars: 0, streamTail: "" };

  // Transparently read zstd-compressed settled logs (`events.jsonl.zst`)
  if (!existsSync(eventsPath)) {
    const zstPath = `${eventsPath}.zst`;
    if (typeof zlib.zstdDecompressSync === "function" && existsSync(zstPath)) {
      try {
        const raw = zlib.zstdDecompressSync(readFileSync(zstPath));
        if (raw.length <= requested) return { items: [], nextOffset: requested, streamChars: 0, streamTail: "" };
        const unread = raw.length - requested;
        const readStart = unread > MAX_EVENTS_WINDOW_BYTES ? raw.length - MAX_EVENTS_WINDOW_BYTES : requested;
        const droppedHead = readStart > requested;
        return parseEventsBufferView(raw.subarray(readStart), readStart, droppedHead);
      } catch {
        return { items: [], nextOffset: requested, streamChars: 0, streamTail: "" };
      }
    }
    return { items: [], nextOffset: requested, streamChars: 0, streamTail: "" };
  }

  let size = 0;
  try {
    size = statSync(eventsPath).size;
  } catch {
    return { items: [], nextOffset: requested, streamChars: 0, streamTail: "" };
  }
  if (size <= requested) return { items: [], nextOffset: requested, streamChars: 0, streamTail: "" };

  const unread = size - requested;
  let readStart = requested;
  let droppedHead = false;
  if (unread > MAX_EVENTS_WINDOW_BYTES) {
    readStart = size - MAX_EVENTS_WINDOW_BYTES;
    droppedHead = true;
  }
  const toRead = size - readStart;
  const buf = Buffer.allocUnsafe(toRead);
  let fd;
  try {
    fd = openSync(eventsPath, "r");
    let total = 0;
    while (total < toRead) {
      const n = readSync(fd, buf, total, toRead - total, readStart + total);
      if (n <= 0) break;
      total += n;
    }
    return parseEventsBufferView(buf.subarray(0, total), readStart, droppedHead);
  } catch {
    return { items: [], nextOffset: requested, streamChars: 0, streamTail: "" };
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

function peekRunningEventsTail(eventsPath) {
  const tail = readTailFileBounded(eventsPath, 8192);
  if (!tail) return { lastTool: undefined, streaming: false };
  const lines = tail.split(/\r?\n/);
  let lastTool;
  let streaming = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw || !raw.startsWith("{")) continue;
    let ev;
    try { ev = JSON.parse(raw); } catch { continue; }
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "message_update" && !lastTool) {
      streaming = true;
    } else if (ev.type === "tool_execution_start" && typeof ev.toolName === "string") {
      const a = ev.args && typeof ev.args === "object" ? ev.args : null;
      const hint = a && typeof a.path === "string"
        ? a.path.split(/[\\/]/).pop()
        : (a && typeof a.command === "string" ? a.command.trim().slice(0, 24) : "");
      lastTool = hint ? `${ev.toolName}: ${hint}` : ev.toolName;
      break;
    } else if (ev.type === "tool_execution_end" && typeof ev.toolName === "string" && !lastTool) {
      lastTool = ev.toolName;
    }
  }
  return { lastTool, streaming };
}

function listDiskRuns(fleetHome, maxRuns = 24) {
  const runsDir = join(fleetHome, "runs");
  if (!existsSync(runsDir)) return [];
  let runNames;
  try {
    runNames = readdirSync(runsDir);
  } catch {
    return [];
  }
  const withMtime = [];
  for (const name of runNames) {
    const full = join(runsDir, name);
    try {
      const st = statSync(full);
      if (st.isDirectory()) withMtime.push({ name, full, mtimeMs: st.mtimeMs });
    } catch {
      /* ignore */
    }
  }
  withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const runs = [];
  for (const entry of withMtime.slice(0, maxRuns)) {
    const agentsDir = join(entry.full, "agents");
    if (!existsSync(agentsDir)) continue;
    let agentIds;
    try {
      agentIds = readdirSync(agentsDir);
    } catch {
      continue;
    }
    const agents = [];
    for (const aid of agentIds) {
      const aDir = join(agentsDir, aid);
      const stateDoc = readJsonSafe(join(aDir, "state.json"));
      const agentDoc = readJsonSafe(join(aDir, "agent.json"));
      if (!stateDoc && !agentDoc) continue;
      const pid = readPidFile(join(aDir, "pi.pid"));
      const alive = (!stateDoc || stateDoc.status === "idle") && isPidAlive(pid)
        && (stateDoc?.status === "idle" || isWorkerDirRecentlyActive(aDir, entry.mtimeMs));
      const status = (stateDoc && stateDoc.status) || (alive ? "running" : "stopped");
      const instHead = readHeadFileBounded(join(aDir, "instruction.md"), 4096);
      const agentIdResolved = (stateDoc && stateDoc.id) || (agentDoc && agentDoc.id) || aid;
      let agentMtimeMs = entry.mtimeMs;
      let stateMtimeMs = 0;
      let eventsBytes = 0;
      try { agentMtimeMs = statSync(join(aDir, "agent.json")).mtimeMs; } catch { /* ignore */ }
      if (stateDoc) {
        try { stateMtimeMs = statSync(join(aDir, "state.json")).mtimeMs; } catch { /* ignore */ }
      }
      try {
        eventsBytes = statSync(join(aDir, "events.jsonl")).size;
      } catch {
        try { eventsBytes = statSync(join(aDir, "events.jsonl.zst")).size; } catch { /* ignore */ }
      }
      const livePeek = alive ? peekRunningEventsTail(join(aDir, "events.jsonl")) : { lastTool: undefined, streaming: false };
      const rawWallMs = (stateDoc && typeof stateDoc.wall_ms === "number" && stateDoc.wall_ms > 0) ? stateDoc.wall_ms : 0;
      const endedMs = stateDoc && status !== "idle" ? (stateMtimeMs || entry.mtimeMs) : (alive ? undefined : entry.mtimeMs);
      const startedMs = (rawWallMs > 0 && endedMs) ? Math.max(0, endedMs - rawWallMs) : agentMtimeMs;
      const elapsedMs = rawWallMs || (endedMs ? Math.max(0, endedMs - startedMs) : Math.max(0, Date.now() - startedMs));
      const model = stateDoc
        ? [stateDoc.provider ? `${stateDoc.provider}/${stateDoc.model}` : stateDoc.model, stateDoc.thinking ? `:${stateDoc.thinking}` : ""].filter(Boolean).join("")
        : (agentDoc ? [agentDoc.provider ? `${agentDoc.provider}/${agentDoc.model}` : agentDoc.model, agentDoc.thinking ? `:${agentDoc.thinking}` : ""].filter(Boolean).join("") : "");
      agents.push({
        agent_id: agentIdResolved,
        run_id: entry.name,
        mode: (agentDoc && agentDoc.mode) || (entry.name.startsWith("rpc-") ? "rpc" : "oneshot"),
        status,
        role: (stateDoc && stateDoc.role) || (agentDoc && agentDoc.role),
        model,
        task_title: extractTaskTitle(instHead, agentIdResolved),
        thread: (stateDoc && stateDoc.thread) || (agentDoc && agentDoc.thread) || undefined,
        cwd: (stateDoc && stateDoc.cwd) || (agentDoc && agentDoc.cwd),
        host: (stateDoc && stateDoc.host) || (agentDoc && agentDoc.host) || undefined,
        remote_cwd: (stateDoc && (stateDoc.remote_cwd || stateDoc.remoteCwd)) || (agentDoc && (agentDoc.remote_cwd || agentDoc.remoteCwd)) || undefined,
        repo_cwd: (stateDoc && (stateDoc.repo_cwd || stateDoc.repoCwd)) || (agentDoc && (agentDoc.repo_cwd || agentDoc.repoCwd)) || undefined,
        board_id: (stateDoc && (stateDoc.board_id || stateDoc.boardId)) || (agentDoc && (agentDoc.board_id || agentDoc.boardId)) || undefined,
        worktree: (stateDoc && stateDoc.worktree) || (agentDoc && agentDoc.worktree),
        branch: (stateDoc && stateDoc.branch) || (agentDoc && agentDoc.branch),
        allow_write: (agentDoc && agentDoc.allowWrite) || [],
        turns: (stateDoc && stateDoc.turns) || 0,
        tool_calls: (stateDoc && stateDoc.tool_calls) || 0,
        stream_chars: (stateDoc && stateDoc.stream_chars) || (livePeek.streaming ? Math.max(1, Math.round(eventsBytes / 18)) : 0),
        events_bytes: eventsBytes,
        last_tool: livePeek.lastTool,
        partial_result: Boolean(stateDoc && stateDoc.partial_result),
        cost_usd: (stateDoc && stateDoc.cost_usd) || 0,
        started_at: new Date(startedMs).toISOString(),
        ended_at: endedMs ? new Date(endedMs).toISOString() : undefined,
        elapsed_ms: elapsedMs,
        updated_at: new Date(endedMs || entry.mtimeMs).toISOString(),
        error: stateDoc && stateDoc.error,
        events_path: join(aDir, "events.jsonl"),
        stderr_path: join(aDir, "stderr.log"),
        result_path: join(aDir, "result.md"),
        instruction_path: join(aDir, "instruction.md"),
        from_disk: true,
      });
    }
    if (agents.length > 0) {
      runs.push({
        run_id: entry.name,
        updated_at: new Date(entry.mtimeMs).toISOString(),
        agents,
      });
    }
  }
  return runs;
}

function scanLatestAgentRuns(runsDir, sinceMs) {
  const latest = new Map();
  if (!existsSync(runsDir)) return latest;
  let runNames;
  try {
    runNames = readdirSync(runsDir);
  } catch {
    return latest;
  }
  const recentRuns = [];
  for (const name of runNames) {
    const full = join(runsDir, name);
    try {
      const st = statSync(full);
      if (st.isDirectory()) recentRuns.push({ name, full, mtimeMs: st.mtimeMs });
    } catch {
      /* ignore */
    }
  }
  recentRuns.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const run of recentRuns.slice(0, 48)) {
    const agentsDir = join(run.full, "agents");
    if (!existsSync(agentsDir)) continue;
    let aids;
    try {
      aids = readdirSync(agentsDir);
    } catch {
      continue;
    }
    for (const aid of aids) {
      if (latest.has(aid)) continue;
      const aDir = join(agentsDir, aid);
      const statePath = join(aDir, "state.json");
      const agentPath = join(aDir, "agent.json");
      if (!existsSync(statePath) && !existsSync(agentPath)) continue;
      const stateDoc = readJsonSafe(statePath) || null;
      let stateMtimeMs = 0;
      if (stateDoc) {
        try { stateMtimeMs = statSync(statePath).mtimeMs; } catch { /* ignore */ }
      }
      const pid = readPidFile(join(aDir, "pi.pid"));
      const alive = !stateDoc && isPidAlive(pid) && isWorkerDirRecentlyActive(aDir, run.mtimeMs);
      let dirMtimeMs = run.mtimeMs;
      try { dirMtimeMs = statSync(agentPath).mtimeMs; } catch { /* ignore */ }
      if (stateDoc && sinceMs > 0 && stateMtimeMs < sinceMs && dirMtimeMs < sinceMs) continue;
      latest.set(aid, {
        agentId: aid,
        runId: run.name,
        agentDir: aDir,
        stateDoc,
        stateMtimeMs,
        alive,
        pid,
      });
    }
  }
  return latest;
}

function listDiskBoards(fleetHome, maxBoards = 20) {
  const boardsDir = join(fleetHome, "boards");
  if (!existsSync(boardsDir)) return [];
  let names;
  try {
    names = readdirSync(boardsDir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const full = join(boardsDir, name);
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      const boardId = name.slice(0, -6);
      const swarmDoc = readJsonSafe(join(getSwarmDir(fleetHome, boardId), "swarm.json"));
      const boardCwd = swarmDoc && typeof swarmDoc.cwd === "string" && swarmDoc.cwd.trim() ? swarmDoc.cwd.trim() : undefined;
      out.push({
        board_id: boardId,
        bytes: st.size,
        updated_at: new Date(st.mtimeMs).toISOString(),
        cwd: boardCwd,
        repo_cwd: boardCwd,
        mtime_ms: st.mtimeMs,
      });
    } catch {
      /* ignore */
    }
  }
  out.sort((a, b) => b.mtime_ms - a.mtime_ms);
  return out.slice(0, maxBoards).map(({ board_id, bytes, updated_at, cwd, repo_cwd }) => ({
    board_id,
    bytes,
    updated_at,
    ...(cwd ? { cwd, repo_cwd } : {}),
  }));
}

// ── Per-workspace swarm state (~/.pi/fleet/swarms/<swarmId>/) ────────────────

function getSwarmDir(fleetHome, swarmId) {
  return join(fleetHome, "swarms", swarmId);
}

function ensureSwarmRecord(fleetHome, swarmId, cwd) {
  if (!swarmId) return;
  try {
    const dir = getSwarmDir(fleetHome, swarmId);
    mkdirSync(dir, { recursive: true });
    const swarmPath = join(dir, "swarm.json");
    const nowIso = new Date().toISOString();
    const existing = readJsonSafe(swarmPath);
    const doc = {
      version: 1,
      swarm_id: swarmId,
      cwd: cwd || (existing && existing.cwd) || "",
      created_at: (existing && existing.created_at) || nowIso,
      updated_at: nowIso,
    };
    writeFileSync(swarmPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  } catch {
    /* best-effort persistence */
  }
}

function readSwarmMembers(fleetHome, swarmId) {
  if (!swarmId) return {};
  const doc = readJsonSafe(join(getSwarmDir(fleetHome, swarmId), "members.json"));
  return doc && typeof doc.members === "object" && doc.members !== null ? doc.members : {};
}

function upsertSwarmMember(fleetHome, swarmId, rec) {
  if (!swarmId || !rec || !rec.id) return;
  try {
    const dir = getSwarmDir(fleetHome, swarmId);
    mkdirSync(dir, { recursive: true });
    const membersPath = join(dir, "members.json");
    const existing = readJsonSafe(membersPath);
    const members = existing && typeof existing.members === "object" && existing.members !== null ? { ...existing.members } : {};
    members[rec.id] = {
      agent_id: rec.id,
      role: rec.role || "worker",
      mode: rec.persistent ? "rpc" : "oneshot",
      model: rec.resolvedModel || rec.requestedModel || "auto",
      provider: rec.provider,
      thinking: rec.thinking,
      cwd: rec.cwd,
      ...(rec.host ? { host: rec.host } : {}),
      ...(rec.remoteCwd ? { remote_cwd: rec.remoteCwd } : {}),
      ...(rec.resourceLock ? { resource_lock: rec.resourceLock } : {}),
      thread: rec.thread || rec.role || "General",
      owner: rec.owner || undefined,
      task_title: rec.taskTitle || rec.id,
      status: rec.status,
      board_id: swarmId,
      session_file: rec.sessionFile,
      allow_write: rec.allowWrite || [],
      deny_commands: rec.denyCommands || [],
      no_commit: Boolean(rec.noCommit),
      worktree: rec.worktree,
      worktree_root: rec.worktreeRoot,
      parent_ref: rec.parentRef,
      retain_worktree: Boolean(rec.retainWorktree),
      branch: rec.branch,
      updated_at: new Date().toISOString(),
    };
    writeFileSync(membersPath, `${JSON.stringify({ swarm_id: swarmId, members }, null, 2)}\n`, "utf8");
  } catch {
    /* best-effort persistence */
  }
}

function readSwarmPlan(fleetHome, swarmId) {
  if (!swarmId) return null;
  return readJsonSafe(join(getSwarmDir(fleetHome, swarmId), "plan.json")) || null;
}

function upsertSwarmPlan(fleetHome, swarmId, patch, fallbackMeta) {
  if (!swarmId) return;
  try {
    const dir = getSwarmDir(fleetHome, swarmId);
    mkdirSync(dir, { recursive: true });
    const pPath = join(dir, "plan.json");
    const existing = readJsonSafe(pPath) || {};
    const goal = {
      title: (patch.title && patch.title.trim()) || (existing.goal && existing.goal.title) || (fallbackMeta && fallbackMeta.title) || swarmId,
      line: (patch.goal && patch.goal.trim()) || (existing.goal && existing.goal.line) || (fallbackMeta && fallbackMeta.goal) || "",
    };
    const tasks = existing.tasks && typeof existing.tasks === "object" ? { ...existing.tasks } : {};
    const threads = Array.isArray(existing.threads) ? existing.threads.map((t) => ({ ...t, tasks: Array.isArray(t.tasks) ? [...t.tasks] : [] })) : [];
    if (patch.agentId) {
      tasks[patch.agentId] = patch.taskTitle || tasks[patch.agentId] || patch.agentId;
      const threadTitle = (patch.thread && String(patch.thread).trim()) || "General";
      const threadId = threadTitle.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "general";
      let th = threads.find((t) => t.id === threadId || t.title === threadTitle);
      if (!th) {
        th = { id: threadId, title: threadTitle, tasks: [] };
        threads.push(th);
      }
      if (!th.tasks.includes(patch.agentId)) th.tasks.push(patch.agentId);
    }
    writeFileSync(pPath, `${JSON.stringify({ goal, tasks, threads, updated_at: new Date().toISOString() }, null, 2)}\n`, "utf8");
  } catch {
    /* best-effort persistence */
  }
}

function readUiPrefs(fleetHome) {
  const doc = readJsonSafe(join(fleetHome, "ui-prefs.json"));
  if (!doc || typeof doc !== "object") return {};
  const out = {};
  if (typeof doc.selected_workspace === "string") out.selected_workspace = doc.selected_workspace;
  if (typeof doc.updated_at === "string") out.updated_at = doc.updated_at;
  return out;
}

function writeUiPrefs(fleetHome, patch) {
  try {
    mkdirSync(fleetHome, { recursive: true });
    const existing = readUiPrefs(fleetHome);
    const next = {
      version: 1,
      ...existing,
      ...(patch && typeof patch === "object" ? patch : {}),
      updated_at: new Date().toISOString(),
    };
    writeFileSync(join(fleetHome, "ui-prefs.json"), `${JSON.stringify(next, null, 2)}\n`, "utf8");
    return next;
  } catch {
    return {};
  }
}

function writeJsonAtomic(filePath, obj) {
  try {
    mkdirSync(join(filePath, ".."), { recursive: true });
    const data = `${JSON.stringify(obj, null, 2)}\n`;
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now().toString(36)}`;
    try {
      writeFileSync(tmp, data, "utf8");
      renameSync(tmp, filePath);
    } catch {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      writeFileSync(filePath, data, "utf8");
    }
    return true;
  } catch {
    return false;
  }
}

function sanitizeFileKey(raw) {
  return String(raw || "default").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 120) || "default";
}

function getCursorFilePath(fleetHome, cursorKey) {
  return join(fleetHome, "cursors", `${sanitizeFileKey(cursorKey)}.json`);
}

function readBoardCursor(fleetHome, cursorKey) {
  const doc = readJsonSafe(getCursorFilePath(fleetHome, cursorKey));
  if (!doc || typeof doc !== "object") return null;
  const offset = Number.isInteger(doc.offset) && doc.offset >= 0 ? doc.offset : null;
  if (offset === null) return null;
  return {
    offset,
    pid: Number.isInteger(doc.pid) ? doc.pid : 0,
    updated_at: typeof doc.updated_at === "string" ? doc.updated_at : "",
  };
}

function writeBoardCursorMonotonic(fleetHome, cursorKey, nextOffset, fileSize) {
  const clampedNext = Number.isInteger(nextOffset) && nextOffset >= 0 ? nextOffset : 0;
  const cur = readBoardCursor(fleetHome, cursorKey);
  let finalOffset = clampedNext;
  if (cur && Number.isInteger(fileSize) && fileSize >= cur.offset) {
    finalOffset = Math.max(cur.offset, clampedNext);
  }
  const doc = {
    version: 1,
    cursor: cursorKey,
    offset: finalOffset,
    pid: process.pid,
    updated_at: new Date().toISOString(),
  };
  writeJsonAtomic(getCursorFilePath(fleetHome, cursorKey), doc);
  return doc;
}

function getPresenceFilePath(fleetHome, convId) {
  return join(fleetHome, "presence", `${sanitizeFileKey(convId)}.json`);
}

function readPresence(fleetHome, convId) {
  if (!convId) return null;
  return readJsonSafe(getPresenceFilePath(fleetHome, convId)) || null;
}

function listPresence(fleetHome, maxEntries = 32) {
  const dir = join(fleetHome, "presence");
  if (!existsSync(dir)) return [];
  let names = [];
  try { names = readdirSync(dir); } catch { return []; }
  const cutoff = Date.now() - 7 * 86400_000;
  const rows = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const doc = readJsonSafe(join(dir, name));
    if (!doc || typeof doc !== "object") continue;
    const updatedMs = Number.isFinite(doc.updated_ms) ? doc.updated_ms : (Date.parse(doc.updated_at || "") || 0);
    if (updatedMs > 0 && updatedMs < cutoff) continue;
    const watcherPid = Number.isInteger(doc.watcher_pid) && doc.watcher_pid > 0 ? doc.watcher_pid : 0;
    const watcherAlive = watcherPid > 0 && isPidAlive(watcherPid);
    rows.push({
      conversation_id: doc.conversation_id || name.slice(0, -5),
      board_id: doc.board_id || undefined,
      handle: doc.handle || "coordinator",
      workspace: doc.workspace || undefined,
      state: doc.state || "active",
      fully_idle: Boolean(doc.fully_idle),
      watcher_alive: watcherAlive,
      updated_at: doc.updated_at || (updatedMs ? new Date(updatedMs).toISOString() : undefined),
      updated_ms: updatedMs,
      origin: doc.origin && typeof doc.origin === "object" ? doc.origin : undefined,
    });
  }
  const rank = (r) => (r.state === "active" || r.state === "waiting_bg" || r.watcher_alive ? 1 : 0);
  rows.sort((a, b) => rank(b) - rank(a) || b.updated_ms - a.updated_ms);
  return rows.slice(0, maxEntries);
}

function writePresence(fleetHome, convId, patch) {
  if (!convId) return null;
  const existing = readPresence(fleetHome, convId) || { version: 1, conversation_id: String(convId) };
  const next = {
    ...existing,
    ...(patch && typeof patch === "object" ? patch : {}),
    conversation_id: String(convId),
    updated_at: new Date().toISOString(),
    updated_ms: Date.now(),
  };
  writeJsonAtomic(getPresenceFilePath(fleetHome, convId), next);
  return next;
}

function readActiveWorkspace(fleetHome) {
  const doc = readJsonSafe(join(fleetHome, "active-workspace.json"));
  if (!doc || typeof doc !== "object" || typeof doc.workspace !== "string") return null;
  return doc;
}

function writeActiveWorkspace(fleetHome, workspace, convId) {
  if (!workspace || typeof workspace !== "string" || !workspace.trim()) return null;
  const doc = {
    version: 1,
    workspace: workspace.trim(),
    conversation_id: convId ? String(convId) : undefined,
    updated_at: new Date().toISOString(),
  };
  writeJsonAtomic(join(fleetHome, "active-workspace.json"), doc);
  return doc;
}

function ensureSessionDecompressed(sessionFile) {
  if (!sessionFile || typeof sessionFile !== "string") return false;
  if (existsSync(sessionFile)) return true;
  const zstPath = `${sessionFile}.zst`;
  if (!existsSync(zstPath) || typeof zlib.zstdDecompressSync !== "function") return false;
  try {
    const raw = zlib.zstdDecompressSync(readFileSync(zstPath));
    const tmp = `${sessionFile}.tmp.${process.pid}`;
    writeFileSync(tmp, raw);
    renameSync(tmp, sessionFile);
    try { unlinkSync(zstPath); } catch { /* ignore */ }
    return true;
  } catch {
    return false;
  }
}

function compressFileWithZstd(filePath) {
  if (typeof zlib.zstdCompressSync !== "function" || !existsSync(filePath)) return false;
  const zstPath = `${filePath}.zst`;
  const tmpPath = `${zstPath}.tmp.${process.pid}`;
  try {
    const raw = readFileSync(filePath);
    if (raw.length < 4096) return false;
    const compressed = zlib.zstdCompressSync(raw);
    writeFileSync(tmpPath, compressed);
    renameSync(tmpPath, zstPath);
    if (existsSync(zstPath) && statSync(zstPath).size > 0) {
      try { unlinkSync(filePath); } catch { /* open handle on Windows: keep original */ }
      return true;
    }
    return false;
  } catch {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    return false;
  }
}

function compressStaleFleetFiles(fleetHome, liveSessionPaths = new Set(), maxFiles = 10) {
  if (typeof zlib.zstdCompressSync !== "function") return 0;
  let compressedCount = 0;
  const now = Date.now();
  const liveLower = new Set(Array.from(liveSessionPaths).filter(Boolean).map((p) => String(p).toLowerCase()));

  // 1. Compress old settled mcp-sessions/*.jsonl (> 48h old, never live)
  const sessDir = join(fleetHome, "mcp-sessions");
  if (existsSync(sessDir) && compressedCount < maxFiles) {
    let names = [];
    try { names = readdirSync(sessDir); } catch { names = []; }
    for (const name of names) {
      if (compressedCount >= maxFiles) break;
      if (!name.endsWith(".jsonl")) continue;
      const full = join(sessDir, name);
      if (liveLower.has(full.toLowerCase())) continue;
      try {
        const st = statSync(full);
        if (now - st.mtimeMs < STALE_SESSION_COMPRESS_AGE_MS) continue;
        if (compressFileWithZstd(full)) compressedCount += 1;
      } catch { /* ignore */ }
    }
  }

  // 2. Compress orphaned dead-PID events.jsonl (> 1h old)
  const runsDir = join(fleetHome, "runs");
  if (existsSync(runsDir) && compressedCount < maxFiles) {
    let runs = [];
    try { runs = readdirSync(runsDir); } catch { runs = []; }
    for (const r of runs) {
      if (compressedCount >= maxFiles) break;
      const aRoot = join(runsDir, r, "agents");
      if (!existsSync(aRoot)) continue;
      let aids = [];
      try { aids = readdirSync(aRoot); } catch { continue; }
      for (const aid of aids) {
        if (compressedCount >= maxFiles) break;
        const aDir = join(aRoot, aid);
        const evPath = join(aDir, "events.jsonl");
        if (!existsSync(evPath)) continue;
        try {
          const st = statSync(evPath);
          if (now - st.mtimeMs < STALE_EVENTS_COMPRESS_AGE_MS) continue;
          const pid = readPidFile(join(aDir, "pi.pid"));
          if (isPidAlive(pid) && isWorkerDirRecentlyActive(aDir, st.mtimeMs)) continue;
          if (compressFileWithZstd(evPath)) compressedCount += 1;
        } catch { /* ignore */ }
      }
    }
  }
  return compressedCount;
}

function findDiskRunsForAgent(fleetHome, agentId, filter = {}) {
  const runsDir = join(fleetHome, "runs");
  if (!existsSync(runsDir)) return [];
  let runNames;
  try { runNames = readdirSync(runsDir); } catch { return []; }
  const withMtime = [];
  for (const name of runNames) {
    const full = join(runsDir, name);
    try {
      const st = statSync(full);
      if (st.isDirectory()) withMtime.push({ name, full, mtimeMs: st.mtimeMs });
    } catch { /* ignore */ }
  }
  withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const targetLow = String(agentId || "").toLowerCase();
  const normPath = (p) => String(p || "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const wantBoard = filter.boardId ? String(filter.boardId).trim().toLowerCase() : "";
  const wantCwd = filter.cwd ? normPath(filter.cwd) : "";
  const wantRunId = filter.runId ? String(filter.runId).trim() : "";

  const matches = [];
  for (const run of withMtime) {
    if (wantRunId && run.name !== wantRunId) continue;
    const aDir = join(run.full, "agents", agentId);
    if (!existsSync(aDir)) continue;
    const stateDoc = readJsonSafe(join(aDir, "state.json")) || null;
    const agentDoc = readJsonSafe(join(aDir, "agent.json")) || null;
    if (!stateDoc && !agentDoc) continue;
    const resolvedId = (stateDoc && stateDoc.id) || (agentDoc && agentDoc.id) || agentId;
    if (resolvedId.toLowerCase() !== targetLow) continue;
    const boardId = (stateDoc && (stateDoc.board_id || stateDoc.boardId))
      || (agentDoc && (agentDoc.board_id || agentDoc.boardId)) || "";
    const repoCwd = (stateDoc && (stateDoc.repo_cwd || stateDoc.repoCwd || stateDoc.cwd))
      || (agentDoc && (agentDoc.repo_cwd || agentDoc.repoCwd || agentDoc.cwd)) || "";
    if (wantBoard && boardId.toLowerCase() !== wantBoard) continue;
    if (wantCwd && normPath(repoCwd) !== wantCwd) continue;
    matches.push({
      runId: run.name,
      agentId: resolvedId,
      agentDir: aDir,
      stateDoc,
      agentDoc,
      boardId: boardId || undefined,
      repoCwd: repoCwd || undefined,
      mtimeMs: run.mtimeMs,
    });
    if (matches.length >= 10) break;
  }
  return matches;
}

function sendWorkerIpcCommand(endpoint, cmd, timeoutMs = 4_000) {
  return new Promise((resolveIpc) => {
    if (typeof endpoint !== "string" || !endpoint.trim() || !cmd || typeof cmd !== "object") {
      resolveIpc({ ok: false, error: "Missing worker IPC endpoint or command" });
      return;
    }
    const reqId = typeof cmd.id === "string" && cmd.id ? cmd.id : `ipc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const payload = { ...cmd, id: reqId };
    let settled = false;
    let buf = "";
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      resolveIpc(result);
    };
    const sock = createConnection(endpoint);
    sock.setEncoding("utf8");
    const timer = setTimeout(() => {
      finish({ ok: false, error: `Worker IPC "${payload.type}" timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();

    sock.on("connect", () => {
      try {
        sock.write(`${JSON.stringify(payload)}\n`, "utf8");
      } catch (err) {
        finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
    sock.on("data", (chunk) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          try {
            const resp = JSON.parse(line);
            finish({ ok: true, response: resp });
            return;
          } catch {
            /* ignore malformed line */
          }
        }
        nl = buf.indexOf("\n");
      }
    });
    sock.on("error", (err) => {
      finish({ ok: false, error: err && err.code ? `IPC ${err.code}` : (err instanceof Error ? err.message : String(err)) });
    });
    sock.on("close", () => {
      if (!settled) finish({ ok: false, error: "Worker IPC closed before response" });
    });
  });
}

function listLiveWorkersFromDisk(fleetHome) {
  const runsDir = join(fleetHome, "runs");
  const latest = scanLatestAgentRuns(runsDir, 0);
  const out = [];
  for (const [agentId, entry] of latest.entries()) {
    const ag = readJsonSafe(join(entry.agentDir, "agent.json")) || {};
    const supPid = Number.isInteger(ag.supervisor_pid) ? ag.supervisor_pid : 0;
    const supAlive = supPid > 0 && isPidAlive(supPid) && isWorkerDirRecentlyActive(entry.agentDir, entry.mtimeMs);
    const st = entry.stateDoc || null;
    const isIdlePersistent = Boolean(st && st.status === "idle" && (entry.alive || supAlive));
    const isRunning = Boolean((!st && (entry.alive || supAlive)));
    if (!isRunning && !isIdlePersistent) continue;
    const eventsPath = join(entry.agentDir, "events.jsonl");
    const peek = peekRunningEventsTail(eventsPath);
    const modelStr = ag.provider
      ? `${ag.provider}/${ag.model || ""}${ag.thinking ? `:${ag.thinking}` : ""}`
      : (ag.model || undefined);
    out.push({
      agent_id: ag.id || agentId,
      run_id: ag.runId || entry.runId,
      status: isIdlePersistent ? "idle" : "running",
      mode: ag.mode || "rpc",
      persistent: Boolean(ag.persistent) || undefined,
      role: ag.role || "worker",
      owner: ag.owner || undefined,
      model: modelStr,
      board_id: ag.board_id || undefined,
      thread: ag.thread || ag.role || "General",
      cwd: ag.cwd || ag.repo_cwd || undefined,
      repo_cwd: ag.repo_cwd || ag.cwd || undefined,
      worktree: ag.worktree || undefined,
      worktree_root: ag.worktreeRoot || undefined,
      branch: ag.branch || undefined,
      allow_write: Array.isArray(ag.allowWrite) ? ag.allowWrite : [],
      deny_commands: Array.isArray(ag.denyCommands) ? ag.denyCommands : [],
      no_commit: Boolean(ag.noCommit),
      session_file: ag.session_file || undefined,
      events_path: eventsPath,
      agent_dir: entry.agentDir,
      pid: entry.pid || supPid || 0,
      supervisor_pid: supPid || 0,
      ipc_endpoint: typeof ag.ipc_endpoint === "string" && ag.ipc_endpoint ? ag.ipc_endpoint : undefined,
      turns: (st && st.turns) || 0,
      tool_calls: (st && st.tool_calls) || 0,
      cost_usd: (st && st.cost_usd) || 0,
      last_tool: peek.lastTool || undefined,
      started_at_ms: entry.mtimeMs || Date.now(),
      detached_from_disk: true,
    });
  }
  return out;
}

function resolveHostSessionEnv(env = process.env) {
  const e = env && typeof env === "object" ? env : {};
  const clean = (v) => (typeof v === "string" ? v.trim() : "");
  const genericId = clean(e.PI_SWARM_SESSION_ID) || clean(e.SWARM_SESSION_ID) || clean(e.PI_SESSION_ID);
  const genericClient = clean(e.PI_SWARM_CLIENT) || clean(e.SWARM_CLIENT);
  const genericHandle = clean(e.PI_SWARM_HANDLE) || clean(e.SWARM_HANDLE) || clean(e.PI_BOARD_OWNER);
  if (genericId) {
    return {
      sessionId: genericId,
      client: genericClient || undefined,
      handle: genericHandle ? genericHandle.replace(/^@+/, "").toLowerCase() : undefined,
    };
  }
  const adapters = [
    ["ANTIGRAVITY_CONVERSATION_ID", "antigravity"],
    ["CLAUDE_SESSION_ID", "claude-code"],
    ["CURSOR_SESSION_ID", "cursor"],
    ["OPENCODE_SESSION_ID", "opencode"],
    ["CODEX_SESSION_ID", "codex"],
    ["VSCODE_SESSION_ID", "vscode"],
  ];
  for (const [key, client] of adapters) {
    const val = clean(e[key]);
    if (val) {
      return {
        sessionId: val,
        client: genericClient || client,
        handle: genericHandle ? genericHandle.replace(/^@+/, "").toLowerCase() : undefined,
      };
    }
  }
  return {
    sessionId: "",
    client: genericClient || undefined,
    handle: genericHandle ? genericHandle.replace(/^@+/, "").toLowerCase() : undefined,
  };
}

module.exports = {
  MAX_EVENTS_WINDOW_BYTES,
  STALE_PID_MAX_IDLE_MS,
  getAgentDir,
  getFleetHome,
  readJsonSafe,
  isPidAlive,
  readPidFile,
  readHeadFileBounded,
  readTailFileBounded,
  parseEventsBufferView,
  readWorkerEventsRange,
  peekRunningEventsTail,
  listDiskRuns,
  listLiveWorkersFromDisk,
  sendWorkerIpcCommand,
  scanLatestAgentRuns,
  findDiskRunsForAgent,
  listDiskBoards,
  getSwarmDir,
  ensureSwarmRecord,
  readSwarmMembers,
  upsertSwarmMember,
  readSwarmPlan,
  upsertSwarmPlan,
  readUiPrefs,
  writeUiPrefs,
  readBoardCursor,
  writeBoardCursorMonotonic,
  readPresence,
  listPresence,
  writePresence,
  resolveHostSessionEnv,
  readActiveWorkspace,
  writeActiveWorkspace,
  ensureSessionDecompressed,
  compressStaleFleetFiles,
};
