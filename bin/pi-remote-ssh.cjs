"use strict";

// Cross-platform Remote SSH RPC Transport, Reverse-Tunnel Board Relay,
// Git HEAD/Dirty Sync, Remote Diff/Patch Collector, and Windows ssh-agent
// Subshell Fix for Pi Swarm workers.
//
// Strictly zero external dependencies (Node built-ins only).

const { execFile, spawn } = require("node:child_process");
const { existsSync, mkdirSync, writeFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { join } = require("node:path");

const SAFE_SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,127}$/;
const HEX_SHA_RE = /^[0-9a-fA-F]{40}$/;
const GLOB_META_RE = /[*?[]/;
const DEFAULT_SSH_TIMEOUT_MS = 120_000;

const WIN_SSH_ENV_SCRIPT = [
  "# Sourced automatically via BASH_ENV in Pi worker subshells on Windows so",
  "# `ssh`, `scp`, `sftp`, and `ssh-add` use Windows OpenSSH (which talks to the",
  "# Windows `ssh-agent` service) instead of MSYS2 `/usr/bin/ssh`.",
  "if [ -x /c/Windows/System32/OpenSSH/ssh.exe ]; then",
  '  ssh() { /c/Windows/System32/OpenSSH/ssh.exe "$@"; }',
  '  scp() { /c/Windows/System32/OpenSSH/scp.exe "$@"; }',
  '  sftp() { /c/Windows/System32/OpenSSH/sftp.exe "$@"; }',
  '  ssh-add() { /c/Windows/System32/OpenSSH/ssh-add.exe "$@"; }',
  "  export -f ssh scp sftp ssh-add 2>/dev/null || true",
  "fi",
  "",
].join("\n");

function isSafeSshHost(raw) {
  return typeof raw === "string" && SAFE_SSH_HOST_RE.test(raw.trim());
}

function resolveLocalSshBin() {
  if (process.platform === "win32") {
    const sysRoot = process.env.SystemRoot || "C:\\Windows";
    const winOpenSsh = join(sysRoot, "System32", "OpenSSH", "ssh.exe");
    if (existsSync(winOpenSsh)) return winOpenSsh;
  }
  return "ssh";
}

function isWindowsRemotePath(p) {
  return typeof p === "string" && /^[A-Za-z]:[\\/]/.test(p.trim());
}

/**
 * Ensures local Pi workers spawned on Windows inherit Windows' `ssh-agent`
 * inside Git Bash subshells by setting `GIT_SSH` + `BASH_ENV` -> win-ssh-env.sh.
 */
function applyWindowsSshSubshellEnv(env, agentDir) {
  if (process.platform !== "win32") return env;
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  const winOpenSsh = join(sysRoot, "System32", "OpenSSH", "ssh.exe");
  if (!existsSync(winOpenSsh)) return env;

  const out = { ...env };
  if (!out.GIT_SSH) out.GIT_SSH = winOpenSsh;
  if (!out.GIT_SSH_COMMAND) {
    out.GIT_SSH_COMMAND = "/c/Windows/System32/OpenSSH/ssh.exe -o BatchMode=yes";
  }
  if (!out.BASH_ENV) {
    const dir = agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
    const scriptPath = join(dir, "win-ssh-env.sh");
    try {
      if (!existsSync(scriptPath)) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(scriptPath, WIN_SSH_ENV_SCRIPT, "utf8");
      }
      // Git Bash accepts forward-slash Windows paths (e.g. C:/Users/.../win-ssh-env.sh)
      out.BASH_ENV = scriptPath.replace(/\\/g, "/");
    } catch {
      /* best-effort */
    }
  }
  return out;
}

function psSingleQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

function shSingleQuote(s) {
  return `'${String(s).replace(/'/g, "'\"'\"'")}'`;
}

function encodePsCommand(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}

