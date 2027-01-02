# Creates %LOCALAPPDATA%\Unswitch\bin\unswitch.ico, compiles Launcher.cs -> Unswitch.exe locally
# (zero SmartScreen prompt), and creates Start Menu + optional Desktop shortcuts.
[CmdletBinding()]
param(
    [switch] $NoDesktopShortcut,
    [string] $AssetRoot
)

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = if ($AssetRoot) { (Resolve-Path $AssetRoot).Path } else { (Resolve-Path (Join-Path $scriptDir '..\..')).Path }
$winDir = Join-Path $repoRoot 'packaging\windows'
if (-not (Test-Path $winDir)) { $winDir = $scriptDir }
$appData = Join-Path $env:LOCALAPPDATA 'Unswitch'
$binDir = Join-Path $appData 'bin'
New-Item -ItemType Directory -Path $binDir -Force | Out-Null

$icoOut = Join-Path $binDir 'unswitch.ico'
$logoPng = Join-Path $repoRoot 'public\logo-symbol.png'
$icoScript = Join-Path $repoRoot 'cli\ico.mjs'

# Generate multi-resolution unswitch.ico from public/logo-symbol.png
if ((Test-Path $logoPng) -and (Test-Path $icoScript) -and (Get-Command node -ErrorAction SilentlyContinue)) {
    & node --input-type=module -e "import { pathToFileURL } from 'node:url'; const { generateIcoFile } = await import(pathToFileURL(process.argv[1]).href); await generateIcoFile(process.argv[2], process.argv[3]);" $icoScript $logoPng $icoOut
} elseif (Test-Path $logoPng) {
    # Fallback pure .NET PNG-in-ICO writer (Windows Vista+)
    $png = [System.IO.File]::ReadAllBytes($logoPng)
    $ms = New-Object System.IO.MemoryStream
    $bw = New-Object System.IO.BinaryWriter($ms)
    $bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]1)
    $bw.Write([byte]0); $bw.Write([byte]0); $bw.Write([byte]0); $bw.Write([byte]0)
    $bw.Write([uint16]1); $bw.Write([uint16]32)
    $bw.Write([uint32]$png.Length); $bw.Write([uint32]22)
    $bw.Write($png)
    [System.IO.File]::WriteAllBytes($icoOut, $ms.ToArray())
    $bw.Dispose(); $ms.Dispose()
}

# Copy CLI wrappers & shared verification helpers into %LOCALAPPDATA%\Unswitch\bin
Copy-Item -Path (Join-Path $winDir 'common.ps1') -Destination (Join-Path $binDir 'common.ps1') -Force
Copy-Item -Path (Join-Path $winDir 'unswitch.ps1') -Destination (Join-Path $binDir 'unswitch.ps1') -Force
Copy-Item -Path (Join-Path $winDir 'unswitch.cmd') -Destination (Join-Path $binDir 'unswitch.cmd') -Force

# The command that people type has a folder of its own. In bin, Command Prompt would start Unswitch.exe instead, and
# PowerShell would pick unswitch.ps1, which Windows refuses to run unless scripts were allowed.
$cliDir = Join-Path $appData 'cli'
New-Item -ItemType Directory -Path $cliDir -Force | Out-Null
Set-Content -LiteralPath (Join-Path $cliDir 'unswitch.cmd') -Value '@"%~dp0..\bin\unswitch.cmd" %*' -Encoding ASCII

function Add-CommandFolder([string] $Path) {
    $parts = @($Path -split ';' | Where-Object { $_ })
    $kept = @($parts | Where-Object { @($binDir, $cliDir) -notcontains $_.TrimEnd('\') })
    if ($parts.Count -eq $kept.Count + 1 -and $parts -contains $cliDir) { return $Path }
    return ($kept + $cliDir) -join ';'
}
$userPath = [string][Environment]::GetEnvironmentVariable('Path', 'User')
$newPath = Add-CommandFolder $userPath
if ($newPath -cne $userPath) { [Environment]::SetEnvironmentVariable('Path', $newPath, 'User') }
# Also for the window that runs the setup.
$env:Path = Add-CommandFolder $env:Path

# Compile Launcher.cs + launcher/*.cs locally with built-in .NET Framework csc.exe
$exePath = Join-Path $binDir 'Unswitch.exe'
$launcherCs = Join-Path $winDir 'Launcher.cs'
$launcherPartsDir = Join-Path $winDir 'launcher'
$launcherSources = @()
if (Test-Path $launcherCs) { $launcherSources += $launcherCs }
if (Test-Path $launcherPartsDir) {
    $launcherSources += (Get-ChildItem -Path $launcherPartsDir -Filter '*.cs' | Sort-Object Name | ForEach-Object { $_.FullName })
}
$cscCandidates = @(
    (Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
) | Where-Object { Test-Path $_ }

$targetTarget = $exePath
if ($cscCandidates.Count -gt 0 -and $launcherSources.Count -gt 0) {
    $csc = $cscCandidates[0]
    $cscDir = Split-Path -Parent $csc
    $cscArgs = @(
        "/nologo", "/optimize+", "/target:winexe", "/out:$exePath",
        "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", "/r:System.Security.dll", "/r:System.Web.Extensions.dll"
    )
    $uiaClient = Join-Path $cscDir 'WPF\UIAutomationClient.dll'
    $uiaTypes = Join-Path $cscDir 'WPF\UIAutomationTypes.dll'
    $winBase = Join-Path $cscDir 'WPF\WindowsBase.dll'
    if ((Test-Path $uiaClient) -and (Test-Path $uiaTypes)) {
        $cscArgs += "/r:$uiaClient"
        $cscArgs += "/r:$uiaTypes"
        if (Test-Path $winBase) { $cscArgs += "/r:$winBase" }
        $cscArgs += "/define:HAS_UIA"
    }
    if (Test-Path $icoOut) { $cscArgs += "/win32icon:$icoOut" }
    $cscArgs += $launcherSources
    & $csc @cscArgs
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to compile Unswitch.exe with $csc"
    }
} else {
    # Silent VBS fallback if .NET csc.exe is unavailable
    $vbsPath = Join-Path $binDir 'unswitch-launcher.vbs'
    $psFile = Join-Path $binDir 'unswitch.ps1'
    @"
Set shell = CreateObject("WScript.Shell")
shell.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""$psFile"" open", 0, False
"@ | Set-Content -Path $vbsPath -Encoding ASCII
    $targetTarget = $vbsPath
}

$wsh = New-Object -ComObject WScript.Shell
function Write-Shortcut([string] $lnkPath) {
    $dir = Split-Path -Parent $lnkPath
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $s = $wsh.CreateShortcut($lnkPath)
    $s.TargetPath = $targetTarget
    $s.WorkingDirectory = $binDir
    $s.Description = 'Unswitch — Local-first personal assistant'
    if (Test-Path $icoOut) { $s.IconLocation = "$icoOut,0" }
    $s.Save()
}

$startMenuLnk = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Unswitch.lnk'
Write-Shortcut $startMenuLnk
if (-not $NoDesktopShortcut) {
    $desktop = [Environment]::GetFolderPath('Desktop')
    if ($desktop) { Write-Shortcut (Join-Path $desktop 'Unswitch.lnk') }
}

Write-Host "Installed Windows Unswitch launcher and shortcuts ($startMenuLnk)."
