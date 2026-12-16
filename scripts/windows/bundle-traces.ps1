# Packs the study data on this laptop into one file to copy to your Mac.
#   powershell -ExecutionPolicy Bypass -File scripts\windows\bundle-traces.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\windows\bundle-traces.ps1 -Since 2026-11-01
# Writes var\bundles\traces-<time>.tgz (traces, saved sessions, reviews, and only the
# renders and uploaded photos those traces use) and opens the folder.
# On the Mac:  npm run v2:import -- <the .tgz file>
# Safe to run while the server is up: it only reads.
param([string]$Since = "")
$ErrorActionPreference = "Stop"
$root = Resolve-Path (Join-Path $PSScriptRoot "..\..")
Set-Location $root

$npmArgs = @("run", "v2:bundle", "--")
if ($Since) { $npmArgs += @("--since", $Since) }
& npm @npmArgs
if ($LASTEXITCODE -ne 0) { throw "Bundling failed (exit $LASTEXITCODE)." }

$latest = Get-ChildItem (Join-Path $root "var\bundles") -Filter "traces-*.tgz" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($latest) {
  Write-Host "`nBundle: $($latest.FullName) ($([math]::Round($latest.Length / 1MB, 1)) MB)" -ForegroundColor Green
  Write-Host "Copy it to your Mac (USB, OneDrive, AirDrop via phone...), then run: npm run v2:import -- <file>"
  Start-Process explorer.exe "/select,`"$($latest.FullName)`""
}