function buildWindowsRemoteRpcCommand({ remoteCwd, envVars, piArgs, remoteSessionRelPath }) {
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    // Ensure standard Node/npm/Pi paths exist even in non-interactive OpenSSH sessions
    "$extra = @((Join-Path $HOME '.local\\bin'), (Join-Path $env:APPDATA 'npm'), 'C:\\Program Files\\nodejs', (Join-Path $env:LOCALAPPDATA 'Programs\\nodejs'))",
    "$env:PATH = (($extra | Where-Object { $_ -and (Test-Path $_) }) + @($env:PATH)) -join ';'",
  ];
  for (const [k, v] of Object.entries(envVars || {})) {
    if (v === undefined || v === null) continue;
    lines.push(`$env:${k} = ${psSingleQuote(String(v))}`);
  }
  if (remoteCwd) {
    lines.push(`Set-Location -LiteralPath ${psSingleQuote(remoteCwd)}`);
  }
  lines.push("$piArgs = @(" + (piArgs || []).map(psSingleQuote).join(", ") + ")");
  if (remoteSessionRelPath) {
    lines.push(`$sessPath = Join-Path $HOME ${psSingleQuote(remoteSessionRelPath)}`);
    lines.push("$sessDir = Split-Path -Parent $sessPath");
    lines.push("if (-not (Test-Path -LiteralPath $sessDir)) { New-Item -ItemType Directory -Force -Path $sessDir | Out-Null }");
    lines.push("$piArgs += @('--session', $sessPath)");
  }
  // Load remote guardian & board extensions if installed under ~/.pi/agent/extensions
  lines.push("$gExt = Join-Path $HOME '.pi\\agent\\extensions\\guardian.ts'");
  lines.push("if (Test-Path -LiteralPath $gExt) { $piArgs += @('--extension', $gExt) }");
  lines.push("$bExt = Join-Path $HOME '.pi\\agent\\extensions\\board.ts'");
  lines.push("if (Test-Path -LiteralPath $bExt) { $piArgs += @('--extension', $bExt) }");

  // Locate Pi runtime (prefer Node + real CLI script so raw stdio JSON-RPC never goes through cmd.exe wrapper)
  lines.push("$nodeCmd = Get-Command node -ErrorAction SilentlyContinue");
  lines.push("$launcher = Join-Path $HOME '.pi\\agent\\bin\\pi-launcher.js'");
  lines.push("$npmCli = Join-Path $env:APPDATA 'npm\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js'");
  lines.push("if ($nodeCmd -and (Test-Path -LiteralPath $launcher)) { & $nodeCmd.Source $launcher @piArgs; exit $LASTEXITCODE }");
  lines.push("if ($nodeCmd -and (Test-Path -LiteralPath $npmCli)) { & $nodeCmd.Source $npmCli @piArgs; exit $LASTEXITCODE }");
  lines.push("$piCmd = Get-Command pi -ErrorAction SilentlyContinue");
  lines.push("if ($piCmd) { & $piCmd.Source @piArgs; exit $LASTEXITCODE }");
  lines.push("[Console]::Error.WriteLine('pi-remote-ssh: neither node+pi-coding-agent nor pi found on remote host PATH')");
  lines.push("exit 127");

  const b64 = encodePsCommand(lines.join("\n"));
  return `powershell -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${b64}`;
}

function buildPosixRemoteRpcCommand({ remoteCwd, envVars, piArgs, remoteSessionRelPath }) {
  const parts = [];
  parts.push('export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"');
  for (const [k, v] of Object.entries(envVars || {})) {
    if (v === undefined || v === null) continue;
    parts.push(`export ${k}=${shSingleQuote(String(v))}`);
  }
  if (remoteCwd) {
    parts.push(`cd ${shSingleQuote(remoteCwd)}`);
  }
  const baseArgs = (piArgs || []).map(shSingleQuote).join(" ");
  let extra = "";
  if (remoteSessionRelPath) {
    const sessExpr = `"$HOME/${remoteSessionRelPath.replace(/\\/g, "/")}"`;
    parts.push(`mkdir -p "$(dirname ${sessExpr})"`);
    extra += ` --session ${sessExpr}`;
  }
  parts.push(
    'EXT_ARGS=""; ' +
    '[ -f "$HOME/.pi/agent/extensions/guardian.ts" ] && EXT_ARGS="$EXT_ARGS --extension $HOME/.pi/agent/extensions/guardian.ts"; ' +
    '[ -f "$HOME/.pi/agent/extensions/board.ts" ] && EXT_ARGS="$EXT_ARGS --extension $HOME/.pi/agent/extensions/board.ts"; ' +
    `exec pi ${baseArgs}${extra} $EXT_ARGS`,
  );
  return `sh -c ${shSingleQuote(parts.join(" && "))}`;
}

