// Fast live macOS window verification, inventory, and targeted AX commit-gate inspection
// for the broker-only `unswitch-input` helper.
//
// Security invariant: cached state from NSWorkspace notifications only accelerates app metadata
// lookups — every dispatch runs a direct live check via CGWindowListCopyWindowInfo (single window ID),
// NSWorkspace.shared.frontmostApplication, and targeted AXUIElement on the target PID only.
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
        guard let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], wid) as? [[String: Any]] else {
            return nil
        }
        return list.first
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
            let role = stringAttr(win, kAXRoleAttribute) ?? ""
            let subrole = stringAttr(win, kAXSubroleAttribute) ?? ""
            let isModal = (copyAttr(win, kAXModalAttribute) as? Bool) == true
            if role == "AXSheet" || dialogSubroles.contains(subrole) || isModal {
                count += 1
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
        let isFocused = appIsFrontmost && (focusedWinId == wid || (focusedWinId == nil && axWindows.count <= 1))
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

        guard let allWin = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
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
            let alpha = (w[kCGWindowAlpha as String] as? Double) ?? 1.0
            guard alpha > 0 else { continue }
            guard let pidInt = w[kCGWindowOwnerPID as String] as? Int, pidInt > 0,
                  let widInt = w[kCGWindowNumber as String] as? UInt32, widInt > 0,
                  let bounds = cgBounds(from: w), bounds.width >= 50, bounds.height >= 50 else { continue }
            let pid = pid_t(pidInt)
            guard let app = appByPid[pid], app.activationPolicy == .regular else { continue }
            let appName = app.localizedName ?? (w[kCGWindowOwnerName as String] as? String) ?? ""
            let bid = app.bundleIdentifier ?? ""
            if let want = wantAppLower, !want.isEmpty,
               appName.lowercased() != want && bid.lowercased() != want {
                continue
            }
            let cgTitle = (w[kCGWindowName as String] as? String) ?? ""
            let isOnscreen = (w[kCGWindowIsOnscreen as String] as? Bool) ?? ((w[kCGWindowIsOnscreen as String] as? Int ?? 0) != 0)
            if seenPidOrder.insert(pid).inserted {
                pidOrder.append(pid)
            }
            cgByPid[pid, default: []].append(CGEntry(wid: widInt, bounds: bounds, cgTitle: cgTitle, isOnscreen: isOnscreen, zOrder: idx))
        }

        var collected: [(zOrder: Int, focused: Bool, payload: WindowSummaryPayload)] = []
        for pid in pidOrder {
            guard let app = appByPid[pid], let winEntries = cgByPid[pid] else { continue }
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
                }
            }
            if let fWid = focusedWinId {
                axWidSet.insert(fWid)
            }

            var seenWid = Set<CGWindowID>()
            var keptForPid: [CGEntry] = []
            for entry in winEntries {
                guard seenWid.insert(entry.wid).inserted else { continue }
                let title = nonEmpty(axTitleByWid[entry.wid]) ?? nonEmpty(entry.cgTitle) ?? ""
                if !axWidSet.isEmpty {
                    // Only expose real Accessibility windows (filters out hidden/internal CG backing windows).
                    guard axWidSet.contains(entry.wid) else { continue }
                    if !entry.isOnscreen && title.isEmpty && entry.wid != focusedWinId { continue }
                } else {
                    // AX unavailable or timed out: keep only visible on-screen windows (CGWindowName may be empty without Screen Recording).
                    guard entry.isOnscreen else { continue }
                }
                keptForPid.append(entry)
            }

            for entry in keptForPid {
                let title = nonEmpty(axTitleByWid[entry.wid]) ?? nonEmpty(entry.cgTitle) ?? ""
                let focused = pid == frontPid && (focusedWinId == entry.wid || (focusedWinId == nil && keptForPid.count == 1))
                collected.append((
                    zOrder: entry.zOrder,
                    focused: focused,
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
            return lhs.zOrder < rhs.zOrder
        }
        return collected.map(\.payload)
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
        if let focObj = copyAttr(appEl, kAXFocusedUIElementAttribute),
           CFGetTypeID(focObj) == AXUIElementGetTypeID() {
            let focEl = focObj as! AXUIElement
            focusedRole = stringAttr(focEl, kAXRoleAttribute) ?? ""
            focusedLabel = readableElementLabel(focEl)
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
                isButtonLike: false, isCanvasLike: false, isSecure: false,
                focusedRole: focusedRole, focusedLabel: focusedLabel,
                defaultButtonLabel: defaultButtonLabel, windowTitle: liveTitle,
                pid: Int(pid), errorCode: nil
            )
        }

        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(appEl, Float(pt.x), Float(pt.y), &hit) == .success,
              let start = hit else {
            return InspectTargetPayload(
                ok: true, found: false, role: "", subrole: "", label: "",
                isButtonLike: false, isCanvasLike: true, isSecure: false,
                focusedRole: focusedRole, focusedLabel: focusedLabel,
                defaultButtonLabel: defaultButtonLabel, windowTitle: liveTitle,
                pid: Int(pid), errorCode: nil
            )
        }

        var startPid: pid_t = 0
        if AXUIElementGetPid(start, &startPid) != .success || startPid != pid {
            return fail("WINDOW_MISMATCH")
        }

        var bestRole = stringAttr(start, kAXRoleAttribute) ?? ""
        var bestSubrole = stringAttr(start, kAXSubroleAttribute) ?? ""
        var bestLabel = readableElementLabel(start)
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
}
