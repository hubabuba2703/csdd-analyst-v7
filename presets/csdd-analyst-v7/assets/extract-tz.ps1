# extract-tz.ps1 - CSDD step 1: convert TZ .docx to flat Markdown.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File extract-tz.ps1 -Source <file.docx> -Out docs/TZ-v1-baseline.md
# Tables -> Markdown tables, Heading N styles -> #..N, numbering preserved.
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$Source,
  [Parameter(Mandatory=$true)][string]$Out
)
$ErrorActionPreference = 'Stop'

if (-not (Test-Path $Source)) { throw "File not found: $Source" }
if ($Source -notmatch '\.docx$') { throw "Only .docx supported (for .md/.txt copy the file; for .pdf extract text with agent read tools)" }

Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead((Resolve-Path $Source).Path)
try {
  $entry = $zip.Entries | Where-Object { $_.FullName -eq 'word/document.xml' }
  if (-not $entry) { throw "word/document.xml not found in docx" }
  $reader = New-Object System.IO.StreamReader($entry.Open())
  $xmlText = $reader.ReadToEnd(); $reader.Close()
} finally { $zip.Dispose() }

[xml]$doc = $xmlText
$nsm = New-Object System.Xml.XmlNamespaceManager($doc.NameTable)
$nsm.AddNamespace('w', 'http://schemas.openxmlformats.org/wordprocessingml/2006/main')

# RU "Heading" style name via .NET regex \uXXXX escapes (keeps this file ASCII-parsable):
$ruHeading = -join ([char[]](0x0417,0x0430,0x0433,0x043E,0x043B,0x043E,0x0432,0x043E,0x043A))
$headingPattern = "(?:Heading|$ruHeading)\s*([1-6])"

function Get-ParaText($p) {
  $t = ''
  foreach ($node in $p.SelectNodes('.//w:t', $nsm)) { $t += $node.InnerText }
  return $t.Trim()
}
function Get-ParaHeadingLevel($p) {
  $style = $p.SelectSingleNode('./w:pPr/w:pStyle', $nsm)
  if ($style -and $style.val -match $script:headingPattern) { return [int]$Matches[1] }
  return 0
}

$lines = New-Object System.Collections.Generic.List[string]
$body = $doc.SelectSingleNode('//w:body', $nsm)
foreach ($child in $body.ChildNodes) {
  if ($child.LocalName -eq 'p') {
    $text = Get-ParaText $child
    if ($text -eq '') { $lines.Add(''); continue }
    $lvl = Get-ParaHeadingLevel $child
    if ($lvl -gt 0) { $lines.Add(('#' * $lvl) + ' ' + $text) } else { $lines.Add($text) }
  }
  elseif ($child.LocalName -eq 'tbl') {
    $ri = 0
    foreach ($row in $child.SelectNodes('./w:tr', $nsm)) {
      $cells = @()
      foreach ($cell in $row.SelectNodes('./w:tc', $nsm)) {
        $ct = ''
        foreach ($p in $cell.SelectNodes('.//w:p', $nsm)) { $ct += ' ' + (Get-ParaText $p) }
        $cells += ($ct.Trim() -replace '\|', ' ')
      }
      $lines.Add('| ' + ($cells -join ' | ') + ' |')
      if ($ri -eq 0) { $lines.Add('| ' + (($cells | ForEach-Object { '---' }) -join ' | ') + ' |') }
      $ri++
    }
    $lines.Add('')
  }
}

$outDir = Split-Path $Out -Parent
if ($outDir -and -not (Test-Path $outDir)) { New-Item $outDir -ItemType Directory -Force | Out-Null }
$text = ($lines -join "`n") -replace "(\r?\n){3,}", "`n`n"
[System.IO.File]::WriteAllText($Out, $text, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "OK: $Out ($($lines.Count) blocks)"
