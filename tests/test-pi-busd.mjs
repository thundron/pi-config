import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const busClient = require("../bin/pi-bus-client.cjs");

const REPO_ROOT = resolve(import.meta.dirname, "..");
const BUSD_BIN = join(REPO_ROOT, "bus", "zig-out", "bin", process.platform === "win32" ? "pi-busd.exe" : "pi-busd");

function makeTempFleet() {
  return mkdtempSync(join(tmpdir(), "pi-busd-test-"));
}

async function waitFor(predicate, timeoutMs = 3_000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

test("pi-busd binary exists and endpoint matches Node derivation", () => {
  assert.ok(existsSync(BUSD_BIN), `Missing compiled binary at ${BUSD_BIN}`);
  const fleetHome = makeTempFleet();
  try {
    const zigEp = execFileSync(BUSD_BIN, ["endpoint", "--fleet-home", fleetHome], { encoding: "utf8" }).trim();
    const nodeEp = busClient.deriveBusEndpoint(fleetHome);
    assert.equal(zigEp, nodeEp, "Zig and Node must derive identical IPC endpoints");
  } finally {
    rmSync(fleetHome, { recursive: true, force: true });
  }
});

test("pi-busd full lifecycle: single-winner, WAL publish, pub/sub, mux RPC, EOF drop, SSE, restart hydration", async () => {
  const fleetHome = makeTempFleet();
  const proc = spawn(BUSD_BIN, ["serve", "--fleet-home", fleetHome], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  try {
    // 1. Wait for bus to answer ping
    const up = await waitFor(async () => {
      const r = await busClient.busRequest(fleetHome, { type: "ping" }, { autoStart: false, binPath: BUSD_BIN });
      return r.ok && r.response && r.response.type === "pong";
    });
    assert.ok(up, "pi-busd failed to answer ping");

    // 2. Single-winner check: second serve instance must exit 0 with already_running
    const raceOut = execFileSync(BUSD_BIN, ["serve", "--fleet-home", fleetHome], {
      encoding: "utf8",
      timeout: 3_000,
    }).trim();
    assert.match(raceOut, /already_running/);

    // 3. bus.json metadata & SSE auth check
    const meta = busClient.readBusMeta(fleetHome);
    assert.ok(meta && meta.sse_origin && meta.auth_token, "bus.json should publish sse_origin and auth_token");

    const forbiddenStatus = await new Promise((resolveStatus) => {
      http.get(`${meta.sse_origin}/events?token=wrong`, (res) => {
        res.resume();
        resolveStatus(res.statusCode);
      });
    });
    assert.equal(forbiddenStatus, 403, "SSE must reject invalid token");

    const sseEvents = [];
    const sseReq = http.get(`${meta.sse_origin}/events?token=${meta.auth_token}&board=victory`, (res) => {
      assert.equal(res.statusCode, 200);
      res.setEncoding("utf8");
      res.on("data", (chunk) => sseEvents.push(chunk));
    });

    // 4. Connect a subscriber (mode=all watching w1) and a live worker (w1)
    const subEvents = [];
    const subConn = busClient.createBusConnection({
      fleetHome,
      autoStart: false,
      reconnect: false,
      onMessage: (m) => subEvents.push(m),
    });
    assert.ok(await subConn.connect());
    const subAck = await subConn.request({
      type: "subscribe",
      board_id: "victory",
      self: "coordinator",
      mentions: ["coordinator"],
      watched_ids: ["w1"],
      mode: "all",
    });
    assert.ok(subAck.ok);

    const workerEvents = [];
    const workerConn = busClient.createBusConnection({
      fleetHome,
      autoStart: false,
      reconnect: false,
      onMessage: (m) => {
        workerEvents.push(m);
        if (m.type === "rpc_fwd") {
          workerConn.send({
            type: "rpc_res",
            req_id: m.req_id,
            ok: true,
            echo_cmd: m.cmd,
            echo_msg: m.payload && m.payload.message,
          });
        }
      },
    });
    assert.ok(await workerConn.connect());
    const helloAck = await workerConn.request({
      type: "hello",
      role: "worker",
      id: "w1",
      run_id: "run-42",
      board_id: "victory",
      owner: "coordinator",
      thread: "wave1",
      worker_role: "worker",
      allow_write: ["src/a.zig"],
    });
    assert.ok(helloAck.ok);

    // 5. Publish routine handoff from watched worker w1 -> suppressed for mode=all subscriber!
    const p1 = await busClient.busRequest(fleetHome, {
      type: "publish",
      board_id: "victory",
      entry: {
        id: "m1",
        sender: "w1",
        kind: "handoff",
        mentions: ["coordinator"],
        facts: { lock: { resource: "gpu", action: "claim" } },
        message: "@coordinator done with phase 1",
      },
    }, { autoStart: false });
    assert.ok(p1.ok);
    assert.equal(p1.response.seq, 1);

    // 6. Publish direct @w1 status post from peer -> pushed LIVE to worker w1!
    const p2 = await busClient.busRequest(fleetHome, {
      type: "publish",
      board_id: "victory",
      entry: {
        id: "m2",
        sender: "w2",
        kind: "status",
        silent: true,
        mentions: ["w1"],
        message: "@w1 pair_highs contract updated",
      },
    }, { autoStart: false });
    assert.ok(p2.ok);
    assert.equal(p2.response.seq, 2);

    assert.ok(
      await waitFor(() => workerEvents.some((e) => e.type === "event" && e.entry && e.entry.id === "m2")),
      "Direct @w1 status post must push live to worker socket",
    );

    // 7. Publish blocker from watched worker w1 -> MUST wake mode=all subscriber immediately!
    const p3 = await busClient.busRequest(fleetHome, {
      type: "publish",
      board_id: "victory",
      entry: {
        id: "m3",
        sender: "w1",
        kind: "blocker",
        mentions: ["coordinator"],
        message: "@coordinator [BLOCKED] need schema decision",
      },
    }, { autoStart: false });
    assert.ok(p3.ok);
    assert.equal(p3.response.seq, 3);

    assert.ok(
      await waitFor(() => subEvents.some((e) => e.type === "event" && e.entry && e.entry.id === "m3")),
      "Blocker from watched worker must wake subscriber immediately",
    );
    assert.ok(
      !subEvents.some((e) => e.type === "event" && e.entry && e.entry.id === "m1"),
      "Routine handoff from watched worker must be suppressed in mode=all",
    );

    // 8. Muxed RPC steer through bus socket -> worker replies!
    const rpc = await busClient.busRequest(fleetHome, {
      type: "rpc_req",
      target: "w1",
      cmd: "steer",
      payload: { message: "use fast path" },
    }, { autoStart: false });
    assert.ok(rpc.ok, `Expected mux RPC ok, got: ${JSON.stringify(rpc)}`);
    assert.equal(rpc.response.echo_cmd, "steer");
    assert.equal(rpc.response.echo_msg, "use fast path");

    // 9. <1ms Snapshot reflects live worker + GPU lock
    const t0 = performance.now();
    const snap = await busClient.busRequest(fleetHome, { type: "snapshot", board_id: "victory" }, { autoStart: false });
    const dtMs = performance.now() - t0;
    assert.ok(snap.ok);
    assert.equal(snap.response.workers.length, 1);
    assert.equal(snap.response.workers[0].id, "w1");
    assert.equal(snap.response.boards[0].locks.length, 1);
    assert.equal(snap.response.boards[0].locks[0].resource, "gpu");
    assert.equal(snap.response.boards[0].locks[0].holder, "w1");
    assert.ok(dtMs < 200, `Snapshot should be instant, took ${dtMs.toFixed(1)}ms`);

    // 10. SSE received live board_event frames
    assert.ok(
      await waitFor(() => sseEvents.join("").includes("event: board_event")),
      "SSE subscriber should receive live board_event",
    );

    // 11. Kernel-EOF worker disconnect removes worker and emits worker_settled!
    workerConn.close();
    assert.ok(
      await waitFor(() => subEvents.some((e) => e.type === "worker_settled" && e.agent_id === "w1")),
      "Closing worker socket must broadcast worker_settled immediately",
    );
    const snapAfter = await busClient.busRequest(fleetHome, { type: "snapshot", board_id: "victory" }, { autoStart: false });
    assert.equal(snapAfter.response.workers.length, 0);

    // 12. inbox_pull reads WAL + advances monotonic cursor
    const pull1 = await busClient.busRequest(fleetHome, {
      type: "inbox_pull",
      board_id: "victory",
      cursor_key: "victory--coord--s1",
    }, { autoStart: false });
    assert.ok(pull1.ok && pull1.response.initialized === true);
    const p4 = await busClient.busRequest(fleetHome, {
      type: "publish",
      board_id: "victory",
      entry: { id: "m4", sender: "peer", kind: "message", mentions: ["coordinator"], message: "@coordinator hi" },
    }, { autoStart: false });
    assert.equal(p4.response.seq, 4);
    const pull2 = await busClient.busRequest(fleetHome, {
      type: "inbox_pull",
      board_id: "victory",
      cursor_key: "victory--coord--s1",
    }, { autoStart: false });
    assert.ok(pull2.ok);
    assert.equal(pull2.response.entries.length, 1);
    assert.equal(pull2.response.entries[0].id, "m4");

    // 13. WAL durability on disk + clean shutdown_for_upgrade + cold-start hydration!
    const walLines = readFileSync(join(fleetHome, "boards", "victory.jsonl"), "utf8").trim().split("\n");
    assert.equal(walLines.length, 4);

    subConn.close();
    sseReq.destroy();

    const shut = await busClient.busRequest(fleetHome, { type: "shutdown_for_upgrade" }, { autoStart: false });
    assert.ok(shut.ok && shut.response.shutting_down === true);
    await new Promise((r) => proc.once("exit", r));

    // Restart fresh pi-busd on same fleetHome -> seq continues at 5 and GPU lock survives!
    const proc2 = spawn(BUSD_BIN, ["serve", "--fleet-home", fleetHome, "--no-sse"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    try {
      const up2 = await waitFor(async () => {
        const r = await busClient.busRequest(fleetHome, { type: "ping" }, { autoStart: false });
        return r.ok;
      });
      assert.ok(up2, "Restarted pi-busd failed to boot");

      const snap2 = await busClient.busRequest(fleetHome, { type: "snapshot", board_id: "victory" }, { autoStart: false });
      assert.equal(snap2.response.boards[0].seq, 4);
      assert.equal(snap2.response.boards[0].locks[0].resource, "gpu");

      const p5 = await busClient.busRequest(fleetHome, {
        type: "publish",
        board_id: "victory",
        entry: { id: "m5", sender: "w1", kind: "status", facts: { lock: { resource: "gpu", action: "release" } }, message: "free gpu" },
      }, { autoStart: false });
      assert.equal(p5.response.seq, 5, "Monotonic seq must survive restart");

      const snap3 = await busClient.busRequest(fleetHome, { type: "snapshot", board_id: "victory" }, { autoStart: false });
      assert.equal(snap3.response.boards[0].locks.length, 0, "GPU lock release must clear lock table");
    } finally {
      await busClient.busRequest(fleetHome, { type: "shutdown_for_upgrade" }, { autoStart: false }).catch(() => {});
      try { proc2.kill(); } catch { /* ignore */ }
    }
  } finally {
    try { proc.kill(); } catch { /* ignore */ }
    rmSync(fleetHome, { recursive: true, force: true });
  }
});
