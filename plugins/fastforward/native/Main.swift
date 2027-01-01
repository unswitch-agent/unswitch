// Entrypoint & @MainActor coordinator for the Unswitch Fast-Forward & Ghost-Text native macOS helper.
// Communicates strictly over local stdin/stdout NDJSON with the Unswitch Node runtime (zero open ports).
import AppKit
import ApplicationServices
import Darwin
import Foundation
@preconcurrency import ScreenCaptureKit

@MainActor
final class ObserverCoordinator: NSObject, NSApplicationDelegate {
    private var config = ObserverConfig()
    private let recorder = ContextRecorder()
    private let eventTap = EventTap()
    private let activity = ActivityBuffer()
    private let ghost = GhostTextEngine()
    private let computerUseOverlay = ComputerUseOverlay()
    private let observationOverlay = ComputerUseOverlay()
    private let nextClicks = NextClicks()
    private let hitTestQueue = DispatchQueue(label: "unswitch.fastforward.hittest", qos: .userInitiated)
    private var pruneTimer: Timer?
    private var frontRefreshTimer: Timer?
    private var observationTimeoutTimer: Timer?
    private var observationHardCapTimer: Timer?
    private var observing = false
    private let maxObservationSeconds: TimeInterval = 300 // 5-minute idle safety auto-stop
    private let hardMaxObservationSeconds: TimeInterval = 1800 // 30-minute non-resettable hard max cap
    private let hostPolicy: ObserverPolicy

    init(hostPolicy: ObserverPolicy) {
        self.hostPolicy = hostPolicy
        super.init()
    }
    private var axObserver: AXObserver?
    private var axObservedPid: pid_t = 0
    private var pendingAXRefresh: DispatchWorkItem?
    private var pendingThrottledRefresh: DispatchWorkItem?
    private var lastFrontmostRefresh: TimeInterval = 0
    private var signalSources: [DispatchSourceSignal] = []
    private var shuttingDown = false
    private var configEpoch: UInt64 = 0
    private var configTask: Task<Void, Never>?
    private var observationEpoch: UInt64 = 0
    private var observationTask: Task<Void, Never>?
    private var lastEmittedObserving = false
    private var lastBlockedNoticeAt: TimeInterval = 0
    private var frontPid: pid_t = 0
    private var frontAppName = ""
    private var frontBundleId = ""
    private var frontWindowTitle = ""
    private var minimizedUnswitchWindows: [(pid: pid_t, element: AXUIElement)] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSWorkspace.shared.notificationCenter.addObserver(
            self,
            selector: #selector(appActivated(_:)),
            name: NSWorkspace.didActivateApplicationNotification,
            object: nil
        )
        NSWorkspace.shared.notificationCenter.addObserver(
            self,
            selector: #selector(spaceChanged(_:)),
            name: NSWorkspace.activeSpaceDidChangeNotification,
            object: nil
        )

        ghost.latestScreenTextProvider = { [weak self] app in
            self?.recorder.latestText(forApp: app) ?? ""
        }
        ghost.onFieldCommitted = { [weak self] originApp, originBundleId, originWindow, fresh in
            guard let self, self.observing, self.config.promptPrepEnabled, self.config.shareTypedContext, !self.config.paused else { return }
            self.activity.record(kind: "typed", app: originApp, bundleId: originBundleId, window: originWindow, detail: fresh)
        }

        eventTap.onAcceptTap = { [weak self] in
            self?.handleAcceptTap()
        }
        eventTap.onAcceptGhost = { [weak self] in
            guard let self, self.config.ghostTextEnabled, self.ghost.hasSuggestion, self.ghost.isRecentlyTyped else { return }
            _ = self.ghost.acceptAll()
        }
        eventTap.onDismiss = { [weak self] in
            guard let self else { return }
            self.ghost.dismiss()
            if self.observing {
                Task { @MainActor in
                    await self.stopObservation(clearBuffer: true)
                }
            }
        }
        eventTap.onHardwareEscape = { [weak self] in
            if TapState.shared.computerUseActive {
                TapState.shared.computerUseActive = false
                self?.computerUseOverlay.hide()
            }
            _ = self?.restoreUnswitchWindows(bringToFront: true)
            StdoutEmitter.send(["event": "hardware_escape"])
        }
        eventTap.onKeystroke = { [weak self] keyCode, flags in
            guard let self else { return }
            if self.observing && self.config.promptPrepEnabled && !self.config.paused {
                self.recorder.noteInput()
                self.bumpObservationTimeout()
            }
            self.ghost.handleKeystroke(keyCode: keyCode, flags: flags)
            self.nextClicks.typed()
        }
        eventTap.onMouseClick = { [weak self] point in
            guard let self else { return }
            self.ghost.dismiss()
            self.nextClicks.clicked(at: point)
            if self.observing && self.config.promptPrepEnabled && !self.config.paused {
                self.refreshFrontmost()
                self.recorder.noteClick(at: point)
                self.bumpObservationTimeout()
                let pid = self.frontPid
                guard pid > 0 else { return }
                let bid = self.frontBundleId
                let app = self.frontAppName
                let win = self.frontWindowTitle
                let extra = self.config.extraBlockedBundleIds
                let ports = self.config.ownPorts
                let blocked = NativeGuardrails.isBlocked(bid, appName: app, extra: extra) ||
                    NativeGuardrails.isTerminal(bid) ||
                    NativeGuardrails.isUnswitchWindowTitle(win, ownPorts: ports)
                if !blocked && !NativeGuardrails.isSecureInputEnabled() {
                    let activityBuffer = self.activity
                    let activityEpoch = activityBuffer.currentEpoch
                    self.hitTestQueue.async {
                        if let desc = AXHelper.describeElement(
                            at: point,
                            expectedPID: pid,
                            expectedBundleId: bid,
                            expectedAppName: app,
                            ownPorts: ports,
                            extraBlocked: extra
                        ) {
                            activityBuffer.record(kind: "clicked", app: app, bundleId: bid, window: win, detail: desc, expectedEpoch: activityEpoch)
                        }
                    }
                }
            }
        }
        eventTap.onNextClick = { [weak self] number in self?.nextClicks.press(number) }
        eventTap.onClipboardShortcut = { [weak self] beforeChangeCount in
            self?.handleClipboardCapture(beforeChangeCount: beforeChangeCount)
        }

