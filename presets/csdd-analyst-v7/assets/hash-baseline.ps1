# hash-baseline.ps1 - CSDD step 1: baseline fixation (SHA-256 + CHANGELOG).
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File hash-baseline.ps1 -Dir csdd-work/<slug> -Version v1-baseline [-FileName TZ-v1-baseline.md]
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$Dir,
  [Parameter(Mandatory=$true)][string]$Version,
  [string]$FileName
)
$ErrorActionPreference = 'Stop'
$docsDir = Join-Path $Dir 'docs'
if (-not $FileName) { $FileName = "TZ-$Version.md" }
$file = Join-Path $docsDir $FileName
if (-not (Test-Path $file)) { throw "Baseline not found: $file" }

$hash = (Get-FileHash $file -Algorithm SHA256).Hash.ToLower()
# Пин всегда лежит рядом с артефактом и НИКОГДА не перекрывает его: имя только дополняется.
$hashFile = Join-Path $docsDir "$FileName.sha256"
if ($hashFile -eq $file) { throw "Refusing to write a pin over the artifact itself: $file" }
[System.IO.File]::WriteAllText($hashFile, "$hash  $FileName`n", (New-Object System.Text.UTF8Encoding($false)))

$changelog = Join-Path $docsDir 'CHANGELOG.md'
$entry = "| $Version | $(Get-Date -Format 'yyyy-MM-dd HH:mm') | $FileName | $hash |"
if (Test-Path $changelog) {
  [System.IO.File]::AppendAllText($changelog, "$entry`n", (New-Object System.Text.UTF8Encoding($false)))
} else {
  $head = @('# CHANGELOG baseline versions', '', '| Version | Date | File | SHA-256 |', '|---|---|---|---|')
  [System.IO.File]::WriteAllText($changelog, ($head -join "`n") + "`n$entry`n", (New-Object System.Text.UTF8Encoding($false)))
}
Write-Host "OK: $Version -> $hash"
