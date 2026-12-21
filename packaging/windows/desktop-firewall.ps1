#Requires -RunAsAdministrator
# Explicit Computer Use setup, separate from the standard-user launcher.
[CmdletBinding()]
param([string] $Executable = (Join-Path $env:LOCALAPPDATA 'Unswitch\bin\agent-desktop.exe'))
$ErrorActionPreference = 'Stop'
$item = Get-Item -LiteralPath $Executable
if ($item.Name -ne 'agent-desktop.exe' -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Choose the installed agent-desktop.exe file.'
}
foreach ($direction in @('Inbound','Outbound')) {
    $number = if ($direction -eq 'Inbound') { 1 } else { 2 }
    $name = "Unswitch Desktop Block $number"
    $existing = Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue
    if ($existing) {
        $app = $existing | Get-NetFirewallApplicationFilter
        if ($app.Program -ne $item.FullName) { throw "Existing rule $name belongs to another file." }
        $existing | Set-NetFirewallRule -Action Block -Direction $direction -Profile Any -Enabled True
    } else {
        New-NetFirewallRule -Name $name -DisplayName $name -Program $item.FullName -Direction $direction -Action Block -Profile Any -Enabled True
    }
}
