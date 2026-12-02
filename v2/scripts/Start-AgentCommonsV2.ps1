#Requires -Version 7
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$DataRoot,
  [ValidateRange(1, 65535)][int]$Port = 4727,
  [switch]$ResolveOnly
)
$ErrorActionPreference = 'Stop'
$DataRoot = (Resolve-Path -LiteralPath $DataRoot).Path
$apps = Join-Path $DataRoot 'app'
$current = Join-Path $DataRoot 'current'

function Get-ReleaseTarget([string]$Pointer) {
  $item = Get-Item -LiteralPath $Pointer -Force -ErrorAction SilentlyContinue
  if (-not $item -or $item.LinkType -ne 'Junction') { return }
  $target = [IO.Path]::GetFullPath([string]$item.Target)
  $name = Split-Path $target -Leaf
  if ($name -cnotmatch '^[a-f0-9]{40}(?:[a-f0-9]{24})?$' -or
      (Split-Path $target -Parent) -ne $apps) { return }
  $directory = Get-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue
  if (-not $directory -or -not $directory.PSIsContainer -or $directory.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) { return }
  try {
    $release = Get-Content -LiteralPath (Join-Path $target 'release.json') -Raw | ConvertFrom-Json
    if ($release.commit -ceq $name -and (Test-Path -LiteralPath (Join-Path $target 'v2/src/cli.ts') -PathType Leaf)) { return $target }
  } catch { return }
}

$target = Get-ReleaseTarget $current
if (-not $target) {
  if (Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue) { throw "Invalid release pointer: $current" }
  foreach ($name in 'current.previous', 'current.next') {
    $target = Get-ReleaseTarget (Join-Path $DataRoot $name)
    if ($target) { break }
  }
  if (-not $target) { throw "No recoverable release pointer in $DataRoot" }
  New-Item -ItemType Junction -Path $current -Target $target | Out-Null
}
if ($ResolveOnly) { $target; return }
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$log = Join-Path $DataRoot 'logs/service.log'
& $node --disable-warning=ExperimentalWarning (Join-Path $target 'v2/src/cli.ts') serve --home $DataRoot --port $Port *>> $log
exit $LASTEXITCODE