function buildSshRpcSpawnSpec({
  host,
  remoteCwd,
  agentId,
  piBaseArgs,
  envVars,
  localBusPort,
  remoteTunnelPort,
  persistSession = true,
  remoteSessionRelPath,
}) {
  if (!isSafeSshHost(host)) {
    throw new Error(`Invalid SSH host "${String(host)}"`);
  }
  const winRemote = isWindowsRemotePath(remoteCwd);
  const tunnelPort = localBusPort > 0 ? (remoteTunnelPort || localBusPort) : 0;
  const fullEnv = { ...envVars };
  if (tunnelPort > 0) {
    fullEnv.PI_BOARD_URL = `http://127.0.0.1:${tunnelPort}`;
  }
  const sessRel = persistSession
    ? (remoteSessionRelPath || (winRemote
      ? `.pi\\fleet\\remote-sessions\\${agentId}.jsonl`
      : `.pi/fleet/remote-sessions/${agentId}.jsonl`))
    : "";

  const remoteCmd = winRemote
    ? buildWindowsRemoteRpcCommand({ remoteCwd, envVars: fullEnv, piArgs: piBaseArgs, remoteSessionRelPath: sessRel })
    : buildPosixRemoteRpcCommand({ remoteCwd, envVars: fullEnv, piArgs: piBaseArgs, remoteSessionRelPath: sessRel });

  const argv = [
    "-T",
    "-o", "BatchMode=yes",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "ExitOnForwardFailure=no",
  ];
  if (localBusPort > 0 && tunnelPort > 0) {
    argv.push("-R", `127.0.0.1:${tunnelPort}:127.0.0.1:${localBusPort}`);
  }
  argv.push(host, remoteCmd);

  return {
    bin: resolveLocalSshBin(),
    argv,
    remoteIsWindows: winRemote,
    remoteSessionRelPath: sessRel || undefined,
    tunnelPort: tunnelPort || undefined,
  };
}

function execFilePromise(bin, args, opts = {}) {
  return new Promise((resolveExec) => {
    execFile(bin, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      resolveExec({
        ok: !err,
        code: err && typeof err.code === "number" ? err.code : (err ? 1 : 0),
        stdout: stdout || "",
        stderr: stderr || "",
        error: err ? err.message : undefined,
      });
    });
  });
}

