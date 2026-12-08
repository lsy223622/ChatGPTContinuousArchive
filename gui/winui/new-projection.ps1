param(
    [Parameter(Mandatory = $true)][string]$WebViewMetadata,
    [string]$OutputDir,
    [string]$WindowsSdkVersion = '10.0.26100.0'
)

$ErrorActionPreference = 'Stop'
$buildScratch = & "$PSScriptRoot/scratch.ps1"
if (!$OutputDir) { $OutputDir = Join-Path $buildScratch "projection" }
$windowsKits = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
$sdk = Join-Path $windowsKits 'Windows Kits\10'
$compiler = "$sdk\bin\$WindowsSdkVersion\x64\cppwinrt.exe"
$platform = "$sdk\UnionMetadata\$WindowsSdkVersion\Windows.winmd"

if (!(Test-Path $compiler) -or !(Test-Path $platform)) {
    throw "Install Windows SDK $WindowsSdkVersion with the C++ tools."
}
$runtime = Get-AppxPackage Microsoft.WindowsAppRuntime.2 |
    Where-Object { $_.Architecture -eq 'X64' -and $_.Version -ge [version]'2.6.5.0' } |
    Sort-Object Version -Descending | Select-Object -First 1
if (!$runtime) { throw 'Install the x64 Windows App Runtime 2.6.5 or newer.' }

$inputs = @($platform, (Resolve-Path -LiteralPath $WebViewMetadata).Path)
$inputs += Get-ChildItem $runtime.InstallLocation -File -Filter '*.winmd' |
    Select-Object -ExpandProperty FullName
& $compiler -input @inputs -output $OutputDir
if ($LASTEXITCODE) { throw "C++/WinRT generation failed ($LASTEXITCODE)." }
