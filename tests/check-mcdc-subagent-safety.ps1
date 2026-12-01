# Verify recursive-spawn isolation and executable role capability policy.
$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
    $env:SUPERCOV_SOURCE_ROOTS = "agent/extensions/lib/subagent-safety.ts"
    & npx.cmd --yes supercov@4.30.2 -- node tests/test-mcdc-subagent-safety.mjs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    & npx.cmd --yes supercov@4.30.2 runs latest check `
        --min-lines 100 `
        --min-statements 100 `
        --min-functions 100 `
        --min-branches 100 `
        --min-mcdc 100 `
        --per-file
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