        NativeGuardrails.configureBrand(bundleId: hostPolicy.brandBundleId, names: hostPolicy.brandNames)
        config = hostPolicy.apply(ObserverConfig())
        ghost.allowBrokerCompletion = !hostPolicy.endpoint.isEmpty
        if let brand = config.brandNames?.last?.trimmingCharacters(in: .whitespacesAndNewlines), !brand.isEmpty {
            computerUseOverlay.brandName = brand
            observationOverlay.brandName = brand
        }
        TapState.shared.lastPasteboardChangeCount = NSPasteboard.general.changeCount
        refreshFrontmost()
        pruneTimer = Timer.scheduledTimer(withTimeInterval: 60.0, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.ghost.pruneMemory() }
        }
        frontRefreshTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.eventTap.updateEscapeReadiness()
                if self.computerUseOverlay.liveDesktopLost {
                    self.computerUseOverlay.hide()
                    TapState.shared.computerUseActive = false
                    StdoutEmitter.send(["event": "live_desktop_overlay_lost"])
                }
                if !self.observing {
                    self.eventTap.upgradeTapIfNeeded()
                }
                guard self.observing, self.config.promptPrepEnabled, !self.config.paused else { return }
                self.refreshFrontmost()
            }
        }

        installSignalHandlers()
        startStdinLoop()
        StdoutEmitter.send(["event": "ready"])
    }

    private func installSignalHandlers() {
        signal(SIGPIPE, SIG_IGN)
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            src.setEventHandler { [weak self] in
                Task { @MainActor in
                    self?.shutdownAndExit()
                }
            }
            src.resume()
            signalSources.append(src)
        }
    }

    /**
     * Tears down ScreenCaptureKit cleanly before exiting so macOS immediately clears the purple
     * Screen Sharing / Screen Recording menu-bar indicator rather than leaving it stuck after SIGKILL.
     */
    private func shutdownAndExit(replyId: String? = nil) {
        guard !shuttingDown else { return }
        shuttingDown = true
        configEpoch &+= 1
        pruneTimer?.invalidate()
        pruneTimer = nil
        frontRefreshTimer?.invalidate()
        frontRefreshTimer = nil
        observationTimeoutTimer?.invalidate()
        observationTimeoutTimer = nil
        observationHardCapTimer?.invalidate()
        observationHardCapTimer = nil
        observing = false
        pendingAXRefresh?.cancel()
        pendingAXRefresh = nil
        detachAXObserver()
        TapState.shared.computerUseActive = false
        computerUseOverlay.hide()
        observationOverlay.hide()
        _ = restoreUnswitchWindows(bringToFront: false)
        eventTap.stop()
        ghost.dismiss()
        nextClicks.stop()

        let hardExit = DispatchWorkItem {
            if let id = replyId {
                StdoutEmitter.send(["reply": id, "ok": true])
            }
            fflush(stdout)
            exit(0)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3.0, execute: hardExit)

        Task { @MainActor [weak self] in
            await self?.recorder.stopAndAwait(clearBuffer: true, final: true)
            hardExit.cancel()
            if let id = replyId {
                StdoutEmitter.send(["reply": id, "ok": true])
            }
            fflush(stdout)
            exit(0)
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        observationTimeoutTimer?.invalidate()
        observationTimeoutTimer = nil
        observationHardCapTimer?.invalidate()
        observationHardCapTimer = nil
        observing = false
        TapState.shared.computerUseActive = false
        computerUseOverlay.hide()
        observationOverlay.hide()
        _ = restoreUnswitchWindows(bringToFront: false)
        recorder.stop(clearBuffer: true)
        eventTap.stop()
        ghost.dismiss()
        nextClicks.stop()
    }

    @objc private func appActivated(_ note: Notification) {
        ghost.appActivated()
        refreshFrontmost()
        computerUseOverlay.reassertFront()
        observationOverlay.reassertFront()
        if observing && config.promptPrepEnabled && !config.paused {
            recorder.noteInput()
            bumpObservationTimeout()
            if !NativeGuardrails.isBlocked(frontBundleId, appName: frontAppName, extra: config.extraBlockedBundleIds),
               !NativeGuardrails.isUnswitchWindowTitle(frontWindowTitle, ownPorts: config.ownPorts) {
                activity.record(kind: "switchedApp", app: frontAppName, bundleId: frontBundleId, window: frontWindowTitle, detail: frontAppName)
            }
        }
    }

    @objc private func spaceChanged(_ note: Notification) {
        computerUseOverlay.reassertFront()
        observationOverlay.reassertFront()
        if observing && config.promptPrepEnabled && !config.paused {
            refreshFrontmost()
        }
    }

    private func detachAXObserver() {
        pendingAXRefresh?.cancel()
        pendingAXRefresh = nil
        pendingThrottledRefresh?.cancel()
        pendingThrottledRefresh = nil
        if let obs = axObserver {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(obs), .defaultMode)
            axObserver = nil
        }
        axObservedPid = 0
    }

    private func scheduleAXFocusRefresh() {
        pendingAXRefresh?.cancel()
        let work = DispatchWorkItem { [weak self] in
            Task { @MainActor [weak self] in
                self?.pendingAXRefresh = nil
                self?.refreshFrontmost()
            }
        }
        pendingAXRefresh = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05, execute: work)
    }

    /// Dragging a window sends a stream of notifications, and each refresh can read the whole window.
    /// The first one refreshes at once. Later ones share a refresh, never more than 100 ms away,
    /// so the areas to black out stay current during the drag.
    private func throttleFrontmostRefresh() {
        guard pendingThrottledRefresh == nil else { return }
        let wait = lastFrontmostRefresh + 0.1 - ProcessInfo.processInfo.systemUptime
        guard wait > 0 else { return refreshFrontmost() }
        let work = DispatchWorkItem { [weak self] in
            Task { @MainActor [weak self] in
                self?.pendingThrottledRefresh = nil
                self?.refreshFrontmost()
            }
        }
        pendingThrottledRefresh = work
        DispatchQueue.main.asyncAfter(deadline: .now() + wait, execute: work)
    }

    private func attachAXObserver(pid: pid_t) {
        if axObservedPid == pid && axObserver != nil { return }
        detachAXObserver()
        guard pid > 0, AXIsProcessTrusted() else { return }
        let callback: AXObserverCallback = { _, _, notif, refcon in
            guard let refcon else { return }
            let coordinator = Unmanaged<ObserverCoordinator>.fromOpaque(refcon).takeUnretainedValue()
            let name = notif as String
            Task { @MainActor in
                switch name {
                case kAXFocusedUIElementChangedNotification:
                    coordinator.scheduleAXFocusRefresh()
                case kAXWindowMovedNotification, kAXWindowResizedNotification, kAXTitleChangedNotification:
                    coordinator.throttleFrontmostRefresh()
                default:
                    coordinator.refreshFrontmost()
                }
            }
        }
        var obs: AXObserver?
        guard AXObserverCreate(pid, callback, &obs) == .success, let obs else { return }
        let appEl = AXUIElementCreateApplication(pid)
        let refcon = Unmanaged.passUnretained(self).toOpaque()
        let notifications = [
            kAXFocusedWindowChangedNotification,
            kAXFocusedUIElementChangedNotification,
            kAXMainWindowChangedNotification,
            kAXTitleChangedNotification,
            kAXWindowMovedNotification,
            kAXWindowResizedNotification,
        ]
        for name in notifications {
            _ = AXObserverAddNotification(obs, appEl, name as CFString, refcon)
        }
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(obs), .defaultMode)
        axObserver = obs
        axObservedPid = pid
    }

    private var shouldInspectFrontmost: Bool {
        !config.paused && ((observing && config.promptPrepEnabled) || config.ghostTextEnabled)
    }

    private func clearFrontmostState() {
        detachAXObserver()
        frontAppName = ""
        frontBundleId = ""
        frontWindowTitle = ""
        recorder.updateFrontmost(
            app: "",
            bundleId: "",
            pid: 0,
            window: "",
            windowID: 0,
            frame: nil,
            secureRects: [],
            secureCoverage: .missingRoot,
            secureInput: NativeGuardrails.isSecureInputEnabled(),
            blocked: true,
            terminal: false
        )
    }

    private func refreshFrontmost(force: Bool = false, scanSecureFields: Bool = false) {
        defer { lastFrontmostRefresh = ProcessInfo.processInfo.systemUptime }
        let secureInput = NativeGuardrails.isSecureInputEnabled()
        TapState.shared.secureInputEnabled = secureInput
        TapState.shared.lastPasteboardChangeCount = NSPasteboard.general.changeCount
        guard let app = NSWorkspace.shared.frontmostApplication else {
            frontPid = 0
            TapState.shared.frontmostPid = 0
            clearFrontmostState()
            return
        }
        frontPid = app.processIdentifier
        TapState.shared.frontmostPid = app.processIdentifier
        guard force || shouldInspectFrontmost else {
            clearFrontmostState()
            return
        }
        let name = app.localizedName ?? app.bundleIdentifier ?? "Unknown"
        let bid = app.bundleIdentifier ?? ""
        frontAppName = name
        frontBundleId = bid
        let blockedByApp = NativeGuardrails.isBlocked(bid, appName: name, extra: config.extraBlockedBundleIds)
        let terminal = NativeGuardrails.isTerminal(bid)

        if blockedByApp {
            let isUnswitchSelf = NativeGuardrails.isUnswitchApp(bid, appName: name)
            detachAXObserver()
            frontAppName = ""
            frontBundleId = ""
            frontWindowTitle = ""
            recorder.updateFrontmost(
                app: "",
                bundleId: "",
                pid: 0,
                window: "",
                windowID: 0,
                frame: nil,
                secureRects: [],
                secureCoverage: .missingRoot,
                secureInput: secureInput,
                blocked: true,
                terminal: false,
                isUnswitch: isUnswitchSelf
            )
            return
        }

        if shouldInspectFrontmost {
            attachAXObserver(pid: app.processIdentifier)
        }
        AXHelper.enableRendererAccessibility(pid: app.processIdentifier, bundleId: bid)
        let info = AXHelper.frontmostWindowInfo(
            pid: app.processIdentifier,
            bundleId: bid,
            appName: name,
            ownPorts: config.ownPorts,
            // Only a recording needs the areas to black out. Ghost Text alone needs the app and the title.
            scanSecureFields: scanSecureFields || (observing && config.promptPrepEnabled)
        )
        frontWindowTitle = info.title
        let unswitchWindow = info.focusedIsUnswitch || NativeGuardrails.isUnswitchWindowTitle(info.title, ownPorts: config.ownPorts)
        recorder.updateFrontmost(
            app: name,
            bundleId: bid,
            pid: app.processIdentifier,
            window: info.title,
            windowID: info.windowID,
            frame: info.frame,
            secureRects: info.secureRects,
            secureCoverage: info.secureCoverage,
            secureInput: secureInput,
            blocked: unswitchWindow,
            terminal: terminal,
            isUnswitch: unswitchWindow
        )
    }

    private func defaultObservationKeyText() -> String {
        if let custom = config.observationKeyText?.trimmingCharacters(in: .whitespacesAndNewlines), !custom.isEmpty {
            return custom
        }
        return config.hotkey == "alt-shift-f" ? "⌥⇧F" : "Right ⌥"
    }

    private func updateObservationPill() {
        guard observing else {
            observationOverlay.hide()
            return
        }
        observationOverlay.update(
            active: true,
            label: config.observationLabel ?? "Observing screen on this Mac",
            escHint: config.observationHint ?? "to review",
            style: .observation,
            keyText: defaultObservationKeyText()
        )
    }

    private func bumpObservationTimeout() {
        observationTimeoutTimer?.invalidate()
        guard observing else {
            observationTimeoutTimer = nil
            return
        }
        observationTimeoutTimer = Timer.scheduledTimer(withTimeInterval: maxObservationSeconds, repeats: false) { [weak self] _ in
            Task { @MainActor in
                await self?.stopObservation(clearBuffer: true)
            }
        }
    }

    private func startObservation() {
        guard config.promptPrepEnabled && !config.paused else { return }
        guard CGPreflightScreenCaptureAccess() else {
            StdoutEmitter.send(["event": "permission_required", "permission": "screen-recording"])
            return
        }
        observationEpoch &+= 1
        let epoch = observationEpoch
        let previous = observationTask
        ghost.clearPendingField()
        activity.clear()
        observing = true
        ghost.isObserving = true
        TapState.shared.lastPasteboardChangeCount = NSPasteboard.general.changeCount
        refreshFrontmost()
        updateObservationPill()
        bumpObservationTimeout()
        observationHardCapTimer?.invalidate()
        observationHardCapTimer = Timer.scheduledTimer(withTimeInterval: hardMaxObservationSeconds, repeats: false) { [weak self] _ in
            Task { @MainActor in
                await self?.stopObservation(clearBuffer: true)
            }
        }
        lastEmittedObserving = true
        StdoutEmitter.send(["event": "observation_state", "observing": true])
        observationTask = Task { @MainActor [weak self] in
            await previous?.value
            guard let self, self.observationEpoch == epoch, self.observing, !self.shuttingDown,
                  self.config.promptPrepEnabled, !self.config.paused else { return }
            self.recorder.start()
        }
    }

    private func stopObservation(clearBuffer: Bool) async {
        observationEpoch &+= 1
        let epoch = observationEpoch
        let previous = observationTask
        observing = false
        ghost.isObserving = false
        observationTimeoutTimer?.invalidate()
        observationTimeoutTimer = nil
        observationHardCapTimer?.invalidate()
        observationHardCapTimer = nil
        observationOverlay.hide()
        if !shouldInspectFrontmost {
            clearFrontmostState()
        }
        if clearBuffer {
            ghost.clearPendingField()
            activity.clear()
        }
        let stopTask = Task { @MainActor [weak self] in
            await previous?.value
            guard let self else { return }
            await self.recorder.stopAndAwait(clearBuffer: clearBuffer)
            if !self.observing && self.lastEmittedObserving && self.observationEpoch == epoch {
                self.lastEmittedObserving = false
                StdoutEmitter.send(["event": "observation_state", "observing": false])
            }
        }
        observationTask = stopTask
        await stopTask.value
    }

    private func handleAcceptTap() {
        if TapState.shared.isHotkeyTestActive && !config.paused {
            TapState.shared.clearHotkeyTest()
            StdoutEmitter.send([
                "event": "hotkey_test_detected",
                "hotkey": config.hotkey,
                "mode": eventTap.mode,
            ])
            return
        }
        // Two-press Fast-Forward observation flow (Right Option is reserved for Fast-Forward):
        //   First press  -> start on-demand screen observation & show discrete local-only indicator
        //                   (arming from Unswitch is allowed; Unswitch itself still stays uncaptured).
        //   Second press -> trigger Fast-Forward prompt preparation (which snapshots and stops observing),
        //                   allowed even if the user switched back to Unswitch or another window.
        if config.promptPrepEnabled && !config.paused {
            if observing {
                StdoutEmitter.send(["event": "hotkey_triggered"])
                return
            }
            let frontApp = NSWorkspace.shared.frontmostApplication
            let rawBid = frontApp?.bundleIdentifier ?? ""
            let rawName = frontApp?.localizedName ?? rawBid
            refreshFrontmost(force: true)
            let isUnswitchSelf = NativeGuardrails.isUnswitchApp(rawBid, appName: rawName) ||
                NativeGuardrails.isUnswitchWindowTitle(frontWindowTitle, ownPorts: config.ownPorts)
            let blockedOther = !isUnswitchSelf && NativeGuardrails.isBlocked(rawBid, appName: rawName, extra: config.extraBlockedBundleIds)
            let secureInput = NativeGuardrails.isSecureInputEnabled()
            let blockedStart = blockedOther ||
                NativeGuardrails.isTerminal(rawBid) ||
                secureInput
            if blockedStart {
                let now = Date().timeIntervalSince1970
                if now - lastBlockedNoticeAt >= 8.0 {
                    lastBlockedNoticeAt = now
                    StdoutEmitter.send([
                        "event": "hotkey_blocked",
                        "reason": secureInput ? "secure-input" : "blocked-app",
                        "app": rawName,
                    ])
                }
                if !shouldInspectFrontmost { clearFrontmostState() }
                return
            }
            startObservation()
            if !observing && !shouldInspectFrontmost {
                clearFrontmostState()
            }
        }
    }

    private func handleClipboardCapture(beforeChangeCount: Int, original: (pid_t, String, String)? = nil, expectedObsEpoch: UInt64? = nil, expectedActivityEpoch: UInt64? = nil) {
        let obsEpoch = expectedObsEpoch ?? observationEpoch
        let actEpoch = expectedActivityEpoch ?? activity.currentEpoch
        guard obsEpoch == observationEpoch, actEpoch == activity.currentEpoch else { return }
        guard observing && config.promptPrepEnabled && config.shareTypedContext && !config.paused else { return }
        refreshFrontmost()
        // Terminals and Unswitch windows are excluded explicitly, not only via the blocklist.
        guard !NativeGuardrails.isBlocked(frontBundleId, appName: frontAppName, extra: config.extraBlockedBundleIds),
              !NativeGuardrails.isUnswitchWindowTitle(frontWindowTitle, ownPorts: config.ownPorts),
              !NativeGuardrails.isTerminal(frontBundleId),
              !NativeGuardrails.isSecureInputEnabled() else { return }
        let pid = frontPid
        let trimmedTitle = frontWindowTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard pid > 0, !trimmedTitle.isEmpty else { return }
        let target = (pid, frontBundleId, trimmedTitle)
        if let original {
            guard original == target else { return }
        } else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
                self?.handleClipboardCapture(
                    beforeChangeCount: beforeChangeCount,
                    original: target,
                    expectedObsEpoch: obsEpoch,
                    expectedActivityEpoch: actEpoch
                )
            }
            return
        }
        let pb = NSPasteboard.general
        let currentCount = pb.changeCount
        TapState.shared.lastPasteboardChangeCount = currentCount
        // Ignore stale clipboard contents from before the shortcut (e.g., copied earlier in a blocked app or terminal).
        guard currentCount != beforeChangeCount else { return }
        let types = Set(pb.types ?? [])
        for forbidden in NativeGuardrails.concealedPasteboardTypes where types.contains(forbidden) {
            return
        }
        guard let raw = pb.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return }
        let flat = raw.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        // Scrub full text BEFORE truncating so secrets crossing char 120 never leak truncated prefixes.
        let scrubbed = PhraseMemory.scrubSensitive(flat).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !scrubbed.isEmpty else { return }
        activity.record(kind: "copied", app: frontAppName, bundleId: frontBundleId, window: trimmedTitle, detail: String(scrubbed.prefix(120)), expectedEpoch: actEpoch)
    }

    static func loadRequiredHostPolicy() -> ObserverPolicy {
        guard let raw = ProcessInfo.processInfo.environment["UNSWITCH_OBSERVER_POLICY"], !raw.isEmpty,
              let value = try? JSONDecoder().decode(ObserverPolicy.self, from: Data(raw.utf8)) else {
            // Fail closed: run mode requires a broker-supplied host policy.
            exit(78)
        }
        return value
    }

    private func applyConfig(_ requested: ObserverConfig, epoch: UInt64) async {
        let next = hostPolicy.apply(requested)
        guard !shuttingDown, epoch == configEpoch else { return }
        NativeGuardrails.configureBrand(bundleId: next.brandBundleId, names: next.brandNames)
        if let brand = next.brandNames?.last?.trimmingCharacters(in: .whitespacesAndNewlines), !brand.isEmpty {
            computerUseOverlay.brandName = brand
            observationOverlay.brandName = brand
        }
        if !next.promptPrepEnabled || !next.shareTypedContext {
            activity.clear()
        } else {
            activity.purgeBlocked(extra: next.extraBlockedBundleIds)
        }
        recorder.purgeBlocked(extra: next.extraBlockedBundleIds)
        config = next
        TapState.shared.hotkeyMode = next.hotkey
        TapState.shared.paused = next.paused
        recorder.setMaxScreens(next.recorderScreens)
        recorder.setOwnPorts(next.ownPorts ?? [])
        ghost.configure(next)
        nextClicks.configure(next)
        refreshFrontmost()

        let computerUseOn = (next.computerUseEnabled ?? false) && !next.paused
        eventTap.updateEscapeReadiness(requested: computerUseOn)
        if !computerUseOn {
            TapState.shared.computerUseActive = false
            computerUseOverlay.hide()
            _ = restoreUnswitchWindows(bringToFront: false)
        }

        let needTap = computerUseOn || (!next.paused && (next.ghostTextEnabled || next.promptPrepEnabled || next.nextClicks))
        if needTap {
            eventTap.start()
        } else {
            eventTap.stop()
        }

        // Fast-Forward observation starts on the hotkey. Live Desktop captures individual
        // selected windows on a separate path while its sharing indicator is active.
        if !next.promptPrepEnabled || next.paused {
            await stopObservation(clearBuffer: true)
        } else if observing {
            updateObservationPill()
        }
    }

    private func handleCommand(_ cmd: IncomingCommand) {
        if shuttingDown && cmd.cmd != "quit" {
            if let id = cmd.id { StdoutEmitter.send(["reply": id, "ok": false, "error": "Shutting down"]) }
            return
        }
        switch cmd.cmd {
        case "configure":
            let replyId = cmd.id
            if let cfg = cmd.config {
                configEpoch &+= 1
                let epoch = configEpoch
                let previous = configTask
                configTask = Task { @MainActor [weak self] in
                    await previous?.value
                    await self?.applyConfig(cfg, epoch: epoch)
                    if let id = replyId { StdoutEmitter.send(["reply": id, "ok": true]) }
                }
            } else if let id = replyId {
                StdoutEmitter.send(["reply": id, "ok": true])
            }

        case "expect_external_input":
            if let untilMs = cmd.untilMs {
                TapState.shared.expectExternalInput(untilEpochSeconds: untilMs / 1000.0, leaseId: cmd.leaseId)
            } else {
                TapState.shared.clearExternalInputSoon(leaseId: cmd.leaseId)
            }
            if let id = cmd.id { StdoutEmitter.send(["reply": id, "ok": true]) }

        case "computer_use_overlay":
            let active = cmd.active == true && eventTap.escapeReady
            TapState.shared.computerUseActive = active
            computerUseOverlay.update(active: active, label: cmd.label, escHint: cmd.escHint,
                                      style: cmd.liveDesktop == true ? .liveDesktop : .computerUse)
            if !active && !minimizedUnswitchWindows.isEmpty {
                _ = restoreUnswitchWindows(bringToFront: false)
            }
            if let id = cmd.id {
                StdoutEmitter.send(["reply": id, "ok": cmd.active != true || active,
                                    "liveDesktopVisible": computerUseOverlay.liveDesktopVisible])
            }

        case "unswitch_window_visibility":
            let shouldMinimize = cmd.minimized == true
            let applied: Bool
            if shouldMinimize {
                applied = (hostPolicy.desktop && !config.paused) ? minimizeUnswitchWindows() : false
            } else {
                applied = restoreUnswitchWindows(bringToFront: cmd.bringToFront == true)
            }
            if let id = cmd.id { StdoutEmitter.send(["reply": id, "ok": true, "applied": applied]) }

        case "permissions":
            refreshFrontmost()
            let dto = buildPermissionsDTO()
            struct Reply: Encodable {
                let reply: String
                let ok: Bool
                let data: PermissionsDTO
            }
            if let id = cmd.id {
                StdoutEmitter.sendEncodable(Reply(reply: id, ok: true, data: dto))
            }

        case "request_permission":
            let replyId = cmd.id
            let requestedKinds = cmd.kinds
            let requestedKind = cmd.kind ?? "accessibility"
            let policy = self.hostPolicy
            Task { @MainActor [weak self] in
                guard let self else {
                    if let id = replyId { StdoutEmitter.send(["reply": id, "ok": false, "error": "Observer stopped"]) }
                    return
                }
                let isPermitted: (String) -> Bool = { kind in
                    switch kind {
                    case "accessibility", "input-monitoring":
                        return policy.desktop || policy.prompt || policy.ghost || policy.clicks == true
                    case "screen-recording":
                        return policy.desktop || policy.prompt
                    default:
                        return false
                    }
                }
                let granted: Bool
                if let requestedKinds, !requestedKinds.isEmpty {
                    let permittedKinds = requestedKinds.filter(isPermitted)
                    let results = await Self.requestPermissionsAsync(kinds: permittedKinds)
                    granted = !permittedKinds.isEmpty && results.count == permittedKinds.count && results.values.allSatisfy { $0 }
                } else if isPermitted(requestedKind) {
                    granted = await Self.requestPermissionAsync(kind: requestedKind)
                } else {
                    granted = false
                }
                self.refreshFrontmost()
                let dto = self.buildPermissionsDTO()
                struct Reply: Encodable {
                    let reply: String
                    let ok: Bool
                    let granted: Bool
                    let data: PermissionsDTO
                }
                if let id = replyId {
                    StdoutEmitter.sendEncodable(Reply(reply: id, ok: true, granted: granted, data: dto))
                }
            }

        case "snapshot_episode":
            guard !config.paused && (config.promptPrepEnabled) else {
                if let id = cmd.id { StdoutEmitter.send(["reply": id, "ok": false]) }
                return
            }
            ghost.flushLearning()
            refreshFrontmost()
            let events = activity.snapshot()
            let replyId = cmd.id ?? ""
            let wasObserving = observing
            recorder.snapshotEpisode { [weak self] screens, skipReason in
                struct EpisodePayload: Encodable {
                    let screens: [RecordedScreenDTO]
                    let events: [ActivityEventDTO]
                    let skipReason: String?
                }
                struct Reply: Encodable {
                    let reply: String
                    let ok: Bool
                    let data: EpisodePayload
                }
                StdoutEmitter.sendEncodable(Reply(reply: replyId, ok: true, data: EpisodePayload(screens: screens, events: events, skipReason: skipReason)))
                if wasObserving {
                    Task { @MainActor [weak self] in
                        await self?.stopObservation(clearBuffer: true)
                    }
                }
            }

        case "stop_observation":
            let replyId = cmd.id
            Task { @MainActor [weak self] in
                await self?.stopObservation(clearBuffer: true)
                if let id = replyId { StdoutEmitter.send(["reply": id, "ok": true]) }
            }

        case "redacted_screenshot":
            guard !config.paused && config.promptPrepEnabled && observing else {
                if let id = cmd.id { StdoutEmitter.send(["reply": id, "ok": false]) }
                return
            }
            let maxSide = min(max(cmd.maxSide ?? 1280, 64), 2048)
            let replyId = cmd.id ?? ""
            // Refresh first so the reply names the window that is in front now, not at the last app switch.
            refreshFrontmost()
            recorder.captureRedactedFrontmostJPEG(maxSide: maxSide) { capture in
                guard let capture else {
                    StdoutEmitter.send(["reply": replyId, "ok": false, "jpegBase64": ""])
                    return
                }
                // The Node side checks app, bundle ID and window title before any pixels reach the model.
                StdoutEmitter.send(capture.replyPayload(replyId: replyId))
            }

        case "capture_window_screenshot":
            guard !config.paused && config.computerUseEnabled == true else {
                if let id = cmd.id {
                    StdoutEmitter.send([
                        "reply": id,
                        "ok": false,
                        "errorCode": "POLICY_DENIED",
                        "error": "Computer Use is paused or disabled.",
                    ])
                }
                return
            }
            let maxSide = min(max(cmd.maxSide ?? 1600, 64), 2048)
            let replyId = cmd.id ?? ""
            let windowId = cmd.windowId.map { CGWindowID($0) }
            let expectedBundle = cmd.bundleId
            let expectedApp = cmd.app
            let extraBlocked = config.extraBlockedBundleIds
            let ownPorts = config.ownPorts ?? []
            // Without a window ID the capture may pick the window in front, which counts only once it is scanned.
            refreshFrontmost(scanSecureFields: windowId == nil)
            recorder.captureWindowScreenshot(
                windowID: windowId,
                expectedBundleId: expectedBundle,
                expectedApp: expectedApp,
                maxSide: maxSide,
                extraBlocked: extraBlocked,
                ownPorts: ownPorts
            ) { outcome in
                switch outcome {
                case .ok(let capture):
                    StdoutEmitter.send(capture.replyPayload(replyId: replyId))
                case .error(let code, let message):
                    StdoutEmitter.send([
                        "reply": replyId,
                        "ok": false,
                        "errorCode": code,
                        "error": message,
                    ])
                }
            }

        case "forget":
            let secs = min(max(cmd.seconds ?? 3600, 0), 86_400)
            observationEpoch &+= 1
            ghost.forget(seconds: secs)
            activity.forget(seconds: secs)
            let replyId = cmd.id
            Task { @MainActor [weak self] in
                guard let self else {
                    if let id = replyId { StdoutEmitter.send(["reply": id, "ok": false, "error": "Observer stopped"]) }
                    return
                }
                await self.recorder.forgetAndAwait(seconds: secs)
                await self.stopObservation(clearBuffer: true)
                if let id = replyId { StdoutEmitter.send(["reply": id, "ok": true]) }
            }

        case "next_clicks_show":
            nextClicks.show(screen: cmd.screen ?? 0, picks: cmd.picks ?? [])

        case "quit":
            shutdownAndExit(replyId: cmd.id)

        case "test_hotkey":
            guard !config.paused,
                  config.promptPrepEnabled || config.ghostTextEnabled || config.computerUseEnabled == true else {
                if let id = cmd.id {
                    StdoutEmitter.send(["reply": id, "ok": false, "error": "Enable a desktop feature first."])
                }
                return
            }
            let secs = min(max(cmd.seconds ?? 20, 0), 30)
            TapState.shared.setHotkeyTest(durationSeconds: TimeInterval(secs))
            if secs > 0 {
                eventTap.start()
            }
            if let id = cmd.id {
                StdoutEmitter.send([
                    "reply": id,
                    "ok": true,
                    "eventTapActive": eventTap.isTapActive,
                    "eventTapMode": eventTap.mode,
                ])
            }

        default:
            if let id = cmd.id { StdoutEmitter.send(["reply": id, "ok": false, "error": "Unknown command"]) }
        }
    }

    private func buildPermissionsDTO() -> PermissionsDTO {
        let attr = ProcessAttribution.responsibleApp()
        let exposeFrontmost = shouldInspectFrontmost
        return PermissionsDTO(
            accessibility: AXIsProcessTrusted(),
            screenRecording: CGPreflightScreenCaptureAccess(),
            inputMonitoring: CGPreflightListenEventAccess(),
            secureInput: NativeGuardrails.isSecureInputEnabled(),
            onDeviceModelAvailable: ghost.onDeviceAvailable,
            frontmostApp: exposeFrontmost ? frontAppName : "",
            frontmostBundleId: exposeFrontmost ? frontBundleId : "",
            bufferedScreens: recorder.bufferedCount,
            bufferedEvents: activity.count,
            observing: observing,
            responsibleAppName: attr.name,
            responsibleAppPath: attr.path,
            eventTapActive: eventTap.isTapActive,
            eventTapMode: eventTap.mode,
            macOSMajorVersion: ProcessInfo.processInfo.operatingSystemVersion.majorVersion
        )
    }

    private enum ScreenCaptureProbeResult {
        case granted
        case denied
        case timedOut
    }

    private static func probeShareableContentForRegistration(timeoutSeconds: Double = 1.5) async -> ScreenCaptureProbeResult {
        final class ContinuationGate: @unchecked Sendable {
            private let lock = NSLock()
            private var resumed = false
            private let continuation: CheckedContinuation<ScreenCaptureProbeResult, Never>

            init(_ continuation: CheckedContinuation<ScreenCaptureProbeResult, Never>) {
                self.continuation = continuation
            }

            func finish(_ result: ScreenCaptureProbeResult) {
                lock.lock()
                let shouldResume = !resumed
                if shouldResume {
                    resumed = true
                }
                lock.unlock()
                if shouldResume {
                    continuation.resume(returning: result)
                }
            }
        }

        return await withCheckedContinuation { continuation in
            let gate = ContinuationGate(continuation)
            SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, error in
                if content != nil && error == nil {
                    gate.finish(.granted)
                } else {
                    gate.finish(.denied)
                }
            }
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + timeoutSeconds) {
                gate.finish(.timedOut)
            }
        }
    }

    /**
     * Calls macOS's TCC registration & prompt APIs so macOS registers the responsible app in
     * System Settings -> Privacy & Security (using ScreenCaptureKit alongside CGRequestScreenCaptureAccess).
     */
    static func requestPermissionAsync(kind: String) async -> Bool {
        switch kind {
        case "accessibility":
            let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
            return AXIsProcessTrustedWithOptions(opts)
        case "input-monitoring":
            return CGRequestListenEventAccess()
        case "screen-recording":
            if CGPreflightScreenCaptureAccess() {
                return true
            }
            switch await probeShareableContentForRegistration(timeoutSeconds: 1.5) {
            case .granted:
                return true
            case .denied:
                let cgGranted = CGRequestScreenCaptureAccess()
                if !cgGranted {
                    try? await Task.sleep(nanoseconds: 250_000_000)
                }
                return cgGranted || CGPreflightScreenCaptureAccess()
            case .timedOut:
                return CGPreflightScreenCaptureAccess()
            }
        default:
            return false
        }
    }

    static func requestPermissionsAsync(kinds: [String]) async -> [String: Bool] {
        let valid: Set<String> = ["accessibility", "input-monitoring", "screen-recording"]
        var ordered: [String] = []
        var seen = Set<String>()
        for kind in kinds where valid.contains(kind) && !seen.contains(kind) {
            seen.insert(kind)
            ordered.append(kind)
        }
        var results: [String: Bool] = [:]
        for kind in ordered {
            switch kind {
            case "accessibility":
                results[kind] = AXIsProcessTrusted() ? true : await requestPermissionAsync(kind: kind)
            case "input-monitoring":
                results[kind] = CGPreflightListenEventAccess() ? true : await requestPermissionAsync(kind: kind)
            case "screen-recording":
                results[kind] = CGPreflightScreenCaptureAccess() ? true : await requestPermissionAsync(kind: kind)
            default:
                break
            }
        }
        return results
    }

    static func defaultSetupKindsFromEnvPolicy() -> [String] {
        guard let raw = ProcessInfo.processInfo.environment["UNSWITCH_OBSERVER_POLICY"], !raw.isEmpty,
              let policy = try? JSONDecoder().decode(ObserverPolicy.self, from: Data(raw.utf8)) else {
            return []
        }
        var kinds: [String] = []
        if policy.desktop || policy.prompt || policy.ghost || policy.clicks == true {
            kinds.append("accessibility")
            kinds.append("input-monitoring")
        }
        if policy.desktop || policy.prompt {
            kinds.append("screen-recording")
        }
        return kinds
    }

    static func quickPermissionsDTO() -> PermissionsDTO {
        let attr = ProcessAttribution.responsibleApp()
        return PermissionsDTO(
            accessibility: AXIsProcessTrusted(),
            screenRecording: CGPreflightScreenCaptureAccess(),
            inputMonitoring: CGPreflightListenEventAccess(),
            secureInput: NativeGuardrails.isSecureInputEnabled(),
            onDeviceModelAvailable: OnDeviceModelBridge().isAvailable(),
            frontmostApp: "",
            frontmostBundleId: "",
            bufferedScreens: 0,
            bufferedEvents: 0,
            observing: false,
            responsibleAppName: attr.name,
            responsibleAppPath: attr.path,
            eventTapActive: false,
            eventTapMode: "inactive",
            macOSMajorVersion: ProcessInfo.processInfo.operatingSystemVersion.majorVersion
        )
    }

    private func startStdinLoop() {
        Thread.detachNewThread { [weak self] in
            let decoder = JSONDecoder()
            let maxLineBytes = 65_536
            var lineBuf = Data()
            var droppingOversized = false
            var chunk = [UInt8](repeating: 0, count: 4096)

            func dispatchLine(_ data: Data) {
                guard !data.isEmpty,
                      let trimmed = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !trimmed.isEmpty,
                      let utf8 = trimmed.data(using: .utf8),
                      let cmd = try? decoder.decode(IncomingCommand.self, from: utf8) else {
                    return
                }
                Task { @MainActor [weak self] in
                    self?.handleCommand(cmd)
                }
            }

            while true {
                let n = Darwin.read(STDIN_FILENO, &chunk, chunk.count)
                if n < 0 {
                    if errno == EINTR { continue }
                    break
                }
                if n == 0 { break }
                for i in 0..<n {
                    let b = chunk[i]
                    if b == 0x0A {
                        if !droppingOversized {
                            dispatchLine(lineBuf)
                        }
                        lineBuf.removeAll(keepingCapacity: true)
                        droppingOversized = false
                    } else if !droppingOversized {
                        if lineBuf.count >= maxLineBytes {
                            lineBuf.removeAll(keepingCapacity: true)
                            droppingOversized = true
                        } else {
                            lineBuf.append(b)
                        }
                    }
                }
            }
            if !droppingOversized && !lineBuf.isEmpty {
                dispatchLine(lineBuf)
            }
            // Parent closed stdin -> tear down SCStream cleanly and exit so helper never orphans.
            Task { @MainActor [weak self] in
                self?.shutdownAndExit()
            }
        }
    }

    /// Minimizes visible, non-fullscreen, verified Unswitch browser windows via macOS Accessibility
    /// so they do not obscure desktop targets during Computer Use. Tracks only the windows we minimize.
    private func minimizeUnswitchWindows() -> Bool {
        guard hostPolicy.desktop, !config.paused, AXIsProcessTrusted() else { return false }
        let ports = config.ownPorts
        var minimizedAny = false
        for app in NSWorkspace.shared.runningApplications {
            guard app.activationPolicy == .regular,
                  !app.isTerminated,
                  let bundleId = app.bundleIdentifier,
                  NativeGuardrails.isBrowser(bundleId),
                  !NativeGuardrails.isBlocked(bundleId, appName: app.localizedName, extra: config.extraBlockedBundleIds) else {
                continue
            }
            let pid = app.processIdentifier
            let axApp = AXUIElementCreateApplication(pid)
            guard let winsObj = AXHelper.copyAttr(axApp, kAXWindowsAttribute),
                  let wins = winsObj as? [AXUIElement] else {
                continue
            }
            for win in wins {
                let title = AXHelper.stringAttr(win, kAXTitleAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                guard !title.isEmpty, NativeGuardrails.isUnswitchWindowTitle(title, ownPorts: ports) else {
                    continue
                }
                if let fsVal = AXHelper.copyAttr(win, "AXFullScreen") as? Bool, fsVal {
                    continue
                }
                if let minVal = AXHelper.copyAttr(win, kAXMinimizedAttribute) as? Bool, minVal {
                    continue
                }
                if AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanTrue) == .success {
                    let alreadyTracked = minimizedUnswitchWindows.contains { $0.pid == pid && CFEqual($0.element, win) }
                    if !alreadyTracked {
                        minimizedUnswitchWindows.append((pid: pid, element: win))
                    }
                    minimizedAny = true
                }
            }
        }
        return minimizedAny || !minimizedUnswitchWindows.isEmpty
    }

    /// Restores only the Unswitch browser windows previously minimized by `minimizeUnswitchWindows()`.
    private func restoreUnswitchWindows(bringToFront: Bool) -> Bool {
        guard !minimizedUnswitchWindows.isEmpty else { return false }
        let entries = minimizedUnswitchWindows
        minimizedUnswitchWindows.removeAll()
        var restoredPids: [pid_t] = []
        var restoredAny = false
        for entry in entries {
            let err = AXUIElementSetAttributeValue(entry.element, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
            if err == .success {
                restoredAny = true
                _ = AXUIElementPerformAction(entry.element, kAXRaiseAction as CFString)
                if !restoredPids.contains(entry.pid) {
                    restoredPids.append(entry.pid)
                }
            }
        }
        if bringToFront, let firstPid = restoredPids.first,
           let app = NSRunningApplication(processIdentifier: firstPid), !app.isTerminated {
            _ = app.activate(options: [])
        }
        return restoredAny
    }
}

