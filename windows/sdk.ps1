# Restore only exact, verified upstream Windows build inputs. Never invoke a vendor installer.
param([Parameter(Mandatory=$true)][string]$Destination)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (-not $IsWindows -or ![Environment]::Is64BitProcess) { throw 'Use x64 PowerShell 7 on Windows.' }
function Expand-PinnedPackage([string]$Url,[string]$Hash,[string]$Folder) {
    $Zip = "$Folder.zip"
    if (-not (Test-Path -LiteralPath $Zip)) {
        Invoke-WebRequest -Uri $Url -OutFile $Zip -MaximumRetryCount 2 -TimeoutSec 240
    }
    if ((Get-FileHash -LiteralPath $Zip -Algorithm SHA256).Hash -ne $Hash) { throw "Package checksum mismatch for $Url" }
    if (Test-Path -LiteralPath $Folder) { throw "Use an empty build directory. Already present: $Folder" }
    [IO.Compression.ZipFile]::ExtractToDirectory($Zip, $Folder)
}
New-Item -ItemType Directory -Path $Destination -Force | Out-Null
Expand-PinnedPackage 'https://nodejs.org/dist/v24.24.0/node-v24.24.0-win-x64.zip' '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc' (Join-Path $Destination 'node')
Expand-PinnedPackage 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.4443.33/microsoft.web.webview2.1.0.4443.33.nupkg' 'a570cb0767db31c525040c4f889aa32cedbd71ff92d5fc2e0e98b85f9530d44b' (Join-Path $Destination 'webview2')
& "$Destination\node\node-v24.24.0-win-x64\node.exe" --version
if ($LASTEXITCODE) { throw 'Could not start verified Node.js' }