function pipeStreamToSsh(host, remoteCmd, inputBuf, timeoutMs = DEFAULT_SSH_TIMEOUT_MS) {
  return new Promise((resolvePipe) => {
    const sshBin = resolveLocalSshBin();
    const child = spawn(sshBin, ["-T", "-o", "BatchMode=yes", host, remoteCmd], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolvePipe(res);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      finish({ ok: false, code: 124, stdout, stderr, error: "SSH command timed out" });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("error", (err) => finish({ ok: false, code: 1, stdout, stderr, error: err.message }));
    child.once("close", (code) => finish({ ok: code === 0, code: code ?? 1, stdout, stderr, error: code === 0 ? undefined : (stderr.trim() || `exit ${code}`) }));

    child.stdin.on("error", () => { /* remote closed stdin early */ });
    if (inputBuf && inputBuf.length > 0) {
      child.stdin.end(inputBuf);
    } else {
      child.stdin.end();
    }
  });
}

/**
 * Probes remote repo HEAD and whether `localHeadSha` is already present on remote.
 */
async function probeRemoteGitState({ host, remoteCwd, localHeadSha, timeoutMs = 15_000 }) {
  const winRemote = isWindowsRemotePath(remoteCwd);
  let cmd;
  if (winRemote) {
    const ps = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "$ProgressPreference = 'SilentlyContinue'",
      `Set-Location -LiteralPath ${psSingleQuote(remoteCwd)}`,
      `$rh = (& git rev-parse HEAD 2>$null | Out-String).Trim()`,
      `& git cat-file -e ${psSingleQuote(`${localHeadSha}^{commit}`)} 2>$null`,
      "$has = if ($LASTEXITCODE -eq 0) { '1' } else { '0' }",
      "Write-Output \"REMOTE_HEAD=$rh\"",
      "Write-Output \"HAS_HEAD=$has\"",
      "exit 0",
    ].join("\n");
    cmd = `powershell -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${encodePsCommand(ps)}`;
  } else {
    const sh = [
      `cd ${shSingleQuote(remoteCwd)}`,
      'rh="$(git rev-parse HEAD 2>/dev/null || true)"',
      `if git cat-file -e ${shSingleQuote(`${localHeadSha}^{commit}`)} 2>/dev/null; then has=1; else has=0; fi`,
      'printf "REMOTE_HEAD=%s\\nHAS_HEAD=%s\\n" "$rh" "$has"',
    ].join(" && ");
    cmd = `sh -c ${shSingleQuote(sh)}`;
  }
  const res = await execFilePromise(resolveLocalSshBin(), ["-T", "-o", "BatchMode=yes", host, cmd], {
    encoding: "utf8",
    timeout: timeoutMs,
  });
  if (!res.ok) return { ok: false, error: res.error || res.stderr.trim() || "remote_probe_failed" };
  const rhMatch = res.stdout.match(/REMOTE_HEAD=([0-9a-fA-F]{40})/);
  const hasMatch = res.stdout.match(/HAS_HEAD=([01])/);
  return {
    ok: true,
    remoteHead: rhMatch ? rhMatch[1] : "",
    hasHead: hasMatch ? hasMatch[1] === "1" : false,
  };
}

/**
 * Computes the minimal bundle rev-spec locally given `localHeadSha` and `remoteHeadSha`.
 *   - `{ mode: "already_present" }` when remote already has `localHeadSha` (0 bytes!)
 *   - `{ mode: "incremental", revSpec: "<mergeBase>..HEAD", baseSha }` when shared ancestor exists
 *   - `{ mode: "full", revSpec: "HEAD" }` only when no shared history exists
 */
async function resolveIncrementalBundleSpec(localCwd, localHeadSha, remoteHeadSha, remoteHasHead = false) {
  if (remoteHasHead || (remoteHeadSha && remoteHeadSha.toLowerCase() === localHeadSha.toLowerCase())) {
    return { mode: "already_present" };
  }
  if (remoteHeadSha && HEX_SHA_RE.test(remoteHeadSha)) {
    const hasRemoteLocal = await execFilePromise("git", ["cat-file", "-e", `${remoteHeadSha}^{commit}`], {
      cwd: localCwd,
      encoding: "utf8",
      timeout: 5_000,
    });
    if (hasRemoteLocal.ok) {
      const mb = await execFilePromise("git", ["merge-base", remoteHeadSha, "HEAD"], {
        cwd: localCwd,
        encoding: "utf8",
        timeout: 10_000,
      });
      const baseSha = mb.ok ? mb.stdout.trim() : "";
      if (HEX_SHA_RE.test(baseSha)) {
        if (baseSha.toLowerCase() === localHeadSha.toLowerCase()) {
          return { mode: "already_present" };
        }
        return { mode: "incremental", revSpec: `${baseSha}..HEAD`, baseSha };
      }
    }
  }
  return { mode: "full", revSpec: "HEAD" };
}

/**
 * Streams `git bundle create - <revSpec>` stdout directly into `ssh` stdin
 * (zero intermediate RAM buffer / zero maxBuffer cap!).
 */
