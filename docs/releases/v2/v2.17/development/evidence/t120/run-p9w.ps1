# T120 + DF-322/DF-323 checks on the T121 candidate: install, NetLog, socket watch, ordinary-use driver,
# Video2X setting/capability, layer streaming under a VRAM cap, idle, close.
$ErrorActionPreference = 'Continue'
$repo = 'C:\Users\bdour\.codex\worktrees\v216-release-source\Nexus-AI'
$here = Join-Path $repo 'docs\releases\v2\v2.17\development\evidence\t120'
$cli = Join-Path $repo 'docs\releases\v2\v2.17\development\evidence\t118\desktop\cli.mjs'
$tag = 'p9w'
Set-Location $repo
"installer=$((Get-FileHash dist\NexusSetup.exe).Hash.ToLower())"
$env:USERPROFILE = 'C:\NexusT9\home'
$p = Start-Process -FilePath dist\NexusSetup.exe -ArgumentList '--headless-smoke', 'C:\NexusT9\t9-profile-media.json' -PassThru -Wait -WindowStyle Hidden
"install exit=$($p.ExitCode) shell=$((Get-FileHash "$env:LOCALAPPDATA\Nexus AI Studio\nexus-shell.exe").Hash.ToLower())"
$net = Join-Path $here "webview-netlog-$tag.json"
$sockets = Join-Path $here "sockets-$tag.jsonl"
$drive = Join-Path $here "drive-$tag.jsonl"
$checks = Join-Path $here "checks-$tag.jsonl"
Remove-Item $net, $sockets, $drive, $checks -ErrorAction SilentlyContinue
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9334 --remote-allow-origins=* --log-net-log=$net --net-log-capture-mode=Default"
$watch = Start-Job -ScriptBlock { param($s, $o) powershell -NoProfile -ExecutionPolicy Bypass -File $s -Seconds 3000 -Out $o -IncludeOllama } -ArgumentList (Join-Path $here 'sockwatch.ps1'), $sockets
Start-Process "$env:LOCALAPPDATA\Nexus AI Studio\nexus-shell.exe" | Out-Null
for ($i = 0; $i -lt 40; $i++) { $r = node $cli 9334 eval "document.readyState" 2>$null; if ($r -match 'complete') { break }; Start-Sleep -Milliseconds 1500 }
Start-Sleep 5
node (Join-Path $here 'drive.mjs') 9334 (Join-Path $here 'inputs') $drive
# DF-322: the Video2X setting reads and the capability names the missing configuration.
$v2x = node $cli 9334 eval "(async () => { const call = (m, p) => window.__TAURI_INTERNALS__.invoke('ipc_call', { method: m, params: p }).then(v => ({ ok: true, v }), e => ({ ok: false, e: String(e && (e.message || JSON.stringify(e))) })); const g = await call('video.video2xPath.get', {}); const c = await call('video.enhancement.capability', {}); return JSON.stringify({ check: 'DF-322', pathGet: g.ok ? g.v : g.e, capabilityReason: c.ok ? (c.v.capability && (c.v.capability.reason || c.v.capability.status)) : c.e, diagnostic: c.ok ? c.v.capability && c.v.capability.diagnostic : null }); })()"
$v2x | Add-Content $checks -Encoding utf8
# DF-323: SDXL under a 3 GB cap with layer streaming on must stay near the cap.
& ollama stop gemma4:12b 2>&1 | Out-Null
Start-Sleep 5
$peakFile = Join-Path $env:TEMP "nexus-df323-peak.txt"
Remove-Item $peakFile -ErrorAction SilentlyContinue
$vram = Start-Job -ScriptBlock { param($f) $peak = 0; while ($true) { $v = [int]((nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits).Trim()); if ($v -gt $peak) { $peak = $v; Set-Content $f $peak }; Start-Sleep -Milliseconds 500 } } -ArgumentList $peakFile
$stream = node (Join-Path $repo 'docs\releases\v2\v2.17\development\evidence\t114\probe-stream.mjs') on (Join-Path $env:TEMP 'nexus-df323.png')
Stop-Job $vram; Remove-Job $vram
"{""check"":""DF-323"",""result"":$stream,""peakVramMiB"":$(Get-Content $peakFile)}" | Add-Content $checks -Encoding utf8
Start-Sleep 120
Get-Process nexus-shell -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }
Start-Sleep 12
Stop-Job $watch; Remove-Job $watch
'run-p9w done'
