# T114: run one studio leg with peak-VRAM sampling, then record the newest output file's identity.
# Usage: powershell -File run-leg.ps1 -Route /images -Model sana-1.6b-2k -Prompt "..." -Label sana-1 [-TimeoutMs 1800000] [-NewSession 1]
param([Parameter(Mandatory)][string]$Route, [Parameter(Mandatory)][string]$Model, [Parameter(Mandatory)][string]$Prompt, [Parameter(Mandatory)][string]$Label, [int]$TimeoutMs = 1800000, [string]$NewSession = '1')
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$promptFile = Join-Path $here "p-$Label.txt"
[IO.File]::WriteAllText($promptFile, $Prompt, (New-Object System.Text.UTF8Encoding $false))
$gen = 'C:\NexusT9\home\.nexus\generations'
$startedAt = Get-Date
$vramJob = Start-Job -ScriptBlock { $peak = 0; while ($true) { $v = [int]((nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits).Trim()); if ($v -gt $peak) { $peak = $v; Set-Content -Path $using:here\vram-$using:Label.txt -Value $peak }; Start-Sleep -Milliseconds 500 } }
$out = node (Join-Path $here 'studioturn.mjs') 9334 $Route $Model $promptFile $here $Label $TimeoutMs $NewSession
Stop-Job $vramJob; Remove-Job $vramJob
$peak = Get-Content (Join-Path $here "vram-$Label.txt") -ErrorAction SilentlyContinue
$newest = Get-ChildItem $gen, 'C:\NexusT9\home\.nexus\outputs\videos' -Recurse -File -Include *.png,*.mp4,*.webm -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -gt $startedAt } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
$file = $null
if ($newest) {
  $file = [ordered]@{ path = $newest.FullName.Replace('C:\NexusT9\home', '~'); bytes = $newest.Length; sha256 = (Get-FileHash $newest.FullName -Algorithm SHA256).Hash.ToLower() }
  $probe = & "$env:LOCALAPPDATA\Nexus\runtime\ffmpeg\ffprobe.exe" -v error -show_entries stream=codec_name,width,height,nb_frames,duration -of json $newest.FullName 2>$null | Out-String
  $file.probe = ($probe | ConvertFrom-Json -ErrorAction SilentlyContinue).streams
}
$row = [ordered]@{ label = $Label; route = $Route; model = $Model; ui = ($out | ConvertFrom-Json); peakVramMiB = [int]$peak; output = $file }
($row | ConvertTo-Json -Depth 6 -Compress) | Add-Content -Path (Join-Path $here 'legs.jsonl') -Encoding utf8
$row | ConvertTo-Json -Depth 6 -Compress
