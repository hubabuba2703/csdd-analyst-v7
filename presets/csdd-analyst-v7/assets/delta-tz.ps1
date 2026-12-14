# delta-tz.ps1 - CSDD v3: срез изменений новой редакции ТЗ (дельта-спецификация).
# Сравнивает два набора требований заказчика (RQ-C) и формирует маркеры
# «добавлено / изменено / исчезло». Снятые требования не удаляются: они помечаются.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File delta-tz.ps1 -Prev docs/requirements-client-v1.json -New requirements-client.json -Out docs/delta-v2.md [-Requirements requirements.json]
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$Prev,
  [Parameter(Mandatory=$true)][string]$New,
  [Parameter(Mandatory=$true)][string]$Out,
  [string]$Requirements
)
$ErrorActionPreference = 'Stop'
foreach ($p in @($Prev, $New)) { if (-not (Test-Path $p)) { throw "File not found: $p" } }

# PowerShell 5.1 не разворачивает массив из ConvertFrom-Json через пайплайн: парсим в
# переменную, иначе весь набор требований склеивается в один объект.
$prevParsed = ConvertFrom-Json -InputObject (Get-Content $Prev -Raw -Encoding utf8)
$prevData = @($prevParsed)
$newParsed = ConvertFrom-Json -InputObject (Get-Content $New -Raw -Encoding utf8)
$newData = @($newParsed)

$prevById = @{}
foreach ($item in $prevData) { $prevById[[string]$item.id] = $item }
$newById = @{}
foreach ($item in $newData) { $newById[[string]$item.id] = $item }

$added = New-Object System.Collections.Generic.List[object]
$changed = New-Object System.Collections.Generic.List[object]
$removed = New-Object System.Collections.Generic.List[object]

foreach ($id in $newById.Keys) {
  if (-not $prevById.ContainsKey($id)) { $added.Add($newById[$id]) }
  else {
    $oldText = [string]$prevById[$id].verbatim_text
    $newText = [string]$newById[$id].verbatim_text
    if ($oldText -ne $newText) { $changed.Add(@{ id = $id; old = $oldText; new = $newText }) }
    elseif ([string]$prevById[$id].source_point -ne [string]$newById[$id].source_point) {
      $changed.Add(@{ id = $id; old = $oldText; new = $newText })
    }
  }
}
foreach ($id in $prevById.Keys) { if (-not $newById.ContainsKey($id)) { $removed.Add($prevById[$id]) } }

# связанные наши требования, которые нужно подтвердить или скорректировать
$affected = New-Object System.Collections.Generic.List[object]
if ($Requirements -and (Test-Path $Requirements)) {
  $reqsParsed = ConvertFrom-Json -InputObject (Get-Content $Requirements -Raw -Encoding utf8)
  $reqs = @($reqsParsed)
  $touched = @($changed | ForEach-Object { $_.id }) + @($removed | ForEach-Object { $_.id }) + @($added | ForEach-Object { $_.id })
  foreach ($rq in $reqs) {
    if ($touched -contains [string]$rq.clone_of) {
      $affected.Add(@{ rq = [string]$rq.id; client = [string]$rq.clone_of; action = 'подтвердить или скорректировать' })
    }
  }
}

$sb = New-Object System.Text.StringBuilder
[void]$sb.AppendLine('# Срез изменений ТЗ (дельта)')
[void]$sb.AppendLine('')
[void]$sb.AppendLine("Сравнение: ``$Prev`` -> ``$New``. Дата: $(Get-Date -Format 'yyyy-MM-dd HH:mm').")
[void]$sb.AppendLine('')
[void]$sb.AppendLine("| Показатель | Значение |")
[void]$sb.AppendLine('|---|---|')
[void]$sb.AppendLine("| Требований в предыдущей редакции | $($prevData.Count) |")
[void]$sb.AppendLine("| Требований в новой редакции | $($newData.Count) |")
[void]$sb.AppendLine("| Добавлено | $($added.Count) |")
[void]$sb.AppendLine("| Изменено | $($changed.Count) |")
[void]$sb.AppendLine("| Исчезло (снято) | $($removed.Count) |")
[void]$sb.AppendLine('')
[void]$sb.AppendLine('## Добавлено')
[void]$sb.AppendLine('')
[void]$sb.AppendLine('| RQ-C | Пункт ТЗ | Дословная формулировка |')
[void]$sb.AppendLine('|---|---|---|')
foreach ($a in $added) { [void]$sb.AppendLine("| $($a.id) | $($a.source_point) | $($a.verbatim_text) |") }
if ($added.Count -eq 0) { [void]$sb.AppendLine('| — | — | — |') }
[void]$sb.AppendLine('')
[void]$sb.AppendLine('## Изменено')
[void]$sb.AppendLine('')
[void]$sb.AppendLine('| RQ-C | Было | Стало |')
[void]$sb.AppendLine('|---|---|---|')
foreach ($c in $changed) { [void]$sb.AppendLine("| $($c.id) | $($c.old) | $($c.new) |") }
if ($changed.Count -eq 0) { [void]$sb.AppendLine('| — | — | — |') }
[void]$sb.AppendLine('')
[void]$sb.AppendLine('## Исчезло (снято)')
[void]$sb.AppendLine('')
[void]$sb.AppendLine('Снятые требования **не удаляются**: помечаются `withdrawn` с обоснованием и следом в истории.')
[void]$sb.AppendLine('')
[void]$sb.AppendLine('| RQ-C | Пункт ТЗ | Формулировка | Новый статус |')
[void]$sb.AppendLine('|---|---|---|---|')
foreach ($r in $removed) { [void]$sb.AppendLine("| $($r.id) | $($r.source_point) | $($r.verbatim_text) | withdrawn |") }
if ($removed.Count -eq 0) { [void]$sb.AppendLine('| — | — | — | — |') }
[void]$sb.AppendLine('')
[void]$sb.AppendLine('## Наши требования: подтвердить или скорректировать')
[void]$sb.AppendLine('')
[void]$sb.AppendLine('| Наше требование | Требование заказчика | Что делать |')
[void]$sb.AppendLine('|---|---|---|')
foreach ($a in $affected) { [void]$sb.AppendLine("| $($a.rq) | $($a.client) | $($a.action) |") }
if ($affected.Count -eq 0) { [void]$sb.AppendLine('| — | — | — |') }
[void]$sb.AppendLine('')
[void]$sb.AppendLine('## Что запускается дальше')
[void]$sb.AppendLine('')
[void]$sb.AppendLine('1. Пересобрать затронутые ФТ и спецификации (см. `docs/impact-analysis.md`) — автоматически, без напоминаний.')
[void]$sb.AppendLine('2. Проверить конфликты заново: новая редакция может снять или породить противоречие.')
[void]$sb.AppendLine('3. Обновить реестр входящих: предыдущая редакция получает статус `архивный`.')

$dir = Split-Path $Out -Parent
if ($dir -and -not (Test-Path $dir)) { New-Item $dir -ItemType Directory -Force | Out-Null }
[System.IO.File]::WriteAllText($Out, $sb.ToString(), (New-Object System.Text.UTF8Encoding($false)))
Write-Host "Delta: $Out (added=$($added.Count), changed=$($changed.Count), removed=$($removed.Count), affected RQ=$($affected.Count))"
