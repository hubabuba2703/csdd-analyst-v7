# prepare-publish.ps1 - CSDD v3: раскладка артефактов для ревью (MR) и CI.
# Источник истины — репозиторий: артефакты оформляются как markdown/JSON, проходят
# ревью в merge request и автопроверки. Контур НЕ пишет в чужие репозитории:
# он готовит раскладку и описание MR, а открывает и ревьюит MR человек.
# Тексты MR и списка автопроверок берутся из шаблонов (templates/mr-template.md,
# templates/ci-checks-template.md).
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File prepare-publish.ps1 -Root csdd-work/<slug> -OutDir csdd-work/<slug>/publish
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$Root,
  [Parameter(Mandatory=$true)][string]$OutDir
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $Root)) { throw "Root not found: $Root" }

function CopyIfExists($src, $dst) {
  if (Test-Path $src) {
    $dir = Split-Path $dst -Parent
    if ($dir -and -not (Test-Path $dir)) { New-Item $dir -ItemType Directory -Force | Out-Null }
    Copy-Item -LiteralPath $src -Destination $dst -Force
    return $true
  }
  return $false
}

$layout = @(
  @{ src = 'requirements-client.json';     dst = 'docs/requirements/requirements-client.json' },
  @{ src = 'requirements.json';            dst = 'docs/requirements/requirements.json' },
  @{ src = 'requirements-resolved.json';   dst = 'docs/requirements/requirements-resolved.json' },
  @{ src = 'conflicts.json';               dst = 'docs/requirements/conflicts.json' },
  @{ src = 'conflicts.md';                 dst = 'docs/requirements/conflicts.md' },
  @{ src = 'resolutions-report.md';        dst = 'docs/requirements/resolutions-report.md' },
  @{ src = 'glossary.md';                  dst = 'docs/requirements/glossary.md' },
  @{ src = 'entities.md';                  dst = 'docs/requirements/entities.md' },
  @{ src = 'epics.md';                     dst = 'docs/requirements/epics.md' },
  @{ src = 'ft/FT.md';                     dst = 'docs/ft/FT.md' },
  @{ src = 'ft/ft-quality-report.md';      dst = 'docs/ft/ft-quality-report.md' },
  @{ src = 'ft/ft-duplicates.md';          dst = 'docs/ft/ft-duplicates.md' },
  @{ src = 'ft/ft-adr-consistency.md';     dst = 'docs/ft/ft-adr-consistency.md' },
  @{ src = 'adr/adr-registry.md';          dst = 'docs/adr/adr-registry.md' },
  @{ src = 'traceability.md';              dst = 'docs/requirements/traceability.md' },
  @{ src = 'metrics.json';                 dst = 'docs/metrics/metrics.json' },
  @{ src = 'report.md';                    dst = 'docs/report.md' },
  @{ src = 'CHANGELOG.md';                 dst = 'docs/CHANGELOG.md' },
  @{ src = 'docs/intake-registry.md';      dst = 'docs/requirements/intake-registry.md' },
  @{ src = 'docs/input-quality-report.md'; dst = 'docs/requirements/input-quality-report.md' },
  @{ src = 'docs/clarifications.md';       dst = 'docs/requirements/clarifications.md' },
  @{ src = 'docs/repo-revisions.json';     dst = 'docs/requirements/repo-revisions.json' },
  @{ src = 'tickets/tickets.json';         dst = 'docs/tickets/tickets.json' },
  @{ src = 'tickets/tickets.md';           dst = 'docs/tickets/tickets.md' }
)

$copied = New-Object System.Collections.Generic.List[string]
$missing = New-Object System.Collections.Generic.List[string]
foreach ($item in $layout) {
  $dst = Join-Path $OutDir $item.dst
  if (CopyIfExists (Join-Path $Root $item.src) $dst) { $copied.Add($item.dst) } else { $missing.Add($item.src) }
}
$sub = @(@{ dir = 'specs'; into = 'docs/specs' }, @{ dir = 'adr'; into = 'docs/adr' }, @{ dir = 'review'; into = 'docs/review' })
foreach ($s in $sub) {
  $from = Join-Path $Root $s.dir
  if (-not (Test-Path $from)) { continue }
  foreach ($f in Get-ChildItem -LiteralPath $from -Recurse -File) {
    $rel = $f.FullName.Substring($from.Length).TrimStart('\', '/')
    $dst = Join-Path $OutDir (($s.into + '/' + $rel) -replace '\\', '/')
    $null = CopyIfExists $f.FullName $dst
    $copied.Add((($s.into + '/' + $rel) -replace '\\', '/'))
  }
}

$slug = Split-Path $Root -Leaf
$fileList = New-Object System.Collections.Generic.List[string]
foreach ($c in $copied) { $fileList.Add("- ``$c``") }
$missingText = ''
if ($missing.Count -gt 0) { $missingText = '### Шаги, которые ещё не пройдены' + "`n`n" + (($missing | ForEach-Object { "- ``$_``" }) -join "`n") }

$templates = Join-Path $PSScriptRoot 'templates'
$mrTpl = [System.IO.File]::ReadAllText((Join-Path $templates 'mr-template.md'), [System.Text.Encoding]::UTF8)
$mr = $mrTpl.Replace('{{SLUG}}', $slug).Replace('{{DATE}}', (Get-Date -Format 'yyyy-MM-dd')).Replace('{{ROOT}}', $Root).Replace('{{FILELIST}}', ($fileList -join "`n")).Replace('{{MISSING}}', $missingText)
$mrPath = Join-Path $OutDir 'MR.md'
$dir = Split-Path $mrPath -Parent
if ($dir -and -not (Test-Path $dir)) { New-Item $dir -ItemType Directory -Force | Out-Null }
[System.IO.File]::WriteAllText($mrPath, $mr, (New-Object System.Text.UTF8Encoding($false)))

$ciTpl = [System.IO.File]::ReadAllText((Join-Path $templates 'ci-checks-template.md'), [System.Text.Encoding]::UTF8)
$ci = $ciTpl.Replace('{{ASSETS}}', $PSScriptRoot)
$ciPath = Join-Path $OutDir 'ci-checks.md'
[System.IO.File]::WriteAllText($ciPath, $ci, (New-Object System.Text.UTF8Encoding($false)))

Write-Host "Layout: $OutDir (files: $($copied.Count))"
if ($missing.Count -gt 0) { Write-Host ("  not yet produced: " + ($missing -join ', ')) }
Write-Host "  MR: $mrPath"
Write-Host "  CI checks: $ciPath"
Write-Host 'RESULT: OK (foreign repos untouched: publication is a human-owned MR)'
