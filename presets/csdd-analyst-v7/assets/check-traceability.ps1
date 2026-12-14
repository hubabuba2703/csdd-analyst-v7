# check-traceability.ps1 - CSDD v3: целостность двусторонней трассировки.
# Проверяет цепочку: пункт ТЗ -> RQ-C -> RQ -> ФТ -> эпик/SPEC -> AC -> код и тикеты.
# Ни одно утверждение не должно остаться без источника.
# Текст документа берётся из шаблона (templates/traceability-template.md): скрипт
# только проверяет связи и подставляет таблицы.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File check-traceability.ps1 -Root csdd-work/<slug> [-Out traceability.md] [-Template <путь>]
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$Root,
  [string]$Out,
  [string]$Template
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $Root)) { throw "Root not found: $Root" }

$findings = New-Object System.Collections.Generic.List[hashtable]
$script:errors = 0
$script:warns = 0
function Fail($id, [string]$msg) { $script:errors++; $findings.Add(@{ id = $id; severity = 'FAIL'; message = $msg }) }
function Warn($id, [string]$msg) { $script:warns++; $findings.Add(@{ id = $id; severity = 'WARN'; message = $msg }) }
function Load($path) {
  if (-not (Test-Path $path)) { return $null }
  try { return (Get-Content $path -Raw -Encoding utf8 | ConvertFrom-Json) } catch { throw "Invalid JSON in ${path}: $_" }
}

$clientData = Load (Join-Path $Root 'requirements-client.json')
$reqData = Load (Join-Path $Root 'requirements.json')
$resolvedData = Load (Join-Path $Root 'requirements-resolved.json')
$ticketData = Load (Join-Path $Root 'tickets\tickets.json')

$clientIds = @()
if ($clientData) { $clientIds = @($clientData | ForEach-Object { [string]$_.id }) }
else { Warn 'requirements-client.json' 'файл не найден: нет дословных требований заказчика' }

$reqs = @()
if ($reqData) { $reqs = @($reqData) } else { Warn 'requirements.json' 'файл не найден: нет наших требований' }
$reqIds = @($reqs | ForEach-Object { [string]$_.id })

$ftItems = @()
$ftFile = Join-Path $Root 'ft\FT.md'
if (Test-Path $ftFile) {
  $cur = $null
  foreach ($line in (Get-Content -LiteralPath $ftFile -Encoding UTF8)) {
    if ($line -match '^#{2,4}\s+(FR-\d+)' -and $line -notmatch 'AC-') {
      if ($null -ne $cur) { $ftItems += $cur }
      $cur = @{ id = $Matches[1]; text = (New-Object System.Collections.Generic.List[string]) }
      continue
    }
    if ($null -ne $cur) { $cur.text.Add($line) }
  }
  if ($null -ne $cur) { $ftItems += $cur }
} else { Warn 'ft/FT.md' 'файл не найден: нет функциональных требований' }

$ftIds = @($ftItems | ForEach-Object { $_.id })
$ftSource = @{}
$ftAc = @{}
foreach ($item in $ftItems) {
  $body = ($item.text -join "`n")
  $ftSource[$item.id] = @([regex]::Matches($body, 'RQ-\d+') | ForEach-Object { $_.Value } | Select-Object -Unique)
  $ftAc[$item.id] = @([regex]::Matches($body, 'AC-[A-Za-z0-9\-]+') | ForEach-Object { $_.Value } | Select-Object -Unique)
}

$tickets = @()
if ($ticketData) { $tickets = @($ticketData) }
$ticketCovers = @{}
foreach ($t in $tickets) { foreach ($c in @($t.covers)) { $ticketCovers[[string]$c] = $true } }

$specText = @{}
$specsDir = Join-Path $Root 'specs'
if (Test-Path $specsDir) {
  foreach ($sf in Get-ChildItem -LiteralPath $specsDir -Filter '*.md' -File) { $specText[$sf.Name] = (Get-Content -LiteralPath $sf.FullName -Raw -Encoding UTF8) }
}
$frInSpec = @{}
foreach ($fr in $ftIds) {
  $found = @()
  foreach ($name in $specText.Keys) { if ($specText[$name] -match [regex]::Escape($fr)) { $found += $name } }
  $frInSpec[$fr] = $found
  if ($found.Count -eq 0) { Fail $fr 'нет спецификации: ФТ нигде не описан' }
}

