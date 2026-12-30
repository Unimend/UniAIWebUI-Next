param([Parameter(Mandatory=$true)][string]$Sdk)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (-not $IsWindows -or ![Environment]::Is64BitProcess) { throw 'Use x64 PowerShell 7 on Windows.' }
Set-Location (Split-Path -Parent $PSScriptRoot)
$Sdk = (Resolve-Path -LiteralPath $Sdk).Path
$NodeDir = "$Sdk\node\node-v24.24.0-win-x64"
$Compiler = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$Work = Join-Path ([IO.Path]::GetTempPath()) ("uniai-build-" + [guid]::NewGuid())
$Name = 'UniAI-Windows-x64'
$Payload = "$Work\$Name"
$Runtime = "$Payload\UniAI-Runtime"
$Log = Join-Path ([IO.Path]::GetTempPath()) 'uniai-check.txt'
$Output = Join-Path $PWD 'dist'
$Zip = "$Output\$Name.zip"

& "$NodeDir\node.exe" windows/pack.js $Payload
if ($LASTEXITCODE) { throw 'Could not assemble payload.' }
[void][IO.Directory]::CreateDirectory($Runtime)
Copy-Item "$NodeDir\node.exe" $Runtime
Copy-Item "$NodeDir\LICENSE" "$Runtime\Node-LICENSE.txt"
Copy-Item "$Sdk\webview2\lib\net462\Microsoft.Web.WebView2.Core.dll" $Runtime
Copy-Item "$Sdk\webview2\lib\net462\Microsoft.Web.WebView2.WinForms.dll" $Runtime
Copy-Item "$Sdk\webview2\runtimes\win-x64\native\WebView2Loader.dll" $Runtime
Copy-Item "$Sdk\webview2\LICENSE.txt" "$Runtime\WebView2-LICENSE.txt"
Copy-Item "$Sdk\webview2\NOTICE.txt" "$Runtime\WebView2-NOTICE.txt"
& "$PSScriptRoot\engine.ps1" -Runtime $Runtime -NodeDir $NodeDir -Sdk $Sdk
Copy-Item "windows\UniAI.exe.config" $Payload
& $Compiler /nologo /target:exe /r:System.Drawing.dll "/out:$Work\IconMaker.exe" windows\IconMaker.cs
if ($LASTEXITCODE) { throw 'Icon compiler failed' }
& "$Work\IconMaker.exe" "$Work\UniAI.ico"
if ($LASTEXITCODE) { throw 'Failed to create desktop icon.' }
$CompileArgs = @('/nologo','/target:winexe','/platform:x64','/optimize+','/codepage:65001',
    '/r:System.dll','/r:System.Core.dll','/r:System.Drawing.dll','/r:System.Windows.Forms.dll',
    "/r:$Runtime\Microsoft.Web.WebView2.Core.dll","/r:$Runtime\Microsoft.Web.WebView2.WinForms.dll",
    "/out:$Payload\UniAI.exe","/win32icon:$Work\UniAI.ico",'/win32manifest:windows\app.manifest','windows\UniAI.cs')
& $Compiler @CompileArgs
if ($LASTEXITCODE) { throw 'Desktop compilation failed' }
if ((Get-Item "$Payload\UniAI.exe").VersionInfo.ProductVersion -ne '0.4.0-win-preview.2') { throw 'Unexpected desktop version' }
Write-Host 'PASS compiled desktop for x64'
[void][IO.Directory]::CreateDirectory($Output)
if (Test-Path $Zip) { throw 'Move the previous dist archive out of the way first.' }
[IO.Compression.ZipFile]::CreateFromDirectory($Payload,$Zip,[IO.Compression.CompressionLevel]::Optimal,$true)
$Hash = (Get-FileHash -LiteralPath $Zip -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText("$Zip.sha256", "$Hash  $Name.zip" + [char]10, [Text.UTF8Encoding]::new($false))
Write-Host "Zip SHA256 $Hash"
# Distribute a separate, dependency-free example, never a user workspace.
$Demo="$Work\UniAI-Today"
$DemoZip="$Output\UniAI-Today.zip"
[void][IO.Directory]::CreateDirectory($Demo)
foreach ($NameInDemo in @('index.html','today.js','today.css','today.test.js','package.json','build.js')){
    Copy-Item "examples\today\$NameInDemo" $Demo
}
[IO.Compression.ZipFile]::CreateFromDirectory($Demo,$DemoZip,[IO.Compression.CompressionLevel]::Optimal,$true)
$ExampleHash=(Get-FileHash -LiteralPath $DemoZip -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText("$DemoZip.sha256", "$ExampleHash  UniAI-Today.zip" + [char]10, [Text.UTF8Encoding]::new($false))
$Unpack = "$Work\独立 窗口"
[IO.Compression.ZipFile]::ExtractToDirectory($Zip,$Unpack)
$Extracted = "$Unpack\$Name"
if ($env:GITHUB_ACTIONS -eq 'true') {
    $TestSample = Join-Path $env:RUNNER_TEMP ("sample-" + [guid]::NewGuid())
    [IO.Compression.ZipFile]::ExtractToDirectory($DemoZip,$TestSample)
    & "$Extracted\UniAI-Runtime\node.exe" windows/engine-check.js $Extracted "$TestSample\UniAI-Today"
    if ($LASTEXITCODE) { throw 'Project execution checks failed' }
    & "$Extracted\UniAI-Runtime\node.exe" windows/smoke.js $Extracted
    if ($LASTEXITCODE) { throw 'Runtime or persistence checks failed' }
    $Desktop = Start-Process -FilePath "$Extracted\UniAI.exe" -ArgumentList '--smoke' -WorkingDirectory $Unpack -PassThru
    $Done = $Desktop.WaitForExit(110000)
    if (Test-Path $Log) { Get-Content -LiteralPath $Log }
    if (!$Done -or $Desktop.ExitCode -ne 0 -or !(Test-Path $Log) -or
        !(Select-String -LiteralPath $Log -Pattern '^PASS packaged UI ran npm test' -Quiet)) {
        throw "Standalone window did not pass, exit $($Desktop.ExitCode)"
    }
    Write-Host 'PASS desktop application and exit'
}
