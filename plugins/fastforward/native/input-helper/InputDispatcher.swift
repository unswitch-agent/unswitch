// Pointer, keyboard, and window-focus dispatcher for the broker-only macOS input helper (`unswitch-input`).
// Every synthetic CGEvent carries `eventSourceUserData = 0x554E_5357` ("UNSW") so the native EventTap
// immediately distinguishes synthetic batch actions from real physical user input.
import AppKit
import ApplicationServices
import Carbon
import Foundation

enum InputHelperTag {
    /// "UNSW" — distinct from observer's "FFWD" (0x4646_5744) and recognized by EventTap.swift.
    static let value: Int64 = 0x554E_5357
}

struct ModifierFlagsSpec {
    let cgFlags: CGEventFlags
    let keyCodes: [CGKeyCode]
}

final class InputDispatcher {
    private let stateLock = NSLock()
    private var heldButtons: Set<String> = []
    private var heldModifierKeyCodes: Set<CGKeyCode> = []
    private var stopCount: UInt64 = 0
    private var requestStopCount: UInt64 = 0
    private var lastPointerPoint: CGPoint = .zero

    func requestCancel() {
        stateLock.withLock { stopCount &+= 1 }
    }

    /// How many stops there were. Take it when a request is read, and pass it to `begin` when the request runs.
    var stops: UInt64 {
        stateLock.withLock { stopCount }
    }

    /// Starts a request. False if a stop came after it was read, also while it waited for its turn.
    func begin(readAt stops: UInt64) -> Bool {
        stateLock.withLock {
            requestStopCount = stops
            return stopCount == stops
        }
    }

    func isCancelled() -> Bool {
        stateLock.withLock { stopCount != requestStopCount }
    }

    private func makeEventSource() -> CGEventSource? {
        let src = CGEventSource(stateID: .hidSystemState)
        src?.userData = InputHelperTag.value
        return src
    }

    private func tagAndPost(_ event: CGEvent) {
        event.setIntegerValueField(.eventSourceUserData, value: InputHelperTag.value)
        event.post(tap: .cghidEventTap)
    }

    private func modifierSpec(for names: [String]) -> ModifierFlagsSpec {
        var flags: CGEventFlags = []
        var codes: [CGKeyCode] = []
        for raw in names {
            switch raw.lowercased() {
            case "cmd", "command", "meta", "super":
                if !flags.contains(.maskCommand) {
                    flags.insert(.maskCommand)
                    codes.append(55) // kVK_Command
                }
            case "shift":
                if !flags.contains(.maskShift) {
                    flags.insert(.maskShift)
                    codes.append(56) // kVK_Shift
                }
            case "alt", "option":
                if !flags.contains(.maskAlternate) {
                    flags.insert(.maskAlternate)
                    codes.append(58) // kVK_Option
                }
            case "ctrl", "control":
                if !flags.contains(.maskControl) {
                    flags.insert(.maskControl)
                    codes.append(59) // kVK_Control
                }
            default:
                break
            }
        }
        return ModifierFlagsSpec(cgFlags: flags, keyCodes: codes)
    }

    private func recordButtonDown(_ button: String, at point: CGPoint) {
        stateLock.withLock {
            heldButtons.insert(button)
            lastPointerPoint = point
        }
    }

    private func recordButtonUp(_ button: String) {
        stateLock.withLock { _ = heldButtons.remove(button) }
    }

