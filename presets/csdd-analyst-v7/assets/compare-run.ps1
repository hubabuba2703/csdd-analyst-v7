# compare-run.ps1 - CSDD v3: сравнение прогона с эталоном (регресс контура).
# Одинаковый вход и версия контура должны давать сопоставимый результат:
# «совпало / улучшилось / ухудшилось» с указанием этапа.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File compare-run.ps1 -Current csdd-work/<slug>/metrics.json -Baseline assets/fixtures/metrics-baseline.json [-FailOnRegression] [-Threshold 25]
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$Current,
  [Parameter(Mandatory=$true)][string]$Baseline,
  [string]$Out,
  [switch]$FailOnRegression,
  [double]$Threshold = 25
)
$ErrorActionPreference = 'Stop'
foreach ($p in @($Current, $Baseline)) { if (-not (Test-Path $p)) { throw "File not found: $p" } }

$cur = Get-Content $Current -Raw -Encoding utf8 | ConvertFrom-Json
$base = Get-Content $Baseline -Raw -Encoding utf8 | ConvertFrom-Json

$stages = @('intake','normalize','requirements','ft','adr_check','conflicts','spec')
$matchTolerance = 5.0
$rows = New-Object System.Collections.Generic.List[hashtable]
$worsened = 0
$improved = 0
$same = 0

foreach ($st in $stages) {
  $b = 0.0; $c = 0.0
  if ($null -ne $base.stages.$st -and $null -ne $base.stages.$st.seconds) { $b = [double]$base.stages.$st.seconds }
  if ($null -ne $cur.stages.$st -and $null -ne $cur.stages.$st.seconds) { $c = [double]$cur.stages.$st.seconds }
  $delta = $c - $b
  $pct = if ($b -gt 0) { [math]::Round(($delta / $b) * 100, 1) } else { 0.0 }
  $verdict = if ([math]::Abs($pct) -le $matchTolerance) { 'совпало' } elseif ($delta -gt 0) { 'ухудшилось' } else { 'улучшилось' }
  switch ($verdict) {
    'ухудшилось' { $worsened++ }
    'улучшилось' { $improved++ }
    default { $same++ }
  }
  $rows.Add(@{ stage = $st; baseline = $b; current = $c; delta = $delta; pct = $pct; verdict = $verdict })
}

$bTotal = if ($null -ne $base.totals.seconds) { [double]$base.totals.seconds } else { 0.0 }
$cTotal = if ($null -ne $cur.totals.seconds) { [double]$cur.totals.seconds } else { 0.0 }
$pctTotal = if ($bTotal -gt 0) { [math]::Round((($cTotal - $bTotal) / $bTotal) * 100, 1) } else { 0.0 }
$overall = if ([math]::Abs($pctTotal) -le $matchTolerance) { 'совпало' } elseif ($pctTotal -gt 0) { 'ухудшилось' } else { 'улучшилось' }

$sb = New-Object System.Text.StringBuilder
[void]$sb.AppendLine('# Сравнение прогона с эталоном (регресс контура)')
[void]$sb.AppendLine('')
[void]$sb.AppendLine("Текущий прогон: ``$($cur.run_id)`` ($($cur.slug), режим $($cur.mode)).")
$baselineName = Split-Path $Baseline -Leaf
[void]$sb.AppendLine("Эталон: ``$baselineName``.")
[void]$sb.AppendLine('')
[void]$sb.AppendLine('| Этап | Эталон, с | Текущий, с | Δ, с | Δ, % | Вердикт |')
[void]$sb.AppendLine('|---|---|---|---|---|---|')
foreach ($r in $rows) { [void]$sb.AppendLine("| $($r.stage) | $($r.baseline) | $($r.current) | $([math]::Round($r.delta,2)) | $($r.pct) | $($r.verdict) |") }
[void]$sb.AppendLine("| **Итого** | $bTotal | $cTotal | $([math]::Round($cTotal - $bTotal,2)) | $pctTotal | **$overall** |")
[void]$sb.AppendLine('')
[void]$sb.AppendLine('## Итог')
[void]$sb.AppendLine('')
[void]$sb.AppendLine("- Улучшилось этапов: $improved")
[void]$sb.AppendLine("- Совпало этапов: $same")
[void]$sb.AppendLine("- Ухудшилось этапов: $worsened")
[void]$sb.AppendLine("- Порог регресса: $Threshold %")
[void]$sb.AppendLine('')
[void]$sb.AppendLine('Сквозное время считается от подачи ТЗ до готовности к реализации. Ухудшение — повод найти этап,')
[void]$sb.AppendLine('который деградировал, а не «списать на погрешность»: одинаковый вход должен давать сопоставимый результат.')

if ($Out) {
  $dir = Split-Path $Out -Parent
  if ($dir -and -not (Test-Path $dir)) { New-Item $dir -ItemType Directory -Force | Out-Null }
  [System.IO.File]::WriteAllText($Out, $sb.ToString(), (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "Report: $Out"
}

foreach ($r in $rows) { Write-Host ("  {0}: эталон {1} с -> текущий {2} с ({3} %, {4})" -f $r.stage, $r.baseline, $r.current, $r.pct, $r.verdict) }
Write-Host "  ИТОГО: $bTotal с -> $cTotal с ($pctTotal %, $overall)"

$regressed = @($rows | Where-Object { $_.verdict -eq 'ухудшилось' -and $_.pct -gt $Threshold })
if ($regressed.Count -gt 0 -and $FailOnRegression) {
  Write-Host "RESULT: FAIL, этапов с регрессом выше порога: $($regressed.Count) — ворота мержа не пройдены"
  exit 1
}
Write-Host "RESULT: OK, вердикт: $overall"
