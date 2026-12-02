#Requires -Version 7
<#
.SYNOPSIS
Installs the committed v2 source as a release and points <DataRoot>\current at it.

.DESCRIPTION
Copies v2/ at the checkout's HEAD into <DataRoot>\app\<commit>, with a copy of node_modules,
then swaps the `current` junction. Apps and the logon task use `current`, so an
upgrade needs no configuration changes. An existing database is backed up before
the junction changes, even with -NoRestart. The task is restarted unless -NoRestart is given.
Reproducibility (goal g2): the Node version must satisfy package.json engines; each release gets a release.json
(commit, v2 tree hash, Node path and version, package-lock and node_modules lock hashes) that /health reports; and
the launcher can recover `current` from the retained previous junction after an interrupted swap.
DataRoot defaults to the folder beside the main checkout named <checkout>-data
Use a private data directory on a local fixed drive.
#>
[CmdletBinding(SupportsShouldProcess)]
param(
  [string]$SourceRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
  [string]$DataRoot,
  [switch]$StageOnly,
  [ValidatePattern('^[a-f0-9]{40}(?:[a-f0-9]{24})?$')][string]$ExpectedCurrent,
  [switch]$NoRestart,
  [ValidateRange(1, 65535)][int]$Port = 4727,
  [string]$TaskName = 'AgentCommonsV2'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'automation\Ac-BackupCommon.ps1')
$SourceRoot = (Resolve-Path -LiteralPath $SourceRoot).Path
if (-not $DataRoot) { $DataRoot = "$(Get-AcCheckout (Join-Path $SourceRoot 'v2'))-data" }
$home2 = Resolve-AcDataRoot $PSScriptRoot $DataRoot
Assert-AcLocalDataPath $home2
if ([IO.Directory]::Exists($home2)) { Assert-AcPrivateDirectory $home2 }
$commit = (git -C $SourceRoot rev-parse HEAD).Trim()
if (git -C $SourceRoot status --porcelain -- v2) { throw 'v2/ has uncommitted changes; commit them first.' }
$app = Join-Path $home2 "app\$commit"
$current = Join-Path $home2 'current'
$next = Join-Path $home2 'current.next'
$previous = Join-Path $home2 'current.previous'
$evidenceScript = Join-Path $PSScriptRoot 'release-evidence.ts'

# PKG3: the Node that runs the service must satisfy package.json engines (>=24.18.0 <25).
$node = (Get-Command node.exe).Source
$nodeVersion = (& $node --version).Trim().TrimStart('v')
$engines = (Get-Content -Raw (Join-Path $SourceRoot 'package.json') | ConvertFrom-Json).engines.node
$v = [version]$nodeVersion
if ($engines -match '>=\s*(\d+\.\d+\.\d+)' -and $v -lt [version]$Matches[1]) { throw "Node $nodeVersion at $node is older than package.json engines ($engines)" }
if ($engines -match '<\s*(\d+)' -and $v.Major -ge [int]$Matches[1]) { throw "Node $nodeVersion at $node is newer than package.json engines ($engines)" }

