# Windows CLI wrapper delegating runtime operations into the managed `Unswitch` WSL 2 distro.
[CmdletBinding()]
param(
    [Parameter(Position = 0)] [string] $Command = 'open',
    [Parameter(ValueFromRemainingArguments = $true)] [string[]] $Rest
)

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$commonScript = Join-Path $scriptDir 'common.ps1'
if (Test-Path -LiteralPath $commonScript -PathType Leaf) {
    . $commonScript
}

$appData = Join-Path $env:LOCALAPPDATA 'Unswitch'
$binDir = Join-Path $appData 'bin'
$cliDir = Join-Path $appData 'cli'
$exePath = Join-Path $binDir 'Unswitch.exe'
$wslExe = Join-Path $env:SystemRoot 'System32\wsl.exe'

function Invoke-WslCli([string] $Subcommand, [string[]] $ExtraArgs) {
    & $wslExe -d Unswitch -u unswitch --exec /usr/bin/env UNSWITCH_HOME=/opt/unswitch/app UNSWITCH_WSL_HOST=1 /usr/bin/node --disable-sigusr1 /opt/unswitch/app/current/cli/unswitch.mjs $Subcommand @ExtraArgs
    return $LASTEXITCODE
}

function Invoke-StoragePurge {
    # Use the foreground terminal for the typed confirmation. Keep system
    # key slots and the distro even when explicitly purging an entire profile.
    & $wslExe -d Unswitch -u unswitch --exec /usr/bin/env UNSWITCH_HOME=/opt/unswitch/app UNSWITCH_DATA_DIR=/home/unswitch/.local/share/unswitch UNSWITCH_WSL_HOST=1 /usr/bin/node --disable-sigusr1 /opt/unswitch/app/current/cli/unswitch.mjs storage purge
    if ($LASTEXITCODE -ne 0) { throw 'Storage purge did not complete. The Windows launcher was preserved.' }
}

