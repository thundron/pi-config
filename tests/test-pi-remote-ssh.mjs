import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const busClient = require("../bin/pi-bus-client.cjs");
const remoteSsh = require("../bin/pi-remote-ssh.cjs");

const REPO_ROOT = resolve(import.meta.dirname, "..");
const BUSD_BIN = join(REPO_ROOT, "bus", "zig-out", "bin", process.platform === "win32" ? "pi-busd.exe" : "pi-busd");

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function waitFor(predicate, timeoutMs = 3_000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

function httpJson(url, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body !== undefined ? JSON.stringify(body) : "";
    const reqHeaders = { ...headers };
    if (method === "POST") {
      reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = Buffer.byteLength(payload, "utf8");
    }
    const req = http.request(url, { method, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(raw); } catch { json = null; }
        resolveReq({ status: res.statusCode, raw, json });
      });
    });
    req.on("error", rejectReq);
    if (method === "POST") req.write(payload);
    req.end();
  });
}

test("pi-remote-ssh builds safe Windows & POSIX SSH RPC specs with -R tunnel and rejects injection", () => {
  assert.throws(() => remoteSsh.buildSshRpcSpawnSpec({ host: "-oProxyCommand=evil", remoteCwd: "/tmp", agentId: "w1", piBaseArgs: [] }));

  const winSpec = remoteSsh.buildSshRpcSpawnSpec({
    host: "annaclara",
    remoteCwd: "C:\\Users\\annac\\development\\Victory",
    agentId: "w-remote",
    piBaseArgs: ["--mode", "rpc", "--model", "gpt-6.2-sol"],
    envVars: { PI_BOARD_ID: "victory", PI_BOARD_TOKEN: "tok123", PI_GUARDIAN_ROLE: "worker" },
    localBusPort: 54321,
    persistSession: true,
  });
  assert.equal(winSpec.remoteIsWindows, true);
  assert.equal(winSpec.tunnelPort, 54321);
  assert.ok(winSpec.argv.includes("-T"));
  assert.ok(winSpec.argv.includes("BatchMode=yes"));
  assert.ok(winSpec.argv.includes("-R"));
  assert.ok(winSpec.argv.includes("127.0.0.1:54321:127.0.0.1:54321"));
  const remoteCmd = winSpec.argv[winSpec.argv.length - 1];
  assert.match(remoteCmd, /^powershell -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand /);
  const decodedPs = Buffer.from(remoteCmd.split(" ").pop(), "base64").toString("utf16le");
  assert.match(decodedPs, /\$ProgressPreference = 'SilentlyContinue'/);
  assert.match(decodedPs, /\$env:PI_BOARD_URL = 'http:\/\/127\.0\.0\.1:54321'/);
  assert.match(decodedPs, /\$env:PI_BOARD_TOKEN = 'tok123'/);
  assert.match(decodedPs, /Set-Location -LiteralPath 'C:\\Users\\annac\\development\\Victory'/);
  assert.match(decodedPs, /remote-sessions\\w-remote\.jsonl/);

  const posixSpec = remoteSsh.buildSshRpcSpawnSpec({
    host: "buildbox",
    remoteCwd: "/home/dev/victory",
    agentId: "w-linux",
    piBaseArgs: ["--mode", "rpc", "--model", "gpt-6.2-sol"],
    envVars: { PI_BOARD_ID: "victory", PI_BOARD_TOKEN: "tok456" },
    localBusPort: 55111,
    persistSession: true,
  });
  assert.equal(posixSpec.remoteIsWindows, false);
  const posixCmd = posixSpec.argv[posixSpec.argv.length - 1];
  assert.match(posixCmd, /^sh -c /);
  assert.ok(posixCmd.includes("http://127.0.0.1:55111"), "POSIX command must carry PI_BOARD_URL");
  assert.ok(posixCmd.includes("/home/dev/victory"), "POSIX command must cd to remote_cwd");
  assert.ok(posixCmd.includes("; exec pi "), "POSIX command must not short-circuit exec pi if optional extension is absent");
});

