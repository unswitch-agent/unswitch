// The native half of the next-clicks experiment (plugins/next-clicks): reads the names of the visible controls,
// says which one was clicked, and draws numbers on the ones that Unswitch expects next.
// It takes no screenshots and never reads what is typed in a field. Remove this file with the experiment.
import AppKit
import ApplicationServices
import Foundation

struct NextClickPick: Decodable {
    let index: Int
    let confirm: Bool
}

private struct NextClickControl: @unchecked Sendable {
    let element: AXUIElement
    let role: String
    let label: String
    let frame: CGRect
}

private struct NextClickScreen: @unchecked Sendable {
    let id: Int
    let pid: pid_t
    let app: String
    let bundleId: String
    let title: String
    let controls: [NextClickControl]
    let scanMs: Double

    func sameAs(_ other: NextClickScreen) -> Bool {
        pid == other.pid && title == other.title && controls.count == other.controls.count &&
            zip(controls, other.controls).allSatisfy { $0.role == $1.role && $0.label == $1.label && $0.frame == $1.frame }
    }
}

private enum NextClickReader {
    static let roles: Set<String> = [
        "AXButton", "AXLink", "AXMenuButton", "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXDisclosureTriangle",
        "AXTextField", "AXTextArea", "AXComboBox", "AXMenuBarItem", "AXMenuItem",
    ]
    static let fields: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox"]
    static let maxControls = 120
    private static let maxNodes = 4_000
    private static let budget: TimeInterval = 0.35
    private static let attrs: CFArray = [
        kAXRoleAttribute, kAXSubroleAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXTitleAttribute,
        kAXDescriptionAttribute, "AXPlaceholderValue", kAXEnabledAttribute, kAXChildrenAttribute, "AXVisibleChildren",
    ] as CFArray

    struct Node {
        var role = "", subrole = "", label = ""
        var frame: CGRect?
        var enabled = true
        var children: [AXUIElement] = []
    }

    static func read(_ element: AXUIElement) -> Node {
        var ref: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(element, attrs, [], &ref) == .success,
              let v = ref as? [AnyObject], v.count == 10 else { return Node() }
        var node = Node()
        node.role = v[0] as? String ?? ""
        node.subrole = v[1] as? String ?? ""
        if CFGetTypeID(v[2]) == AXValueGetTypeID(), CFGetTypeID(v[3]) == AXValueGetTypeID() {
            var point = CGPoint.zero, size = CGSize.zero
            if AXValueGetValue(v[2] as! AXValue, .cgPoint, &point), AXValueGetValue(v[3] as! AXValue, .cgSize, &size) {
                node.frame = CGRect(origin: point, size: size)
            }
        }
        node.label = [v[4], v[5], v[6]].lazy.compactMap { ($0 as? String).map(clean) }.first { !$0.isEmpty } ?? ""
        node.enabled = v[7] as? Bool ?? true
        node.children = (v[9] as? [AXUIElement]).flatMap { $0.isEmpty ? nil : $0 } ?? v[8] as? [AXUIElement] ?? []
        return node
    }

    static func clean(_ raw: String) -> String {
        let flat = raw.split(whereSeparator: { $0.isWhitespace || $0.isNewline }).joined(separator: " ")
        return String(PhraseMemory.scrubSensitive(String(flat.prefix(300))).prefix(60)).trimmingCharacters(in: .whitespaces)
    }

    /** A link or button without a name of its own is named by the text inside it. */
    static func innerText(_ node: Node) -> String {
        var queue = Array(node.children.prefix(6)), seen = 0
        while !queue.isEmpty, seen < 12 {
            let element = queue.removeFirst()
            seen += 1
            let child = read(element)
            if child.subrole == "AXSecureTextField" { return "" }
            if !child.label.isEmpty { return child.label }
            if child.role == "AXStaticText", let text = AXHelper.stringAttr(element, kAXValueAttribute) {
                let label = clean(text)
                if !label.isEmpty { return label }
            }
            queue.append(contentsOf: child.children.prefix(4))
        }
        return ""
    }

