# T127: install candidate p10a (desktop only) in the isolated home, launch it with a debug port,
# re-exercise the DF-304/DF-306 dialogs, then close the app. The owner's state is restored afterwards
# with evidence\t114\restore-owner-state.ps1.
$ErrorActionPreference = 'Continue'
$repo = 'C:\Users\bdour\.codex\worktrees\v216-release-source\Nexus-AI'
$here = Join-Path $repo 'docs\releases\v2\v2.17\development\evidence\t127'
$cli = Join-Path $repo 'docs\releases\v2\v2.17\development\evidence\t118\desktop\cli.mjs'
$out = 'C:\NexusT9\out\t127'
New-Item -ItemType Directory -Force $out | Out-Null
Set-Location $repo
"installer=$((Get-FileHash dist\NexusSetup.exe).Hash.ToLower())"
$env:USERPROFILE = 'C:\NexusT9\home'
$p = Start-Process -FilePath dist\NexusSetup.exe -ArgumentList '--headless-smoke', 'C:\NexusT9\t9-profile.json' -PassThru -Wait -WindowStyle Hidden
"install exit=$($p.ExitCode) shell=$((Get-FileHash "$env:LOCALAPPDATA\Nexus AI Studio\nexus-shell.exe").Hash.ToLower())"
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9334 --remote-allow-origins=*'
Start-Process "$env:LOCALAPPDATA\Nexus AI Studio\nexus-shell.exe" | Out-Null
for ($i = 0; $i -lt 40; $i++) { $r = node $cli 9334 eval "document.readyState" 2>$null; if ($r -match 'complete') { break }; Start-Sleep -Milliseconds 1500 }
Start-Sleep 5
node (Join-Path $here 'dialogs.mjs') 9334 $out
Get-Process nexus-shell -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }
Start-Sleep 10
"shell left running: $([bool](Get-Process nexus-shell -ErrorAction SilentlyContinue))"
'run-p10a done'