if (-not (Test-Path (Join-Path $app 'v2\src\cli.ts'))) {
  if ($PSCmdlet.ShouldProcess($app, 'Install release')) {
    if (-not [IO.Directory]::Exists($home2)) { Set-AcPrivateDirectory $home2 -Create }
    $modules = Join-Path $SourceRoot 'node_modules'
    if (-not (Test-Path -LiteralPath $modules -PathType Container)) {
      if (-not (Test-Path -LiteralPath (Join-Path $SourceRoot 'package-lock.json') -PathType Leaf)) {
        throw 'node_modules is missing and there is no package-lock.json for npm ci'
      }
      $npm = (Get-Command npm.cmd -CommandType Application).Source
      Push-Location -LiteralPath $SourceRoot
      try {
        & $npm ci
        if ($LASTEXITCODE) { throw "npm ci failed ($LASTEXITCODE)" }
      } finally { Pop-Location }
    }
    $staging = "$app.staging-$([guid]::NewGuid().ToString('N'))"
    New-Item -ItemType Directory -Force $staging | Out-Null
    $tar = "$staging.tar"
    git -C $SourceRoot archive --format=tar -o $tar HEAD v2
    if ($LASTEXITCODE) { throw "git archive failed ($LASTEXITCODE)" }
    # Windows' own tar: Git's GNU tar (first on PATH under Git Bash) reads 'D:\...' as a remote host.
    $tarExe = if ($IsWindows) { Join-Path $env:SystemRoot 'System32\tar.exe' } else { 'tar' }
    & $tarExe -xf $tar -C $staging
    if ($LASTEXITCODE) { throw "release extraction failed ($LASTEXITCODE)" }
    Remove-Item $tar
    robocopy (Join-Path $SourceRoot 'node_modules') (Join-Path $staging 'node_modules') /E /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "node_modules copy failed (robocopy $LASTEXITCODE)" }
    if (-not (Test-Path (Join-Path $staging 'v2\src\cli.ts'))) { throw "release at $staging is incomplete" }
    # PKG1/PKG2: what this release is and which dependencies it carries.
    $sha = { param($file) if (Test-Path -LiteralPath $file) { (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() } else { $null } }
    $lockHash = & $sha (Join-Path $SourceRoot 'package-lock.json')
    $modulesHash = & $sha (Join-Path $staging 'node_modules\.package-lock.json')
    $workerSupervisor = $null
    if ($IsWindows) {
      $stagedV2 = Join-Path $staging 'v2'
      $output = Join-Path $stagedV2 'worker-supervisor'
      $supervisor = & (Join-Path $stagedV2 'scripts/Build-WorkerSupervisor.ps1') -SourceRoot $stagedV2 -OutputDirectory $output
      $workerSupervisor = [ordered]@{
        executable_sha256 = & $sha $supervisor
        assembly_sha256 = & $sha (Join-Path $output 'AgentCommons.WorkerSupervisor.dll')
      }
      if (!$workerSupervisor.executable_sha256 -or !$workerSupervisor.assembly_sha256) {
        throw 'The staged worker supervisor is incomplete.'
      }
    }
    if (-not $modulesHash) { Write-Warning 'node_modules has no .package-lock.json; its dependency versions are unrecorded' }
    $evidenceJson = & $node --disable-warning=ExperimentalWarning $evidenceScript $SourceRoot $commit $staging $home2
    if ($LASTEXITCODE) { throw "Staged release evidence failed ($LASTEXITCODE)." }
    $evidence = $evidenceJson | ConvertFrom-Json
    [ordered]@{
      commit = $commit; v2_tree = $evidence.source.tree; installed_at = (Get-Date).ToUniversalTime().ToString('o')
      node = [ordered]@{ path = $node; version = $nodeVersion; engines = $engines }
      package_lock_sha256 = $lockHash; node_modules_lock_sha256 = $modulesHash
      worker_supervisor = $workerSupervisor
      source = $evidence.source
      helpers = $evidence.helpers
    } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $staging 'release.json') -Encoding utf8NoBOM
    Rename-Item $staging (Split-Path $app -Leaf)
  }
}

if (-not $WhatIfPreference) {
  $manifest = Get-Content -LiteralPath (Join-Path $app 'release.json') -Raw | ConvertFrom-Json
  $evidenceJson = & $node --disable-warning=ExperimentalWarning $evidenceScript $SourceRoot $commit $app $home2
  if ($LASTEXITCODE) { throw "Release verification failed ($LASTEXITCODE)." }
  $evidence = $evidenceJson | ConvertFrom-Json
  if ($manifest.commit -cne $commit -or $manifest.v2_tree -cne $evidence.source.tree -or
      $manifest.source.sha256 -cne $evidence.source.sha256 -or $manifest.source.file_count -ne $evidence.source.file_count) {
    throw "Release manifest does not match the committed source for $commit."
  }
  if (($manifest.helpers | ConvertTo-Json -Depth 4 -Compress) -cne ($evidence.helpers | ConvertTo-Json -Depth 4 -Compress)) {
    throw "Maintained helper identities changed since $commit was staged."
  }
  if ($manifest.node_modules_lock_sha256) {
    $lock = Get-FileHash -LiteralPath (Join-Path $app 'node_modules\.package-lock.json') -Algorithm SHA256
    if ($lock.Hash.ToLowerInvariant() -cne $manifest.node_modules_lock_sha256) { throw 'Installed dependency lock verification failed.' }
  }
  if ($manifest.worker_supervisor) {
    $workerRoot = Join-Path $app 'v2\worker-supervisor'
    $exe = Get-FileHash -LiteralPath (Join-Path $workerRoot 'AgentCommons.WorkerSupervisor.exe') -Algorithm SHA256
    $dll = Get-FileHash -LiteralPath (Join-Path $workerRoot 'AgentCommons.WorkerSupervisor.dll') -Algorithm SHA256
    if ($exe.Hash.ToLowerInvariant() -cne $manifest.worker_supervisor.executable_sha256 -or
        $dll.Hash.ToLowerInvariant() -cne $manifest.worker_supervisor.assembly_sha256) { throw 'Installed worker supervisor verification failed.' }
  }
}
if ($StageOnly) { "Staged: $app"; return }

