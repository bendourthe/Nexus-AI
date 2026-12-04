# T114 legs 1-8: real image and video generations through the installed studio pages.
# Each leg records UI outcome, wall time, peak VRAM and the output file identity (run-leg.ps1).
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
function Leg($route, $model, $prompt, $label, $newSession = '1', $timeout = 1800000) {
  & ollama stop gemma4:12b 2>&1 | Out-Null
  powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $here 'run-leg.ps1') -Route $route -Model $model -Prompt $prompt -Label $label -NewSession $newSession -TimeoutMs $timeout
}
Leg '/images' 'sana-1.6b-2k' 'A red fox sitting in fresh snow at sunrise, photorealistic' 'img-sana-2k'
Leg '/images' 'sana-sprint-1024' 'A lighthouse on a rocky coast under storm clouds' 'img-sana-sprint'
Leg '/images' 'juggernaut-xl-v9' 'A cozy cabin interior with a fireplace, warm light, detailed' 'img-sdxl-juggernaut'
Leg '/images' 'juggernaut-xl-v9' 'A fluffy white puppy sitting on green grass, photo' 'img-puppy-white'
Leg '/images' 'juggernaut-xl-v9' 'Make that puppy black' 'img-puppy-black' '0'
Leg '/images' 'juggernaut-xl-v9' 'Restyle it as a watercolor painting' 'img-puppy-restyle' '0'
Leg '/videos' 'wan2.1-t2v-1.3b' 'A paper boat drifting on a calm pond, gentle ripples' 'vid-wan21' '1' 3600000
Leg '/videos' 'sana-video-2b-720p' 'Clouds moving over a mountain ridge at golden hour' 'vid-sana-video' '1' 3600000
Leg '/videos' 'wan2.2-ti2v-5b' 'A hummingbird hovering near a red flower, slow motion' 'vid-wan22-offload' '1' 3600000
'legs 1-8 done'
