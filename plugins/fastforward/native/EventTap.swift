// Dedicated-thread global CGEvent tap, Right Option hotkey state machine, Option+Right word accept,
// hardware Escape emergency abort, synthetic Unicode input, and rolling in-memory ActivityBuffer.
import AppKit
import ApplicationServices
import Carbon
import Foundation

final class TapState: @unchecked Sendable {
    static let shared = TapState()
    private let lock = NSLock()

    private var _ghostVisible = false
    private var _nextClickCount = 0
    private var _hotkeyMode = "right-option"
    private var _paused = false
    private var _computerUseActive = false
    private var _externalLeases: [String: TimeInterval] = [:]
    private var _externalFallbackUntil: TimeInterval = 0
    private var _ghostInsertionUntil: TimeInterval = 0
    private var _frontmostPid: pid_t = 0
    private var _secureInputEnabled = false
    private var _lastPasteboardChangeCount: Int = 0
    private var _hotkeyTestUntil: TimeInterval = 0

    var lastPasteboardChangeCount: Int {
        get { lock.withLock { _lastPasteboardChangeCount } }
        set { lock.withLock { _lastPasteboardChangeCount = newValue } }
    }

    var isHotkeyTestActive: Bool {
        lock.withLock { Date().timeIntervalSince1970 < _hotkeyTestUntil }
    }

    func setHotkeyTest(durationSeconds: TimeInterval) {
        let clamped = min(max(durationSeconds, 0), 30)
        lock.withLock {
            _hotkeyTestUntil = clamped > 0 ? Date().timeIntervalSince1970 + clamped : 0
        }
    }

    func clearHotkeyTest() {
        lock.withLock { _hotkeyTestUntil = 0 }
    }

    var ghostVisible: Bool {
        get { lock.withLock { _ghostVisible } }
        set { lock.withLock { _ghostVisible = newValue } }
    }

    /** How many numbered next-click hints are on screen. */
    var nextClickCount: Int {
        get { lock.withLock { _nextClickCount } }
        set { lock.withLock { _nextClickCount = newValue } }
    }

    var hotkeyMode: String {
        get { lock.withLock { _hotkeyMode } }
        set { lock.withLock { _hotkeyMode = newValue } }
    }

    var paused: Bool {
        get { lock.withLock { _paused } }
        set { lock.withLock { _paused = newValue } }
    }

    var computerUseActive: Bool {
        get { lock.withLock { _computerUseActive } }
        set { lock.withLock { _computerUseActive = newValue } }
    }

    var frontmostPid: pid_t {
        get { lock.withLock { _frontmostPid } }
        set { lock.withLock { _frontmostPid = newValue } }
    }

    var secureInputEnabled: Bool {
        get { lock.withLock { _secureInputEnabled } }
        set { lock.withLock { _secureInputEnabled = newValue } }
    }

    /** True while Computer Use (`agent-desktop`) synthetic input is expected. */
    var externalInputExpected: Bool {
        lock.withLock {
            let now = Date().timeIntervalSince1970
            _externalLeases = _externalLeases.filter { $0.value > now }
            return !_externalLeases.isEmpty || now < _externalFallbackUntil
        }
    }

    /** True briefly while Ghost Text inserts an accepted completion (never triggers Computer Use Escape abort). */
    var ghostInsertionExpected: Bool {
        lock.withLock { Date().timeIntervalSince1970 < _ghostInsertionUntil }
    }

    func expectExternalInput(untilEpochSeconds: TimeInterval, leaseId: String? = nil) {
        lock.withLock {
            let now = Date().timeIntervalSince1970
            _externalLeases = _externalLeases.filter { $0.value > now }
            if let leaseId, !leaseId.isEmpty {
                _externalLeases[leaseId] = untilEpochSeconds
            } else {
                _externalFallbackUntil = max(_externalFallbackUntil, untilEpochSeconds)
            }
        }
    }

