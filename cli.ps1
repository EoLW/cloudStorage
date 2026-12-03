$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $scriptDir
& bun run apps/server/src/cli.ts @args
exit $LASTEXITCODE
