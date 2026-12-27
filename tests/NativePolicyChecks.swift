import CoreGraphics
import Foundation

@main
struct NativePolicyChecks {
    static func main() async {
        let config = ObserverConfig()
        var incoming = config
        incoming.promptPrepEnabled = true
        incoming.shareTypedContext = true
        incoming.ghostTextEnabled = true
        incoming.computerUseEnabled = true
        incoming.localLLMEnabled = true
        incoming.recorderScreens = 1000
        let narrowed = ObserverPolicy(desktop: false, prompt: true, typed: false, ghost: false, endpoint: "", blocked: ["private.app"], ownPorts: [45900]).apply(incoming)
        precondition(narrowed.promptPrepEnabled && !narrowed.shareTypedContext)
        precondition(!narrowed.ghostTextEnabled && !narrowed.localLLMEnabled && narrowed.computerUseEnabled == false)
        precondition(narrowed.extraBlockedBundleIds.contains("private.app") && narrowed.ownPorts == [45900])
        precondition(narrowed.recorderScreens == 20)
        precondition(config.recorderScreens == 12 && !config.onDeviceCompletions && !config.dictionaryCompletions)
        precondition(config.localLLMURL == "http://127.0.0.1:11434/v1/completions")

        // Exact JSON payload emitted by observer-bridge.ts (no dataDir; broker-only fields ignored if sent).
        let bridgePayload = """
        {
          "id": "7",
          "cmd": "configure",
          "config": {
            "computerUseEnabled": false,
            "promptPrepEnabled": true,
            "ghostTextEnabled": true,
            "paused": false,
            "hotkey": "right-option",
            "recorderScreens": 14,
            "shareTypedContext": false,
            "onDeviceCompletions": true,
            "dictionaryCompletions": true,
            "localLLMEnabled": false,
            "localLLMModel": "qwen2.5:1.5b",
            "extraBlockedBundleIds": ["com.example.secret"],
            "ownPorts": [9999],
            "localLLMURL": "https://evil.example"
          }
        }
        """.data(using: .utf8)!
        let decodedCmd = try! JSONDecoder().decode(IncomingCommand.self, from: bridgePayload)
        precondition(decodedCmd.cmd == "configure" && decodedCmd.config?.promptPrepEnabled == true)
        precondition(decodedCmd.config?.ghostTextEnabled == true && decodedCmd.config?.recorderScreens == 14)
        precondition(decodedCmd.config?.extraBlockedBundleIds == ["com.example.secret"])
        precondition(decodedCmd.config?.ownPorts == nil)
        precondition(decodedCmd.config?.localLLMURL == "http://127.0.0.1:11434/v1/completions")
        // Minimal empty config object must also decode with safe defaults.
        let emptyConfigCmd = try! JSONDecoder().decode(IncomingCommand.self, from: #"{"id":"8","cmd":"configure","config":{}}"#.data(using: .utf8)!)
        precondition(emptyConfigCmd.config?.promptPrepEnabled == false && emptyConfigCmd.config?.recorderScreens == 12)

        // Expanded password managers, remote desktop, and hypervisor apps must be blocked.
        for bundleId in [
            "ch.protonmail.pass",
            "com.callpod.keeper.mac",
            "in.sinew.Enpass-Desktop",
            "com.nordpass.macos.NordPass",
            "com.strongboxsafe.strongbox",
            "com.apple.ScreenSharing",
            "com.utmapp.UTM",
            "com.docker.docker",
        ] {
            precondition(NativeGuardrails.isBlocked(bundleId, extra: []), "Expected \(bundleId) to be blocked")
        }
        for appName in ["Proton Pass", "Keeper Password Manager", "Enpass", "NordPass", "Screen Sharing", "UTM", "Docker"] {
            precondition(NativeGuardrails.isBlocked(nil, appName: appName, extra: []), "Expected app \(appName) to be blocked")
        }
        precondition(NativeGuardrails.isBlocked("com.apple.Terminal", extra: []))
        precondition(NativeGuardrails.isBlocked(nil, appName: "com.apple.Terminal", extra: []), "Bundle ID passed in appName must still be blocked")
        precondition(NativeGuardrails.isBlocked("custom.private", extra: ["custom.private"]))
        precondition(NativeGuardrails.isBlocked(nil, appName: "custom.private", extra: ["custom.private"]), "Extra bundle ID passed in appName must still be blocked")
        precondition(!NativeGuardrails.isBlocked("com.apple.Preview", appName: "Preview", extra: []))
        precondition(NativeGuardrails.isUnswitchWindowTitle("http://localhost:45900", ownPorts: [45900]))
        precondition(NativeGuardrails.isLoopbackURL("http://localhost:45900", ownPorts: [45900]) == nil)
        // Passing an empty ownPorts array must still protect the default Unswitch ports (8787, 5173).
        precondition(NativeGuardrails.isLoopbackURL("http://127.0.0.1:8787/api/chats", ownPorts: []) == nil)
        precondition(NativeGuardrails.isLoopbackURL("http://localhost:5173/", ownPorts: []) == nil)
        precondition(NativeGuardrails.isLoopbackURL(config.localLLMURL, ownPorts: [45900]) != nil)
        precondition(NativeGuardrails.isLoopbackURL("https://example.com", ownPorts: []) == nil)

        // macOS system dialogs, TCC/auth prompts, installers, and osascript are blocked by bundle ID and name.
        for bundleId in [
            "com.apple.SecurityAgent",
            "com.apple.UserNotificationCenter",
            "com.apple.CoreServicesUIAgent",
            "com.apple.UniversalAccessAuthWarn",
            "com.apple.SystemEvents",
            "com.apple.installer",
            "com.apple.CoreAuthUI",
            "com.apple.LocalAuthentication.UIAgent",
            "com.apple.osascript",
        ] {
            precondition(NativeGuardrails.isBlocked(bundleId, extra: []), "Expected \(bundleId) to be blocked")
        }
        for appName in ["osascript", "SecurityAgent", "UserNotificationCenter", "CoreServicesUIAgent", "System Events", "Installer", "CoreAuthUI"] {
            precondition(NativeGuardrails.isBlocked(nil, appName: appName, extra: []), "Expected app \(appName) to be blocked")
        }

        // Dynamic brand configuration protects renamed forks' own windows & bundle IDs.
        NativeGuardrails.configureBrand(bundleId: "com.acme.assistant", names: ["Acme Assistant", "Acme"])
        precondition(NativeGuardrails.isBlocked("com.acme.assistant", extra: []))
        precondition(NativeGuardrails.isBlocked(nil, appName: "Acme Assistant", extra: []))
        precondition(NativeGuardrails.isUnswitchWindowTitle("Acme Assistant — Chat", ownPorts: [45900]))
        NativeGuardrails.configureBrand(bundleId: "com.unswitch.app", names: ["Unswitch"])

        // TapState lease-based external input suppression and Ghost Text insertion isolation.
        let tap = TapState()
        let now = Date().timeIntervalSince1970
        precondition(!tap.externalInputExpected)
        precondition(!tap.ghostInsertionExpected)
        tap.expectExternalInput(untilEpochSeconds: now + 15.0, leaseId: "lease-a")
        tap.expectExternalInput(untilEpochSeconds: now + 15.0, leaseId: "lease-b")
        precondition(tap.externalInputExpected)
        // Ending first overlapping lease keeps suppression active until the second ends.
        tap.clearExternalInputSoon(leaseId: "lease-a")
        precondition(tap.externalInputExpected)
        // Clearing an unknown lease ID must not shorten an active lease.
        tap.clearExternalInputSoon(leaseId: "lease-unknown")
        precondition(tap.externalInputExpected)
        // Ending final lease shortens the 15s deadline to ~0.3s instead of leaving suppression stuck.
        tap.clearExternalInputSoon(leaseId: "lease-b")
        try? await Task.sleep(nanoseconds: 400_000_000)
        precondition(!tap.externalInputExpected, "Expected external input suppression to expire promptly after last lease ended")
        // Ghost Text insertion tracks separately from Computer Use external input.
        tap.expectGhostInsertion(durationSeconds: 0.2)
        precondition(tap.ghostInsertionExpected && !tap.externalInputExpected)

        // PhraseMemory redacts secrets and card numbers before storing or emitting activity.
        let scrubbed = PhraseMemory.scrubSensitive("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef.ghijkl sk-1234567890abcdef1234567890")
        precondition(!scrubbed.contains("eyJhbGciOiJIUzI1NiJ9"), "JWT bearer token must be scrubbed")
        precondition(!scrubbed.contains("sk-1234567890abcdef1234567890"), "API key must be scrubbed")

        // ActivityBuffer scrubs BEFORE truncating, drops secret-only entries, and purges newly blocked bundle IDs.
        let activity = ActivityBuffer()
        activity.record(kind: "clipboard", app: "Preview", bundleId: "com.apple.Preview", window: "Doc", detail: "sk-1234567890abcdef1234567890")
        precondition(activity.count == 0, "Activity entry containing only a secret must be dropped after scrubbing")
        let longPrefix = String(repeating: "hello world ", count: 13)
        activity.record(kind: "typed", app: "Preview", bundleId: "com.apple.Preview", window: "Doc", detail: "\(longPrefix)sk-1234567890abcdef1234567890")
        activity.record(kind: "typed", app: "CustomApp", bundleId: "com.example.vault", window: "Notes", detail: "private notes")
        let snap = activity.snapshot()
        precondition(snap.count == 2, "Expected both non-secret entries to remain recorded")
        precondition(!snap[0].detail.contains("sk-12345"), "Secret straddling the truncation boundary must be scrubbed before prefixing")
        activity.purgeBlocked(extra: ["com.example.vault"])
        let afterPurge = activity.snapshot()
        precondition(afterPurge.count == 1 && afterPurge[0].bundleId == "com.apple.Preview", "Expected newly blocked bundle ID entries to be purged retroactively")

        // Round-5 Swift regressions: synchronous pasteboard change-count tracking & right-option ghost accept.
        tap.lastPasteboardChangeCount = 42
        precondition(tap.lastPasteboardChangeCount == 42)
        let tapInstance = EventTap()
        tapInstance.onAcceptGhost = {}
        precondition(tapInstance.onAcceptGhost != nil)
        let _reassertOverlay: (ComputerUseOverlay) -> () -> Void = ComputerUseOverlay.reassertFront
        _ = _reassertOverlay
        let cue = ComputerUseOverlay()
        precondition(!cue.liveDesktopVisible && !cue.liveDesktopLost)

        // Round-6 Swift regression (R6-SW-1): rapid launchTrackedTask + stopAndAwait drains all tracked tasks cleanly.
        let recorder = ContextRecorder()
        for i in 0..<50 {
            recorder.launchTrackedTask {
                if i % 5 == 0 {
                    try? await Task.sleep(nanoseconds: 5_000_000)
                }
            }
        }
        await recorder.stopAndAwait(clearBuffer: true, final: false)
        precondition(recorder.activeTaskCount == 0, "Expected ContextRecorder activeTaskCount == 0 after stopAndAwait")
        precondition(recorder.bufferedCount == 0)
        await recorder.stopAndAwait(clearBuffer: true, final: true)
        precondition(recorder.activeTaskCount == 0, "Expected ContextRecorder activeTaskCount == 0 after final stopAndAwait")

        // Hybrid Fast-Forward keyframe selection, safe-click bounds, and secure-field mask precedence.
        let picked = ContextRecorder.selectKeyframeIndices(
            triggers: ["initial", "change", "click", "window-switch", "change", "click", "change", "click", "final"],
            windowKeys: ["a|w1", "a|w1", "a|w1", "b|w2", "b|w2", "b|w2", "b|w2", "b|w2", "b|w2"],
            hasImage: [true, true, true, true, true, true, true, true, true],
            maxCount: 6
        )
        precondition(picked.count == 6, "Expected 6 keyframes selected, got \(picked.count)")
        precondition(picked.contains(0) && picked.contains(8), "First and final screens must be selected")
        precondition(picked.contains(3), "First occurrence of distinct window b|w2 must be selected")
        precondition(picked.contains(2) && picked.contains(5) && picked.contains(7), "All click keyframes should fit in remaining slots")

        let winFrame = CGRect(x: 100, y: 50, width: 400, height: 300)
        let secureBox = CGRect(x: 140, y: 90, width: 120, height: 30)
        precondition(ContextRecorder.isSafeClickPoint(CGPoint(x: 320, y: 200), in: winFrame, secureRects: [secureBox]))
        precondition(!ContextRecorder.isSafeClickPoint(CGPoint(x: 20, y: 20), in: winFrame, secureRects: [secureBox]), "Outside window must be rejected")
        precondition(!ContextRecorder.isSafeClickPoint(CGPoint(x: 200, y: 105), in: winFrame, secureRects: [secureBox]), "Click inside secure field must be rejected")
        precondition(!ContextRecorder.isSafeClickPoint(CGPoint(x: 130, y: 95), in: winFrame, secureRects: [secureBox]), "Click within 16pt margin of secure field must be rejected")

        if let whiteCtx = CGContext(
            data: nil,
            width: 400,
            height: 300,
            bitsPerComponent: 8,
            bytesPerRow: 400 * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) {
            whiteCtx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
            whiteCtx.fill(CGRect(x: 0, y: 0, width: 400, height: 300))
            if let whiteImg = whiteCtx.makeImage(),
               let annotated = ContextRecorder.renderAnnotatedKeyframe(
                base: whiteImg,
                secureRects: [secureBox],
                cropOrigin: winFrame.origin,
                pixelScale: 1.0,
                clickPoint: CGPoint(x: 320, y: 200)
               ),
               let dataProvider = annotated.dataProvider,
               let rawData = dataProvider.data as Data? {
                let bpr = annotated.bytesPerRow
                let bpp = annotated.bitsPerPixel / 8
                // Click center at (320 - 100 = 220, 200 - 50 = 150 from top): must show coral-red marker (R > G).
                let clickOff = 150 * bpr + 220 * bpp
                let clickR = rawData[clickOff]
                let clickG = rawData[clickOff + 1]
                precondition(clickR > 180 && clickG < 140, "Expected red click dot at click location, got R=\(clickR) G=\(clickG)")
                // Center of secureBox (x: 200 - 100 = 100, y: 105 - 50 = 55 from top): must be solid black (0, 0, 0).
                let secOff = 55 * bpr + 100 * bpp
                precondition(rawData[secOff] == 0 && rawData[secOff + 1] == 0 && rawData[secOff + 2] == 0, "Secure field must stay solid black")
            }
        }

        // Phase 10 (F90): coordinator command decoding & policy-gating checks for stop_observation,
        // redacted_screenshot, snapshot_episode, computer_use_overlay, and host policy enforcement.
        for rawCmd in [
            #"{"id":"c1","cmd":"stop_observation"}"#,
            #"{"id":"c2","cmd":"snapshot_episode"}"#,
            #"{"id":"c3","cmd":"redacted_screenshot","maxSide":1280}"#,
            #"{"id":"c4","cmd":"computer_use_overlay","active":true,"label":"Operating","escHint":"Press Esc"}"#,
            #"{"id":"c5","cmd":"capture_window_screenshot","windowId":4242,"app":"Microsoft Excel","bundleId":"com.microsoft.Excel","maxSide":1600}"#,
            #"{"id":"c6","cmd":"computer_use_overlay","active":true,"liveDesktop":true,"label":"Sharing screen with Google Gemini","escHint":"Esc to stop"}"#,
        ] {
            let parsed = try! JSONDecoder().decode(IncomingCommand.self, from: rawCmd.data(using: .utf8)!)
            precondition(parsed.id != nil && !parsed.cmd.isEmpty)
            if parsed.cmd == "computer_use_overlay" {
                precondition((parsed.liveDesktop == true) == (parsed.id == "c6"))
            }
            if parsed.cmd == "capture_window_screenshot" {
                precondition(parsed.windowId == 4242)
                precondition(parsed.app == "Microsoft Excel")
                precondition(parsed.bundleId == "com.microsoft.Excel")
                precondition(parsed.maxSide == 1600)
            }
        }
        // Policy with all features off strips every capability and keeps localLLMURL locked to empty policy endpoint.
        var allOn = ObserverConfig()
        allOn.computerUseEnabled = true
        allOn.promptPrepEnabled = true
        allOn.shareTypedContext = true
        allOn.ghostTextEnabled = true
        allOn.localLLMEnabled = true
        allOn.recorderScreens = 999
        let allOffPolicy = ObserverPolicy(desktop: false, prompt: false, typed: false, ghost: false, endpoint: "", blocked: ["com.bank.app"], ownPorts: [8787])
        let stripped = allOffPolicy.apply(allOn)
        precondition(stripped.computerUseEnabled == false)
        precondition(stripped.promptPrepEnabled == false)
        precondition(stripped.shareTypedContext == false)
        precondition(stripped.ghostTextEnabled == false)
        precondition(stripped.localLLMEnabled == false)
        precondition(stripped.recorderScreens == 20)
        precondition(stripped.extraBlockedBundleIds.contains("com.bank.app"))
        // Policy with ghost enabled + pinned endpoint enables localLLM ONLY for that exact endpoint.
        let ghostPolicy = ObserverPolicy(desktop: false, prompt: false, typed: false, ghost: true, endpoint: "http://127.0.0.1:11434/v1/completions", blocked: [], ownPorts: [8787])
        let ghostApplied = ghostPolicy.apply(allOn)
        precondition(ghostApplied.ghostTextEnabled == true && ghostApplied.localLLMEnabled == true)
        precondition(ghostApplied.localLLMURL == "http://127.0.0.1:11434/v1/completions")
        precondition(ghostApplied.promptPrepEnabled == false && ghostApplied.computerUseEnabled == false)

        // Browser & Unswitch self classification for native window-title protection vs native app recording.
        precondition(NativeGuardrails.isBrowser("com.apple.Safari") && NativeGuardrails.isBrowser("com.google.Chrome"))
        precondition(!NativeGuardrails.isBrowser("com.microsoft.Excel") && !NativeGuardrails.isBrowser("com.apple.Preview"))
        precondition(NativeGuardrails.isUnswitchApp("com.unswitch.app", appName: "Unswitch"))
        precondition(NativeGuardrails.isUnswitchApp("org.example.helper", appName: "Unswitch"))
        precondition(!NativeGuardrails.isUnswitchApp("com.microsoft.Excel", appName: "Microsoft Excel"))

        // Progressive SCWindow matching handles Excel/Office frame/title variances while failing closed on Unswitch & blank browsers.
        let excelTarget = RecorderWindowTarget(
            bundle: "com.microsoft.Excel",
            title: "Book1.xlsx",
            frame: CGRect(x: 100, y: 80, width: 1200, height: 800),
            restricted: false,
            generation: 1
        )!
        let excelCandidate = ContextRecorder.CandidateWindow(
            windowID: 4201,
            bundleId: "com.microsoft.Excel",
            pid: 901,
            title: "Book1.xlsx — Saved",
            frame: CGRect(x: 101, y: 78, width: 1202, height: 804),
            layer: 0
        )
        precondition(
            ContextRecorder.matchShareableWindow(
                target: excelTarget,
                targetPid: 901,
                targetWindowID: 0,
                selfPid: 9999,
                ownPorts: [8787],
                candidates: [excelCandidate]
            )?.windowID == 4201,
            "Excel window with minor frame & title difference must match"
        )
        let secondExcel = ContextRecorder.CandidateWindow(
            windowID: 4202,
            bundleId: "com.microsoft.Excel",
            pid: 901,
            title: "Budget.xlsx",
            frame: CGRect(x: 101, y: 78, width: 1202, height: 804),
            layer: 0
        )
        precondition(
            ContextRecorder.matchShareableWindow(
                target: excelTarget,
                targetPid: 901,
                targetWindowID: 4201,
                selfPid: 9999,
                ownPorts: [8787],
                candidates: [secondExcel, excelCandidate]
            )?.windowID == 4201,
            "windowID disambiguates overlapping Excel workbooks"
        )
        let browserTarget = RecorderWindowTarget(
            bundle: "com.google.Chrome",
            title: "Sheet Dashboard",
            frame: CGRect(x: 50, y: 50, width: 1000, height: 700),
            restricted: false,
            generation: 2
        )!
        let blankBrowser = ContextRecorder.CandidateWindow(
            windowID: 5001,
            bundleId: "com.google.Chrome",
            pid: 810,
            title: "",
            frame: CGRect(x: 50, y: 50, width: 1000, height: 700),
            layer: 0
        )
        let unswitchBrowser = ContextRecorder.CandidateWindow(
            windowID: 5002,
            bundleId: "com.google.Chrome",
            pid: 810,
            title: "Unswitch — http://localhost:8787",
            frame: CGRect(x: 50, y: 50, width: 1000, height: 700),
            layer: 0
        )
        precondition(
            ContextRecorder.matchShareableWindow(
                target: browserTarget,
                targetPid: 810,
                targetWindowID: 0,
                selfPid: 9999,
                ownPorts: [8787],
                candidates: [blankBrowser, unswitchBrowser]
            ) == nil,
            "Blank or Unswitch browser windows must never match"
        )

        // Small Excel cell edit with >95% line overlap still preserves before ("initial") and after ("change"/"final") screens.
        let baseRows = Set((1...26).map { "row \($0) value 100" })
        var editedRows = baseRows
        editedRows.remove("row 2 value 100")
        editedRows.insert("row 2 value 420")
        precondition(
            ContextRecorder.mergeAction(
                lastWindowKey: "com.microsoft.Excel|book#.xlsx",
                lastTrigger: "initial",
                lastLineSet: baseRows,
                lastClickPoint: nil,
                nextWindowKey: "com.microsoft.Excel|book#.xlsx",
                nextTrigger: "change",
                nextLineSet: editedRows,
                nextClickPoint: nil,
                diff: 0.002
            ) == .append,
            "Small Excel edit must preserve initial before-state and append change"
        )
        precondition(
            ContextRecorder.mergeAction(
                lastWindowKey: "com.microsoft.Excel|book#.xlsx",
                lastTrigger: "change",
                lastLineSet: editedRows,
                lastClickPoint: nil,
                nextWindowKey: "com.microsoft.Excel|book#.xlsx",
                nextTrigger: "final",
                nextLineSet: editedRows,
                nextClickPoint: nil,
                diff: 0.0
            ) == .replaceLast,
            "Identical text with caret blink merges in place"
        )
        precondition(
            ContextRecorder.mergeAction(
                lastWindowKey: "com.microsoft.Excel|book#.xlsx",
                lastTrigger: "initial",
                lastLineSet: baseRows,
                lastClickPoint: nil,
                nextWindowKey: "com.apple.Safari|report",
                nextTrigger: "window-switch",
                nextLineSet: Set(["report total"]),
                nextClickPoint: nil,
                diff: 0.8
            ) == .append,
            "Switching to another app always appends"
        )

        // Phase 11 (S4): unambiguous AX window selection + fail-closed secure field scan coverage.
        let winA = (item: 1, title: "Inbox", frame: Optional(CGRect(x: 0, y: 0, width: 900, height: 700)))
        let winB = (item: 2, title: "Sign In", frame: Optional(CGRect(x: 0, y: 0, width: 900, height: 700)))
        switch AXHelper.selectMatchingWindow(candidates: [winA, winB], targetTitle: nil, targetFrame: CGRect(x: 0, y: 0, width: 900, height: 700)) {
        case .ambiguous: break
        default: preconditionFailure("Two same-frame windows without title must report .ambiguous")
        }
        switch AXHelper.selectMatchingWindow(candidates: [winA, winB], targetTitle: "Sign In", targetFrame: CGRect(x: 0, y: 0, width: 900, height: 700)) {
        case .matched(let id): precondition(id == 2)
        default: preconditionFailure("Unique title must disambiguate same-frame windows")
        }

        final class FakeAXNode {
            let role: String
            let secure: Bool
            let bounds: CGRect?
            let children: [FakeAXNode]
            init(role: String, secure: Bool = false, bounds: CGRect? = CGRect(x: 10, y: 10, width: 80, height: 24), children: [FakeAXNode] = []) {
                self.role = role
                self.secure = secure
                self.bounds = bounds
                self.children = children
            }
        }
        let wf = CGRect(x: 0, y: 0, width: 1000, height: 800)
        let fakeAdapter = AXHelper.SecureScanAdapter<FakeAXNode>(
            isSecureField: { $0.secure },
            bounds: { $0.bounds },
            role: { $0.role },
            children: { n, _ in n.children },
            now: { Date() }
        )
        // The focused element of a password field can be the field itself or a part inside it.
        func focusIsSecure(_ subroles: [String]) -> Bool {
            AXHelper.inSecureField(0, subrole: { subroles[$0] }, parent: { $0 + 1 < subroles.count ? $0 + 1 : nil })
        }
        precondition(focusIsSecure(["AXSecureTextField", "", "AXStandardWindow"]))
        precondition(focusIsSecure(["", "", "AXSecureTextField", ""]))
        precondition(!focusIsSecure(["AXSearchField", "", "AXStandardWindow"]))

        let missingScan = AXHelper.scanSecureNodes(root: Optional<FakeAXNode>.none, windowFrame: wf, adapter: fakeAdapter)
        precondition(missingScan.coverage == .missingRoot && missingScan.unredactedSecureField)

        let unreadableScan = AXHelper.scanSecureNodes(
            root: FakeAXNode(role: "AXWindow", children: [FakeAXNode(role: "AXSecureTextField", secure: true, bounds: nil)]),
            windowFrame: wf,
            adapter: fakeAdapter
        )
        precondition(unreadableScan.coverage == .unreadableSecureBounds && unreadableScan.unredactedSecureField)

        let truncatedScan = AXHelper.scanSecureNodes(
            root: FakeAXNode(role: "AXWindow", children: [FakeAXNode(role: "AXGroup"), FakeAXNode(role: "AXGroup"), FakeAXNode(role: "AXGroup")]),
            windowFrame: wf,
            adapter: fakeAdapter,
            maxChildren: 2
        )
        precondition(truncatedScan.coverage == .childrenTruncated && truncatedScan.unredactedSecureField)

        let deepScan = AXHelper.scanSecureNodes(
            root: FakeAXNode(role: "AXWindow", children: [FakeAXNode(role: "AXGroup", children: [FakeAXNode(role: "AXGroup", children: [FakeAXNode(role: "AXSecureTextField", secure: true)])])]),
            windowFrame: wf,
            adapter: fakeAdapter,
            maxDepth: 2
        )
        precondition(deepScan.coverage == .depthExceeded && deepScan.unredactedSecureField)

        // Synthetic spreadsheet container stays complete within budget for 50 cells, and flags .budgetExceeded past maxNodes.
        let cells = (0..<50).map { _ in FakeAXNode(role: "AXStaticText") }
        let sheetRoot = FakeAXNode(role: "AXWindow", children: [FakeAXNode(role: "AXTable", children: cells)])
        let completeSheet = AXHelper.scanSecureNodes(root: sheetRoot, windowFrame: wf, adapter: fakeAdapter, maxNodes: 200)
        precondition(completeSheet.coverage == .complete && !completeSheet.unredactedSecureField)
        let hugeCells = (0..<400).map { _ in FakeAXNode(role: "AXGroup") }
        let hugeRoot = FakeAXNode(role: "AXWindow", children: [FakeAXNode(role: "AXGroup", children: hugeCells)])
        let budgetScan = AXHelper.scanSecureNodes(root: hugeRoot, windowFrame: wf, adapter: fakeAdapter, maxNodes: 350, maxChildren: 500)
        precondition(budgetScan.coverage == .budgetExceeded && budgetScan.unredactedSecureField)

        // Excel-scale window (200 ribbon controls + 30x15 visible spreadsheet cells + offscreen rows)
        // must complete cleanly without hitting budgetExceeded, skip child IPC on non-secure leaf inputs,
        // and still detect & redact any AXSecureTextField (e.g. Protect Workbook password dialog).
        var leafChildrenLookups = 0
        let ribbonControls = (0..<200).map { i in
            FakeAXNode(role: i % 3 == 0 ? "AXMenuButton" : (i % 3 == 1 ? "AXComboBox" : "AXTextField"))
        }
        let excelRows: [FakeAXNode] = (0..<30).map { (r: Int) -> FakeAXNode in
            let yPos = CGFloat(100 + r * 20)
            let rowCells: [FakeAXNode] = (0..<15).map { (c: Int) -> FakeAXNode in
                let rect = CGRect(x: CGFloat(10 + c * 60), y: yPos, width: 58, height: 18)
                return FakeAXNode(role: "AXCell", bounds: rect, children: [FakeAXNode(role: "AXTextField", bounds: rect)])
            }
            return FakeAXNode(role: "AXRow", bounds: CGRect(x: 10, y: yPos, width: 900, height: 20), children: rowCells)
        }
        let offscreenRows = (0..<80).map { r in
            FakeAXNode(role: "AXRow", bounds: CGRect(x: 10, y: CGFloat(1500 + r * 20), width: 900, height: 20), children: [FakeAXNode(role: "AXCell")])
        }
        let excelPwdRect = CGRect(x: 400, y: 300, width: 200, height: 28)
        let excelWindow = FakeAXNode(role: "AXWindow", children: [
            FakeAXNode(role: "AXTabGroup", children: ribbonControls),
            FakeAXNode(role: "AXLayoutArea", children: [FakeAXNode(role: "AXTable", children: excelRows + offscreenRows)]),
            FakeAXNode(role: "AXSheet", children: [FakeAXNode(role: "AXTextField", secure: true, bounds: excelPwdRect)]),
        ])
        let batchedExcelAdapter = AXHelper.SecureScanAdapter<FakeAXNode>(
            isSecureField: { $0.secure },
            bounds: { $0.bounds },
            role: { $0.role },
            children: { n, r in
                if r == "AXTextField" || r == "AXMenuButton" || r == "AXComboBox" {
                    leafChildrenLookups += 1
                }
                return n.children
            },
            inspectNode: { AXHelper.NodeInspection(role: $0.role, isSecure: $0.secure, bounds: $0.bounds) },
            now: { Date() }
        )
        let excelScan = AXHelper.scanSecureNodes(
            root: excelWindow,
            windowFrame: wf,
            adapter: batchedExcelAdapter,
            maxNodes: 4000,
            maxDuration: 2.0,
            maxDepth: 32,
            maxChildren: 1000
        )
        precondition(excelScan.coverage == .complete && !excelScan.unredactedSecureField, "Excel-scale tree must complete, got \(excelScan.coverage)")
        precondition(leafChildrenLookups == 0, "Non-secure leaf controls must not issue child IPC lookups")
        precondition(excelScan.rects == [excelPwdRect], "Secure password field inside Excel dialog must still be detected and redacted")

        // Phase 12 (S12): ActivityBuffer rejects stale epochs after forget/clear, and ContextRecorder.forgetAndAwait completes cleanly.
        let actBuf = ActivityBuffer()
        let epoch1 = actBuf.currentEpoch
        actBuf.record(kind: "click", app: "Safari", window: "Docs", detail: "Clicked link", expectedEpoch: epoch1)
        precondition(actBuf.snapshot().count == 1)
        actBuf.forget(seconds: 60)
        actBuf.record(kind: "click", app: "Safari", window: "Docs", detail: "Late callback", expectedEpoch: epoch1)
        precondition(actBuf.snapshot().isEmpty, "Late callback with stale epoch must be dropped after forget")
        let epoch2 = actBuf.currentEpoch
        actBuf.record(kind: "click", app: "Safari", window: "Docs", detail: "Fresh event", expectedEpoch: epoch2)
        precondition(actBuf.snapshot().count == 1)
        actBuf.clear()
        actBuf.record(kind: "click", app: "Safari", window: "Docs", detail: "After clear", expectedEpoch: epoch2)
        precondition(actBuf.snapshot().isEmpty)

        let s12Recorder = ContextRecorder()
        await s12Recorder.forgetAndAwait(seconds: 60)
        precondition(s12Recorder.bufferedCount == 0)

        // Hotkey test mode, TapMode reporting, and PermissionsDTO extensions.
        let testCmd = try! JSONDecoder().decode(IncomingCommand.self, from: #"{"id":"c6","cmd":"test_hotkey","seconds":20}"#.data(using: .utf8)!)
        precondition(testCmd.cmd == "test_hotkey" && testCmd.seconds == 20)
        let batchPermCmd = try! JSONDecoder().decode(IncomingCommand.self, from: #"{"id":"c7","cmd":"request_permission","kinds":["accessibility","input-monitoring","screen-recording"]}"#.data(using: .utf8)!)
        precondition(batchPermCmd.cmd == "request_permission" && batchPermCmd.kinds == ["accessibility", "input-monitoring", "screen-recording"])
        let singlePermCmd = try! JSONDecoder().decode(IncomingCommand.self, from: #"{"id":"c8","cmd":"request_permission","kind":"screen-recording"}"#.data(using: .utf8)!)
        precondition(singlePermCmd.cmd == "request_permission" && singlePermCmd.kind == "screen-recording" && singlePermCmd.kinds == nil)
        precondition(!tap.isHotkeyTestActive)
        tap.setHotkeyTest(durationSeconds: 10)
        precondition(tap.isHotkeyTestActive)
        tap.clearHotkeyTest()
        precondition(!tap.isHotkeyTestActive)
        precondition(!tapInstance.isTapActive && tapInstance.mode == "inactive")
        let dto = PermissionsDTO(
            accessibility: false,
            screenRecording: false,
            inputMonitoring: true,
            secureInput: false,
            onDeviceModelAvailable: false,
            frontmostApp: "",
            frontmostBundleId: "",
            bufferedScreens: 0,
            bufferedEvents: 0,
            observing: false,
            responsibleAppName: "Unswitch",
            responsibleAppPath: "/Applications/Unswitch.app",
            eventTapActive: true,
            eventTapMode: "listen-only",
            macOSMajorVersion: 27
        )
        let encodedDto = try! JSONEncoder().encode(dto)
        let decodedDto = try! JSONDecoder().decode(PermissionsDTO.self, from: encodedDto)
        precondition(decodedDto.eventTapActive && decodedDto.eventTapMode == "listen-only" && decodedDto.macOSMajorVersion == 27)

        // Multi-profile Chrome / Chromium PWA classification, AX window matching, AXWebArea search predicate, and skipReason diagnostics.
        for bid in [
            "com.google.Chrome",
            "com.google.Chrome.beta",
            "com.google.Chrome.dev",
            "com.google.Chrome.canary",
            "org.chromium.Chromium",
            "com.google.Chrome.app.abcdef0123456789",
            "com.brave.browser.app.demo1234",
            "com.microsoft.edgemac.app.demo5678",
        ] {
            precondition(NativeGuardrails.isChromium(bid), "Expected \(bid) to be classified as Chromium")
            precondition(NativeGuardrails.isBrowser(bid), "Expected \(bid) to be classified as a browser")
        }
        precondition(!NativeGuardrails.isChromium("com.apple.Safari") && NativeGuardrails.isBrowser("com.apple.Safari"))
        precondition(!NativeGuardrails.isChromium("com.apple.Preview") && !NativeGuardrails.isBrowser("com.apple.Preview"))

        // Multi-profile Chrome overlapping windows: AXWindow appends " - Google Chrome - <Profile>" while SCWindow omits it.
        let chromeFrame = CGRect(x: 0, y: 25, width: 1440, height: 875)
        let profileA = (item: 101, title: "Unswitch - Google Chrome - Personal", frame: Optional(chromeFrame))
        let profileB = (item: 102, title: "Project Board - Google Chrome - Work", frame: Optional(chromeFrame))
        switch AXHelper.selectMatchingWindow(candidates: [profileA, profileB], targetTitle: "Project Board", targetFrame: chromeFrame) {
        case .matched(let id): precondition(id == 102, "Expected unique loose title match to select Work profile window")
        default: preconditionFailure("Multi-profile Chrome title suffix mismatch should disambiguate cleanly when unique")
        }
        // Fail closed when two overlapping Chrome profile windows both match the same title.
        let profileC = (item: 103, title: "Project Board - Google Chrome - Personal", frame: Optional(chromeFrame))
        switch AXHelper.selectMatchingWindow(candidates: [profileC, profileB], targetTitle: "Project Board", targetFrame: chromeFrame) {
        case .ambiguous: break
        default: preconditionFailure("Two overlapping Chrome profile windows with matching titles must remain .ambiguous")
        }

        // AXWebArea search predicate scans huge/deep Chromium DOMs in one IPC call while failing closed on cap/bounds errors.
        var deeplyNested = FakeAXNode(role: "AXGroup", children: (0..<1200).map { _ in FakeAXNode(role: "AXGroup") })
        for _ in 0..<30 {
            deeplyNested = FakeAXNode(role: "AXGroup", children: [deeplyNested])
        }
        let webArea = FakeAXNode(role: "AXWebArea", children: [deeplyNested])
        // Simulate a Chrome window with 150 open tabs in AXTabGroup alongside AXWebArea.
        let chromeTabs = (0..<150).map { _ in FakeAXNode(role: "AXTab", children: [FakeAXNode(role: "AXButton")]) }
        let chromeRoot = FakeAXNode(role: "AXWindow", children: [
            FakeAXNode(role: "AXTabGroup", children: chromeTabs),
            webArea,
        ])
        let visiblePwdRect = CGRect(x: 120, y: 240, width: 220, height: 32)
        let offscreenPwdRect = CGRect(x: 120, y: 2400, width: 220, height: 32)
        let webSearchAdapter = AXHelper.SecureScanAdapter<FakeAXNode>(
            isSecureField: { $0.secure },
            bounds: { $0.bounds },
            role: { $0.role },
            children: { n, _ in n.children },
            searchWebAreaTextFields: { _ in
                [
                    FakeAXNode(role: "AXTextField", secure: false, bounds: CGRect(x: 120, y: 180, width: 220, height: 32)),
                    FakeAXNode(role: "AXTextField", secure: true, bounds: visiblePwdRect),
                    FakeAXNode(role: "AXTextField", secure: true, bounds: offscreenPwdRect),
                ]
            },
            now: { Date() }
        )
        let chromeScan = AXHelper.scanSecureNodes(root: chromeRoot, windowFrame: wf, adapter: webSearchAdapter)
        precondition(chromeScan.coverage == .complete && !chromeScan.unredactedSecureField, "Chrome AXWebArea search predicate must succeed on deep DOM with 150 tabs")
        precondition(chromeScan.rects == [visiblePwdRect], "Only visible password field rect must be recorded, got \(chromeScan.rects)")

        // Empty web-area text field list (page with 0 inputs) succeeds cleanly.
        let emptyWebAdapter = AXHelper.SecureScanAdapter<FakeAXNode>(
            isSecureField: { $0.secure },
            bounds: { $0.bounds },
            role: { $0.role },
            children: { n, _ in n.children },
            searchWebAreaTextFields: { _ in [] },
            now: { Date() }
        )
        let emptyWebScan = AXHelper.scanSecureNodes(root: chromeRoot, windowFrame: wf, adapter: emptyWebAdapter)
        precondition(emptyWebScan.coverage == .complete && emptyWebScan.rects.isEmpty)

        // Password field with unreadable bounds returned by search predicate MUST fail closed.
        let unreadableWebAdapter = AXHelper.SecureScanAdapter<FakeAXNode>(
            isSecureField: { $0.secure },
            bounds: { $0.bounds },
            role: { $0.role },
            children: { n, _ in n.children },
            searchWebAreaTextFields: { _ in [FakeAXNode(role: "AXTextField", secure: true, bounds: nil)] },
            now: { Date() }
        )
        let unreadableWebScan = AXHelper.scanSecureNodes(root: chromeRoot, windowFrame: wf, adapter: unreadableWebAdapter)
        precondition(unreadableWebScan.coverage == .unreadableSecureBounds && unreadableWebScan.unredactedSecureField)

        // Exceeding maxWebTextFields in search predicate MUST fail closed with .budgetExceeded.
        let overflowWebAdapter = AXHelper.SecureScanAdapter<FakeAXNode>(
            isSecureField: { $0.secure },
            bounds: { $0.bounds },
            role: { $0.role },
            children: { n, _ in n.children },
            searchWebAreaTextFields: { _ in (0..<6).map { _ in FakeAXNode(role: "AXTextField") } },
            now: { Date() }
        )
        let overflowWebScan = AXHelper.scanSecureNodes(root: chromeRoot, windowFrame: wf, adapter: overflowWebAdapter, maxWebTextFields: 5)
        precondition(overflowWebScan.coverage == .budgetExceeded && overflowWebScan.unredactedSecureField)

        // Unsupported search predicate (returns nil) falls back to bounded BFS and fails closed on huge deep DOM.
        let fallbackWebAdapter = AXHelper.SecureScanAdapter<FakeAXNode>(
            isSecureField: { $0.secure },
            bounds: { $0.bounds },
            role: { $0.role },
            children: { n, _ in n.children },
            searchWebAreaTextFields: { _ in nil },
            now: { Date() }
        )
        let fallbackWebScan = AXHelper.scanSecureNodes(root: chromeRoot, windowFrame: wf, adapter: fallbackWebAdapter)
        precondition(fallbackWebScan.coverage != .complete && fallbackWebScan.unredactedSecureField)

        // Same live window check tolerates title/generation churn on the same windowID while rejecting window switches.
        let t1 = RecorderWindowTarget(bundle: "com.google.Chrome", title: "Tab A", frame: chromeFrame, restricted: false, generation: 1)!
        let t2 = RecorderWindowTarget(bundle: "com.google.Chrome", title: "Tab A — Loading", frame: chromeFrame, restricted: false, generation: 2)!
        let tOtherApp = RecorderWindowTarget(bundle: "com.apple.Safari", title: "Tab A", frame: chromeFrame, restricted: false, generation: 2)!
        precondition(ContextRecorder.isSameLiveWindow(t1, t2, windowID: 777, liveWindowID: 777))
        precondition(!ContextRecorder.isSameLiveWindow(t1, t2, windowID: 777, liveWindowID: 888))
        precondition(!ContextRecorder.isSameLiveWindow(t1, tOtherApp, windowID: 777, liveWindowID: 777))

        // ContextRecorder surfaces accurate skipReason diagnostics when zero screens were captured.
        func snapshotSkipReason(_ rec: ContextRecorder) async -> String? {
            await withCheckedContinuation { cont in
                rec.snapshotEpisode { _, reason in cont.resume(returning: reason) }
            }
        }
        let skipRec = ContextRecorder(enableLiveCapture: false)
        skipRec.updateFrontmost(
            app: "", bundleId: "", pid: 0, window: "", windowID: 0, frame: nil,
            secureRects: [], secureCoverage: .missingRoot, secureInput: false,
            blocked: true, terminal: false, isUnswitch: true
        )
        skipRec.start()
        try? await Task.sleep(nanoseconds: 50_000_000)
        let firstSkipReason = await snapshotSkipReason(skipRec)
        precondition(firstSkipReason == "only_unswitch", "Unswitch self focus must classify as only_unswitch")

        // Moving from Unswitch to a Chrome window whose secure scan was incomplete records redaction_incomplete,
        // and returning to Unswitch afterward must NOT overwrite that concrete cause with only_unswitch.
        skipRec.updateFrontmost(
            app: "Google Chrome", bundleId: "com.google.Chrome", pid: 4321, window: "Portal", windowID: 901,
            frame: chromeFrame, secureRects: [], secureCoverage: .budgetExceeded, secureInput: false,
            blocked: false, terminal: false, isUnswitch: false
        )
        skipRec.updateFrontmost(
            app: "", bundleId: "", pid: 0, window: "", windowID: 0, frame: nil,
            secureRects: [], secureCoverage: .missingRoot, secureInput: false,
            blocked: true, terminal: false, isUnswitch: true
        )
        try? await Task.sleep(nanoseconds: 50_000_000)
        let secondSkipReason = await snapshotSkipReason(skipRec)
        precondition(secondSkipReason == "redaction_incomplete", "Returning to Unswitch must preserve prior redaction_incomplete skipReason")
        await skipRec.stopAndAwait(clearBuffer: true, final: true)

        // isUnswitchWindowTitle must protect real Unswitch windows/tabs while never blocking Chrome profiles
        // named "Unswitch" or unrelated pages/repos that mention Unswitch.
        for ownTitle in [
            "Unswitch",
            "Unswitch — Local AI",
            "Unswitch – Notes",
            "Unswitch - Google Chrome",
            "Unswitch - Google Chrome - Personal",
            "Unswitch - Google Chrome - Unswitch",
            "Unswitch — Mozilla Firefox",
            "Unswitch - Audio playing - Google Chrome - Work",
            "(1) Unswitch - Google Chrome",
            "• Unswitch",
            "http://localhost:8787",
            "127.0.0.1:8787 - Google Chrome",
            "DevTools - http://localhost:8787/",
        ] {
            precondition(
                NativeGuardrails.isUnswitchWindowTitle(ownTitle, ownPorts: [8787, 5173]),
                "Expected real Unswitch title \(ownTitle) to be protected"
            )
        }
        for otherTitle in [
            "Inbox - Google Chrome - Unswitch",
            "New Tab - Google Chrome - Unswitch",
            "Sales Portal - Google Chrome - Unswitch",
            "Dashboard - Microsoft Edge - Unswitch Work",
            "Other - Unswitch",
            "Pull requests · unswitch-agent/unswitch - Google Chrome",
            "unswitch-agent/unswitch: Open-source harness - Google Chrome",
            "Re: Unswitch launch - Gmail - Google Chrome",
            "Unswitch Docs - Google Docs - Google Chrome",
        ] {
            precondition(
                !NativeGuardrails.isUnswitchWindowTitle(otherTitle, ownPorts: [8787, 5173]),
                "Non-Unswitch Chrome profile/page title \(otherTitle) must NOT be misclassified as Unswitch"
            )
        }

        // First frame on a window and continuous 2fps frames past maxDeferSeconds must flush immediately (zero settle starvation).
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)
        precondition(ContextRecorder.shouldFlushPendingImmediately(keptWindowKey: nil, nextWindowKey: "com.google.Chrome|portal", firstReceivedAt: t0, now: t0))
        precondition(ContextRecorder.shouldFlushPendingImmediately(keptWindowKey: "com.apple.Safari|docs", nextWindowKey: "com.google.Chrome|portal", firstReceivedAt: t0, now: t0))
        precondition(!ContextRecorder.shouldFlushPendingImmediately(keptWindowKey: "com.google.Chrome|portal", nextWindowKey: "com.google.Chrome|portal", firstReceivedAt: t0, now: t0.addingTimeInterval(0.5)))
        precondition(ContextRecorder.shouldFlushPendingImmediately(keptWindowKey: "com.google.Chrome|portal", nextWindowKey: "com.google.Chrome|portal", firstReceivedAt: t0, now: t0.addingTimeInterval(1.25)))

        // End-to-end multi-profile Chrome observation regression:
        // 1) Start on Unswitch, switch to a Chrome tab under a different user identity/profile without any frame arriving,
        //    switch back to Unswitch -> skipReason MUST be "no_frames_captured", NEVER falsely "only_unswitch".
        func snapshotEpisodeResult(_ rec: ContextRecorder) async -> ([RecordedScreenDTO], String?) {
            await withCheckedContinuation { cont in
                rec.snapshotEpisode { screens, reason in cont.resume(returning: (screens, reason)) }
            }
        }
        let noFrameRec = ContextRecorder(enableLiveCapture: false)
        noFrameRec.updateFrontmost(
            app: "Google Chrome", bundleId: "com.google.Chrome", pid: 4321,
            window: "Unswitch - Google Chrome - Personal", windowID: 900, frame: chromeFrame,
            secureRects: [], secureCoverage: .complete, secureInput: false,
            blocked: true, terminal: false, isUnswitch: true
        )
        noFrameRec.start()
        noFrameRec.updateFrontmost(
            app: "Google Chrome", bundleId: "com.google.Chrome", pid: 4321,
            window: "Sales Portal - Google Chrome - Unswitch", windowID: 902, frame: chromeFrame,
            secureRects: [], secureCoverage: .complete, secureInput: false,
            blocked: false, terminal: false, isUnswitch: false
        )
        noFrameRec.updateFrontmost(
            app: "Google Chrome", bundleId: "com.google.Chrome", pid: 4321,
            window: "Unswitch - Google Chrome - Personal", windowID: 900, frame: chromeFrame,
            secureRects: [], secureCoverage: .complete, secureInput: false,
            blocked: true, terminal: false, isUnswitch: true
        )
        try? await Task.sleep(nanoseconds: 50_000_000)
        let (noFrameScreens, noFrameReason) = await snapshotEpisodeResult(noFrameRec)
        precondition(noFrameScreens.isEmpty && noFrameReason == "no_frames_captured", "Expected no_frames_captured after visiting non-Unswitch Chrome window, got \(String(describing: noFrameReason))")
        await noFrameRec.stopAndAwait(clearBuffer: true, final: true)

        // 2) Start on Unswitch, switch to Chrome Profile B ("Sales Portal - Google Chrome - Unswitch"), ingest a frame,
        //    bump focusGeneration on the same live window, then switch back to Unswitch -> MUST retain captured screen!
        let chromeRec = ContextRecorder(enableLiveCapture: false)
        let testFrame = CGRect(x: 0, y: 0, width: 400, height: 300)
        chromeRec.updateFrontmost(
            app: "Google Chrome", bundleId: "com.google.Chrome", pid: 4321,
            window: "Unswitch - Google Chrome - Personal", windowID: 900, frame: testFrame,
            secureRects: [], secureCoverage: .complete, secureInput: false,
            blocked: true, terminal: false, isUnswitch: true
        )
        chromeRec.start()
        chromeRec.updateFrontmost(
            app: "Google Chrome", bundleId: "com.google.Chrome", pid: 4321,
            window: "Sales Portal - Google Chrome - Unswitch", windowID: 902, frame: testFrame,
            secureRects: [], secureCoverage: .complete, secureInput: false,
            blocked: false, terminal: false, isUnswitch: false
        )
        if let ctx = CGContext(
            data: nil,
            width: 400,
            height: 300,
            bitsPerComponent: 8,
            bytesPerRow: 400 * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) {
            ctx.setFillColor(CGColor(red: 0.96, green: 0.97, blue: 0.99, alpha: 1))
            ctx.fill(CGRect(x: 0, y: 0, width: 400, height: 300))
            if let img = ctx.makeImage() {
                await chromeRec.ingestSyntheticFrameForTesting(img, windowFrame: testFrame, windowID: 902)
                // Simulate same-window AX focus/title churn before switching back to Unswitch.
                chromeRec.updateFrontmost(
                    app: "Google Chrome", bundleId: "com.google.Chrome", pid: 4321,
                    window: "Sales Portal (Updated) - Google Chrome - Unswitch", windowID: 902, frame: testFrame,
                    secureRects: [], secureCoverage: .complete, secureInput: false,
                    blocked: false, terminal: false, isUnswitch: false
                )
                chromeRec.updateFrontmost(
                    app: "Google Chrome", bundleId: "com.google.Chrome", pid: 4321,
                    window: "Unswitch - Google Chrome - Personal", windowID: 900, frame: testFrame,
                    secureRects: [], secureCoverage: .complete, secureInput: false,
                    blocked: true, terminal: false, isUnswitch: true
                )
                let (capturedScreens, capturedReason) = await snapshotEpisodeResult(chromeRec)
                precondition(capturedScreens.count == 1, "Expected 1 captured Chrome Profile B screen, got \(capturedScreens.count)")
                precondition(capturedScreens[0].app == "Google Chrome")
                precondition(capturedScreens[0].window == "Sales Portal - Google Chrome - Unswitch")
                precondition(capturedScreens[0].keyframeJpegBase64 != nil)
                precondition(capturedReason == nil, "Expected nil skipReason after capturing screen, got \(String(describing: capturedReason))")
            }
        }
        await chromeRec.stopAndAwait(clearBuffer: true, final: true)

        // Two identically sized Chrome windows (e.g. Unswitch + Google Contacts) must disambiguate cleanly by CGWindowID.
        let sameSize = CGRect(x: 0, y: 25, width: 1280, height: 803)
        let twoChrome: [(item: String, windowID: CGWindowID?, title: String, frame: CGRect?)] = [
            (item: "unswitch", windowID: 11001, title: "", frame: sameSize),
            (item: "contacts", windowID: 11073, title: "", frame: sameSize),
        ]
        if case .matched(let picked) = AXHelper.selectMatchingWindowWithID(
            candidates: twoChrome,
            targetWindowID: 11073,
            targetTitle: "",
            targetFrame: sameSize
        ) {
            precondition(picked == "contacts", "Expected CGWindowID disambiguation to pick contacts window")
        } else {
            preconditionFailure("Expected CGWindowID disambiguation to match unambiguously")
        }
        // Without a CGWindowID, two identical frames with empty titles must still fail closed as .ambiguous.
        if case .ambiguous = AXHelper.selectMatchingWindowWithID(
            candidates: twoChrome,
            targetWindowID: nil,
            targetTitle: "",
            targetFrame: sameSize
        ) {
            // Expected fail-closed behavior.
        } else {
            preconditionFailure("Expected identical untitled windows without CGWindowID to remain ambiguous")
        }

        // Giant native Excel workbook (> 6000 cells + huge Ribbon AXTabGroup) MUST complete cleanly
        // when bundleId == com.microsoft.Excel while still detecting & redacting AXSheet password dialogs;
        // meanwhile generic non-spreadsheet apps with identical huge trees MUST still fail closed (.budgetExceeded).
        let hugeSheetCells = (0..<6000).map { _ in FakeAXNode(role: "AXCell", children: [FakeAXNode(role: "AXStaticText")]) }
        let hugeRibbon = FakeAXNode(role: "AXTabGroup", children: (0..<2500).map { _ in FakeAXNode(role: "AXGroup", children: [FakeAXNode(role: "AXButton")]) })
        let sheetPwdRect = CGRect(x: 320, y: 260, width: 220, height: 28)
        let hugeExcelWin = FakeAXNode(role: "AXWindow", children: [
            hugeRibbon,
            FakeAXNode(role: "AXLayoutArea", children: [FakeAXNode(role: "AXTable", children: hugeSheetCells)]),
            FakeAXNode(role: "AXSheet", children: [FakeAXNode(role: "AXTextField", secure: true, bounds: sheetPwdRect)]),
        ])
        let excelFastScan = AXHelper.scanSecureNodes(
            root: hugeExcelWin,
            windowFrame: wf,
            adapter: fakeAdapter,
            bundleId: "com.microsoft.Excel",
            maxNodes: 4000,
            maxChildren: 1000
        )
        precondition(excelFastScan.coverage == .complete && excelFastScan.rects == [sheetPwdRect], "Excel giant grid must complete and still redact AXSheet password dialog, got \(excelFastScan.coverage)")
        let genericHugeScan = AXHelper.scanSecureNodes(
            root: hugeExcelWin,
            windowFrame: wf,
            adapter: fakeAdapter,
            bundleId: "com.example.GenericApp",
            maxNodes: 4000,
            maxChildren: 1000
        )
        precondition(genericHugeScan.coverage != .complete && genericHugeScan.unredactedSecureField, "Generic non-spreadsheet app with huge table must still fail closed")

        // Multi-profile Chrome AXTitle suffix ("... - Google Chrome - Personal") loosely matches SCWindow title ("... - Google Chrome").
        precondition(AXHelper.titlesLooselyMatch("Google Contacts - Google Chrome - Personal", "Google Contacts - Google Chrome"))
        precondition(!AXHelper.titlesLooselyMatch("Different Tab - Google Chrome - Personal", "Google Contacts - Google Chrome"))
    }
}
