# Unswitch single-command installer & updater for Windows (PowerShell 5.1 / 7+).
# Zero MSI/EXE installer: imports or updates a managed `Unswitch` WSL 2 distro with Bubblewrap + Gondolin,
# installs verified app files (or packs & builds from `-LocalRepo`), compiles native Windows tray Unswitch.exe locally, and creates shortcuts.
[CmdletBinding()]
param(
    [string] $Version = '',
    [switch] $FromSource,
    [string] $LocalRepo = '',
    [string] $WslRootfs = '',
    [switch] $NoDesktopShortcut,
    [string] $ReleaseBase = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

$SEMVER_RE = '^v?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$'
if ($Version) {
    if ($Version -cnotmatch $SEMVER_RE -or $Version.Trim() -cne $Version) {
        throw "Invalid -Version value (expected SemVer like v0.1.0): $Version"
    }
}

if ($LocalRepo -and $Version) {
    throw '-Version cannot be used with -LocalRepo (local repo is installed as-is without pulling from GitHub).'
}

if ($WslRootfs) {
    if (-not (Test-Path -LiteralPath $WslRootfs -PathType Leaf)) {
        throw "WSL rootfs archive not found: $WslRootfs"
    }
    $WslRootfs = (Resolve-Path -LiteralPath $WslRootfs).Path
}

# On an ARM PC, .NET before version 7 can answer X64, and Windows PowerShell has such a version.
# Windows itself keeps the real processor type for the whole computer.
function Get-WindowsArch([string] $Machine, [string] $Reported) {
    if (@($Machine, $Reported) -contains 'ARM64') { return 'arm64' }
    return 'x64'
}
$arch = Get-WindowsArch ([Environment]::GetEnvironmentVariable('PROCESSOR_ARCHITECTURE', 'Machine')) ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture)
$wslExe = Join-Path $env:SystemRoot 'System32\wsl.exe'
if (-not (Test-Path $wslExe)) {
    throw 'Unswitch needs WSL 2, and this version of Windows does not have it. Install the latest Windows updates, then run the install command again.'
}

$explicitReleaseBase = -not [string]::IsNullOrWhiteSpace($ReleaseBase)
if (-not $ReleaseBase) {
    if ($Version) {
        $tag = if ($Version.StartsWith('v')) { $Version } else { "v$Version" }
        $ReleaseBase = "https://github.com/unswitch-agent/unswitch/releases/download/$tag"
    } else {
        $ReleaseBase = 'https://github.com/unswitch-agent/unswitch/releases/latest/download'
    }
}
$ReleaseBase = $ReleaseBase.TrimEnd('/')

$UBUNTU_BASE_URLS = @{
    x64   = 'https://cdimage.ubuntu.com/ubuntu-base/releases/24.04.5/release/ubuntu-base-24.04.5-base-amd64.tar.gz'
    arm64 = 'https://cdimage.ubuntu.com/ubuntu-base/releases/24.04.5/release/ubuntu-base-24.04.5-base-arm64.tar.gz'
}
$UBUNTU_BASE_SHA256 = @{
    x64   = 'e77b6f10c2590cef872b33ee9f635a0e3fd1f57fb074c0e52b5c7f56147a0c86'
    arm64 = 'a91d5a93010193712d346d761372b7c9db6dfcf093893161c64ca107f05914f2'
}
# BEGIN generated Node pins
$NODE_VERSION = '22.24.0'
$NODE_LINUX_URLS = @{
    x64   = 'https://nodejs.org/dist/v22.24.0/node-v22.24.0-linux-x64.tar.xz'
    arm64 = 'https://nodejs.org/dist/v22.24.0/node-v22.24.0-linux-arm64.tar.xz'
}
$NODE_LINUX_SHA256 = @{
    x64   = 'd97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2'
    arm64 = '2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152'
}
# END generated Node pins
$AGENT_DESKTOP_VERSION = 'v1.4.0'
$AGENT_DESKTOP_URLS = @{
    x64   = 'https://github.com/vercel-labs/agent-desktop/releases/download/v1.4.0/agent-desktop-v1.4.0-x86_64-pc-windows-msvc.tar.gz'
    arm64 = 'https://github.com/vercel-labs/agent-desktop/releases/download/v1.4.0/agent-desktop-v1.4.0-aarch64-pc-windows-msvc.tar.gz'
}
$AGENT_DESKTOP_SHA256 = @{
    x64   = 'd06458d3780ff3e39816940d863e3e81cb3b5150ce35d9da482b36f0f832dcad'
    arm64 = 'acc9a548e0363799fb23db382f8347b2bc8f7942bbd000cd97942ab724658bb7'
}