    func clearExternalInputSoon(leaseId: String? = nil) {
        lock.withLock {
            let now = Date().timeIntervalSince1970
            let soon = now + 0.3
            _externalLeases = _externalLeases.filter { $0.value > now }
            if let leaseId, !leaseId.isEmpty {
                let removed = _externalLeases.removeValue(forKey: leaseId) != nil
                if removed && _externalLeases.isEmpty {
                    _externalFallbackUntil = max(_externalFallbackUntil, soon)
                }
            } else {
                _externalFallbackUntil = min(_externalFallbackUntil, soon)
            }
        }
    }

    func expectGhostInsertion(durationSeconds: TimeInterval = 0.4) {
        lock.withLock { _ghostInsertionUntil = max(_ghostInsertionUntil, Date().timeIntervalSince1970 + durationSeconds) }
    }
}

enum SyntheticInput {
    static let tagValue: Int64 = 0x4646_5744 // "FFWD"
    static let inputHelperTagValue: Int64 = 0x554E_5357 // "UNSW" — broker-only macOS fast input helper

    static func isSyntheticTag(_ userData: Int64) -> Bool {
        userData == tagValue || userData == inputHelperTagValue
    }

    /** Inserts Unicode text via CGEvent in chunks of 20 UTF-16 code units, tagged so the tap ignores it. */
    static func type(_ text: String) {
        guard !text.isEmpty else { return }
        let units = Array(text.utf16)
        guard let source = CGEventSource(stateID: .hidSystemState) else { return }
        var idx = 0
        while idx < units.count {
            let end = min(idx + 20, units.count)
            var slice = Array(units[idx..<end])
            if let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true) {
                down.setIntegerValueField(.eventSourceUserData, value: tagValue)
                down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
                down.post(tap: .cghidEventTap)
            }
            if let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) {
                up.setIntegerValueField(.eventSourceUserData, value: tagValue)
                up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
                up.post(tap: .cghidEventTap)
            }
            idx = end
        }
    }
}

final class ActivityBuffer: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [ActivityEventDTO] = []
    private var _epoch: UInt64 = 0
    private let capacity = 80

    var currentEpoch: UInt64 {
        lock.withLock { _epoch }
    }

    func record(kind: String, app: String, bundleId: String? = nil, window: String?, detail: String, expectedEpoch: UInt64? = nil) {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let clippedDetail = String(PhraseMemory.scrubSensitive(detail).trimmingCharacters(in: .whitespacesAndNewlines).prefix(160))
        guard !clippedDetail.isEmpty else { return }
        let clippedWindow = window.map { String($0.prefix(70)) }
        lock.lock()
        defer { lock.unlock() }
        if let expectedEpoch, _epoch != expectedEpoch {
            return
        }
        if let last = items.last,
           last.kind == kind,
           last.app == app,
           last.detail == clippedDetail,
           nowMs - last.time < 1000 {
            return
        }
        items.append(ActivityEventDTO(time: nowMs, kind: kind, app: app, bundleId: bundleId, window: clippedWindow, detail: clippedDetail))
        if items.count > capacity {
            items.removeFirst(items.count - capacity)
        }
    }

    func purgeBlocked(extra: [String]) {
        lock.lock()
        defer { lock.unlock() }
        items.removeAll { ev in
            NativeGuardrails.isBlocked(ev.bundleId, appName: ev.app, extra: extra)
        }
    }

    func snapshot(maxAgeSeconds: TimeInterval = 900) -> [ActivityEventDTO] {
        let cutoff = Int64((Date().timeIntervalSince1970 - maxAgeSeconds) * 1000)
        lock.lock()
        defer { lock.unlock() }
        items.removeAll { $0.time < cutoff }
        return items
    }

    func forget(seconds: Int) {
        let clamped = min(max(seconds, 0), 86_400)
        let cutoff = Int64((Date().timeIntervalSince1970 - TimeInterval(clamped)) * 1000)
        lock.lock()
        defer { lock.unlock() }
        _epoch &+= 1
        items.removeAll { $0.time >= cutoff }
    }

    func clear() {
        lock.lock()
        defer { lock.unlock() }
        _epoch &+= 1
        items.removeAll()
    }

    var count: Int {
        lock.withLock { items.count }
    }
}