foreach ($rq in $reqs) {
  $rid = [string]$rq.id
  $cloneOf = [string]$rq.clone_of
  if ([string]::IsNullOrWhiteSpace($cloneOf)) { Fail $rid 'нет clone_of: наш RQ обязан быть клоном требования заказчика' }
  elseif ($clientIds -notcontains $cloneOf) { Fail $rid 'clone_of не найден в requirements-client.json' }
}
foreach ($fid in $ftIds) {
  $srcs = @($ftSource[$fid])
  if ($srcs.Count -eq 0) { Fail $fid 'нет источника: ФТ без нашего требования' }
  foreach ($s in $srcs) { if ($reqIds -notcontains $s) { Fail $fid 'источник не найден в requirements.json' } }
  if (@($ftAc[$fid]).Count -eq 0) { Fail $fid 'нет критериев приёмки: ФТ нечем принять' }
}
foreach ($cid in $clientIds) {
  if (@($reqs | Where-Object { [string]$_.clone_of -eq $cid }).Count -eq 0) { Warn $cid 'из требования заказчика не выведено ни одного нашего требования' }
}
foreach ($rq in $reqs) {
  $rid = [string]$rq.id
  if (('functional','nonfunctional' -contains [string]$rq.type)) {
    if (@($ftIds | Where-Object { @($ftSource[$_]) -contains $rid }).Count -eq 0) { Fail $rid 'функциональное требование без ФТ' }
  }
}
foreach ($t in $tickets) {
  $tid = [string]$t.ticket_id
  foreach ($c in @($t.covers)) {
    if (($reqIds -notcontains [string]$c) -and ($ftIds -notcontains [string]$c)) { Fail $tid 'covers ссылается на неизвестный идентификатор' }
  }
  foreach ($d in @($t.depends_on)) {
    if (-not ($tickets | Where-Object { [string]$_.ticket_id -eq [string]$d })) { Warn $tid 'зависимость не найдена среди тикетов' }
  }
}
$implTargets = if ($resolvedData) { @($resolvedData) } else { @($reqs) }
foreach ($rq in $implTargets) {
  $rid = [string]$rq.id
  $status = [string]$rq.implementation_status
  if (('new','extends-existing','contradicts-system' -contains $status) -and (-not $ticketCovers.ContainsKey($rid))) {
    Fail $rid "статус '$status' без тикета: работа не нарезана на задачи"
  }
}
foreach ($name in $specText.Keys) {
  $curFr = ''
  $hasSource = $false
  foreach ($line in ($specText[$name] -split "`r?`n")) {
    if ($line -match '^#{2,4}\s+(FR-\d+)' -and $line -notmatch 'AC-') {
      if ($curFr -ne '' -and -not $hasSource) { Fail "${name}/${curFr}" 'раздел ФТ без источника утверждения' }
      $curFr = $Matches[1]; $hasSource = $false
      continue
    }
    if ($curFr -ne '' -and $line -match 'Источник') { $hasSource = $true }
  }
  if ($curFr -ne '' -and -not $hasSource) { Fail "${name}/${curFr}" 'раздел ФТ без источника утверждения' }
}

$matrix = New-Object System.Collections.Generic.List[string]
foreach ($cid in $clientIds) {
  $cl = @($reqs | Where-Object { [string]$_.clone_of -eq $cid })
  if ($cl.Count -eq 0) { $matrix.Add("| — | $cid | — | — | — | — | — | нет выведенных требований |"); continue }
  foreach ($rq in $cl) {
    $rid = [string]$rq.id
    $linkedFt = @($ftIds | Where-Object { @($ftSource[$_]) -contains $rid })
    $tzPoint = if ([string]::IsNullOrWhiteSpace([string]$rq.source_location)) { '—' } else { [string]$rq.source_location }
    if ($linkedFt.Count -eq 0) { $matrix.Add("| $tzPoint | $cid | $rid | — | — | — | — | нет ФТ |"); continue }
    foreach ($fid in $linkedFt) {
      $acs = if (@($ftAc[$fid]).Count -gt 0) { @($ftAc[$fid]) -join ', ' } else { '—' }
      $spc = if (@($frInSpec[$fid]).Count -gt 0) { @($frInSpec[$fid]) -join ', ' } else { '—' }
      $tk = if ($ticketCovers.ContainsKey($rid)) { 'да' } else { '—' }
      $gap = if ($acs -eq '—') { 'нет AC' } elseif ($spc -eq '—') { 'нет SPEC' } else { '' }
      $matrix.Add("| $tzPoint | $cid | $rid | $fid | $acs | $spc | $tk | $gap |")
    }
  }
}
if ($matrix.Count -eq 0) { $matrix.Add('| — | — | — | — | — | — | — | нет данных |') }

$findingRows = New-Object System.Collections.Generic.List[string]
if ($findings.Count -eq 0) { $findingRows.Add('| — | OK | замечаний нет |') }
else {
  $findingRows.Add('| Объект | Severity | Замечание |')
  $findingRows.Add('|---|---|---|')
  foreach ($fnd in $findings) { $findingRows.Add("| $($fnd.id) | $($fnd.severity) | $($fnd.message) |") }
}

if ([string]::IsNullOrWhiteSpace($Template)) { $Template = Join-Path $PSScriptRoot 'templates\traceability-template.md' }
if (-not (Test-Path $Template)) { throw "Template not found: $Template" }
$tpl = [System.IO.File]::ReadAllText($Template, [System.Text.Encoding]::UTF8)
$doc = $tpl.Replace('{{CLIENT}}', "$($clientIds.Count)").Replace('{{REQ}}', "$($reqIds.Count)").Replace('{{FT}}', "$($ftIds.Count)").Replace('{{TICKETS}}', "$($tickets.Count)").Replace('{{SPECS}}', "$($specText.Count)").Replace('{{ERRORS}}', "$script:errors").Replace('{{WARNS}}', "$script:warns").Replace('{{GENERATED}}', (Get-Date -Format 'yyyy-MM-dd HH:mm')).Replace('{{MATRIX}}', ($matrix -join "`n")).Replace('{{FINDINGS}}', ($findingRows -join "`n"))

if ([string]::IsNullOrWhiteSpace($Out)) { $Out = Join-Path $Root 'traceability.md' }
$dir = Split-Path $Out -Parent
if ($dir -and -not (Test-Path $dir)) { New-Item $dir -ItemType Directory -Force | Out-Null }
[System.IO.File]::WriteAllText($Out, $doc, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "Report: $Out"
foreach ($fnd in $findings) { Write-Host ("  {0} [{1}] {2}" -f $fnd.severity, $fnd.id, $fnd.message) }
if ($script:errors -gt 0) { Write-Host "RESULT: FAIL, errors: $script:errors, warnings: $script:warns"; exit 1 }
Write-Host "RESULT: OK, warnings: $script:warns"
