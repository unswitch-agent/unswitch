// Fast live macOS window verification, inventory, and targeted AX commit-gate inspection
// for the broker-only `unswitch-input` helper.
//
// Security invariant: cached state from NSWorkspace notifications only accelerates app metadata
// lookups — every dispatch runs a direct live check via CGWindowListCopyWindowInfo (single window ID),
// NSWorkspace.shared.frontmostApplication, and targeted AXUIElement on the target PID.
// Excel recovery checks the topmost hit at one point before examining any cell.
import AppKit
import ApplicationServices
import Carbon
import Foundation

@_silgen_name("_AXUIElementGetWindow")
private func _AXUIElementGetWindow(_ element: AXUIElement, _ windowID: UnsafeMutablePointer<CGWindowID>) -> AXError

struct RectPayload: Encodable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct WindowSummaryPayload: Encodable {
    let id: String
    let pid: Int
    let app: String
    let bundle_id: String
    let title: String
    let focused: Bool
    let is_focused: Bool
    let bounds: RectPayload
}

struct VerifyWindowPayload: Encodable {
    let ok: Bool
    let errorCode: String?
    let windowId: String?
    let pid: Int?
    let app: String?
    let bundleId: String?
    let title: String?
    let focused: Bool
    let secureInput: Bool
    let dialogCount: Int
    let bounds: RectPayload?
}

struct InspectTargetPayload: Encodable {
    let ok: Bool
    let found: Bool
    let role: String
    let subrole: String
    let label: String
    let isButtonLike: Bool
    let isCanvasLike: Bool
    let isSecure: Bool
    let focusedRole: String
    let focusedLabel: String
    let defaultButtonLabel: String
    let windowTitle: String
    let pid: Int
    let errorCode: String?
}

struct BrowserTabPayload: Encodable {
    let index: Int
    let title: String
    let selected: Bool
    let bounds: RectPayload?
}

struct ListBrowserTabsPayload: Encodable {
    let ok: Bool
    let errorCode: String?
    let windowId: String?
    let windowTitle: String
    let tabs: [BrowserTabPayload]
}

struct SelectBrowserTabPayload: Encodable {
    let ok: Bool
    let selected: Bool
    let title: String?
    let windowTitle: String?
    let method: String?
    let errorCode: String?
}

enum Inspector {
    private static let buttonLikeRoles: Set<String> = [
        "AXButton", "AXMenuItem", "AXMenuButton", "AXPopUpButton", "AXLink",
        "AXCheckBox", "AXRadioButton", "AXDisclosureTriangle", "AXTab",
    ]
    private static let presentationChildRoles: Set<String> = [
        "AXImage", "AXStaticText", "AXGroup", "AXGenericElement", "AXUnknown", "AXHeading", "AXListMarker",
    ]
    private static let canvasContainerRoles: Set<String> = [
        "AXWebArea", "AXScrollArea", "AXGroup", "AXCanvas", "AXLayoutArea",
        "AXSpreadsheet", "AXTable", "AXOutline", "AXList", "AXGrid", "AXWindow", "AXSplitGroup", "AXImage",
    ]
    private static let dialogSubroles: Set<String> = [
        "AXDialog", "AXSystemDialog", "AXSheet", "AXFloatingWindow",
    ]

    static func copyAttr(_ element: AXUIElement, _ attr: String) -> AnyObject? {
        var value: AnyObject?
        guard AXUIElementCopyAttributeValue(element, attr as CFString, &value) == .success else { return nil }
        return value
    }

    static func stringAttr(_ element: AXUIElement, _ attr: String) -> String? {
        copyAttr(element, attr) as? String
    }

    static func cgWindowNumber(of element: AXUIElement) -> CGWindowID? {
        var wid: CGWindowID = 0
        if _AXUIElementGetWindow(element, &wid) == .success, wid > 0 {
            return wid
        }
        return nil
    }

