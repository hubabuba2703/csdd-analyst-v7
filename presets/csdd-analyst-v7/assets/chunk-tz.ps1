# chunk-tz.ps1 - CSDD step 2: split baseline into 3000-6000 token chunks with overlap.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File chunk-tz.ps1 -Baseline docs/TZ-v1-baseline.md -OutDir docs/chunks -Index docs/chunks.md [-Section "Порядок закрытия смены"]
# Token ~ 4 chars. Splits on headings (#, ##, ###); never breaks mid-paragraph.
# -Section: частичный разбор — только разделы, в заголовке которых есть подстрока
# (несколько шаблонов через запятую). Документ целиком при этом не разбирается.
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$Baseline,
  [Parameter(Mandatory=$true)][string]$OutDir,
  [Parameter(Mandatory=$true)][string]$Index,
  [string]$Section = '',
  [int]$MinChars = 12000,
  [int]$MaxChars = 24000,
  [double]$Overlap = 0.12
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $Baseline)) { throw "Baseline not found: $Baseline" }

$text = [System.IO.File]::ReadAllText((Resolve-Path $Baseline).Path)
$lines = $text -split "\r?\n"

$sections = New-Object System.Collections.Generic.List[psobject]
$current = $null
foreach ($line in $lines) {
  if ($line -match '^(#{1,3})\s+(.+)$') {
    if ($current) { $sections.Add($current) }
    $current = [pscustomobject]@{ Title = $Matches[2].Trim(); Level = $Matches[1].Length; Lines = New-Object System.Collections.Generic.List[string] }
    $current.Lines.Add($line)
    continue
  }
  if ($null -eq $current) { $current = [pscustomobject]@{ Title = '(intro)'; Level = 0; Lines = New-Object System.Collections.Generic.List[string] } }
  $current.Lines.Add($line)
}
if ($current -and -not $sections.Contains($current)) { $sections.Add($current) }

if (-not [string]::IsNullOrWhiteSpace($Section)) {
  $patterns = @($Section -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
  $filtered = New-Object System.Collections.Generic.List[psobject]
  foreach ($sec in $sections) {
    foreach ($p in $patterns) {
      if ($sec.Title -like "*$p*") { $filtered.Add($sec); break }
    }
  }
  if ($filtered.Count -eq 0) { throw "Section not found in baseline: $Section" }
  $sections = $filtered
  Write-Host "Partial parse: $($filtered.Count) section(s) matched '$Section'"
}

if (Test-Path $OutDir) { Remove-Item $OutDir -Recurse -Force }
New-Item $OutDir -ItemType Directory -Force | Out-Null

$chunks = New-Object System.Collections.Generic.List[psobject]
$secNo = 0
foreach ($sec in $sections) {
  $secNo++
  $secId = '{0:d2}' -f $secNo
  $body = ($sec.Lines -join "`n").Trim()
  if ($body.Length -eq 0) { continue }
  if ($body.Length -le $MaxChars) {
    $chunks.Add([pscustomobject]@{ Id = "CHUNK-$secId-01"; Title = $sec.Title; Text = $body })
    continue
  }
  $paras = $body -split "\r?\n\r?\n"
  $buf = ''; $part = 1
  foreach ($p in $paras) {
    if (($buf.Length + $p.Length) -gt $MaxChars -and $buf.Length -ge $MinChars) {
      $tailLen = [int]($buf.Length * $Overlap)
      $tail = $buf.Substring($buf.Length - $tailLen)
      $chunks.Add([pscustomobject]@{ Id = ('CHUNK-{0}-{1:d2}' -f $secId, $part); Title = $sec.Title; Text = $buf })
      $part++
      $buf = "[overlap] $tail`n`n$p"
    } else {
      $buf = if ($buf) { "$buf`n`n$p" } else { $p }
    }
  }
  if ($buf) { $chunks.Add([pscustomobject]@{ Id = ('CHUNK-{0}-{1:d2}' -f $secId, $part); Title = $sec.Title; Text = $buf }) }
}

$idx = @('# Chunk index', '', '| Chunk | Section | Chars | ~Tokens | File |', '|---|---|---|---|---|')
foreach ($c in $chunks) {
  $file = "$($c.Id).md"
  [System.IO.File]::WriteAllText((Join-Path $OutDir $file), "<!-- $($c.Id) | $($c.Title) -->`n`n$($c.Text)", (New-Object System.Text.UTF8Encoding($false)))
  $tok = [int]($c.Text.Length / 4)
  $idx += "| $($c.Id) | $($c.Title) | $($c.Text.Length) | ~$tok | chunks/$file |"
}
[System.IO.File]::WriteAllText($Index, ($idx -join "`n") + "`n", (New-Object System.Text.UTF8Encoding($false)))
Write-Host "OK: $($chunks.Count) chunks -> $OutDir; index $Index"
