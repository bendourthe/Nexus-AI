# T114 legs on candidate p9q, after DF-314 (stale switch prompt) and DF-315 (Sprint's 4 steps on every model).
# Every image leg is rerun: the p9o/p9p image rows ran at 4 steps with flow-dpm-solver and are kept only as defect evidence.
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
function Leg($route, $model, $prompt, $label, $newSession = '1', $timeout = 1800000) {
  & ollama stop gemma4:12b 2>&1 | Out-Null
  powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $here 'run-leg.ps1') -Route $route -Model $model -Prompt $prompt -Label $label -NewSession $newSession -TimeoutMs $timeout
}
Leg '/images' 'sana-1.6b-2k' 'A red fox sitting in fresh snow at sunrise, photorealistic' 'img-sana-2k-p9q'
Leg '/images' 'sana-sprint-1024' 'A lighthouse on a rocky coast under storm clouds' 'img-sana-sprint-p9q'
Leg '/images' 'juggernaut-xl-v9' 'A cozy cabin interior with a fireplace, warm light, detailed' 'img-sdxl-juggernaut-p9q'
Leg '/images' 'juggernaut-xl-v9' 'A fluffy white puppy sitting on green grass, photo' 'img-puppy-white-p9q'
Leg '/images' 'juggernaut-xl-v9' 'Make that puppy black' 'img-puppy-black-p9q' '0'
Leg '/images' 'juggernaut-xl-v9' 'Restyle it as a watercolor painting' 'img-puppy-restyle-p9q' '0'
'image legs done'
