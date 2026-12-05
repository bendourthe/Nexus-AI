# T114/T120 (owner decision 2026-11-29): expose the owner's installed weights to the isolated
# home through hard links, without copying or changing the originals.
#   -Mode link    : write a manifest of the real files, then hard-link each file into the isolated home.
#   -Mode verify  : compare the real files against the manifest (count, size, mtime).
#   -Mode unlink  : delete only the link names under the isolated weights folder, then verify.
# Usage: powershell -File link-weights.ps1 -Mode link|verify|unlink -Manifest <file.json>
param([Parameter(Mandatory)][ValidateSet('link','verify','unlink')][string]$Mode, [Parameter(Mandatory)][string]$Manifest)
$ErrorActionPreference = 'Stop'
$Real = 'C:\Users\bdour\.nexus\models\weights'
$Iso = 'C:\NexusT9\home\.nexus\models\weights'
function Get-RealFiles {
  Get-ChildItem $Real -Directory | Where-Object { $_.Name -notlike '*.old' } | ForEach-Object {
    Get-ChildItem $_.FullName -Recurse -File | ForEach-Object {
      [pscustomobject]@{ rel = $_.FullName.Substring($Real.Length + 1); size = $_.Length; mtime = $_.LastWriteTimeUtc.ToString('o') }
    }
  }
}
function Test-Real {
  $want = Get-Content $Manifest -Raw | ConvertFrom-Json
  $bad = 0
  foreach ($f in $want.files) {
    $p = Join-Path $Real $f.rel
    if (-not (Test-Path -LiteralPath $p)) { $bad++; continue }
    $i = Get-Item -LiteralPath $p
    if ($i.Length -ne $f.size -or $i.LastWriteTimeUtc.ToString('o') -ne $f.mtime) { $bad++ }
  }
  [pscustomobject]@{ checked = $want.files.Count; mismatched = $bad } | ConvertTo-Json -Compress
}
if ($Mode -eq 'link') {
  if (-not (Test-Path $Iso)) { New-Item -ItemType Directory -Path $Iso | Out-Null }
  $files = @(Get-RealFiles)
  [pscustomobject]@{ real = $Real; isolated = $Iso; createdAt = (Get-Date).ToString('o'); files = $files } | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 $Manifest
  $made = 0
  foreach ($f in $files) {
    $dst = Join-Path $Iso $f.rel
    $dir = Split-Path $dst -Parent
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    if (-not (Test-Path -LiteralPath $dst)) { New-Item -ItemType HardLink -Path $dst -Target (Join-Path $Real $f.rel) | Out-Null; $made++ }
  }
  [pscustomobject]@{ files = $files.Count; linked = $made; gb = [math]::Round((($files | Measure-Object size -Sum).Sum) / 1GB, 1) } | ConvertTo-Json -Compress
  exit 0
}
if ($Mode -eq 'verify') { Test-Real; exit 0 }
if ($Mode -eq 'unlink') {
  $want = Get-Content $Manifest -Raw | ConvertFrom-Json
  $removed = 0
  foreach ($f in $want.files) {
    $dst = Join-Path $Iso $f.rel
    if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Force; $removed++ }
  }
  # Remove the now-empty mirrored directories only (never a junction; there are none).
  Get-ChildItem $Iso -Directory -Recurse | Sort-Object { $_.FullName.Length } -Descending | ForEach-Object {
    if (-not (Get-ChildItem -LiteralPath $_.FullName -Force)) { Remove-Item -LiteralPath $_.FullName -Force }
  }
  "removed $removed link names"; Test-Real
}