    static func rectAttr(_ element: AXUIElement) -> CGRect? {
        var posVal: AnyObject?
        var sizeVal: AnyObject?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posVal) == .success,
              AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeVal) == .success,
              let pos = posVal, let size = sizeVal,
              CFGetTypeID(pos) == AXValueGetTypeID(),
              CFGetTypeID(size) == AXValueGetTypeID() else {
            return nil
        }
        var pt = CGPoint.zero
        var sz = CGSize.zero
        guard AXValueGetValue(pos as! AXValue, .cgPoint, &pt),
              AXValueGetValue(size as! AXValue, .cgSize, &sz) else {
            return nil
        }
        return CGRect(origin: pt, size: sz)
    }

    static func parseWindowId(_ raw: String) -> CGWindowID? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let n = UInt32(trimmed), n > 0 { return n }
        if trimmed.hasPrefix("w-"), let n = UInt32(trimmed.dropFirst(2)), n > 0 { return n }
        return nil
    }

    private static func formatWindowId(_ wid: CGWindowID, template: String?) -> String {
        if let template, !template.hasPrefix("w-"), UInt32(template) != nil {
            return template
        }
        return "w-\(wid)"
    }

    private static func nonEmpty(_ s: String?) -> String? {
        guard let trimmed = s?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private static func cgWindowInfo(for wid: CGWindowID) -> [String: Any]? {
        let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], wid) as? [[String: Any]]
        return list?.first { ($0[kCGWindowNumber as String] as? UInt32) == wid }
    }

    static func ownsWindow(_ wid: CGWindowID, pid: pid_t) -> Bool {
        guard let info = cgWindowInfo(for: wid) else { return false }
        return (info[kCGWindowOwnerPID as String] as? Int) == Int(pid)
    }

    private static func cgBounds(from info: [String: Any]) -> RectPayload? {
        guard let dict = info[kCGWindowBounds as String] as? NSDictionary else { return nil }
        var rect = CGRect.zero
        guard CGRectMakeWithDictionaryRepresentation(dict, &rect) else { return nil }
        return RectPayload(
            x: Double(rect.origin.x),
            y: Double(rect.origin.y),
            width: Double(rect.size.width),
            height: Double(rect.size.height)
        )
    }

    private static func enableRendererAccessibilityIfNeeded(pid: pid_t, bundleId: String) {
        let lower = bundleId.lowercased()
        let isChromiumOrElectron =
            lower.contains("chrome") ||
            lower.contains("chromium") ||
            lower.contains("brave") ||
            lower.contains("edge") ||
            lower.contains("vivaldi") ||
            lower.contains("arc") ||
            lower.contains("opera") ||
            lower.contains("electron") ||
            lower.contains("slack") ||
            lower.contains("discord") ||
            lower.contains("notion") ||
            lower.contains("figma") ||
            lower.contains("linear") ||
            lower.contains("vscode") ||
            lower.contains("cursor")
        guard isChromiumOrElectron else { return }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        AXUIElementSetAttributeValue(appEl, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    }

    /// Focus can rest on a part inside a password field, so its parents count too.
    static func inSecureField<Node>(_ node: Node, subrole: (Node) -> String?, parent: (Node) -> Node?) -> Bool {
        var current: Node? = node
        for _ in 0...6 {
            guard let element = current else { return false }
            if subrole(element) == "AXSecureTextField" { return true }
            current = parent(element)
        }
        return false
    }

    private static func parentElement(_ element: AXUIElement) -> AXUIElement? {
        guard let parent = copyAttr(element, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { return nil }
        return (parent as! AXUIElement)
    }

    private static func readableElementLabel(_ el: AXUIElement) -> String {
        let subrole = stringAttr(el, kAXSubroleAttribute) ?? ""
        if subrole == "AXSecureTextField" { return "Password" }
        let candidates = [
            stringAttr(el, kAXTitleAttribute),
            stringAttr(el, kAXDescriptionAttribute),
            stringAttr(el, kAXHelpAttribute),
            stringAttr(el, "AXPlaceholderValue"),
        ]
        for raw in candidates {
            if let text = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                return String(text.prefix(120))
            }
        }
        let role = stringAttr(el, kAXRoleAttribute) ?? ""
        if role == "AXStaticText" || buttonLikeRoles.contains(role) {
            if let val = stringAttr(el, kAXValueAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines), !val.isEmpty {
                return String(val.prefix(120))
            }
        }
        return ""
    }

    private static func countModalDialogs(appEl: AXUIElement, axWindows: [AXUIElement], targetWin: AXUIElement?) -> Int {
        var count = 0
        for win in axWindows {
            if let targetWin, CFEqual(win, targetWin) { continue }
            let role = stringAttr(win, kAXRoleAttribute) ?? ""
            let subrole = stringAttr(win, kAXSubroleAttribute) ?? ""
            let isModal = (copyAttr(win, kAXModalAttribute) as? Bool) == true
            if role == "AXSheet" || dialogSubroles.contains(subrole) || isModal {
                if isModal {
                    count += 1
                } else if let targetWin, let parentObj = copyAttr(win, kAXParentAttribute), CFGetTypeID(parentObj) == AXUIElementGetTypeID() {
                    if CFEqual(parentObj as! AXUIElement, targetWin) { count += 1 }
                } else if targetWin == nil {
                    count += 1
                }
            }
        }
        if let targetWin,
           let children = copyAttr(targetWin, kAXChildrenAttribute) as? [AXUIElement] {
            for child in children.prefix(24) {
                let role = stringAttr(child, kAXRoleAttribute) ?? ""
                let subrole = stringAttr(child, kAXSubroleAttribute) ?? ""
                if role == "AXSheet" || subrole == "AXDialog" || subrole == "AXSystemDialog" {
                    count += 1
                }
            }
        }
        return count
    }

    /// Direct live verification of one window before every dispatch.
    /// Uses CGWindowListCopyWindowInfo(single CGWindowID) + NSWorkspace.frontmostApplication
    /// + targeted AXUIElement (kAXFocusedWindowAttribute / kAXTitleAttribute) on the target PID only.
    static func verifyWindow(windowIdRaw: String) -> VerifyWindowPayload {
        let secureInput = IsSecureEventInputEnabled()
        guard AXIsProcessTrusted() else {
            return VerifyWindowPayload(
                ok: false, errorCode: "PERM_DENIED", windowId: windowIdRaw,
                pid: nil, app: nil, bundleId: nil, title: nil,
                focused: false, secureInput: secureInput, dialogCount: 0, bounds: nil
            )
        }
        guard let wid = parseWindowId(windowIdRaw) else {
            return VerifyWindowPayload(
                ok: false, errorCode: "INVALID_WINDOW_ID", windowId: windowIdRaw,
                pid: nil, app: nil, bundleId: nil, title: nil,
                focused: false, secureInput: secureInput, dialogCount: 0, bounds: nil
            )
        }
        guard let info = cgWindowInfo(for: wid),
              let pidNum = info[kCGWindowOwnerPID as String] as? Int,
              pidNum > 0,
              let bounds = cgBounds(from: info) else {
            return VerifyWindowPayload(
                ok: false, errorCode: "WINDOW_NOT_FOUND", windowId: windowIdRaw,
                pid: nil, app: nil, bundleId: nil, title: nil,
                focused: false, secureInput: secureInput, dialogCount: 0, bounds: nil
            )
        }

        let pid = pid_t(pidNum)
        let runningApp = NSRunningApplication(processIdentifier: pid)
        let appName = (runningApp?.localizedName ?? (info[kCGWindowOwnerName as String] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let bundleId = (runningApp?.bundleIdentifier ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let frontApp = NSWorkspace.shared.frontmostApplication
        let appIsFrontmost = frontApp?.processIdentifier == pid

        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.25)

        var focusedWin: AXUIElement?
        if let fObj = copyAttr(appEl, kAXFocusedWindowAttribute),
           CFGetTypeID(fObj) == AXUIElementGetTypeID() {
            focusedWin = (fObj as! AXUIElement)
        }
        let focusedWinId = focusedWin.flatMap { cgWindowNumber(of: $0) }

        let axWindows = (copyAttr(appEl, kAXWindowsAttribute) as? [AXUIElement]) ?? []
        var matchedWin: AXUIElement?
        if let fWin = focusedWin, focusedWinId == wid {
            matchedWin = fWin
        } else {
            for win in axWindows {
                if cgWindowNumber(of: win) == wid {
                    matchedWin = win
                    break
                }
            }
        }

        // Targeted AX title avoids stale kCGWindowName after browser tab switches and does not require Screen Recording.
        let axTitle = matchedWin.flatMap { stringAttr($0, kAXTitleAttribute) }
        let cgTitle = info[kCGWindowName as String] as? String
        let title = nonEmpty(axTitle) ?? nonEmpty(cgTitle) ?? ""
        let minimized = matchedWin.flatMap { copyAttr($0, kAXMinimizedAttribute) as? Bool } == true
        let isFocused = appIsFrontmost && focusedWinId == wid && !minimized
        let dialogCount = countModalDialogs(appEl: appEl, axWindows: axWindows, targetWin: matchedWin)

        return VerifyWindowPayload(
            ok: true,
            errorCode: nil,
            windowId: formatWindowId(wid, template: windowIdRaw),
            pid: pidNum,
            app: appName,
            bundleId: bundleId,
            title: title,
            focused: isFocused,
            secureInput: secureInput,
            dialogCount: dialogCount,
            bounds: bounds
        )
    }

    static func listApps() -> [String: Any] {
        let running = NSWorkspace.shared.runningApplications
        let frontPid = Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1)
        var apps: [[String: Any]] = []
        for app in running {
            let pid = Int(app.processIdentifier)
            guard pid > 0 else { continue }
            let name = app.localizedName ?? ""
            let bid = app.bundleIdentifier ?? ""
            guard !name.isEmpty || !bid.isEmpty else { continue }
            apps.append([
                "pid": pid,
                "name": name,
                "bundle_id": bid,
                "policy": app.activationPolicy.rawValue,
            ])
        }
        var layer0Pids = Set<Int>()
        var allLayer0Pids = Set<Int>()
        var windowOwners: [String: Int] = [:]
        var windowBounds: [String: [String: Double]] = [:]

        if let onScreen = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
            for w in onScreen {
                let layer = (w[kCGWindowLayer as String] as? Int) ?? -1
                if layer == 0, let pid = w[kCGWindowOwnerPID as String] as? Int, pid > 0 {
                    layer0Pids.insert(pid)
                }
            }
        }
        if let allWin = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
            for w in allWin {
                let layer = (w[kCGWindowLayer as String] as? Int) ?? -1
                guard layer == 0 else { continue }
                guard let pid = w[kCGWindowOwnerPID as String] as? Int, pid > 0,
                      let wid = w[kCGWindowNumber as String] as? Int, wid > 0 else { continue }
                allLayer0Pids.insert(pid)
                windowOwners[String(wid)] = pid
                windowOwners["w-\(wid)"] = pid
                if let b = cgBounds(from: w), b.width >= 50, b.height >= 50 {
                    let bDict: [String: Double] = ["x": b.x, "y": b.y, "width": b.width, "height": b.height]
                    windowBounds[String(wid)] = bDict
                    windowBounds["w-\(wid)"] = bDict
                }
            }
        }

        return [
            "apps": apps,
            "frontmost_pid": frontPid,
            "layer0_pids": Array(layer0Pids),
            "all_layer0_pids": Array(allLayer0Pids),
            "window_owners": windowOwners,
            "window_bounds": windowBounds,
        ]
    }

    static func listWindows(filterApp: String?, filterWindowId: String?) -> [WindowSummaryPayload] {
        guard AXIsProcessTrusted() else { return [] }
        if let widRaw = filterWindowId, !widRaw.isEmpty {
            let v = verifyWindow(windowIdRaw: widRaw)
            guard v.ok, let wid = v.windowId, let pid = v.pid, let app = v.app, let bounds = v.bounds else { return [] }
            if let fApp = filterApp?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !fApp.isEmpty {
                let bidLower = (v.bundleId ?? "").lowercased()
                if app.lowercased() != fApp && bidLower != fApp {
                    return []
                }
            }
            return [WindowSummaryPayload(
                id: wid,
                pid: pid,
                app: app,
                bundle_id: v.bundleId ?? "",
                title: v.title ?? "",
                focused: v.focused,
                is_focused: v.focused,
                bounds: bounds
            )]
        }

        let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
        let running = NSWorkspace.shared.runningApplications
        var appByPid: [pid_t: NSRunningApplication] = [:]
        for app in running {
            appByPid[app.processIdentifier] = app
        }

        guard let allWin = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return []
        }

        struct CGEntry {
            let wid: CGWindowID
            let bounds: RectPayload
            let cgTitle: String
            let isOnscreen: Bool
            let zOrder: Int
        }
        var cgByPid: [pid_t: [CGEntry]] = [:]
        var pidOrder: [pid_t] = []
        var seenPidOrder = Set<pid_t>()
        let wantAppLower = filterApp?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        for (idx, w) in allWin.enumerated() {
            let layer = (w[kCGWindowLayer as String] as? Int) ?? -1
            guard layer == 0 else { continue }
            guard let pidInt = w[kCGWindowOwnerPID as String] as? Int, pidInt > 0,
                  let widInt = w[kCGWindowNumber as String] as? UInt32, widInt > 0 else { continue }
            let pid = pid_t(pidInt)
            guard let app = appByPid[pid], app.activationPolicy == .regular else { continue }
            let appName = app.localizedName ?? (w[kCGWindowOwnerName as String] as? String) ?? ""
            let bid = app.bundleIdentifier ?? ""
            if let want = wantAppLower, !want.isEmpty,
               appName.lowercased() != want && bid.lowercased() != want {
                continue
            }
            if seenPidOrder.insert(pid).inserted {
                pidOrder.append(pid)
            }
            let alpha = (w[kCGWindowAlpha as String] as? Double) ?? 1.0
            guard alpha > 0, let bounds = cgBounds(from: w), bounds.width >= 50, bounds.height >= 50 else { continue }
            let cgTitle = (w[kCGWindowName as String] as? String) ?? ""
            let isOnscreen = (w[kCGWindowIsOnscreen as String] as? Bool) ?? ((w[kCGWindowIsOnscreen as String] as? Int ?? 0) != 0)
            cgByPid[pid, default: []].append(CGEntry(wid: widInt, bounds: bounds, cgTitle: cgTitle, isOnscreen: isOnscreen, zOrder: idx))
        }
        // If a named app only has minimized windows, WindowServer may omit its
        // layer-zero surfaces. Consult that app's AX windows without activating it.
        if let want = wantAppLower, !want.isEmpty {
            for app in running where app.activationPolicy == .regular {
                guard app.localizedName?.lowercased() == want || app.bundleIdentifier?.lowercased() == want else { continue }
                if seenPidOrder.insert(app.processIdentifier).inserted { pidOrder.append(app.processIdentifier) }
            }
        }

        var collected: [(zOrder: Int, focused: Bool, isOnscreen: Bool, payload: WindowSummaryPayload)] = []
        for pid in pidOrder {
            guard let app = appByPid[pid] else { continue }
            var winEntries = cgByPid[pid] ?? []
            let listedIds = Set(winEntries.map(\.wid))
            let appName = app.localizedName ?? ""
            let bundleId = app.bundleIdentifier ?? ""
            let appEl = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(appEl, 0.3)
            let focusedWinId: CGWindowID? = {
                guard pid == frontPid,
                      let fObj = copyAttr(appEl, kAXFocusedWindowAttribute),
                      CFGetTypeID(fObj) == AXUIElementGetTypeID() else { return nil }
                return cgWindowNumber(of: fObj as! AXUIElement)
            }()
            var axWidSet = Set<CGWindowID>()
            var axTitleByWid: [CGWindowID: String] = [:]
            if let axWindows = copyAttr(appEl, kAXWindowsAttribute) as? [AXUIElement] {
                for axWin in axWindows {
                    guard let wid = cgWindowNumber(of: axWin) else { continue }
                    let role = stringAttr(axWin, kAXRoleAttribute) ?? ""
                    if role != "AXWindow" && role != "AXSheet" && wid != focusedWinId { continue }
                    axWidSet.insert(wid)
                    if let t = nonEmpty(stringAttr(axWin, kAXTitleAttribute)) {
                        axTitleByWid[wid] = t
                    }
                    // AX supplies the unminimized frame. Never admit an AX-only
                    // guess without a current WindowServer owner and matching ID.
                    if !listedIds.contains(wid), role == "AXWindow",
                       (copyAttr(axWin, kAXMinimizedAttribute) as? Bool) == true,
                       ownsWindow(wid, pid: pid), let rect = rectAttr(axWin),
                       rect.width >= 50, rect.height >= 50 {
                        let bounds = RectPayload(x: rect.minX, y: rect.minY, width: rect.width, height: rect.height)
                        winEntries.append(CGEntry(wid: wid, bounds: bounds, cgTitle: "", isOnscreen: false, zOrder: allWin.count))
                    }
                }
            }
            if let fWid = focusedWinId {
                axWidSet.insert(fWid)
            }

            var seenWid = Set<CGWindowID>()
            var keptForPid: [CGEntry] = []
            var offscreenFallbackCount = 0
            for entry in winEntries {
                guard seenWid.insert(entry.wid).inserted else { continue }
                let title = nonEmpty(axTitleByWid[entry.wid]) ?? nonEmpty(entry.cgTitle) ?? ""
                if !axWidSet.isEmpty {
                    // On-screen windows on the current Space must match real AX windows (filters CG backing surfaces).
                    // Off-screen windows (other Spaces / fullscreen / minimized) are invisible to kAXWindowsAttribute,
                    // so keep real top-level windows with substantial bounds.
                    if entry.isOnscreen {
                        guard axWidSet.contains(entry.wid) else { continue }
                    } else if !axWidSet.contains(entry.wid) {
                        guard entry.bounds.width >= 120, entry.bounds.height >= 80, (!title.isEmpty || offscreenFallbackCount < 3) else { continue }
                        offscreenFallbackCount += 1
                    }
                } else {
                    // AX unavailable, timed out, or app lives on another macOS Space: keep visible windows
                    // plus real top-level off-Space/minimized windows (bounded so hidden helper panes are excluded).
                    if !entry.isOnscreen {
                        guard entry.bounds.width >= 120, entry.bounds.height >= 80, (!title.isEmpty || offscreenFallbackCount < 3) else { continue }
                        offscreenFallbackCount += 1
                    }
                }
                keptForPid.append(entry)
            }

            for entry in keptForPid {
                let title = nonEmpty(axTitleByWid[entry.wid]) ?? nonEmpty(entry.cgTitle) ?? ""
                let focused = entry.isOnscreen && pid == frontPid && focusedWinId == entry.wid
                collected.append((
                    zOrder: entry.zOrder,
                    focused: focused,
                    isOnscreen: entry.isOnscreen,
                    payload: WindowSummaryPayload(
                        id: "w-\(entry.wid)",
                        pid: Int(pid),
                        app: appName,
                        bundle_id: bundleId,
                        title: title,
                        focused: focused,
                        is_focused: focused,
                        bounds: entry.bounds
                    )
                ))
            }
        }
        collected.sort { lhs, rhs in
            if lhs.focused != rhs.focused { return lhs.focused }
            if lhs.isOnscreen != rhs.isOnscreen { return lhs.isOnscreen }
            return lhs.zOrder < rhs.zOrder
        }
        return collected.map(\.payload)
    }

    struct ExcelHit {
        let role: String
        let subrole: String
        let label: String
        let bounds: CGRect?
        let actionable: Bool
    }

    /// An app hit can miss Excel cells or stop at an unknown presentation child.
    /// Only the topmost hit and its own ancestors are eligible. Never search behind it.
    static func verifiedExcelCell<Node>(
        at point: CGPoint, pid: pid_t, frontPid: pid_t?, frontBundle: String?,
        windowId: CGWindowID, focusedWindowId: CGWindowID?, windowBounds: CGRect?, appHit: Node?,
        topHit: () -> Node?, same: (Node, Node) -> Bool,
        inspect: (Node) -> ExcelHit?, parent: (Node) -> Node?
    ) -> (cell: Node, label: String)? {
        func containsPoint(_ bounds: CGRect?) -> Bool {
            guard let bounds, !bounds.isInfinite, bounds.width > 0, bounds.height > 0 else { return false }
            return bounds.contains(point)
        }
        guard frontPid == pid, frontBundle?.lowercased() == "com.microsoft.excel",
              windowId == focusedWindowId, containsPoint(windowBounds), var node = topHit() else { return nil }
        if let appHit, !same(appHit, node) { return nil }
        var label = ""
        for _ in 0...4 {
            guard let hit = inspect(node), hit.subrole != "AXSecureTextField" else { return nil }
            // Never discard a child label that the broker needs to check for destructive actions.
            if !hit.label.isEmpty {
                guard label.isEmpty || label == hit.label else { return nil }
                label = hit.label
            }
            if hit.role == "AXCell" {
                guard containsPoint(hit.bounds) else { return nil }
                return (node, label)
            }
            guard !hit.actionable,
                  ["", "AXUnknown", "AXElement", "AXGroup", "AXStaticText", "AXImage", "AXGenericElement"].contains(hit.role),
                  let next = parent(node) else { return nil }
            node = next
        }
        return nil
    }

    private static func excelHit(_ element: AXUIElement, pid: pid_t, windowId: CGWindowID) -> ExcelHit? {
        var owner: pid_t = 0
        guard AXUIElementGetPid(element, &owner) == .success, owner == pid,
              let window = copyAttr(element, kAXWindowAttribute), CFGetTypeID(window) == AXUIElementGetTypeID(),
              cgWindowNumber(of: window as! AXUIElement) == windowId,
              copyAttr(element, kAXEnabledAttribute) as? Bool != false else { return nil }
        let role = stringAttr(element, kAXRoleAttribute) ?? ""
        var actions: CFArray?
        if role != "AXCell", AXUIElementCopyActionNames(element, &actions) != .success || actions == nil { return nil }
        return ExcelHit(
            role: role, subrole: stringAttr(element, kAXSubroleAttribute) ?? "",
            label: readableElementLabel(element), bounds: role == "AXCell" ? rectAttr(element) : nil,
            actionable: (actions.map(CFArrayGetCount) ?? 0) > 0
        )
    }

    private static func recoverExcelCell(
        at point: CGPoint, pid: pid_t, app: AXUIElement, windowId: CGWindowID, window: AXUIElement, hit: AXUIElement?
    ) -> (cell: AXUIElement, label: String)? {
        guard ownsWindow(windowId, pid: pid), let front = NSWorkspace.shared.frontmostApplication,
              let focused = copyAttr(app, kAXFocusedWindowAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID()
        else { return nil }
        return verifiedExcelCell(
            at: point, pid: pid, frontPid: front.processIdentifier, frontBundle: front.bundleIdentifier,
            windowId: windowId, focusedWindowId: cgWindowNumber(of: focused as! AXUIElement),
            windowBounds: rectAttr(window), appHit: hit,
            topHit: {
                let system = AXUIElementCreateSystemWide()
                AXUIElementSetMessagingTimeout(system, 0.1)
                var element: AXUIElement?
                guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &element) == .success else { return nil }
                return element
            },
            same: { CFEqual($0, $1) },
            inspect: { excelHit($0, pid: pid, windowId: windowId) },
            parent: parentElement
        )
    }

    static func inspectTarget(
        pid: pid_t,
        bundleId: String,
        windowIdRaw: String?,
        point: CGPoint?
    ) -> InspectTargetPayload {
        func fail(_ code: String) -> InspectTargetPayload {
            InspectTargetPayload(
                ok: false, found: false, role: "", subrole: "", label: "",
                isButtonLike: false, isCanvasLike: false, isSecure: false,
                focusedRole: "", focusedLabel: "", defaultButtonLabel: "",
                windowTitle: "", pid: Int(pid), errorCode: code
            )
        }
        guard pid > 0, AXIsProcessTrusted() else { return fail("PERM_DENIED") }
        guard !IsSecureEventInputEnabled() else { return fail("SECURE_INPUT") }

        enableRendererAccessibilityIfNeeded(pid: pid, bundleId: bundleId)
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.35)

        let targetWid = windowIdRaw.flatMap { parseWindowId($0) }
        var chosenWin: AXUIElement?
        if let fObj = copyAttr(appEl, kAXFocusedWindowAttribute),
           CFGetTypeID(fObj) == AXUIElementGetTypeID() {
            let fWin = fObj as! AXUIElement
            if targetWid == nil || cgWindowNumber(of: fWin) == targetWid {
                chosenWin = fWin
            }
        }
        if chosenWin == nil, let wantWid = targetWid,
           let axWindows = copyAttr(appEl, kAXWindowsAttribute) as? [AXUIElement] {
            for win in axWindows {
                if cgWindowNumber(of: win) == wantWid {
                    chosenWin = win
                    break
                }
            }
        }
        let liveTitle = chosenWin.flatMap { stringAttr($0, kAXTitleAttribute) }?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        var defaultButtonLabel = ""
        if let win = chosenWin,
           let defObj = copyAttr(win, kAXDefaultButtonAttribute),
           CFGetTypeID(defObj) == AXUIElementGetTypeID() {
            defaultButtonLabel = readableElementLabel(defObj as! AXUIElement)
        }

        var focusedRole = ""
        var focusedLabel = ""
        var focusedIsSecure = false
        if let focObj = copyAttr(appEl, kAXFocusedUIElementAttribute),
           CFGetTypeID(focObj) == AXUIElementGetTypeID() {
            let focEl = focObj as! AXUIElement
            focusedRole = stringAttr(focEl, kAXRoleAttribute) ?? ""
            focusedLabel = readableElementLabel(focEl)
            // Only a key press goes to the focused element. A click asks about its own point below.
            if point == nil {
                focusedIsSecure = inSecureField(focEl, subrole: { stringAttr($0, kAXSubroleAttribute) }, parent: parentElement)
            }
            if focusedLabel.isEmpty && presentationChildRoles.contains(focusedRole) {
                var parentCur: AXUIElement? = focEl
                for _ in 0..<4 {
                    guard let el = parentCur,
                          let pObj = copyAttr(el, kAXParentAttribute),
                          CFGetTypeID(pObj) == AXUIElementGetTypeID() else { break }
                    let pEl = pObj as! AXUIElement
                    let pRole = stringAttr(pEl, kAXRoleAttribute) ?? ""
                    if buttonLikeRoles.contains(pRole) {
                        focusedRole = pRole
                        focusedLabel = readableElementLabel(pEl)
                        break
                    }
                    parentCur = pEl
                }
            }
        }

        guard let pt = point else {
            return InspectTargetPayload(
                ok: true, found: false, role: "", subrole: "", label: "",
                isButtonLike: false, isCanvasLike: false, isSecure: focusedIsSecure,
                focusedRole: focusedRole, focusedLabel: focusedLabel,
                defaultButtonLabel: defaultButtonLabel, windowTitle: liveTitle,
                pid: Int(pid), errorCode: nil
            )
        }

        var hit: AXUIElement?
        if AXUIElementCopyElementAtPosition(appEl, Float(pt.x), Float(pt.y), &hit) != .success { hit = nil }
        var startPid: pid_t = 0
        if let hit, AXUIElementGetPid(hit, &startPid) != .success || startPid != pid {
            return fail("WINDOW_MISMATCH")
        }
        var role = hit.flatMap { stringAttr($0, kAXRoleAttribute) } ?? ""
        var recoveredLabel: String?
        if ["", "AXUnknown", "AXElement"].contains(role), bundleId.lowercased() == "com.microsoft.excel",
           let wid = targetWid, let win = chosenWin,
           let recovered = recoverExcelCell(at: pt, pid: pid, app: appEl, windowId: wid, window: win, hit: hit) {
            hit = recovered.cell
            role = "AXCell"
            recoveredLabel = recovered.label
        }
        guard let start = hit else {
            return InspectTargetPayload(
                ok: true, found: false, role: "", subrole: "", label: "",
                isButtonLike: false, isCanvasLike: true, isSecure: false,
                focusedRole: focusedRole, focusedLabel: focusedLabel,
                defaultButtonLabel: defaultButtonLabel, windowTitle: liveTitle,
                pid: Int(pid), errorCode: nil
            )
        }

        var bestRole = role
        var bestSubrole = stringAttr(start, kAXSubroleAttribute) ?? ""
        var bestLabel = recoveredLabel ?? readableElementLabel(start)
        var isSecure = bestSubrole == "AXSecureTextField"
        var isButtonLike = buttonLikeRoles.contains(bestRole)

        if !isButtonLike || bestLabel.isEmpty {
            var current: AXUIElement? = start
            for _ in 0..<6 {
                guard let el = current,
                      let pObj = copyAttr(el, kAXParentAttribute),
                      CFGetTypeID(pObj) == AXUIElementGetTypeID() else { break }
                let parent = pObj as! AXUIElement
                let pRole = stringAttr(parent, kAXRoleAttribute) ?? ""
                let pSubrole = stringAttr(parent, kAXSubroleAttribute) ?? ""
                if pSubrole == "AXSecureTextField" {
                    isSecure = true
                    bestRole = pRole
                    bestSubrole = pSubrole
                    bestLabel = "Password"
                    break
                }
                if ["AXWindow", "AXApplication", "AXSheet", "AXWebArea"].contains(pRole) {
                    break
                }
                let pLabel = readableElementLabel(parent)
                if buttonLikeRoles.contains(pRole) {
                    bestRole = pRole
                    bestSubrole = pSubrole
                    if !pLabel.isEmpty { bestLabel = pLabel }
                    isButtonLike = true
                    break
                }
                if bestLabel.isEmpty && !pLabel.isEmpty && presentationChildRoles.contains(bestRole) {
                    bestLabel = pLabel
                }
                current = parent
            }
        }

        let isCanvasLike = !isButtonLike && !isSecure && (bestRole.isEmpty || canvasContainerRoles.contains(bestRole))
        return InspectTargetPayload(
            ok: true,
            found: true,
            role: bestRole,
            subrole: bestSubrole,
            label: bestLabel,
            isButtonLike: isButtonLike,
            isCanvasLike: isCanvasLike,
            isSecure: isSecure,
            focusedRole: focusedRole,
            focusedLabel: focusedLabel,
            defaultButtonLabel: defaultButtonLabel,
            windowTitle: liveTitle,
            pid: Int(pid),
            errorCode: nil
        )
    }

    private static let browserContentSkipRoles: Set<String> = [
        "AXWebArea", "AXDocument", "AXTable", "AXOutline",
        "AXList", "AXGrid", "AXSheet", "AXDialog", "AXSystemDialog",
        "AXPopover", "AXMenuBar", "AXMenu", "AXForm", "AXStaticText",
        "AXImage", "AXTextField", "AXTextArea", "AXComboBox",
    ]

    private struct FoundBrowserTab {
        let element: AXUIElement
        let index: Int
        let title: String
        let selected: Bool
        let bounds: CGRect?
    }

    private static func findAXWindow(appEl: AXUIElement, targetWid: CGWindowID) -> AXUIElement? {
        if let fObj = copyAttr(appEl, kAXFocusedWindowAttribute),
           CFGetTypeID(fObj) == AXUIElementGetTypeID() {
            let fWin = fObj as! AXUIElement
            if cgWindowNumber(of: fWin) == targetWid {
                return fWin
            }
        }
        if let axWindows = copyAttr(appEl, kAXWindowsAttribute) as? [AXUIElement] {
            for win in axWindows {
                if cgWindowNumber(of: win) == targetWid {
                    return win
                }
            }
        }
        return nil
    }

    private static func isTabElementSelected(_ el: AXUIElement) -> Bool {
        if (copyAttr(el, kAXSelectedAttribute) as? Bool) == true { return true }
        if let num = copyAttr(el, kAXValueAttribute) as? NSNumber, num.intValue == 1 { return true }
        return false
    }

    private static func findBrowserTabElements(
        axWindow: AXUIElement,
        maxNodes: Int = 600,
        maxDepth: Int = 12,
        maxDuration: CFAbsoluteTime = 0.5
    ) -> [FoundBrowserTab] {
        var queue: [(el: AXUIElement, depth: Int, inTabGroup: Bool)] = [(axWindow, 0, false)]
        var head = 0
        var visited = 0
        let deadline = CFAbsoluteTimeGetCurrent() + maxDuration
        var found: [FoundBrowserTab] = []

        while head < queue.count && visited < maxNodes && CFAbsoluteTimeGetCurrent() < deadline {
            let item = queue[head]
            head += 1
            visited += 1

            let role = stringAttr(item.el, kAXRoleAttribute) ?? ""
            let subrole = stringAttr(item.el, kAXSubroleAttribute) ?? ""
            if item.depth > 0 && (browserContentSkipRoles.contains(role) || browserContentSkipRoles.contains(subrole)) {
                continue
            }

            let isExplicitTab = role == "AXTab" || subrole == "AXTabButton"
            let isTab = isExplicitTab || (item.inTabGroup && role == "AXRadioButton")
            if isTab {
                if found.contains(where: { CFEqual($0.element, item.el) }) {
                    continue
                }
                if let enabled = copyAttr(item.el, kAXEnabledAttribute) as? Bool, !enabled {
                    continue
                }
                var title = readableElementLabel(item.el)
                if title.isEmpty, let kids = copyAttr(item.el, kAXChildrenAttribute) as? [AXUIElement] {
                    for kid in kids.prefix(6) {
                        let kidLabel = readableElementLabel(kid)
                        if !kidLabel.isEmpty {
                            title = kidLabel
                            break
                        }
                    }
                }
                if !title.isEmpty {
                    found.append(FoundBrowserTab(
                        element: item.el,
                        index: found.count,
                        title: title,
                        selected: isTabElementSelected(item.el),
                        bounds: rectAttr(item.el)
                    ))
                    if found.count >= 80 { break }
                }
                continue
            }

            if item.depth >= maxDepth { continue }
            let isTabContainer = role == "AXTabGroup" || role == "AXTabList"
            let nextInTabGroup = item.inTabGroup || isTabContainer
            var nextChildren: [AXUIElement] = []
            if isTabContainer, let axTabs = copyAttr(item.el, kAXTabsAttribute) as? [AXUIElement] {
                nextChildren.append(contentsOf: axTabs.prefix(120))
            }
            if let children = copyAttr(item.el, kAXChildrenAttribute) as? [AXUIElement] {
                for child in children.prefix(120) {
                    if !nextChildren.contains(where: { CFEqual($0, child) }) {
                        nextChildren.append(child)
                    }
                }
            }
            for child in nextChildren.prefix(140) {
                queue.append((child, item.depth + 1, nextInTabGroup))
            }
        }
        return found
    }

    private static func normalizeTabTitle(_ raw: String) -> String {
        raw.precomposedStringWithCompatibilityMapping
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
            .lowercased()
    }

    private static func stripTabDecorations(_ normalized: String) -> String {
        var s = normalized
        let statusPattern = #"\s[-–—]\s(?:audio playing|audio muted|memory saver|inactive tab|(?:camera or microphone|camera|microphone) recording|high memory usage(?:\s[-–—]\s[\d.,]+\s?[kmg]b)?)$"#
        if let range = s.range(of: statusPattern, options: .regularExpression) {
            s.removeSubrange(range)
        }
        if let unreadRange = s.range(of: #"^(?:(?:\(\d{1,4}\+?\)|\[\d{1,4}\+?\]|[•●*🔊🔇🔈🔉])\s+)+"#, options: .regularExpression) {
            s.removeSubrange(unreadRange)
        }
        if let inboxRange = s.range(of: #"^(inbox|caixa de entrada)\s+\([\d.,]{1,9}\)"#, options: .regularExpression) {
            let prefix = s[inboxRange].hasPrefix("caixa") ? "caixa de entrada" : "inbox"
            s.replaceSubrange(inboxRange, with: prefix)
        }
        return s.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func pickCandidate(_ candidates: [FoundBrowserTab], expectedIndex: Int?) -> FoundBrowserTab? {
        if candidates.count == 1 { return candidates[0] }
        if candidates.count > 1, let expectedIndex {
            let byIndex = candidates.filter { $0.index == expectedIndex }
            if byIndex.count == 1 { return byIndex[0] }
        }
        return nil
    }

    private static func matchBrowserTabElement(_ tabs: [FoundBrowserTab], expectedTitle: String, expectedIndex: Int? = nil) -> FoundBrowserTab? {
        let want = normalizeTabTitle(expectedTitle)
        guard !want.isEmpty else { return nil }
        let exact = tabs.filter { normalizeTabTitle($0.title) == want }
        if !exact.isEmpty { return pickCandidate(exact, expectedIndex: expectedIndex) }

        let wantStripped = stripTabDecorations(want)
        if !wantStripped.isEmpty {
            let strippedMatches = tabs.filter { stripTabDecorations(normalizeTabTitle($0.title)) == wantStripped }
            if !strippedMatches.isEmpty { return pickCandidate(strippedMatches, expectedIndex: expectedIndex) }
        }

        let seps = [" - ", " — ", " – "]
        let wantBase = wantStripped.isEmpty ? want : wantStripped
        let prefix = tabs.filter { tab in
            let tn = stripTabDecorations(normalizeTabTitle(tab.title))
            guard min(tn.count, wantBase.count) >= 4 else { return false }
            return seps.contains { sep in
                wantBase.hasPrefix(tn + sep) || tn.hasPrefix(wantBase + sep)
            }
        }
        return pickCandidate(prefix, expectedIndex: expectedIndex)
    }

    /// Fast top-chrome-only tab scan (~5 ms). Never enters AXWebArea or page DOM.
    static func listBrowserTabs(pid: pid_t, bundleId: String, windowIdRaw: String) -> ListBrowserTabsPayload {
        func fail(_ code: String) -> ListBrowserTabsPayload {
            ListBrowserTabsPayload(ok: false, errorCode: code, windowId: windowIdRaw, windowTitle: "", tabs: [])
        }
        guard pid > 0, AXIsProcessTrusted() else { return fail("PERM_DENIED") }
        guard !IsSecureEventInputEnabled() else { return fail("SECURE_INPUT") }
        guard let wid = parseWindowId(windowIdRaw) else { return fail("INVALID_WINDOW_ID") }
        guard ownsWindow(wid, pid: pid) else { return fail("WINDOW_NOT_FOUND") }
        if !bundleId.isEmpty,
           let liveBid = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier,
           liveBid.lowercased() != bundleId.lowercased() {
            return fail("BUNDLE_MISMATCH")
        }

        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.4)
        guard let axWin = findAXWindow(appEl: appEl, targetWid: wid) else {
            return fail("WINDOW_NOT_FOUND")
        }
        let winTitle = nonEmpty(stringAttr(axWin, kAXTitleAttribute)) ?? ""
        let rawTabs = findBrowserTabElements(axWindow: axWin)
        let payloads = rawTabs.map { tab in
            BrowserTabPayload(
                index: tab.index,
                title: tab.title,
                selected: tab.selected,
                bounds: tab.bounds.map {
                    RectPayload(x: Double($0.origin.x), y: Double($0.origin.y), width: Double($0.size.width), height: Double($0.size.height))
                }
            )
        }
        return ListBrowserTabsPayload(
            ok: true,
            errorCode: nil,
            windowId: formatWindowId(wid, template: windowIdRaw),
            windowTitle: winTitle,
            tabs: payloads
        )
    }

    /// Switches directly to a verified browser tab via AXPress (~20 ms) with guarded physical click fallback.
    static func selectBrowserTab(
        pid: pid_t,
        bundleId: String,
        windowIdRaw: String,
        expectedTitle: String,
        expectedIndex: Int? = nil,
        allowPhysical: Bool,
        dispatcher: InputDispatcher
    ) -> SelectBrowserTabPayload {
        func fail(_ code: String) -> SelectBrowserTabPayload {
            SelectBrowserTabPayload(ok: false, selected: false, title: nil, windowTitle: nil, method: nil, errorCode: code)
        }
        guard pid > 0, AXIsProcessTrusted() else { return fail("PERM_DENIED") }
        guard !IsSecureEventInputEnabled() else { return fail("SECURE_INPUT") }
        guard let wid = parseWindowId(windowIdRaw) else { return fail("INVALID_WINDOW_ID") }
        let verified = verifyWindow(windowIdRaw: windowIdRaw)
        guard verified.ok, verified.pid == Int(pid), !verified.secureInput, verified.bounds != nil else {
            return fail(verified.errorCode ?? "WINDOW_NOT_FOUND")
        }
        if !bundleId.isEmpty,
           let liveBid = verified.bundleId,
           liveBid.lowercased() != bundleId.lowercased() {
            return fail("BUNDLE_MISMATCH")
        }

        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.4)
        guard let axWin = findAXWindow(appEl: appEl, targetWid: wid) else {
            return fail("WINDOW_NOT_FOUND")
        }
        let beforeTitle = nonEmpty(stringAttr(axWin, kAXTitleAttribute)) ?? (verified.title ?? "")
        let initialTabs = findBrowserTabElements(axWindow: axWin)
        guard let matched = matchBrowserTabElement(initialTabs, expectedTitle: expectedTitle, expectedIndex: expectedIndex) else {
            return fail("TAB_NOT_FOUND")
        }
        if matched.selected {
            return SelectBrowserTabPayload(
                ok: true, selected: true, title: matched.title, windowTitle: beforeTitle,
                method: "already_selected", errorCode: nil
            )
        }

        guard !dispatcher.isCancelled() else { return fail("CANCELLED") }
        // Step 1: instant semantic AXPress (usually ~15 ms on macOS Chrome without moving the pointer).
        _ = AXUIElementPerformAction(matched.element, kAXPressAction as CFString)
        for _ in 0..<6 {
            usleep(35_000)
            let afterTitle = nonEmpty(stringAttr(axWin, kAXTitleAttribute)) ?? beforeTitle
            if isTabElementSelected(matched.element) || afterTitle != beforeTitle {
                return SelectBrowserTabPayload(
                    ok: true, selected: true, title: matched.title, windowTitle: afterTitle,
                    method: "ax_press", errorCode: nil
                )
            }
        }

        guard allowPhysical else {
            return fail("PHYSICAL_INPUT_REQUIRED")
        }

        // Step 2: focus window, re-verify exclusive focus and live tab rect, then click its center.
        _ = dispatcher.focusWindow(pid: pid, windowId: wid)
        var focusedWin: VerifyWindowPayload?
        for _ in 0..<10 {
            usleep(40_000)
            let recheck = verifyWindow(windowIdRaw: windowIdRaw)
            let bundleOk = bundleId.isEmpty || recheck.bundleId?.lowercased() == bundleId.lowercased()
            if recheck.ok && recheck.pid == Int(pid) && bundleOk && !recheck.secureInput && recheck.focused {
                focusedWin = recheck
                break
            }
        }
        guard let liveFocus = focusedWin, let liveBounds = liveFocus.bounds else {
            return fail("WINDOW_UNFOCUSED")
        }
        let liveRect = CGRect(x: liveBounds.x, y: liveBounds.y, width: liveBounds.width, height: liveBounds.height)
        guard let liveAxWin = findAXWindow(appEl: appEl, targetWid: wid) else {
            return fail("WINDOW_NOT_FOUND")
        }
        let freshTabs = findBrowserTabElements(axWindow: liveAxWin)
        guard let fresh = matchBrowserTabElement(freshTabs, expectedTitle: expectedTitle, expectedIndex: expectedIndex),
              let tabRect = fresh.bounds,
              tabRect.width >= 8, tabRect.height >= 8 else {
            return fail("TAB_NOT_FOUND")
        }
        let cx = tabRect.midX
        let cy = tabRect.midY
        // Clamp strictly inside the verified window bounds (avoid clicking the tab's right-edge close button).
        let safeX = max(tabRect.minX + 8.0, min(tabRect.maxX - 24.0, cx))
        let clickX = (safeX >= tabRect.minX && safeX <= tabRect.maxX) ? safeX : cx
        guard liveRect.contains(CGPoint(x: clickX, y: cy)) else {
            return fail("TAB_OUT_OF_BOUNDS")
        }
        guard dispatcher.mouseClick(x: clickX, y: cy, button: "left", count: 1, modifiers: []) else {
            return fail("CLICK_FAILED")
        }
        for _ in 0..<4 {
            usleep(35_000)
            let afterTitle = nonEmpty(stringAttr(liveAxWin, kAXTitleAttribute)) ?? beforeTitle
            if isTabElementSelected(fresh.element) || afterTitle != beforeTitle {
                return SelectBrowserTabPayload(
                    ok: true, selected: true, title: fresh.title, windowTitle: afterTitle,
                    method: "physical_click", errorCode: nil
                )
            }
        }
        let finalTitle = nonEmpty(stringAttr(liveAxWin, kAXTitleAttribute)) ?? (liveFocus.title ?? beforeTitle)
        return SelectBrowserTabPayload(
            ok: true, selected: true, title: fresh.title, windowTitle: finalTitle,
            method: "physical_click", errorCode: nil
        )
    }
}
