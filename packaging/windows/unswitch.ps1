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
$exePath = Join-Path $binDir 'Unswitch.exe'
$wslExe = Join-Path $env:SystemRoot 'System32\wsl.exe'

function Invoke-WslCli([string] $Subcommand, [string[]] $ExtraArgs) {
    & $wslExe -d Unswitch -u unswitch --exec /usr/bin/env UNSWITCH_HOME=/opt/unswitch/app UNSWITCH_WSL_HOST=1 /usr/bin/node --disable-sigusr1 /opt/unswitch/app/current/cli/unswitch.mjs $Subcommand @ExtraArgs
    return $LASTEXITCODE
}

switch ($Command.ToLowerInvariant()) {
    'open' {
        if (Test-Path $exePath) {
            Start-Process -FilePath $exePath
        } else {
            exit (Invoke-WslCli 'open' $Rest)
        }
    }
    'start' {
        if (Test-Path $exePath) {
            Start-Process -FilePath $exePath -ArgumentList '--background'
        } else {
            exit (Invoke-WslCli 'start' $Rest)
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
            exit (Invoke-WslCli 'update' @('--check'))
        }
        if (-not (Get-Command Get-WslLauncherAssets -ErrorAction SilentlyContinue)) {
            throw "Missing required helper $commonScript. Re-run install.ps1 to repair the Windows CLI."
        }
        $wasRunning = (Get-Process -Name 'Unswitch' -ErrorAction SilentlyContinue) -ne $null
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
        Stop-Process -Name 'Unswitch' -Force -ErrorAction SilentlyContinue
        & $PSCommandPath stop
        Remove-Item -Path (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Unswitch.lnk') -Force -ErrorAction SilentlyContinue
        $desktop = [Environment]::GetFolderPath('Desktop')
        if ($desktop) { Remove-Item -Path (Join-Path $desktop 'Unswitch.lnk') -Force -ErrorAction SilentlyContinue }
        # Remove %LOCALAPPDATA%\Unswitch\bin from User PATH cleanly.
        try {
            $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
            if ($userPath) {
                $filtered = ($userPath -split ';') | Where-Object { $_ -and ($_.TrimEnd('\') -ine $binDir.TrimEnd('\')) }
                [Environment]::SetEnvironmentVariable('Path', ($filtered -join ';'), 'User')
            }
        } catch {
            # Best-effort PATH cleanup.
        }
        if ($purge) {
            & $wslExe --unregister Unswitch 2>$null
            Remove-Item -Path $appData -Recurse -Force -ErrorAction SilentlyContinue
            Write-Host 'Removed Unswitch, WSL distro, and DPAPI key.'
        } else {
            Remove-Item -Path $binDir -Recurse -Force -ErrorAction SilentlyContinue
            Remove-Item -Path (Join-Path $appData 'launcher-assets') -Recurse -Force -ErrorAction SilentlyContinue
            Remove-Item -Path (Join-Path $appData 'install-icon.ps1') -Force -ErrorAction SilentlyContinue
            Write-Host "Removed Unswitch launcher. Preserved WSL distro 'Unswitch' and DPAPI vault key under $appData (pass --purge-data to remove everything)."
        }
    }
    default {
        exit (Invoke-WslCli $Command $Rest)
    }
}
