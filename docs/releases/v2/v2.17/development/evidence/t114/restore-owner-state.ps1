# End of Phase 9: return the owner's machine to its pre-qualification state.
# 1. Uninstall the candidate app. 2. Remove the weight hard links (originals verified).
# 3. Restore %LOCALAPPDATA%\Nexus\python\venv, \Nexus\runtimes and \ai.nexus.shell from C:\NexusT9\backup.
# The test-time folders are MOVED to C:\NexusT9\replaced\<stamp>\ (nothing is deleted), so this is reversible.
$ErrorActionPreference = 'Continue'
$log = 'C:\NexusT9\restore.log'
function Log($m) { $line = "$(Get-Date -Format o) $m"; $line | Add-Content $log; $line }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$aside = "C:\NexusT9\replaced\$stamp"
New-Item -ItemType Directory -Force $aside | Out-Null
Log "start; test-time folders go to $aside"

# 1. Uninstall the candidate.
Get-Process nexus-shell -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }
Start-Sleep 5
$un = "$env:LOCALAPPDATA\Nexus AI Studio\uninstall.exe"
if (Test-Path $un) {
  $p = Start-Process -FilePath $un -ArgumentList '/S' -PassThru -Wait -WindowStyle Hidden
  Start-Sleep 10
  Log "uninstall exit=$($p.ExitCode) installDirLeft=$(Test-Path "$env:LOCALAPPDATA\Nexus AI Studio\nexus-shell.exe")"
} else { Log 'uninstaller not found' }

# 2. Weight hard links.
$lw = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'link-weights.ps1'
$out = powershell -NoProfile -ExecutionPolicy Bypass -File $lw -Mode unlink -Manifest 'C:\NexusT9\weights-manifest.json' 2>&1 | Out-String
Log "unlink: $($out.Trim() -replace '\s+', ' ')"

# 3. Folders: move test-time copy aside, copy the backup back, compare file counts.
$pairs = @(
  @{ Name = 'python-venv'; Live = "$env:LOCALAPPDATA\Nexus\python\venv" },
  @{ Name = 'runtimes'; Live = "$env:LOCALAPPDATA\Nexus\runtimes" },
  @{ Name = 'ai.nexus.shell'; Live = "$env:LOCALAPPDATA\ai.nexus.shell" }
)
foreach ($pair in $pairs) {
  $backup = "C:\NexusT9\backup\$($pair.Name)"
  if (-not (Test-Path $backup)) { Log "$($pair.Name): backup missing, skipped"; continue }
  if (Test-Path $pair.Live) { Move-Item -LiteralPath $pair.Live -Destination (Join-Path $aside $pair.Name) -ErrorAction Stop }
  robocopy $backup $pair.Live /E /COPY:DAT /DCOPY:T /R:1 /W:1 /NFL /NDL /NP /NJH /NJS | Out-Null
  $a = (Get-ChildItem $backup -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object).Count
  $b = (Get-ChildItem $pair.Live -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object).Count
  Log "$($pair.Name): robocopy=$LASTEXITCODE backupFiles=$a restoredFiles=$b"
}

# Runtimes checksum list (paths relative to %LOCALAPPDATA%\Nexus).
$bad = 0; $n = 0
foreach ($line in Get-Content 'C:\NexusT9\backup\runtimes.sha256') {
  if ($line -notmatch '^([0-9a-f]{64}) \*(.+)$') { continue }
  $n++
  $f = Join-Path "$env:LOCALAPPDATA\Nexus" ($Matches[2] -replace '/', '\')
  if (-not (Test-Path $f) -or (Get-FileHash $f -Algorithm SHA256).Hash.ToLower() -ne $Matches[1]) { $bad++ }
}
Log "runtimes sha256: $n checked, $bad mismatched"
Log 'done'
