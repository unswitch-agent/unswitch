// Click-through, screenshot-invisible multi-display NSPanel overlay for inline ghost text (Section 9.1).
// Never steals focus, never intercepts mouse clicks, and is invisible to ScreenCaptureKit/screenshots.
import AppKit
import Foundation

struct GhostPlacement {
    let text: String
    let caretTopLeft: CGRect
    let belowField: Bool
}

@MainActor
private final class GhostView: NSView {
    var placement: GhostPlacement?
    var screenOriginTopLeft: CGPoint = .zero

    override var isFlipped: Bool { true }

    func canDisplayWithoutClipping(_ p: GhostPlacement) -> Bool {
        guard !p.text.isEmpty else { return false }
        let localRect = CGRect(
            x: p.caretTopLeft.origin.x - screenOriginTopLeft.x,
            y: p.caretTopLeft.origin.y - screenOriginTopLeft.y,
            width: p.caretTopLeft.size.width,
            height: p.caretTopLeft.size.height
        )
        if p.belowField {
            let font = NSFont.systemFont(ofSize: 13, weight: .regular)
            let hintFont = NSFont.systemFont(ofSize: 9.5, weight: .semibold)
            let display = "… \(p.text)"
            let textW = (display as NSString).size(withAttributes: [.font: font]).width
            let hintW = ("⌥→" as NSString).size(withAttributes: [.font: hintFont]).width
            let padX: CGFloat = 9
            let maxPillW = max(120, min(460, bounds.width - 16))
            let maxTextW = max(20, maxPillW - padX * 2 - hintW - 8)
            return textW <= maxTextW
        }
        let fontSize = min(28, max(10, localRect.height * 0.78))
        let font = NSFont.systemFont(ofSize: fontSize, weight: .regular)
        let textW = (p.text as NSString).size(withAttributes: [.font: font]).width
        let x = localRect.maxX + 1
        let maxW = max(40, bounds.width - x - 28)
        return textW <= maxW
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard let p = placement, !p.text.isEmpty else { return }

        let localRect = CGRect(
            x: p.caretTopLeft.origin.x - screenOriginTopLeft.x,
            y: p.caretTopLeft.origin.y - screenOriginTopLeft.y,
            width: p.caretTopLeft.size.width,
            height: p.caretTopLeft.size.height
        )

        if p.belowField {
            let font = NSFont.systemFont(ofSize: 13, weight: .regular)
            let hintFont = NSFont.systemFont(ofSize: 9.5, weight: .semibold)
            let para = NSMutableParagraphStyle()
            para.lineBreakMode = .byTruncatingTail
            let display = "… \(p.text)"
            let attrs: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: NSColor.labelColor.withAlphaComponent(0.78),
                .paragraphStyle: para,
            ]
            let hintAttrs: [NSAttributedString.Key: Any] = [.font: hintFont, .foregroundColor: NSColor.systemBlue]
            let textSize = (display as NSString).size(withAttributes: attrs)
            let hintSize = ("⌥→" as NSString).size(withAttributes: hintAttrs)
            let padX: CGFloat = 9
            let padY: CGFloat = 5
            let maxPillW = max(120, min(460, bounds.width - 16))
            let pillW = min(maxPillW, textSize.width + hintSize.width + padX * 2 + 8)
            let pillH = max(textSize.height, hintSize.height) + padY * 2
            let clampedX = min(max(8, localRect.minX), max(8, bounds.width - pillW - 8))
            let clampedY = min(max(8, localRect.minY), max(8, bounds.height - pillH - 8))
            let pillRect = CGRect(x: clampedX, y: clampedY, width: pillW, height: pillH)

            let path = NSBezierPath(roundedRect: pillRect, xRadius: 8, yRadius: 8)
            NSColor.windowBackgroundColor.withAlphaComponent(0.94).setFill()
            path.fill()
            NSColor.systemBlue.withAlphaComponent(0.75).setStroke()
            path.lineWidth = 1.25
            path.stroke()

            let drawRect = CGRect(x: pillRect.minX + padX, y: pillRect.minY + padY, width: max(20, pillW - padX * 2 - hintSize.width - 6), height: textSize.height)
            (display as NSString).draw(in: drawRect, withAttributes: attrs)
            ("⌥→" as NSString).draw(at: CGPoint(x: pillRect.maxX - padX - hintSize.width, y: pillRect.minY + (pillH - hintSize.height) / 2), withAttributes: hintAttrs)
        } else {
            let fontSize = min(28, max(10, localRect.height * 0.78))
            let font = NSFont.systemFont(ofSize: fontSize, weight: .regular)
            let hintFont = NSFont.systemFont(ofSize: 9, weight: .semibold)
            let para = NSMutableParagraphStyle()
            para.lineBreakMode = .byTruncatingTail
            let attrs: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: NSColor.secondaryLabelColor.withAlphaComponent(0.78),
                .paragraphStyle: para,
            ]
            let hintAttrs: [NSAttributedString.Key: Any] = [.font: hintFont, .foregroundColor: NSColor.systemBlue.withAlphaComponent(0.8)]

