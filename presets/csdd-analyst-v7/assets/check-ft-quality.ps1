# check-ft-quality.ps1 - CSDD v3: качество формы функциональных требований.
# Проверяет форму ФТ по ISO/IEC/IEEE 29148 (однозначность, проверяемость, полнота,
# атомарность), EARS-паттерн, наличие источника RQ, критериев приёмки и результата
# сверки с ADR.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File check-ft-quality.ps1 -File ft/FT.md [-Out ft/ft-quality-report.md]
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$File,
  [string]$Out
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $File)) { throw "File not found: $File" }

$lines = Get-Content -LiteralPath $File -Encoding UTF8
$fts = New-Object System.Collections.Generic.List[hashtable]
$current = $null
foreach ($line in $lines) {
  if ($line -match '^#{2,4}\s+(FR-\d+)') {
    if ($null -ne $current) { $fts.Add($current) }
    $current = @{ id = $Matches[1]; fields = @{} }
    continue
  }
  if ($null -ne $current -and $line -match '^\|\s*([^|]+?)\s*\|\s*(.*?)\s*\|\s*$') {
    $k = $Matches[1].Trim()
    $v = $Matches[2].Trim()
    if ($k -notmatch '^-+$' -and $k -ne 'Поле' -and $k -ne 'Аспект') { $current.fields[$k] = $v }
  }
}
if ($null -ne $current) { $fts.Add($current) }

$findings = New-Object System.Collections.Generic.List[hashtable]
function AddFinding($fr, [string]$check, [string]$severity, [string]$message) {
  $findings.Add(@{ fr = $fr; check = $check; severity = $severity; message = $message })
}
function FieldByPattern($fields, [string]$pattern) {
  foreach ($k in $fields.Keys) { if ($k -like $pattern) { return [string]$fields[$k] } }
  return ''
}

$earsPatterns = 'Система должна','Когда','Пока','Если','Где','Upon','When','While','If','Where'
$vagueWords = 'быстро','удобно','корректно','оптимально','своевременно','эффективно','гибко','надёжно','надежно','просто','легко','качественно','адекватно','минимально','максимально'
$metricPattern = '\d+\s*(мс|сек|мин|час|ч\.|%|шт|раз|КБ|МБ|ГБ|тыс|млн|rps|tps)'
$statusEnum = 'сходится','частично','отсутствует','конфликт','не проверено'
$adrEnum = 'сходится','нарушает ADR','ADR требует пересмотра'

if ($fts.Count -eq 0) { Write-Host '  FAIL [FT.md]: ни одного ФТ вида "### FR-NNN:" не найдено'; exit 1 }

