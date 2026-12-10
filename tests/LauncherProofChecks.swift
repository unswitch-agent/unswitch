import Foundation

@main
struct LauncherProofChecks {
    static func main() {
        let secret = String(repeating: "0123456789abcdef", count: 4)
        let nonce = "000193a8f102abcdef" + String(repeating: "0123456789abcdef", count: 2)
        let token = String(repeating: "fedcba9876543210", count: 4)

        // 1. constantTimeEquals basic & boundary checks
        precondition(constantTimeEquals("abc123", "abc123"))
        precondition(!constantTimeEquals("abc123", "abc124"))
        precondition(!constantTimeEquals("abc123", "abc12"))
        precondition(!constantTimeEquals("", "a"))

        // 2. Valid health-check reply proof (mint = false)
        let okProof = hmacSha256Hex(secret: secret, message: "ok:\(nonce)")
        precondition(okProof.count == 64)
        precondition(verifyLauncherReplyProof(secret: secret, nonce: nonce, mint: false, replyProof: okProof, token: nil) == "")

        // 3. Tampered check proof, wrong secret, cross-nonce replay all rejected
        let tamperedOk = String(okProof.dropLast()) + (okProof.last == "0" ? "1" : "0")
        precondition(verifyLauncherReplyProof(secret: secret, nonce: nonce, mint: false, replyProof: tamperedOk, token: nil) == nil)
        precondition(verifyLauncherReplyProof(secret: "wrong-secret", nonce: nonce, mint: false, replyProof: okProof, token: nil) == nil)
        precondition(verifyLauncherReplyProof(secret: secret, nonce: nonce + "0", mint: false, replyProof: okProof, token: nil) == nil)

        // 4. Valid pairing-token reply proof (mint = true)
        let mintProof = hmacSha256Hex(secret: secret, message: "reply:\(nonce):\(token)")
        precondition(verifyLauncherReplyProof(secret: secret, nonce: nonce, mint: true, replyProof: mintProof, token: token) == token)

        // 5. Tampered token, missing/empty token, tampered proof, or check proof replayed as mint proof all rejected
        precondition(verifyLauncherReplyProof(secret: secret, nonce: nonce, mint: true, replyProof: mintProof, token: nil) == nil)
        precondition(verifyLauncherReplyProof(secret: secret, nonce: nonce, mint: true, replyProof: mintProof, token: "") == nil)
        precondition(verifyLauncherReplyProof(secret: secret, nonce: nonce, mint: true, replyProof: mintProof, token: "other-token") == nil)
        precondition(verifyLauncherReplyProof(secret: secret, nonce: nonce, mint: true, replyProof: okProof, token: token) == nil)
        let tamperedMint = String(mintProof.dropLast()) + (mintProof.last == "a" ? "b" : "a")
        precondition(verifyLauncherReplyProof(secret: secret, nonce: nonce, mint: true, replyProof: tamperedMint, token: token) == nil)

        // 6. S5: Pairing URLs NEVER use Process argv (--app=); only plain repeat URLs use --app=.
        let pairUrl = URL(string: "http://localhost:8787/#k=\(token)")!
        let plainUrl = URL(string: "http://localhost:8787/")!
        let chromeBin = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        precondition(chromiumAppBundlePath(fromBinaryPath: chromeBin) == "/Applications/Google Chrome.app")
        precondition(
            planMacBrowserLaunch(url: pairUrl, preferDefault: false, chromiumBinaryPath: chromeBin)
                == .workspaceOpen(url: pairUrl, appBundlePath: "/Applications/Google Chrome.app"),
            "Paired launch with Chromium must use NSWorkspace bundle open rather than Process argv"
        )
        precondition(
            planMacBrowserLaunch(url: pairUrl, preferDefault: true, chromiumBinaryPath: chromeBin)
                == .workspaceOpen(url: pairUrl, appBundlePath: nil),
            "Paired launch in default mode must use NSWorkspace open without Chromium override"
        )
        precondition(
            planMacBrowserLaunch(url: plainUrl, preferDefault: false, chromiumBinaryPath: chromeBin)
                == .chromiumAppProcess(binaryPath: chromeBin, appFlag: "--app=http://localhost:8787/"),
            "Plain repeat launch with Chromium keeps standalone --app= mode"
        )
        precondition(
            planMacBrowserLaunch(url: plainUrl, preferDefault: true, chromiumBinaryPath: chromeBin)
                == .workspaceOpen(url: plainUrl, appBundlePath: nil)
        )
        precondition(
            planMacBrowserLaunch(url: URL(string: "https://evil.example/#k=\(token)")!, preferDefault: false, chromiumBinaryPath: chromeBin) == nil
        )

        // 7. Dock visibility and menu-bar Open Unswitch behavior
        precondition(shouldUseRegularActivationPolicy(background: false) == true)
        precondition(shouldUseRegularActivationPolicy(background: true) == false)
        precondition(shouldMintPairingOnMenuOpen(verified: true, hasSessions: true) == false)
        precondition(shouldMintPairingOnMenuOpen(verified: true, hasSessions: false) == true)
        precondition(shouldMintPairingOnMenuOpen(verified: false, hasSessions: true) == true)
        precondition(shouldMintPairingOnMenuOpen(verified: false, hasSessions: false) == true)

        // 8. Existing Unswitch browser window title matching
        precondition(isUnswitchWindowTitle("Unswitch"))
        precondition(isUnswitchWindowTitle("Unswitch — Chat"))
        precondition(isUnswitchWindowTitle("Unswitch - Google Chrome"))
        precondition(isUnswitchWindowTitle("Unswitch – Notes"))
        precondition(!isUnswitchWindowTitle(""))
        precondition(!isUnswitchWindowTitle("Google Chrome"))
        precondition(!isUnswitchWindowTitle("Other - Unswitch"))

        // 9. Copyable pairing URL builder validation
        precondition(buildMacPairingURL(port: 8787, token: token)?.absoluteString == "http://localhost:8787/#k=\(token)")
        precondition(buildMacPairingURL(port: 8787, token: "") == nil)
        precondition(buildMacPairingURL(port: 8787, token: "short") == nil)
        precondition(buildMacPairingURL(port: 8787, token: String(repeating: "z", count: 64)) == nil)
        precondition(buildMacPairingURL(port: 80, token: token) == nil)

        // 10. Tailscale HTTPS pairing origin validation, setup URL allow-list, and origin-bound launcher HMAC proof
        let tsOrigin = "https://my-mac.tail1234.ts.net:8788"
        precondition(isValidMacNetworkOrigin(tsOrigin))
        precondition(!isValidMacNetworkOrigin("http://my-mac.tail1234.ts.net:8788"))
        precondition(!isValidMacNetworkOrigin("https://192.168.1.42:8788"))
        precondition(!isValidMacNetworkOrigin("https://100.64.0.10:8788"))
        precondition(!isValidMacNetworkOrigin("https://127.0.0.1:8788"))
        precondition(!isValidMacNetworkOrigin("https://evil.example:8788"))
        precondition(!isValidMacNetworkOrigin("https://MY-MAC.tail1234.ts.net:8788"))
        precondition(!isValidMacNetworkOrigin("https://-bad.tail1234.ts.net:8788"))
        precondition(!isValidMacNetworkOrigin("https://ts.net:8788"))
        precondition(!isValidMacNetworkOrigin("https://my-mac.tail1234.ts.net:80"))
        precondition(!isValidMacNetworkOrigin("https://my-mac.tail1234.ts.net:8788/"))
        precondition(buildMacNetworkPairingURL(origin: tsOrigin, token: token)?.absoluteString == "\(tsOrigin)/#k=\(token)")
        precondition(buildMacNetworkPairingURL(origin: "https://192.168.1.42:8788", token: token) == nil)
        precondition(buildMacNetworkPairingURL(origin: tsOrigin, token: "short") == nil)

        precondition(isAllowedTailscaleSetupURL("https://tailscale.com/download"))
        precondition(isAllowedTailscaleSetupURL("https://login.tailscale.com/admin/dns"))
        precondition(!isAllowedTailscaleSetupURL("http://tailscale.com/download"))
        precondition(!isAllowedTailscaleSetupURL("https://evil.com/tailscale.com"))
        precondition(!isAllowedTailscaleSetupURL("https://user:pass@login.tailscale.com/"))

        let tsProof = hmacSha256Hex(secret: secret, message: "reply:\(nonce):\(token):\(tsOrigin)")
        precondition(
            verifyLauncherReplyProof(secret: secret, nonce: nonce, mint: true, replyProof: tsProof, token: token, origin: tsOrigin) == token
        )
        precondition(
            verifyLauncherReplyProof(secret: secret, nonce: nonce, mint: true, replyProof: tsProof, token: token, origin: "https://other.tail1234.ts.net:8788") == nil
        )
        precondition(
            verifyLauncherReplyProof(secret: secret, nonce: nonce, mint: true, replyProof: tsProof, token: token) == nil
        )

        // 11. macOS executable / .app bundle trust checks and standalone Chromium --app= discovery
        let uid = getuid()
        precondition(isTrustedMacPathPermissions(mode: 0o755, uid: uid, gid: 20, currentUid: uid))
        precondition(isTrustedMacPathPermissions(mode: 0o755, uid: 0, gid: 0, currentUid: uid))
        precondition(isTrustedMacPathPermissions(mode: 0o775, uid: uid, gid: 80, currentUid: uid))
        precondition(isTrustedMacPathPermissions(mode: 0o775, uid: 0, gid: 80, currentUid: uid))
        precondition(isTrustedMacPathPermissions(mode: 0o775, uid: 0, gid: 0, currentUid: uid))
        precondition(!isTrustedMacPathPermissions(mode: 0o775, uid: uid, gid: 20, currentUid: uid))
        precondition(!isTrustedMacPathPermissions(mode: 0o777, uid: 0, gid: 80, currentUid: uid))
        precondition(!isTrustedMacPathPermissions(mode: 0o755, uid: uid + 1, gid: 0, currentUid: uid))

        let fm = FileManager.default
        let tempRoot = fm.temporaryDirectory.appendingPathComponent("unswitch-mac-trust-\(UUID().uuidString)")
        let bundleURL = tempRoot.appendingPathComponent("FakeChrome.app")
        let contentsURL = bundleURL.appendingPathComponent("Contents")
        let macOSURL = contentsURL.appendingPathComponent("MacOS")
        let fakeBinURL = macOSURL.appendingPathComponent("FakeChrome")
        try! fm.createDirectory(at: macOSURL, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: tempRoot) }

