// Non-activating, click-through, screenshot- and Accessibility-invisible macOS status pill
// shown while Computer Use operates the desktop or a Live Desktop session is open.
// The Live indicator stays legible even when the pointer is near it.
import AppKit
import Foundation

@MainActor
private final class NonActivatingCuePanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

enum CueStyle {
    case computerUse
    case observation
    case liveDesktop
}

@MainActor
private final class ComputerUseCueView: NSView {
    var style: CueStyle = .computerUse
    var statusText: String = "Operating"
    var escKeyText: String = "Esc"
    var escSuffixText: String = "to stop"
    var pulsePhase: Double = 0

    override var isFlipped: Bool { true }
    override func isAccessibilityElement() -> Bool { false }

    static let pillHeight: CGFloat = 28
    private static let statusFont = NSFont.systemFont(ofSize: 12, weight: .medium)
    private static let keyFont = NSFont.systemFont(ofSize: 10.5, weight: .semibold)
    private static let hintFont = NSFont.systemFont(ofSize: 11, weight: .regular)

    private var maxStatusWidth: CGFloat {
        style == .computerUse ? 210 : 360
    }

    private static let maxKeyWidth: CGFloat = 110
    private static let maxSuffixWidth: CGFloat = 140

    func preferredSize() -> CGSize {
        let statusAttrs: [NSAttributedString.Key: Any] = [.font: Self.statusFont]
        let keyAttrs: [NSAttributedString.Key: Any] = [.font: Self.keyFont]
        let hintAttrs: [NSAttributedString.Key: Any] = [.font: Self.hintFont]

        let rawStatusW = ceil((statusText as NSString).size(withAttributes: statusAttrs).width)
        let statusW = min(maxStatusWidth, max(84, rawStatusW))
        let keyW = min(Self.maxKeyWidth, ceil((escKeyText as NSString).size(withAttributes: keyAttrs).width) + 12)
        let suffixW = escSuffixText.isEmpty ? 0 : min(Self.maxSuffixWidth, ceil((escSuffixText as NSString).size(withAttributes: hintAttrs).width) + 5)

        // [padL 12][dot 12][gap 7][status][gap 10][div 1][gap 10][keycap][suffix][padR 12]
        let totalW = 12 + 12 + 7 + statusW + 10 + 1 + 10 + keyW + suffixW + 12
        return CGSize(width: ceil(totalW), height: Self.pillHeight)
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let rect = bounds.insetBy(dx: 0.5, dy: 0.5)
        let radius = rect.height / 2

        // Dark frosted capsule background with crisp subtle rim
        let capsule = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)
        NSColor(calibratedRed: 0.07, green: 0.08, blue: 0.10, alpha: style == .observation ? 0.86 : 0.90).setFill()
        capsule.fill()
        NSColor.white.withAlphaComponent(0.16).setStroke()
        capsule.lineWidth = 1.0
        capsule.stroke()

        let accent: NSColor
        switch style {
        case .liveDesktop: accent = .systemRed
        case .observation: accent = NSColor(calibratedRed: 0.220, green: 0.780, blue: 0.560, alpha: 1.0)
        case .computerUse: accent = NSColor(calibratedRed: 0.259, green: 0.600, blue: 1.0, alpha: 1.0)
        }
        let pulse = CGFloat(0.5 + 0.5 * sin(pulsePhase))
        let midY = bounds.midY

        // 1. Pulsing activity dot
        let dotCenterX: CGFloat = 18
        let haloRadius: CGFloat = 4.2 + pulse * 2.6
        let haloRect = CGRect(
            x: dotCenterX - haloRadius,
            y: midY - haloRadius,
            width: haloRadius * 2,
            height: haloRadius * 2
        )
        accent.withAlphaComponent(0.18 + pulse * 0.24).setFill()
        NSBezierPath(ovalIn: haloRect).fill()

        let coreRadius: CGFloat = 3.4
        let coreRect = CGRect(
            x: dotCenterX - coreRadius,
            y: midY - coreRadius,
            width: coreRadius * 2,
            height: coreRadius * 2
        )
        accent.setFill()
        NSBezierPath(ovalIn: coreRect).fill()

        // 2. Concise live status text
        let para = NSMutableParagraphStyle()
        para.lineBreakMode = .byTruncatingTail
        let statusAttrs: [NSAttributedString.Key: Any] = [
            .font: Self.statusFont,
            .foregroundColor: NSColor.white.withAlphaComponent(0.95),
            .paragraphStyle: para,
        ]
        let keyAttrs: [NSAttributedString.Key: Any] = [
            .font: Self.keyFont,
            .foregroundColor: NSColor.white.withAlphaComponent(0.95),
            .paragraphStyle: para,
        ]
        let hintAttrs: [NSAttributedString.Key: Any] = [
            .font: Self.hintFont,
            .foregroundColor: NSColor.white.withAlphaComponent(0.72),
            .paragraphStyle: para,
        ]

