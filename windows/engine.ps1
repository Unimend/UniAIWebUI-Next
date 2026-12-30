param([Parameter(Mandatory=$true)][string]$Runtime,[Parameter(Mandatory=$true)][string]$NodeDir,[Parameter(Mandatory=$true)][string]$Sdk)
$ErrorActionPreference='Stop'
Copy-Item "$Sdk\reader" "$Runtime\reader" -Recurse
$Compiler = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
& $Compiler /nologo /target:exe /platform:x64 /codepage:65001 /optimize+ /r:System.dll /r:System.Core.dll "/out:$Runtime\ProjectHost.exe" windows\ProjectHost.cs
if ($LASTEXITCODE) { throw "Windows project helper compilation failed" }
# npm comes from the very same verified Windows Node archive as node.exe.
# Keep its bundled dependencies, license files and notices together.
Copy-Item "$NodeDir\node_modules\npm" "$Runtime\npm" -Recurse

$CompileArgs = @('/nologo','/target:winexe','/platform:x64','/optimize+','/codepage:65001',
    '/r:System.dll','/r:System.Core.dll','/r:System.Drawing.dll','/r:System.Windows.Forms.dll','/r:System.Web.Extensions.dll',
    "/r:$Runtime\Microsoft.Web.WebView2.Core.dll","/r:$Runtime\Microsoft.Web.WebView2.WinForms.dll",
    "/out:$Runtime\PageView.exe",'/win32manifest:windows\app.manifest','/resource:windows\metrics.js,metrics.js','windows\PageView.cs')
& $Compiler @CompileArgs
if ($LASTEXITCODE) { throw 'Preview compiler failed' }