        let infoPlist = """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0">
        <dict>
          <key>CFBundleIdentifier</key><string>com.example.fakechrome</string>
          <key>CFBundleExecutable</key><string>FakeChrome</string>
        </dict>
        </plist>
        """
        try! infoPlist.write(to: contentsURL.appendingPathComponent("Info.plist"), atomically: true, encoding: .utf8)
        try! "#!/bin/sh\nexit 0\n".write(to: fakeBinURL, atomically: true, encoding: .utf8)

        let fakeBinPath = fakeBinURL.path
        let fakeBundlePath = bundleURL.path
        let resolvedFakeBin = URL(fileURLWithPath: fakeBinPath).resolvingSymlinksInPath().path
        let resolvedFakeBundle = URL(fileURLWithPath: fakeBundlePath).resolvingSymlinksInPath().path

        precondition(chmod(fakeBinPath, 0o755) == 0)
        precondition(trustedMacExecutablePath(fakeBinPath) == resolvedFakeBin)
        precondition(trustedMacAppBundlePath(fakeBundlePath) == resolvedFakeBundle)
        let foundFake = findTrustedMacChromiumBinary(candidates: ["/nonexistent/Chrome", fakeBinPath])
        precondition(foundFake == resolvedFakeBin)
        precondition(
            planMacBrowserLaunch(url: plainUrl, preferDefault: false, chromiumBinaryPath: foundFake)
                == .chromiumAppProcess(binaryPath: resolvedFakeBin, appFlag: "--app=http://localhost:8787/")
        )

