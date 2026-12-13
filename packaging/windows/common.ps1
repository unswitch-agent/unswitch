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

function Get-WslLauncherAssets([string] $WslExe, [string] $TarStage, [string] $DestDir) {
    $tarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $WslExe
    $psi.Arguments = '-d Unswitch -u unswitch --exec /bin/tar -cf - -C /opt/unswitch/app/current packaging/windows public/logo-symbol.png cli/ico.mjs'
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.CreateNoWindow = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    try {
        $fs = [System.IO.File]::Create($TarStage)
        try { $p.StandardOutput.BaseStream.CopyTo($fs) } finally { $fs.Dispose() }
        $p.WaitForExit()
        if ($p.ExitCode -ne 0) { throw "Failed extracting Windows launcher assets from WSL 2 (exit $($p.ExitCode))." }
    } finally {
        $p.Dispose()
    }
    Test-SafeTarArchive $TarStage
    & $tarExe -xf $TarStage -C $DestDir
    if ($LASTEXITCODE -ne 0) { throw 'Failed to unpack Windows launcher assets.' }
}
