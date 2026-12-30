param([Parameter(Mandatory=$true)][string]$Sdk)
$ErrorActionPreference='Stop'
if($env:GITHUB_ACTIONS -ne 'true'){throw "Requires a clean runner"}
Set-Location (Split-Path -Parent $PSScriptRoot)
$NodeDir="$Sdk\node\node-v24.24.0-win-x64"
$Payload=Join-Path $env:RUNNER_TEMP "引擎 检查"
$Runtime=Join-Path $Payload 'UniAI-Runtime'
& "$NodeDir\node.exe" windows/pack.js $Payload
if($LASTEXITCODE){throw "Missing application payload"}
[void][IO.Directory]::CreateDirectory($Runtime)
Copy-Item "$NodeDir\node.exe" $Runtime
& "$PSScriptRoot\engine.ps1" -Runtime $Runtime -NodeDir $NodeDir -Sdk $Sdk
& "$Runtime\node.exe" windows/engine-check.js $Payload
if($LASTEXITCODE){throw "Windows sandbox check failed."}
