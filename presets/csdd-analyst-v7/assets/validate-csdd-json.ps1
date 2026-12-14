# validate-csdd-json.ps1 - CSDD v3: validation of contour artifacts.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File validate-csdd-json.ps1 -File requirements.json -Kind requirements-client|requirements|conflicts|resolved|tickets|metrics [-Repos "tms,pro,pdk"]
#
# Виды:
#   requirements-client - RQ-C: дословно, неизменяемо, с пунктом ТЗ
#   requirements        - RQ: клон RQ-C, флаг «изменено относительно источника», EARS
#   conflicts           - конфликты: 5 типов, маршрут, варианты резолюции (решает человек)
#   resolved            - требования после сверки: статусы по каждому репозиторию
#   tickets             - тикеты для агентов: машинные данные
#   metrics             - метрики прогона
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$File,
  [Parameter(Mandatory=$true)][ValidateSet('requirements-client','requirements','conflicts','resolved','tickets','metrics')][string]$Kind,
  [string[]]$Repos = @('tms','pro','pdk')
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $File)) { throw "File not found: $File" }

try { $data = Get-Content $File -Raw -Encoding utf8 | ConvertFrom-Json }
catch { throw "Invalid JSON: $_" }

$errors = 0
$warns = 0
function Fail($id, [string]$msg) { Write-Host "  FAIL [$id]: $msg"; $script:errors++ }
function Warn($id, [string]$msg) { Write-Host "  WARN [$id]: $msg"; $script:warns++ }
function Need($obj, [string[]]$keys, $id) {
  foreach ($k in $keys) { if ($null -eq $obj.$k) { Fail $id "missing field '$k'" } }
}
function IsBlank($v) { return [string]::IsNullOrWhiteSpace([string]$v) }

