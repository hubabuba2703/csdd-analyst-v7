# repo-revisions.ps1 - CSDD v3: фиксация ревизий сверки (воспроизводимость результата).
# Только чтение: git rev-parse / status --porcelain ничего не меняют в репозитории.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File repo-revisions.ps1 -Repo "tms=C:\...\tms-domain","pro=C:\...\pro-domain" -Out docs/repo-revisions.json
# Репозитории передаются массивом (через запятую), как требует -File: повторять -Repo нельзя.
# Значение: id=path, где id — имя из csdd.config.yml. Разбор устойчив к пути с пробелами.
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string[]]$Repo,
  [Parameter(Mandatory=$true)][string]$Out
)
$ErrorActionPreference = 'Stop'

$repoList = @($Repo | ForEach-Object { $_ -split ';' } | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
if ($repoList.Count -eq 0) { throw '-Repo is empty (ожидается "id=path")' }
$Repos = $repoList

$items = New-Object System.Collections.Generic.List[object]
$gitAvailable = $true
try { $null = & git --version 2>&1 } catch { $gitAvailable = $false }

foreach ($spec in $Repos) {
  $parts = $spec -split '=', 2
  if ($parts.Count -ne 2) { throw "Bad -Repos entry '$spec' (ожидается id=path)" }
  $id = $parts[0].Trim()
  $path = $parts[1].Trim()

  $entry = [ordered]@{
    id = $id
    path = $path
    status = ''
    revision = ''
    branch = ''
    dirty = $false
    reason = ''
  }

  if (-not (Test-Path $path)) {
    $entry.status = 'unavailable'
    $entry.reason = 'путь не найден: сверка по этому репозиторию получает статус not_checked'
  }
  elseif (-not (Test-Path (Join-Path $path '.git'))) {
    $entry.status = 'not-a-git-repo'
    $entry.reason = 'нет .git: ревизию зафиксировать нельзя' 
  }
  elseif (-not $gitAvailable) {
    $entry.status = 'git-unavailable'
    $entry.reason = 'git не найден в PATH'
  }
  else {
    $rev = (& git -C $path rev-parse HEAD 2>$null | Select-Object -First 1)
    $br = (& git -C $path rev-parse --abbrev-ref HEAD 2>$null | Select-Object -First 1)
    $porcelain = (& git -C $path status --porcelain 2>$null)
    $entry.revision = [string]$rev
    $entry.branch = [string]$br
    $entry.dirty = -not [string]::IsNullOrWhiteSpace(($porcelain -join ''))
    if ([string]::IsNullOrWhiteSpace($entry.revision)) {
      $entry.status = 'no-commits'
      $entry.reason = 'репозиторий без коммитов'
    } else {
      $entry.status = 'fixed'
      if ($entry.dirty) { $entry.reason = 'рабочее дерево изменено: ревизия не описывает состояние полностью' }
    }
  }
  $items.Add($entry)
}

$payload = [ordered]@{
  generated_at = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
  note = 'Ревизии, по которым шла сверка. Результат воспроизводим только при этих ревизиях.'
  repos = $items
}

$dir = Split-Path $Out -Parent
if ($dir -and -not (Test-Path $dir)) { New-Item $dir -ItemType Directory -Force | Out-Null }
$json = $payload | ConvertTo-Json -Depth 6
[System.IO.File]::WriteAllText($Out, $json, (New-Object System.Text.UTF8Encoding($false)))

foreach ($entry in $items) {
  Write-Host ("  {0}: {1} {2}{3}" -f $entry.id, $entry.status, $entry.revision, $(if ($entry.reason) { " — $($entry.reason)" } else { '' }))
}
$bad = @($items | Where-Object { $_.status -ne 'fixed' })
if ($bad.Count -gt 0) { Write-Host "RESULT: WARN, репозиториев без зафиксированной ревизии: $($bad.Count)"; exit 0 }
Write-Host "RESULT: OK, ревизии зафиксированы: $($items.Count)"
