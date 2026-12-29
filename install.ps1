#Requires -Version 5.1
<#
.SYNOPSIS
  Idempotent native-Windows installer for pi-config.
.DESCRIPTION
  Installs tracked files under $HOME\.pi and a PATH-shadowing wrapper under
  $HOME\.local\bin. It prefers symbolic links and falls back to hard links
  when Windows Developer Mode/elevation is unavailable. Re-run after git pull:
  Git may replace a hard-linked repo file while checking out an update.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$RepoRoot = $PSScriptRoot
$Timestamp = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$PiHome = Join-Path $HOME ".pi\agent"
$BinDir = Join-Path $HOME ".local\bin"

function Test-SameLink([string]$Live, [string]$RepoFile) {
    if (-not (Test-Path -LiteralPath $Live) -or -not (Test-Path -LiteralPath $RepoFile)) { return $false }
    $item = Get-Item -LiteralPath $Live -Force
    $repoPath = (Resolve-Path -LiteralPath $RepoFile).Path.TrimEnd("\")
    if ($item.LinkType -in @("SymbolicLink", "HardLink")) {
        foreach ($target in @($item.Target)) {
            if ([string]::IsNullOrWhiteSpace($target)) { continue }
            if ([IO.Path]::GetFullPath($target).TrimEnd("\") -ieq $repoPath) { return $true }
        }
        # PowerShell 7 leaves FileInfo.Target empty for NTFS hard links; fall back
        # to fsutil hardlink list on the same drive.
        if ($item.LinkType -eq "HardLink" -and ([IO.Path]::GetPathRoot($Live) -ieq [IO.Path]::GetPathRoot($repoPath))) {
            $repoTail = $repoPath.Substring(2)
            $siblings = & fsutil hardlink list $Live 2>$null
            if ($LASTEXITCODE -eq 0) {
                foreach ($line in @($siblings)) {
                    if ($line.Trim().TrimEnd("\") -ieq $repoTail) { return $true }
                }
            }
        }
    }
    return $false
}

function Install-LinkedFile([string]$Live, [string]$RepoRelative) {
    $repoFile = Join-Path $RepoRoot $RepoRelative
    if (-not (Test-Path -LiteralPath $repoFile)) {
        Write-Warning "SKIP: $RepoRelative is missing from the repo"
        return
    }
    if (Test-SameLink $Live $repoFile) {
        Write-Host "  ok:       $Live"
        return
    }

    $parent = Split-Path -Parent $Live
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
    if (Test-Path -LiteralPath $Live) {
        $backup = "$Live.pre-link.$Timestamp"
        Move-Item -LiteralPath $Live -Destination $backup
        Write-Host "  backup:   $Live -> $backup"
    }

    try {
        New-Item -ItemType SymbolicLink -Path $Live -Target $repoFile -ErrorAction Stop | Out-Null
        Write-Host "  symlink:  $Live -> $repoFile"
    } catch {
        try {
            New-Item -ItemType HardLink -Path $Live -Target $repoFile -ErrorAction Stop | Out-Null
            Write-Host "  hardlink: $Live <=> $repoFile"
        } catch {
            throw "Could not link '$Live' to '$repoFile'. Hard links require both paths on the same drive. $($_.Exception.Message)"
        }
    }
}

function Normalize-Settings([string]$Path) {
    $obj = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
    foreach ($runtimeKey in @("lastChangelogVersion", "theme", "fullscreenCopyOnSelect", "radiusIntroShown")) {
        if ($obj.PSObject.Properties.Name -contains $runtimeKey) {
            $obj.PSObject.Properties.Remove($runtimeKey)
        }
    }
    return ($obj | ConvertTo-Json -Depth 100 -Compress)
}

function Install-SettingsCopy([string]$Live, [string]$RepoRelative) {
    $repoFile = Join-Path $RepoRoot $RepoRelative
    $parent = Split-Path -Parent $Live
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
    if (-not (Test-Path -LiteralPath $Live)) {
        Copy-Item -LiteralPath $repoFile -Destination $Live
        Write-Host "  copied:   $Live <- $RepoRelative (initial)"
        return
    }
    if ((Normalize-Settings $Live) -eq (Normalize-Settings $repoFile)) {
        Write-Host "  ok:       $Live (copy in sync)"
    } else {
        Write-Warning "DRIFT: $Live differs from $repoFile; reconcile manually (the installer will not clobber either copy)."
    }
}

Write-Host "pi-config install (Windows)"
Write-Host "repo: $RepoRoot`n"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw "Node.js is required on PATH." }
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw "Git for Windows is required on PATH." }
$bash = @("$env:ProgramFiles\Git\bin\bash.exe", "$env:ProgramFiles\Git\usr\bin\bash.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $bash -and -not (Get-Command bash.exe -ErrorAction SilentlyContinue)) {
    throw "Pi requires bash on Windows. Install Git for Windows first."
}

$links = @(
    @("$BinDir\pi", "bin/pi"),
    @("$BinDir\pi.ps1", "bin/pi.ps1"),
    @("$BinDir\pi.cmd", "bin/pi.cmd"),
    @("$BinDir\pi-wrapper.cjs", "bin/pi-wrapper.cjs"),
    @("$BinDir\pi-wrapper-policy.cjs", "bin/pi-wrapper-policy.cjs"),
    @("$BinDir\pi-subagent.cjs", "bin/pi-subagent.cjs"),
    @("$BinDir\pi-subagent-policy.cjs", "bin/pi-subagent-policy.cjs"),
    @("$BinDir\pi-mcp.cjs", "bin/pi-mcp.cjs"),
    @("$BinDir\pi-mcp-policy.cjs", "bin/pi-mcp-policy.cjs"),
    @("$BinDir\pi-board-core.cjs", "bin/pi-board-core.cjs"),
    @("$BinDir\pi-bus-client.cjs", "bin/pi-bus-client.cjs"),
    @("$BinDir\pi-remote-ssh.cjs", "bin/pi-remote-ssh.cjs"),
    @("$BinDir\pi-fleet-store.cjs", "bin/pi-fleet-store.cjs"),
    @("$BinDir\pi-watch.cjs", "bin/pi-watch.cjs"),
    @("$BinDir\pi-watch.cmd", "bin/pi-watch.cmd"),
    @("$BinDir\pi-router.cjs", "bin/pi-router.cjs"),
    @("$BinDir\pi-router-policy.cjs", "bin/pi-router-policy.cjs"),
    @("$BinDir\pi-router-features.cjs", "bin/pi-router-features.cjs"),
    @("$BinDir\anthropic-prompt.ts", "bin/anthropic-prompt.ts"),
    @("$PiHome\system-prompt.txt", "agent/system-prompt.txt"),
    @("$PiHome\win-ssh-env.sh", "agent/win-ssh-env.sh"),
    @("$PiHome\model-routing.json", "agent/model-routing.json"),
    @("$PiHome\router-core.wasm", "agent/router-core.wasm"),
    @("$PiHome\router-encoder.json", "agent/router-encoder.json"),
    @("$PiHome\router-arms.json", "agent/router-arms.json"),
    @("$PiHome\router-config.json", "agent/router-config.json"),
    @("$PiHome\benchmarks\routing\tasks.mjs", "benchmarks/routing/tasks.mjs"),
    @("$PiHome\benchmarks\routing\verify.mjs", "benchmarks/routing/verify.mjs"),
    @("$PiHome\extensions\guardian.ts", "agent/extensions/guardian.ts"),
    @("$PiHome\extensions\board.ts", "agent/extensions/board.ts"),
    @("$PiHome\extensions\lib\board-store.ts", "agent/extensions/lib/board-store.ts"),
    @("$PiHome\extensions\goal-mode.ts", "agent/extensions/goal-mode.ts"),
    @("$PiHome\extensions\lib\goal-stalls.ts", "agent/extensions/lib/goal-stalls.ts"),
    @("$PiHome\extensions\lib\goal-worker-usage.ts", "agent/extensions/lib/goal-worker-usage.ts"),
    @("$PiHome\extensions\subagents.ts", "agent/extensions/subagents.ts"),
    @("$PiHome\extensions\lib\multi-agent-mode.ts", "agent/extensions/lib/multi-agent-mode.ts"),
    @("$PiHome\extensions\lib\subagent-safety.ts", "agent/extensions/lib/subagent-safety.ts"),
    @("$PiHome\extensions\lib\subagent-router.ts", "agent/extensions/lib/subagent-router.ts"),
    @("$PiHome\extensions\background-procs.ts", "agent/extensions/background-procs.ts"),
    @("$PiHome\extensions\compaction.ts", "agent/extensions/compaction.ts"),
    @("$PiHome\extensions\context-diet.ts", "agent/extensions/context-diet.ts"),
    @("$PiHome\extensions\tool-pairing-guard.ts", "agent/extensions/tool-pairing-guard.ts"),
    @("$PiHome\extensions\session-archive.ts", "agent/extensions/session-archive.ts"),
    @("$PiHome\extensions\lib\clock-line.ts", "agent/extensions/lib/clock-line.ts"),
    @("$PiHome\extensions\lib\session-archive.ts", "agent/extensions/lib/session-archive.ts"),
    @("$PiHome\skills\subagents\SKILL.md", "agent/skills/subagents/SKILL.md"),
    @("$PiHome\skills\shape-contracts\SKILL.md", "agent/skills/shape-contracts/SKILL.md"),
    @("$PiHome\skills\shape-contracts\review.mjs", "agent/skills/shape-contracts/review.mjs"),
    @("$PiHome\roles\awaiter.json", "agent/roles/awaiter.json"),
    @("$PiHome\roles\explorer.json", "agent/roles/explorer.json"),
    @("$PiHome\roles\worker.json", "agent/roles/worker.json"),
    @("$PiHome\execpolicy.example.json", "agent/execpolicy.example.json")
)

Write-Host "[links]"
# Retired files can be hard links, so the vanished repo target cannot identify
# them. Preserve them under non-loadable backup names, including broken symlinks.
$retired = @(
    "extensions\compaction-diet.ts",
    "extensions\compaction-diet.README.md",
    "extensions\large-context-autocompact.ts",
    "extensions\large-context-autocompact.README.md",
    "extensions\codex-cli-extras.ts",
    "extensions\context-tools.ts",
    "extensions\current-time.ts",
    "extensions\fleet-citizen.ts",
    "extensions\introspection.ts",
    "extensions\memories.ts",
    "extensions\personality.ts",
    "extensions\pets.ts",
    "extensions\plan-mode.ts",
    "extensions\rollout-budget.ts",
    "extensions\rollout-budget.README.md",
    "extensions\side-conversation.ts",
    "extensions\terminal-title.ts",
    "extensions\compaction.README.md",
    "extensions\context-diet.README.md",
    "extensions\goal-mode.README.md",
    "extensions\session-archive.README.md",
    "extensions\subagents.README.md",
    "extensions\tool-pairing-guard.README.md",
    "extensions\lib\portfolio.ts",
    "extensions\lib\portfolio-input.ts",
    "extensions\lib\portfolio-acceptance.ts",
    "extensions\lib\portfolio-recovery.ts",
    "extensions\lib\portfolio-continuation.ts",
    "extensions\lib\portfolio-revision.ts",
    "extensions\lib\portfolio-progress.ts",
    "extensions\lib\portfolio-diff.ts",
    "skills\claude-code\SKILL.md",
    "skills\shape-contracts\review.py"
)
foreach ($rel in $retired) {
    $live = Join-Path $PiHome $rel
    $item = Get-Item -LiteralPath $live -Force -ErrorAction SilentlyContinue
    if ($null -eq $item -or $item.PSIsContainer) { continue }
    $backup = "$live.retired.$([Guid]::NewGuid().ToString('N'))"
    Move-Item -LiteralPath $live -Destination $backup
    Write-Host "  retired:  $live -> $backup"
}
foreach ($pair in $links) { Install-LinkedFile $pair[0] $pair[1] }

$AgyConfigDir = Join-Path $HOME ".gemini\config"
if (Test-Path -LiteralPath $AgyConfigDir) {
    $AgyPluginDir = Join-Path $AgyConfigDir "plugins\pi-orchestrator"
    Write-Host "`n[antigravity plugin]"
    $agyLinks = @(
        @("$AgyPluginDir\plugin.json", "antigravity/pi-orchestrator/plugin.json"),
        @("$AgyPluginDir\mcp_config.json", "antigravity/pi-orchestrator/mcp_config.json"),
        @("$AgyPluginDir\hooks.json", "antigravity/pi-orchestrator/hooks.json"),
        @("$AgyPluginDir\server.cjs", "antigravity/pi-orchestrator/server.cjs"),
        @("$AgyPluginDir\hooks\enforce-pi-subagent.cjs", "antigravity/pi-orchestrator/hooks/enforce-pi-subagent.cjs"),
        @("$AgyPluginDir\hooks\swarm-lifecycle.cjs", "antigravity/pi-orchestrator/hooks/swarm-lifecycle.cjs"),
        @("$AgyPluginDir\rules\AGENTS.md", "antigravity/pi-orchestrator/rules/AGENTS.md"),
        @("$AgyPluginDir\skills\pi-swarm\SKILL.md", "antigravity/pi-orchestrator/skills/pi-swarm/SKILL.md"),
        @("$AgyPluginDir\assets\logo.svg", "antigravity/pi-orchestrator/assets/logo.svg"),
        @("$AgyPluginDir\dist\app.html", "antigravity/pi-orchestrator/dist/app.html")
    )
    foreach ($pair in $agyLinks) { Install-LinkedFile $pair[0] $pair[1] }
}

Write-Host "`n[copies - pi rewrites these]"
Install-SettingsCopy "$PiHome\settings.json" "agent/settings.json"

# Build & hot-upgrade Zig `pi-busd` native event-bus sidecar (~1-2 MiB RAM, 0% idle CPU)
$busDir = Join-Path $RepoRoot "bus"
$zigCmd = Get-Command zig -ErrorAction SilentlyContinue
if ((Test-Path -LiteralPath (Join-Path $busDir "build.zig")) -and $zigCmd) {
    Write-Host "`n[pi-busd (zig)]"
    try {
        Push-Location $busDir
        & $zigCmd.Source build -Doptimize=ReleaseSmall
        $zigExit = $LASTEXITCODE
        Pop-Location
        $builtBin = Join-Path $busDir "zig-out\bin\pi-busd.exe"
        $liveBin = Join-Path $BinDir "pi-busd.exe"
        if ($zigExit -eq 0 -and (Test-Path -LiteralPath $builtBin)) {
            $needInstall = -not (Test-Path -LiteralPath $liveBin)
            if (-not $needInstall) {
                $hBuilt = (Get-FileHash -Algorithm SHA256 -LiteralPath $builtBin).Hash
                $hLive = (Get-FileHash -Algorithm SHA256 -LiteralPath $liveBin).Hash
                $needInstall = ($hBuilt -ne $hLive)
            }
            if ($needInstall) {
                New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
                $staleOld = "$liveBin.old"
                Remove-Item -LiteralPath $staleOld -Force -ErrorAction SilentlyContinue
                # Atomic zero-race Windows binary swap: rename running .exe out of the way FIRST,
                # place the new binary at $liveBin BEFORE shutting down the old daemon, so any
                # live worker auto-reconnecting spawns the NEW binary immediately!
                if (Test-Path -LiteralPath $liveBin) {
                    $movedPath = "$liveBin.old.$Timestamp"
                    Move-Item -LiteralPath $liveBin -Destination $movedPath -Force
                    Copy-Item -LiteralPath $builtBin -Destination $liveBin -Force
                    try { & $liveBin shutdown | Out-Null } catch { }
                    Start-Sleep -Milliseconds 350
                    Remove-Item -LiteralPath $movedPath -Force -ErrorAction SilentlyContinue
                } else {
                    Copy-Item -LiteralPath $builtBin -Destination $liveBin -Force
                }
                Write-Host "  installed: $liveBin (ReleaseSmall)"
            } else {
                Write-Host "  ok:        $liveBin (up to date)"
            }
            # Clean up any leftover .old.* binaries from previous upgrades
            Get-ChildItem -Path $BinDir -Filter "pi-busd.exe.old*" -ErrorAction SilentlyContinue |
                ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
            # Ensure pi-busd is warm (atomic single-winner: instant no-op if already running)
            Start-Process -FilePath $liveBin -ArgumentList @("serve") -WindowStyle Hidden
        } else {
            Write-Warning "zig build failed (exit $zigExit); pi-config will run with disk-WAL fallback."
        }
    } catch {
        try { Pop-Location } catch { }
        Write-Warning "Could not build/install pi-busd: $($_.Exception.Message)"
    }
} elseif (Test-Path -LiteralPath (Join-Path $busDir "build.zig")) {
    Write-Host "`n[pi-busd (zig)] zig not found on PATH; skipping native daemon build (disk-WAL fallback active)."
}

# Warn clearly only if a live server.cjs predates an updated server.cjs bootstrapper itself
# (backend bin\pi-mcp.cjs updates hot-swap automatically in-process!).
try {
    $shellFile = Join-Path $RepoRoot "antigravity\pi-orchestrator\server.cjs"
    if (Test-Path -LiteralPath $shellFile) {
        $shellMtime = (Get-Item -LiteralPath $shellFile).LastWriteTime
        $staleServers = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -match 'pi-orchestrator[\\/]server\.cjs' -and $_.CreationDate -lt $shellMtime })
        foreach ($proc in $staleServers) {
            Write-Warning "LIVE SERVER SHELL STALE: PID $($proc.ProcessId) started $($proc.CreationDate.ToString('yyyy-MM-dd HH:mm:ss')) (older than server.cjs). Toggle Plugins -> pi-orchestrator off/on once to enable automatic in-process hot-swapping."
        }
    }
} catch { }

# Check local calibrated arms freshness after syncing router-encoder.json.
$localArmsFile = Join-Path $PiHome "router-arms.local.json"
$encFile = Join-Path $PiHome "router-encoder.json"
if ((Test-Path -LiteralPath $localArmsFile) -and (Test-Path -LiteralPath $encFile)) {
    try {
        $localEnc = (Get-Content -LiteralPath $localArmsFile -Raw | ConvertFrom-Json).encoderId
        $curEnc = (Get-Content -LiteralPath $encFile -Raw | ConvertFrom-Json).encoderId
        if ($localEnc -and $curEnc -and $localEnc -ne $curEnc) {
            $probesFile = Join-Path $HOME ".pi\fleet\calibration-probes.jsonl"
            if (Test-Path -LiteralPath $probesFile) {
                Write-Host "`n[router] encoder updated ($localEnc -> $curEnc); refitting router-arms.local.json from saved probes..."
                & node (Join-Path $BinDir "pi-wrapper.cjs") subagent calibrate --refit
            } else {
                Write-Warning "STALE LOCAL ARMS: $localArmsFile has encoderId '$localEnc' but router-encoder.json is '$curEnc'. Recalibrate your live models (e.g. 'pi subagent calibrate <provider/model>') or they will be ignored."
            }
        }
    } catch {
        Write-Warning "Could not inspect $localArmsFile freshness: $($_.Exception.Message)"
    }
}

$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
$pathParts = @($userPath -split ";" | Where-Object { $_ })
$withoutBin = @($pathParts | Where-Object { $_.TrimEnd("\") -ine $BinDir.TrimEnd("\") })
if ($pathParts.Count -eq 0 -or $pathParts[0].TrimEnd("\") -ine $BinDir.TrimEnd("\")) {
    [Environment]::SetEnvironmentVariable("Path", (@($BinDir) + $withoutBin -join ";"), "User")
    Write-Host "`nPATH: moved $BinDir to the front of your user PATH. Open a new terminal."
} else {
    Write-Host "`nPATH: $BinDir is already first in your user PATH."
}

Write-Host "`ndone. Verify in a new terminal with: where.exe pi"
Write-Host "The $BinDir entries should precede the npm-global entries."
Write-Host "In PowerShell, (Get-Command pi).Source should be $BinDir\pi.ps1"
Write-Host "Note: hard links are the no-admin fallback. Re-run .\install.ps1 after git pull."
