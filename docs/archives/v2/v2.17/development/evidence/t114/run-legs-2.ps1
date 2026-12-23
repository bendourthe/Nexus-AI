# T114 legs 4-9 on candidate p9p, after DF-314 (the stale switch prompt blocked the puppy legs on p9o).
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
function Leg($route, $model, $prompt, $label, $newSession = '1', $timeout = 1800000) {
  & ollama stop gemma4:12b 2>&1 | Out-Null
  powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $here 'run-leg.ps1') -Route $route -Model $model -Prompt $prompt -Label $label -NewSession $newSession -TimeoutMs $timeout
}
Leg '/images' 'juggernaut-xl-v9' 'A fluffy white puppy sitting on green grass, photo' 'img-puppy-white-p9p'
Leg '/images' 'juggernaut-xl-v9' 'Make that puppy black' 'img-puppy-black-p9p' '0'
Leg '/images' 'juggernaut-xl-v9' 'Restyle it as a watercolor painting' 'img-puppy-restyle-p9p' '0'
Leg '/videos' 'wan2.1-t2v-1.3b' 'A paper boat drifting on a calm pond, gentle ripples' 'vid-wan21' '1' 3600000
Leg '/videos' 'sana-video-2b-720p' 'Clouds moving over a mountain ridge at golden hour' 'vid-sana-video' '1' 3600000
Leg '/videos' 'wan2.2-ti2v-5b' 'A hummingbird hovering near a red flower, slow motion' 'vid-wan22-offload' '1' 3600000
'legs 4-9 done'
