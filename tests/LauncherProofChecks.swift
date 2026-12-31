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

        // 9b. Files from Finder: the address, what is sent, and an answer that only the right runtime can give
        let handed = String(repeating: "0a", count: 16)
        let handedUrl = buildMacHandedURL(port: 8787, handed: handed)!
        precondition(handedUrl.absoluteString == "http://localhost:8787/#f=\(handed)")
        precondition(buildMacHandedURL(port: 8787, handed: "short") == nil)
        precondition(buildMacHandedURL(port: 8787, handed: handed.uppercased()) == nil)
        precondition(buildMacHandedURL(port: 80, handed: handed) == nil)
        precondition(
            planMacBrowserLaunch(url: handedUrl, preferDefault: false, chromiumBinaryPath: chromeBin)
                == .chromiumAppProcess(binaryPath: chromeBin, appFlag: "--app=http://localhost:8787/#f=\(handed)")
        )
        let pairedFiles = buildMacPairingURL(port: 8787, token: token, handed: handed)!
        precondition(pairedFiles.absoluteString == "http://localhost:8787/#k=\(token)&f=\(handed)")
        precondition(
            planMacBrowserLaunch(url: pairedFiles, preferDefault: false, chromiumBinaryPath: chromeBin)
                == .workspaceOpen(url: pairedFiles, appBundlePath: "/Applications/Google Chrome.app"),
            "A pairing token next to files must stay out of process argv too"
        )
        for bad in ["#k=\(token)&f=short", "#k=\(token)&f=\(handed)&f=\(handed)", "#f=\(handed)&k=\(token)", "#k=\(token)&x=1"] {
            precondition(!isValidMacLaunchURL(URL(string: "http://localhost:8787/\(bad)")!))
        }
        for good in ["/today", "/settings", "/schedules", "/chat/chat_01-aB"] {
            precondition(isAlertPath(good) && isValidMacLaunchURL(URL(string: "http://localhost:8787\(good)")!))
        }
        for bad in ["/", "/chat/", "/chat/a/b", "/chat/../x", "/chat/a?x=1", "/api/export", "//example.com", "/chat/\(String(repeating: "a", count: 81))"] {
            precondition(!isAlertPath(bad))
        }
        precondition(!isValidMacLaunchURL(URL(string: "http://localhost:8787/today?x=1")!))
        let ordered = alertOrders(#"{"alerts":[{"id":"a","title":"T","body":"B","path":"/today"},{"id":"b","title":"T","body":"B","path":"/api/export"}],"ask":true,"settings":false}"#)
        precondition(ordered?.alerts.map(\.id) == ["a"] && ordered?.ask == true && ordered?.settings == false, "another page is left out")
        precondition(alertOrders(nil) == nil && alertOrders("{}") == nil)
        precondition(handedFilesBody(paths: ["/Users/alice/Фактура \"1\".pdf"]) == #"{"paths":["/Users/alice/Фактура \"1\".pdf"]}"#)
        precondition(handedFilesBody(paths: ["/a"], choose: true) == #"{"choose":true,"paths":["/a"]}"#)
        precondition(handedFilesBody(paths: ["/a"], skill: "skl_0123456789abcdef") == #"{"paths":["/a"],"skill":"skl_0123456789abcdef"}"#)
        precondition(handedFilesBody(paths: []) == nil)
        precondition(handedFilesBody(paths: [], text: "", links: []) == nil)
        precondition(handedFilesBody(paths: [], text: "Обща \"сума\"\n12 €", choose: true) == #"{"choose":true,"text":"Обща \"сума\"\n12 €"}"#)
        precondition(handedFilesBody(paths: [], links: ["https://example.com/a"]) == #"{"links":["https://example.com/a"]}"#)
        precondition(handedFilesBody(paths: [], picture: handed, choose: true) == #"{"choose":true,"picture":"\#(handed)"}"#)
        precondition(handedFilesBody(paths: [], skill: "skl_0123456789abcdef") == #"{"skill":"skl_0123456789abcdef"}"#)
        let long = try! JSONSerialization.jsonObject(with: Data(handedFilesBody(paths: ["/a"], text: String(repeating: "€", count: 20_000))!.utf8)) as! [String: Any]
        precondition((long["text"] as! String).utf8.count == 48 * 1024 && long["cut"] as? Bool == true, "cut at a whole letter")
        precondition(long["paths"] == nil && long["more"] as? Int == 1, "text and locations share the room")

        // 9c. What the `unswitch` command asks the app for
        let sent = { (arguments: [String]) in SentFromCommand.read(arguments, input: { "Total" }) }
        precondition(sent(["--skills"]) == .skills)
        precondition(sent(["--send", "--skill", "skl_0123456789abcdef", "--", "/a", "--choose"]) == .send(PickedInFinder(paths: ["/a", "--choose"], skill: "skl_0123456789abcdef")))
        precondition(sent(["--send", "--text", "--choose"]) == .send(PickedInFinder(paths: [], text: "Total", choose: true)))
        for bad in [[], ["--background"], ["--send"], ["--send", "--"], ["--send", "/a"], ["--send", "--skill"], ["--send", "--skill", "skl_0123456789ABCDEF", "--", "/a"], ["--skills", "x"]] {
            precondition(sent(bad) == nil, "\(bad)")
        }
        precondition(SentFromCommand.read(["--send", "--text"], input: { nil }) == nil)
        let twelve = (0..<12).map { MenuSkill(id: "skl_\($0)", name: "Умение \($0)") }
        let listed = finderMenuSkills(try! JSONEncoder().encode(twelve))
        precondition(listed.shown == Array(twelve.prefix(10)) && listed.more, "the last ten, and a way to the rest")
        precondition(finderMenuSkills(Data("[]".utf8)) == ([], false), "nothing but sending without any skill")
        precondition(finderMenuSkills(nil) == ([], true) && finderMenuSkills(Data("{}".utf8)) == ([], true), "a closed Unswitch still lists them all in its window")
        let theirs: [String: Any] = ["com.example.app - Look up - lookUp": ["key_equivalent": "@l"], FinderServices.entries[0]: ["key_equivalent": "@u"]]
        let hiding: [String: Any] = ["enabled_context_menu": false, "presentation_modes": ["ContextMenu": false, "ServicesMenu": true]]
        var hidden = theirs
        hidden[FinderServices.entries[0]] = hiding.merging(["key_equivalent": "@u"]) { $1 }
        hidden[FinderServices.entries[1]] = hiding
        precondition(NSDictionary(dictionary: FinderServices.restored(hidden)).isEqual(to: theirs), "both entries are back, and their own shortcut stays")
        let off: [String: Any] = [FinderServices.entries[0]: ["enabled_context_menu": false, "enabled_services_menu": false, "presentation_modes": ["ContextMenu": false, "ServicesMenu": false]]]
        for own in [theirs, off, [:]] {
            precondition(NSDictionary(dictionary: FinderServices.restored(own)).isEqual(to: own), "what the person set stays")
        }
        let many = handedFilesBody(paths: (0..<2_000).map { "/Users/alice/" + String(repeating: "x", count: 87) + "\($0 % 10)" })!
        let counted = try! JSONSerialization.jsonObject(with: Data(many.utf8)) as! [String: Any]
        precondition((counted["paths"] as! [String]).count + (counted["more"] as! Int) == 2_000)
        precondition(many.utf8.count < 64 * 1024)
        let answerProof = hmacSha256Hex(secret: secret, message: "files-ok:\(nonce):\(handed)")
        precondition(verifyLauncherAnswer(secret: secret, kind: "files", nonce: nonce, answer: handed, proof: answerProof) == handed)
        precondition(verifyLauncherAnswer(secret: secret, kind: "skills", nonce: nonce, answer: handed, proof: answerProof) == nil)
        precondition(verifyLauncherAnswer(secret: secret, kind: "files", nonce: nonce, answer: String(handed.reversed()), proof: answerProof) == nil)
        precondition(verifyLauncherAnswer(secret: "", kind: "files", nonce: nonce, answer: handed, proof: answerProof) == nil)
        precondition(launcherMessageProof(secret: "secret", kind: "files", nonce: "01", body: "{}") == "52222ae8edfa3dc8b2f0aa94a5dc719c5115c918e6b1c42fa8d4311c1461df71")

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
