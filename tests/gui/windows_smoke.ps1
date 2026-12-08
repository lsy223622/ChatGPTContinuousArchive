param([Parameter(Mandatory = $true)][string]$App)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Desktop {
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, int msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hwnd, int x, int y, int width, int height, bool repaint);
    [DllImport("user32.dll")] public static extern int GetDpiForWindow(IntPtr hwnd);
}
"@

function Wait-For([scriptblock]$Probe, [string]$Description) {
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    do {
        $result = & $Probe
        if ($result) { return $result }
        Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Timed out: $Description"
}

function Find-Control([string]$Name, [Windows.Automation.ControlType]$Type) {
    $named = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $Name)
    $typed = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, $Type)
    $condition = [Windows.Automation.AndCondition]::new($named, $typed)
    $root.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
}

function Click-Control([string]$Name) {
    $button = Wait-For {
        $button = Find-Control $Name ([Windows.Automation.ControlType]::Button)
        if ($button -and $button.Current.IsEnabled) { $button }
    } $Name
    $pattern = $button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
    $pattern.Invoke()
}

function Select-Page([string]$Id) {
    $condition = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::AutomationIdProperty, $Id)
    $item = $root.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
    if (!$item -or $item.Current.IsOffscreen) {
        Click-Control '切换导航'
        $item = Wait-For {
            $candidate = $root.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
            if ($candidate -and !$candidate.Current.IsOffscreen) { $candidate }
        } $Id
    }
    $pattern = $item.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern)
    $pattern.Select()
}

function Health {
    try { Invoke-RestMethod "$url/v1/health" -TimeoutSec 1 -ErrorAction Stop } catch {}
}

$buildScratch = & "$PSScriptRoot/../../gui/winui/scratch.ps1"
$appPath = (Resolve-Path -LiteralPath $App).Path
$base = Join-Path $buildScratch ('smoke-' + [Guid]::NewGuid().ToString('N'))
[void](New-Item -ItemType Directory -Force $base)
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
$listener.Start()
$port = $listener.LocalEndpoint.Port
$listener.Stop()
$url = "http://127.0.0.1:$port"
$appProcess = Start-Process -FilePath $appPath -PassThru -Environment @{
    APPDATA = (Join-Path $base 'config')
    CCA_ARCHIVE_ROOT = (Join-Path $base 'archive')
    CCA_GUI_PORT = "$port"
}

try {
    $hwnd = Wait-For {
        $appProcess.Refresh()
        if ($appProcess.HasExited) {
            $diagnostic = Get-Content "$base/config/CCA/winui-startup.log" -Raw -ErrorAction SilentlyContinue
            throw "Desktop app exited: $($appProcess.ExitCode) $diagnostic"
        }
        if ($appProcess.MainWindowTitle -eq 'CCA Archive Server') { $appProcess.MainWindowHandle }
    } 'native top-level window'
    $root = [Windows.Automation.AutomationElement]::FromHandle($hwnd)
    $null = Wait-For { Health } 'auto-started archive host'
    Click-Control '生成配对码'
    $null = Wait-For { Find-Control '已生成配对码' ([Windows.Automation.ControlType]::Text) } 'pairing confirmation'
    Click-Control '停止服务'
    $null = Wait-For { -not (Health) } 'service shutdown'
    Click-Control '启动服务'
    $null = Wait-For { Health } 'service restart'
    Select-Page 'DiagnosticsPage'
    Click-Control '刷新归档计数'
    Select-Page 'OverviewPage'

    $initial = $root.Current.BoundingRectangle
    $size = [Desktop]::GetDpiForWindow($hwnd) / 96
    if (![Desktop]::MoveWindow($hwnd, 50, 50, [int](440*$size), [int](500*$size), $true)) {
        throw 'Could not resize native window.'
    }
    $button = Wait-For { Find-Control '停止服务' ([Windows.Automation.ControlType]::Button) } 'narrow layout'
    if ($button.Current.IsOffscreen) { throw 'Primary service action was clipped in the narrow layout.' }

    foreach ($message in @(0xF020,0xF060)) {
        [void][Desktop]::PostMessage($hwnd, 0x112, $message, 0)
        $null = Wait-For { -not [Desktop]::IsWindowVisible($hwnd) } 'hidden in tray'
        if (!(Health)) { throw 'Hiding the window interrupted the service.' }
        # Exercise the same notification callback the shell uses for keyboard activation.
        [void][Desktop]::PostMessage($hwnd, 0x8001, 0, 0x0401)
        $null = Wait-For { [Desktop]::IsWindowVisible($hwnd) } 'tray restore'
    }
    [void][Desktop]::MoveWindow($hwnd, [int]$initial.X, [int]$initial.Y, [int]$initial.Width, [int]$initial.Height, $true)
    Select-Page 'SettingsPage'
    Click-Control '退出应用'
    $null = Wait-For { $appProcess.HasExited } 'graceful app exit'
    if ($appProcess.ExitCode -ne 0 -or (Health)) { throw 'Graceful exit did not stop the host.' }
    Write-Output "PASS: native window, auto-start, pairing, stop/restart, diagnostics, narrow layout, minimize/close to tray, restore and exit. DPI=$([int]($size*96))."
} finally {
    if (!$appProcess.HasExited) { Stop-Process -Id $appProcess.Id }
}
