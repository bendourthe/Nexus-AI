# T114 puppy legs on candidate p9r, after DF-316 (queue payloads, poll guard) and DF-317 (descriptive follow-up prompts).
# The p9q SANA 2K, SANA Sprint and Juggernaut rows already ran at the corrected settings (DF-315) and stand.
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
function Leg($route, $model, $prompt, $label, $newSession = '1', $timeout = 1800000) {
  & ollama stop gemma4:12b 2>&1 | Out-Null
  powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $here 'run-leg.ps1') -Route $route -Model $model -Prompt $prompt -Label $label -NewSession $newSession -TimeoutMs $timeout
}
Leg '/images' 'juggernaut-xl-v9' 'A fluffy white puppy sitting on green grass, photo' 'img-puppy-white-p9r'
Leg '/images' 'juggernaut-xl-v9' 'Make that puppy black' 'img-puppy-black-p9r' '0'
Leg '/images' 'juggernaut-xl-v9' 'Restyle it as a watercolor painting' 'img-puppy-restyle-p9r' '0'
'puppy legs done'