@main
@MainActor
enum UnswitchObserverApp {
    private static var coordinator: ObserverCoordinator?

    static func main() {
        signal(SIGPIPE, SIG_IGN)
        let args = CommandLine.arguments
        if args.contains("--check-permissions") {
            StdoutEmitter.sendEncodable(ObserverCoordinator.quickPermissionsDTO())
            return
        }
        if args.contains("--inspect-target") {
            let policy = ObserverCoordinator.loadRequiredHostPolicy()
            NativeGuardrails.configureBrand(bundleId: policy.brandBundleId, names: policy.brandNames)
            struct InspectTargetInput: Decodable {
                let pid: Int32
                let bundleId: String?
                let appName: String?
                let windowTitle: String?
                let bounds: [String: Double]?
                let x: Double?
                let y: Double?
            }
            let inputData = FileHandle.standardInput.readDataToEndOfFile()
            guard let req = try? JSONDecoder().decode(InspectTargetInput.self, from: inputData), req.pid > 0 else {
                StdoutEmitter.send(["ok": false, "errorCode": "INVALID_INPUT"])
                return
            }
            let frame: CGRect? = {
                guard let b = req.bounds,
                      let bx = b["x"], let by = b["y"], let bw = b["width"], let bh = b["height"],
                      bw > 0, bh > 0 else { return nil }
                return CGRect(x: bx, y: by, width: bw, height: bh)
            }()
            let pt: CGPoint? = (req.x != nil && req.y != nil) ? CGPoint(x: req.x!, y: req.y!) : nil
            let result = AXHelper.inspectCommitContext(
                pid: pid_t(req.pid),
                bundleId: req.bundleId ?? "",
                appName: req.appName ?? "",
                windowTitle: req.windowTitle,
                windowFrame: frame,
                point: pt,
                ownPorts: policy.ownPorts,
                extraBlocked: policy.blocked
            )
            StdoutEmitter.sendEncodable(result)
            return
        }
        if let idx = args.firstIndex(of: "--request-permission"), idx + 1 < args.count {
            let kind = args[idx + 1]
            let app = NSApplication.shared
            app.setActivationPolicy(.accessory)
            var finished = false
            var granted = false
            Task { @MainActor in
                if kind == "setup-prompts" {
                    let kinds = ObserverCoordinator.defaultSetupKindsFromEnvPolicy()
                    let results = await ObserverCoordinator.requestPermissionsAsync(kinds: kinds)
                    granted = !kinds.isEmpty && kinds.allSatisfy { results[$0] == true }
                } else {
                    granted = await ObserverCoordinator.requestPermissionAsync(kind: kind)
                }
                finished = true
            }
            let deadline = Date().addingTimeInterval(4.0)
            while !finished && Date() < deadline {
                RunLoop.main.run(until: Date().addingTimeInterval(0.02))
            }
            struct OneShotReply: Encodable {
                let ok: Bool
                let granted: Bool
                let data: PermissionsDTO
            }
            StdoutEmitter.sendEncodable(OneShotReply(ok: true, granted: granted, data: ObserverCoordinator.quickPermissionsDTO()))
            return
        }

        let policy = ObserverCoordinator.loadRequiredHostPolicy()
        let app = NSApplication.shared
        let coord = ObserverCoordinator(hostPolicy: policy)
        self.coordinator = coord
        app.delegate = coord
        app.setActivationPolicy(.accessory)
        app.run()
    }
}
