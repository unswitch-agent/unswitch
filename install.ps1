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

$arch = if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq [System.Runtime.InteropServices.Architecture]::Arm64) { 'arm64' } else { 'x64' }
$wslExe = Join-Path $env:SystemRoot 'System32\wsl.exe'
if (-not (Test-Path $wslExe)) {
    throw 'WSL 2 is required to run Unswitch securely on Windows. Install WSL 2 via: wsl --install --no-distribution (then reboot and re-run this script).'
}
try {
    & $wslExe --status > $null 2>&1
    if ($LASTEXITCODE -ne 0) { throw 'WSL status nonzero' }
} catch {
    throw 'WSL 2 is not enabled yet. Run `wsl --install --no-distribution` in an Administrator terminal, reboot Windows, and re-run this script.'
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

function Ensure-WslConfHardened {
    $checkRes = Invoke-WslCapture @('-d', 'Unswitch', '-u', 'root', '--exec', '/bin/sh', '-c', "grep -qx 'appendWindowsPath=false' /etc/wsl.conf && grep -qx 'mountFsTab=false' /etc/wsl.conf")
    if ($checkRes.ExitCode -eq 0) {
        return
    }
    $updateCmd = "printf '%s\n' '[automount]' 'enabled=false' 'mountFsTab=false' '[interop]' 'enabled=false' 'appendWindowsPath=false' '[network]' 'generateResolvConf=true' '[user]' 'default=unswitch' > /etc/wsl.conf && chown root:root /etc/wsl.conf && chmod 0644 /etc/wsl.conf"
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
rustup toolchain install 1.95.0 --profile minimal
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

$assetStage = ''
try {
    $existingDistros = ((& $wslExe -l -q 2>$null) -replace '\x00', '') -replace '^\uFEFF', '' | ForEach-Object { $_.Trim() } | Where-Object { $_ }
    $needWslImport = $existingDistros -notcontains 'Unswitch'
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
            '--exclude=.DS_Store' `
            --exclude=release `
            --exclude=coverage `
            --exclude=packaging/mac/build `
            --exclude=packaging/windows/build `
            --exclude=packaging/qemu/build `
            --exclude=server/guest/build `
            --exclude=server/disclosure/build `
            --exclude=server/local-llm/build `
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

    # Stop any running Unswitch tray/runtime only after downloads/archives are verified
    Stop-Process -Name 'Unswitch' -Force -ErrorAction SilentlyContinue
    if (-not $needWslImport) {
        try { [void](Invoke-WslCapture @('-d', 'Unswitch', '-u', 'unswitch', '--exec', '/usr/bin/pkill', '-TERM', '-f', 'server/boot.mjs')) } catch {}
    }

    if ($needWslImport) {
        $existingVhdx = Join-Path $wslDir 'ext4.vhdx'
        if (Test-Path -LiteralPath $existingVhdx) {
            throw "Cannot import 'Unswitch' WSL 2 distribution because an orphaned disk image exists at $existingVhdx. Remove or move it and re-run install.ps1."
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
apt-get install -y --no-install-recommends "$qemu_pkg" qemu-utils openssl ca-certificates bubblewrap git curl tar xz-utils procps lz4 cpio e2fsprogs patch build-essential pkg-config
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
            if ($installedNode.ExitCode -ne 0 -or $installedNode.Stdout.Trim() -ne "v$NODE_VERSION") {
                Install-WslNode (Get-VerifiedNodeArchive $arch $scratch)
            }
        }

        # Verify WSL distribution isolation & guest status
        Assert-WslGondolinReady 'Unswitch WSL 2 isolation readiness check failed'
    } catch {
        if ($createdNewWslDistro) {
            try { & $wslExe --unregister Unswitch 2>$null } catch {}
            Remove-Item -Path (Join-Path $wslDir 'ext4.vhdx') -Force -ErrorAction SilentlyContinue
        }
        throw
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
mkdir -p "$base"
if [ -d "$src/.git" ]; then
  /usr/bin/git -C "$src" fetch --tags
  if [ -z "$targetRef" ]; then
    if [ "$(/usr/bin/git -C "$src" rev-parse --abbrev-ref HEAD)" = "HEAD" ]; then
      /usr/bin/git -C "$src" checkout --detach 'refs/remotes/origin/HEAD^{commit}'
    else
      /usr/bin/git -C "$src" pull --ff-only
    fi
  fi
else
  /usr/bin/git clone https://github.com/unswitch-agent/unswitch.git "$src"
fi
if [ -n "$targetRef" ]; then
  commit="$(/usr/bin/git -C "$src" rev-parse --verify "refs/tags/v${targetRef#v}^{commit}")"
  /usr/bin/git -C "$src" checkout --detach "$commit"
  test "$(/usr/bin/git -C "$src" rev-parse HEAD)" = "$commit"
fi
cd "$src"
if [ -f package-lock.json ]; then
  ONNXRUNTIME_NODE_INSTALL_CUDA=skip /usr/bin/npm ci --no-audit --no-fund
fi
if [ -d src ]; then
  /usr/bin/npm run build
fi
if [ -f package-lock.json ]; then
  ONNXRUNTIME_NODE_INSTALL_CUDA=skip /usr/bin/npm prune --omit=dev --no-audit --no-fund
fi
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
        $escapedSourceScript = ($sourceShellScript -replace "`r`n", "`n")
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
base="/opt/unswitch/app"
stage="$base/releases/${relVer}.staging.$$"
final="$base/releases/$relVer"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage"
tar -xzf - -C "$stage"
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
  ONNXRUNTIME_NODE_INSTALL_CUDA=skip /usr/bin/npm prune --omit=dev --no-audit --no-fund
elif [ -f package-lock.json ]; then
  ONNXRUNTIME_NODE_INSTALL_CUDA=skip /usr/bin/npm ci --omit=dev --no-audit --no-fund
fi
if [ -e "$final" ]; then
  publish="$base/releases/${relVer}.r$(date -u +%s).$$"
else
  publish="$final"
fi
mv "$stage" "$publish"
/usr/bin/node -e '
  const fs = require("node:fs");
  const target = process.argv[1];
  const link = process.argv[2];
  const relVer = process.argv[3];
  const installMode = process.argv[4];
  const tmp = link + ".tmp." + process.pid;
  try { fs.rmSync(tmp, { force: true }); } catch {}
  fs.symlinkSync(target, tmp, "dir");
  fs.renameSync(tmp, link);
  if (fs.realpathSync(link) !== fs.realpathSync(target)) throw new Error("symlink check failed");
  const meta = { version: relVer, installedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") };
  if (installMode === "local-repo") meta.source = "local-repo";
  fs.writeFileSync("/opt/unswitch/app/release.json", JSON.stringify(meta) + "\n");
' "$publish" "$base/current" "$relVer" "$installMode"
# Keep a previous same-version installation available for recovery.
'@
        Write-Host "==> Installing and building Unswitch v$relVer inside WSL 2"
        Invoke-WslScript -User 'unswitch' -Script $installShellScript -ScriptArgs @($relVer, $installMode) -StdinFile $appArchive -ErrorMessage 'Failed installing Unswitch inside WSL 2'
    }

    if (($installMode -eq 'local-repo' -or $FromSource) -and -not $bootstrapWslFromBase) {
        $checkRes = Invoke-WslCapture @('-d', 'Unswitch', '-u', 'unswitch', '--exec', '/usr/bin/node', '--disable-sigusr1', '/opt/unswitch/app/current/server/guest/verify-bundle.mjs', '/opt/unswitch/guest')
        $parityOk = ($checkRes.ExitCode -eq 0)
        if (-not $parityOk) {
            Write-Host '==> Guest bundle differs from installed source; refreshing WSL 2 guest runtime'
            if ($FromSource) {
                $srcGuestArchive = Join-Path $scratch 'from-source-src.tar.gz'
                $psiPack = New-Object System.Diagnostics.ProcessStartInfo
                $psiPack.FileName = $wslExe
                $psiPack.Arguments = '-d Unswitch -u unswitch --exec /bin/tar -czf - --exclude=.git --exclude=node_modules -C /opt/unswitch/app/current .'
                $psiPack.UseShellExecute = $false
                $psiPack.RedirectStandardOutput = $true
                $psiPack.CreateNoWindow = $true
                $pPack = [System.Diagnostics.Process]::Start($psiPack)
                try {
                    $fsPack = [System.IO.File]::Create($srcGuestArchive)
                    try { $pPack.StandardOutput.BaseStream.CopyTo($fsPack) } finally { $fsPack.Dispose() }
                    $pPack.WaitForExit()
                    if ($pPack.ExitCode -ne 0) { throw "Failed packing source for guest refresh (exit $($pPack.ExitCode))." }
                } finally { $pPack.Dispose() }
                Sync-WslGuestRuntime -AppArchivePath $srcGuestArchive
            } else {
                Sync-WslGuestRuntime -AppArchivePath $appArchive
            }
            & $wslExe --terminate Unswitch
            if ($LASTEXITCODE -ne 0) { throw 'Failed terminating Unswitch WSL 2 distribution after guest refresh.' }
            Assert-WslGondolinReady 'Unswitch WSL 2 isolation readiness check failed after guest refresh'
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