foreach ($ft in $fts) {
  $id = $ft.id
  $f = $ft.fields

  # 1. EARS-паттерн
  $ears = FieldByPattern $f '*EARS*'
  if ([string]::IsNullOrWhiteSpace($ears)) {
    AddFinding $id 'EARS' 'FAIL' 'нет поля с формулировкой в формате EARS'
  } else {
    $hasPattern = $false
    foreach ($p in $earsPatterns) { if ($ears -like "*$p*") { $hasPattern = $true; break } }
    if (-not $hasPattern) { AddFinding $id 'EARS' 'FAIL' "формулировка не соответствует ни одному паттерну EARS (Система должна / Когда / Пока / Если / Где): $ears" }

    # 2. Однозначность: расплывчатые слова без метрики
    foreach ($w in $vagueWords) {
      if ($ears -like "*$w*") {
        if ($ears -match $metricPattern) { AddFinding $id 'ISO-29148:однозначность' 'WARN' "'$w' без явной метрики в формулировке — проверьте, что метрика раскрыта" }
        else { AddFinding $id 'ISO-29148:однозначность' 'FAIL' "расплывчатое слово '$w' без измеримого определения" }
      }
    }

    # 3. Атомарность
    $andCount = ([regex]::Matches($ears, '\sи\s')).Count
    if ($andCount -ge 1) { AddFinding $id 'ISO-29148:атомарность' 'WARN' 'составное условие («и»): альтернативы и составные условия делятся на отдельные ФТ' }
    if ($ears -like '* или *') { AddFinding $id 'ISO-29148:атомарность' 'WARN' 'альтернатива («или»): разделите на отдельные ФТ — с частью можно согласиться, с частью нет' }
  }

  # 4. Источник
  $source = FieldByPattern $f '*Источник*'
  if ([string]::IsNullOrWhiteSpace($source) -or $source -notlike '*RQ-*') {
    AddFinding $id 'источник' 'FAIL' 'нет источника: каждый ФТ связан минимум с одним нашим требованием (RQ-*)'
  }

  # 5. Критерии приёмки
  $ac = FieldByPattern $f '*Критерии*'
  if ([string]::IsNullOrWhiteSpace($ac) -or $ac -notlike '*AC-*') {
    AddFinding $id 'проверяемость' 'FAIL' 'нет критериев приёмки (AC-*): ФТ должен быть проверяем'
  }

  # 6. Сверка с ADR
  $adrCheck = FieldByPattern $f '*ADR-корпус*'
  if ([string]::IsNullOrWhiteSpace($adrCheck)) { AddFinding $id 'сверка с ADR' 'FAIL' 'нет результата сверки с корпусом ADR' }
  elseif ($adrEnum -notcontains $adrCheck.Trim()) { AddFinding $id 'сверка с ADR' 'FAIL' "недопустимое значение '$adrCheck' (ожидается: сходится / нарушает ADR / ADR требует пересмотра)" }
  elseif ($adrCheck -like '*ADR требует пересмотра*') { AddFinding $id 'сверка с ADR' 'WARN' 'флажок «ADR требует пересмотра»: нужен маршрут архкомитета' }

  # 7. Статус сверки с системой
  $st = FieldByPattern $f '*Статус сверки*'
  if ([string]::IsNullOrWhiteSpace($st)) { AddFinding $id 'статус сверки' 'FAIL' 'нет статуса сверки с системой' }
  elseif ($statusEnum -notcontains $st.Trim()) { AddFinding $id 'статус сверки' 'FAIL' "недопустимый статус '$st' (ожидается: $($statusEnum -join ' / '))" }

  # 8. Ответ «да/нет»
  $yesno = FieldByPattern $f '*да/нет*'
  if ([string]::IsNullOrWhiteSpace($yesno) -or ($yesno -notlike '*да*' -and $yesno -notlike '*нет*')) {
    AddFinding $id 'ответ да/нет' 'FAIL' 'нет ответа «да/нет»: «частично выполнено» не существует'
  }

  # 9. Возможный дубль
  $dup = FieldByPattern $f '*дубль*'
  if ([string]::IsNullOrWhiteSpace($dup)) { AddFinding $id 'дубли' 'FAIL' 'не указан признак возможного дубля (FR-NNN или «нет»)' }
  elseif ($dup -match 'FR-\d+') { AddFinding $id 'дубли' 'WARN' "возможный дубль '$dup': одну работу не заказывают дважды" }
}

$fails = @($findings | Where-Object { $_.severity -eq 'FAIL' })
$warns = @($findings | Where-Object { $_.severity -eq 'WARN' })

$sb = New-Object System.Text.StringBuilder
[void]$sb.AppendLine('# Проверка качества ФТ (ISO/IEC/IEEE 29148, EARS)')
[void]$sb.AppendLine('')
[void]$sb.AppendLine("Источник: ``$File``. Проверено ФТ: $($fts.Count). FAIL: $($fails.Count), WARN: $($warns.Count).")
[void]$sb.AppendLine('')
[void]$sb.AppendLine('| ФТ | Проверка | Severity | Замечание |')
[void]$sb.AppendLine('|---|---|---|---|')
foreach ($fnd in $findings) { [void]$sb.AppendLine("| $($fnd.fr) | $($fnd.check) | $($fnd.severity) | $($fnd.message) |") }
if ($findings.Count -eq 0) { [void]$sb.AppendLine('| — | — | OK | замечаний нет |') }
[void]$sb.AppendLine('')
[void]$sb.AppendLine('## Правила, которые проверяются')
[void]$sb.AppendLine('')
[void]$sb.AppendLine('1. Одно требование — одно проверяемое утверждение; альтернативы делятся на отдельные ФТ.')
[void]$sb.AppendLine('2. Формулировка в формате EARS.')
[void]$sb.AppendLine('3. Каждый ФТ связан с нашим требованием (RQ-*) и через него — с пунктом ТЗ.')
[void]$sb.AppendLine('4. Каждый ФТ проверяем: есть критерии приёмки (AC-*).')
[void]$sb.AppendLine('5. Реализация определяется архитектурным решением — ФТ связан с ADR и сверен с корпусом ADR.')
[void]$sb.AppendLine('6. Расплывчатых слов без измеримого определения нет.')

if ($Out) {
  $dir = Split-Path $Out -Parent
  if ($dir -and -not (Test-Path $dir)) { New-Item $dir -ItemType Directory -Force | Out-Null }
  [System.IO.File]::WriteAllText($Out, $sb.ToString(), (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "Report: $Out"
}

foreach ($fnd in $findings) { Write-Host ("  {0} [{1}] {2}: {3}" -f $fnd.severity, $fnd.fr, $fnd.check, $fnd.message) }
if ($fails.Count -gt 0) { Write-Host "RESULT: FAIL, FT: $($fts.Count), errors: $($fails.Count), warnings: $($warns.Count)"; exit 1 }
Write-Host "RESULT: OK, FT: $($fts.Count), warnings: $($warns.Count)"