        let keyTextSize = (escKeyText as NSString).size(withAttributes: keyAttrs)
        let keyCapW = min(Self.maxKeyWidth, ceil(keyTextSize.width) + 12)
        let keyCapH: CGFloat = 17
        let suffixSize = escSuffixText.isEmpty ? .zero : (escSuffixText as NSString).size(withAttributes: hintAttrs)
        let suffixDrawW = escSuffixText.isEmpty ? 0 : min(Self.maxSuffixWidth - 5, ceil(suffixSize.width))
        let suffixBlockW = escSuffixText.isEmpty ? 0 : suffixDrawW + 5

        let rightEdge = bounds.width - 12
        let suffixX = rightEdge - suffixDrawW
        let keyCapX = rightEdge - suffixBlockW - keyCapW
        let dividerX = keyCapX - 10.5

        let statusX: CGFloat = 31
        let statusMaxW = max(40, dividerX - 10 - statusX)
        let statusH = ceil((statusText as NSString).size(withAttributes: statusAttrs).height)
        let statusRect = CGRect(x: statusX, y: floor(midY - statusH / 2), width: statusMaxW, height: statusH + 1)
        (statusText as NSString).draw(in: statusRect, withAttributes: statusAttrs)

        // 3. Hairline divider
        NSColor.white.withAlphaComponent(0.18).setFill()
        NSBezierPath(rect: CGRect(x: dividerX, y: floor(midY - 6.5), width: 1, height: 13)).fill()

        // 4. Esc keycap badge + short stop hint
        let keyCapRect = CGRect(x: keyCapX, y: floor(midY - keyCapH / 2), width: keyCapW, height: keyCapH)
        let keyCapPath = NSBezierPath(roundedRect: keyCapRect, xRadius: 4.5, yRadius: 4.5)
        NSColor.white.withAlphaComponent(0.14).setFill()
        keyCapPath.fill()
        NSColor.white.withAlphaComponent(0.28).setStroke()
        keyCapPath.lineWidth = 0.75
        keyCapPath.stroke()

        let keyInnerW = max(12, keyCapW - 10)
        let keyTextDrawW = min(keyInnerW, ceil(keyTextSize.width))
        let keyDrawRect = CGRect(
            x: keyCapRect.minX + floor((keyCapW - keyTextDrawW) / 2),
            y: keyCapRect.minY + floor((keyCapH - keyTextSize.height) / 2) - 0.5,
            width: keyTextDrawW,
            height: ceil(keyTextSize.height) + 1
        )
        (escKeyText as NSString).draw(in: keyDrawRect, withAttributes: keyAttrs)

        if !escSuffixText.isEmpty {
            let suffixDrawRect = CGRect(
                x: suffixX,
                y: floor(midY - suffixSize.height / 2) - 0.5,
                width: suffixDrawW,
                height: ceil(suffixSize.height) + 1
            )
            (escSuffixText as NSString).draw(in: suffixDrawRect, withAttributes: hintAttrs)
        }
    }
}

@MainActor
final class ComputerUseOverlay {
    private var entries: [(screen: NSScreen, panel: NonActivatingCuePanel, view: ComputerUseCueView)] = []
    private var screenObserver: Any?
    private var animTimer: Timer?
    var brandName: String = "Assistant"
    private var visible = false
    private var style: CueStyle = .computerUse
    private var statusText = "Operating"
    private var escKeyText = "Esc"
    private var escSuffixText = "to stop"
    private var pulsePhase: Double = 0

    var liveDesktopVisible: Bool {
        visible && style == .liveDesktop && !entries.isEmpty && entries.count == NSScreen.screens.count
            && entries.allSatisfy { $0.panel.isVisible && $0.panel.frame.intersects($0.screen.frame) }
    }

    var liveDesktopLost: Bool { visible && style == .liveDesktop && !liveDesktopVisible }

