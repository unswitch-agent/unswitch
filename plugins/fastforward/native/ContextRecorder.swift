// ScreenCaptureKit + Apple Vision OCR context recorder (Section 4.1).
// Active ONLY during an explicit user-triggered observation session (started via Right Option tap
// when Fast-Forward Prompt Preparation is enabled and unpaused).
// Strictly RAM-only: screenshots and OCR text are NEVER persisted to disk.
import AppKit
import CoreImage
import CoreMedia
import Foundation
import ImageIO
@preconcurrency import ScreenCaptureKit
import UniformTypeIdentifiers
import Vision

final class ContextRecorder: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private struct StoredScreen {
        let time: Date
        let app: String
        let bundleId: String
        let window: String
        let windowKey: String
        let text: String
        let lineSet: Set<String>
        let signature: [UInt8]
        let jpegData: Data?
        let trigger: String
        let clickPoint: CGPoint?
    }

    /// Numeric-only capture stage timings (zero PII).
    struct CaptureTimings {
        let shareableMs: Double
        let preScanMs: Double
        let captureMs: Double
        let postScanMs: Double
        let encodeMs: Double

        func toDict() -> [String: Double] {
            func round2(_ v: Double) -> Double { (v * 100).rounded() / 100 }
            return [
                "shareableMs": round2(shareableMs),
                "preScanMs": round2(preScanMs),
                "captureMs": round2(captureMs),
                "postScanMs": round2(postScanMs),
                "encodeMs": round2(encodeMs),
            ]
        }
    }

    /// A redacted capture together with the app, window, and dimensions it shows.
    struct RedactedCapture {
        let jpegBase64: String
        let app: String
        let bundleId: String
        let window: String
        let windowId: UInt32
        let bounds: CGRect?
        let imageWidth: Int
        let imageHeight: Int
        let timings: CaptureTimings?

        init(
            jpegBase64: String,
            app: String,
            bundleId: String,
            window: String,
            windowId: UInt32,
            bounds: CGRect?,
            imageWidth: Int,
            imageHeight: Int,
            timings: CaptureTimings? = nil
        ) {
            self.jpegBase64 = jpegBase64
            self.app = app
            self.bundleId = bundleId
            self.window = window
            self.windowId = windowId
            self.bounds = bounds
            self.imageWidth = imageWidth
            self.imageHeight = imageHeight
            self.timings = timings
        }

        func replyPayload(replyId: String) -> [String: Any] {
            var payload: [String: Any] = [
                "reply": replyId,
                "ok": true,
                "redactionStatus": "complete",
                "jpegBase64": jpegBase64,
                "app": app,
                "bundleId": bundleId,
                "window": window,
                "imageWidth": imageWidth,
                "imageHeight": imageHeight,
            ]
            if windowId != 0 {
                payload["windowId"] = "w-\(windowId)"
            }
            if let bounds {
                payload["bounds"] = ["x": bounds.origin.x, "y": bounds.origin.y, "width": bounds.width, "height": bounds.height]
            }
            if let timings {
                payload["timingsMs"] = timings.toDict()
            }
            return payload
        }
    }

    enum WindowScreenshotResult {
        case ok(RedactedCapture)
        case error(code: String, message: String)
    }

    private struct PendingFrame {
        let image: CIImage
        let signature: [UInt8]
        let app: String
        let bundleId: String
        let window: String
        let windowKey: String
        let secureRects: [CGRect]
        let secureCoverage: AXHelper.SecureFieldScanResult.Coverage
        let cropOrigin: CGPoint
        let pixelScale: CGFloat
        let time: Date
        let target: RecorderWindowTarget
    }

    private let queue = DispatchQueue(label: "unswitch.fastforward.recorder", qos: .utility)
    private let ciContext = CIContext(options: [.cacheIntermediates: false])
    private let softwareCIContext = CIContext(options: [.useSoftwareRenderer: true, .cacheIntermediates: false])
    private let enableLiveCapture: Bool
    private let stateLock = NSLock()

    init(enableLiveCapture: Bool = true) {
        self.enableLiveCapture = enableLiveCapture
        super.init()
    }

    // Protected by stateLock (handed off from @MainActor).
    private var frontApp: String = ""
    private var frontBundleId: String = ""
    private var frontPid: pid_t = 0
    private var frontWindow: String = ""
    private var frontWindowID: CGWindowID = 0
    private var frontWindowFrame: CGRect?
    private var frontSecureRects: [CGRect] = []
    private var frontSecureCoverage: AXHelper.SecureFieldScanResult.Coverage = .missingRoot
    private var frontSecureInput: Bool = false
    private var frontBlocked: Bool = false
    private var frontTerminal: Bool = false
    private var frontIsUnswitch: Bool = false
    private var maxScreens: Int = 12
    private var ownPorts: [Int] = [8787, 5173]
    private var latestTextByApp: [String: (bundleId: String, text: String)] = [:]
    private var _bufferedCount: Int = 0
    private var activeTasks: [UUID: Task<Void, Never>] = [:]

    // Mutated exclusively on `queue`.
    private var stream: SCStream?
    private var streamTarget: RecorderWindowTarget?
    private var streamWindowFrame: CGRect?
    private var streamWindowID: CGWindowID = 0
    private var streamSecureRects: [CGRect] = []
    private var streamRetryCount: Int = 0
    private var hadInputSinceLastKeep: Bool = false
    private var sawExternalWindow: Bool = false
    private var focusGeneration: UInt64 = 0
    private var startTaskToken: UInt64 = 0

    private func isSecureInputCached() -> Bool {
        stateLock.withLock { frontSecureInput }
    }

    private func untrackTask(_ id: UUID) {
        stateLock.withLock { _ = activeTasks.removeValue(forKey: id) }
    }

    var activeTaskCount: Int {
        stateLock.withLock { activeTasks.count }
    }

    private func currentTargetLocked() -> RecorderWindowTarget? {
        let unswitchWindow = frontIsUnswitch || NativeGuardrails.isUnswitchWindowTitle(frontWindow, ownPorts: ownPorts)
        return RecorderWindowTarget(
            bundle: frontBundleId,
            title: frontWindow,
            frame: frontWindowFrame,
            restricted: frontBlocked || frontTerminal || frontSecureCoverage != .complete || frontSecureInput || unswitchWindow,
            generation: focusGeneration
        )
    }

    private func recordSkipReason(_ reason: String) {
        if !kept.isEmpty { return }
        if reason == "only_unswitch" && (sessionSkipReason != nil || sawExternalWindow) { return }
        sessionSkipReason = reason
    }

    private func classifyCurrentSkipReasonLocked() -> String? {
        let unswitchWindow = frontIsUnswitch ||
            NativeGuardrails.isUnswitchWindowTitle(frontWindow, ownPorts: ownPorts) ||
            NativeGuardrails.isUnswitchApp(frontBundleId, appName: frontApp)
        if unswitchWindow { return "only_unswitch" }
        if frontBlocked || frontTerminal { return "blocked_app" }
        if frontSecureInput { return "secure_input" }
        switch frontSecureCoverage {
        case .complete:
            return nil
        case .accessibilityUnavailable:
            return "accessibility_unavailable"
        case .unreadableSecureBounds:
            return "unreadable_secure_field"
        case .ambiguousWindow:
            return "redaction_ambiguous"
        case .missingRoot, .budgetExceeded, .depthExceeded, .childrenTruncated:
            return "redaction_incomplete"
        }
    }

    static func windowKeyFor(bundleId: String, title: String) -> String {
        let normWindow = title.lowercased().replacingOccurrences(of: #"\d+"#, with: "#", options: .regularExpression)
        return "\(bundleId)|\(normWindow)"
    }

    static func shouldFlushPendingImmediately(
        keptWindowKey: String?,
        nextWindowKey: String,
        firstReceivedAt: Date?,
        now: Date = Date(),
        maxDeferSeconds: TimeInterval = 1.2
    ) -> Bool {
        if keptWindowKey == nil || keptWindowKey != nextWindowKey {
            return true
        }
        if let first = firstReceivedAt, now.timeIntervalSince(first) >= maxDeferSeconds {
            return true
        }
        return false
    }

    static func isSameLiveWindow(
        _ a: RecorderWindowTarget,
        _ b: RecorderWindowTarget,
        windowID: CGWindowID,
        liveWindowID: CGWindowID
    ) -> Bool {
        if a == b { return true }
        if windowID != 0 && liveWindowID != 0 {
            return windowID == liveWindowID && a.bundle == b.bundle && framesClose(a.frame, b.frame, tol: 6)
        }
        return a.bundle == b.bundle && a.title == b.title && framesClose(a.frame, b.frame, tol: 6)
    }

    private func currentTarget() -> RecorderWindowTarget? {
        stateLock.withLock { currentTargetLocked() }
    }
    private var startTask: Task<Void, Never>?
    private var restartWork: DispatchWorkItem?
    private var running = false
    private var permanentlyStopped = false
    private var kept: [StoredScreen] = []
    private var sessionSkipReason: String?
    private var pending: PendingFrame?
    private var pendingFirstReceivedAt: Date?
    private var latestRedacted: (image: CGImage, app: String, bundleId: String, window: String, target: RecorderWindowTarget, secureRects: [CGRect], secureCoverage: AXHelper.SecureFieldScanResult.Coverage, cropOrigin: CGPoint, pixelScale: CGFloat)?
    private var settleWork: DispatchWorkItem?

    private let maxAgeSeconds: TimeInterval = 600 // 10 minutes RAM-only retention.

    func updateFrontmost(
        app: String,
        bundleId: String,
        pid: pid_t = 0,
        window: String,
        windowID: CGWindowID = 0,
        frame: CGRect?,
        secureRects: [CGRect],
        secureCoverage: AXHelper.SecureFieldScanResult.Coverage = .complete,
        secureInput: Bool = false,
        blocked: Bool,
        terminal: Bool,
        isUnswitch: Bool = false
    ) {
        let (hadValidTargetSnapshot, skipReasonSnapshot): (Bool, String?) = stateLock.withLock {
            if frontPid != pid || frontBundleId != bundleId || frontWindow != window || frontWindowID != windowID ||
                frontWindowFrame?.integral != frame?.integral || frontBlocked != blocked || frontTerminal != terminal ||
                frontIsUnswitch != isUnswitch ||
                frontSecureRects != secureRects || frontSecureCoverage != secureCoverage || frontSecureInput != secureInput {
                focusGeneration &+= 1
            }
            frontApp = app
            frontBundleId = bundleId
            frontPid = pid
            frontWindow = window
            frontWindowID = windowID
            frontWindowFrame = frame
            frontSecureRects = secureRects
            frontSecureCoverage = secureCoverage
            frontSecureInput = secureInput
            frontBlocked = blocked
            frontTerminal = terminal
            frontIsUnswitch = isUnswitch
            let validNow = currentTargetLocked() != nil
            return (validNow, validNow ? nil : classifyCurrentSkipReasonLocked())
        }
        queue.async { [weak self] in
            guard let self, self.running else { return }
            if hadValidTargetSnapshot {
                self.sawExternalWindow = true
                if self.sessionSkipReason == "only_unswitch" {
                    self.sessionSkipReason = nil
                }
            } else if let reason = skipReasonSnapshot {
                self.recordSkipReason(reason)
            }
            let (nextTarget, nextWindowID, nextSecureRects) = self.stateLock.withLock {
                (self.currentTargetLocked(), self.frontWindowID, self.frontSecureRects)
            }
            if nextTarget != nil {
                self.sawExternalWindow = true
                if self.sessionSkipReason == "only_unswitch" {
                    self.sessionSkipReason = nil
                }
            }
            if let next = nextTarget, next == self.streamTarget { return }

            // Keep the active SCStream (and any in-flight/cached frame when redaction rects match) running
            // when only the title, tab, or focus generation updates on the same live window.
            if let next = nextTarget,
               self.stream != nil,
               self.streamWindowID != 0,
               self.streamWindowID == nextWindowID,
               let oldTarget = self.streamTarget,
               oldTarget.bundle == next.bundle,
               let liveFrame = self.streamWindowFrame,
               Self.framesClose(liveFrame, next.frame, tol: 6) {
                let rectsUnchanged = (nextSecureRects == self.streamSecureRects)
                if rectsUnchanged && next.title == oldTarget.title {
                    self.streamTarget = next
                    if let p = self.pending {
                        self.pending = PendingFrame(
                            image: p.image,
                            signature: p.signature,
                            app: p.app,
                            bundleId: p.bundleId,
                            window: p.window,
                            windowKey: p.windowKey,
                            secureRects: p.secureRects,
                            secureCoverage: p.secureCoverage,
                            cropOrigin: p.cropOrigin,
                            pixelScale: p.pixelScale,
                            time: p.time,
                            target: next
                        )
                    }
                    if var r = self.latestRedacted {
                        r.target = next
                        self.latestRedacted = r
                    }
                    return
                }
                if rectsUnchanged, let prior = self.pending {
                    self.flushPending(force: true, verifiedTarget: prior.target)
                }
                self.pending = nil
                self.pendingFirstReceivedAt = nil
                self.latestRedacted = nil
                self.settleWork?.cancel()
                self.streamTarget = next
                self.streamSecureRects = nextSecureRects
                return
            }

            // Flush any verified unsettled frame from the immediately preceding window before switching away.
            if let prior = self.pending,
               let oldTarget = self.streamTarget,
               Self.isSameLiveWindow(prior.target, oldTarget, windowID: self.streamWindowID, liveWindowID: self.streamWindowID) {
                self.flushPending(force: true, verifiedTarget: prior.target)
            }
            self.pending = nil
            self.pendingFirstReceivedAt = nil
            self.latestRedacted = nil
            self.settleWork?.cancel()
            guard let next = nextTarget else {
                // Immediately stop streaming when focus moves to a blocked app, terminal, or Unswitch window.
                if let reason = self.stateLock.withLock({ self.classifyCurrentSkipReasonLocked() }) {
                    self.recordSkipReason(reason)
                }
                self.restartWork?.cancel()
                self.restartWork = nil
                self.hadInputSinceLastKeep = false
                let old = self.stream
                self.stream = nil
                self.streamTarget = nil
                self.streamWindowFrame = nil
                self.streamWindowID = 0
                self.streamSecureRects = []
                self.streamRetryCount = 0
                self.startTaskToken &+= 1
                self.startTask?.cancel()
                self.startTask = nil
                if let old {
                    self.launchTrackedTask { [weak self] in await self?.teardownStream(old) }
                }
                return
            }
            _ = next
            self.hadInputSinceLastKeep = false
            self.streamRetryCount = 0
            self.restartWork?.cancel()
            self.restartWork = nil
            self.startStreamIfNeeded()
        }
    }

    func launchTrackedTask(_ body: @escaping @Sendable () async -> Void) {
        let id = UUID()
        // Create and register the Task under stateLock so a fast-finishing task's defer untrackTask(id)
        // can never run before activeTasks[id] is inserted.
        stateLock.withLock {
            let task = Task { [weak self] in
                defer { self?.untrackTask(id) }
                await body()
            }
            activeTasks[id] = task
        }
    }

    private func updateBufferedCount() {
        let count = kept.count
        stateLock.withLock { _bufferedCount = count }
    }

    func purgeBlocked(extra: [String]) {
        queue.async { [weak self] in
            guard let self else { return }
            self.kept.removeAll { s in
                NativeGuardrails.isBlocked(s.bundleId, appName: s.app, extra: extra)
            }
            self.updateBufferedCount()
            if let p = self.pending, NativeGuardrails.isBlocked(p.bundleId, appName: p.app, extra: extra) {
                self.pending = nil
            }
            if let r = self.latestRedacted, NativeGuardrails.isBlocked(r.bundleId, appName: r.app, extra: extra) {
                self.latestRedacted = nil
            }
            self.stateLock.withLock {
                for (app, cached) in Array(self.latestTextByApp) {
                    if NativeGuardrails.isBlocked(cached.bundleId, appName: app, extra: extra) {
                        self.latestTextByApp.removeValue(forKey: app)
                    }
                }
            }
        }
    }

    func setMaxScreens(_ count: Int) {
        let clamped = min(20, max(6, count))
        stateLock.withLock { maxScreens = clamped }
    }

    func setOwnPorts(_ ports: [Int]) {
        stateLock.withLock { ownPorts = ports }
    }

    func latestText(forApp app: String) -> String {
        stateLock.withLock { latestTextByApp[app]?.text ?? "" }
    }

    var bufferedCount: Int {
        stateLock.withLock { _bufferedCount }
    }

    func start() {
        queue.async { [weak self] in
            guard let self, !self.running, !self.permanentlyStopped else { return }
            self.running = true
            self.sessionSkipReason = nil
            self.sawExternalWindow = false
            self.pendingFirstReceivedAt = nil
            if self.currentTarget() != nil {
                self.sawExternalWindow = true
            } else if let reason = self.stateLock.withLock({ self.classifyCurrentSkipReasonLocked() }) {
                self.recordSkipReason(reason)
            }
            self.startStreamIfNeeded()
        }
    }

    func stop(clearBuffer: Bool = true) {
        Task { [weak self] in
            await self?.stopAndAwait(clearBuffer: clearBuffer)
        }
    }

    /**
     * Cleanly awaits any in-flight `SCStream.startCapture()`, calls `SCStream.stopCapture()`, and
     * removes the stream output so macOS `replayd` and Control Center immediately dismiss the
     * Screen Sharing / Screen Recording menu-bar indicator without leaking a zombie session.
     */
    func stopAndAwait(clearBuffer: Bool = true, final: Bool = false) async {
        let (oldStream, pendingStart): (SCStream?, Task<Void, Never>?) = await withCheckedContinuation { cont in
            queue.async { [weak self] in
                guard let self else { return cont.resume(returning: (nil, nil)) }
                self.running = false
                if final { self.permanentlyStopped = true }
                self.restartWork?.cancel()
                self.restartWork = nil
                self.settleWork?.cancel()
                self.settleWork = nil
                self.pending = nil
                self.pendingFirstReceivedAt = nil
                self.latestRedacted = nil
                if clearBuffer {
                    self.kept.removeAll()
                    self.sessionSkipReason = nil
                    self.sawExternalWindow = false
                    self.updateBufferedCount()
                    self.stateLock.withLock { self.latestTextByApp.removeAll() }
                }
                let old = self.stream
                self.stream = nil
                self.streamTarget = nil
                self.streamWindowFrame = nil
                self.streamWindowID = 0
                self.streamSecureRects = []
                self.streamRetryCount = 0
                self.hadInputSinceLastKeep = false
                self.startTaskToken &+= 1
                let task = self.startTask
                self.startTask = nil
                task?.cancel()
                cont.resume(returning: (old, task))
            }
        }

        // Wait for any in-flight startStreamIfNeeded() task so a late-arriving SCStream finishes
        // registering with replayd and is explicitly stopped rather than disconnected mid-handshake.
        if let pendingStart {
            await pendingStart.value
        }

        await teardownStream(oldStream)

        // Drain all tracked background start/teardown tasks (including cancelled tasks from rapid switches).
        while true {
            let entries = stateLock.withLock { Array(activeTasks) }
            if entries.isEmpty { break }
            for (id, t) in entries {
                if final { t.cancel() }
                await t.value
                untrackTask(id)
            }
        }

        // Drain any stream that may have raced into `self.stream` right before cancellation settled.
        // Never tear down a newly started stream if a subsequent start() resumed `self.running`.
        let straggler: SCStream? = await withCheckedContinuation { cont in
            queue.async { [weak self] in
                guard let self else { return cont.resume(returning: nil) }
                if self.running && !final { return cont.resume(returning: nil) }
                let extra = self.stream
                self.stream = nil
                self.streamTarget = nil
                self.streamWindowFrame = nil
                self.streamWindowID = 0
                self.streamSecureRects = []
                self.streamRetryCount = 0
                self.hadInputSinceLastKeep = false
                cont.resume(returning: extra)
            }
        }
        await teardownStream(straggler)
    }

    private func teardownStream(_ target: SCStream?) async {
        guard let target else { return }
        try? await target.stopCapture()
        try? target.removeStreamOutput(self, type: .screen)
    }

    func forget(seconds: Int) {
        Task { [weak self] in
            await self?.forgetAndAwait(seconds: seconds)
        }
    }

    func forgetAndAwait(seconds: Int) async {
        stateLock.withLock { latestTextByApp.removeAll() }
        let clamped = min(max(seconds, 0), 86_400)
        let cutoff = Date().addingTimeInterval(-TimeInterval(clamped))
        await withCheckedContinuation { cont in
            queue.async { [weak self] in
                guard let self else { return cont.resume() }
                self.kept.removeAll { $0.time >= cutoff }
                self.updateBufferedCount()
                self.pending = nil
                self.pendingFirstReceivedAt = nil
                self.latestRedacted = nil
                self.settleWork?.cancel()
                cont.resume()
            }
        }
    }

    /** Pre-input trigger: captures what the user was viewing before a keypress mutates the screen. */
    func noteInput() {
        queue.async { [weak self] in
            guard let self, self.running else { return }
            self.hadInputSinceLastKeep = true
            self.flushPending(force: false)
        }
    }

    /** Click trigger: records a redacted keyframe with a non-secure click indicator. */
    func noteClick(at point: CGPoint) {
        queue.async { [weak self] in
            guard let self, self.running else { return }
            let (target, liveWid, secureRects) = self.stateLock.withLock {
                (self.currentTargetLocked(), self.frontWindowID, self.frontSecureRects)
            }
            guard let target, !self.isSecureInputCached() else { return }
            let clickFrame = self.streamWindowFrame ?? target.frame
            guard Self.isSafeClickPoint(point, in: clickFrame, secureRects: secureRects) else {
                // Never capture or mark clicks inside or near secure password fields.
                self.flushPending(force: false)
                return
            }
            if let pending = self.pending,
               Self.isSameLiveWindow(pending.target, target, windowID: self.streamWindowID, liveWindowID: liveWid) {
                self.flushPending(force: true, trigger: "click", clickPoint: point)
                return
            }
            guard let cached = self.latestRedacted,
                  Self.isSameLiveWindow(cached.target, target, windowID: self.streamWindowID, liveWindowID: liveWid) else { return }
            let normX = min(1.0, max(0.0, Double((point.x - clickFrame.origin.x) / max(1, clickFrame.width))))
            let normY = min(1.0, max(0.0, Double((point.y - clickFrame.origin.y) / max(1, clickFrame.height))))
            let annotated = Self.renderAnnotatedKeyframe(
                base: cached.image,
                secureRects: cached.secureRects,
                cropOrigin: cached.cropOrigin,
                pixelScale: cached.pixelScale,
                clickPoint: point
            ) ?? cached.image
            let jpeg = self.encodeJPEG(cgImage: annotated, maxSide: 1024, quality: 0.65)
            let winKey = Self.windowKeyFor(bundleId: cached.bundleId, title: cached.window)
            let lastSameWindow = self.kept.last?.windowKey == winKey ? self.kept.last : nil
            let ocrText = lastSameWindow?.text ?? self.recognizeText(cgImage: cached.image)
            let lines = lastSameWindow?.lineSet ?? Set(ocrText.split(separator: "\n").map { String($0).trimmingCharacters(in: .whitespaces).lowercased() }.filter { $0.count >= 2 })
            let sig = lastSameWindow?.signature ?? []

            let post = self.stateLock.withLock { (target: self.currentTargetLocked(), wid: self.frontWindowID) }
            guard self.running,
                  let postTarget = post.target,
                  Self.isSameLiveWindow(target, postTarget, windowID: self.streamWindowID, liveWindowID: post.wid),
                  !self.isSecureInputCached() else { return }
            let entry = StoredScreen(
                time: Date(),
                app: cached.app,
                bundleId: cached.bundleId,
                window: cached.window,
                windowKey: winKey,
                text: ocrText,
                lineSet: lines,
                signature: sig,
                jpegData: jpeg,
                trigger: "click",
                clickPoint: CGPoint(x: normX, y: normY)
            )
            self.appendOrMergeStoredScreen(entry)
            self.sessionSkipReason = nil
            self.trim()
        }
    }

    /** On-demand snapshot flush when the user triggers Fast-Forward. */
    func snapshotEpisode(completion: @escaping @Sendable ([RecordedScreenDTO], String?) -> Void) {
        let finalizeOnQueue = { [weak self] in
            guard let self else { return completion([], nil) }
            self.flushPending(force: true, trigger: "final")
            self.trim()
            let selected = Self.selectKeyframeIndices(
                triggers: self.kept.map(\.trigger),
                windowKeys: self.kept.map(\.windowKey),
                hasImage: self.kept.map { $0.jpegData != nil },
                maxCount: 6
            )
            let dtos = self.kept.enumerated().map { idx, s in
                let includeImage = selected.contains(idx)
                return RecordedScreenDTO(
                    time: Int64(s.time.timeIntervalSince1970 * 1000),
                    app: s.app,
                    bundleId: s.bundleId,
                    window: s.window,
                    text: s.text,
                    keyframeJpegBase64: includeImage ? s.jpegData?.base64EncodedString() : nil,
                    keyframeTrigger: includeImage ? s.trigger : nil,
                    clickX: includeImage ? s.clickPoint.map { Double($0.x) } : nil,
                    clickY: includeImage ? s.clickPoint.map { Double($0.y) } : nil
                )
            }
            let skipReason: String?
            if dtos.isEmpty {
                skipReason = self.sessionSkipReason ?? (self.sawExternalWindow ? "no_frames_captured" : nil)
            } else {
                skipReason = nil
            }
            completion(dtos, skipReason)
        }
        queue.async { [weak self] in
            guard let self else { return completion([], nil) }
            if self.kept.isEmpty && self.pending == nil, let inFlight = self.startTask, self.currentTarget() != nil {
                // Give an in-flight stream attach / initial capture up to 1.0s to land its first frame.
                self.launchTrackedTask { [weak self] in
                    await withTaskGroup(of: Void.self) { group in
                        group.addTask { await inFlight.value }
                        group.addTask { try? await Task.sleep(nanoseconds: 1_000_000_000) }
                        _ = await group.next()
                        group.cancelAll()
                    }
                    self?.queue.async { finalizeOnQueue() }
                }
                return
            }
            finalizeOnQueue()
        }
    }

    /**
     * Encodes one redacted screenshot of the frontmost window from the active observation stream,
     * naming the exact app and window it shows. Never performs a silent one-shot screen capture
     * when observation is inactive. Declines (nil) when a blocked app or terminal is in front,
     * Secure Input is on, or no verified live observation frame is available.
     */
    func captureRedactedFrontmostJPEG(maxSide: Int = 1280, completion: @escaping @Sendable (RedactedCapture?) -> Void) {
        guard let target = currentTarget(), !isSecureInputCached() else { return completion(nil) }
        let frontWid = stateLock.withLock { frontWindowID }
        queue.async { [weak self] in
            guard let self, self.running else { return completion(nil) }
            let live = self.stateLock.withLock { (target: self.currentTargetLocked(), wid: self.frontWindowID) }
            let effectiveWid = self.streamWindowID != 0 ? self.streamWindowID : (live.wid != 0 ? live.wid : frontWid)
            guard let liveTarget = live.target,
                  Self.isSameLiveWindow(target, liveTarget, windowID: effectiveWid, liveWindowID: live.wid),
                  !self.isSecureInputCached() else {
                return completion(nil)
            }
            let effectiveBounds = self.streamWindowFrame ?? liveTarget.frame
            if let frame = self.pending,
               Self.isSameLiveWindow(frame.target, liveTarget, windowID: effectiveWid, liveWindowID: live.wid),
               let jpeg = self.encodeRedactedJPEG(from: frame, maxSide: maxSide, quality: 0.72) {
                let post = self.stateLock.withLock { (target: self.currentTargetLocked(), wid: self.frontWindowID) }
                guard let postTarget = post.target,
                      Self.isSameLiveWindow(liveTarget, postTarget, windowID: effectiveWid, liveWindowID: post.wid),
                      !self.isSecureInputCached() else {
                    return completion(nil)
                }
                let dims = Self.jpegPixelDimensions(jpeg) ?? (width: Int(frame.image.extent.width), height: Int(frame.image.extent.height))
                completion(RedactedCapture(
                    jpegBase64: jpeg.base64EncodedString(),
                    app: frame.app,
                    bundleId: liveTarget.bundle,
                    window: liveTarget.title,
                    windowId: effectiveWid,
                    bounds: effectiveBounds,
                    imageWidth: dims.width,
                    imageHeight: dims.height
                ))
                return
            }
            if let cached = self.latestRedacted,
               Self.isSameLiveWindow(cached.target, liveTarget, windowID: effectiveWid, liveWindowID: live.wid),
               cached.secureCoverage == .complete,
               let jpeg = self.encodeJPEG(cgImage: cached.image, maxSide: maxSide, quality: 0.72) {
                let post = self.stateLock.withLock { (target: self.currentTargetLocked(), wid: self.frontWindowID) }
                guard let postTarget = post.target,
                      Self.isSameLiveWindow(liveTarget, postTarget, windowID: effectiveWid, liveWindowID: post.wid),
                      !self.isSecureInputCached() else {
                    return completion(nil)
                }
                let dims = Self.jpegPixelDimensions(jpeg) ?? (width: cached.image.width, height: cached.image.height)
                completion(RedactedCapture(
                    jpegBase64: jpeg.base64EncodedString(),
                    app: cached.app,
                    bundleId: liveTarget.bundle,
                    window: liveTarget.title,
                    windowId: effectiveWid,
                    bounds: effectiveBounds,
                    imageWidth: dims.width,
                    imageHeight: dims.height
                ))
                return
            }
            completion(nil)
        }
    }

    /**
     * On-demand RAM-only single-window screenshot for Computer Use using ScreenCaptureKit,
     * independent of whether passive Fast-Forward observation is running.
     * Enforces Screen Recording permission, Secure Input, blocked apps/terminals, Unswitch window
     * protection, and `AXSecureTextField` black-box redaction before returning any pixels.
     */
    func captureWindowScreenshot(
        windowID: CGWindowID?,
        expectedBundleId: String?,
        expectedApp: String?,
        maxSide: Int = 1600,
        extraBlocked: [String],
        ownPorts: [Int],
        completion: @escaping @Sendable (WindowScreenshotResult) -> Void
    ) {
        guard CGPreflightScreenCaptureAccess() else {
            completion(.error(
                code: "PERM_DENIED",
                message: "Screen Recording permission is not granted in System Settings → Privacy & Security → Screen Recording."
            ))
            return
        }
        guard !NativeGuardrails.isSecureInputEnabled() else {
            completion(.error(
                code: "SECURE_INPUT",
                message: "Secure Input is active, so no screenshot was captured."
            ))
            return
        }
        let clampedMax = CGFloat(min(max(maxSide, 64), 2048))
        let frontSnapshot = stateLock.withLock {
            (target: currentTargetLocked(), pid: frontPid, windowID: frontWindowID)
        }
        let selfPid = ProcessInfo.processInfo.processIdentifier

        launchTrackedTask { [weak self] in
            guard let self else {
                completion(.error(code: "CANCELLED", message: "The native observer stopped."))
                return
            }
            do {
                let shareableStart = CFAbsoluteTimeGetCurrent()
                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
                let shareableMs = (CFAbsoluteTimeGetCurrent() - shareableStart) * 1000.0
                let chosen: SCWindow?
                if let wid = windowID, wid != 0 {
                    chosen = content.windows.first(where: { $0.windowID == wid })
                    guard let win = chosen else {
                        completion(.error(code: "WINDOW_NOT_FOUND", message: "The target window could not be found on screen."))
                        return
                    }
                    let actualBundle = (win.owningApplication?.bundleIdentifier ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    if let expectedBid = expectedBundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                       !expectedBid.isEmpty,
                       !actualBundle.isEmpty,
                       actualBundle != expectedBid {
                        completion(.error(code: "WINDOW_MISMATCH", message: "The target window belongs to a different application."))
                        return
                    }
                } else {
                    let candidates = content.windows.map(CandidateWindow.init)
                    var matchedWin: SCWindow?
                    if let target = frontSnapshot.target,
                       let matched = Self.matchShareableWindow(
                        target: target,
                        targetPid: frontSnapshot.pid,
                        targetWindowID: frontSnapshot.windowID,
                        selfPid: selfPid,
                        ownPorts: ownPorts,
                        candidates: candidates
                       ),
                       (expectedBundleId == nil || matched.bundleId.lowercased() == expectedBundleId!.lowercased()) {
                        let candidateScWin = content.windows.first(where: { $0.windowID == matched.windowID })
                        let actualApp = (candidateScWin?.owningApplication?.applicationName ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                        let expApp = expectedApp?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
                        if expApp.isEmpty || actualApp == expApp {
                            matchedWin = candidateScWin
                        }
                    }
                    if matchedWin == nil, expectedBundleId != nil || expectedApp != nil {
                        let expBid = expectedBundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
                        let expApp = expectedApp?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
                        let matching = content.windows.filter { w in
                            let pid = w.owningApplication?.processID ?? 0
                            guard pid != selfPid, w.windowLayer == 0, w.frame.width >= 40, w.frame.height >= 40 else { return false }
                            let title = (w.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                            if NativeGuardrails.isUnswitchWindowTitle(title, ownPorts: ownPorts) { return false }
                            let bid = (w.owningApplication?.bundleIdentifier ?? "").lowercased()
                            let app = (w.owningApplication?.applicationName ?? "").lowercased()
                            if !expBid.isEmpty && !bid.isEmpty { return bid == expBid }
                            if !expApp.isEmpty { return app == expApp }
                            return false
                        }
                        let onScreenMatching = matching.filter { $0.isOnScreen }
                        let pool = onScreenMatching.isEmpty ? matching : onScreenMatching
                        matchedWin = pool.max(by: { ($0.frame.width * $0.frame.height) < ($1.frame.width * $1.frame.height) })
                    }
                    guard let resolved = matchedWin else {
                        completion(.error(code: "WINDOW_NOT_FOUND", message: "The target window could not be matched on screen."))
                        return
                    }
                    chosen = resolved
                }

                guard let scWin = chosen else {
                    completion(.error(code: "WINDOW_NOT_FOUND", message: "The target window could not be found on screen."))
                    return
                }
                let pid = scWin.owningApplication?.processID ?? 0
                let bundleId = (scWin.owningApplication?.bundleIdentifier ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let appName = (scWin.owningApplication?.applicationName ?? expectedApp ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let title = (scWin.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

                if pid == selfPid ||
                    NativeGuardrails.isBlocked(bundleId, appName: appName, extra: extraBlocked) ||
                    NativeGuardrails.isTerminal(bundleId) {
                    completion(.error(code: "BLOCKED", message: "Access to this application is blocked for security and privacy."))
                    return
                }
                if NativeGuardrails.isUnswitchWindowTitle(title, ownPorts: ownPorts) {
                    completion(.error(code: "UNSWITCH_WINDOW", message: "Computer Use cannot capture Unswitch's own window."))
                    return
                }

                let logicalFrame = scWin.frame
                let logicalW = logicalFrame.width
                let logicalH = logicalFrame.height
                guard logicalW.isFinite, logicalH.isFinite, logicalW >= 4, logicalH >= 4 else {
                    completion(.error(code: "WINDOW_TOO_SMALL", message: "The target window is too small or minimized to capture."))
                    return
                }

                guard !NativeGuardrails.isSecureInputEnabled() else {
                    completion(.error(code: "SECURE_INPUT", message: "Secure Input is active, so no screenshot was captured."))
                    return
                }

                let preScanStart = CFAbsoluteTimeGetCurrent()
                AXHelper.enableRendererAccessibility(pid: pid, bundleId: bundleId)
                let preAxTitle = AXHelper.matchingWindowTitle(
                    pid: pid,
                    windowID: scWin.windowID,
                    windowTitle: title,
                    windowFrame: logicalFrame
                )
                if let preAxTitle, !preAxTitle.isEmpty, NativeGuardrails.isUnswitchWindowTitle(preAxTitle, ownPorts: ownPorts) {
                    completion(.error(code: "UNSWITCH_WINDOW", message: "Computer Use cannot capture Unswitch's own window."))
                    return
                }
                let scan = AXHelper.collectSecureFieldRects(
                    pid: pid,
                    windowID: scWin.windowID,
                    windowTitle: title,
                    windowFrame: logicalFrame,
                    bundleId: bundleId,
                    maxNodes: 4000,
                    maxDuration: 2.0,
                    maxDepth: 48,
                    maxChildren: 1000,
                    messagingTimeout: 0.5
                )
                let preScanMs = (CFAbsoluteTimeGetCurrent() - preScanStart) * 1000.0
                switch scan.coverage {
                case .complete:
                    break
                case .accessibilityUnavailable:
                    completion(.error(
                        code: "ACCESSIBILITY_DENIED",
                        message: "Accessibility permission is not granted in System Settings → Privacy & Security → Accessibility."
                    ))
                    return
                case .missingRoot:
                    completion(.error(
                        code: "WINDOW_OFF_SPACE",
                        message: "The target window is minimized, hidden, or on another Space, so password redaction could not verify it."
                    ))
                    return
                case .unreadableSecureBounds:
                    completion(.error(code: "SECURE_FIELD", message: "A password field in this window could not be redacted, so the screenshot was discarded."))
                    return
                case .ambiguousWindow:
                    completion(.error(code: "REDACTION_AMBIGUOUS", message: "Multiple matching windows could not be separated for password redaction, so the screenshot was discarded."))
                    return
                case .budgetExceeded, .depthExceeded, .childrenTruncated:
                    completion(.error(
                        code: "REDACTION_INCOMPLETE",
                        message: "Password redaction coverage could not be verified (\(scan.coverage.rawValue)), so the screenshot was discarded."
                    ))
                    return
                }

                let scale = min(2.0, clampedMax / max(logicalW, logicalH))
                let outW = max(1, Int((logicalW * scale).rounded(.down)))
                let outH = max(1, Int((logicalH * scale).rounded(.down)))

                let filter = SCContentFilter(desktopIndependentWindow: scWin)
                let cfg = SCStreamConfiguration()
                cfg.ignoreShadowsSingleWindow = true
                cfg.width = outW
                cfg.height = outH
                cfg.scalesToFit = true
                cfg.showsCursor = false
                cfg.capturesAudio = false
                cfg.pixelFormat = kCVPixelFormatType_32BGRA

                let captureStart = CFAbsoluteTimeGetCurrent()
                let rawImage: CGImage
                if #available(macOS 14.0, *) {
                    rawImage = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
                } else {
                    completion(.error(code: "UNSUPPORTED", message: "On-demand ScreenCaptureKit capture requires macOS 14 or later."))
                    return
                }
                let captureMs = (CFAbsoluteTimeGetCurrent() - captureStart) * 1000.0

                // Rule 3 post-capture verification: recheck Secure Input, window identity/bounds/title,
                // and password-field rects after capture; drop the frame if anything changed.
                let postScanStart = CFAbsoluteTimeGetCurrent()
                guard !NativeGuardrails.isSecureInputEnabled() else {
                    completion(.error(code: "SECURE_INPUT", message: "Secure Input became active during capture, so the screenshot was discarded."))
                    return
                }
                guard let postState = Self.verifyPostCaptureWindow(
                    windowID: scWin.windowID,
                    expectedPid: pid,
                    expectedFrame: logicalFrame,
                    expectedTitle: title,
                    expectedAxTitle: preAxTitle,
                    ownPorts: ownPorts
                ) else {
                    completion(.error(code: "WINDOW_CHANGED", message: "The target window changed during capture, so the screenshot was discarded."))
                    return
                }
                let postScan = AXHelper.collectSecureFieldRects(
                    pid: pid,
                    windowID: scWin.windowID,
                    windowTitle: postState.title,
                    windowFrame: postState.frame,
                    bundleId: bundleId,
                    maxNodes: 4000,
                    maxDuration: 2.0,
                    maxDepth: 48,
                    maxChildren: 1000,
                    messagingTimeout: 0.5
                )
                let postScanMs = (CFAbsoluteTimeGetCurrent() - postScanStart) * 1000.0
                switch postScan.coverage {
                case .complete:
                    break
                case .accessibilityUnavailable:
                    completion(.error(
                        code: "ACCESSIBILITY_DENIED",
                        message: "Accessibility permission is not granted in System Settings → Privacy & Security → Accessibility."
                    ))
                    return
                case .missingRoot:
                    completion(.error(
                        code: "WINDOW_OFF_SPACE",
                        message: "The target window moved off-Space or minimized during capture, so password redaction could not verify it."
                    ))
                    return
                case .unreadableSecureBounds:
                    completion(.error(code: "SECURE_FIELD", message: "A password field in this window could not be redacted, so the screenshot was discarded."))
                    return
                case .ambiguousWindow:
                    completion(.error(code: "REDACTION_AMBIGUOUS", message: "Multiple matching windows could not be separated for password redaction, so the screenshot was discarded."))
                    return
                case .budgetExceeded, .depthExceeded, .childrenTruncated:
                    completion(.error(
                        code: "REDACTION_INCOMPLETE",
                        message: "Post-capture password redaction coverage could not be verified (\(postScan.coverage.rawValue)), so the screenshot was discarded."
                    ))
                    return
                }
                guard Self.secureRectsUnchanged(before: scan.rects, after: postScan.rects) else {
                    completion(.error(
                        code: "SECURE_FIELD_CHANGED",
                        message: "Password fields changed during capture, so the screenshot was discarded."
                    ))
                    return
                }

                let encodeStart = CFAbsoluteTimeGetCurrent()
                let scaleX = CGFloat(rawImage.width) / max(1, logicalW)
                let scaleY = CGFloat(rawImage.height) / max(1, logicalH)
                guard let redacted = self.redactCGImage(
                    rawImage,
                    secureRects: scan.rects,
                    coverage: scan.coverage,
                    cropOrigin: logicalFrame.origin,
                    pixelScaleX: scaleX,
                    pixelScaleY: scaleY
                ),
                let jpeg = self.encodeJPEG(
                    cgImage: redacted,
                    maxSide: Int(clampedMax),
                    quality: 0.82,
                    maxBytes: Int(clampedMax) <= 1280 ? 520_000 : nil
                ) else {
                    completion(.error(code: "CAPTURE_FAILED", message: "Could not encode the captured screenshot."))
                    return
                }
                let encodeMs = (CFAbsoluteTimeGetCurrent() - encodeStart) * 1000.0
                let dims = Self.jpegPixelDimensions(jpeg) ?? (width: redacted.width, height: redacted.height)
                completion(.ok(RedactedCapture(
                    jpegBase64: jpeg.base64EncodedString(),
                    app: appName.isEmpty ? "Unknown" : appName,
                    bundleId: bundleId,
                    window: postState.title,
                    windowId: scWin.windowID,
                    bounds: postState.frame,
                    imageWidth: dims.width,
                    imageHeight: dims.height,
                    timings: CaptureTimings(
                        shareableMs: shareableMs,
                        preScanMs: preScanMs,
                        captureMs: captureMs,
                        postScanMs: postScanMs,
                        encodeMs: encodeMs
                    )
                )))
            } catch {
                completion(.error(
                    code: "CAPTURE_FAILED",
                    message: "Could not capture the target window screenshot: \(error.localizedDescription)"
                ))
            }
        }
    }

    static func secureRectsUnchanged(before: [CGRect], after: [CGRect], tol: CGFloat = 4) -> Bool {
        guard before.count == after.count else { return false }
        var used = Array(repeating: false, count: before.count)
        for rect in after {
            guard let idx = before.indices.first(where: { !used[$0] && framesClose(before[$0], rect, tol: tol) }) else {
                return false
            }
            used[idx] = true
        }
        return true
    }

    static func verifyPostCaptureWindow(
        windowID: CGWindowID,
        expectedPid: pid_t,
        expectedFrame: CGRect,
        expectedTitle: String,
        expectedAxTitle: String? = nil,
        ownPorts: [Int]
    ) -> (frame: CGRect, title: String)? {
        guard windowID != 0,
              let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], windowID) as? [[String: Any]],
              let row = list.first,
              let ownerPidNum = row[kCGWindowOwnerPID as String] as? NSNumber,
              pid_t(ownerPidNum.int32Value) == expectedPid,
              let boundsDict = row[kCGWindowBounds as String] as? [String: Any],
              let postFrame = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
              framesClose(postFrame, expectedFrame, tol: 6) else {
            return nil
        }
        let cgTitle = (row[kCGWindowName as String] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let axTitle = AXHelper.matchingWindowTitle(pid: expectedPid, windowID: windowID, windowTitle: expectedTitle, windowFrame: postFrame) ?? ""
        if (!cgTitle.isEmpty && NativeGuardrails.isUnswitchWindowTitle(cgTitle, ownPorts: ownPorts)) ||
            (!axTitle.isEmpty && NativeGuardrails.isUnswitchWindowTitle(axTitle, ownPorts: ownPorts)) {
            return nil
        }
        // Compare CG/SC title against pre-capture SC title (same source) so multi-profile Chrome's
        // " - <Profile>" AX suffix never triggers a false WINDOW_CHANGED mismatch.
        if !expectedTitle.isEmpty && !cgTitle.isEmpty &&
            cgTitle.precomposedStringWithCompatibilityMapping.lowercased() != expectedTitle.precomposedStringWithCompatibilityMapping.lowercased() {
            return nil
        }
        let preAx = (expectedAxTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !preAx.isEmpty && !axTitle.isEmpty &&
            axTitle.precomposedStringWithCompatibilityMapping.lowercased() != preAx.precomposedStringWithCompatibilityMapping.lowercased() {
            return nil
        }
        if preAx.isEmpty && !expectedTitle.isEmpty && !axTitle.isEmpty &&
            !AXHelper.titlesLooselyMatch(axTitle, expectedTitle) {
            return nil
        }
        let resolvedTitle = !axTitle.isEmpty ? axTitle : (!cgTitle.isEmpty ? cgTitle : expectedTitle)
        if NativeGuardrails.isUnswitchWindowTitle(resolvedTitle, ownPorts: ownPorts) {
            return nil
        }
        return (frame: postFrame, title: resolvedTitle)
    }

    struct CandidateWindow: Equatable {
        let windowID: CGWindowID
        let bundleId: String
        let pid: pid_t
        let title: String
        let frame: CGRect
        let layer: Int
    }

    static func framesClose(_ a: CGRect, _ b: CGRect, tol: CGFloat = 6) -> Bool {
        abs(a.origin.x - b.origin.x) <= tol &&
        abs(a.origin.y - b.origin.y) <= tol &&
        abs(a.size.width - b.size.width) <= tol &&
        abs(a.size.height - b.size.height) <= tol
    }

    static func matchShareableWindow(
        target: RecorderWindowTarget,
        targetPid: pid_t,
        targetWindowID: CGWindowID,
        selfPid: pid_t,
        ownPorts: [Int],
        candidates: [CandidateWindow]
    ) -> CandidateWindow? {
        let isBrowser = NativeGuardrails.isBrowser(target.bundle)
        let targetBundleLower = target.bundle.lowercased()
        let eligible = candidates.filter { c in
            let bundleMatches = c.bundleId.lowercased() == targetBundleLower ||
                (targetPid > 0 && c.pid == targetPid && c.bundleId.isEmpty)
            guard bundleMatches,
                  targetPid <= 0 || c.pid == targetPid,
                  c.pid != selfPid,
                  c.layer == 0,
                  c.frame.width >= 240, c.frame.height >= 160,
                  !NativeGuardrails.isUnswitchWindowTitle(c.title, ownPorts: ownPorts) else {
                return false
            }
            if isBrowser && c.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return false
            }
            return true
        }

        if targetWindowID != 0, let byID = eligible.first(where: { $0.windowID == targetWindowID }) {
            return byID
        }

        let exact = eligible.filter { $0.frame.integral == target.frame && $0.title == target.title }
        if exact.count == 1 { return exact[0] }

        let closeExactTitle = eligible.filter { framesClose($0.frame.integral, target.frame, tol: 6) && $0.title == target.title }
        if closeExactTitle.count == 1 { return closeExactTitle[0] }

        let closeFrame = eligible.filter { framesClose($0.frame.integral, target.frame, tol: 6) }
        if closeFrame.count == 1 { return closeFrame[0] }
        if closeFrame.count > 1 {
            let normTarget = target.title.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if !normTarget.isEmpty {
                let titleMatched = closeFrame.filter {
                    let normCand = $0.title.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    return !normCand.isEmpty && (normCand == normTarget || normCand.contains(normTarget) || normTarget.contains(normCand))
                }
                if titleMatched.count == 1 { return titleMatched[0] }
            }
        }

        if !isBrowser && eligible.count == 1 {
            return eligible[0]
        }

        let exactTitle = eligible.filter { $0.title == target.title }
        if exactTitle.count == 1 { return exactTitle[0] }

        return nil
    }

    private func startStreamIfNeeded() {
        guard enableLiveCapture else { return }
        guard running && !permanentlyStopped else { return }
        guard CGPreflightScreenCaptureAccess() else { return }
        guard startTask == nil else { return }

        startTaskToken &+= 1
        let token = startTaskToken
        let taskId = UUID()
        let task: Task<Void, Never> = stateLock.withLock {
            let created = Task { [weak self] in
                defer { self?.untrackTask(taskId) }
                guard let self else { return }
                var attemptedTarget: RecorderWindowTarget? = nil
                var attached = false
                defer {
                    self.queue.async { [weak self] in
                        guard let self, self.startTaskToken == token else { return }
                        self.startTask = nil
                        if self.running && !self.permanentlyStopped,
                           let desired = self.currentTarget(),
                           desired != self.streamTarget {
                            if desired != attemptedTarget {
                                self.streamRetryCount = 0
                                self.startStreamIfNeeded()
                            } else if !attached && self.streamRetryCount < 3 {
                                self.streamRetryCount += 1
                                let delay = 0.35 * Double(self.streamRetryCount)
                                self.restartWork?.cancel()
                                let work = DispatchWorkItem { [weak self] in
                                    self?.restartWork = nil
                                    self?.startStreamIfNeeded()
                                }
                                self.restartWork = work
                                self.queue.asyncAfter(deadline: .now() + delay, execute: work)
                            }
                        }
                    }
                }
                do {
                    let snapshot = self.stateLock.withLock {
                        (target: self.currentTargetLocked(), pid: self.frontPid, windowID: self.frontWindowID, ownPorts: self.ownPorts)
                    }
                    guard let target = snapshot.target else { return }
                    attemptedTarget = target
                    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                    let midSnapshot = self.stateLock.withLock { (target: self.currentTargetLocked(), wid: self.frontWindowID) }
                    guard !Task.isCancelled,
                          let midTarget = midSnapshot.target,
                          Self.isSameLiveWindow(target, midTarget, windowID: snapshot.windowID, liveWindowID: midSnapshot.wid) else { return }

                    let candidates = content.windows.map(CandidateWindow.init)
                    guard let matched = Self.matchShareableWindow(
                        target: midTarget,
                        targetPid: snapshot.pid,
                        targetWindowID: midSnapshot.wid != 0 ? midSnapshot.wid : snapshot.windowID,
                        selfPid: ProcessInfo.processInfo.processIdentifier,
                        ownPorts: snapshot.ownPorts,
                        candidates: candidates
                    ),
                    let window = content.windows.first(where: { $0.windowID == matched.windowID }) else {
                        self.queue.async { [weak self] in self?.recordSkipReason("window_not_matched") }
                        return
                    }

                    let windowFrame = window.frame.integral
                    guard windowFrame.width >= 240, windowFrame.height >= 160 else { return }
                    let filter = SCContentFilter(desktopIndependentWindow: window)
                    let cfg = SCStreamConfiguration()
                    cfg.ignoreShadowsSingleWindow = true
                    let scale = min(2, max(1, Int(filter.pointPixelScale)))
                    cfg.width = Int(windowFrame.width) * scale
                    cfg.height = Int(windowFrame.height) * scale
                    cfg.minimumFrameInterval = CMTime(value: 1, timescale: 2) // 2 fps max
                    cfg.pixelFormat = kCVPixelFormatType_32BGRA
                    cfg.showsCursor = false
                    cfg.queueDepth = 3

                    let newStream = SCStream(filter: filter, configuration: cfg, delegate: self)
                    try newStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.queue)
                    if Task.isCancelled {
                        try? newStream.removeStreamOutput(self, type: .screen)
                        return
                    }

                    // Install `newStream` BEFORE calling `startCapture()` so the initial frame delivered
                    // during startup is accepted instead of dropped by `self.stream === stream`.
                    let attachPrep: (aborted: Bool, previous: SCStream?) = await withCheckedContinuation { cont in
                        self.queue.async {
                            let liveSnapshot = self.stateLock.withLock {
                                (target: self.currentTargetLocked(), wid: self.frontWindowID, secureRects: self.frontSecureRects)
                            }
                            guard self.running, !self.permanentlyStopped, !Task.isCancelled,
                                  let liveTarget = liveSnapshot.target,
                                  Self.isSameLiveWindow(midTarget, liveTarget, windowID: window.windowID, liveWindowID: liveSnapshot.wid) else {
                                cont.resume(returning: (true, nil))
                                return
                            }
                            let previous = self.stream
                            self.stream = newStream
                            self.streamTarget = liveTarget
                            self.streamWindowFrame = windowFrame
                            self.streamWindowID = window.windowID
                            self.streamSecureRects = liveSnapshot.secureRects
                            self.streamRetryCount = 0
                            cont.resume(returning: (false, previous))
                        }
                    }
                    if attachPrep.aborted {
                        try? newStream.removeStreamOutput(self, type: .screen)
                        return
                    }
                    await self.teardownStream(attachPrep.previous)

                    do {
                        try await newStream.startCapture()
                    } catch {
                        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                            self.queue.async {
                                if self.stream === newStream {
                                    self.stream = nil
                                    self.streamTarget = nil
                                    self.streamWindowFrame = nil
                                    self.streamWindowID = 0
                                    self.streamSecureRects = []
                                }
                                self.recordSkipReason("stream_error")
                                cont.resume()
                            }
                        }
                        try? newStream.removeStreamOutput(self, type: .screen)
                        return
                    }

                    let postStartStillActive: Bool = await withCheckedContinuation { cont in
                        self.queue.async {
                            let liveSnapshot = self.stateLock.withLock { (target: self.currentTargetLocked(), wid: self.frontWindowID) }
                            guard self.running, !self.permanentlyStopped, !Task.isCancelled,
                                  self.stream === newStream,
                                  let liveTarget = liveSnapshot.target,
                                  Self.isSameLiveWindow(midTarget, liveTarget, windowID: window.windowID, liveWindowID: liveSnapshot.wid) else {
                                if self.stream === newStream {
                                    self.stream = nil
                                    self.streamTarget = nil
                                    self.streamWindowFrame = nil
                                    self.streamWindowID = 0
                                    self.streamSecureRects = []
                                }
                                cont.resume(returning: false)
                                return
                            }
                            self.streamTarget = liveTarget
                            cont.resume(returning: true)
                        }
                    }
                    if !postStartStillActive {
                        await self.teardownStream(newStream)
                        return
                    }
                    attached = true

                    // On macOS 14+, if ScreenCaptureKit has not yet delivered a complete sample buffer
                    // (common on static Chrome tabs), capture one immediate redacted initial frame.
                    if #available(macOS 14.0, *) {
                        let needsInitialFrame: Bool = await withCheckedContinuation { cont in
                            self.queue.async {
                                guard self.running, !self.permanentlyStopped, self.stream === newStream else {
                                    cont.resume(returning: false)
                                    return
                                }
                                let activeTitle = self.streamTarget?.title ?? midTarget.title
                                let key = Self.windowKeyFor(bundleId: midTarget.bundle, title: activeTitle)
                                let alreadyCaptured = self.pending != nil ||
                                    self.latestRedacted != nil ||
                                    self.kept.last?.windowKey == key
                                cont.resume(returning: !alreadyCaptured)
                            }
                        }
                        if needsInitialFrame && !Task.isCancelled {
                            let shotCfg = SCStreamConfiguration()
                            shotCfg.ignoreShadowsSingleWindow = true
                            shotCfg.width = Int(windowFrame.width) * scale
                            shotCfg.height = Int(windowFrame.height) * scale
                            shotCfg.scalesToFit = true
                            shotCfg.showsCursor = false
                            shotCfg.capturesAudio = false
                            shotCfg.pixelFormat = kCVPixelFormatType_32BGRA
                            if let cgImage = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: shotCfg) {
                                self.queue.async { [weak self] in
                                    guard let self, self.running, !self.permanentlyStopped, self.stream === newStream else { return }
                                    self.ingestSampleImage(CIImage(cgImage: cgImage), from: newStream)
                                }
                            }
                        }
                    }
                } catch {
                    self.queue.async { [weak self] in self?.recordSkipReason("stream_error") }
                    // Screen Recording unavailable, denied, or cancelled during debounce; stay quiet and allow bounded retry.
                }
            }
            activeTasks[taskId] = created
            return created
        }
        startTask = task
    }

    /** Test ingestion entrypoint: awaits queue processing so Swift policy tests run deterministically without sleeps. */
    func ingestSyntheticFrameForTesting(_ cgImage: CGImage, windowFrame: CGRect, windowID: CGWindowID) async {
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            queue.async { [weak self] in
                defer { cont.resume() }
                guard let self, self.running else { return }
                self.streamTarget = self.currentTarget()
                self.streamWindowFrame = windowFrame.integral
                self.streamWindowID = windowID
                self.streamSecureRects = self.stateLock.withLock { self.frontSecureRects }
                self.ingestSampleImage(CIImage(cgImage: cgImage), from: nil)
            }
        }
    }

    private func ingestSampleImage(_ cropped: CIImage, from stream: SCStream?) {
        guard running else { return }
        if let stream, self.stream !== stream { return }
        guard let target = streamTarget else { return }

        let ctx = stateLock.withLock {
            (
                app: frontApp,
                bundleId: frontBundleId,
                window: frontWindow,
                frame: frontWindowFrame,
                secureRects: frontSecureRects,
                blocked: frontBlocked,
                terminal: frontTerminal,
                coverage: frontSecureCoverage,
                ownPorts: ownPorts,
                secureInput: frontSecureInput,
                isUnswitch: frontIsUnswitch,
                windowID: frontWindowID,
                liveTarget: currentTargetLocked()
            )
        }
        if ctx.blocked || ctx.terminal || ctx.isUnswitch || ctx.coverage != .complete || ctx.secureInput ||
            NativeGuardrails.isUnswitchWindowTitle(ctx.window, ownPorts: ctx.ownPorts) {
            pending = nil
            pendingFirstReceivedAt = nil
            latestRedacted = nil
            settleWork?.cancel()
            return
        }
        guard let liveTarget = ctx.liveTarget,
              Self.isSameLiveWindow(target, liveTarget, windowID: streamWindowID, liveWindowID: ctx.windowID) else {
            return
        }
        streamTarget = liveTarget
        streamSecureRects = ctx.secureRects

        let captureFrame = streamWindowFrame ?? liveTarget.frame
        let scale = cropped.extent.width / max(1, captureFrame.width)
        guard scale > 0, abs(cropped.extent.height - scale * captureFrame.height) <= max(4.0, scale * 2.0) else { return }
        let cropOrigin = captureFrame.origin
        guard let sig = thumbnailSignature(cropped) else { return }
        let winKey = Self.windowKeyFor(bundleId: ctx.bundleId, title: ctx.window)
        let now = Date()

        pending = PendingFrame(
            image: cropped,
            signature: sig,
            app: ctx.app.isEmpty ? "Unknown" : ctx.app,
            bundleId: ctx.bundleId,
            window: ctx.window,
            windowKey: winKey,
            secureRects: ctx.secureRects,
            secureCoverage: ctx.coverage,
            cropOrigin: cropOrigin,
            pixelScale: scale,
            time: now,
            target: liveTarget
        )
        if pendingFirstReceivedAt == nil {
            pendingFirstReceivedAt = now
        }

        if Self.shouldFlushPendingImmediately(
            keptWindowKey: kept.last?.windowKey,
            nextWindowKey: winKey,
            firstReceivedAt: pendingFirstReceivedAt,
            now: now
        ) {
            flushPending(force: true)
            return
        }

        settleWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            self?.flushPending(force: false)
        }
        settleWork = work
        queue.asyncAfter(deadline: .now() + 0.55, execute: work)
    }

    // MARK: - SCStreamOutput

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, running, self.stream === stream else { return }
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let statusRaw = attachments.first?[.status] as? Int,
              let status = SCFrameStatus(rawValue: statusRaw),
              status == .complete else {
            return
        }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        ingestSampleImage(CIImage(cvPixelBuffer: pixelBuffer), from: stream)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        queue.async { [weak self] in
            guard let self else { return }
            if self.stream === stream {
                self.stream = nil
                self.streamTarget = nil
                self.streamWindowFrame = nil
                self.streamWindowID = 0
                self.streamSecureRects = []
            }
            if self.running && !self.permanentlyStopped {
                self.restartWork?.cancel()
                let work = DispatchWorkItem { [weak self] in
                    self?.restartWork = nil
                    self?.startStreamIfNeeded()
                }
                self.restartWork = work
                self.queue.asyncAfter(deadline: .now() + 5.0, execute: work)
            }
        }
    }

    private func flushPending(force: Bool, verifiedTarget: RecorderWindowTarget? = nil, trigger: String? = nil, clickPoint: CGPoint? = nil) {
        settleWork?.cancel()
        guard let frame = pending else { return }
        pending = nil
        pendingFirstReceivedAt = nil

        let preCheck: Bool
        if let vt = verifiedTarget {
            preCheck = (frame.target == vt) && !isSecureInputCached()
        } else {
            let live = stateLock.withLock { (target: currentTargetLocked(), wid: frontWindowID) }
            preCheck = live.target.map { Self.isSameLiveWindow(frame.target, $0, windowID: streamWindowID, liveWindowID: live.wid) } == true &&
                !isSecureInputCached()
        }
        guard preCheck else { return }
        let clickFrame = streamWindowFrame ?? frame.target.frame
        let safeClick: CGPoint? = clickPoint.flatMap { pt in
            Self.isSafeClickPoint(pt, in: clickFrame, secureRects: frame.secureRects) ? pt : nil
        }
        let isClick = (trigger == "click") && safeClick != nil
        let isFinal = (trigger == "final")
        if let last = kept.last {
            if !isClick && abs(frame.time.timeIntervalSince(last.time)) < 0.05 { return }
            let windowChanged = frame.windowKey != last.windowKey
            let diff = signatureDiff(frame.signature, last.signature)
            let accepted = windowChanged || isClick || diff > 0.03 ||
                ((force || hadInputSinceLastKeep || isFinal) && diff > 0.0005) ||
                (isFinal && hadInputSinceLastKeep)
            if !accepted {
                // Still retain the redacted image for static-window screenshot or click requests if still on the same target.
                let live = stateLock.withLock { (target: currentTargetLocked(), wid: frontWindowID) }
                if verifiedTarget == nil,
                   let liveTarget = live.target,
                   Self.isSameLiveWindow(frame.target, liveTarget, windowID: streamWindowID, liveWindowID: live.wid),
                   let cgImage = renderRedactedCGImage(frame) {
                    latestRedacted = (
                        image: cgImage,
                        app: frame.app,
                        bundleId: frame.bundleId,
                        window: frame.window,
                        target: liveTarget,
                        secureRects: frame.secureRects,
                        secureCoverage: frame.secureCoverage,
                        cropOrigin: frame.cropOrigin,
                        pixelScale: frame.pixelScale
                    )
                }
                return
            }
        }

        guard let cgImage = renderRedactedCGImage(frame) else { return }
        let midLive = stateLock.withLock { (target: currentTargetLocked(), wid: frontWindowID) }
        if verifiedTarget == nil,
           let liveTarget = midLive.target,
           Self.isSameLiveWindow(frame.target, liveTarget, windowID: streamWindowID, liveWindowID: midLive.wid),
           !isSecureInputCached() {
            latestRedacted = (
                image: cgImage,
                app: frame.app,
                bundleId: frame.bundleId,
                window: frame.window,
                target: liveTarget,
                secureRects: frame.secureRects,
                secureCoverage: frame.secureCoverage,
                cropOrigin: frame.cropOrigin,
                pixelScale: frame.pixelScale
            )
        }
        let ocrText = recognizeText(cgImage: cgImage)
        let lines = Set(ocrText.split(separator: "\n").map { String($0).trimmingCharacters(in: .whitespaces).lowercased() }.filter { $0.count >= 2 })

        let postCheck: Bool
        if verifiedTarget != nil {
            postCheck = !isSecureInputCached()
        } else {
            let postLive = stateLock.withLock { (target: currentTargetLocked(), wid: frontWindowID) }
            postCheck = postLive.target.map { Self.isSameLiveWindow(frame.target, $0, windowID: streamWindowID, liveWindowID: postLive.wid) } == true &&
                !isSecureInputCached()
        }
        guard postCheck else { return }
        let resolvedTrigger: String
        if let trigger {
            resolvedTrigger = trigger
        } else if kept.isEmpty {
            resolvedTrigger = "initial"
        } else if kept.last?.windowKey != frame.windowKey {
            resolvedTrigger = "window-switch"
        } else {
            resolvedTrigger = "change"
        }

        let keyframeImage: CGImage
        let normalizedClick: CGPoint?
        if let pt = safeClick {
            keyframeImage = Self.renderAnnotatedKeyframe(
                base: cgImage,
                secureRects: frame.secureRects,
                cropOrigin: frame.cropOrigin,
                pixelScale: frame.pixelScale,
                clickPoint: pt
            ) ?? cgImage
            let nx = min(1.0, max(0.0, Double((pt.x - clickFrame.origin.x) / max(1, clickFrame.width))))
            let ny = min(1.0, max(0.0, Double((pt.y - clickFrame.origin.y) / max(1, clickFrame.height))))
            normalizedClick = CGPoint(x: nx, y: ny)
        } else {
            keyframeImage = cgImage
            normalizedClick = nil
        }
        let jpegData = encodeJPEG(cgImage: keyframeImage, maxSide: 1024, quality: 0.65)

        let entry = StoredScreen(
            time: frame.time,
            app: frame.app,
            bundleId: frame.bundleId,
            window: frame.window,
            windowKey: frame.windowKey,
            text: ocrText,
            lineSet: lines,
            signature: frame.signature,
            jpegData: jpegData,
            trigger: resolvedTrigger,
            clickPoint: normalizedClick
        )

        stateLock.withLock {
            latestTextByApp[frame.app] = (bundleId: frame.bundleId, text: String(ocrText.prefix(2000)))
        }

        appendOrMergeStoredScreen(entry, diff: kept.last.map { signatureDiff(frame.signature, $0.signature) })
        sessionSkipReason = nil
        hadInputSinceLastKeep = false
        trim()
    }

    enum MergeAction: Equatable {
        case append
        case replaceLast
        case drop
    }

    static func mergeAction(
        lastWindowKey: String,
        lastTrigger: String,
        lastLineSet: Set<String>,
        lastClickPoint: CGPoint?,
        nextWindowKey: String,
        nextTrigger: String,
        nextLineSet: Set<String>,
        nextClickPoint: CGPoint?,
        diff: Double?
    ) -> MergeAction {
        guard lastWindowKey == nextWindowKey else { return .append }
        let linesIdentical = (lastLineSet == nextLineSet)
        let maxCount = max(lastLineSet.count, nextLineSet.count)
        let highLineOverlap = maxCount > 0 && Double(lastLineSet.intersection(nextLineSet).count) / Double(maxCount) > 0.95
        let sameStaticVisual = (diff ?? 0.0) <= 0.03

        if lastTrigger == "click" && nextTrigger == "click" {
            if !linesIdentical { return .append }
            if let a = lastClickPoint, let b = nextClickPoint,
               abs(a.x - b.x) <= 0.025, abs(a.y - b.y) <= 0.025 {
                return .replaceLast
            }
            return .append
        }
        if lastTrigger == "click" && nextTrigger != "click" {
            if !linesIdentical || !sameStaticVisual {
                return .append
            }
            return .drop
        }
        if linesIdentical {
            if highLineOverlap || (nextTrigger == "click" && sameStaticVisual) {
                return .replaceLast
            }
            return .append
        }
        // Preserve distinct before/after text on small edits (e.g. changing 1–2 Excel cells in a dense sheet).
        if lastTrigger == "initial" || nextTrigger == "final" || nextTrigger == "click" {
            return .append
        }
        if highLineOverlap {
            return .replaceLast
        }
        return .append
    }

    private func appendOrMergeStoredScreen(_ entry: StoredScreen, diff: Double? = nil) {
        guard let last = kept.last else {
            kept.append(entry)
            return
        }
        switch Self.mergeAction(
            lastWindowKey: last.windowKey,
            lastTrigger: last.trigger,
            lastLineSet: last.lineSet,
            lastClickPoint: last.clickPoint,
            nextWindowKey: entry.windowKey,
            nextTrigger: entry.trigger,
            nextLineSet: entry.lineSet,
            nextClickPoint: entry.clickPoint,
            diff: diff
        ) {
        case .append:
            kept.append(entry)
        case .replaceLast:
            kept[kept.count - 1] = entry
        case .drop:
            break
        }
    }

    private func trim() {
        let cutoff = Date().addingTimeInterval(-maxAgeSeconds)
        kept.removeAll { $0.time < cutoff }
        let limit = stateLock.withLock { maxScreens }
        while kept.count > limit {
            // Smart eviction: if any (app, window) pair holds > 2 slots, evict the 2nd occurrence
            // of the most crowded window (preserving initial entry + latest state) so noisy typing
            // never evicts the sole view of a source window.
            var counts: [String: [Int]] = [:]
            for (i, s) in kept.enumerated() {
                counts[s.windowKey, default: []].append(i)
            }
            if let crowded = counts.values.filter({ $0.count > 2 }).max(by: { $0.count < $1.count }) {
                let evictIdx = crowded.dropFirst().dropLast().first(where: { kept[$0].trigger != "click" }) ?? crowded[1]
                kept.remove(at: evictIdx)
            } else {
                kept.removeFirst()
            }
        }
        updateBufferedCount()
    }

    private func thumbnailSignature(_ image: CIImage) -> [UInt8]? {
        let w = 48, h = 30
        let sx = CGFloat(w) / max(1, image.extent.width)
        let sy = CGFloat(h) / max(1, image.extent.height)
        let translated = image.transformed(by: CGAffineTransform(translationX: -image.extent.origin.x, y: -image.extent.origin.y))
        let scaled = translated.transformed(by: CGAffineTransform(scaleX: sx, y: sy))
        var pixels = [UInt8](repeating: 0, count: w * h)
        let cs = CGColorSpaceCreateDeviceGray()
        ciContext.render(scaled, toBitmap: &pixels, rowBytes: w, bounds: CGRect(x: 0, y: 0, width: w, height: h), format: .L8, colorSpace: cs)
        return pixels
    }

    private func signatureDiff(_ a: [UInt8], _ b: [UInt8]) -> Double {
        guard a.count == b.count, !a.isEmpty else { return 1.0 }
        var changed = 0
        for i in 0..<a.count {
            if abs(Int(a[i]) - Int(b[i])) > 10 { changed += 1 }
        }
        return Double(changed) / Double(a.count)
    }

    /** Returns true only when `point` falls inside `windowFrame` and outside all `secureRects` (plus safety margin). */
    static func isSafeClickPoint(_ point: CGPoint, in windowFrame: CGRect, secureRects: [CGRect], margin: CGFloat = 16) -> Bool {
        guard windowFrame.width > 0, windowFrame.height > 0,
              point.x.isFinite, point.y.isFinite,
              windowFrame.contains(point) else {
            return false
        }
        for sr in secureRects {
            if sr.insetBy(dx: -margin, dy: -margin).contains(point) {
                return false
            }
        }
        return true
    }

    /** Selects up to `maxCount` chronological keyframe indices, prioritizing start, end, distinct windows, and clicks. */
    static func selectKeyframeIndices(triggers: [String], windowKeys: [String], hasImage: [Bool], maxCount: Int = 6) -> Set<Int> {
        let valid = triggers.indices.filter { $0 < windowKeys.count && $0 < hasImage.count && hasImage[$0] }
        guard !valid.isEmpty, maxCount > 0 else { return [] }
        if valid.count <= maxCount { return Set(valid) }

        var selected = Set<Int>()
        if let first = valid.first { selected.insert(first) }
        if let last = valid.last { selected.insert(last) }

        var seenWindows = Set<String>()
        for idx in valid {
            if selected.count >= maxCount { break }
            if seenWindows.insert(windowKeys[idx]).inserted {
                selected.insert(idx)
            }
        }

        let clicks = valid.filter { triggers[$0] == "click" && !selected.contains($0) }
        let clickSlots = maxCount - selected.count
        if clickSlots > 0 && !clicks.isEmpty {
            if clicks.count <= clickSlots {
                selected.formUnion(clicks)
            } else if clickSlots == 1 {
                selected.insert(clicks.last!)
            } else {
                for k in 0..<clickSlots {
                    let pos = Int((Double(k) * Double(clicks.count - 1) / Double(clickSlots - 1)).rounded())
                    selected.insert(clicks[pos])
                }
            }
        }

        let remainingPool = valid.filter { !selected.contains($0) }
        let restSlots = maxCount - selected.count
        if restSlots > 0 && !remainingPool.isEmpty {
            if remainingPool.count <= restSlots {
                selected.formUnion(remainingPool)
            } else if restSlots == 1 {
                selected.insert(remainingPool.last!)
            } else {
                for k in 0..<restSlots {
                    let pos = Int((Double(k) * Double(remainingPool.count - 1) / Double(restSlots - 1)).rounded())
                    selected.insert(remainingPool[pos])
                }
            }
        }
        return selected
    }

    private static func paintSecureMasks(
        in ctx: CGContext,
        height: Int,
        secureRects: [CGRect],
        cropOrigin: CGPoint,
        pixelScale: CGFloat
    ) {
        paintSecureMasks(in: ctx, height: height, secureRects: secureRects, cropOrigin: cropOrigin, pixelScaleX: pixelScale, pixelScaleY: pixelScale)
    }

    private static func paintSecureMasks(
        in ctx: CGContext,
        height: Int,
        secureRects: [CGRect],
        cropOrigin: CGPoint,
        pixelScaleX: CGFloat,
        pixelScaleY: CGFloat
    ) {
        guard !secureRects.isEmpty else { return }
        ctx.setFillColor(CGColor(gray: 0, alpha: 1))
        for sr in secureRects {
            let rx = (sr.origin.x - cropOrigin.x) * pixelScaleX
            let topY = (sr.origin.y - cropOrigin.y) * pixelScaleY
            let rw = sr.size.width * pixelScaleX
            let rh = sr.size.height * pixelScaleY
            let cgRect = CGRect(x: rx - 2, y: CGFloat(height) - topY - rh - 2, width: rw + 4, height: rh + 4)
            ctx.fill(cgRect)
        }
    }

    /** Renders an annotated keyframe (optional non-secure click ring) and always paints opaque black over `secureRects` last. */
    static func renderAnnotatedKeyframe(
        base: CGImage,
        secureRects: [CGRect],
        cropOrigin: CGPoint,
        pixelScale: CGFloat,
        clickPoint: CGPoint?
    ) -> CGImage? {
        let w = base.width
        let h = base.height
        guard w > 0, h > 0, pixelScale > 0 else { return nil }
        guard let ctx = CGContext(
            data: nil,
            width: w,
            height: h,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return nil
        }
        ctx.draw(base, in: CGRect(x: 0, y: 0, width: w, height: h))

        let logicalFrame = CGRect(
            x: cropOrigin.x,
            y: cropOrigin.y,
            width: CGFloat(w) / pixelScale,
            height: CGFloat(h) / pixelScale
        )
        if let pt = clickPoint, isSafeClickPoint(pt, in: logicalFrame, secureRects: secureRects) {
            let px = (pt.x - cropOrigin.x) * pixelScale
            let py = CGFloat(h) - (pt.y - cropOrigin.y) * pixelScale
            let ringScale = max(1.0, pixelScale)
            let radius = 15.0 * ringScale
            let ringRect = CGRect(x: px - radius, y: py - radius, width: radius * 2, height: radius * 2)

            ctx.saveGState()
            ctx.setFillColor(CGColor(red: 0.95, green: 0.26, blue: 0.16, alpha: 0.16))
            ctx.fillEllipse(in: ringRect)

            ctx.setStrokeColor(CGColor(red: 1, green: 1, blue: 1, alpha: 0.92))
            ctx.setLineWidth(3.5 * ringScale)
            ctx.strokeEllipse(in: ringRect)

            ctx.setStrokeColor(CGColor(red: 0.95, green: 0.26, blue: 0.16, alpha: 0.95))
            ctx.setLineWidth(2.5 * ringScale)
            ctx.strokeEllipse(in: ringRect)

            let dotOuter = 4.5 * ringScale
            ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 0.95))
            ctx.fillEllipse(in: CGRect(x: px - dotOuter, y: py - dotOuter, width: dotOuter * 2, height: dotOuter * 2))

            let dotInner = 3.5 * ringScale
            ctx.setFillColor(CGColor(red: 0.95, green: 0.26, blue: 0.16, alpha: 1.0))
            ctx.fillEllipse(in: CGRect(x: px - dotInner, y: py - dotInner, width: dotInner * 2, height: dotInner * 2))
            ctx.restoreGState()
        }

        // Always re-mask secure password rectangles AFTER drawing any indicator.
        paintSecureMasks(in: ctx, height: h, secureRects: secureRects, cropOrigin: cropOrigin, pixelScale: pixelScale)
        return ctx.makeImage()
    }

    private func renderRedactedCGImage(_ frame: PendingFrame) -> CGImage? {
        guard frame.secureCoverage == .complete else { return nil }
        guard let base = frame.image.cgImage
            ?? ciContext.createCGImage(frame.image, from: frame.image.extent)
            ?? softwareCIContext.createCGImage(frame.image, from: frame.image.extent) else {
            return nil
        }
        return redactCGImage(base, secureRects: frame.secureRects, coverage: frame.secureCoverage, cropOrigin: frame.cropOrigin, pixelScale: frame.pixelScale)
    }

    private func redactCGImage(
        _ base: CGImage,
        secureRects: [CGRect],
        coverage: AXHelper.SecureFieldScanResult.Coverage = .complete,
        cropOrigin: CGPoint,
        pixelScale: CGFloat
    ) -> CGImage? {
        redactCGImage(base, secureRects: secureRects, coverage: coverage, cropOrigin: cropOrigin, pixelScaleX: pixelScale, pixelScaleY: pixelScale)
    }

    private func redactCGImage(
        _ base: CGImage,
        secureRects: [CGRect],
        coverage: AXHelper.SecureFieldScanResult.Coverage = .complete,
        cropOrigin: CGPoint,
        pixelScaleX: CGFloat,
        pixelScaleY: CGFloat
    ) -> CGImage? {
        guard coverage == .complete else { return nil }
        if secureRects.isEmpty { return base }

        let w = base.width
        let h = base.height
        guard let ctx = CGContext(
            data: nil,
            width: w,
            height: h,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return nil
        }
        ctx.draw(base, in: CGRect(x: 0, y: 0, width: w, height: h))
        Self.paintSecureMasks(in: ctx, height: h, secureRects: secureRects, cropOrigin: cropOrigin, pixelScaleX: pixelScaleX, pixelScaleY: pixelScaleY)
        return ctx.makeImage()
    }

    private static func jpegPixelDimensions(_ data: Data) -> (width: Int, height: Int)? {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
              let w = props[kCGImagePropertyPixelWidth] as? Int,
              let h = props[kCGImagePropertyPixelHeight] as? Int,
              w > 0, h > 0 else {
            return nil
        }
        return (width: w, height: h)
    }

    private func recognizeText(cgImage: CGImage) -> String {
        guard enableLiveCapture else { return "" }
        let req = VNRecognizeTextRequest()
        req.recognitionLevel = .accurate
        req.usesLanguageCorrection = false
        let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
        try? handler.perform([req])
        guard let observations = req.results else { return "" }

        struct Piece {
            let text: String
            let x: CGFloat
            let y: CGFloat
            let height: CGFloat
        }

        var pieces: [Piece] = []
        for obs in observations {
            guard let top = obs.topCandidates(1).first, top.confidence > 0.3 else { continue }
            let box = obs.boundingBox
            pieces.append(Piece(text: top.string, x: box.minX, y: 1.0 - box.maxY, height: box.height))
        }
        pieces.sort { a, b in
            if abs(a.y - b.y) < max(0.006, min(a.height, b.height) * 0.6) { return a.x < b.x }
            return a.y < b.y
        }

        var rows: [[Piece]] = []
        for p in pieces {
            if let lastRow = rows.last, let first = lastRow.first, abs(p.y - first.y) < max(0.006, first.height * 0.6) {
                rows[rows.count - 1].append(p)
            } else {
                rows.append([p])
            }
        }

        let lines = rows.map { row in
            row.sorted { $0.x < $1.x }.map(\.text).joined(separator: "   ")
        }
        let joined = String(lines.joined(separator: "\n").prefix(12_000))
        return NativeGuardrails.scrubCardNumbers(joined)
    }

    private func encodeRedactedJPEG(from frame: PendingFrame, maxSide: Int, quality: Double) -> Data? {
        guard let cg = renderRedactedCGImage(frame) else { return nil }
        return encodeJPEG(cgImage: cg, maxSide: maxSide, quality: quality)
    }

    private func encodeJPEG(cgImage: CGImage, maxSide: Int, quality: Double, maxBytes: Int? = nil) -> Data? {
        func encodeOnce(side: Int, q: Double) -> Data? {
            let data = NSMutableData()
            guard let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
            let opts: [CFString: Any] = [
                kCGImageDestinationLossyCompressionQuality: q,
                kCGImageDestinationImageMaxPixelSize: side,
            ]
            CGImageDestinationAddImage(dest, cgImage, opts as CFDictionary)
            guard CGImageDestinationFinalize(dest) else { return nil }
            return data as Data
        }
        guard var encoded = encodeOnce(side: maxSide, q: quality) else { return nil }
        guard let limit = maxBytes, encoded.count > limit else { return encoded }
        for (side, q) in [(maxSide, 0.65), (maxSide, 0.50), (min(maxSide, 960), 0.45)] {
            if let smaller = encodeOnce(side: side, q: q) {
                encoded = smaller
                if encoded.count <= limit { break }
            }
        }
        return encoded
    }
}

extension ContextRecorder.CandidateWindow {
    init(_ window: SCWindow) {
        self.init(
            windowID: window.windowID,
            bundleId: window.owningApplication?.bundleIdentifier ?? "",
            pid: window.owningApplication?.processID ?? 0,
            title: window.title ?? "",
            frame: window.frame,
            layer: window.windowLayer
        )
    }
}
