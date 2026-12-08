#!/usr/bin/env pwsh
# Native PowerShell launcher (PowerShell 5.1 and 7+).
# Invokes node directly on pi-wrapper.cjs instead of going through cmd.exe
# (pi.cmd), avoiding batch Ctrl+C prompts and nested console ownership issues.
$basedir = Split-Path $MyInvocation.MyCommand.Definition -Parent
$wrapper = Join-Path $basedir "pi-wrapper.cjs"
$node = "node"
try {
  if ($MyInvocation.ExpectingInput) {
    $input | & $node $wrapper @args
  } else {
    & $node $wrapper @args
  }
} catch [System.Management.Automation.CommandNotFoundException] {
  [Console]::Error.WriteLine("pi (wrapper): could not find Node.js on PATH.")
  exit 127
}
exit $LASTEXITCODE
