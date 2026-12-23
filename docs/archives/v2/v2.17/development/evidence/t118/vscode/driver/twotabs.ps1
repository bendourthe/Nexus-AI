$ErrorActionPreference = 'Stop'
$S = '.'
$o = "$S\vs-twotabs"
New-Item -ItemType Directory -Force $o | Out-Null
'Reply with exactly the word: apple' | Set-Content -Encoding ascii "$o\a.txt"
'Reply with exactly the word: banana' | Set-Content -Encoding ascii "$o\b.txt"
'{"default":"no"}' | Set-Content -Encoding ascii "$o\no.json"
$empty = @()
$deadline = (Get-Date).AddSeconds(60)
do {
  Start-Sleep 3
  $empty = @(node "$S\tabs.mjs" 9335 | Select-String '^\d' | Where-Object { $_.Line -match '"messages":0' } | ForEach-Object { $_.Line.Split(' ')[0] })
} until ($empty.Count -ge 2 -or (Get-Date) -gt $deadline)
"empty frames: $($empty -join ',')"
if ($empty.Count -lt 2) { throw 'two empty chat frames did not appear' }
$started = Get-Date
$ja = Start-Job -ScriptBlock { param($S, $o, $i) node "$S\vsturn.mjs" 9335 $i $o tabA "$o\a.txt" "@$o\no.json" } -ArgumentList $S, $o, $empty[0]
$jb = Start-Job -ScriptBlock { param($S, $o, $i) node "$S\vsturn.mjs" 9335 $i $o tabB "$o\b.txt" "@$o\no.json" } -ArgumentList $S, $o, $empty[1]
Wait-Job $ja, $jb -Timeout 900 | Out-Null
Receive-Job $ja, $jb
Remove-Job $ja, $jb -Force
"elapsed s: $([int]((Get-Date) - $started).TotalSeconds)"
foreach ($l in 'tabA', 'tabB') {
  $starts = Get-Content "$o\$l.jsonl" | Select-String '"start"' | ForEach-Object { ($_.Line | ConvertFrom-Json).at }
  $ends = Get-Content "$o\$l.jsonl" | Select-String '"end"' | ForEach-Object { ($_.Line | ConvertFrom-Json).at }
  "$l start=$starts end=$ends"
  "--- $l transcript"
  Get-Content "$o\$l-transcript.txt"
}