final class EventTap: @unchecked Sendable {
    var onAcceptTap: (() -> Void)?
    var onAcceptGhost: (() -> Void)?
    var onDismiss: (() -> Void)?
    var onHardwareEscape: (() -> Void)?
    var onKeystroke: ((UInt16, CGEventFlags) -> Void)?
    var onMouseClick: ((CGPoint) -> Void)?
    var onClipboardShortcut: ((Int) -> Void)?
    var onNextClick: ((Int) -> Void)?

    enum TapMode: String {
        case inactive
        case listenOnly = "listen-only"
        case active
    }

    private final class TapRunContext {
        weak var owner: EventTap?
        let generation: UInt64
        // Tap-thread-only hotkey state machine (isolated per tap run).
        var tapMode: TapMode = .active
        var optionDown = false
        var optionDownAt: TimeInterval = 0
        var otherKeyDuringOption = false
        var swallowedKeyUps = Set<UInt16>()

        init(owner: EventTap, generation: UInt64) {
            self.owner = owner
            self.generation = generation
        }
    }

    private let stateLock = NSLock()
    private var thread: Thread?
    private var runLoop: CFRunLoop?
    private var tapPort: CFMachPort?
    private var tapGeneration: UInt64 = 0
    private var stopped = false
    private var escapeRequested = false
    private var reportedEscapeReady = false
    private var _tapMode: TapMode = .inactive
    private var upgradeRequested = false
    private var lastPhysicalUserInputAt: TimeInterval = 0

    private var listenerAvailable: Bool {
        escapeRequested && !stopped && tapPort.map { CGEvent.tapIsEnabled(tap: $0) } == true && !NativeGuardrails.isSecureInputEnabled()
    }

    var escapeReady: Bool { stateLock.withLock { listenerAvailable } }

    var isTapActive: Bool {
        stateLock.withLock { !stopped && tapPort != nil && _tapMode != .inactive }
    }

    var mode: String {
        stateLock.withLock { (!stopped && tapPort != nil) ? _tapMode.rawValue : TapMode.inactive.rawValue }
    }

    func updateEscapeReadiness(requested: Bool? = nil, lost: Bool = false) {
        stateLock.withLock {
            if let requested { escapeRequested = requested }
            let ready = !lost && listenerAvailable
            if ready != reportedEscapeReady {
                reportedEscapeReady = ready
                StdoutEmitter.send(["event": "hardware_escape_state", "ready": ready])
            }
        }
    }

    func start() {
        let shouldStart: Thread? = stateLock.withLock {
            guard thread == nil else { return nil }
            stopped = false
            tapGeneration &+= 1
            let gen = tapGeneration
            let t = Thread { [weak self] in
                self?.runTapLoop(generation: gen)
            }
            t.name = "UnswitchFastForwardEventTap"
            t.qualityOfService = .userInteractive
            thread = t
            return t
        }
        shouldStart?.start()
    }

    func stop() {
        let (port, rl) = stateLock.withLock { () -> (CFMachPort?, CFRunLoop?) in
            stopped = true
            tapGeneration &+= 1
            upgradeRequested = false
            _tapMode = .inactive
            let p = tapPort
            let r = runLoop
            tapPort = nil
            runLoop = nil
            thread = nil
            return (p, r)
        }
        updateEscapeReadiness(lost: true)
        if let port {
            CGEvent.tapEnable(tap: port, enable: false)
            CFMachPortInvalidate(port)
        }
        if let rl {
            CFRunLoopStop(rl)
        }
    }

    /** If Accessibility was granted after startup while running in listen-only mode, upgrade cleanly to an active tap. */
    func upgradeTapIfNeeded() {
        let rl: CFRunLoop? = stateLock.withLock {
            guard !stopped, _tapMode == .listenOnly, !TapState.shared.computerUseActive, AXIsProcessTrusted() else {
                return nil
            }
            upgradeRequested = true
            return runLoop
        }
        if let rl {
            CFRunLoopStop(rl)
        }
    }