$appData = Join-Path $env:LOCALAPPDATA 'Unswitch'
$binDir = Join-Path $appData 'bin'
$wslDir = Join-Path $appData 'WSL'
$stageBase = Join-Path $appData 'staging'
if ($env:UNSWITCH_DATA_DIR) {
    $privateRoot = [IO.Path]::GetFullPath($env:UNSWITCH_DATA_DIR).TrimEnd('\') + '\'
    foreach ($code in @($binDir, $stageBase, (Join-Path $appData 'launcher-assets'))) {
        $codeRoot = [IO.Path]::GetFullPath($code).TrimEnd('\') + '\'
        if ($privateRoot.StartsWith($codeRoot, [StringComparison]::OrdinalIgnoreCase) -or $codeRoot.StartsWith($privateRoot, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Installation and user data paths overlap. Choose a separate data directory.'
        }
    }
}
foreach ($dir in @($appData, $binDir, $wslDir, $stageBase, (Join-Path $appData 'launcher-assets'))) {
    if ((Test-Path -LiteralPath $dir) -and ((Get-Item -LiteralPath $dir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unsafe Windows installation path. Repair the directory link before installing.'
    }
}
New-Item -ItemType Directory -Path $binDir, $wslDir, $stageBase -Force | Out-Null

$scratch = Join-Path ([System.IO.Path]::GetTempPath()) ("unswitch-win-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $scratch -Force | Out-Null

# BEGIN generated verification helpers (node scripts/sync-installers.mjs)
# Shared Windows PowerShell verification & safe tar helpers for `install.ps1` and `unswitch.ps1`.

function Assert-ReleaseVersion([string] $RawVer) {
    if ($RawVer -cnotmatch '^v?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\z') {
        throw "Invalid release version: $RawVer"
    }
    return $RawVer.TrimStart('v')
}

function Get-RemoteFile([string] $Url, [string] $Dest) {
    if ($Url -match '^(file://|[A-Za-z]:\\|\\\\)') {
        $srcPath = if ($Url.StartsWith('file://')) { ([Uri]$Url).LocalPath } else { $Url }
        Copy-Item -Path $srcPath -Destination $Dest -Force
        return
    }
    if ($Url -notmatch '^https://') { throw "Refusing non-HTTPS download URL: $Url" }
    Invoke-WebRequest -Uri $Url -OutFile $Dest -UseBasicParsing
}

function Read-SignedManifest([string] $ManifestPath) {
    # BEGIN generated release key
    $modulus = 'uphFq7Ag5ri0WyXZuR2F9ZRCEo/RWP7Wj2zyjqka3SxnS09hgKEVnhRdJQNmagffRtwZ326ruAjk0Ymmx/bTAdi4B2baBHpkxd5FJPqvCH+OG9PDkWyqSGwgWcI3D05J6X6Qt48oBrR5qUfDsxcdsYhvwLbNiNSrSdtjdC108JTDFfQLmEPBd0WEPwdVUCafWmi6qpnfk8WlK3FlkGRiiPxiFhnDLwpPKF3wjhR3wfig2i2e5T3N+4pBHw9Cuwj0wz5lwyZFa/MjF5WTgP266jAQ3LVLptBG2mbAkQhw88XrPiqq4rykUYKGDfCNSiC3eMwGSH7PbFUJQG82F1E41fx56icGTDBtQX6NJGTpAJbZgTopf+d2FpucJSPMd5qb1faDqJ1ELaN4J+h27OI57IrTvhk+eFUuH1Cggxdk38ICiww1tfB1u0/vnKNdXvtWdQef5Saw+Lhwbj2Spxa7EjIKOgJN7vM1WBMqvz2tpAkaWbtsC4hfmds9rHg8CkBH'
    # END generated release key
    if (!$modulus) { throw 'Missing pinned Unswitch release key.' }
    $bytes = [IO.File]::ReadAllBytes($ManifestPath)
    $signature = [IO.File]::ReadAllBytes("$ManifestPath.sig")
    $key = New-Object System.Security.Cryptography.RSAParameters
    $key.Modulus = [Convert]::FromBase64String($modulus)
    $key.Exponent = [byte[]](1, 0, 1)
    $rsa = [Security.Cryptography.RSA]::Create()
    try {
        $rsa.ImportParameters($key)
        if ($signature.Length -ne 384 -or !$rsa.VerifyData($bytes, $signature,
            [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)) {
            throw 'Invalid Unswitch release manifest signature.'
        }
    } finally {
        $rsa.Dispose()
    }
    return [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
}

function Get-ReleaseMetadata([string] $BaseUrl, [string] $WorkDir, [string] $RequestedVersion) {
    Write-Host '==> Fetching Unswitch release metadata'
    $manifestPath = Join-Path $WorkDir 'release-manifest.json'
    $sumsPath = Join-Path $WorkDir 'SHA256SUMS.txt'
    try {
        Get-RemoteFile "$BaseUrl/release-manifest.json" $manifestPath
        Get-RemoteFile "$BaseUrl/release-manifest.json.sig" "$manifestPath.sig"
        Get-RemoteFile "$BaseUrl/SHA256SUMS.txt" $sumsPath
    } catch {
        $statusCode = $null
        if ($_.Exception -and $_.Exception.Response) {
            try { $statusCode = [int]$_.Exception.Response.StatusCode } catch {}
        }
        if ($statusCode -eq 404 -or $_.Exception.Message -match '\b404\b|Not Found') {
            throw "Release metadata not found at $BaseUrl (HTTP 404). No published release may exist there yet; pass -LocalRepo <path> to install from a local checkout or -FromSource to build from source."
        }
        throw
    }

    $manifest = Read-SignedManifest $manifestPath
    if ($manifest.repository -cne 'unswitch-agent/unswitch' -or $manifest.version -isnot [string] -or $manifest.version.StartsWith('v')) {
        throw 'Invalid release repository or version.'
    }
    $relVer = Assert-ReleaseVersion ([string]$manifest.version)
    if ($manifest.tag -cne "v$relVer" -or ($RequestedVersion -and (Assert-ReleaseVersion $RequestedVersion) -cne $relVer)) {
        throw 'Release manifest does not match the requested tag.'
    }

    $sums = @{}
    foreach ($line in Get-Content $sumsPath) {
        if ($line -match '^([A-Fa-f0-9]{64})\s+\*?(.+)$') {
            $digest = $Matches[1].ToLowerInvariant()
            $name = $Matches[2].Trim() -replace '^\./', ''
            if ($sums.ContainsKey($name)) { throw 'Duplicate release checksum.' }
            $sums[$name] = $digest
        }
    }

    return @{
        Version  = $relVer
        Manifest = $manifest
        Sums     = $sums
    }
}

function Assert-Sha256([string] $FilePath, [string] $ExpectedHex) {
    if ($ExpectedHex -notmatch '^[A-Fa-f0-9]{64}$') {
        throw "Invalid expected SHA-256 digest: $ExpectedHex"
    }
    # PowerShell 5.1 may not load Get-FileHash when launched from another shell.
    # Stream the WSL image so verification does not require a second copy in memory.
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $stream = [IO.File]::OpenRead((Get-Item -LiteralPath $FilePath).FullName)
        try {
            $actual = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
        } finally {
            $stream.Dispose()
        }
    } finally {
        $sha.Dispose()
    }
    if ($actual -ne $ExpectedHex.ToLowerInvariant()) {
        throw "SHA-256 verification failed for $(Split-Path -Leaf $FilePath): expected $ExpectedHex, got $actual"
    }
}

function Test-SafeTarArchive([string] $ArchivePath, [long] $MaxBytes = 1073741824) {
    $fi = Get-Item -LiteralPath $ArchivePath
    if ($fi.Length -gt $MaxBytes) {
        throw "Tar archive exceeds maximum allowed size ($MaxBytes bytes): $ArchivePath"
    }
    $fs = [System.IO.File]::OpenRead($ArchivePath)
    try {
        $b0 = $fs.ReadByte(); $b1 = $fs.ReadByte()
        $fs.Position = 0
        if ($b0 -eq 0x1f -and $b1 -eq 0x8b) {
            $gz = New-Object System.IO.Compression.GZipStream($fs, [System.IO.Compression.CompressionMode]::Decompress)
            $ms = New-Object System.IO.MemoryStream
            try {
                $buf = New-Object byte[] 65536
                [long]$total = 0
                while (($read = $gz.Read($buf, 0, $buf.Length)) -gt 0) {
                    $total += $read
                    if ($total -gt $MaxBytes) {
                        throw "Decompressed tar archive exceeds maximum allowed size ($MaxBytes bytes): $ArchivePath"
                    }
                    $ms.Write($buf, 0, $read)
                }
                $tarBytes = $ms.ToArray()
            } finally {
                $gz.Dispose()
                $ms.Dispose()
            }
        } else {
            $tarBytes = [System.IO.File]::ReadAllBytes($ArchivePath)
        }
    } finally {
        $fs.Dispose()
    }
    if ($tarBytes.Length -eq 0 -or ($tarBytes.Length % 512) -ne 0) {
        throw "Malformed tar archive size: $ArchivePath"
    }
    $readCStr = {
        param([byte[]]$buf, [long]$s, [long]$e)
        $i = [int]$s
        $end = [int]$e
        while ($i -lt $end -and $buf[$i] -ne 0) { $i++ }
        return [System.Text.Encoding]::UTF8.GetString($buf, [int]$s, $i - [int]$s)
    }
    $parseOct = {
        param([byte[]]$buf, [long]$s, [long]$e)
        $raw = (& $readCStr $buf $s $e).Trim()
        if (-not $raw) { return [long]0 }
        if ($raw -notmatch '^[0-7]+$') { throw "Invalid tar octal field: $raw" }
        return [Convert]::ToInt64($raw, 8)
    }
    $normPath = {
        param([string]$raw, [string]$lbl)
        if (-not $raw -or $raw.Contains([char]0) -or $raw.Contains('\') -or $raw.StartsWith('/') -or ($raw -match '^[A-Za-z]:')) {
            throw "Unsafe tar $lbl`: $raw"
        }
        $clean = ($raw -replace '^\./+', '').TrimEnd('/')
        if ($clean -and $clean -ne '.' -and ($clean.Split('/') -contains '..')) {
            throw "Tar $lbl traversal rejected: $raw"
        }
        if ($clean -eq '.') { return '' }
        return $clean.Normalize([System.Text.NormalizationForm]::FormC)
    }
    $getPrefixes = {
        param([string]$p)
        $res = New-Object System.Collections.Generic.List[string]
        if (-not $p) { return $res }
        $parts = $p.Split('/')
        for ($i = 1; $i -lt $parts.Length; $i++) {
            $res.Add(($parts[0..($i - 1)] -join '/'))
        }
        return $res
    }
    $normRelPosix = {
        param([string]$combined)
        $stack = New-Object System.Collections.Generic.List[string]
        foreach ($seg in ($combined.Split('/'))) {
            if (-not $seg -or $seg -eq '.') { continue }
            if ($seg -eq '..') {
                if ($stack.Count -eq 0 -or $stack[$stack.Count - 1] -eq '..') {
                    $stack.Add('..')
                } else {
                    $stack.RemoveAt($stack.Count - 1)
                }
            } else {
                $stack.Add($seg)
            }
        }
        return ($stack -join '/').Normalize([System.Text.NormalizationForm]::FormC)
    }

    [long]$off = 0
    [long]$totalLen = [long]$tarBytes.Length
    $globalPax = @{}
    $nextPax = $null
    $nextLongName = $null
    $nextLongLink = $null
    $ci = [System.StringComparer]::OrdinalIgnoreCase
    $links = New-Object 'System.Collections.Generic.HashSet[string]' ($ci)
    $linkTargets = New-Object System.Collections.Generic.List[object]
    $dirs = New-Object 'System.Collections.Generic.HashSet[string]' ($ci)
    $files = New-Object 'System.Collections.Generic.HashSet[string]' ($ci)

    while ($off + 512L -le $totalLen) {
        $zero = $true
        for ($i = 0; $i -lt 512; $i++) {
            if ($tarBytes[[int]($off + $i)] -ne 0) { $zero = $false; break }
        }
        if ($zero) { $off += 512L; continue }

        $expSum = & $parseOct $tarBytes ($off + 148L) ($off + 156L)
        $sum = 0
        for ($i = 0; $i -lt 512; $i++) {
            $sum += if ($i -ge 148 -and $i -lt 156) { 0x20 } else { [int]$tarBytes[[int]($off + $i)] }
        }
        if ($sum -ne $expSum) { throw 'Invalid tar header checksum.' }

        $name = & $readCStr $tarBytes $off ($off + 100L)
        $prefix = & $readCStr $tarBytes ($off + 345L) ($off + 500L)
        $base = if ($prefix) { "$prefix/$name" } else { $name }
        $tb = $tarBytes[[int]($off + 156L)]
        $tf = if ($tb -eq 0) { '0' } else { [string][char]$tb }
        $linkRaw = & $readCStr $tarBytes ($off + 157L) ($off + 257L)
        [long]$sz = & $parseOct $tarBytes ($off + 124L) ($off + 136L)
        if ($tf -cnotin @('L', 'K', 'x', 'g')) {
            $ps = if ($nextPax -and $nextPax.ContainsKey('size')) { $nextPax['size'] } elseif ($globalPax.ContainsKey('size')) { $globalPax['size'] } else { $null }
            if ($ps -and ($ps.Trim() -match '^\d+$')) { $sz = [long]$ps.Trim() }
        }
        [long]$dStart = $off + 512L
        [long]$blocks = [long]([Math]::Ceiling($sz / 512.0))
        [long]$pSz = $blocks * 512L
        if ($sz -lt 0L -or $pSz -lt 0L -or ($dStart + $pSz) -gt $totalLen) { throw 'Truncated tar archive entry.' }
        $off = $dStart + $pSz

        if ($tf -ceq 'L') {
            $nextLongName = ([System.Text.Encoding]::UTF8.GetString($tarBytes, [int]$dStart, [int]$sz) -replace '\x00.*$', '')
            continue
        }
        if ($tf -ceq 'K') {
            $nextLongLink = ([System.Text.Encoding]::UTF8.GetString($tarBytes, [int]$dStart, [int]$sz) -replace '\x00.*$', '')
            continue
        }
        if ($tf -ceq 'x' -or $tf -ceq 'g') {
            $targetMap = if ($tf -ceq 'g') { $globalPax } else { if (-not $nextPax) { $nextPax = @{} }; $nextPax }
            $pEnd = [int]($dStart + $sz)
            $p = [int]$dStart
            while ($p -lt $pEnd) {
                $sp = [Array]::IndexOf($tarBytes, [byte]0x20, $p, $pEnd - $p)
                if ($sp -le $p) { break }
                $recLen = [int]([System.Text.Encoding]::ASCII.GetString($tarBytes, $p, $sp - $p))
                if ($recLen -le 0 -or ($p + $recLen) -gt $pEnd) { throw 'Malformed PAX extended tar header.' }
                $lineLen = $recLen - ($sp + 1 - $p)
                if ($lineLen -gt 0 -and $tarBytes[$p + $recLen - 1] -eq 0x0a) { $lineLen-- }
                $kv = [System.Text.Encoding]::UTF8.GetString($tarBytes, $sp + 1, $lineLen)
                $eq = $kv.IndexOf('=')
                if ($eq -gt 0) { $targetMap[$kv.Substring(0, $eq)] = $kv.Substring($eq + 1) }
                $p += $recLen
            }
            continue
        }

        $epRaw = if ($nextPax -and $nextPax.ContainsKey('path')) { $nextPax['path'] } elseif ($null -ne $nextLongName) { $nextLongName } elseif ($globalPax.ContainsKey('path')) { $globalPax['path'] } else { $base }
        $lkRaw = if ($nextPax -and $nextPax.ContainsKey('linkpath')) { $nextPax['linkpath'] } elseif ($null -ne $nextLongLink) { $nextLongLink } elseif ($globalPax.ContainsKey('linkpath')) { $globalPax['linkpath'] } else { $linkRaw }
        $nextPax = $null; $nextLongName = $null; $nextLongLink = $null

        if ($tf -cnotin @('0', '2', '5')) {
            throw "Disallowed tar entry type '$tf' for $epRaw"
        }
        $ep = & $normPath $epRaw 'path'
        foreach ($anc in (& $getPrefixes $ep)) {
            if ($links.Contains($anc)) { throw "Tar entry traverses symlinked dir '$anc': $epRaw" }
            [void]$dirs.Add($anc)
        }
        if ($tf -ceq '2') {
            if (-not $ep) { throw 'Refusing symlink at archive root.' }
            if ($dirs.Contains($ep) -or $files.Contains($ep)) { throw "Tar symlink conflicts with path: $ep" }
            if (-not $lkRaw -or $lkRaw.Contains([char]0) -or $lkRaw.Contains('\') -or $lkRaw.StartsWith('/') -or ($lkRaw -match '^[A-Za-z]:')) {
                throw "Unsafe tar symlink target for $ep`: $lkRaw"
            }
            $par = if ($ep.Contains('/')) { $ep.Substring(0, $ep.LastIndexOf('/')) } else { '' }
            $joined = if ($par) { "$par/$lkRaw" } else { $lkRaw }
            $res = (& $normRelPosix $joined).TrimEnd('/')
            if ($res -eq '..' -or $res.StartsWith('../') -or $res.StartsWith('/')) {
                throw "Tar symlink escapes archive root: $ep -> $lkRaw"
            }
            [void]$links.Add($ep)
            $linkTargets.Add(@($ep, $res))
        } elseif ($tf -ceq '5') {
            if ($ep) {
                if ($links.Contains($ep)) { throw "Tar dir conflicts with symlink: $ep" }
                [void]$dirs.Add($ep)
            }
        } else {
            if (-not $ep) { throw 'Refusing unnamed file in tar archive.' }
            if ($links.Contains($ep)) { throw "Tar file overwrites symlink: $ep" }
            [void]$files.Add($ep)
        }
    }
    foreach ($pair in $linkTargets) {
        $lp = $pair[0]; $tgt = $pair[1]
        if ($links.Contains($tgt)) { throw "Chained tar symlink target rejected: $lp -> $tgt" }
        foreach ($anc in (& $getPrefixes $tgt)) {
            if ($links.Contains($anc)) { throw "Chained tar symlink target rejected: $lp -> $tgt" }
        }
    }
}

# Unswitch storage compatibility check v2
$storageGuard = @'
check_storage() {
  /usr/bin/node --disable-sigusr1 --input-type=module - "$@" <<'JS'
import fs from "node:fs";
import { execFileSync } from "node:child_process";
// Canonical OS-native data & runtime-log directory resolution shared across CLI (`cli/paths.mjs`),
// runtime (`server/store/data-dir.ts`), and reset/log cleanup (`server/store/private.ts`).
// Keeps installed code (`installHome`) strictly separate from user data (`dataDir`) on all OSes,
// including Windows (`%LOCALAPPDATA%\Unswitch` vs `%LOCALAPPDATA%\Unswitch\data`).
import os from "node:os";
import path from "node:path";

const pathApiFor = (platform) => (platform === "win32" ? path.win32 : path.posix);

export function defaultDataDirForBrand(
  brand = { id: "unswitch", name: "Unswitch" },
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
) {
  const p = pathApiFor(platform);
  if (platform === "darwin") return p.join(home, "Library", "Application Support", brand.name);
  if (platform === "win32") {
    return p.join(env.LOCALAPPDATA || env.APPDATA || p.join(home, "AppData", "Local"), brand.name, "data");
  }
  return p.join(env.XDG_DATA_HOME || p.join(home, ".local", "share"), brand.id);
}

export function defaultRuntimeLogDirForBrand(
  brand = { id: "unswitch", name: "Unswitch", envPrefix: "UNSWITCH" },
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
) {
  // Runtime brand prefixes include a trailing separator. CLI brand prefixes omit it.
  const prefix = (brand.envPrefix || brand.id.toUpperCase()).replace(/_+$/, "");
  const override = env[`${prefix}_LOG_DIR`]?.trim();
  if (override) return path.resolve(override);
  const p = pathApiFor(platform);
  if (platform === "darwin") return p.join(home, "Library", "Logs", brand.name);
  if (platform === "win32") {
    const installRoot = env[`${prefix}_HOME`]?.trim()
      ? path.resolve(env[`${prefix}_HOME`].trim())
      : p.join(env.LOCALAPPDATA || env.APPDATA || p.join(home, "AppData", "Local"), brand.name);
    return p.join(installRoot, "logs");
  }
  return p.join(env.XDG_STATE_HOME || p.join(home, ".local", "state"), brand.id);
}
// Shared, dependency-free release URL policy, version comparator, checksum parser, and platform asset rules
// used by `cli/updater.mjs`, `server/broker/update-check.ts`, and `install.sh`.

export const RELEASE_REPO = "unswitch-agent/unswitch";
export const DEFAULT_MANIFEST_URL = `https://github.com/${RELEASE_REPO}/releases/latest/download/release-manifest.json`;
export const RELEASES_PAGE_URL = `https://github.com/${RELEASE_REPO}/releases`;

export const ALLOWED_RELEASE_HOSTS = new Set([
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

export const ALLOWED_RELEASE_ORIGINS = new Set([...ALLOWED_RELEASE_HOSTS].map((host) => `https://${host}`));

export function isAllowedReleaseUrl(rawUrl, allowLoopback = false) {
  try {
    const u = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
    const loopback = u.hostname === "127.0.0.1" || u.hostname === "[::1]" || u.hostname === "localhost";
    if (allowLoopback && u.protocol === "http:" && loopback) return true;
    return u.protocol === "https:" && ALLOWED_RELEASE_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

export function assertAllowedReleaseUrl(rawUrl, allowLoopback = false) {
  const u = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
  if (!isAllowedReleaseUrl(u, allowLoopback)) {
    throw new Error(`Disallowed release download origin: ${u.origin}`);
  }
  return u;
}

export const SAFE_VERSION_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const NUMERIC_ID_RE = /^\d+$/;

/** Parses a SemVer 2.0.0 string (with optional leading `v`), returning `null` if invalid. */
export function parseSemver(raw) {
  const m = SAFE_VERSION_RE.exec(String(raw ?? "").trim());
  if (!m) return null;
  return {
    major: BigInt(m[1]),
    minor: BigInt(m[2]),
    patch: BigInt(m[3]),
    pre: m[4] ? m[4].split(".") : [],
    build: m[5] ? m[5].split(".") : [],
    version: String(raw).trim().replace(/^v/, ""),
  };
}

export function isValidReleaseVersion(raw) {
  return parseSemver(raw) !== null;
}

/**
 * Compares two SemVer 2.0.0 versions per §11 (BigInt numeric core + prerelease identifiers;
 * ignores build metadata per §10). Returns `-1` when `a < b`, `0` when equal, `1` when `a > b`.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    const sa = String(a ?? "");
    const sb = String(b ?? "");
    return sa === sb ? 0 : sa < sb ? -1 : 1;
  }
  for (const k of ["major", "minor", "patch"]) {
    if (pa[k] !== pb[k]) return pa[k] < pb[k] ? -1 : 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.min(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const ai = pa.pre[i];
    const bi = pb.pre[i];
    if (ai === bi) continue;
    const aNum = NUMERIC_ID_RE.test(ai);
    const bNum = NUMERIC_ID_RE.test(bi);
    if (aNum && bNum) {
      const an = BigInt(ai);
      const bn = BigInt(bi);
      if (an !== bn) return an < bn ? -1 : 1;
      continue;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  if (pa.pre.length === pb.pre.length) return 0;
  return pa.pre.length < pb.pre.length ? -1 : 1;
}

/** Parses standard `sha256sum` / `shasum -a 256` output into `<filename> -> <lowerHex64>`. */
export function parseSha256Sums(text) {
  const map = new Map();
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([a-fA-F0-9]{64})\s+[* ]?(.+)$/.exec(line);
    if (!m) throw new Error(`Malformed SHA256SUMS line: ${line}`);
    const digest = m[1].toLowerCase();
    const name = m[2].replace(/^\.\//, "").trim();
    if (!name || name.includes("/") || name.includes("\\") || name.includes("\0")) {
      throw new Error(`Unsafe filename in SHA256SUMS: ${name}`);
    }
    if (map.has(name) && map.get(name) !== digest) {
      throw new Error(`Conflicting checksum entries for ${name}`);
    }
    map.set(name, digest);
  }
  return map;
}

/** Required/optional release asset keys for `(platform, arch)`. */
export function platformReleaseAssets(platform = process.platform, arch = process.arch) {
  if (platform === "darwin") {
    return ["app", `guest-darwin-${arch}`, `qemu-darwin-${arch}`, `helpers-darwin-${arch}`];
  }
  if (platform === "linux") {
    return ["app", `guest-linux-${arch}`, `helpers-linux-${arch}`];
  }
  if (platform === "win32") {
    return ["app", `wsl-${arch}`];
  }
  throw new Error(`Unsupported platform: ${platform}-${arch}`);
}
function storageRoots(env) {
  const fallback = defaultDataDirForBrand(undefined, process.platform, env, env.HOME || undefined);
  return [...new Set([fallback, env.UNSWITCH_DATA_DIR?.trim()].filter(Boolean).map(p => path.resolve(p)))];
}

// Resolve existing ancestors even when the installer is about to create the leaf.
function physicalPath(file) {
  const absolute = path.resolve(file);
  let probe = absolute;
  while (!fs.lstatSync(probe, { throwIfNoEntry: false })) {
    if (probe === path.dirname(probe)) throw new Error("Unavailable storage volume.");
    probe = path.dirname(probe);
  }
  const full = path.join(fs.realpathSync(probe), path.relative(probe, absolute));
  return process.platform === "linux" ? full : full.toLowerCase();
}

export function assertSeparateInstall(installRoot, env = process.env) {
  const install = physicalPath(installRoot);
  if (fs.lstatSync(path.join(installRoot, "broker-private"), { throwIfNoEntry: false })) {
    throw new Error("Installation directory contains private Unswitch data.");
  }
  for (const data of storageRoots(env)) {
    const user = physicalPath(data);
    if ([path.relative(user, install), path.relative(install, user)].some(p =>
      !path.isAbsolute(p) && p !== ".." && !p.startsWith(".." + path.sep))) {
      throw new Error("Unswitch installation and data directories overlap. Choose a separate code directory.");
    }
  }
  for (const child of ["runtime", "releases", "src"]) {
    if (fs.lstatSync(path.join(installRoot, child), { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("Refusing a linked installation directory.");
    }
  }
}

/** Read only format markers and the authenticated release's declared readers.
 * Never execute a staging script to find out whether it can open the profile. */
export function requireStorageReader(stage, env = process.env, tree) {
  const formats = new Set();
  for (const data of storageRoots(env)) {
    const state = fs.lstatSync(path.join(data, "state.json"), { throwIfNoEntry: false });
    if (state?.isDirectory() || fs.lstatSync(path.join(data, "state.enc"), { throwIfNoEntry: false })) formats.add("2");
    const dir = path.join(data, "broker-private");
    const info = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!info) continue;
    if (!info.isDirectory()) throw new Error("Unsafe storage directory. Update cancelled.");
    for (const name of fs.readdirSync(dir)) {
      if (name === "storage.binding" || name.startsWith("storage-v2.setup-")) formats.add("2");
      const id = /^storage-v(\d+)$/.exec(name)?.[1];
      if (id) formats.add(id);
    }
  }
  if (!formats.size) return;
  const regular = file => {
    if (tree) return /^100(?:644|755) blob /.test(tree.git("ls-tree", tree.commit, "--", file));
    const target = path.join(stage, file);
    return fs.lstatSync(target, { throwIfNoEntry: false })?.isFile() &&
      fs.realpathSync(target) === path.join(fs.realpathSync(stage), file);
  };
  const readers = regular("package.json") && JSON.parse(tree
    ? tree.git("show", tree.commit + ":package.json")
    : fs.readFileSync(path.join(stage, "package.json"), "utf8")).unswitchStorageReaders;
  for (const format of formats) {
    const file = readers?.[format];
    if (typeof file !== "string" || !/^server\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:ts|mjs)$/.test(file) || !regular(file)) {
      throw new Error("This release cannot read the encrypted Unswitch profile. The current release was preserved.");
    }
  }
}

/** Resolve only a tag for a pinned build. A previous pin leaves HEAD detached. */
export function updateSourceCheckout(execFileSync, repo, version, env = process.env) {
  if (version && !isValidReleaseVersion(version)) throw new Error("Invalid source tag.");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  const tracking = !version && git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD";
  const ref = version ? "refs/tags/v" + version.replace(/^v/, "") + "^{commit}"
    : tracking ? "@{upstream}^{commit}" : "refs/remotes/origin/HEAD^{commit}";
  const commit = git("rev-parse", "--verify", ref);
  requireStorageReader(repo, env, { git, commit });
  if (tracking) {
    git("merge", "--ff-only", commit);
    return;
  }
  git("checkout", "--detach", commit);
  if (git("rev-parse", "HEAD") !== commit) throw new Error("Source checkout did not match the requested commit.");
}
const [action, dir, version] = process.argv.slice(2);
assertSeparateInstall("/opt/unswitch/app");
if (action === "checkout") updateSourceCheckout(execFileSync, dir, version);
if (action === "reader") requireStorageReader(dir);
JS
}
'@
# END generated verification helpers

function Get-VerifiedWslAsset($Meta, [string] $BaseUrl, [string] $WorkDir, [string] $WslKey, [string] $Notice) {
    $wslEntry = $Meta.Manifest.assets.$WslKey
    if (-not $wslEntry) {
        throw "Release manifest is missing required Windows WSL asset ($WslKey)."
    }
    $wslFile = [string]$wslEntry.file
    if ($wslFile -cne "unswitch-$WslKey.tar.gz" -or $wslEntry.sha256 -ne $Meta.Sums[$wslFile]) {
        throw 'Missing or conflicting WSL release asset.'
    }
    if ($wslFile -match '[/\\]|\.\.') { throw 'Unsafe archive filename.' }
    if (-not $Meta.Sums.ContainsKey($wslFile) -or $Meta.Sums[$wslFile] -notmatch '^[a-f0-9]{64}$') {
        throw "Missing or invalid SHA-256 entry for $wslFile."
    }
    $wslArchive = Join-Path $WorkDir $wslFile
    Write-Host $Notice.Replace('{file}', $wslFile)
    Get-RemoteFile "$BaseUrl/$wslFile" $wslArchive
    Assert-Sha256 $wslArchive $Meta.Sums[$wslFile]
    return $wslArchive
}

function Get-VerifiedNodeArchive([string] $Arch, [string] $WorkDir) {
    $nodeUrl = $NODE_LINUX_URLS[$Arch]
    $nodeSha = $NODE_LINUX_SHA256[$Arch]
    $nodeFile = Split-Path -Leaf $nodeUrl
    $nodeDest = Join-Path $WorkDir $nodeFile

    Write-Host "==> Downloading verified Node.js v$NODE_VERSION Linux runtime ($nodeFile)"
    Get-RemoteFile $nodeUrl $nodeDest
    Assert-Sha256 $nodeDest $nodeSha

    return $nodeDest
}

function Install-WslNode([string] $Archive) {
    Write-Host "==> Installing verified Node.js v$NODE_VERSION into Unswitch WSL 2 distribution"
    $nodeScript = @'
set -eu
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
work="$(mktemp -d /tmp/unswitch-node.XXXXXX)"
trap 'rm -rf "$work"' EXIT
tar -xJf - -C "$work"
node_root="$(find "$work" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
test -n "$node_root" && test -x "$node_root/bin/node"
test "$("$node_root/bin/node" --version)" = "v$1"
install -d -m 0755 -o root -g root /opt/unswitch/licenses /usr/local/lib/node_modules
install -m 0644 -o root -g root "$node_root/LICENSE" /opt/unswitch/licenses/Node-LICENSE
install -m 0755 -o root -g root "$node_root/bin/node" /usr/bin/node
install -d -m 0755 -o root -g root /usr/include/node
install -m 0644 -o root -g root "$node_root"/include/node/*.h /usr/include/node/
# Preserve unrelated global packages on an existing managed distro.
rm -rf /usr/local/lib/node_modules/npm
cp -a "$node_root/lib/node_modules/npm" /usr/local/lib/node_modules/npm
ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/bin/npm
ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/bin/npx
test "$(/usr/bin/node --version)" = "v$1"
/usr/bin/npm --version
'@
    Invoke-WslScript -User 'root' -Script $nodeScript -ScriptArgs @($NODE_VERSION) -StdinFile $Archive -ErrorMessage 'Failed installing Node.js inside WSL 2'
}

function Get-VerifiedBootstrapAssets([string] $Arch, [string] $WorkDir) {
    if (-not $UBUNTU_BASE_URLS.ContainsKey($Arch) -or -not $NODE_LINUX_URLS.ContainsKey($Arch)) {
        throw "Unsupported Windows architecture for local WSL 2 bootstrap: $Arch"
    }
    $rootfsUrl = $UBUNTU_BASE_URLS[$Arch]
    $rootfsSha = $UBUNTU_BASE_SHA256[$Arch]
    $rootfsFile = Split-Path -Leaf $rootfsUrl
    $rootfsDest = Join-Path $WorkDir $rootfsFile

    Write-Host "==> Downloading verified Ubuntu 24.04.5 WSL 2 base rootfs ($rootfsFile)"
    Get-RemoteFile $rootfsUrl $rootfsDest
    Assert-Sha256 $rootfsDest $rootfsSha

    return @{
        Rootfs = $rootfsDest
        Node   = (Get-VerifiedNodeArchive $Arch $WorkDir)
    }
}

function Format-WslArgs([string[]] $ArgsList) {
    return (($ArgsList | ForEach-Object {
        if ($_ -match '[\s"`\\]') { '"' + ($_ -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"' }
        elseif ($_.Length -eq 0) { '""' }
        else { $_ }
    }) -join ' ')
}

function Invoke-WslScript(
    [string] $User,
    [string] $Script,
    [string[]] $ScriptArgs = @(),
    [string] $StdinFile = '',
    [string] $ErrorMessage = 'WSL command failed'
) {
    $normalized = $Script -replace "`r`n", "`n"
    $wslArgs = @('-d', 'Unswitch', '-u', $User, '--exec', '/bin/sh', '-c', $normalized, '_')
    if ($ScriptArgs -and $ScriptArgs.Count -gt 0) {
        $wslArgs += $ScriptArgs
    }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $wslExe
    $psi.Arguments = Format-WslArgs $wslArgs
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $false
    $prevInputEncoding = $null
    if ($StdinFile) {
        $psi.RedirectStandardInput = $true
        try {
            $prevInputEncoding = [Console]::InputEncoding
            # Prevent .NET Framework Process.StandardInput from emitting a UTF-8 BOM into binary tar/gzip pipes.
            [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
        } catch {
            # Non-interactive/redirected console hosts may not expose a console handle; continue safely.
            $prevInputEncoding = $null
        }
    }
    try {
        $proc = [System.Diagnostics.Process]::Start($psi)
    } finally {
        if ($null -ne $prevInputEncoding) {
            try { [Console]::InputEncoding = $prevInputEncoding } catch {}
        }
    }
    try {
        if ($StdinFile) {
            $fs = [System.IO.File]::OpenRead($StdinFile)
            try {
                try { $fs.CopyTo($proc.StandardInput.BaseStream) } catch [System.IO.IOException] {}
            } finally {
                $fs.Dispose()
            }
            try { $proc.StandardInput.Close() } catch {}
        }
        $proc.WaitForExit()
        if ($proc.ExitCode -ne 0) {
            throw "$ErrorMessage (exit $($proc.ExitCode))."
        }
    } finally {
        $proc.Dispose()
    }
}

function Invoke-WslCapture([string[]] $WslArgs) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $wslExe
    $psi.Arguments = Format-WslArgs $WslArgs
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $proc = [System.Diagnostics.Process]::Start($psi)
    try {
        $errTask = $proc.StandardError.ReadToEndAsync()
        $stdout = $proc.StandardOutput.ReadToEnd()
        $stderr = $errTask.GetAwaiter().GetResult()
        $proc.WaitForExit()
        return @{
            ExitCode = $proc.ExitCode
            Stdout   = $stdout
            Stderr   = $stderr
        }
    } finally {
        $proc.Dispose()
    }
}

function Restart-InstalledLauncher([string] $ExePath) {
    # WSL does not have the Unix supervisor socket. Compare the marker written
    # after the native launcher's authenticated check with the pre-launch one.
    $readyProbe = @'
const fs = require("node:fs");
const root = fs.realpathSync("/opt/unswitch/app/current");
if (!fs.existsSync(root + "/cli/activate-install.mjs")) process.exit(3);
const version = JSON.parse(fs.readFileSync(root + "/package.json", "utf8")).version;
const marker = "/home/unswitch/.local/share/unswitch/broker-private/runtime-ready.json";
const st = fs.lstatSync(marker, { bigint: true, throwIfNoEntry: false });
if (st && (!st.isFile() || st.uid !== BigInt(process.getuid()) || (st.mode & 0o077n) || st.size > 4096n)) process.exit(1);
const stamp = st ? String(st.ino) + "/" + st.ctimeNs : "";
if (!process.argv[1]) {
  console.log(JSON.stringify({ root, version, stamp }));
} else {
  const before = JSON.parse(process.argv[1]);
  if (root !== before.root || !version || version !== before.version) process.exit(1);
  if (!st || stamp === before.stamp) process.exit(2);
  const ready = JSON.parse(fs.readFileSync(marker, "utf8"));
  if (!Number.isSafeInteger(ready.pid) || ready.pid < 2 || ready.version !== version ||
      !Number.isInteger(ready.port) || ready.port < 8787 || ready.port > 8796 || ready.filesReady !== true) process.exit(1);
  const proc = "/proc/" + ready.pid;
  if (fs.realpathSync(proc + "/cwd") !== root ||
      fs.readFileSync(proc + "/cmdline", "utf8") !== "/usr/bin/node\0--disable-sigusr1\0server/boot.mjs\0") process.exit(1);
}
'@
    $probe = @('-d', 'Unswitch', '-u', 'unswitch', '--exec', '/usr/bin/node', '--disable-sigusr1', '-e', $readyProbe)
    $before = Invoke-WslCapture $probe
    if ($before.ExitCode -ne 3 -and ($before.ExitCode -ne 0 -or -not $before.Stdout.Trim())) { throw 'Cannot inspect the installed WSL release.' }
    $launcher = Start-Process -FilePath $ExePath -ArgumentList '--background' -PassThru
    if ($before.ExitCode -eq 3) { throw 'The installed release was launched but is too old to verify file worker readiness.' }
    # Leave time for a storage upgrade and recovery code confirmation.
    $deadline = [DateTime]::UtcNow.AddMinutes(30)
    while (-not $launcher.HasExited -and [DateTime]::UtcNow -lt $deadline) {
        $check = Invoke-WslCapture ($probe + @($before.Stdout.Trim()))
        if ($check.ExitCode -eq 0 -and -not $launcher.HasExited) {
            Write-Host 'Unswitch restarted and verified the installed WSL runtime and file worker.'
            return
        }
        if ($check.ExitCode -ne 2) { break }
        Start-Sleep -Seconds 1
    }
    throw 'Unswitch was installed but the new runtime and file worker could not be verified. Check the Windows tray and any recovery prompt.'
}

function Ensure-WslConfHardened {
    $checkRes = Invoke-WslCapture @('-d', 'Unswitch', '-u', 'root', '--exec', '/bin/sh', '-c', "test ! -L /etc/wsl.conf && printf '%s\n' '[automount]' 'enabled=false' 'mountFsTab=false' '[interop]' 'enabled=false' 'appendWindowsPath=false' '[network]' 'generateResolvConf=true' '[user]' 'default=unswitch' | cmp -s - /etc/wsl.conf")
    if ($checkRes.ExitCode -eq 0) {
        return
    }
    $updateCmd = "test ! -L /etc/wsl.conf && printf '%s\n' '[automount]' 'enabled=false' 'mountFsTab=false' '[interop]' 'enabled=false' 'appendWindowsPath=false' '[network]' 'generateResolvConf=true' '[user]' 'default=unswitch' > /etc/wsl.conf && chown root:root /etc/wsl.conf && chmod 0644 /etc/wsl.conf"
    $updRes = Invoke-WslCapture @('-d', 'Unswitch', '-u', 'root', '--exec', '/bin/sh', '-c', $updateCmd)
    if ($updRes.ExitCode -ne 0) {
        $detail = ($updRes.Stderr + "`n" + $updRes.Stdout).Trim()
        if ($detail) { Write-Host $detail }
        throw "Failed updating /etc/wsl.conf in Unswitch WSL 2 distribution (exit $($updRes.ExitCode))."
    }
    & $wslExe --terminate Unswitch
    if ($LASTEXITCODE -ne 0) {
        throw 'Failed terminating Unswitch WSL 2 distribution after updating /etc/wsl.conf.'
    }
}

function Assert-WslGondolinReady([string] $ErrorMessage = 'Unswitch WSL 2 isolation readiness check failed') {
    $res = Invoke-WslCapture @('-d', 'Unswitch', '-u', 'unswitch', '--exec', '/usr/local/libexec/unswitch-gondolin', '--status')
    if ($res.ExitCode -ne 0) {
        $detail = ($res.Stderr + "`n" + $res.Stdout).Trim()
        if ($detail) { Write-Host $detail }
        throw "$ErrorMessage (exit $($res.ExitCode))."
    }
    Write-Host '==> Verified Unswitch WSL 2 isolation and guest runtime'
}

function Test-WslGuestParity {
    # Resolve current before starting Node so older tagged verifiers also run their CLI check.
    $verify = 'cd -P /opt/unswitch/app/current && exec /usr/bin/node --disable-sigusr1 server/guest/verify-bundle.mjs /opt/unswitch/guest'
    $result = Invoke-WslCapture @('-d', 'Unswitch', '-u', 'unswitch', '--exec', '/bin/sh', '-ec', $verify)
    return ($result.ExitCode -eq 0)
}

function Sync-WslGuestRuntime([string] $AppArchivePath = '', [string] $SourceRef = '') {
    Write-Host '==> Building and sealing Unswitch WSL 2 guest runtime'
    $modeArg = if ($AppArchivePath) { '__STDIN__' } elseif ($SourceRef) { $SourceRef } else { '__HEAD__' }
    $guestSyncScript = @'
set -eu
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export DEBIAN_FRONTEND=noninteractive
mode="${1:-__STDIN__}"

missing_pkgs=""
command -v lz4 >/dev/null 2>&1 || missing_pkgs="$missing_pkgs lz4"
command -v cpio >/dev/null 2>&1 || missing_pkgs="$missing_pkgs cpio"
command -v mke2fs >/dev/null 2>&1 || missing_pkgs="$missing_pkgs e2fsprogs"
command -v patch >/dev/null 2>&1 || missing_pkgs="$missing_pkgs patch"
command -v cc >/dev/null 2>&1 || missing_pkgs="$missing_pkgs build-essential"
command -v pkg-config >/dev/null 2>&1 || missing_pkgs="$missing_pkgs pkg-config"
command -v curl >/dev/null 2>&1 || missing_pkgs="$missing_pkgs curl"
command -v git >/dev/null 2>&1 || missing_pkgs="$missing_pkgs git"
command -v tar >/dev/null 2>&1 || missing_pkgs="$missing_pkgs tar"
command -v xz >/dev/null 2>&1 || missing_pkgs="$missing_pkgs xz-utils"
command -v pkill >/dev/null 2>&1 || missing_pkgs="$missing_pkgs procps"
if [ -n "$missing_pkgs" ]; then
  apt-get update
  apt-get install -y --no-install-recommends $missing_pkgs
  rm -rf /var/lib/apt/lists/*
fi

work="$(mktemp -d /tmp/unswitch-guest-sync.XXXXXX)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/src"
if [ "$mode" = "__STDIN__" ]; then
  tar -xzf - -C "$work/src"
else
  /usr/bin/git clone https://github.com/unswitch-agent/unswitch.git "$work/src"
  if [ "$mode" != "__HEAD__" ]; then
    commit="$(/usr/bin/git -C "$work/src" rev-parse --verify "refs/tags/v${mode#v}^{commit}")"
    /usr/bin/git -C "$work/src" checkout --detach "$commit"
    test "$(/usr/bin/git -C "$work/src" rev-parse HEAD)" = "$commit"
  fi
fi

install -d -m 0755 /usr/local/libexec /opt/unswitch/licenses
install -m 0755 -o root -g root "$work/src/packaging/windows/wsl-controller" /usr/local/libexec/unswitch-gondolin
install -m 0755 -o root -g root "$work/src/packaging/windows/unswitch-wsl-start" /usr/local/libexec/unswitch-wsl-start
install -m 0644 -o root -g root "$work/src/server/guest/verify-bundle.mjs" /usr/local/libexec/unswitch-verify-bundle.mjs

case "$(uname -m)" in
  x86_64|amd64) node_arch="x64" ;;
  aarch64|arm64) node_arch="arm64" ;;
  *) echo "Unsupported WSL architecture: $(uname -m)" >&2; exit 1 ;;
esac

cd "$work/src"
ONNXRUNTIME_NODE_INSTALL_CUDA=skip /usr/bin/npm ci --ignore-scripts --no-audit --no-fund
revision="$(/usr/bin/node --input-type=module -e "import {revision} from './packaging/guest/revision.mjs'; console.log(revision)")"
gondolin_dir="$work/gondolin-src"
/usr/bin/git init -q "$gondolin_dir"
/usr/bin/git -C "$gondolin_dir" fetch --depth 1 https://github.com/earendil-works/gondolin.git "$revision"
/usr/bin/git -C "$gondolin_dir" checkout --detach FETCH_HEAD

export GONDOLIN_BUILD_SOURCE="$gondolin_dir"
export ZIG_INSTALL_ROOT="$work/zig"
/usr/bin/env bash "$gondolin_dir/scripts/install-zig.sh" 0.17.0

# Install Ubuntu signed rustup package instead of unverified `curl | sh` as root.
if ! command -v rustup >/dev/null 2>&1; then
  apt-get update && apt-get install -y --no-install-recommends rustup && rm -rf /var/lib/apt/lists/*
fi
export RUSTUP_HOME="$work/rustup"
export CARGO_HOME="$work/cargo"
rustup toolchain install 1.95.0 --profile minimal --no-self-update
export RUSTUP_TOOLCHAIN=1.95.0
export XDG_CACHE_HOME="$work/xdg-cache"

/usr/bin/npm run build:guest
bundle_src="$work/src/server/guest/build/linux-$node_arch"
/usr/bin/node --disable-sigusr1 /usr/local/libexec/unswitch-verify-bundle.mjs --sealed "$bundle_src"

rm -rf /opt/unswitch/guest.staging
cp -a "$bundle_src" /opt/unswitch/guest.staging
chown -R root:root /opt/unswitch/guest.staging
chmod -R a+rX,go-w /opt/unswitch/guest.staging
chmod 755 /opt/unswitch/guest.staging
rm -rf /opt/unswitch/guest
mv /opt/unswitch/guest.staging /opt/unswitch/guest
/usr/bin/node --disable-sigusr1 /usr/local/libexec/unswitch-verify-bundle.mjs --sealed /opt/unswitch/guest

cp -f "$work/src/LICENSE" /opt/unswitch/licenses/Unswitch-LICENSE
cp -f "$work/src/packaging/guest/THIRD_PARTY_NOTICES.txt" /opt/unswitch/licenses/GUEST_THIRD_PARTY_NOTICES.txt
cp -f "$work/src/packaging/mac/licenses/GPL-2.0.txt" /opt/unswitch/licenses/GPL-2.0.txt
cp -f "$work/src/packaging/mac/licenses/GPL-3.0.txt" /opt/unswitch/licenses/GPL-3.0.txt
cp -f "$work/src/packaging/mac/licenses/LGPL-3.0.txt" /opt/unswitch/licenses/LGPL-3.0.txt
chown -R root:root /opt/unswitch/licenses
chmod -R a+rX,go-w /opt/unswitch/licenses

printf '%s\n' '[automount]' 'enabled=false' 'mountFsTab=false' '[interop]' 'enabled=false' 'appendWindowsPath=false' '[network]' 'generateResolvConf=true' '[user]' 'default=unswitch' > /etc/wsl.conf
chown root:root /etc/wsl.conf
chmod 0644 /etc/wsl.conf
'@
    Invoke-WslScript -User 'root' -Script $guestSyncScript -ScriptArgs @($modeArg) -StdinFile $AppArchivePath -ErrorMessage 'Failed building Unswitch guest runtime inside WSL 2'
}

function Get-VerifiedLinuxGuestAsset($Meta, [string] $BaseUrl, [string] $WorkDir, [string] $Arch) {
    $guestKey = "guest-linux-$Arch"
    $guestEntry = $Meta.Manifest.assets.$guestKey
    if (-not $guestEntry) {
        throw "Release manifest is missing required Linux guest asset ($guestKey)."
    }
    $guestFile = [string]$guestEntry.file
    if ($guestFile -cne "unswitch-$guestKey.tar.gz" -or $guestEntry.sha256 -ne $Meta.Sums[$guestFile]) {
        throw 'Missing or conflicting Linux guest release asset.'
    }
    if ($guestFile -match '[/\\]|\.\.') { throw 'Unsafe archive filename.' }
    if (-not $Meta.Sums.ContainsKey($guestFile) -or $Meta.Sums[$guestFile] -notmatch '^[a-f0-9]{64}$') {
        throw "Missing or invalid SHA-256 entry for $guestFile."
    }
    $guestArchive = Join-Path $WorkDir $guestFile
    Write-Host "==> Downloading $guestFile (refreshing managed WSL 2 guest runtime)"
    Get-RemoteFile "$BaseUrl/$guestFile" $guestArchive
    Assert-Sha256 $guestArchive $Meta.Sums[$guestFile]
    Test-SafeTarArchive $guestArchive
    return $guestArchive
}

function Get-WslGuestCompatibilityStatus([string] $AppArchivePath) {
    $checkScript = @'
set -eu
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
work="$(mktemp -d /tmp/unswitch-guest-check.XXXXXX)"
trap 'rm -rf "$work"' EXIT
tar -xzf - -C "$work"
if ! /usr/bin/node --disable-sigusr1 "$work/server/guest/verify-bundle.mjs" /opt/unswitch/guest >/dev/null 2>&1; then
  exit 20
fi
if [ -f "$work/packaging/windows/wsl-controller" ] && ! cmp -s "$work/packaging/windows/wsl-controller" /usr/local/libexec/unswitch-gondolin; then
  exit 10
fi
if [ -f "$work/packaging/windows/unswitch-wsl-start" ] && ! cmp -s "$work/packaging/windows/unswitch-wsl-start" /usr/local/libexec/unswitch-wsl-start; then
  exit 10
fi
if [ -f "$work/server/guest/verify-bundle.mjs" ] && ! cmp -s "$work/server/guest/verify-bundle.mjs" /usr/local/libexec/unswitch-verify-bundle.mjs; then
  exit 10
fi
exit 0
'@
    $normalized = $checkScript -replace "`r`n", "`n"
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $wslExe
    $psi.Arguments = Format-WslArgs @('-d', 'Unswitch', '-u', 'unswitch', '--exec', '/bin/sh', '-c', $normalized, '_')
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.CreateNoWindow = $true
    $prevInputEncoding = $null
    try {
        $prevInputEncoding = [Console]::InputEncoding
        [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
    } catch {
        $prevInputEncoding = $null
    }
    try {
        $proc = [System.Diagnostics.Process]::Start($psi)
    } finally {
        if ($null -ne $prevInputEncoding) {
            try { [Console]::InputEncoding = $prevInputEncoding } catch {}
        }
    }
    try {
        $fs = [System.IO.File]::OpenRead($AppArchivePath)
        try {
            try { $fs.CopyTo($proc.StandardInput.BaseStream) } catch [System.IO.IOException] {}
        } finally {
            $fs.Dispose()
        }
        try { $proc.StandardInput.Close() } catch {}
        $proc.WaitForExit()
        return $proc.ExitCode
    } finally {
        $proc.Dispose()
    }
}

function Sync-WslRootLibexecFromArchive([string] $AppArchivePath) {
    Write-Host '==> Updating root-owned WSL 2 helper scripts'
    $script = @'
set -eu
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
work="$(mktemp -d /tmp/unswitch-libexec-sync.XXXXXX)"
trap 'rm -rf "$work"' EXIT
chmod 700 "$work"
tar -xzf - -C "$work"
rm -rf /opt/unswitch/libexec.rollback
mkdir -m 0755 /opt/unswitch/libexec.rollback
chown root:root /opt/unswitch/libexec.rollback
for f in unswitch-gondolin unswitch-wsl-start unswitch-verify-bundle.mjs; do
  if [ -e "/usr/local/libexec/$f" ]; then cp -a "/usr/local/libexec/$f" "/opt/unswitch/libexec.rollback/$f"; fi
done
install -d -m 0755 -o root -g root /usr/local/libexec /opt/unswitch/licenses
if [ -f "$work/packaging/windows/wsl-controller" ]; then
  install -m 0755 -o root -g root "$work/packaging/windows/wsl-controller" /usr/local/libexec/unswitch-gondolin
fi
if [ -f "$work/packaging/windows/unswitch-wsl-start" ]; then
  install -m 0755 -o root -g root "$work/packaging/windows/unswitch-wsl-start" /usr/local/libexec/unswitch-wsl-start
fi
if [ -f "$work/server/guest/verify-bundle.mjs" ]; then
  install -m 0644 -o root -g root "$work/server/guest/verify-bundle.mjs" /usr/local/libexec/unswitch-verify-bundle.mjs
fi
if [ -f "$work/LICENSE" ]; then
  install -m 0644 -o root -g root "$work/LICENSE" /opt/unswitch/licenses/Unswitch-LICENSE
fi
'@
    Invoke-WslScript -User 'root' -Script $script -StdinFile $AppArchivePath -ErrorMessage 'Failed updating WSL 2 helper scripts'
    Assert-WslGondolinReady 'Unswitch WSL 2 isolation readiness check failed after updating WSL helpers'
}

function Install-WslPrebuiltGuest([string] $GuestArchivePath, [string] $AppArchivePath, [string] $Arch) {
    Write-Host '==> Installing verified prebuilt WSL 2 guest runtime'
    Test-SafeTarArchive $GuestArchivePath
    $stageGuestScript = @'
set -eu
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
node_arch="$1"
work="$(mktemp -d /tmp/unswitch-guest-stage.XXXXXX)"
trap 'rm -rf "$work"' EXIT
chmod 700 "$work"
tar -xzf - -C "$work"
src="$work/linux-$node_arch"
test -d "$src" && test ! -L "$src"
test -x "$src/gondolind" && test -f "$src/release.json"
rm -rf /opt/unswitch/guest.staging /opt/unswitch/guest.staging.licenses
cp -a "$src" /opt/unswitch/guest.staging
chown -R root:root /opt/unswitch/guest.staging
chmod -R a+rX,go-w /opt/unswitch/guest.staging
chmod 755 /opt/unswitch/guest.staging
mkdir -m 0700 /opt/unswitch/guest.staging.licenses
chown root:root /opt/unswitch/guest.staging.licenses
for lic in THIRD_PARTY_NOTICES.txt GPL-2.0.txt GPL-3.0.txt LGPL-3.0.txt; do
  if [ -f "$work/$lic" ]; then
    install -m 0644 -o root -g root "$work/$lic" "/opt/unswitch/guest.staging.licenses/$lic"
  fi
done
'@
    Invoke-WslScript -User 'root' -Script $stageGuestScript -ScriptArgs @($Arch) -StdinFile $GuestArchivePath -ErrorMessage 'Failed staging prebuilt WSL 2 guest runtime'

    $swapGuestScript = @'
set -eu
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
work="$(mktemp -d /tmp/unswitch-guest-swap.XXXXXX)"
cleanup() {
  rm -rf "$work"
}
trap cleanup EXIT
chmod 700 "$work"
tar -xzf - -C "$work"
if ! /usr/bin/node --disable-sigusr1 "$work/server/guest/verify-bundle.mjs" --sealed /opt/unswitch/guest.staging || \
   ! /usr/bin/node --disable-sigusr1 "$work/server/guest/verify-bundle.mjs" /opt/unswitch/guest.staging; then
  rm -rf /opt/unswitch/guest.staging /opt/unswitch/guest.staging.licenses
  echo "Staged prebuilt guest failed integrity or source-parity verification." >&2
  exit 1
fi
rm -rf /opt/unswitch/guest.rollback /opt/unswitch/libexec.rollback
mkdir -m 0755 /opt/unswitch/libexec.rollback
chown root:root /opt/unswitch/libexec.rollback
for f in unswitch-gondolin unswitch-wsl-start unswitch-verify-bundle.mjs; do
  if [ -e "/usr/local/libexec/$f" ]; then cp -a "/usr/local/libexec/$f" "/opt/unswitch/libexec.rollback/$f"; fi
done
if [ -d /opt/unswitch/guest ]; then
  mv /opt/unswitch/guest /opt/unswitch/guest.rollback
fi
mv /opt/unswitch/guest.staging /opt/unswitch/guest
install -d -m 0755 -o root -g root /usr/local/libexec /opt/unswitch/licenses
if [ -f "$work/packaging/windows/wsl-controller" ]; then
  install -m 0755 -o root -g root "$work/packaging/windows/wsl-controller" /usr/local/libexec/unswitch-gondolin
fi
if [ -f "$work/packaging/windows/unswitch-wsl-start" ]; then
  install -m 0755 -o root -g root "$work/packaging/windows/unswitch-wsl-start" /usr/local/libexec/unswitch-wsl-start
fi
if [ -f "$work/server/guest/verify-bundle.mjs" ]; then
  install -m 0644 -o root -g root "$work/server/guest/verify-bundle.mjs" /usr/local/libexec/unswitch-verify-bundle.mjs
fi
if [ -f "$work/LICENSE" ]; then
  install -m 0644 -o root -g root "$work/LICENSE" /opt/unswitch/licenses/Unswitch-LICENSE
fi
if [ -f /opt/unswitch/guest.staging.licenses/THIRD_PARTY_NOTICES.txt ]; then
  install -m 0644 -o root -g root /opt/unswitch/guest.staging.licenses/THIRD_PARTY_NOTICES.txt /opt/unswitch/licenses/GUEST_THIRD_PARTY_NOTICES.txt
fi
for lic in GPL-2.0.txt GPL-3.0.txt LGPL-3.0.txt; do
  if [ -f "/opt/unswitch/guest.staging.licenses/$lic" ]; then
    install -m 0644 -o root -g root "/opt/unswitch/guest.staging.licenses/$lic" "/opt/unswitch/licenses/$lic"
  fi
done
rm -rf /opt/unswitch/guest.staging.licenses
/usr/bin/node --disable-sigusr1 /usr/local/libexec/unswitch-verify-bundle.mjs --sealed /opt/unswitch/guest
'@
    Invoke-WslScript -User 'root' -Script $swapGuestScript -StdinFile $AppArchivePath -ErrorMessage 'Failed verifying and activating prebuilt WSL 2 guest runtime'
    Assert-WslGondolinReady 'Unswitch WSL 2 isolation readiness check failed after prebuilt guest refresh'
}

function Restore-WslPrebuiltGuestRollback {
    $rollbackScript = @'
set -eu
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
if [ -d /opt/unswitch/guest.rollback ]; then
  rm -rf /opt/unswitch/guest
  mv /opt/unswitch/guest.rollback /opt/unswitch/guest
fi
if [ -d /opt/unswitch/libexec.rollback ]; then
  for f in unswitch-gondolin unswitch-wsl-start unswitch-verify-bundle.mjs; do
    if [ -e "/opt/unswitch/libexec.rollback/$f" ]; then
      mode=0755
      if [ "$f" = "unswitch-verify-bundle.mjs" ]; then mode=0644; fi
      install -m "$mode" -o root -g root "/opt/unswitch/libexec.rollback/$f" "/usr/local/libexec/$f"
    fi
  done
  rm -rf /opt/unswitch/libexec.rollback
fi
rm -rf /opt/unswitch/guest.staging /opt/unswitch/guest.staging.licenses
'@
    try {
        Invoke-WslScript -User 'root' -Script $rollbackScript -ErrorMessage 'Failed restoring previous WSL 2 guest runtime'
    } catch {
        Write-Warning "Failed restoring previous WSL 2 guest runtime: $($_.Exception.Message)"
    }
}

function Clear-WslPrebuiltGuestRollback {
    $cleanupScript = @'
set -eu
rm -rf /opt/unswitch/guest.rollback /opt/unswitch/libexec.rollback /opt/unswitch/guest.staging /opt/unswitch/guest.staging.licenses
'@
    try {
        Invoke-WslScript -User 'root' -Script $cleanupScript -ErrorMessage 'Failed cleaning WSL 2 guest rollback staging'
    } catch {
        Write-Warning "Could not clean WSL 2 guest rollback staging: $($_.Exception.Message)"
    }
}

function Test-ExistingWindowsKeys {
    # Include hidden, inaccessible and legacy entries. An unreadable tree must stop setup.
    return [bool](Get-ChildItem -LiteralPath $appData -Force -ErrorAction Stop | Where-Object {
        $_.Name -in @('vault.key.dpapi', 'storage-keys')
    })
}

function Remove-FailedWslImport {
    # Ask whether a profile exists, not whether it is missing: if no program of the image can start, WSL exits with 1, as `test` does.
    if (Test-ExistingWindowsKeys) { return }
    $found = Invoke-WslCapture @('-d', 'Unswitch', '-u', 'root', '--exec', '/usr/bin/test', '-e', '/home/unswitch/.local/share/unswitch')
    if ($found.ExitCode -eq 0) { return }
    $removed = Invoke-WslCapture @('--unregister', 'Unswitch')
    if ($removed.ExitCode -eq 0) {
        Write-Host "==> Removed the unfinished 'Unswitch' WSL 2 distribution"
    } else {
        Write-Warning "The unfinished 'Unswitch' WSL 2 distribution is still there. Before you try again, run: wsl --unregister Unswitch"
    }
}

# After a restart, Windows starts this copy of the installer once (see Register-SetupAfterRestart).
$continueFile = Join-Path $appData 'continue-setup.ps1'
$resumed = $PSCommandPath -and (Split-Path -Leaf $PSCommandPath) -eq 'continue-setup.ps1'

function Test-WslReady {
    try { & $wslExe --status > $null 2>&1 } catch { return $false }
    # Until the restart that completes its installation, WSL reports success, but the service that runs WSL 2 is missing.
    return $LASTEXITCODE -eq 0 -and [bool](Get-Service -Name 'vmcompute' -ErrorAction SilentlyContinue)
}

function Read-YesNo([string] $Question) {
    # Never take silence for a yes if nobody can see the question or answer it.
    if ([Console]::IsInputRedirected -or [Console]::IsOutputRedirected) { return $false }
    while ($true) {
        $answer = "$(Read-Host "$Question (y/n)")".Trim()
        if ($answer -in @('y', 'yes')) { return $true }
        if ($answer -in @('n', 'no')) { return $false }
    }
}

function Register-SetupAfterRestart {
    if (-not $PSCommandPath -or $LocalRepo -or $WslRootfs -or $explicitReleaseBase) { return $false }
    $shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $command = "`"$shell`" -NoProfile -ExecutionPolicy Bypass -NoExit -File `"$continueFile`""
    if ($Version) { $command += " -Version $Version" }
    if ($FromSource) { $command += ' -FromSource' }
    if ($NoDesktopShortcut) { $command += ' -NoDesktopShortcut' }
    # Windows ignores longer RunOnce commands.
    if ($command.Length -gt 260) { return $false }
    Copy-Item -LiteralPath $PSCommandPath -Destination $continueFile -Force
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce'
    if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key | Out-Null }
    Set-ItemProperty -LiteralPath $key -Name 'UnswitchSetup' -Value $command
    return $true
}

# Returns false if Windows has to restart first.
function Initialize-Wsl {
    if (Test-WslReady) { return $true }
    if ($resumed) {
        throw 'WSL 2 is still not ready. In the Start menu, choose Restart, not Shut down. If that does not help, turn on virtualization in the BIOS or UEFI settings of this PC. Then run the install command again.'
    }
    $manual = 'To install it yourself, run `wsl --install --no-distribution` in an Administrator terminal, restart Windows, and run the install command again.'
    Write-Host 'Unswitch needs WSL 2, a part of Windows that runs Linux programs. It is not ready on this PC.'
    if (-not (Read-YesNo 'Install it now? Windows will ask for administrator permission, and the PC may have to restart.')) {
        throw "Unswitch needs WSL 2. $manual"
    }
    Write-Host '==> Installing WSL 2 in a new window. This can take a few minutes.'
    try {
        $setup = Start-Process -FilePath $wslExe -ArgumentList '--install --no-distribution' -Verb RunAs -Wait -PassThru
    } catch {
        throw "WSL 2 was not installed, because Windows did not get administrator permission. $manual"
    }
    if ($setup.ExitCode -notin @($null, 0, 3010)) { throw "WSL 2 could not be installed (exit $($setup.ExitCode)). $manual" }
    if (Test-WslReady) { return $true }

    $next = if (Register-SetupAfterRestart) { 'The installation of Unswitch continues when you sign in again.' } else { 'After that, run the install command again.' }
    Write-Host "WSL 2 is installed, and Windows has to restart to turn it on. $next"
    if (Read-YesNo 'Restart now? Save your work in other apps first.') {
        try { Restart-Computer -ErrorAction Stop } catch { Write-Warning 'Windows did not restart. Choose Restart in the Start menu.' }
    } else {
        Write-Host 'When you are ready, choose Restart in the Start menu, not Shut down.'
    }
    return $false
}

$assetStage = ''
try {
    if ($resumed) {
        Remove-Item -LiteralPath $continueFile -Force -ErrorAction SilentlyContinue
        Write-Host '==> Continuing the installation of Unswitch'
        # Wi-Fi may still be connecting right after signing in.
        foreach ($attempt in 1..30) {
            try { [void][Net.Dns]::GetHostEntry('github.com'); break } catch { Start-Sleep -Seconds 2 }
        }
    }
    if (-not (Initialize-Wsl)) { return }
    $existingDistros = ((& $wslExe -l -q 2>$null) -replace '\x00', '') -replace '^\uFEFF', '' | ForEach-Object { $_.Trim() } | Where-Object { $_ }
    if ($LASTEXITCODE -ne 0) { throw 'Cannot verify the registered WSL distributions. No profile was created.' }
    $needWslImport = $existingDistros -notcontains 'Unswitch'
    if ($needWslImport -and ((Test-ExistingWindowsKeys) -or (Get-ChildItem -LiteralPath $wslDir -Force -ErrorAction Stop))) {
        throw 'Existing Unswitch keys or WSL files found. Restore the original distribution before installing.'
    }
    $wslKey = "wsl-$arch"
    $wslArchive = ''
    $appArchive = ''
    $relVer = ''
    $installMode = 'archive'
    $releaseMeta = $null
    $bootstrapWslFromBase = $false
    $bootstrapAssets = $null
    $createdNewWslDistro = $false

    if ($LocalRepo) {
        if (-not (Test-Path -LiteralPath $LocalRepo -PathType Container)) {
            throw "Local repo directory not found: $LocalRepo"
        }
        $localRepoPath = (Resolve-Path -LiteralPath $LocalRepo).Path
        $pkgPath = Join-Path $localRepoPath 'package.json'
        $cliPath = Join-Path $localRepoPath 'cli\unswitch.mjs'
        if (-not (Test-Path -LiteralPath $pkgPath -PathType Leaf) -or -not (Test-Path -LiteralPath $cliPath -PathType Leaf)) {
            throw "Directory does not look like an Unswitch repository: $localRepoPath"
        }
        $pkg = Get-Content -LiteralPath $pkgPath -Raw | ConvertFrom-Json
        $relVer = Assert-ReleaseVersion ([string]$pkg.version)
        $installMode = 'local-repo'

        $appArchive = Join-Path $scratch "unswitch-local-$relVer.tar.gz"
        Write-Host "==> Packing clean Unswitch archive from local repository: $localRepoPath"
        $tarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
        & $tarExe `
            --exclude=.git `
            --exclude=.claude `
            --exclude=node_modules `
            --exclude=.cache `
            --exclude=.data `
            '--exclude=.data-*' `
            --exclude=data `
            --exclude=.env `
            '--exclude=.env.*' `
            '--exclude=*.pem' `
            '--exclude=*.key' `
            '--exclude=vault.enc' `
            '--exclude=vault.key' `
            '--exclude=vault.key.dpapi' `
            '--exclude=*.dpapi' `
            '--exclude=storage-keys' `
            '--exclude=*.vhdx' `
            '--exclude=.DS_Store' `
            --exclude=release `
            --exclude=coverage `
            --exclude=packaging/mac/build `
            --exclude=packaging/windows/build `
            --exclude=packaging/qemu/build `
            --exclude=server/guest/build `
            --exclude=server/files/build `
            --exclude=server/disclosure/build `
            --exclude=server/local-llm/build `
            --exclude=rust/target `
            '--exclude=^marketing' `
            -czf $appArchive -C $localRepoPath .
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $appArchive)) {
            throw 'Failed to pack archive from local repository.'
        }

        if ($needWslImport) {
            $localWslArchive = Join-Path $localRepoPath "packaging\windows\build\unswitch-wsl-$arch.tar.gz"
            if ($WslRootfs) {
                $wslArchive = $WslRootfs
            } elseif (Test-Path -LiteralPath $localWslArchive -PathType Leaf) {
                Write-Host "==> Using local WSL 2 runtime archive: $localWslArchive"
                $wslArchive = $localWslArchive
            } elseif ($explicitReleaseBase) {
                $releaseMeta = Get-ReleaseMetadata $ReleaseBase $scratch $Version
                $wslArchive = Get-VerifiedWslAsset $releaseMeta $ReleaseBase $scratch $wslKey '==> Downloading {file} (one-time WSL 2 runtime setup; app code comes from local repository)'
            } else {
                Write-Host '==> No prebuilt WSL 2 runtime archive found locally; bootstrapping Unswitch WSL 2 from verified Ubuntu 24.04.5 + local repo'
                $bootstrapWslFromBase = $true
                $bootstrapAssets = Get-VerifiedBootstrapAssets $arch $scratch
                $wslArchive = $bootstrapAssets.Rootfs
            }
        }
    } elseif ($FromSource) {
        $installMode = 'from-source'
        if ($Version) {
            $relVer = Assert-ReleaseVersion $Version
        }
        if ($needWslImport) {
            if ($WslRootfs) {
                $wslArchive = $WslRootfs
            } elseif ($explicitReleaseBase) {
                $releaseMeta = Get-ReleaseMetadata $ReleaseBase $scratch $Version
                $wslArchive = Get-VerifiedWslAsset $releaseMeta $ReleaseBase $scratch $wslKey '==> Downloading {file} (one-time WSL 2 runtime setup)'
            } else {
                try {
                    $releaseMeta = Get-ReleaseMetadata $ReleaseBase $scratch $Version
                    $wslArchive = Get-VerifiedWslAsset $releaseMeta $ReleaseBase $scratch $wslKey '==> Downloading {file} (one-time WSL 2 runtime setup)'
                } catch {
                    Write-Host '==> Prebuilt WSL 2 release archive not available; bootstrapping Unswitch WSL 2 from verified Ubuntu 24.04.5 + source'
                    $bootstrapWslFromBase = $true
                    $bootstrapAssets = Get-VerifiedBootstrapAssets $arch $scratch
                    $wslArchive = $bootstrapAssets.Rootfs
                }
            }
        }
    } else {
        $releaseMeta = Get-ReleaseMetadata $ReleaseBase $scratch $Version
        $relVer = $releaseMeta.Version
        $appEntry = $releaseMeta.Manifest.assets.app
        $wslEntry = $releaseMeta.Manifest.assets.$wslKey
        if (-not $appEntry -or -not $wslEntry) {
            throw "Release manifest is missing required Windows assets (app, $wslKey)."
        }
        $appFile = [string]$appEntry.file
        if ($appFile -cne "unswitch-app-v$relVer.tar.gz" -or $appEntry.sha256 -ne $releaseMeta.Sums[$appFile]) {
            throw 'Missing or conflicting application release asset.'
        }
        if ($appFile -match '[/\\]|\.\.') { throw 'Unsafe archive filename.' }
        if (-not $releaseMeta.Sums.ContainsKey($appFile) -or $releaseMeta.Sums[$appFile] -notmatch '^[a-f0-9]{64}$') {
            throw "Missing or invalid SHA-256 entry for $appFile."
        }

        $appArchive = Join-Path $scratch $appFile
        Write-Host "==> Downloading $appFile"
        Get-RemoteFile "$ReleaseBase/$appFile" $appArchive
        Assert-Sha256 $appArchive $releaseMeta.Sums[$appFile]

        if ($needWslImport) {
            $wslArchive = if ($WslRootfs) { $WslRootfs } else {
                Get-VerifiedWslAsset $releaseMeta $ReleaseBase $scratch $wslKey '==> Downloading {file} (one-time WSL 2 runtime setup)'
            }
        }
    }

    # The app archive has no native programs. Without this one, local AI models and
    # the private-data check cannot run. Releases before it was published lack it.
    $helpersArchive = $null
    if ($installMode -eq 'archive') {
        $helpersKey = "helpers-linux-$arch"
        if ($releaseMeta.Manifest.assets.$helpersKey) {
            $helpersArchive = Get-VerifiedWslAsset $releaseMeta $ReleaseBase $scratch $helpersKey '==> Downloading {file} (local AI model programs)'
            Test-SafeTarArchive $helpersArchive
        } else {
            Write-Warning 'This release has no local AI model programs for Windows. Local models will be unavailable.'
        }
    }

    # Stop only this installation's tray after verifying downloads. The same
    # executable also hosts offline storage commands which must not be killed.
    $launcherPath = Join-Path $binDir 'Unswitch.exe'
    $trays = @(Get-Process -Name 'Unswitch' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $launcherPath })
    foreach ($tray in $trays) {
        $command = (Get-CimInstance Win32_Process -Filter "ProcessId = $($tray.Id)").CommandLine
        if (-not $command -or $command -match '--storage') { throw 'Finish Unswitch storage maintenance and retry the installation.' }
    }
    foreach ($tray in $trays) {
        Stop-Process -InputObject $tray -Force
        if (-not $tray.WaitForExit(10000)) { throw 'The previous Unswitch tray did not stop.' }
    }
    if (-not $needWslImport) {
        $stopRuntime = @'
set -eu
boot='^/usr/bin/node --disable-sigusr1 server/boot[.]mjs$'
/usr/bin/pkill -TERM -f "$boot" || [ "$?" -eq 1 ]
for i in $(seq 1 100); do
  /usr/bin/pgrep -f "$boot" >/dev/null || { [ "$?" -eq 1 ] && exit 0; exit 1; }
  sleep 0.1
done
exit 1
'@
        Invoke-WslScript -User 'unswitch' -Script $stopRuntime -ErrorMessage 'The previous WSL runtime did not stop'
    }

    if ($needWslImport) {
        if ((Test-ExistingWindowsKeys) -or (Get-ChildItem -LiteralPath $wslDir -Force -ErrorAction Stop)) {
            throw 'Detected an existing Unswitch profile. Restore it before importing a new distribution.'
        }
        Write-Host "==> Importing managed 'Unswitch' WSL 2 distribution"
        & $wslExe --import Unswitch $wslDir $wslArchive --version 2
        if ($LASTEXITCODE -ne 0) { throw 'WSL 2 import failed.' }
        $createdNewWslDistro = $true
    } else {
        Write-Host "==> Keeping existing 'Unswitch' WSL 2 distribution and user data"
    }

    try {
        if ($bootstrapWslFromBase) {
            $qemuPkg = if ($arch -eq 'arm64') { 'qemu-system-arm' } else { 'qemu-system-x86' }
            Write-Host '==> Provisioning Unswitch WSL 2 runtime dependencies (one-time setup)'
            $phase1Script = @'
set -eu
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export DEBIAN_FRONTEND=noninteractive
qemu_pkg="$1"
apt-get update
apt-get install -y --no-install-recommends "$qemu_pkg" ipxe-qemu qemu-utils openssl ca-certificates bubblewrap git curl tar xz-utils procps lz4 cpio e2fsprogs kmod patch build-essential pkg-config
rm -rf /var/lib/apt/lists/*
if ! id -u unswitch >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash unswitch
fi
if getent group kvm >/dev/null; then
  usermod -aG kvm unswitch
fi
install -d -m 0755 -o unswitch -g unswitch /opt/unswitch/app
install -d -m 0755 -o root -g root /opt/unswitch/licenses /usr/local/libexec
'@
            Invoke-WslScript -User 'root' -Script $phase1Script -ScriptArgs @($qemuPkg) -ErrorMessage 'Failed installing WSL 2 runtime packages'

            Install-WslNode $bootstrapAssets.Node

            if ($installMode -eq 'local-repo') {
                Sync-WslGuestRuntime -AppArchivePath $appArchive
            } else {
                $srcRef = if ($Version) { $Version } else { '__HEAD__' }
                Sync-WslGuestRuntime -SourceRef $srcRef
            }

            & $wslExe --terminate Unswitch
            if ($LASTEXITCODE -ne 0) { throw 'Failed terminating Unswitch WSL 2 distribution to apply /etc/wsl.conf.' }
        } else {
            Ensure-WslConfHardened
            # An existing distro can still have the Node version from an older installer.
            $installedNode = Invoke-WslCapture @('-d', 'Unswitch', '-u', 'unswitch', '--exec', '/usr/bin/node', '--version')
            $nodeHeaders = Invoke-WslCapture @('-d', 'Unswitch', '-u', 'unswitch', '--exec', '/usr/bin/test', '-s', '/usr/include/node/node_api.h')
            if ($installedNode.ExitCode -ne 0 -or $installedNode.Stdout.Trim() -ne "v$NODE_VERSION" -or $nodeHeaders.ExitCode -ne 0) {
                Install-WslNode (Get-VerifiedNodeArchive $arch $scratch)
            }
        }

        $firmwareTools = @'
set -eu
export PATH="/usr/sbin:/usr/bin:/sbin:/bin"
export DEBIAN_FRONTEND=noninteractive
if [ ! -s /usr/lib/ipxe/qemu/efi-virtio.rom ]; then
  apt-get -o Acquire::Retries=1 update
  apt-get install -y --no-install-recommends --no-remove ipxe-qemu
fi
test -s /usr/lib/ipxe/qemu/efi-virtio.rom
'@
        Invoke-WslScript -User 'root' -Script $firmwareTools -ErrorMessage 'Could not prepare QEMU network firmware'

        # Verify WSL distribution isolation & guest status
        Assert-WslGondolinReady 'Unswitch WSL 2 isolation readiness check failed'
    } catch {
        # Only roll back a verified import of this run with no local profile.
        # Never remove an orphaned disk or a user-supplied root filesystem.
        if ($createdNewWslDistro -and -not $WslRootfs -and -not $LocalRepo) { Remove-FailedWslImport }
        throw
    }

    # npm builds the file sandbox against the verified Node distribution inside WSL.
    $filterTools = @'
set -eu
export PATH="/usr/sbin:/usr/bin:/sbin:/bin"
export DEBIAN_FRONTEND=noninteractive
test -s /usr/include/node/node_api.h
if [ ! -x /usr/bin/cc ] || [ ! -s /usr/include/linux/seccomp.h ] || [ ! -s /usr/include/unistd.h ]; then
  apt-get -o Acquire::Retries=1 update
  apt-get install -y --no-install-recommends --no-remove gcc libc6-dev linux-libc-dev
fi
'@
    Invoke-WslScript -User 'root' -Script $filterTools -ErrorMessage 'Could not prepare the Linux file sandbox compiler'

    # A release brings its local AI model programs already built. Source needs a compiler for them.
    if ($installMode -ne 'archive') {
        $modelTools = @'
set -eu
export PATH="/usr/sbin:/usr/bin:/sbin:/bin"
export DEBIAN_FRONTEND=noninteractive
if [ ! -x /usr/bin/cmake ] || [ ! -x /usr/bin/make ] || [ ! -x /usr/bin/c++ ]; then
  apt-get -o Acquire::Retries=1 update
  apt-get install -y --no-install-recommends --no-remove cmake make g++
fi
'@
        try {
            Invoke-WslScript -User 'root' -Script $modelTools -ErrorMessage 'Could not prepare the compiler for local AI models'
        } catch {
            Write-Warning 'Local AI models and the private-data check need cmake, make and g++. Run setup again to add them.'
        }
    }

    # Upgrade an older managed image or a source bootstrap. Keep ordinary
    # startup available offline. Sensitive tools refuse to run without FUSE.
    $privateTools = @'
set -eu
export PATH="/usr/sbin:/usr/bin:/sbin:/bin"
export DEBIAN_FRONTEND=noninteractive
if [ ! -x /usr/bin/gocryptfs ] || [ ! -x /usr/bin/fusermount3 ]; then
  apt-get -o Acquire::Retries=1 update
  apt-get install -y --no-install-recommends --no-remove gocryptfs fuse3
fi
test -c /dev/fuse
'@
    try {
        Invoke-WslScript -User 'root' -Script $privateTools -ErrorMessage 'Encrypted tool storage unavailable'
    } catch {
        Write-Warning 'Private tools require gocryptfs, fuse3 and /dev/fuse. Repair the WSL installation to enable them.'
    }

    # Hosted Browser is on by default. It builds its image with these, and the launcher loads
    # the virtualization modules of the WSL kernel with modprobe.
    $browserTools = @'
set -eu
export PATH="/usr/sbin:/usr/bin:/sbin:/bin"
export DEBIAN_FRONTEND=noninteractive
ready() {
  for tool in mke2fs debugfs lz4 cpio modprobe; do command -v "$tool" >/dev/null 2>&1 || return 1; done
}
if ! ready; then
  apt-get -o Acquire::Retries=1 update
  apt-get install -y --no-install-recommends --no-remove e2fsprogs lz4 cpio kmod
fi
ready
'@
    try {
        Invoke-WslScript -User 'root' -Script $browserTools -ErrorMessage 'Could not prepare Hosted Browser'
    } catch {
        Write-Warning 'Hosted Browser needs e2fsprogs, lz4, cpio and kmod in WSL. Run setup again to add them.'
    }

    Remove-Item -Path $stageBase -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Path $stageBase -Force | Out-Null

    if ($installMode -eq 'from-source') {
        $targetRef = if ($Version) { $Version } else { '' }
        $sourceShellScript = @'
set -eu
targetRef="${1:-}"
base="/opt/unswitch/app"
src="$base/src"
check_storage separate
mkdir -p "$base"
if [ -d "$src/.git" ]; then
  /usr/bin/git -C "$src" fetch --tags
  check_storage checkout "$src" "$targetRef"
else
  /usr/bin/git clone https://github.com/unswitch-agent/unswitch.git "$src"
  if [ -n "$targetRef" ]; then check_storage checkout "$src" "$targetRef"; fi
fi
check_storage reader "$src"
cd "$src"
if [ -f package-lock.json ]; then
  ONNXRUNTIME_NODE_INSTALL_CUDA=skip /usr/bin/npm ci --no-audit --no-fund
fi
if [ -d src ]; then
  /usr/bin/npm run build
fi
for helper in reviewer local-llm; do
  # Each takes minutes to compile, and the app works without them.
  if [ -x /usr/bin/cmake ]; then /usr/bin/npm run "build:$helper" || echo "Warning: could not build $helper. Continuing without it." >&2; fi
done
if [ -f package-lock.json ]; then
  # Reinstall instead of `npm prune`: npm 10 prunes the native @napi-rs/canvas package that renders PDFs.
  ONNXRUNTIME_NODE_INSTALL_CUDA=skip /usr/bin/npm ci --omit=dev --prefer-offline --no-audit --no-fund
fi
check_storage reader "$src"
/usr/bin/node -e '
  const fs = require("node:fs");
  const target = process.argv[1];
  const link = process.argv[2];
  const pkg = JSON.parse(fs.readFileSync(target + "/package.json", "utf8"));
  const v = String(pkg.version || "0.0.0").replace(/^v/, "").trim();
  const tmp = link + ".tmp." + process.pid;
  try { fs.rmSync(tmp, { force: true }); } catch {}
  fs.symlinkSync(target, tmp, "dir");
  fs.renameSync(tmp, link);
  if (fs.realpathSync(link) !== fs.realpathSync(target)) throw new Error("symlink check failed");
  fs.writeFileSync("/opt/unswitch/app/release.json", JSON.stringify({ version: v, source: "from-source", installedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") }) + "\n");
' "$src" "$base/current"
'@
        Write-Host '==> Building Unswitch from source inside WSL 2'
        $escapedSourceScript = (($storageGuard + "`n" + $sourceShellScript) -replace "`r`n", "`n")
        $psiSrc = New-Object System.Diagnostics.ProcessStartInfo
        $psiSrc.FileName = $wslExe
        $psiSrc.Arguments = Format-WslArgs @('-d', 'Unswitch', '-u', 'unswitch', '--exec', '/bin/sh', '-c', $escapedSourceScript, '_', $targetRef)
        $psiSrc.UseShellExecute = $false
        $psiSrc.CreateNoWindow = $false
        $procSrc = [System.Diagnostics.Process]::Start($psiSrc)
        try {
            $procSrc.WaitForExit()
            if ($procSrc.ExitCode -ne 0) { throw "Failed building Unswitch from source inside WSL 2 (exit $($procSrc.ExitCode))." }
        } finally {
            $procSrc.Dispose()
        }

        $tarStage = Join-Path $scratch 'src-launcher-assets.tar'
        $psiOut = New-Object System.Diagnostics.ProcessStartInfo
        $psiOut.FileName = $wslExe
        $psiOut.Arguments = '-d Unswitch -u unswitch --exec /bin/tar -cf - -C /opt/unswitch/app/current packaging/windows public/logo-symbol.png cli/ico.mjs'
        $psiOut.UseShellExecute = $false
        $psiOut.RedirectStandardOutput = $true
        $psiOut.CreateNoWindow = $true
        $procOut = [System.Diagnostics.Process]::Start($psiOut)
        try {
            $fsOut = [System.IO.File]::Create($tarStage)
            try { $procOut.StandardOutput.BaseStream.CopyTo($fsOut) } finally { $fsOut.Dispose() }
            $procOut.WaitForExit()
            if ($procOut.ExitCode -ne 0) { throw "Failed extracting Windows launcher assets from WSL 2 (exit $($procOut.ExitCode))." }
        } finally {
            $procOut.Dispose()
        }
        $tarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
        Test-SafeTarArchive $tarStage
        & $tarExe -xf $tarStage -C $stageBase
        if ($LASTEXITCODE -ne 0) { throw 'Failed to unpack Windows launcher assets.' }
    } else {
        # Unpack verified app bundle on Windows staging and stream bytes into WSL without Windows mounts
        $tarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
        Test-SafeTarArchive $appArchive
        & $tarExe -xzf $appArchive -C $stageBase
        if ($LASTEXITCODE -ne 0) { throw 'Failed to unpack Unswitch app archive.' }

        $installShellScript = @'
set -eu
relVer="$1"
installMode="${2:-archive}"
gpuBase="${3:-}"
base="/opt/unswitch/app"
check_storage separate
mkdir -p "$base/releases"
helpers="$base/helpers.staging"
stage="$(mktemp -d "$base/releases/${relVer}.staging.XXXXXX")"
final="$base/releases/$relVer"
trap 'rm -rf "$stage" "$helpers"' EXIT
mkdir -p "$stage"
tar -xzf - -C "$stage"
if [ -d "$helpers" ]; then cp -a "$helpers/." "$stage/server/"; fi
check_storage reader "$stage"
cd "$stage"
# A released app uses the root-owned guest. Never publish a user-writable replacement.
if [ "$installMode" = "archive" ]; then
  /usr/bin/node --disable-sigusr1 server/guest/verify-bundle.mjs /opt/unswitch/guest || {
    echo "Guest compatibility could not be verified. Kept current release. Run the verified installer with -FromSource -Version v$relVer to rebuild the guest." >&2
    exit 1
  }
fi
if [ "$installMode" = "local-repo" ] && [ -f package-lock.json ] && [ -d src ]; then
  ONNXRUNTIME_NODE_INSTALL_CUDA=skip /usr/bin/npm ci --prefer-offline --no-audit --no-fund
  /usr/bin/npm run build
  for helper in reviewer local-llm; do
    # Each takes minutes to compile, and the app works without them.
    if [ -x /usr/bin/cmake ]; then /usr/bin/npm run "build:$helper" || echo "Warning: could not build $helper. Continuing without it." >&2; fi
  done
  rm -rf server/disclosure/build/cmake server/local-llm/build/cmake
  # Reinstall instead of `npm prune`: npm 10 prunes the native @napi-rs/canvas package that renders PDFs.
  ONNXRUNTIME_NODE_INSTALL_CUDA=skip /usr/bin/npm ci --omit=dev --prefer-offline --no-audit --no-fund
elif [ -f package-lock.json ]; then
  ONNXRUNTIME_NODE_INSTALL_CUDA=skip /usr/bin/npm ci --omit=dev --no-audit --no-fund
fi
# Local models can use an NVIDIA card with this. Releases before it was published have no such step.
if [ -n "$gpuBase" ] && [ -f cli/add-cuda-runner.mjs ]; then
  /usr/bin/node cli/add-cuda-runner.mjs "$stage" "$base" "$gpuBase" "v$relVer" ||
    echo "Warning: could not check for an NVIDIA graphics card. Local models will run on the processor." >&2
fi
if [ -e "$final" ]; then
  publish="$base/releases/${relVer}.r$(date -u +%s).$$"
else
  publish="$final"
fi
check_storage reader "$stage"
mv "$stage" "$publish"
/usr/bin/node -e '
  const fs = require("node:fs");
  const target = process.argv[1];
  const link = process.argv[2];
  const relVer = process.argv[3];
  const installMode = process.argv[4];
  const previous = fs.existsSync(link) ? fs.realpathSync(link) : "";
  const tmp = link + ".tmp." + process.pid;
  try { fs.rmSync(tmp, { force: true }); } catch {}
  fs.symlinkSync(target, tmp, "dir");
  fs.renameSync(tmp, link);
  if (fs.realpathSync(link) !== fs.realpathSync(target)) throw new Error("symlink check failed");
  const meta = { version: relVer, installedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") };
  if (installMode === "local-repo") meta.source = "local-repo";
  if (previous.startsWith("/opt/unswitch/app/releases/")) meta.previous = previous.slice("/opt/unswitch/app/releases/".length);
  fs.writeFileSync("/opt/unswitch/app/release.json", JSON.stringify(meta) + "\n");
' "$publish" "$base/current" "$relVer" "$installMode"
# Keep the previous installation available for recovery, also one of the same version, and remove older ones.
/usr/bin/node --input-type=module -e '
  import { execFileSync } from "node:child_process";
  const { pruneReleases } = await import(process.argv[1]);
  // Releases up to 0.1.25 have no such step.
  pruneReleases?.(execFileSync, "/opt/unswitch/app");
' "$publish/cli/release-install.mjs" || echo "Warning: could not remove old versions of Unswitch." >&2
'@
        $swappedPrebuiltGuest = $false
        if ($installMode -eq 'archive' -and -not $needWslImport) {
            $guestStatus = Get-WslGuestCompatibilityStatus $appArchive
            if ($guestStatus -eq 20) {
                if ($releaseMeta -and $releaseMeta.Manifest.assets."guest-linux-$arch") {
                    $guestArchive = Get-VerifiedLinuxGuestAsset $releaseMeta $ReleaseBase $scratch $arch
                    try {
                        Install-WslPrebuiltGuest $guestArchive $appArchive $arch
                    } catch {
                        Restore-WslPrebuiltGuestRollback
                        throw
                    }
                    $swappedPrebuiltGuest = $true
                }
            } elseif ($guestStatus -eq 10) {
                try {
                    Sync-WslRootLibexecFromArchive $appArchive
                } catch {
                    Restore-WslPrebuiltGuestRollback
                    throw
                }
                $swappedPrebuiltGuest = $true
            } elseif ($guestStatus -ne 0) {
                throw "Failed checking WSL 2 guest compatibility (exit $guestStatus)."
            }
        }
        Write-Host "==> Installing and building Unswitch v$relVer inside WSL 2"
        $gpuBase = if ($installMode -eq 'archive' -and $env:UNSWITCH_SKIP_GPU -ne '1') { $ReleaseBase } else { '' }
        try {
            $stageHelpers = @'
set -eu
helpers=/opt/unswitch/app/helpers.staging
rm -rf "$helpers"
[ "$1" = "yes" ] || exit 0
mkdir -m 0700 "$helpers"
tar -xzf - -C "$helpers"
test -x "$helpers/disclosure/build/disclosure-reviewer"
test -x "$helpers/local-llm/build/llama-server"
'@
            if ($helpersArchive) {
                Invoke-WslScript -User 'unswitch' -Script $stageHelpers -ScriptArgs @('yes') -StdinFile $helpersArchive -ErrorMessage 'Failed unpacking the local AI model programs inside WSL 2'
            } else {
                Invoke-WslScript -User 'unswitch' -Script $stageHelpers -ScriptArgs @('no') -ErrorMessage 'Failed clearing old local AI model programs inside WSL 2'
            }
            Invoke-WslScript -User 'unswitch' -Script ($storageGuard + "`n" + $installShellScript) -ScriptArgs @($relVer, $installMode, $gpuBase) -StdinFile $appArchive -ErrorMessage 'Failed installing Unswitch inside WSL 2'
        } catch {
            if ($swappedPrebuiltGuest) { Restore-WslPrebuiltGuestRollback }
            throw
        }
        if ($swappedPrebuiltGuest) { Clear-WslPrebuiltGuestRollback }
    }

    if ($installMode -ne 'archive') {
        $parityVerified = Test-WslGuestParity
        if (-not $parityVerified -and -not $bootstrapWslFromBase) {
            Write-Host '==> Guest bundle differs from installed source; refreshing WSL 2 guest runtime'
            if ($installMode -eq 'local-repo') {
                Sync-WslGuestRuntime -AppArchivePath $appArchive
            } else {
                # As during bootstrap, build from the trusted upstream, never the writable WSL app tree.
                $srcRef = if ($Version) { $Version } else { '__HEAD__' }
                Sync-WslGuestRuntime -SourceRef $srcRef
            }
            & $wslExe --terminate Unswitch
            if ($LASTEXITCODE -ne 0) { throw 'Failed terminating Unswitch WSL 2 distribution after guest refresh.' }
            Assert-WslGondolinReady 'Unswitch WSL 2 isolation readiness check failed after guest refresh'
            $parityVerified = Test-WslGuestParity
        }
        if (-not $parityVerified) {
            throw 'The rebuilt WSL 2 guest does not match the installed app. Rerun setup from the same Unswitch source.'
        }
    }

    # Persist launcher assets alongside %LOCALAPPDATA%\Unswitch so updates and refreshes stay self-contained
    $assetRoot = Join-Path $appData 'launcher-assets'
    $assetStage = Join-Path $appData ('launcher-assets.staging.' + $PID)
    Remove-Item -Path $assetStage -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Path (Join-Path $assetStage 'packaging\windows') -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $assetStage 'public') -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $assetStage 'cli') -Force | Out-Null
    Copy-Item -Path (Join-Path $stageBase 'packaging\windows\*') -Destination (Join-Path $assetStage 'packaging\windows') -Recurse -Force
    if (Test-Path (Join-Path $stageBase 'public\logo-symbol.png')) {
        Copy-Item -Path (Join-Path $stageBase 'public\logo-symbol.png') -Destination (Join-Path $assetStage 'public\logo-symbol.png') -Force
    }
    if (Test-Path (Join-Path $stageBase 'cli\ico.mjs')) {
        Copy-Item -Path (Join-Path $stageBase 'cli\ico.mjs') -Destination (Join-Path $assetStage 'cli\ico.mjs') -Force
    }
    if (Test-Path $assetRoot) { Remove-Item -Path $assetRoot -Recurse -Force }
    Move-Item -Path $assetStage -Destination $assetRoot -Force

    $adUrl = $AGENT_DESKTOP_URLS[$arch]
    $adSha = $AGENT_DESKTOP_SHA256[$arch]
    $adExe = Join-Path $binDir 'agent-desktop.exe'
    $adVerFile = Join-Path $appData 'agent-desktop.version'
    $skipAd = ($env:UNSWITCH_SKIP_AGENT_DESKTOP -eq '1')
    $alreadyAd = (Test-Path -LiteralPath $adExe -PathType Leaf) -and (Test-Path -LiteralPath $adVerFile -PathType Leaf) -and ((Get-Content -LiteralPath $adVerFile -Raw -ErrorAction SilentlyContinue).Trim() -eq $AGENT_DESKTOP_VERSION)
    if (-not $skipAd -and -not $alreadyAd -and $adUrl -and $adSha) {
        $adArchive = Join-Path $scratch "agent-desktop-$AGENT_DESKTOP_VERSION-$arch.tar.gz"
        Write-Host "==> Installing verified agent-desktop ($AGENT_DESKTOP_VERSION, win32-$arch)"
        $dlOk = $false
        try {
            Get-RemoteFile $adUrl $adArchive
            $dlOk = $true
        } catch {
            Write-Warning "Could not download agent-desktop ($AGENT_DESKTOP_VERSION): $($_.Exception.Message). You can install it later with: npm install -g agent-desktop"
        }
        if ($dlOk) {
            Assert-Sha256 $adArchive $adSha
            Test-SafeTarArchive $adArchive
            $adExtract = Join-Path $scratch 'ad-extract'
            New-Item -ItemType Directory -Path $adExtract -Force | Out-Null
            & tar.exe -xzf $adArchive -C $adExtract
            if ($LASTEXITCODE -ne 0) { throw "Failed extracting agent-desktop archive (exit $LASTEXITCODE)." }
            $extractedAd = Get-ChildItem -Path $adExtract -Filter 'agent-desktop.exe' -Recurse -File | Select-Object -First 1
            if (-not $extractedAd) { throw 'Downloaded agent-desktop archive did not contain agent-desktop.exe.' }
            $adItem = Get-Item -LiteralPath $extractedAd.FullName
            if (($adItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw 'Refusing reparse-point agent-desktop.exe binary.'
            }
            $adStage = "$adExe.staging.$PID"
            try {
                Copy-Item -LiteralPath $extractedAd.FullName -Destination $adStage -Force
                Move-Item -LiteralPath $adStage -Destination $adExe -Force
                Set-Content -Path $adVerFile -Value "$AGENT_DESKTOP_VERSION`n" -NoNewline -Encoding UTF8
            } finally {
                Remove-Item -LiteralPath $adStage -Force -ErrorAction SilentlyContinue
            }
        }
    }

    # Install Windows launcher, CLI shim on User PATH, ICO, and Start Menu/Desktop shortcuts
    $winInstallIcon = Join-Path $assetRoot 'packaging\windows\install-icon.ps1'
    if ($NoDesktopShortcut) {
        & $winInstallIcon -AssetRoot $assetRoot -NoDesktopShortcut
    } else {
        & $winInstallIcon -AssetRoot $assetRoot
    }
    Copy-Item -Path $winInstallIcon -Destination (Join-Path $appData 'install-icon.ps1') -Force

    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if (-not $userPath) { $userPath = '' }
    $parts = $userPath -split ';' | Where-Object { $_ }
    if ($parts -notcontains $binDir) {
        [Environment]::SetEnvironmentVariable('Path', (($parts + $binDir) -join ';'), 'User')
    }

    if ($trays.Count -gt 0) { Restart-InstalledLauncher $launcherPath }
    Write-Host ''
    Write-Host 'Unswitch installed cleanly!'
    Write-Host '  App icon:   Start Menu -> Unswitch (and Desktop shortcut)'
    Write-Host "  CLI:        $binDir\unswitch.cmd (open a new terminal to use 'unswitch')"
    Write-Host '  Update:     unswitch update'
} finally {
    Remove-Item -Path $scratch -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -Path $stageBase -Recurse -Force -ErrorAction SilentlyContinue
    if ($assetStage) { Remove-Item -Path $assetStage -Recurse -Force -ErrorAction SilentlyContinue }
}