test("Windows worker subshell env helper sets BASH_ENV + GIT_SSH so Git Bash uses Windows OpenSSH", () => {
  if (process.platform !== "win32") return;
  const tmpAgent = makeTempDir("pi-ssh-env-");
  try {
    const nextEnv = remoteSsh.applyWindowsSshSubshellEnv({ PATH: process.env.PATH }, tmpAgent);
    assert.match(nextEnv.GIT_SSH || "", /System32\\OpenSSH\\ssh\.exe$/i);
    assert.ok(nextEnv.BASH_ENV && existsSync(nextEnv.BASH_ENV.replace(/\//g, "\\")));
    const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
    if (existsSync(gitBash)) {
      const probe = spawnSync(gitBash, ["-c", "type ssh"], {
        encoding: "utf8",
        env: { ...process.env, BASH_ENV: nextEnv.BASH_ENV },
        timeout: 5_000,
      });
      assert.equal(probe.status, 0, probe.stderr);
      assert.match(probe.stdout, /ssh is a function[\s\S]*System32\/OpenSSH\/ssh\.exe/i);
    }
  } finally {
    rmSync(tmpAgent, { recursive: true, force: true });
  }
});

test("Zig pi-busd HTTP board bridge (/board/post, /board/read, Bearer auth, SSE) unifies remote & local swarm", async () => {
  assert.ok(existsSync(BUSD_BIN), `Missing compiled binary at ${BUSD_BIN}`);
  const fleetHome = makeTempDir("pi-busd-http-");
  const proc = spawn(BUSD_BIN, ["serve", "--fleet-home", fleetHome], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  try {
    const up = await waitFor(async () => {
      const r = await busClient.busRequest(fleetHome, { type: "ping" }, { autoStart: false, binPath: BUSD_BIN });
      return r.ok;
    });
    assert.ok(up, "pi-busd failed to start");

    const meta = busClient.readBusMeta(fleetHome);
    assert.ok(meta && meta.sse_origin && meta.auth_token);
    const authHdr = { Authorization: `Bearer ${meta.auth_token}` };

    // 1. Auth guard on /board/post and /board/read
    const unauthPost = await httpJson(`${meta.sse_origin}/board/post`, {
      method: "POST",
      body: { board_id: "victory", entry: { sender: "remote1", message: "nope" } },
    });
    assert.equal(unauthPost.status, 403);
    const unauthRead = await httpJson(`${meta.sse_origin}/board/read?board=victory&since_offset=0`);
    assert.equal(unauthRead.status, 403);

    // 2. Open Bearer-authenticated SSE stream (as remote board.ts does over -R tunnel)
    const sseChunks = [];
    const sseReq = http.request(`${meta.sse_origin}/events?board=victory`, { method: "GET", headers: authHdr }, (res) => {
      assert.equal(res.statusCode, 200);
      res.setEncoding("utf8");
      res.on("data", (c) => sseChunks.push(c));
    });
    sseReq.end();

    // 3. Remote worker posts via HTTP POST /board/post with annaclara-gpu lock claim!
    const postRes = await httpJson(`${meta.sse_origin}/board/post`, {
      method: "POST",
      headers: authHdr,
      body: {
        board_id: "victory",
        entry: {
          id: "rem-1",
          sender: "w-annaclara",
          kind: "message",
          mentions: ["coordinator"],
          facts: { lock: { resource: "annaclara-gpu", action: "claim" } },
          message: "@coordinator RX 6950 XT oracle run started",
        },
      },
    });
    assert.equal(postRes.status, 200, postRes.raw);
    assert.equal(postRes.json.ok, true);
    assert.equal(postRes.json.seq, 1);

    // 4. Verify local WAL written + bus snapshot tracks annaclara-gpu lock!
    const wal = readFileSync(join(fleetHome, "boards", "victory.jsonl"), "utf8");
    assert.match(wal, /RX 6950 XT oracle run started/);
    const snap = await busClient.busRequest(fleetHome, { type: "snapshot", board_id: "victory" }, { autoStart: false });
    assert.equal(snap.response.boards[0].locks[0].resource, "annaclara-gpu");
    assert.equal(snap.response.boards[0].locks[0].holder, "w-annaclara");

    // 5. Coordinator posts local IPC message mentioning @w-annaclara -> pushed over SSE to remote!
    const p2 = await busClient.busRequest(fleetHome, {
      type: "publish",
      board_id: "victory",
      entry: { id: "loc-2", sender: "coordinator", kind: "message", mentions: ["w-annaclara"], message: "@w-annaclara switch to wave64 test" },
    }, { autoStart: false });
    assert.equal(p2.response.seq, 2);

    assert.ok(
      await waitFor(() => sseChunks.join("").includes("switch to wave64 test")),
      "Remote SSE subscriber must receive coordinator @mention over HTTP",
    );

    // 6. Remote worker reads via GET /board/read?board=victory&since_offset=0
    const read1 = await httpJson(`${meta.sse_origin}/board/read?board=victory&since_offset=0&limit=10`, { headers: authHdr });
    assert.equal(read1.status, 200);
    assert.equal(read1.json.entries.length, 2);
    assert.equal(read1.json.entries[1].id, "loc-2");

    // Incremental read from next_offset returns 0 entries
    const read2 = await httpJson(
      `${meta.sse_origin}/board/read?board=victory&since_offset=${read1.json.next_offset}&limit=10`,
      { headers: authHdr },
    );
    assert.equal(read2.status, 200);
    assert.equal(read2.json.entries.length, 0);

    sseReq.destroy();
    await busClient.busRequest(fleetHome, { type: "shutdown_for_upgrade" }, { autoStart: false });
  } finally {
    try { proc.kill(); } catch { /* ignore */ }
    rmSync(fleetHome, { recursive: true, force: true });
  }
});

test("resolveIncrementalBundleSpec selects 0-byte no-op, incremental <base>..HEAD, or full fallback", async () => {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).stdout.trim();
  const parent = spawnSync("git", ["rev-parse", "HEAD~1"], { cwd: REPO_ROOT, encoding: "utf8" }).stdout.trim();

  // 1. Remote already has HEAD -> 0-byte already_present
  const p0 = await remoteSsh.resolveIncrementalBundleSpec(REPO_ROOT, head, parent, true);
  assert.equal(p0.mode, "already_present");
  const pSame = await remoteSsh.resolveIncrementalBundleSpec(REPO_ROOT, head, head, false);
  assert.equal(pSame.mode, "already_present");

  // 2. Remote at parent commit -> incremental <parent>..HEAD!
  const pInc = await remoteSsh.resolveIncrementalBundleSpec(REPO_ROOT, head, parent, false);
  assert.equal(pInc.mode, "incremental");
  assert.equal(pInc.baseSha, parent);
  assert.equal(pInc.revSpec, `${parent}..HEAD`);

  // 3. Unknown remote SHA -> full HEAD streaming fallback
  const pFull = await remoteSsh.resolveIncrementalBundleSpec(REPO_ROOT, head, "0".repeat(40), false);
  assert.equal(pFull.mode, "full");
  assert.equal(pFull.revSpec, "HEAD");
});