switch ($Command.ToLowerInvariant()) {
    'storage' {
        if ($Rest.Count -eq 1 -and $Rest[0] -ceq 'purge') {
            Invoke-StoragePurge
            break
        }
        if (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) {
            throw 'Repair the Windows launcher to access your storage.'
        }
        if ($Rest.Count -lt 1 -or $Rest[0] -cnotin @('backup', 'verify', 'recover', 'restore', 'renew')) {
            throw 'Use unswitch storage backup, verify, recover, restore, renew or purge.'
        }
        $launchArgs = @('--storage', $Rest[0])
        for ($i = 1; $i -lt $Rest.Count; $i++) {
            if (-not $Rest[$i].StartsWith('/') -or $Rest[$i] -match '[\p{Cc}"\\]') {
                throw 'Use absolute paths inside the managed WSL distribution.'
            }
            $launchArgs += '"' + $Rest[$i] + '"'
        }
        $proc = Start-Process -FilePath $exePath -ArgumentList $launchArgs -PassThru -Wait
        if ($proc.ExitCode -ne 0) {
            throw 'Storage operation stopped. Quit Unswitch, check the WSL paths and your recovery code, and preserve all copies.'
        }
        Write-Host 'Storage operation completed.'
    }
    'open' {
        if (Test-Path $exePath) {
            Start-Process -FilePath $exePath
        } else {
            throw 'Repair the Windows launcher before opening Unswitch. It is required to unlock your storage.'
        }
    }
    'start' {
        if (Test-Path $exePath) {
            Start-Process -FilePath $exePath -ArgumentList '--background'
        } else {
            throw 'Repair the Windows launcher before starting Unswitch. It is required to unlock your storage.'
        }
    }
    'send' {
        # Text from another command only arrives whole through unswitch.cmd.
        if ($Rest -contains '--text') { throw 'In PowerShell, use unswitch.cmd send --text.' }
        & (Join-Path $scriptDir 'unswitch.cmd') send @Rest
        exit $LASTEXITCODE
    }
    'skills' {
        # The names that File Explorer shows, last used first.
        $menu = 'HKCU:\Software\Classes\Unswitch.Menu\shell'
        foreach ($entry in @(Get-ChildItem -LiteralPath $menu -ErrorAction SilentlyContinue | Sort-Object PSChildName)) {
            $line = (Get-ItemProperty -LiteralPath (Join-Path $entry.PSPath 'command')).'(default)'
            if ($line -cmatch ' --skill ((?:skl|lp)_[a-f0-9]{16}) ') {
                Write-Output ('{0}  {1}' -f $Matches[1], $entry.GetValue('MUIVerb').Replace('&&', '&'))
            }
        }
    }
    'stop' {
        & $wslExe -d Unswitch -u unswitch --exec /usr/bin/pkill -TERM -f 'server/boot.mjs' 2>$null
        Write-Host 'Stopped Unswitch.'
    }
    'restart' {
        & $PSCommandPath stop
        Start-Sleep -Milliseconds 500
        & $PSCommandPath start @Rest
    }
    'update' {
        $checkOnly = $Rest -contains '--check'
        if ($checkOnly) {
            $checkArgs = if ($Rest -contains '--json') { @('--check', '--json') } else { @('--check') }
            exit (Invoke-WslCli 'update' $checkArgs)
        }
        $fromTray = $Rest -contains '--from-tray'
        if (-not (Get-Command Get-WslLauncherAssets -ErrorAction SilentlyContinue)) {
            throw "Missing required helper $commonScript. Re-run install.ps1 to repair the Windows CLI."
        }
        $wasRunning = (Get-Process -Name 'Unswitch' -ErrorAction SilentlyContinue) -ne $null
        # Verify the release and the Windows installer before executing any downloaded code.
        if ($Rest -notcontains '--from-source') {
            $repo = 'unswitch-agent/unswitch'
            $version = ''
            for ($i = 0; $i -lt $Rest.Count; ++$i) {
                if ($Rest[$i] -eq '--version') {
                    ++$i
                    $version = Assert-ReleaseVersion $Rest[$i]
                } elseif ($Rest[$i] -match '^--version=(.+)$') {
                    $version = Assert-ReleaseVersion $Matches[1]
                } elseif ($Rest[$i] -ne '--force' -and $Rest[$i] -ne '--from-tray') {
                    throw "Unknown update option: $($Rest[$i])"
                }
            }
            $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("unswitch-update-" + [guid]::NewGuid().ToString('N'))
            New-Item -ItemType Directory -Path $tmp -ErrorAction Stop | Out-Null
            try {
                $base = "https://github.com/$repo/releases"
                $feed = if ($version) { "$base/download/v$version" } else { "$base/latest/download" }
                $meta = Get-ReleaseMetadata $feed $tmp $version
                $pinned = [bool]$version
                if (-not $pinned) { $version = $meta.Version }
                if (-not $pinned) {
                    $compare = "import {compareSemver} from '/opt/unswitch/app/current/shared/release-policy.mjs'; import fs from 'node:fs'; const current = JSON.parse(fs.readFileSync('/opt/unswitch/app/current/package.json','utf8')); console.log(compareSemver(current.version,process.argv[1]));"
                    $result = & $wslExe -d Unswitch -u unswitch --exec /usr/bin/node --input-type=module -e $compare $version
                    if ($LASTEXITCODE -ne 0) { throw 'Unable to check the installed version.' }
                    if ([int]$result -gt 0) { throw 'Refusing a downgrade from the latest release feed.' }
                    if ([int]$result -eq 0 -and $Rest -notcontains '--force') { Write-Host 'Unswitch is up to date.'; break }
                }
                $tag = "v$version"
                $installer = Join-Path $tmp 'install.ps1'
                Get-RemoteFile "$base/download/$tag/install.ps1" $installer
                Assert-Sha256 $installer $meta.Manifest.installers.'install.ps1'
                # Ask only a verified installer that checks profile readers inside
                # WSL. The encrypted data may survive even if host keys are lost.
                if ((Get-Content -LiteralPath $installer -Raw) -cnotmatch '(?m)^# Unswitch storage compatibility check v2\r?$') {
                    throw 'The requested installer cannot verify encrypted profile compatibility.'
                }
                & $installer -Version $tag
            } catch {
                if ($fromTray) {
                    Write-Host $_.Exception.Message -ForegroundColor Red
                    try { Read-Host 'Update failed. Press Enter to close' | Out-Null } catch {}
                }
                throw
            } finally {
                Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
                if ($wasRunning -and (Test-Path $exePath) -and -not (Get-Process -Name 'Unswitch' -ErrorAction SilentlyContinue)) {
                    Start-Process -FilePath $exePath -ArgumentList '--background'
                }
            }
            break
        }
        $stopped = $false
        try {
            if ($wasRunning) {
                Stop-Process -Name 'Unswitch' -Force -ErrorAction SilentlyContinue
                & $PSCommandPath stop
                $stopped = $true
            }
            $code = Invoke-WslCli 'update' $Rest
            if ($code -ne 0) { exit $code }

            $assetRoot = Join-Path $appData 'launcher-assets'
            $assetStage = Join-Path $appData ('launcher-assets.staging.' + $PID)
            $tarStage = Join-Path $appData ('launcher-assets.' + $PID + '.tar')
            Remove-Item -Path $assetStage -Recurse -Force -ErrorAction SilentlyContinue
            New-Item -ItemType Directory -Path $assetStage -Force | Out-Null
            try {
                Get-WslLauncherAssets -WslExe $wslExe -TarStage $tarStage -DestDir $assetStage
                Remove-Item -Path $tarStage -Force -ErrorAction SilentlyContinue
                if (Test-Path $assetRoot) { Remove-Item -Path $assetRoot -Recurse -Force }
                Move-Item -Path $assetStage -Destination $assetRoot -Force
                $winInstallIcon = Join-Path $assetRoot 'packaging\windows\install-icon.ps1'
                Copy-Item -Path $winInstallIcon -Destination (Join-Path $appData 'install-icon.ps1') -Force
                & $winInstallIcon -AssetRoot $assetRoot
            } finally {
                Remove-Item -Path $tarStage -Force -ErrorAction SilentlyContinue
                Remove-Item -Path $assetStage -Recurse -Force -ErrorAction SilentlyContinue
            }
        } finally {
            if ($stopped -and $wasRunning -and (Test-Path $exePath)) {
                Start-Process -FilePath $exePath -ArgumentList '--background'
            }
        }
    }
    'logs' {
        $logFile = Join-Path $appData 'logs\runtime.log'
        $follow = ($Rest -contains '-f') -or ($Rest -contains '--follow')
        if (Test-Path $logFile) {
            if ($follow) { Get-Content -Path $logFile -Tail 100 -Wait }
            else { Get-Content -Path $logFile -Tail 120 }
        } else {
            Write-Host "No log file at $logFile"
        }
    }
    'browser' {
        $prefs = Join-Path $appData 'launcher-prefs.json'
        if ($Rest.Count -gt 0 -and ($Rest[0] -eq 'app' -or $Rest[0] -eq 'default')) {
            @{ browser = $Rest[0] } | ConvertTo-Json | Set-Content -Path $prefs -Encoding UTF8
            Write-Host "Browser launch mode set to '$($Rest[0])'."
        } elseif (Test-Path $prefs) {
            (Get-Content $prefs -Raw | ConvertFrom-Json).browser
        } else {
            Write-Host 'app'
        }
    }
    'uninstall' {
        $purge = $Rest -contains '--purge-data'
        foreach ($dir in @($appData, $binDir, $cliDir, (Join-Path $appData 'launcher-assets'))) {
            if ((Test-Path -LiteralPath $dir) -and ((Get-Item -LiteralPath $dir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw 'Unsafe Windows installation path. No files were removed.'
            }
        }
        Stop-Process -Name 'Unswitch' -Force -ErrorAction SilentlyContinue
        & $PSCommandPath stop
        if ($purge) { Invoke-StoragePurge }
        Remove-Item -Path (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Unswitch.lnk') -Force -ErrorAction SilentlyContinue
        $desktop = [Environment]::GetFolderPath('Desktop')
        if ($desktop) { Remove-Item -Path (Join-Path $desktop 'Unswitch.lnk') -Force -ErrorAction SilentlyContinue }
        # Stop starting at sign-in, and forget the matching choice in Windows Settings.
        foreach ($key in @('Run', 'Explorer\StartupApproved\Run')) {
            Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\$key" -Name 'Unswitch' -ErrorAction SilentlyContinue
        }
        # Remove the command from User PATH cleanly. Up to v0.1.35 its folder was bin.
        try {
            $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
            if ($userPath) {
                $filtered = ($userPath -split ';') | Where-Object { $_ -and (@($binDir, $cliDir) -notcontains $_.TrimEnd('\')) }
                [Environment]::SetEnvironmentVariable('Path', ($filtered -join ';'), 'User')
            }
        } catch {
            # Best-effort PATH cleanup.
        }
        foreach ($entry in 'Unswitch.Menu', '*\shell\Unswitch', 'Directory\shell\Unswitch') {
            [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree("Software\Classes\$entry", $false)
        }
        Remove-Item -LiteralPath $binDir, $cliDir -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath (Join-Path $appData 'launcher-assets') -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath (Join-Path $appData 'install-icon.ps1') -Force -ErrorAction SilentlyContinue
        Write-Host "Removed Unswitch launcher. Preserved the WSL distribution and Windows unlock keys under $appData."
    }
    default {
        exit (Invoke-WslCli $Command $Rest)
    }
}