if ($PSCmdlet.ShouldProcess($current, "Point at $commit")) {
  $cli = Join-Path $app 'v2\src\cli.ts'
  if (Test-Path -LiteralPath (Join-Path $home2 'commons.sqlite')) {
    # The backup command opens SQLite read-only without applying this release's migrations.
    & $node --disable-warning=ExperimentalWarning $cli backup --home $home2 --keep 10
    if ($LASTEXITCODE) { throw "Backup failed ($LASTEXITCODE); release pointer was not changed." }
  }
  if ($ExpectedCurrent) {
    $active = Get-Content -LiteralPath (Join-Path $current 'release.json') -Raw | ConvertFrom-Json
    if ($active.commit -cne $ExpectedCurrent) { throw "Current release changed. Expected $ExpectedCurrent, got $($active.commit)." }
  }
  # The stable task can recover the previous release if the process stops between the two renames.
  $pending = Get-Item -LiteralPath $next -Force -ErrorAction SilentlyContinue
  if ($pending) {
    if ($pending.LinkType -ne 'Junction') { throw "$next exists and is not a junction" }
    [IO.Directory]::Delete($next)
  }
  $item = Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue
  if ($item -and $item.LinkType -ne 'Junction') { throw "$current exists and is not a junction" }
  New-Item -ItemType Junction -Path $next -Target $app | Out-Null
  if ($item) {
    $prior = Get-Item -LiteralPath $previous -Force -ErrorAction SilentlyContinue
    if ($prior) {
      if ($prior.LinkType -ne 'Junction') { throw "$previous exists and is not a junction" }
      [IO.Directory]::Delete($previous)
    }
    Rename-Item -LiteralPath $current -NewName 'current.previous'
  }
  try { Rename-Item -LiteralPath $next -NewName 'current' }
  catch {
    if ($item -and -not (Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue)) {
      Rename-Item -LiteralPath $previous -NewName 'current'
    }
    throw
  }
  "current -> $commit"
}

if ($NoRestart -or $WhatIfPreference) { return }
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) { "Task $TaskName is not registered; run Register-AgentCommonsV2.ps1."; return }
if ($PSCmdlet.ShouldProcess($TaskName, 'Restart service')) {
  $cli = Join-Path $app 'v2\src\cli.ts'
  # Ask the service to stop gracefully (it closes the database and records running jobs), then wait up to 5 s.
  $runtime = Join-Path $home2 'runtime.json'
  $servicePid = if (Test-Path $runtime) { (Get-Content $runtime -Raw | ConvertFrom-Json).pid } else { $null }
  & $node --disable-warning=ExperimentalWarning $cli stop --home $home2
  if ($servicePid) { foreach ($i in 1..10) { if (-not (Get-Process -Id $servicePid -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Milliseconds 500 } }
  # Only then end the task, and force-stop a service that did not exit (an older release has no graceful stop).
  Stop-ScheduledTask -TaskName $TaskName
  if ($servicePid) { Get-Process -Id $servicePid -ErrorAction SilentlyContinue | Where-Object ProcessName -eq 'node' | Stop-Process -Force }
  Start-Sleep 1
  & $node --disable-warning=ExperimentalWarning $cli rotate-log --home $home2
  Start-ScheduledTask -TaskName $TaskName
  foreach ($i in 1..20) {
    try { $health = Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 2 } catch { $health = $null }
    if ($health.service -ceq 'agent-commons-v2' -and $health.status -ceq 'ready' -and $health.release.commit -ceq $commit) {
      "Restarted: ready ($commit)"
      return
    }
    Start-Sleep 1
  }
  throw "Release $commit did not report ready after restart. The prior release is retained under current.previous."
}