    init() {
        screenObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.visible else { return }
                self.rebuildAndLayout()
            }
        }
    }

    func update(active: Bool, label: String?, escHint: String?, style: CueStyle = .computerUse, keyText: String? = nil) {
        if !active {
            hide()
            return
        }

        self.style = style
        let cleaned = NativeGuardrails.sanitizeCompletion(label ?? "", maxChars: 60).trimmingCharacters(in: .whitespacesAndNewlines)
        if style == .observation {
            statusText = cleaned.isEmpty ? "Observing screen on this Mac" : cleaned
            let keyClean = NativeGuardrails.sanitizeCompletion(keyText ?? "", maxChars: 16).trimmingCharacters(in: .whitespacesAndNewlines)
            escKeyText = keyClean.isEmpty ? "Right ⌥" : keyClean
            let hintClean = NativeGuardrails.sanitizeCompletion(escHint ?? "", maxChars: 24).trimmingCharacters(in: .whitespacesAndNewlines)
            escSuffixText = hintClean.isEmpty ? "to review" : hintClean
        } else {
            statusText = cleaned.isEmpty ? "\(brandName) · Operating" : cleaned

            let rawHint = NativeGuardrails.sanitizeCompletion(escHint ?? "Esc to stop", maxChars: 28).trimmingCharacters(in: .whitespacesAndNewlines)
            if rawHint.lowercased().hasPrefix("esc ") {
                escKeyText = "Esc"
                escSuffixText = String(rawHint.dropFirst(4)).trimmingCharacters(in: .whitespacesAndNewlines)
            } else if rawHint.isEmpty {
                escKeyText = "Esc"
                escSuffixText = "to stop"
            } else {
                escKeyText = "Esc"
                escSuffixText = String(rawHint.prefix(24))
            }
        }

        let wasVisible = visible
        visible = true
        if !wasVisible || entries.count != NSScreen.screens.count {
            rebuildAndLayout()
        } else {
            layoutEntries()
        }
        startAnimationTimerIfNeeded()
    }

    func hide() {
        visible = false
        animTimer?.invalidate()
        animTimer = nil
        for entry in entries {
            entry.panel.orderOut(nil)
        }
        entries.removeAll()
    }

    func reassertFront() {
        guard visible else { return }
        if entries.count != NSScreen.screens.count {
            rebuildAndLayout()
            return
        }
        for entry in entries {
            entry.panel.orderFrontRegardless()
        }
    }

    private func rebuildAndLayout() {
        for entry in entries { entry.panel.orderOut(nil) }
        entries.removeAll()
        guard visible else { return }

        for screen in NSScreen.screens {
            let view = ComputerUseCueView(frame: CGRect(x: 0, y: 0, width: 240, height: ComputerUseCueView.pillHeight))
            view.setAccessibilityElement(false)
            let panel = NonActivatingCuePanel(
                contentRect: CGRect(x: 0, y: 0, width: 240, height: ComputerUseCueView.pillHeight),
                styleMask: [.borderless, .nonactivatingPanel],
                backing: .buffered,
                defer: false
            )
            panel.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.overlayWindow)))
            panel.isOpaque = false
            panel.backgroundColor = .clear
            panel.hasShadow = true
            panel.ignoresMouseEvents = true
            panel.hidesOnDeactivate = false
            panel.isExcludedFromWindowsMenu = true
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
            panel.sharingType = .none
            panel.setAccessibilityElement(false)
            panel.contentView = view
            entries.append((screen, panel, view))
        }
        layoutEntries()
    }

    private func layoutEntries() {
        for entry in entries {
            entry.view.style = style
            entry.view.statusText = statusText
            entry.view.escKeyText = escKeyText
            entry.view.escSuffixText = escSuffixText
            entry.view.pulsePhase = pulsePhase
            let size = entry.view.preferredSize()
            let vis = entry.screen.visibleFrame
            let clampedW = min(size.width, max(160, vis.width - 32))
            let x = floor(vis.midX - clampedW / 2)
            let yOffset: CGFloat = style == .observation ? 52 : 8
            let y = floor(vis.maxY - size.height - yOffset)
            let frame = CGRect(x: x, y: y, width: clampedW, height: size.height)
            entry.panel.setFrame(frame, display: false)
            if style == .liveDesktop { entry.panel.alphaValue = 0.96 }
            entry.view.frame = CGRect(origin: .zero, size: frame.size)
            entry.view.needsDisplay = true
            entry.panel.orderFrontRegardless()
        }
    }

    private func startAnimationTimerIfNeeded() {
        guard animTimer == nil else { return }
        animTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 15.0, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.tick() }
        }
    }

    private func tick() {
        guard visible else {
            animTimer?.invalidate()
            animTimer = nil
            return
        }
        pulsePhase += 0.22
        let mouse = NSEvent.mouseLocation
        for entry in entries {
            entry.view.pulsePhase = pulsePhase
            entry.view.needsDisplay = true
            // Automatically dim out of the way if the user moves their real pointer near the pill.
            let near = entry.panel.frame.insetBy(dx: -20, dy: -16).contains(mouse)
            let targetAlpha: CGFloat = near && style != .liveDesktop ? 0.16 : 0.96
            let current = entry.panel.alphaValue
            if abs(current - targetAlpha) > 0.02 {
                entry.panel.alphaValue = current + (targetAlpha - current) * 0.35
            } else if current != targetAlpha {
                entry.panel.alphaValue = targetAlpha
            }
        }
    }
}
