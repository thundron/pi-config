# Verify declared safety slices to 100% lines/statements/functions/branches/MC/DC via Supercov 4.30.2.
# Usage: powershell -ExecutionPolicy Bypass -File tests/check-mcdc.ps1 [all|multi-agent-mode|subagent-safety|session-archive|pi-wrapper-policy|pi-subagent-policy|pi-router-policy]
param(
    [Parameter(Position = 0)]
    [string[]]$Slices = @("all")
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot

$sliceMap = [ordered]@{
    "multi-agent-mode"   = @("agent/extensions/lib/multi-agent-mode.ts", "tests/test-mcdc-multi-agent-mode.mjs")
    "subagent-safety"    = @("agent/extensions/lib/subagent-safety.ts", "tests/test-mcdc-subagent-safety.mjs")
    "session-archive"    = @("agent/extensions/lib/session-archive.ts", "tests/test-mcdc-session-archive.mjs")
    "board-store"        = @("agent/extensions/lib/board-store.ts", "tests/test-mcdc-board-store.mjs")
    "pi-wrapper-policy"  = @("bin/pi-wrapper-policy.cjs", "tests/test-mcdc-pi-wrapper-policy.mjs")
    "pi-subagent-policy" = @("bin/pi-subagent-policy.cjs", "tests/test-mcdc-pi-subagent-policy.mjs")
    "pi-mcp-policy"      = @("bin/pi-mcp-policy.cjs", "tests/test-mcdc-pi-mcp-policy.mjs")
    "pi-router-policy"   = @("bin/pi-router-policy.cjs", "tests/test-mcdc-pi-router-policy.mjs")
}

$targets = @()
foreach ($s in $Slices) {
    if ($s -eq "all") {
        $targets += $sliceMap.Keys
    } elseif ($s -eq "pilot") {
        $targets += "multi-agent-mode"
    } elseif ($sliceMap.Contains($s)) {
        $targets += $s
    } else {
        Write-Error "Unknown MC/DC slice: $s. Valid: all, $($sliceMap.Keys -join ', ')"
        exit 2
    }
}

Push-Location $repoRoot
try {
    foreach ($name in ($targets | Select-Object -Unique)) {
        $src, $testFile = $sliceMap[$name]
        Write-Host "`n== MC/DC: $name ($src) =="
        $env:SUPERCOV_SOURCE_ROOTS = $src
        & npx.cmd --yes supercov@4.30.2 -- node $testFile
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

        & npx.cmd --yes supercov@4.30.2 runs latest check `
            --min-lines 100 `
            --min-statements 100 `
            --min-functions 100 `
            --min-branches 100 `
            --min-mcdc 100 `
            --per-file
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
}
finally {
    Pop-Location
}
