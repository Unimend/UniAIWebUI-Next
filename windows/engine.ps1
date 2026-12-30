param([Parameter(Mandatory=$true)][string]$Runtime,[Parameter(Mandatory=$true)][string]$NodeDir,[string]$Sdk)
Copy-Item "$Sdk\reader" "$Runtime\reader" -Recurse
$ErrorActionPreference='Stop'
$Compiler = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
& $Compiler /nologo /target:exe /platform:x64 /codepage:65001 /optimize+ /r:System.dll /r:System.Core.dll "/out:$Runtime\ProjectHost.exe" windows\ProjectHost.cs
if ($LASTEXITCODE) { throw "Windows project helper compilation failed" }
# npm comes from the very same verified Windows Node archive as node.exe.
# Keep its bundled dependencies, license files and notices together.
Copy-Item "$NodeDir\node_modules\npm" "$Runtime\npm" -Recurse
