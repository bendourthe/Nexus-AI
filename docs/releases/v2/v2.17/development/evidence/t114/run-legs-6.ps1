# T114 video legs on candidate p9s, after DF-318 (Wan text-encoder release) and DF-319 (fitted video defaults), with MT-12 liveness sampling (sidecar health latency) during the first leg.
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$cli = Join-Path $here '..\t118\desktop\cli.mjs'
function Leg($route, $model, $prompt, $label, $newSession = '1', $timeout = 3600000) {
  & ollama stop gemma4:12b 2>&1 | Out-Null
  powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $here 'run-leg.ps1') -Route $route -Model $model -Prompt $prompt -Label $label -NewSession $newSession -TimeoutMs $timeout
}
# MT-12: time a cheap sidecar call every 5 s while the first video generates.
$live = Start-Job -ScriptBlock {
  param($cli, $out)
  Set-Location (Split-Path -Parent $cli)
  while ($true) {
    $t0 = Get-Date
    $r = node $cli 9334 ipc models.resident '{}' 2>&1 | Out-String
    $ms = [int]((Get-Date) - $t0).TotalMilliseconds
    $ok = $r -match '"models"'
    ('{{"at":"{0}","ms":{1},"ok":{2}}}' -f (Get-Date -Format o), $ms, $ok.ToString().ToLower()) | Add-Content -Path $out -Encoding utf8
    Start-Sleep 5
  }
} -ArgumentList (Resolve-Path $cli).Path, (Join-Path $here 'liveness-mt12.jsonl')
Leg '/videos' 'wan2.1-t2v-1.3b' 'A paper boat drifting on a calm pond, gentle ripples' 'vid-wan21-p9s'
Stop-Job $live; Remove-Job $live
Leg '/videos' 'sana-video-2b-720p' 'Clouds moving over a mountain ridge at golden hour' 'vid-sana-video-p9s'
Leg '/videos' 'wan2.2-ti2v-5b' 'A hummingbird hovering near a red flower, slow motion' 'vid-wan22-offload-p9s'
'video legs done'
