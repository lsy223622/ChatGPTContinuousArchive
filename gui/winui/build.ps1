param(
    [Parameter(Mandatory = $true)][string]$ProjectionDir,
    [string]$BuildDir,
    [string]$OutputDir
)

$ErrorActionPreference = 'Stop'
$buildScratch = & "$PSScriptRoot/scratch.ps1"
if (!$BuildDir) { $BuildDir = $buildScratch }
if (!$OutputDir) { $OutputDir = Join-Path $BuildDir "CCA-Archive" }
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$ProjectionDir = (Resolve-Path -LiteralPath $ProjectionDir).Path
if (!(Test-Path -LiteralPath "$ProjectionDir\winrt\Microsoft.UI.Xaml.Controls.h")) {
    throw 'ProjectionDir must contain the Windows App SDK 2.6.5 C++/WinRT headers.'
}

$vswhere = Join-Path ([Environment]::GetEnvironmentVariable('ProgramFiles(x86)')) 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (!$vs) { throw 'Visual Studio with the x64 C++ desktop workload is required.' }
& "$vs\Common7\Tools\Launch-VsDevShell.ps1" -Arch amd64 -HostArch amd64 -SkipAutomaticLocation

[void](New-Item -ItemType Directory -Force -Path $BuildDir, $OutputDir)
$BuildDir = (Resolve-Path -LiteralPath $BuildDir).Path
$OutputDir = (Resolve-Path -LiteralPath $OutputDir).Path
$oldTemp = $env:TEMP
$oldTmp = $env:TMP
$oldPyInstallerConfig = $env:PYINSTALLER_CONFIG_DIR
Push-Location $PSScriptRoot
try {
    $env:TEMP = $BuildDir
    $env:TMP = $BuildDir
    & rc.exe /nologo "/fo$BuildDir\app.res" app.rc
    if ($LASTEXITCODE) { throw "Resource compiler failed ($LASTEXITCODE)." }

    $compilerArgs = @(
        '/nologo', '/std:c++20', '/utf-8', '/EHsc', '/O2', '/MD', '/DUNICODE', '/D_UNICODE',
        '/DWINRT_NO_SOURCE_LOCATION', "/I$ProjectionDir", 'main.cpp', "$BuildDir\app.res", "/Fo$BuildDir\main.obj", "/Fe$OutputDir\CCA-Archive.exe",
        '/link', '/SUBSYSTEM:WINDOWS', '/MANIFEST:EMBED', "/MANIFESTINPUT:$PSScriptRoot\window.manifest",
        'windowsapp.lib', 'onecore.lib', 'comctl32.lib', 'shell32.lib', 'user32.lib', 'ole32.lib'
    )
    & cl.exe @compilerArgs
    if ($LASTEXITCODE) { throw "C++/WinRT build failed ($LASTEXITCODE)." }

    $env:PYINSTALLER_CONFIG_DIR = "$BuildDir\pyinstaller-cache"
    $hostArgs = @(
        '--noconfirm', '--noupx', '--onedir', '--console', '--name', 'cca-host',
        '--paths', "$repo\services\archive\src", '--hidden-import', 'cca.multi_account',
        '--add-data', "$repo\services\archive\src\cca\web;cca\web",
        '--distpath', "$BuildDir\host-dist", '--workpath', "$BuildDir\pyinstaller",
        '--specpath', $BuildDir, 'host.py'
    )
    & python -m PyInstaller @hostArgs
    if ($LASTEXITCODE) { throw "Archive host build failed ($LASTEXITCODE)." }

    $serviceDir = "$OutputDir\service"
    $stagingDir = "$OutputDir\service.new"
    if (Test-Path -LiteralPath $stagingDir) {
        Remove-Item -LiteralPath $stagingDir -Recurse -Force
    }
    [void](New-Item -ItemType Directory -Force -Path $stagingDir)
    Copy-Item -Path "$BuildDir\host-dist\cca-host\*" -Destination $stagingDir -Recurse -Force
    if (Test-Path -LiteralPath $serviceDir) {
        Remove-Item -LiteralPath $serviceDir -Recurse -Force
    }
    Rename-Item -LiteralPath $stagingDir -NewName 'service'
    Write-Output "Built: $OutputDir\CCA-Archive.exe"
} finally {
    $env:TEMP = $oldTemp
    $env:TMP = $oldTmp
    $env:PYINSTALLER_CONFIG_DIR = $oldPyInstallerConfig
    Pop-Location
}
