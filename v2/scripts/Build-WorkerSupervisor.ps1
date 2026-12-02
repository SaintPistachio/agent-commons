#Requires -Version 7
[CmdletBinding()]
param(
  [string]$SourceRoot = (Split-Path -Parent $PSScriptRoot),
  [Parameter(Mandatory)][string]$OutputDirectory
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'automation/Ac-BackupCommon.ps1')
$project = Join-Path $SourceRoot 'worker-supervisor/AgentCommons.WorkerSupervisor.csproj'
$dotnet = (Get-Command dotnet.exe -CommandType Application).Source
$scratchRoot = if ($env:CODEX_TEMP_ROOT) { $env:CODEX_TEMP_ROOT } else { [IO.Path]::GetTempPath() }
Assert-AcNotOneDrive $scratchRoot
Assert-AcNotOneDrive $OutputDirectory
$scratch = Join-Path $scratchRoot ('ac-worker-build-' + [guid]::NewGuid().ToString('N'))
try {
  & $dotnet build $project --configuration Release --artifacts-path $scratch --disable-build-servers | Out-Host
  if ($LASTEXITCODE) { throw "Worker supervisor build failed ($LASTEXITCODE)." }
  $build = Join-Path $scratch 'bin/AgentCommons.WorkerSupervisor/release'
  New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
  foreach ($suffix in @('.exe', '.dll', '.deps.json', '.runtimeconfig.json')) {
    Copy-Item -LiteralPath (Join-Path $build "AgentCommons.WorkerSupervisor$suffix") -Destination $OutputDirectory
  }
  $exe = (Resolve-Path -LiteralPath (Join-Path $OutputDirectory 'AgentCommons.WorkerSupervisor.exe')).Path
  & $exe --version | Out-Host
  if ($LASTEXITCODE) { throw "Worker supervisor self-check failed ($LASTEXITCODE)." }
  $exe
} finally {
  if (Test-Path -LiteralPath $scratch) {
    $resolvedScratch = (Resolve-Path -LiteralPath $scratch).Path
    $resolvedRoot = (Resolve-Path -LiteralPath $scratchRoot).Path.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    if (!$resolvedScratch.StartsWith($resolvedRoot, [StringComparison]::OrdinalIgnoreCase)) { throw "Unsafe scratch cleanup path $resolvedScratch" }
    Remove-Item -LiteralPath $resolvedScratch -Recurse -Force
  }
}
