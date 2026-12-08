param(
    [string]$ProjectionDir,
    [string]$BuildDir,
    [string]$OutputDir = (Join-Path (Split-Path -Parent $PSScriptRoot) 'dist\winui\CCA-Archive')
)

$ErrorActionPreference = 'Stop'
$buildScratch = & "$PSScriptRoot/../gui/winui/scratch.ps1"
if (!$BuildDir) { $BuildDir = $buildScratch }
if (!$ProjectionDir) { $ProjectionDir = Join-Path $buildScratch "projection" }
& "$PSScriptRoot\..\gui\winui\build.ps1" -ProjectionDir $ProjectionDir -BuildDir $BuildDir -OutputDir $OutputDir