$repoList = @($Repos | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' } | Select-Object -Unique)
$statusEnum = 'matches','partial','missing','conflict','not_checked'
$implEnum = 'already-covered','extends-existing','new','contradicts-system','not-checked','unchecked'

function CheckRepoMapping($item, $id) {
  foreach ($repo in $script:repoList) {
    $entry = $item.repo_mapping.$repo
    if ($null -eq $entry) { Fail $id "repo_mapping.$repo missing"; continue }
    $st = $entry.status
    if (IsBlank $st) { Fail $id "repo_mapping.$repo.status missing" }
    elseif ($script:statusEnum -notcontains $st) { Fail $id "repo_mapping.$repo.status='$st' invalid" }
    elseif ($st -eq 'not_checked') {
      if (IsBlank $entry.reason) { Fail $id "repo_mapping.${repo}: status 'not_checked' requires a reason" }
    }
    elseif ($st -ne 'missing' -and (-not $entry.evidence -or @($entry.evidence).Count -eq 0)) {
      Warn $id "repo_mapping.${repo}: status '$st' without evidence"
    }
  }
}

# ── metrics: один объект, не массив ─────────────────────────────────────────
if ($Kind -eq 'metrics') {
  Need $data @('run_id','slug','mode','contour_version','stages','totals','status') 'metrics'
  if (IsBlank $data.mode) { Fail 'metrics' 'mode is empty' }
  elseif ('forward','new-edition','reverse-spec' -notcontains $data.mode) { Fail 'metrics' "unknown mode '$($data.mode)'" }
  if ('running','completed','stopped' -notcontains $data.status) { Fail 'metrics' "unknown status '$($data.status)'" }
  foreach ($st in 'intake','normalize','requirements','ft','adr_check','conflicts','spec') {
    if ($null -eq $data.stages.$st) { Warn 'metrics' "stage '$st' missing" }
    elseif ($null -eq $data.stages.$st.seconds) { Fail 'metrics' "stage '$st' has no seconds" }
  }
  if ($null -ne $data.totals -and $data.totals.seconds -eq 0) { Warn 'metrics' 'totals.seconds is 0' }
  foreach ($k in 'client_requirements','requirements','ft','adr','specs','tickets') {
    if ($null -ne $data.totals -and $null -eq $data.totals.$k) { Warn 'metrics' "totals.$k missing" }
  }
  if ($errors -gt 0) { Write-Host "RESULT: FAIL, errors: $errors, warnings: $warns"; exit 1 }
  Write-Host "RESULT: OK, warnings: $warns"; exit 0
}

if ($data -isnot [System.Array]) { $data = @($data) }

$i = 0
foreach ($item in $data) {
  $i++
  $id = if ($item.id) { $item.id } elseif ($item.conflict_id) { $item.conflict_id } elseif ($item.ticket_id) { $item.ticket_id } else { "item $i" }

  switch ($Kind) {
    'requirements-client' {
      Need $item @('id','verbatim_text','source_point','tz_version','immutable') $id
      if ($item.id -notmatch '^RQ-C-') { Fail $id 'id must start with RQ-C-' }
      if ($item.immutable -ne $true) { Fail $id 'immutable must be true: требование заказчика не редактируется' }
      if (IsBlank $item.source_point) { Fail $id 'source_point is required (ссылка на пункт ТЗ)' }
      if (IsBlank $item.verbatim_text) { Fail $id 'verbatim_text is required (дословная цитата)' }
    }

    'requirements' {
      Need $item @('id','clone_of','normalized_text','type','module_guess','actors','objects','dependencies','source_location','repo_mapping','implementation_status') $id
      if ($item.id -notmatch '^RQ-') { Fail $id 'id must start with RQ-' }
      if ($item.id -match '^RQ-C-') { Fail $id 'RQ-C belongs to requirements-client.json, not here' }
      if (IsBlank $item.clone_of) { Fail $id 'clone_of is required (наш RQ — клон требования заказчика)' }
      elseif ($item.clone_of -notmatch '^RQ-C-') { Fail $id "clone_of '$($item.clone_of)' must reference RQ-C-*" }
      if ($null -eq $item.changed_vs_source) { Fail $id 'changed_vs_source is required (флаг «изменено относительно источника»)' }
      if ($item.changed_vs_source -eq $true -and (IsBlank $item.change_reason)) { Fail $id 'changed_vs_source=true requires change_reason' }
      if ($item.changed_vs_source -eq $false -and (-not (IsBlank $item.change_reason))) { Warn $id 'change_reason set while changed_vs_source=false' }
      $types = 'functional','nonfunctional','constraint','assumption','open_question'
      if ($types -notcontains $item.type) { Fail $id "unknown type '$($item.type)'" }
      if (('functional','nonfunctional' -contains $item.type) -and (IsBlank $item.ears_text)) { Fail $id 'functional/nonfunctional requirement without ears_text (EARS)' }
      if ($item.type -eq 'assumption') { Warn $id 'assumption не становится требованием без подтверждения владельца' }
      CheckRepoMapping $item $id
      if ($null -ne $item.implementation_status -and $implEnum -notcontains $item.implementation_status) { Fail $id "invalid implementation_status '$($item.implementation_status)'" }
    }

    'conflicts' {
      Need $item @('conflict_id','type','req_a','req_b','description','severity','route','resolution_proposal','status') $id
      if ($item.conflict_id -notmatch '^CONF-') { Fail $id 'conflict_id must start with CONF-' }
      $ctypes = 'req-req','req-base-adr','req-project-adr','req-system','doubt-adr'
      if ($ctypes -notcontains $item.type) { Fail $id "unknown conflict type '$($item.type)'" }
      if ('blocker','major','minor' -notcontains $item.severity) { Fail $id "unknown severity '$($item.severity)'" }
      $routes = 'architecture-board','project-architect','product-owner','engineering'
      if ($routes -notcontains $item.route) { Fail $id "unknown route '$($item.route)'" }
      $opts = @($item.resolution_proposal.options)
      if ($opts.Count -eq 0) { Fail $id 'resolution_proposal.options is empty: контур готовит варианты, а не решение' }
      foreach ($o in $opts) {
        if (IsBlank $o.option) { Fail $id 'option.option is required' }
        if (IsBlank $o.impact) { Fail $id "option '$($o.option)': impact is required (влияние)" }
        if (IsBlank $o.cost) { Fail $id "option '$($o.option)': cost is required (цена)" }
        if (IsBlank $o.decides) { Fail $id "option '$($o.option)': decides is required (кто решает)" }
      }
      if (IsBlank $item.resolution_proposal.recommended) { Warn $id 'no recommended option' }
      if (IsBlank $item.resolution_proposal.recommendation_reason) { Warn $id 'no recommendation_reason' }
      if ('open','resolved','withdrawn' -notcontains $item.status) { Fail $id "unknown status '$($item.status)'" }
      if ($item.status -eq 'resolved') {
        if (IsBlank $item.decided_by) { Fail $id 'status=resolved requires decided_by: решение принимает человек, а не контур' }
        if (IsBlank $item.decision) { Fail $id 'status=resolved requires decision' }
      }
      if ($item.status -eq 'open' -and (-not (IsBlank $item.decided_by))) { Warn $id 'status=open carries decided_by' }
      if ($item.status -eq 'withdrawn' -and (IsBlank $item.decision)) { Warn $id 'status=withdrawn without justification' }
    }

    'resolved' {
      Need $item @('id','normalized_text','repo_mapping','implementation_status') $id
      CheckRepoMapping $item $id
      if ($implEnum -notcontains $item.implementation_status) { Fail $id "invalid implementation_status '$($item.implementation_status)'" }
      elseif ($item.implementation_status -eq 'unchecked') { Warn $id 'repo cross-check not performed (unchecked)' }
      elseif ($item.implementation_status -eq 'not-checked') { Warn $id 'not-checked: причина обязательна в repo_mapping' }
    }

    'tickets' {
      Need $item @('ticket_id','spec','epic','title','covers','acceptance_criteria','affected_repos','repo_revisions','context','launch_params','depends_on') $id
      if ($item.ticket_id -notmatch '^TCK-') { Fail $id 'ticket_id must start with TCK-' }
      if ($item.spec -notmatch '^SPEC-') { Fail $id 'spec must reference SPEC-*' }
      if (IsBlank $item.epic) { Fail $id 'epic is required (тикет выведен из эпика)' }
      if (@($item.covers).Count -eq 0) { Fail $id 'covers is empty (тикет ничем не обоснован)' }
      if (@($item.acceptance_criteria).Count -eq 0) { Fail $id 'acceptance_criteria is empty (тикет нечем принять)' }
      foreach ($r in @($item.affected_repos)) {
        if ($repoList -notcontains $r) { Fail $id "unknown affected_repo '$r' (репозитории берутся из csdd.config.yml)" }
      }
      foreach ($r in @($item.affected_repos)) {
        if (IsBlank $item.repo_revisions.$r) { Warn $id "repo_revisions.$r missing (ревизия делает результат воспроизводимым)" }
      }
      if (@($item.context.artifacts).Count -eq 0) { Warn $id 'context.artifacts is empty (агенту нечего читать)' }
      if (IsBlank $item.launch_params.suggested_modules) { Warn $id 'launch_params.suggested_modules missing' }
      foreach ($d in @($item.depends_on)) {
        if ($d -eq $item.ticket_id) { Fail $id 'depends_on references itself (цикл)' }
      }
    }
  }
}

if ($errors -gt 0) { Write-Host "RESULT: FAIL, errors: $errors, warnings: $warns, records: $($data.Count)"; exit 1 }
Write-Host "RESULT: OK, warnings: $warns, records: $($data.Count)"