    /** Names of the controls inside the visible part of a window, in reading order of the accessibility tree. */
    static func controls(in window: AXUIElement) -> [NextClickControl] {
        guard let bounds = AXHelper.rectAttr(window) else { return [] }
        let deadline = Date().addingTimeInterval(budget)
        var found: [NextClickControl] = []
        var stack: [(AXUIElement, CGRect)] = [(window, bounds)]
        var seen = 0
        while let (element, clip) = stack.popLast(), seen < maxNodes, found.count < maxControls, Date() < deadline {
            seen += 1
            let node = read(element)
            if node.subrole == "AXSecureTextField" { continue }
            var inner = clip
            if let frame = node.frame, frame.width > 1, frame.height > 1 {
                let visible = frame.intersection(clip)
                if visible.isNull || visible.width < 3 || visible.height < 3 {
                    // Some containers report no useful size, but a control outside the window can't be clicked.
                    if roles.contains(node.role) || node.role == "AXScrollArea" || node.role == "AXWebArea" { continue }
                } else if node.role == "AXScrollArea" || node.role == "AXWebArea" {
                    inner = visible
                }
                if roles.contains(node.role), node.enabled, !visible.isNull {
                    let label = node.label.isEmpty && !fields.contains(node.role) ? innerText(node) : node.label
                    if !label.isEmpty {
                        found.append(NextClickControl(element: element, role: node.role, label: label, frame: frame))
                    }
                    if node.role != "AXTextArea" { continue }
                }
            }
            if fields.contains(node.role) { continue }
            for child in node.children.prefix(400).reversed() { stack.append((child, inner)) }
        }
        return found
    }

    static func focusedWindow(_ pid: pid_t) -> AXUIElement? {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.15)
        guard let window = AXHelper.copyAttr(app, kAXFocusedWindowAttribute) ?? AXHelper.copyAttr(app, kAXMainWindowAttribute),
              CFGetTypeID(window) == AXUIElementGetTypeID() else { return nil }
        return (window as! AXUIElement)
    }

    /** The control under the pointer, for a screen that changed since it was read. */
    static func control(at point: CGPoint, pid: pid_t) -> (role: String, label: String)? {
        var hit: AXUIElement?
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.05)
        guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit) == .success, var element = hit else { return nil }
        var owner: pid_t = 0
        guard AXUIElementGetPid(element, &owner) == .success, owner == pid else { return nil }
        for _ in 0..<8 {
            let node = read(element)
            if node.subrole == "AXSecureTextField" || node.role == "AXWindow" { return nil }
            if roles.contains(node.role) {
                let label = node.label.isEmpty && !fields.contains(node.role) ? innerText(node) : node.label
                return label.isEmpty ? nil : (node.role, label)
            }
            guard let parent = AXHelper.copyAttr(element, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { return nil }
            element = parent as! AXUIElement
        }
        return nil
    }
}

@MainActor
final class NextClicks {
    private var on = false
    private var hints = false
    private var blocked: [String] = []
    private var ownPorts: [Int]?
    private let reader = DispatchQueue(label: "unswitch.nextclicks", qos: .userInitiated)
    private var timer: Timer?
    private var pending: [DispatchWorkItem] = []
    private var current: NextClickScreen?
    private var nextId = 1
    private var reading = false
    private var readAgain = false
    private var looked = ""
    private var shown: [NextClickPick] = []
    private var armed: (number: Int, until: Date)?
    private let overlay = NextClickOverlay()

    /** Right Option with 1 to 5 and no other modifier. */
    nonisolated static func number(for keyCode: UInt16, flags: CGEventFlags) -> Int? {
        let rightOption: UInt64 = 0x40 // NX_DEVICERALTKEYMASK
        guard flags.rawValue & rightOption != 0, flags.intersection([.maskCommand, .maskControl, .maskShift]).isEmpty else { return nil }
        return [18: 1, 19: 2, 20: 3, 21: 4, 23: 5][keyCode]
    }

