# check-pins.ps1 - CSDD v3: пины (фиксация версии) — сверка перед шагом.
# Пины включаются конфигом (pins.enabled) и только после стабильной работы контура.
# Расхождение фиксируется событием «что изменилось, где, на каком шаге».
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File check-pins.ps1 -Root csdd-work/<slug> -Step "shag 8" [-Out docs/pin-events.md] [-AllowNoPins]
# Если пинов нет — это FAIL: «пин не поставлен» и «всё совпало» — разные состояния,
# и второе не должно выглядеть как успех. -AllowNoPins нужен только для пробного прогона.
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$Root,
  [string]$Step = '',
  [string]$Out,
  [switch]$AllowNoPins
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $Root)) { throw "Root not found: $Root" }

$pinFiles = @(Get-ChildItem -LiteralPath $Root -Recurse -Filter '*.sha256' -File -ErrorAction SilentlyContinue)
if ($pinFiles.Count -eq 0) {
  if ($AllowNoPins) {
    Write-Host 'RESULT: OK, пинов нет (pins.enabled = false) — сверка пропущена сознательно'
    exit 0
  }
  Write-Host 'RESULT: FAIL, пинов нет: ни один артефакт не зафиксирован — сверять нечего, результат не подтверждён'
  exit 1
}

$events = New-Object System.Collections.Generic.List[hashtable]
foreach ($pf in $pinFiles) {
  $content = (Get-Content -LiteralPath $pf.FullName -Raw -Encoding UTF8).Trim()
  if ([string]::IsNullOrWhiteSpace($content)) { continue }
  $parts = $content -split '\s+', 2
  $expected = $parts[0].Trim().ToLower()
  $fileName = if ($parts.Count -gt 1) { $parts[1].Trim() } else { '' }
  if ([string]::IsNullOrWhiteSpace($fileName)) { $fileName = $pf.BaseName }
  $artifact = Join-Path $pf.DirectoryName $fileName

  $verdict = ''
  $actual = ''
  if (-not (Test-Path $artifact)) { $verdict = 'MISSING'; $actual = '' }
  else {
    $actual = (Get-FileHash -LiteralPath $artifact -Algorithm SHA256).Hash.ToLower()
    $verdict = if ($actual -eq $expected) { 'OK' } else { 'DRIFT' }
  }
  $events.Add(@{
    when = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
    step = $Step
    artifact = $artifact
    pinned_at = $pf.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss')
    expected = $expected
    actual = $actual
    verdict = $verdict
  })
}

if ([string]::IsNullOrWhiteSpace($Out)) { $Out = Join-Path $Root 'docs/pin-events.md' }
$dir = Split-Path $Out -Parent
if ($dir -and -not (Test-Path $dir)) { New-Item $dir -ItemType Directory -Force | Out-Null }

$header = @(
  '# События пинов (фиксация версии)',
  '',
  'Сверка хешей перед шагом: расхождение — событие «что изменилось, где, на каком шаге».',
  'Пока расхождение не объяснено, прогон останавливается: работа идёт именно с принятой версией.',
  '',
  '| Когда | Шаг | Артефакт | Зафиксировано | Вердикт | Ожидался | Получен |',
  '|---|---|---|---|---|---|---|'
)
$rows = @()
foreach ($ev in $events) {
  $rows += "| $($ev.when) | $($ev.step) | $($ev.artifact) | $($ev.pinned_at) | $($ev.verdict) | $($ev.expected) | $($ev.actual) |"
}
$body = ($header -join "`n") + "`n" + (($rows -join "`n")) + "`n"
if (Test-Path $Out) { [System.IO.File]::AppendAllText($Out, $body, (New-Object System.Text.UTF8Encoding($false))) }
else { [System.IO.File]::WriteAllText($Out, $body, (New-Object System.Text.UTF8Encoding($false))) }

$drift = @($events | Where-Object { $_.verdict -ne 'OK' })
foreach ($ev in $events) { Write-Host ("  {0}: {1} ({2})" -f $ev.verdict, $ev.artifact, $ev.step) }
Write-Host "Report: $Out"
if ($drift.Count -gt 0) {
  Write-Host "RESULT: FAIL, расхождений пинов: $($drift.Count) — прогон должен остановиться и объяснить изменение"
  exit 1
}
Write-Host "RESULT: OK, пинов проверено: $($events.Count)"