            let textSize = (p.text as NSString).size(withAttributes: attrs)
            let x = localRect.maxX + 1
            let y = localRect.minY + max(0, (localRect.height - textSize.height) / 2)
            let maxW = max(40, bounds.width - x - 36)
            (p.text as NSString).draw(in: CGRect(x: x, y: y, width: maxW, height: textSize.height + 2), withAttributes: attrs)
            let hintX = min(bounds.width - 28, x + min(textSize.width, maxW) + 5)
            ("⌥→" as NSString).draw(at: CGPoint(x: hintX, y: y + max(0, (textSize.height - 11) / 2)), withAttributes: hintAttrs)
        }
    }
}

@MainActor
final class GhostOverlay {
    private var panels: [(screen: NSScreen, panel: NSPanel, view: GhostView)] = []
    private var observer: Any?

    init() {
        rebuildPanels()
        observer = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.rebuildPanels() }
        }
    }

    private func rebuildPanels() {
        for entry in panels { entry.panel.orderOut(nil) }
        panels.removeAll()
        for screen in NSScreen.screens {
            let panel = NSPanel(
                contentRect: screen.frame,
                styleMask: [.borderless, .nonactivatingPanel],
                backing: .buffered,
                defer: false
            )
            panel.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.overlayWindow)))
            panel.isOpaque = false
            panel.backgroundColor = .clear
            panel.hasShadow = false
            panel.ignoresMouseEvents = true
            panel.hidesOnDeactivate = false
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
            panel.sharingType = .none

            let view = GhostView(frame: CGRect(origin: .zero, size: screen.frame.size))
            view.screenOriginTopLeft = ScreenGeometry.topLeftFrame(of: screen).origin
            panel.contentView = view
            panels.append((screen, panel, view))
        }
    }

    @discardableResult
    func show(_ placement: GhostPlacement) -> Bool {
        let mid = CGPoint(x: placement.caretTopLeft.midX, y: placement.caretTopLeft.midY)
        var target = panels.first(where: { ScreenGeometry.topLeftFrame(of: $0.screen).contains(mid) })
        if target == nil { target = panels.first }
        guard let target else {
            hide()
            return false
        }
        target.view.screenOriginTopLeft = ScreenGeometry.topLeftFrame(of: target.screen).origin
        guard target.view.canDisplayWithoutClipping(placement) else {
            hide()
            return false
        }
        for entry in panels {
            if entry.panel === target.panel {
                entry.view.placement = placement
                entry.view.needsDisplay = true
                entry.panel.orderFrontRegardless()
            } else {
                entry.view.placement = nil
                entry.panel.orderOut(nil)
            }
        }
        return true
    }

    func hide() {
        for entry in panels {
            if entry.view.placement != nil {
                entry.view.placement = nil
                entry.view.needsDisplay = true
            }
            entry.panel.orderOut(nil)
        }
    }
}