    private func isActiveGeneration(_ generation: UInt64) -> Bool {
        stateLock.withLock { !stopped && tapGeneration == generation }
    }

    private func runTapLoop(generation: UInt64) {
        let mask: CGEventMask =
            (1 << CGEventType.keyDown.rawValue) |
            (1 << CGEventType.keyUp.rawValue) |
            (1 << CGEventType.flagsChanged.rawValue) |
            (1 << CGEventType.leftMouseDown.rawValue) |
            (1 << CGEventType.rightMouseDown.rawValue)

        let runCtx = TapRunContext(owner: self, generation: generation)
        withExtendedLifetime(runCtx) {
            let refcon = Unmanaged.passUnretained(runCtx).toOpaque()
            let callback: CGEventTapCallBack = { _, type, event, refcon in
                guard let refcon else { return Unmanaged.passUnretained(event) }
                let ctx = Unmanaged<TapRunContext>.fromOpaque(refcon).takeUnretainedValue()
                guard let owner = ctx.owner else { return Unmanaged.passUnretained(event) }
                return owner.handle(type: type, event: event, ctx: ctx)
            }

            while isActiveGeneration(generation) {
                var candidateMode: TapMode = .active
                runCtx.tapMode = .active
                var createdPort = CGEvent.tapCreate(
                    tap: .cgSessionEventTap,
                    place: .headInsertEventTap,
                    options: .defaultTap,
                    eventsOfInterest: mask,
                    callback: callback,
                    userInfo: refcon
                )
                if createdPort == nil {
                    // When Input Monitoring is granted without Accessibility yet, fall back to a passive listen-only
                    // event tap so Right Option and Escape still trigger while Accessibility is pending.
                    candidateMode = .listenOnly
                    runCtx.tapMode = .listenOnly
                    createdPort = CGEvent.tapCreate(
                        tap: .cgSessionEventTap,
                        place: .headInsertEventTap,
                        options: .listenOnly,
                        eventsOfInterest: mask,
                        callback: callback,
                        userInfo: refcon
                    )
                }
                if let port = createdPort {
                    let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0)
                    let rl = CFRunLoopGetCurrent()
                    let abortedEarly = stateLock.withLock { () -> Bool in
                        if stopped || tapGeneration != generation { return true }
                        CFRunLoopAddSource(rl, source, .commonModes)
                        CGEvent.tapEnable(tap: port, enable: true)
                        tapPort = port
                        runLoop = rl
                        _tapMode = candidateMode
                        upgradeRequested = false
                        return false
                    }
                    if abortedEarly {
                        CGEvent.tapEnable(tap: port, enable: false)
                        CFMachPortInvalidate(port)
                        return
                    }
                    updateEscapeReadiness()
                    CFRunLoopRun()
                    updateEscapeReadiness(lost: true)
                    CGEvent.tapEnable(tap: port, enable: false)
                    CFMachPortInvalidate(port)
                    let shouldContinueUpgrade = stateLock.withLock { () -> Bool in
                        let keepGoing = !stopped && tapGeneration == generation && upgradeRequested
                        upgradeRequested = false
                        if tapGeneration == generation {
                            tapPort = nil
                            runLoop = nil
                            _tapMode = .inactive
                        }
                        return keepGoing
                    }
                    if shouldContinueUpgrade {
                        continue
                    }
                    return
                }
                // Retry in short slices so stop() exits promptly before Input Monitoring is granted.
                for _ in 0..<15 {
                    if !isActiveGeneration(generation) { return }
                    Thread.sleep(forTimeInterval: 0.2)
                }
            }
        }
    }

    private func handle(type: CGEventType, event: CGEvent, ctx: TapRunContext) -> Unmanaged<CGEvent>? {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            let port = stateLock.withLock { (!stopped && tapGeneration == ctx.generation) ? tapPort : nil }
            if let port {
                updateEscapeReadiness(lost: true)
                CGEvent.tapEnable(tap: port, enable: true)
                updateEscapeReadiness()
            }
            return Unmanaged.passUnretained(event)
        }

        // Loop prevention: pass through our own synthetic Unicode and broker input-helper events untouched.
        if SyntheticInput.isSyntheticTag(event.getIntegerValueField(.eventSourceUserData)) {
            return Unmanaged.passUnretained(event)
        }

        let keyCode = UInt16(event.getIntegerValueField(.keyboardEventKeycode))
        let flags = event.flags
        let isHardwareInput = event.getIntegerValueField(.eventSourceUnixProcessID) == 0

        // Hardware user input during active Computer Use (excluding Escape, handled below) notifies the broker
        // immediately so running batches stop on physical mouse/keyboard intervention without coarse time leases.
        if TapState.shared.computerUseActive && isHardwareInput &&
            ((type == .keyDown && keyCode != 53) || type == .leftMouseDown || type == .rightMouseDown) {
            let now = Date().timeIntervalSince1970
            let shouldEmit = stateLock.withLock { () -> Bool in
                if now - lastPhysicalUserInputAt < 0.08 { return false }
                lastPhysicalUserInputAt = now
                return true
            }
            if shouldEmit {
                StdoutEmitter.send([
                    "event": "physical_user_input",
                    "kind": type == .keyDown ? "key" : "mouse",
                ])
            }
        }

        // The broker can already be preparing a session before its visible overlay is armed.
        if type == .keyDown && keyCode == 53 && event.getIntegerValueField(.eventSourceUnixProcessID) == 0 &&
            !TapState.shared.computerUseActive && !TapState.shared.externalInputExpected && escapeReady {
            StdoutEmitter.send(["event": "desktop_escape"])
        }
        // During Ghost Text insertion: pass through, but ALWAYS honor hardware Escape when Computer Use is active.
        if TapState.shared.ghostInsertionExpected {
            if TapState.shared.computerUseActive && type == .keyDown && keyCode == 53 && event.getIntegerValueField(.eventSourceUnixProcessID) == 0 {
                DispatchQueue.main.async { [weak self] in self?.onHardwareEscape?() }
            }
            return Unmanaged.passUnretained(event)
        }

        // During external agent-desktop input: ignore everything EXCEPT hardware Escape for instant abort!
        if TapState.shared.externalInputExpected {
            if type == .keyDown && keyCode == 53 && event.getIntegerValueField(.eventSourceUnixProcessID) == 0 {
                DispatchQueue.main.async { [weak self] in self?.onHardwareEscape?() }
            }
            return Unmanaged.passUnretained(event)
        }

        // While Computer Use is actively operating (even if passive screen observation is paused),
        // hardware Escape always aborts immediately and dismisses any visible ghost text.
        if TapState.shared.computerUseActive && type == .keyDown && keyCode == 53 && event.getIntegerValueField(.eventSourceUnixProcessID) == 0 {
            DispatchQueue.main.async { [weak self] in
                self?.onDismiss?()
                self?.onHardwareEscape?()
            }
            return Unmanaged.passUnretained(event)
        }

        if TapState.shared.paused {
            return Unmanaged.passUnretained(event)
        }

        let hotkey = TapState.shared.hotkeyMode
        let isTest = TapState.shared.isHotkeyTestActive

        // Right Option (61) or Left Option (58) tap state machine (matching spec default acceptKeyCode = 61 -> {58, 61}).
        if type == .flagsChanged {
            let isOptionKey = (keyCode == 61 || keyCode == 58)
            let optionFlagActive = flags.contains(.maskAlternate)
            let otherMods = flags.contains(.maskCommand) || flags.contains(.maskControl) || flags.contains(.maskShift)

            let allowRightOption = hotkey == "right-option" || (hotkey == "off" && isTest)
            if keyCode == 61 && (allowRightOption || ctx.optionDown) {
                if optionFlagActive && !otherMods {
                    ctx.optionDown = true
                    ctx.optionDownAt = Date().timeIntervalSince1970
                    ctx.otherKeyDuringOption = false
                } else if ctx.optionDown {
                    let elapsed = Date().timeIntervalSince1970 - ctx.optionDownAt
                    let cleanTap = !ctx.otherKeyDuringOption && elapsed < 0.55
                    ctx.optionDown = false
                    ctx.otherKeyDuringOption = false
                    if cleanTap {
                        DispatchQueue.main.async { [weak self] in self?.onAcceptTap?() }
                    }
                }
            } else if isOptionKey && !optionFlagActive {
                ctx.optionDown = false
                ctx.otherKeyDuringOption = false
            } else if ctx.optionDown {
                ctx.otherKeyDuringOption = true
            }
            return Unmanaged.passUnretained(event)
        }

        if type == .keyUp {
            if ctx.swallowedKeyUps.remove(keyCode) != nil && ctx.tapMode == .active {
                return nil
            }
            return Unmanaged.passUnretained(event)
        }

        if type == .keyDown {
            // Option + Right Arrow (124) accepts visible ghost text without overlapping Right Option.
            if TapState.shared.ghostVisible && flags.contains(.maskAlternate) && !flags.contains(.maskCommand) && keyCode == 124 {
                ctx.otherKeyDuringOption = true
                DispatchQueue.main.async { [weak self] in self?.onAcceptGhost?() }
                if ctx.tapMode == .active {
                    ctx.swallowedKeyUps.insert(keyCode)
                    return nil
                }
                return Unmanaged.passUnretained(event)
            }

            // Right Option + 1...5 presses a numbered next-click hint. Only a physical key counts.
            if let number = NextClicks.number(for: keyCode, flags: flags), isHardwareInput, ctx.tapMode == .active,
               number <= TapState.shared.nextClickCount {
                ctx.otherKeyDuringOption = true
                ctx.swallowedKeyUps.insert(keyCode)
                if event.getIntegerValueField(.keyboardEventAutorepeat) == 0 {
                    DispatchQueue.main.async { [weak self] in self?.onNextClick?(number) }
                }
                return nil
            }

            // Alternate hotkey mode: Option + Shift + F (keyCode 3).
            if hotkey == "alt-shift-f" && keyCode == 3 && flags.contains(.maskAlternate) && flags.contains(.maskShift) && !flags.contains(.maskCommand) && !flags.contains(.maskControl) {
                DispatchQueue.main.async { [weak self] in self?.onAcceptTap?() }
                if ctx.tapMode == .active {
                    ctx.swallowedKeyUps.insert(keyCode)
                    return nil
                }
                return Unmanaged.passUnretained(event)
            }

            if ctx.optionDown {
                ctx.otherKeyDuringOption = true
            }

            // Escape (53): pass through while dismissing ghost text.
            if keyCode == 53 {
                DispatchQueue.main.async { [weak self] in
                    self?.onDismiss?()
                }
                return Unmanaged.passUnretained(event)
            }

            // Clipboard copy/cut (Cmd+C = 8, Cmd+X = 7 without Shift/Control/Option): snapshot last known pasteboard
            // changeCount synchronously before delivering the shortcut to the target app so fast copies are not missed.
            if flags.contains(.maskCommand) && !flags.contains(.maskAlternate) && !flags.contains(.maskShift) && !flags.contains(.maskControl) && (keyCode == 8 || keyCode == 7) {
                let expectedPid = TapState.shared.frontmostPid
                let beforeCount = TapState.shared.lastPasteboardChangeCount
                DispatchQueue.main.async { [weak self] in
                    guard expectedPid > 0,
                          !NativeGuardrails.isSecureInputEnabled(),
                          NSWorkspace.shared.frontmostApplication?.processIdentifier == expectedPid else {
                        return
                    }
                    self?.onClipboardShortcut?(beforeCount)
                }
            }

            DispatchQueue.main.async { [weak self] in
                self?.onKeystroke?(keyCode, flags)
            }
            return Unmanaged.passUnretained(event)
        }

        if type == .leftMouseDown || type == .rightMouseDown {
            if ctx.optionDown { ctx.otherKeyDuringOption = true }
            let loc = event.location
            DispatchQueue.main.async { [weak self] in self?.onMouseClick?(loc) }
            return Unmanaged.passUnretained(event)
        }

        return Unmanaged.passUnretained(event)
    }
}
