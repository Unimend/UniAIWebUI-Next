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

# Small, self-contained readers for Git metadata in the project sandbox.
# Only named files from verified unsigned-data archives. No package scripts.
$Reader=Join-Path $Destination 'reader'
[void][IO.Directory]::CreateDirectory($Reader)
function Get-ReaderInput([string]$Library,[string]$Version,[string]$Hash,[string[]]$Files) {
    $Archive="$Destination\$Library.tgz"
    Invoke-WebRequest -Uri "https://registry.npmjs.org/$Library/-/$Library-$Version.tgz" -OutFile $Archive -MaximumRetryCount 2 -TimeoutSec 90
    if ((Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash -ne $Hash) { throw "Package checksum mismatch for $Library" }
    & "$env:SystemRoot\System32\tar.exe" -xzf $Archive --strip-components 1 -C $Reader @Files
    if ($LASTEXITCODE) { throw "Could not extract $Library reader" }
}
Get-ReaderInput 'isomorphic-git' '1.47.2' 'a87805a8cd6400dc1462b631a90dba5ea6bad2495d410a06136cddf651bb355d' @('package/index.umd.min.js','package/LICENSE.md','package/index.umd.min.js.LICENSE.txt')
Get-ReaderInput 'diff' '10.0.1' 'e595ec689472c6c04288de20f57be56dec9ac49c6e6d9026a519123746d24eae' @('package/dist/diff.min.js','package/LICENSE')
Move-Item "$Reader\index.umd.min.js" "$Reader\git.cjs"
Move-Item "$Reader\LICENSE.md" "$Reader\isomorphic-git-LICENSE.md"
Move-Item "$Reader\dist\diff.min.js" "$Reader\diff.cjs"
Move-Item "$Reader\LICENSE" "$Reader\diff-LICENSE.txt"