function streamGitBundleToSsh({ localCwd, revSpec, host, remoteCmd, timeoutMs = DEFAULT_SSH_TIMEOUT_MS }) {
  return new Promise((resolveStream) => {
    const gitProc = spawn("git", ["bundle", "create", "-", revSpec], {
      cwd: localCwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const sshProc = spawn(resolveLocalSshBin(), ["-T", "-o", "BatchMode=yes", host, remoteCmd], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let gitStderr = "";
    let sshStdout = "";
    let sshStderr = "";
    let gitCode = null;
    let sshCode = null;
    let bytesStreamed = 0;
    let done = false;

    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveStream(res);
    };

    const timer = setTimeout(() => {
      try { gitProc.kill("SIGTERM"); } catch { /* ignore */ }
      try { sshProc.kill("SIGTERM"); } catch { /* ignore */ }
      finish({ ok: false, bytesStreamed, error: `Streaming git bundle (${revSpec}) timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();

    gitProc.stdout.on("data", (chunk) => { bytesStreamed += chunk.length; });
    gitProc.stderr.setEncoding("utf8");
    gitProc.stderr.on("data", (d) => { gitStderr += d; });
    sshProc.stdout.setEncoding("utf8");
    sshProc.stderr.setEncoding("utf8");
    sshProc.stdout.on("data", (d) => { sshStdout += d; });
    sshProc.stderr.on("data", (d) => { sshStderr += d; });

    sshProc.stdin.on("error", () => { /* remote closed stdin early */ });
    gitProc.stdout.pipe(sshProc.stdin);

    const maybeDone = () => {
      if (gitCode === null || sshCode === null) return;
      if (gitCode !== 0) {
        finish({ ok: false, bytesStreamed, error: `Local git bundle (${revSpec}) failed (exit ${gitCode}): ${gitStderr.trim()}` });
      } else if (sshCode !== 0) {
        finish({ ok: false, bytesStreamed, error: `Remote HEAD sync failed (exit ${sshCode}): ${sshStderr.trim() || sshStdout.trim()}` });
      } else {
        finish({ ok: true, bytesStreamed });
      }
    };

    gitProc.once("error", (err) => { gitCode = 1; gitStderr += err.message; maybeDone(); });
    sshProc.once("error", (err) => { sshCode = 1; sshStderr += err.message; maybeDone(); });
    gitProc.once("close", (c) => { gitCode = c ?? 1; maybeDone(); });
    sshProc.once("close", (c) => { sshCode = c ?? 1; maybeDone(); });
  });
}

/**
 * Incrementally syncs coordinator's current HEAD commit (0-byte no-op if present,
 * `<mergeBase>..HEAD` incremental bundle streamed directly over SSH with zero
 * maxBuffer cap, or full streamed fallback) plus optional dirty patch (`git diff HEAD`).
 */
async function syncGitHeadToRemote({ host, remoteCwd, localCwd, syncDirty = false, agentId = "worker", runId = "sync", timeoutMs = DEFAULT_SSH_TIMEOUT_MS }) {
  if (!isSafeSshHost(host)) return { ok: false, error: `Invalid SSH host "${String(host)}"` };
  if (!remoteCwd) return { ok: false, error: "remote_cwd is required for sync_head" };

  const headRes = await execFilePromise("git", ["rev-parse", "HEAD"], { cwd: localCwd, encoding: "utf8", timeout: 10_000 });
  if (!headRes.ok) return { ok: false, error: `Local git rev-parse HEAD failed: ${headRes.stderr || headRes.error}` };
  const headSha = headRes.stdout.trim();

  const probe = await probeRemoteGitState({ host, remoteCwd, localHeadSha: headSha });
  const plan = await resolveIncrementalBundleSpec(
    localCwd,
    headSha,
    probe.ok ? probe.remoteHead : "",
    probe.ok ? probe.hasHead : false,
  );

  const winRemote = isWindowsRemotePath(remoteCwd);
  let bytesStreamed = 0;

  if (plan.mode === "already_present") {
    // Only run checkout if remote HEAD is not already at headSha!
    if (!probe.ok || probe.remoteHead.toLowerCase() !== headSha.toLowerCase()) {
      const checkoutCmd = winRemote
        ? `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePsCommand(`$ErrorActionPreference='Stop'; Set-Location -LiteralPath ${psSingleQuote(remoteCwd)}; & git checkout --detach ${headSha}; exit $LASTEXITCODE`)}`
        : `sh -c ${shSingleQuote(`cd ${shSingleQuote(remoteCwd)} && git checkout --detach ${headSha}`)}`;
      const coRes = await execFilePromise(resolveLocalSshBin(), ["-T", "-o", "BatchMode=yes", host, checkoutCmd], {
        encoding: "utf8",
        timeout: 30_000,
      });
      if (!coRes.ok) {
        return { ok: false, headSha, mode: plan.mode, error: `Remote checkout ${headSha} failed: ${coRes.stderr || coRes.error}` };
      }
    }
  } else {
    const refName = `refs/pi-sync/${runId}-${agentId}`.replace(/[^A-Za-z0-9/_-]/g, "_");
    let remoteSyncCmd;
    if (winRemote) {
      const ps = [
        "$ErrorActionPreference = 'Stop'",
        `Set-Location -LiteralPath ${psSingleQuote(remoteCwd)}`,
        "$tmp = Join-Path ([IO.Path]::GetTempPath()) ('pi-sync-' + [Guid]::NewGuid().ToString('N') + '.bundle')",
        "try {",
        "  $in = [Console]::OpenStandardInput()",
        "  $fs = [IO.File]::Create($tmp)",
        "  try { $in.CopyTo($fs) } finally { $fs.Dispose() }",
        `  & git fetch --force $tmp HEAD:${refName}`,
        "  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
        "  & git checkout --detach FETCH_HEAD",
        "  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
        "} finally { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }",
      ].join("\n");
      remoteSyncCmd = `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePsCommand(ps)}`;
    } else {
      const sh = [
        `cd ${shSingleQuote(remoteCwd)}`,
        'tmp="$(mktemp /tmp/pi-sync-XXXXXX.bundle)"',
        'trap \'rm -f "$tmp"\' EXIT',
        'cat > "$tmp"',
        `git fetch --force "$tmp" HEAD:${refName}`,
        "git checkout --detach FETCH_HEAD",
      ].join(" && ");
      remoteSyncCmd = `sh -c ${shSingleQuote(sh)}`;
    }

    const syncRes = await streamGitBundleToSsh({
      localCwd,
      revSpec: plan.revSpec,
      host,
      remoteCmd: remoteSyncCmd,
      timeoutMs,
    });
    bytesStreamed = syncRes.bytesStreamed || 0;
    if (!syncRes.ok) {
      return { ok: false, headSha, mode: plan.mode, bytesStreamed, error: syncRes.error };
    }
  }

  let dirtyApplied = false;
  if (syncDirty) {
    const diffRes = await execFilePromise("git", ["diff", "HEAD"], {
      cwd: localCwd,
      encoding: "buffer",
      timeout: 15_000,
    });
    if (diffRes.ok && Buffer.isBuffer(diffRes.stdout) && diffRes.stdout.length > 0) {
      let applyCmd;
      if (winRemote) {
        const ps = [
          "$ErrorActionPreference = 'Stop'",
          `Set-Location -LiteralPath ${psSingleQuote(remoteCwd)}`,
          "$tmp = Join-Path ([IO.Path]::GetTempPath()) ('pi-dirty-' + [Guid]::NewGuid().ToString('N') + '.patch')",
          "try {",
          "  $in = [Console]::OpenStandardInput()",
          "  $fs = [IO.File]::Create($tmp)",
          "  try { $in.CopyTo($fs) } finally { $fs.Dispose() }",
          "  & git apply --whitespace=nowarn $tmp",
          "  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
          "} finally { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }",
        ].join("\n");
        applyCmd = `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePsCommand(ps)}`;
      } else {
        applyCmd = `sh -c ${shSingleQuote(`cd ${shSingleQuote(remoteCwd)} && git apply --whitespace=nowarn -`)}`;
      }
      const ap = await pipeStreamToSsh(host, applyCmd, diffRes.stdout, timeoutMs);
      if (!ap.ok) {
        return { ok: false, headSha, mode: plan.mode, bytesStreamed, error: `Remote dirty patch apply failed: ${ap.error || ap.stderr}` };
      }
      dirtyApplied = true;
    }
  }

  return { ok: true, headSha, mode: plan.mode, bytesStreamed, dirtyApplied };
}

/**
 * Collects scoped `git diff --stat HEAD`, `git status --porcelain`, and optional
 * `git diff HEAD` patch over SSH from a remote worker's `remoteCwd`.
 */
async function collectRemoteGitSummary({
  host,
  remoteCwd,
  allowWrite = [],
  includePatch = true,
  maxPatchChars = 48_000,
  timeoutMs = 15_000,
}) {
  if (!isSafeSshHost(host) || !remoteCwd) return undefined;
  const concreteScopes = Array.isArray(allowWrite)
    ? allowWrite.filter((p) => typeof p === "string" && p.trim() && !GLOB_META_RE.test(p))
    : [];

  const winRemote = isWindowsRemotePath(remoteCwd);
  let remoteCmd;
  if (winRemote) {
    const scopeExpr = concreteScopes.length > 0
      ? `@('--', ${concreteScopes.map(psSingleQuote).join(", ")})`
      : "@()";
    const ps = [
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$ProgressPreference = 'SilentlyContinue'`,
      `Set-Location -LiteralPath ${psSingleQuote(remoteCwd)}`,
      `$sc = ${scopeExpr}`,
      "Write-Output '<<<PI_STAT>>>'",
      "& git diff --stat HEAD @sc",
      "Write-Output '<<<PI_STATUS>>>'",
      "& git status --porcelain @sc",
      ...(includePatch ? ["Write-Output '<<<PI_PATCH>>>'", "& git diff HEAD @sc"] : []),
      "exit 0",
    ].join("\n");
    remoteCmd = `powershell -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${encodePsCommand(ps)}`;
  } else {
    const scopeStr = concreteScopes.length > 0 ? ` -- ${concreteScopes.map(shSingleQuote).join(" ")}` : "";
    const sh = [
      `cd ${shSingleQuote(remoteCwd)}`,
      "printf '<<<PI_STAT>>>\\n'",
      `git diff --stat HEAD${scopeStr} 2>/dev/null || true`,
      "printf '<<<PI_STATUS>>>\\n'",
      `git status --porcelain${scopeStr} 2>/dev/null || true`,
      ...(includePatch ? ["printf '<<<PI_PATCH>>>\\n'", `git diff HEAD${scopeStr} 2>/dev/null || true`] : []),
    ].join(" ; ");
    remoteCmd = `sh -c ${shSingleQuote(sh)}`;
  }

  const res = await execFilePromise(resolveLocalSshBin(), ["-T", "-o", "BatchMode=yes", host, remoteCmd], {
    encoding: "utf8",
    timeout: timeoutMs,
  });
  if (!res.ok) return { host, remote_cwd: remoteCwd, error: res.error || res.stderr.trim() || "remote_git_failed" };

  const out = res.stdout || "";
  const iStat = out.indexOf("<<<PI_STAT>>>");
  const iStatus = out.indexOf("<<<PI_STATUS>>>");
  const iPatch = out.indexOf("<<<PI_PATCH>>>");
  if (iStat < 0 || iStatus < 0) return undefined;

  const diffStat = out.slice(iStat + "<<<PI_STAT>>>".length, iStatus).trim();
  const statusPorcelain = out.slice(iStatus + "<<<PI_STATUS>>>".length, iPatch >= 0 ? iPatch : out.length).trim();
  let patch;
  let patchTruncated;
  if (includePatch && iPatch >= 0) {
    const rawPatch = out.slice(iPatch + "<<<PI_PATCH>>>".length).trim();
    if (rawPatch.length > maxPatchChars) {
      patch = rawPatch.slice(0, maxPatchChars);
      patchTruncated = true;
    } else if (rawPatch.length > 0) {
      patch = rawPatch;
      patchTruncated = false;
    }
  }
  return {
    host,
    remote_cwd: remoteCwd,
    diff_stat: diffStat || undefined,
    status_porcelain: statusPorcelain || undefined,
    ...(patch !== undefined ? { patch, patch_truncated: patchTruncated } : {}),
  };
}

module.exports = {
  SAFE_SSH_HOST_RE,
  applyWindowsSshSubshellEnv,
  buildPosixRemoteRpcCommand,
  buildSshRpcSpawnSpec,
  buildWindowsRemoteRpcCommand,
  collectRemoteGitSummary,
  isSafeSshHost,
  isWindowsRemotePath,
  probeRemoteGitState,
  resolveIncrementalBundleSpec,
  resolveLocalSshBin,
  syncGitHeadToRemote,
};