    private func pressModifiers(_ spec: ModifierFlagsSpec, source: CGEventSource?) {
        for code in spec.keyCodes {
            if let ev = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true) {
                ev.flags = spec.cgFlags
                stateLock.withLock { _ = heldModifierKeyCodes.insert(code) }
                tagAndPost(ev)
            }
        }
    }

    private func releaseModifiers(_ spec: ModifierFlagsSpec, source: CGEventSource?) {
        for code in spec.keyCodes.reversed() {
            if let ev = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) {
                ev.flags = []
                tagAndPost(ev)
            }
            stateLock.withLock { _ = heldModifierKeyCodes.remove(code) }
        }
    }

    /// Releases every currently tracked mouse button and modifier key (or all common buttons/modifiers when `forceAll` is true).
    func releaseAllInputs(forceAll: Bool = false) {
        let (buttons, modCodes, point) = stateLock.withLock { () -> (Set<String>, Set<CGKeyCode>, CGPoint) in
            let b = heldButtons
            let m = heldModifierKeyCodes
            let pt = lastPointerPoint
            heldButtons.removeAll()
            heldModifierKeyCodes.removeAll()
            return (b, m, pt)
        }

        let currentPoint: CGPoint
        if point == .zero, let loc = CGEvent(source: nil)?.location {
            currentPoint = loc
        } else {
            currentPoint = point
        }

        let source = makeEventSource()
        let buttonsToRelease: [String] = forceAll ? ["left", "right", "middle"] : Array(buttons)
        for btn in buttonsToRelease {
            let (upType, cgBtn): (CGEventType, CGMouseButton) = {
                switch btn {
                case "right": return (.rightMouseUp, .right)
                case "middle": return (.otherMouseUp, .center)
                default: return (.leftMouseUp, .left)
                }
            }()
            if let ev = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: currentPoint, mouseButton: cgBtn) {
                ev.flags = []
                tagAndPost(ev)
            }
        }

        let allModCodes: [CGKeyCode] = forceAll ? [55, 54, 56, 60, 58, 61, 59, 62] : Array(modCodes)
        for code in allModCodes {
            if let ev = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) {
                ev.flags = []
                tagAndPost(ev)
            }
        }
    }

    func hover(x: Double, y: Double) -> Bool {
        guard AXIsProcessTrusted(), !isCancelled() else { return false }
        let pt = CGPoint(x: x, y: y)
        let source = makeEventSource()
        guard let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) else {
            return false
        }
        stateLock.withLock { lastPointerPoint = pt }
        tagAndPost(move)
        return true
    }

    func mouseClick(x: Double, y: Double, button: String, count: Int, modifiers: [String]) -> Bool {
        guard AXIsProcessTrusted(), !isCancelled() else { return false }
        let pt = CGPoint(x: x, y: y)
        let source = makeEventSource()
        let spec = modifierSpec(for: modifiers)
        let clicks = max(1, min(3, count))

        let (downType, upType, cgBtn): (CGEventType, CGEventType, CGMouseButton) = {
            switch button.lowercased() {
            case "right": return (.rightMouseDown, .rightMouseUp, .right)
            case "middle": return (.otherMouseDown, .otherMouseUp, .center)
            default: return (.leftMouseDown, .leftMouseUp, .left)
            }
        }()

        if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: cgBtn) {
            move.flags = spec.cgFlags
            stateLock.withLock { lastPointerPoint = pt }
            tagAndPost(move)
        }
        if !spec.keyCodes.isEmpty {
            pressModifiers(spec, source: source)
            usleep(6_000)
        }
        defer {
            if !spec.keyCodes.isEmpty {
                releaseModifiers(spec, source: source)
            }
        }

        for i in 1...clicks {
            if isCancelled() {
                releaseAllInputs(forceAll: false)
                return false
            }
            guard let down = CGEvent(mouseEventSource: source, mouseType: downType, mouseCursorPosition: pt, mouseButton: cgBtn),
                  let up = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: pt, mouseButton: cgBtn) else {
                return false
            }
            down.flags = spec.cgFlags
            up.flags = spec.cgFlags
            down.setIntegerValueField(.mouseEventClickState, value: Int64(i))
            up.setIntegerValueField(.mouseEventClickState, value: Int64(i))
            recordButtonDown(button.lowercased(), at: pt)
            tagAndPost(down)
            usleep(12_000)
            tagAndPost(up)
            recordButtonUp(button.lowercased())
            if i < clicks {
                usleep(25_000)
            }
        }
        return true
    }

    func drag(fromX: Double, fromY: Double, toX: Double, toY: Double, durationMs: Int, dropDelayMs: Int) -> Bool {
        guard AXIsProcessTrusted(), !isCancelled() else { return false }
        let startPt = CGPoint(x: fromX, y: fromY)
        let endPt = CGPoint(x: toX, y: toY)
        let source = makeEventSource()
        let dur = max(60, min(4_000, durationMs))
        let dropWait = max(0, min(1_500, dropDelayMs))
        let steps = max(6, min(48, dur / 12))
        let stepUs = UInt32(max(4_000, (dur * 1_000) / steps))

        if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: startPt, mouseButton: .left) {
            stateLock.withLock { lastPointerPoint = startPt }
            tagAndPost(move)
            usleep(10_000)
        }
        guard !isCancelled(),
              let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: startPt, mouseButton: .left) else {
            return false
        }
        recordButtonDown("left", at: startPt)
        tagAndPost(down)
        usleep(18_000)

        for i in 1...steps {
            if isCancelled() {
                releaseAllInputs(forceAll: false)
                return false
            }
            let t = Double(i) / Double(steps)
            let cur = CGPoint(
                x: startPt.x + (endPt.x - startPt.x) * t,
                y: startPt.y + (endPt.y - startPt.y) * t
            )
            stateLock.withLock { lastPointerPoint = cur }
            if let dragEv = CGEvent(mouseEventSource: source, mouseType: .leftMouseDragged, mouseCursorPosition: cur, mouseButton: .left) {
                tagAndPost(dragEv)
            }
            usleep(stepUs)
        }

        if dropWait > 0 {
            let slices = max(1, dropWait / 20)
            for _ in 0..<slices {
                if isCancelled() {
                    releaseAllInputs(forceAll: false)
                    return false
                }
                usleep(20_000)
            }
        }

        if let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: endPt, mouseButton: .left) {
            tagAndPost(up)
        }
        recordButtonUp("left")
        return !isCancelled()
    }

    func mouseWheel(x: Double, y: Double, dx: Int, dy: Int) -> Bool {
        guard AXIsProcessTrusted(), !isCancelled() else { return false }
        let pt = CGPoint(x: x, y: y)
        let source = makeEventSource()
        if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
            stateLock.withLock { lastPointerPoint = pt }
            tagAndPost(move)
            usleep(4_000)
        }
        guard !isCancelled(), let wheel = CGEvent(
            scrollWheelEvent2Source: source,
            units: .line,
            wheelCount: 2,
            wheel1: Int32(max(-30, min(30, dy))),
            wheel2: Int32(max(-30, min(30, dx))),
            wheel3: 0
        ) else {
            return false
        }
        wheel.location = pt
        tagAndPost(wheel)
        return true
    }

    func pressKey(combo: String) -> Bool {
        guard AXIsProcessTrusted(), !isCancelled() else { return false }
        let parts = combo
            .split(separator: "+")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            .filter { !$0.isEmpty }
        guard let rawKey = parts.last else { return false }
        let modParts = Array(parts.dropLast())
        guard let keyCode = virtualKeyCode(for: rawKey) else { return false }

        let source = makeEventSource()
        let spec = modifierSpec(for: modParts)

        if !spec.keyCodes.isEmpty {
            pressModifiers(spec, source: source)
            usleep(6_000)
        }
        defer {
            if !spec.keyCodes.isEmpty {
                releaseModifiers(spec, source: source)
            }
        }

        guard !isCancelled(),
              let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false) else {
            return false
        }
        down.flags = spec.cgFlags
        up.flags = spec.cgFlags
        tagAndPost(down)
        usleep(12_000)
        tagAndPost(up)
        return true
    }

    func focusWindow(pid: pid_t, windowId: UInt32?) -> Bool {
        guard pid > 0, let targetId = windowId, AXIsProcessTrusted(),
              !IsSecureEventInputEnabled(), !isCancelled(),
              Inspector.ownsWindow(targetId, pid: pid),
              let app = NSRunningApplication(processIdentifier: pid) else { return false }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.15)
        // Activation may bring an off-Space window into AX. Only restore and
        // raise the exact window requested by the broker, never a sibling.
        _ = app.activate(options: [])
        let deadline = ProcessInfo.processInfo.systemUptime + 0.8
        var raised = false
        repeat {
            guard !isCancelled(), !IsSecureEventInputEnabled() else { return false }
            if !raised, let windows = Inspector.copyAttr(appEl, kAXWindowsAttribute) as? [AXUIElement],
               let win = windows.first(where: { Inspector.cgWindowNumber(of: $0) == targetId }) {
                guard Inspector.ownsWindow(targetId, pid: pid), !isCancelled() else { return false }
                if (Inspector.copyAttr(win, kAXMinimizedAttribute) as? Bool) == true {
                    guard AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanFalse) == .success else { return false }
                }
                AXUIElementSetAttributeValue(win, kAXMainAttribute as CFString, kCFBooleanTrue)
                AXUIElementPerformAction(win, kAXRaiseAction as CFString)
                raised = true
            }
            if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
               let focused = Inspector.copyAttr(appEl, kAXFocusedWindowAttribute),
               CFGetTypeID(focused) == AXUIElementGetTypeID(),
               Inspector.cgWindowNumber(of: focused as! AXUIElement) == targetId,
               (Inspector.copyAttr(focused as! AXUIElement, kAXMinimizedAttribute) as? Bool) != true {
                return !isCancelled() && Inspector.ownsWindow(targetId, pid: pid)
            }
            usleep(15_000)
        } while ProcessInfo.processInfo.systemUptime < deadline
        return false
    }

    private func virtualKeyCode(for key: String) -> CGKeyCode? {
        switch key {
        case "a": return 0
        case "s": return 1
        case "d": return 2
        case "f": return 3
        case "h": return 4
        case "g": return 5
        case "z": return 6
        case "x": return 7
        case "c": return 8
        case "v": return 9
        case "b": return 11
        case "q": return 12
        case "w": return 13
        case "e": return 14
        case "r": return 15
        case "y": return 16
        case "t": return 17
        case "1": return 18
        case "2": return 19
        case "3": return 20
        case "4": return 21
        case "6": return 22
        case "5": return 23
        case "=", "equal": return 24
        case "9": return 25
        case "7": return 26
        case "-", "minus": return 27
        case "8": return 28
        case "0": return 29
        case "]": return 30
        case "o": return 31
        case "u": return 32
        case "[": return 33
        case "i": return 34
        case "p": return 35
        case "return", "enter": return 36
        case "l": return 37
        case "j": return 38
        case "'": return 39
        case "k": return 40
        case ";": return 41
        case "\\": return 42
        case ",": return 43
        case "/": return 44
        case "n": return 45
        case "m": return 46
        case ".": return 47
        case "tab": return 48
        case "space": return 49
        case "`": return 50
        case "backspace", "delete": return 51
        case "escape", "esc": return 53
        case "forwarddelete", "del": return 117
        case "home": return 115
        case "end": return 119
        case "pageup", "page_up": return 116
        case "pagedown", "page_down": return 121
        case "left", "arrowleft": return 123
        case "right", "arrowright": return 124
        case "down", "arrowdown": return 125
        case "up", "arrowup": return 126
        case "f1": return 122
        case "f2": return 120
        case "f3": return 99
        case "f4": return 118
        case "f5": return 96
        case "f6": return 97
        case "f7": return 98
        case "f8": return 100
        case "f9": return 101
        case "f10": return 109
        case "f11": return 103
        case "f12": return 111
        default: return nil
        }
    }
}