        precondition(chmod(fakeBinPath, 0o777) == 0)
        precondition(trustedMacExecutablePath(fakeBinPath) == nil)
        precondition(trustedMacAppBundlePath(fakeBundlePath) == nil)
        precondition(findTrustedMacChromiumBinary(candidates: [fakeBinPath]) == nil)

        var binStat = stat()
        precondition(lstat(resolvedFakeBin, &binStat) == 0)
        if binStat.st_gid != 0 && binStat.st_gid != 80 {
            precondition(chmod(fakeBinPath, 0o775) == 0)
            precondition(trustedMacExecutablePath(fakeBinPath) == nil)
            precondition(trustedMacAppBundlePath(fakeBundlePath) == nil)
        }

        precondition(chmod(fakeBinPath, 0o755) == 0)
        precondition(chmod(fakeBundlePath, 0o777) == 0)
        precondition(trustedMacAppBundlePath(fakeBundlePath) == nil)
        precondition(chmod(fakeBundlePath, 0o755) == 0)

        // 12. Node override trust checks (basename == "node", non-/tmp, safe permissions)
        precondition(trustedMacNodeBinaryPath(fakeBinPath) == nil, "Non-node basename must be rejected")
        let tmpNodeURL = URL(fileURLWithPath: "/tmp/unswitch-node-test-\(UUID().uuidString)")
        try! fm.createDirectory(at: tmpNodeURL, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: tmpNodeURL) }
        let tmpNodeBin = tmpNodeURL.appendingPathComponent("node")
        try! "#!/bin/sh\nexit 0\n".write(to: tmpNodeBin, atomically: true, encoding: .utf8)
        precondition(chmod(tmpNodeBin.path, 0o755) == 0)
        precondition(trustedMacNodeBinaryPath(tmpNodeBin.path) == nil, "/tmp node binary must be rejected")

        let trustedNodeDir = tempRoot.appendingPathComponent("trusted-node")
        try! fm.createDirectory(at: trustedNodeDir, withIntermediateDirectories: true)
        let trustedNodeBin = trustedNodeDir.appendingPathComponent("node")
        try! "#!/bin/sh\nexit 0\n".write(to: trustedNodeBin, atomically: true, encoding: .utf8)
        precondition(chmod(trustedNodeBin.path, 0o755) == 0)
        let resolvedTrustedNode = URL(fileURLWithPath: trustedNodeBin.path).resolvingSymlinksInPath().path
        precondition(trustedMacNodeBinaryPath(trustedNodeBin.path) == resolvedTrustedNode, "Trusted node binary should be accepted")
        precondition(chmod(trustedNodeBin.path, 0o777) == 0)
        precondition(trustedMacNodeBinaryPath(trustedNodeBin.path) == nil, "World-writable node binary must be rejected")

        let homeDir = fm.homeDirectoryForCurrentUser.path
        let hostChromiumCandidates = [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            homeDir + "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            homeDir + "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
            homeDir + "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            homeDir + "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
        ]
        let expectedHostChromium = hostChromiumCandidates.first { candidate in
            let r = URL(fileURLWithPath: candidate).resolvingSymlinksInPath().path
            var st = stat()
            return lstat(r, &st) == 0 &&
                (st.st_mode & S_IFMT) == S_IFREG &&
                isTrustedMacPathPermissions(mode: st.st_mode, uid: st.st_uid, gid: st.st_gid, currentUid: uid) &&
                fm.isExecutableFile(atPath: r)
        }
        if let expectedHostChromium {
            let resolvedExpected = URL(fileURLWithPath: expectedHostChromium).resolvingSymlinksInPath().path
            let discovered = findTrustedMacChromiumBinary(candidates: hostChromiumCandidates)
            precondition(discovered == resolvedExpected, "Trusted host Chromium binary must be discovered cleanly")
            precondition(
                planMacBrowserLaunch(url: plainUrl, preferDefault: false, chromiumBinaryPath: discovered)
                    == .chromiumAppProcess(binaryPath: resolvedExpected, appFlag: "--app=http://localhost:8787/")
            )
        }
    }
}