    func configure(_ config: ObserverConfig) {
        blocked = config.extraBlockedBundleIds
        ownPorts = config.ownPorts
        hints = config.nextClickHints
        guard config.nextClicks, !config.paused else { return stop() }
        if !hints { hide() }
        guard !on else { return }
        on = true
        timer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.look() }
        }
    }

    func stop() {
        on = false
        timer?.invalidate()
        timer = nil
        pending.forEach { $0.cancel() }
        pending = []
        current = nil
        looked = ""
        hide()
    }

    func typed() {
        guard on else { return }
        hide()
        readLater([0.9])
    }

    func clicked(at point: CGPoint) {
        guard on else { return }
        hide()
        defer { readLater([0.35, 1.2]) }
        guard let screen = current, let front = allowedApp(), front.processIdentifier == screen.pid,
              !TapState.shared.externalInputExpected, !TapState.shared.computerUseActive else { return }
        reader.async { [weak self] in
            // The smallest control under the pointer, if it is still where it was when the screen was read.
            let under = screen.controls.indices.filter { screen.controls[$0].frame.contains(point) }
                .min { screen.controls[$0].frame.width * screen.controls[$0].frame.height < screen.controls[$1].frame.width * screen.controls[$1].frame.height }
            if let index = under, AXHelper.rectAttr(screen.controls[index].element) == screen.controls[index].frame {
                let control = screen.controls[index]
                Task { @MainActor in self?.report(screen, index, control.role, control.label, hint: false) }
            } else if let hit = NextClickReader.control(at: point, pid: screen.pid) {
                let index = screen.controls.firstIndex { $0.role == hit.role && $0.label == hit.label } ?? -1
                Task { @MainActor in self?.report(screen, index, hit.role, hit.label, hint: false) }
            }
        }
    }

    func show(screen id: Int, picks: [NextClickPick]) {
        guard on, hints, let screen = current, screen.id == id, allowedApp()?.processIdentifier == screen.pid else { return }
        let valid = picks.prefix(5).filter { screen.controls.indices.contains($0.index) }
        guard !valid.isEmpty else { return hide() }
        shown = Array(valid)
        armed = nil
        draw()
    }

    func press(_ number: Int) {
        guard on, hints, let screen = current, number >= 1, number <= shown.count,
              allowedApp()?.processIdentifier == screen.pid else { return hide() }
        let pick = shown[number - 1]
        if pick.confirm, armed?.number != number || armed!.until < Date() {
            armed = (number, Date().addingTimeInterval(3))
            draw()
            return
        }
        hide()
        let control = screen.controls[pick.index]
        reader.async { [weak self] in
            // Press only what the number was drawn on: the same control, name and place.
            let now = NextClickReader.read(control.element)
            let label = now.label.isEmpty && !NextClickReader.fields.contains(now.role) ? NextClickReader.innerText(now) : now.label
            guard now.role == control.role, label == control.label, now.frame == control.frame, now.enabled else {
                Task { @MainActor in self?.readLater([0]) }
                return
            }
            let result = NextClickReader.fields.contains(control.role)
                ? AXUIElementSetAttributeValue(control.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                : AXUIElementPerformAction(control.element, kAXPressAction as CFString)
            Task { @MainActor in
                // A page that opens a dialog answers late, although it was pressed.
                if result == .success || result == .cannotComplete { self?.report(screen, pick.index, control.role, control.label, hint: true) }
                self?.readLater([0.35, 1.2])
            }
        }
    }

    private func report(_ screen: NextClickScreen, _ index: Int, _ role: String, _ label: String, hint: Bool) {
        guard on else { return }
        StdoutEmitter.send(["event": "next_clicks_click", "screen": screen.id, "index": index, "role": role, "label": label, "hint": hint])
    }

    private func draw() {
        guard let screen = current else { return }
        TapState.shared.nextClickCount = shown.count
        overlay.show(shown.enumerated().map { offset, pick in
            .init(number: offset + 1, frame: screen.controls[pick.index].frame, armed: armed?.number == offset + 1)
        })
    }

    private func hide() {
        TapState.shared.nextClickCount = 0
        shown = []
        armed = nil
        overlay.hide()
    }

    private func allowedApp() -> NSRunningApplication? {
        guard !NativeGuardrails.isSecureInputEnabled(), let app = NSWorkspace.shared.frontmostApplication else { return nil }
        let name = app.localizedName ?? ""
        if NativeGuardrails.isBlocked(app.bundleIdentifier, appName: name, extra: blocked) || NativeGuardrails.isTerminal(app.bundleIdentifier) { return nil }
        return app
    }

    private func readLater(_ delays: [TimeInterval]) {
        pending.forEach { $0.cancel() }
        pending = delays.map { delay in
            let work = DispatchWorkItem { [weak self] in
                Task { @MainActor in self?.readScreen() }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
            return work
        }
    }

    /** Notices another app or window, and controls that moved away from under their numbers. */
    private func look() {
        guard on else { return }
        if let armed, armed.until < Date() {
            self.armed = nil
            draw()
        }
        guard let app = allowedApp() else {
            current = nil
            looked = ""
            return hide()
        }
        let pid = app.processIdentifier
        let marked = current.map { screen in shown.map { screen.controls[$0.index] } } ?? []
        reader.async { [weak self] in
            let window = NextClickReader.focusedWindow(pid)
            let title = window.flatMap { AXHelper.stringAttr($0, kAXTitleAttribute) } ?? ""
            let frame = window.flatMap { AXHelper.rectAttr($0) } ?? .zero
            let moved = marked.contains { AXHelper.rectAttr($0.element) != $0.frame }
            let now = "\(pid)|\(title)|\(frame)"
            Task { @MainActor in
                guard let self, self.on else { return }
                if moved { self.hide() }
                if moved || now != self.looked {
                    if now != self.looked { self.hide() }
                    self.looked = now
                    self.readLater([0.15, 1.0])
                }
            }
        }
    }

    private func readScreen() {
        guard on else { return }
        if reading {
            readAgain = true
            return
        }
        guard let app = allowedApp(), !TapState.shared.computerUseActive else {
            current = nil
            return hide()
        }
        reading = true
        let id = nextId, pid = app.processIdentifier, name = app.localizedName ?? "", bundleId = app.bundleIdentifier ?? "", ports = ownPorts
        nextId += 1
        reader.async { [weak self] in
            let started = Date()
            var screen: NextClickScreen?
            AXHelper.enableRendererAccessibility(pid: pid, bundleId: bundleId)
            if let window = NextClickReader.focusedWindow(pid) {
                let title = AXHelper.stringAttr(window, kAXTitleAttribute) ?? ""
                let hidden = NativeGuardrails.isUnswitchWindowTitle(title, ownPorts: ports) ||
                    (NativeGuardrails.isBrowser(bundleId) && (title.isEmpty || title.range(of: "incognito|inprivate|private browsing", options: [.regularExpression, .caseInsensitive]) != nil))
                if !hidden {
                    let controls = NextClickReader.controls(in: window)
                    screen = NextClickScreen(id: id, pid: pid, app: name, bundleId: bundleId, title: NextClickReader.clean(title), controls: controls,
                                             scanMs: Date().timeIntervalSince(started) * 1000)
                }
            }
            Task { @MainActor in
                guard let self else { return }
                self.reading = false
                if self.readAgain {
                    self.readAgain = false
                    self.readLater([0.1])
                }
                guard self.on else { return }
                guard let screen, self.allowedApp()?.processIdentifier == screen.pid else {
                    self.current = nil
                    return self.hide()
                }
                // The numbers stay as they are while nothing on the screen changed.
                if let current = self.current, current.sameAs(screen), !self.shown.isEmpty { return }
                self.hide()
                self.current = screen
                StdoutEmitter.send([
                    "event": "next_clicks_screen", "screen": screen.id, "app": screen.app, "bundleId": screen.bundleId, "window": screen.title,
                    "controls": screen.controls.map { [$0.role, $0.label] }, "scanMs": screen.scanMs,
                ])
            }
        }
    }
}

private final class NextClickBadges: NSView {
    struct Badge {
        let number: Int
        let frame: CGRect
        let armed: Bool
    }
    var badges: [Badge] = []
    var origin = CGPoint.zero
    override var isFlipped: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        for badge in badges {
            let size = CGSize(width: badge.armed ? 34 : 18, height: 18)
            let x = min(max(badge.frame.minX - origin.x - 6, 2), bounds.width - size.width - 2)
            let y = min(max(badge.frame.minY - origin.y - 8, 2), bounds.height - size.height - 2)
            let box = NSRect(origin: CGPoint(x: x, y: y), size: size)
            let shape = NSBezierPath(roundedRect: box, xRadius: 5, yRadius: 5)
            (badge.armed ? NSColor.systemRed : NSColor.systemYellow).setFill()
            shape.fill()
            NSColor.black.withAlphaComponent(0.5).setStroke()
            shape.stroke()
            // Sending, deleting and paying take the same number twice.
            let text = NSAttributedString(string: badge.armed ? "\(badge.number) ↵" : "\(badge.number)", attributes: [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .bold), .foregroundColor: badge.armed ? NSColor.white : NSColor.black,
            ])
            let textSize = text.size()
            text.draw(at: CGPoint(x: box.midX - textSize.width / 2, y: box.midY - textSize.height / 2))
        }
    }
}

@MainActor
private final class NextClickOverlay {
    private var panels: [NSPanel] = []

    func show(_ badges: [NextClickBadges.Badge]) {
        hide()
        for screen in NSScreen.screens {
            let area = ScreenGeometry.topLeftFrame(of: screen)
            let here = badges.filter { area.contains(CGPoint(x: $0.frame.midX, y: $0.frame.midY)) }
            if here.isEmpty { continue }
            let panel = NSPanel(contentRect: screen.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
            panel.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.overlayWindow)))
            panel.isReleasedWhenClosed = false
            panel.isOpaque = false
            panel.backgroundColor = .clear
            panel.hasShadow = false
            panel.ignoresMouseEvents = true
            panel.hidesOnDeactivate = false
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
            panel.sharingType = .none
            let view = NextClickBadges(frame: CGRect(origin: .zero, size: screen.frame.size))
            view.origin = area.origin
            view.badges = here
            panel.contentView = view
            panel.orderFrontRegardless()
            panels.append(panel)
        }
    }

    func hide() {
        panels.forEach { $0.orderOut(nil) }
        panels = []
    }
}
