// Shared NDJSON protocol types, macOS guardrails, and Accessibility helpers for the
// Unswitch Fast-Forward & Ghost-Text native macOS helper.
import AppKit
import ApplicationServices
import Carbon
import Darwin
import Foundation

// MARK: - NDJSON IPC Protocol

struct ObserverConfig: Codable {
    var computerUseEnabled: Bool? = false
    var promptPrepEnabled: Bool = false
    var ghostTextEnabled: Bool = false
    var paused: Bool = false
    var hotkey: String = "right-option" // "right-option" | "alt-shift-f" | "off"
    var recorderScreens: Int = 12
    var shareTypedContext: Bool = false
    var onDeviceCompletions: Bool = false
    var dictionaryCompletions: Bool = false
    var localLLMEnabled: Bool = false
    var localLLMURL: String = "http://127.0.0.1:11434/v1/completions"
    var localLLMModel: String = ""
    var extraBlockedBundleIds: [String] = []
    var ownPorts: [Int]? = nil
    var brandBundleId: String? = nil
    var brandNames: [String]? = nil
    var observationLabel: String? = nil
    var observationKeyText: String? = nil
    var observationHint: String? = nil

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerUseEnabled = try c.decodeIfPresent(Bool.self, forKey: .computerUseEnabled) ?? false
        self.promptPrepEnabled = try c.decodeIfPresent(Bool.self, forKey: .promptPrepEnabled) ?? false
        self.ghostTextEnabled = try c.decodeIfPresent(Bool.self, forKey: .ghostTextEnabled) ?? false
        self.paused = try c.decodeIfPresent(Bool.self, forKey: .paused) ?? false
        self.hotkey = try c.decodeIfPresent(String.self, forKey: .hotkey) ?? "right-option"
        self.recorderScreens = try c.decodeIfPresent(Int.self, forKey: .recorderScreens) ?? 12
        self.shareTypedContext = try c.decodeIfPresent(Bool.self, forKey: .shareTypedContext) ?? false
        self.onDeviceCompletions = try c.decodeIfPresent(Bool.self, forKey: .onDeviceCompletions) ?? false
        self.dictionaryCompletions = try c.decodeIfPresent(Bool.self, forKey: .dictionaryCompletions) ?? false
        self.localLLMEnabled = try c.decodeIfPresent(Bool.self, forKey: .localLLMEnabled) ?? false
        // localLLMURL, ownPorts, brandBundleId and brandNames are strictly broker-policy owned (`ObserverPolicy.apply`).
        self.localLLMModel = try c.decodeIfPresent(String.self, forKey: .localLLMModel) ?? ""
        self.extraBlockedBundleIds = try c.decodeIfPresent([String].self, forKey: .extraBlockedBundleIds) ?? []
        self.observationLabel = try c.decodeIfPresent(String.self, forKey: .observationLabel)
        self.observationKeyText = try c.decodeIfPresent(String.self, forKey: .observationKeyText)
        self.observationHint = try c.decodeIfPresent(String.self, forKey: .observationHint)
    }
}

// The broker supplies these upper bounds once, outside the runtime-controlled command stream.
struct ObserverPolicy: Decodable {
    var desktop: Bool
    var prompt: Bool
    var typed: Bool
    var ghost: Bool
    var endpoint: String
    var blocked: [String]
    var ownPorts: [Int]
    var brandBundleId: String?
    var brandNames: [String]?

    func apply(_ input: ObserverConfig) -> ObserverConfig {
        var next = input
        next.computerUseEnabled = desktop && input.computerUseEnabled == true
        next.promptPrepEnabled = prompt && input.promptPrepEnabled
        next.shareTypedContext = next.promptPrepEnabled && typed && input.shareTypedContext
        next.ghostTextEnabled = ghost && input.ghostTextEnabled
        next.localLLMEnabled = next.ghostTextEnabled && input.localLLMEnabled && !endpoint.isEmpty
        next.localLLMURL = endpoint
        next.extraBlockedBundleIds = Array(Set(blocked + input.extraBlockedBundleIds))
        next.ownPorts = ownPorts
        next.brandBundleId = brandBundleId
        next.brandNames = brandNames
        next.recorderScreens = min(max(input.recorderScreens, 6), 20)
        return next
    }
}
struct IncomingCommand: Decodable {
    let id: String?
    let cmd: String
    let config: ObserverConfig?
    let seconds: Int?
    let maxSide: Int?
    let untilMs: Double?
    let leaseId: String?
    let kind: String?
    let kinds: [String]?
    let active: Bool?
    let label: String?
    let escHint: String?
    let windowId: UInt32?
    let app: String?
    let bundleId: String?
    let minimized: Bool?
    let bringToFront: Bool?
}

struct RecordedScreenDTO: Codable {
    let time: Int64
    let app: String
    let bundleId: String
    let window: String
    let text: String
    let keyframeJpegBase64: String?
    let keyframeTrigger: String?
    let clickX: Double?
    let clickY: Double?

    init(
        time: Int64,
        app: String,
        bundleId: String,
        window: String,
        text: String,
        keyframeJpegBase64: String? = nil,
        keyframeTrigger: String? = nil,
        clickX: Double? = nil,
        clickY: Double? = nil
    ) {
        self.time = time
        self.app = app
        self.bundleId = bundleId
        self.window = window
        self.text = text
        self.keyframeJpegBase64 = keyframeJpegBase64
        self.keyframeTrigger = keyframeTrigger
        self.clickX = clickX
        self.clickY = clickY
    }
}

struct ActivityEventDTO: Codable {
    let time: Int64
    let kind: String
    let app: String
    let bundleId: String?
    let window: String?
    let detail: String
}

struct PermissionsDTO: Codable {
    let accessibility: Bool
    let screenRecording: Bool
    let inputMonitoring: Bool
    let secureInput: Bool
    let onDeviceModelAvailable: Bool
    let frontmostApp: String
    let frontmostBundleId: String
    let bufferedScreens: Int
    let bufferedEvents: Int
    let observing: Bool
    let responsibleAppName: String
    let responsibleAppPath: String
    let eventTapActive: Bool
    let eventTapMode: String
    let macOSMajorVersion: Int
}

// MARK: - Process Attribution (macOS TCC Responsible App)

enum ProcessAttribution {
    /**
     * Resolves the macOS application bundle that System Settings -> Privacy & Security attributes
     * Accessibility / Screen Recording / Input Monitoring permissions to for this process.
     * - Packaged app (`UNSWITCH_APP_PATH`): "Unswitch"
     * - Dev launch from Terminal / iTerm / VS Code / Cursor / Ghostty / Warp: outermost enclosing `.app`
     */
    static func responsibleApp() -> (name: String, path: String) {
        if let envApp = ProcessInfo.processInfo.environment["UNSWITCH_APP_PATH"], !envApp.isEmpty {
            let clean = envApp.hasSuffix("/") ? String(envApp.dropLast()) : envApp
            return (displayName(forAppPath: clean) ?? "Unswitch", clean)
        }

        var pid = getpid()
        var bestAppPath: String? = nil
        var bestAppName: String? = nil
        var visited = Set<pid_t>()

        for _ in 0..<24 {
            if pid <= 1 || visited.contains(pid) { break }
            visited.insert(pid)

            if let execPath = executablePath(for: pid), let appPath = outermostAppBundlePath(from: execPath) {
                bestAppPath = appPath
                bestAppName = displayName(forAppPath: appPath)
            } else if let running = NSRunningApplication(processIdentifier: pid),
                      let url = running.bundleURL,
                      url.pathExtension == "app" {
                bestAppPath = url.path
                bestAppName = running.localizedName ?? displayName(forAppPath: url.path)
            }

            guard let parent = parentPid(of: pid), parent > 1, parent != pid else { break }
            pid = parent
        }

        if let bestAppPath {
            return (bestAppName ?? URL(fileURLWithPath: bestAppPath).deletingPathExtension().lastPathComponent, bestAppPath)
        }

        let selfPath = executablePath(for: getpid()) ?? CommandLine.arguments.first ?? "unswitch-observer"
        let selfName = URL(fileURLWithPath: selfPath).lastPathComponent
        return (selfName, selfPath)
    }

    private static func parentPid(of pid: pid_t) -> pid_t? {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.stride)
        let res = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size)
        guard res == size else { return nil }
        return pid_t(info.pbi_ppid)
    }

    private static func executablePath(for pid: pid_t) -> String? {
        var buf = [CChar](repeating: 0, count: 4096)
        let len = proc_pidpath(pid, &buf, UInt32(buf.count))
        guard len > 0 else { return nil }
        return String(cString: buf)
    }

    private static func outermostAppBundlePath(from path: String) -> String? {
        guard let range = path.range(of: ".app/") else {
            return path.hasSuffix(".app") ? path : nil
        }
        return String(path[..<range.lowerBound]) + ".app"
    }

    private static func displayName(forAppPath path: String) -> String? {
        if let bundle = Bundle(path: path) {
            if let display = bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String, !display.isEmpty {
                return display
            }
            if let name = bundle.object(forInfoDictionaryKey: "CFBundleName") as? String, !name.isEmpty {
                return name
            }
        }
        let stem = URL(fileURLWithPath: path).deletingPathExtension().lastPathComponent
        return stem.isEmpty ? nil : stem
    }
}

final class StdoutEmitter: @unchecked Sendable {
    private static let lock = NSLock()
    private static let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.outputFormatting = []
        return e
    }()

    private static func writeFramed(_ data: Data) {
        var framed = data
        framed.append(0x0A)
        try? FileHandle.standardOutput.write(contentsOf: framed)
    }

    static func send(_ payload: [String: Any]) {
        lock.lock()
        defer { lock.unlock() }
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []) else { return }
        writeFramed(data)
    }

    static func sendEncodable<T: Encodable>(_ value: T) {
        lock.lock()
        defer { lock.unlock() }
        guard let data = try? encoder.encode(value) else { return }
        writeFramed(data)
    }
}

// MARK: - Guardrails

enum NativeGuardrails {
    // Must list the same bundle IDs (lowercased) as DEFAULT_BLOCKED_BUNDLE_IDS in core/guardrails.ts.
    // tests/security-remediations.test.ts parses this literal and fails when the two drift.
    static let defaultBlockedBundleIDs: Set<String> = [
        "com.apple.keychainaccess",
        "com.apple.passwords",
        "com.1password.1password",
        "com.agilebits.onepassword7",
        "com.bitwarden.desktop",
        "com.lastpass.lastpass",
        "com.dashlane.dashlane",
        "org.keepassxc.keepassxc",
        "ch.protonmail.pass",
        "me.proton.pass.electron",
        "com.callpod.keeper.mac",
        "in.sinew.enpass-desktop",
        "com.nordpass.macos.nordpass",
        "com.strongboxsafe.strongbox",
        "com.hicknhacksoftware.macpass",
        "com.siber.roboform",
        "com.authy.authy-mac",
        "com.apple.screensharing",
        "com.utmapp.utm",
        "com.docker.docker",
        "com.apple.systempreferences",
        "com.apple.securityagent",
        "com.apple.usernotificationcenter",
        "com.apple.coreservicesuiagent",
        "com.apple.universalaccessauthwarn",
        "com.apple.systemevents",
        "com.apple.installer",
        "com.apple.coreauthui",
        "com.apple.localauthentication.uiagent",
        "com.apple.osascript",
        "com.apple.loginwindow",
        "com.apple.activitymonitor",
        "com.apple.terminal",
        "com.googlecode.iterm2",
        "dev.warp.warp-stable",
        "dev.warp.warp-preview",
        "com.mitchellh.ghostty",
        "org.alacritty",
        "net.kovidgoyal.kitty",
        "com.github.wez.wezterm",
        "co.zeit.hyper",
        "com.apple.scripteditor2",
        "com.apple.automator",
        "com.apple.shortcuts",
        "com.raycast.macos",
        "com.runningwithcrayons.alfred",
        "com.runningwithcrayons.alfred-preferences",
        "com.apple.spotlight",
        "com.unswitch.app",
    ]

    // Must list the same bundle IDs (lowercased) as TERMINAL_EXCLUDE_BUNDLE_IDS in core/guardrails.ts.
    static let terminalBundleIDs: Set<String> = [
        "com.apple.terminal",
        "com.googlecode.iterm2",
        "dev.warp.warp-stable",
        "dev.warp.warp-preview",
        "com.mitchellh.ghostty",
        "org.alacritty",
        "net.kovidgoyal.kitty",
        "com.github.wez.wezterm",
        "co.zeit.hyper",
    ]

    static let chromiumBundleIDs: Set<String> = [
        "com.google.chrome",
        "com.google.chrome.beta",
        "com.google.chrome.dev",
        "com.google.chrome.canary",
        "com.brave.browser",
        "com.brave.browser.beta",
        "com.brave.browser.nightly",
        "com.microsoft.edgemac",
        "com.microsoft.edgemac.beta",
        "com.microsoft.edgemac.dev",
        "company.thebrowser.browser",
        "company.thebrowser.dia",
        "com.vivaldi.vivaldi",
        "com.operasoftware.opera",
        "com.operasoftware.operagx",
        "org.chromium.chromium",
        "ai.perplexity.comet",
    ]

    static let chromiumAppShimPrefixes: [String] = [
        "com.google.chrome.app.",
        "com.google.chrome.canary.app.",
        "com.google.chrome.beta.app.",
        "com.google.chrome.dev.app.",
        "com.brave.browser.app.",
        "com.microsoft.edgemac.app.",
    ]

    static let browserBundleIDs: Set<String> = Set(chromiumBundleIDs).union([
        "com.apple.safari",
        "com.apple.safaritechnologypreview",
        "org.mozilla.firefox",
        "org.mozilla.firefoxdeveloperedition",
        "org.mozilla.nightly",
        "com.kagi.kagimacos",
        "app.zen-browser.zen",
        "com.sigmaos.sigmaos.macos",
        "com.duckduckgo.macos.browser",
    ])

    static let concealedPasteboardTypes: [NSPasteboard.PasteboardType] = [
        NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType"),
        NSPasteboard.PasteboardType("org.nspasteboard.TransientType"),
        NSPasteboard.PasteboardType("com.agilebits.onepassword"),
    ]

    static let defaultBlockedAppNames: Set<String> = [
        "keychain access",
        "passwords",
        "1password",
        "bitwarden",
        "lastpass",
        "dashlane",
        "keepassxc",
        "proton pass",
        "keeper",
        "enpass",
        "nordpass",
        "strongbox",
        "macpass",
        "roboform",
        "authy",
        "screen sharing",
        "utm",
        "docker",
        "docker desktop",
        "system settings",
        "system preferences",
        "securityagent",
        "usernotificationcenter",
        "coreservicesuiagent",
        "universalaccessauthwarn",
        "system events",
        "installer",
        "coreauthui",
        "osascript",
        "loginwindow",
        "activity monitor",
        "terminal",
        "iterm",
        "iterm2",
        "warp",
        "ghostty",
        "alacritty",
        "kitty",
        "wezterm",
        "hyper",
        "script editor",
        "automator",
        "shortcuts",
        "unswitch",
        "ajustes do sistema",
        "preferências do sistema",
        "acesso às chaves",
        "senhas",
        "monitor de atividade",
        "editor de scripts",
        "atalhos",
        "instalador",
        "raycast",
        "alfred",
        "spotlight",
        "powershell",
        "pwsh",
        "command prompt",
        "cmd",
        "windows terminal",
        "gnome-terminal",
        "konsole",
        "xfce4-terminal",
        "xterm",
        "tilix",
        "foot",
    ]

    private static let cardRegex = try! NSRegularExpression(pattern: #"\b\d(?:[ -]?\d){12,18}\b"#)
    private static let leadingTabDecorationRegex = try! NSRegularExpression(
        pattern: #"^(?:(?:\(\d+\)|\[\d+\]|[•●🔊🔇🔈🔉])\s+)+"#,
        options: []
    )
    private static let brandLock = NSLock()
    private static var _brandBundleId: String = "com.unswitch.app"
    private static var _brandNames: [String] = ["unswitch"]
    private static var _brandRegexes: [NSRegularExpression] = [
        Self.makeBrandTitleRegex("unswitch")!,
    ]

    private static func makeBrandTitleRegex(_ name: String) -> NSRegularExpression? {
        let escaped = NSRegularExpression.escapedPattern(for: name)
        return try? NSRegularExpression(
            pattern: "^" + escaped + #"(?:$|[—–|:·•]|\s+(?:—|–|\||·|•|:|\(|-(?:\s|$)))"#,
            options: [.caseInsensitive]
        )
    }

    /** Updates dynamic brand tokens from broker policy so renamed forks keep own-window protection. */
    static func configureBrand(bundleId: String?, names: [String]?) {
        brandLock.withLock {
            if let b = bundleId?.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !b.isEmpty {
                _brandBundleId = b
            }
            if let list = names {
                let clean = Array(Set(list.map { $0.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }))
                if !clean.isEmpty {
                    _brandNames = clean
                    _brandRegexes = clean.compactMap(Self.makeBrandTitleRegex)
                }
            }
        }
    }

    private static func normalizeAppName(_ raw: String) -> String {
        var name = raw.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines)
        while name.hasSuffix("/") || name.hasSuffix("\\") { name.removeLast() }
        if let idx = name.lastIndex(where: { $0 == "/" || $0 == "\\" }) {
            name = String(name[name.index(after: idx)...])
        }
        name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        while name.lowercased().hasSuffix(".app") {
            name = String(name.dropLast(4)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return name.lowercased()
    }

    private static func ownPortSet(_ ownPorts: [Int]?) -> Set<Int> {
        let base = (ownPorts?.isEmpty == false) ? ownPorts! : [8787, 5173]
        var set = Set(base.filter { $0 > 0 })
        if set.isEmpty { set = [8787, 5173] }
        if let envPort = ProcessInfo.processInfo.environment["UNSWITCH_PORT"], let p = Int(envPort), p > 0 { set.insert(p) }
        if let envWeb = ProcessInfo.processInfo.environment["UNSWITCH_WEB_PORT"], let p = Int(envWeb), p > 0 { set.insert(p) }
        return set
    }

    static func isUnswitchWindowTitle(_ title: String?, ownPorts: [Int]? = nil) -> Bool {
        guard let raw = title?.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return false }
        let lower = raw.lowercased()
        for port in ownPortSet(ownPorts) {
            if lower.contains("localhost:\(port)") || lower.contains("127.0.0.1:\(port)") || lower.contains("[::1]:\(port)") {
                return true
            }
        }
        let fullRange = NSRange(raw.startIndex..<raw.endIndex, in: raw)
        let stripped = leadingTabDecorationRegex.stringByReplacingMatches(in: raw, options: [], range: fullRange, withTemplate: "")
        let strippedRange = NSRange(stripped.startIndex..<stripped.endIndex, in: stripped)
        let regexes = brandLock.withLock { _brandRegexes }
        for re in regexes {
            if re.firstMatch(in: stripped, options: [], range: strippedRange) != nil { return true }
        }
        return false
    }

    static func isBlocked(_ bundleId: String?, appName: String? = nil, extra: [String]) -> Bool {
        let (brandBundle, brandNames) = brandLock.withLock { (_brandBundleId, _brandNames) }
        if let raw = bundleId?.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !raw.isEmpty {
            if raw == brandBundle || defaultBlockedBundleIDs.contains(raw) { return true }
            if extra.contains(where: { $0.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == raw }) { return true }
        }
        if let appRaw = appName {
            let trimmedLower = appRaw.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if !trimmedLower.isEmpty {
                if trimmedLower == brandBundle || defaultBlockedBundleIDs.contains(trimmedLower) { return true }
                if extra.contains(where: { $0.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == trimmedLower }) { return true }
            }
            let norm = normalizeAppName(appRaw)
            if !norm.isEmpty {
                if brandNames.contains(where: { norm == $0 || norm.hasPrefix("\($0) ") }) { return true }
                if defaultBlockedAppNames.contains(where: { norm == $0 || norm.hasPrefix("\($0) ") }) { return true }
                if extra.contains(where: { normalizeAppName($0) == norm }) { return true }
            }
        }
        return false
    }

    static func isTerminal(_ bundleId: String?) -> Bool {
        guard let raw = bundleId?.precomposedStringWithCompatibilityMapping.lowercased() else { return false }
        return terminalBundleIDs.contains(raw)
    }

    static func isChromium(_ bundleId: String?) -> Bool {
        guard let raw = bundleId?.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !raw.isEmpty else {
            return false
        }
        if chromiumBundleIDs.contains(raw) { return true }
        return chromiumAppShimPrefixes.contains(where: { raw.hasPrefix($0) })
    }

    static func isBrowser(_ bundleId: String?) -> Bool {
        guard let raw = bundleId?.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !raw.isEmpty else {
            return false
        }
        return browserBundleIDs.contains(raw) || isChromium(raw)
    }

    static func isUnswitchApp(_ bundleId: String?, appName: String? = nil) -> Bool {
        let (brandBundle, brandNames) = brandLock.withLock { (_brandBundleId, _brandNames) }
        if let raw = bundleId?.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !raw.isEmpty,
           raw == brandBundle {
            return true
        }
        if let appRaw = appName {
            let trimmedLower = appRaw.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if !trimmedLower.isEmpty && trimmedLower == brandBundle {
                return true
            }
            let norm = normalizeAppName(appRaw)
            if !norm.isEmpty && brandNames.contains(where: { norm == $0 || norm.hasPrefix("\($0) ") }) {
                return true
            }
        }
        return false
    }

    static func isSecureInputEnabled() -> Bool {
        return IsSecureEventInputEnabled()
    }

    static func scrubCardNumbers(_ text: String) -> String {
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return cardRegex.stringByReplacingMatches(in: text, options: [], range: range, withTemplate: "[number]")
    }

    static let maxCompletionChars = 120

    static func sanitizeCompletion(_ raw: String, maxChars: Int = maxCompletionChars) -> String {
        var scalars: [UnicodeScalar] = []
        scalars.reserveCapacity(min(raw.unicodeScalars.count, maxChars))
        for scalar in raw.unicodeScalars {
            let v = scalar.value
            // Stop at any line/paragraph separator (LF, CR, NEL, LS, PS).
            if v == 0x0A || v == 0x0D || v == 0x85 || v == 0x2028 || v == 0x2029 {
                break
            }
            // Strip C0/DEL/C1 controls and Unicode format/separator/control/private-use/unassigned scalars
            // (including BiDi overrides and zero-width invisible characters).
            if v < 0x20 || v == 0x7F || (v >= 0x80 && v <= 0x9F) {
                continue
            }
            switch scalar.properties.generalCategory {
            case .control, .format, .lineSeparator, .paragraphSeparator, .privateUse, .unassigned:
                continue
            default:
                scalars.append(scalar)
            }
        }
        return String(String(String.UnicodeScalarView(scalars)).prefix(max(0, maxChars)))
    }

    static func isLoopbackURL(_ raw: String, ownPorts: [Int]? = nil) -> URL? {
        guard let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = url.scheme?.lowercased(), (scheme == "http" || scheme == "https"),
              url.user == nil, url.password == nil,
              let host = url.host?.lowercased(), !host.hasSuffix(".") else {
            return nil
        }
        guard host == "127.0.0.1" || host == "localhost" || host == "::1" else { return nil }
        let port = url.port ?? (scheme == "https" ? 443 : 80)
        if ownPortSet(ownPorts).contains(port) { return nil }
        return url
    }
}

// MARK: - Accessibility & Geometry Helpers

enum AXHelper {
    static func copyAttr(_ element: AXUIElement, _ attr: String) -> AnyObject? {
        var value: AnyObject?
        let err = AXUIElementCopyAttributeValue(element, attr as CFString, &value)
        return err == .success ? value : nil
    }

    static func stringAttr(_ element: AXUIElement, _ attr: String) -> String? {
        copyAttr(element, attr) as? String
    }

    static func frontmostWindowTitle(pid: pid_t) -> String {
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.05)
        let winObj = copyAttr(appEl, kAXFocusedWindowAttribute) ?? copyAttr(appEl, kAXMainWindowAttribute)
        guard let winObj, CFGetTypeID(winObj) == AXUIElementGetTypeID() else {
            return ""
        }
        return stringAttr(winObj as! AXUIElement, kAXTitleAttribute) ?? ""
    }

    static func rectAttr(_ element: AXUIElement) -> CGRect? {
        guard let posVal = copyAttr(element, kAXPositionAttribute),
              let sizeVal = copyAttr(element, kAXSizeAttribute),
              CFGetTypeID(posVal) == AXValueGetTypeID(),
              CFGetTypeID(sizeVal) == AXValueGetTypeID() else {
            return nil
        }
        var pt = CGPoint.zero
        var sz = CGSize.zero
        guard AXValueGetValue(posVal as! AXValue, .cgPoint, &pt),
              AXValueGetValue(sizeVal as! AXValue, .cgSize, &sz),
              sz.width > 1, sz.height > 1 else {
            return nil
        }
        return CGRect(origin: pt, size: sz)
    }

    struct SecureFieldScanResult: Equatable {
        enum Coverage: String, Equatable {
            case complete
            case ambiguousWindow
            case missingRoot
            case unreadableSecureBounds
            case budgetExceeded
            case depthExceeded
            case childrenTruncated
            case accessibilityUnavailable
        }

        let rects: [CGRect]
        let coverage: Coverage
        var unredactedSecureField: Bool { coverage != .complete }
    }

    struct AXWindowCandidate: Equatable {
        let title: String
        let frame: CGRect?
    }

    enum WindowMatchOutcome<T> {
        case matched(T)
        case missing
        case ambiguous
    }

    struct SecureScanAdapter<Node> {
        let isSecureField: (Node) -> Bool
        let bounds: (Node) -> CGRect?
        let role: (Node) -> String
        let children: (Node, _ role: String) -> [Node]?
        let searchWebAreaTextFields: ((Node) -> [Node]?)?
        let now: () -> Date

        init(
            isSecureField: @escaping (Node) -> Bool,
            bounds: @escaping (Node) -> CGRect?,
            role: @escaping (Node) -> String,
            children: @escaping (Node, _ role: String) -> [Node]?,
            searchWebAreaTextFields: ((Node) -> [Node]?)? = nil,
            now: @escaping () -> Date = { Date() }
        ) {
            self.isSecureField = isSecureField
            self.bounds = bounds
            self.role = role
            self.children = children
            self.searchWebAreaTextFields = searchWebAreaTextFields
            self.now = now
        }
    }

    struct FrontmostWindowInfo {
        let title: String
        let frame: CGRect?
        let windowID: CGWindowID
        let secureRects: [CGRect]
        let secureCoverage: SecureFieldScanResult.Coverage
        let focusedIsUnswitch: Bool
        var unredactedSecureField: Bool { secureCoverage != .complete }
    }

    private static let nonFormLeafRoles: Set<String> = [
        "AXStaticText",
        "AXImage",
        "AXButton",
        "AXCheckBox",
        "AXRadioButton",
        "AXScrollBar",
        "AXMenuBar",
        "AXMenu",
        "AXMenuItem",
        "AXToolbar",
        "AXRuler",
        "AXSlider",
        "AXProgressIndicator",
        "AXHeading",
        "AXColumn",
        "AXSplitter",
        "AXGrowArea",
        "AXPopUpButton",
        "AXDisclosureTriangle",
        "AXTab",
        "AXListMarker",
    ]

    private static let virtualizedContainerRoles: Set<String> = [
        "AXTable",
        "AXOutline",
        "AXList",
        "AXGrid",
        "AXSpreadsheet",
        "AXScrollArea",
    ]

    private static func isSubstantialWindowFrame(_ frame: CGRect?) -> Bool {
        guard let frame,
              frame.origin.x.isFinite, frame.origin.y.isFinite,
              frame.width >= 240, frame.height >= 160,
              frame.width <= 32768, frame.height <= 32768 else {
            return false
        }
        return true
    }

    private static func framesWithinTolerance(_ a: CGRect, _ b: CGRect, tol: CGFloat = 8) -> Bool {
        abs(a.origin.x - b.origin.x) <= tol &&
        abs(a.origin.y - b.origin.y) <= tol &&
        abs(a.size.width - b.size.width) <= tol &&
        abs(a.size.height - b.size.height) <= tol
    }

    private static func titlesLooselyMatch(_ a: String, _ b: String) -> Bool {
        let na = a.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let nb = b.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !na.isEmpty, !nb.isEmpty else { return false }
        return na == nb || na.contains(nb) || nb.contains(na)
    }

    private static func frontmostCGWindow(
        pid: pid_t,
        preferredFrame: CGRect? = nil,
        preferredTitle: String? = nil
    ) -> (windowID: CGWindowID, title: String, frame: CGRect)? {
        guard pid > 0,
              let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return nil
        }
        var candidates: [(windowID: CGWindowID, title: String, frame: CGRect)] = []
        for entry in list {
            guard let ownerPid = entry[kCGWindowOwnerPID as String] as? Int, ownerPid == Int(pid) else { continue }
            let layer = entry[kCGWindowLayer as String] as? Int ?? -1
            guard layer == 0 else { continue }
            let alpha = entry[kCGWindowAlpha as String] as? Double ?? 1.0
            guard alpha > 0 else { continue }
            guard let num = entry[kCGWindowNumber as String] as? Int, num > 0 else { continue }
            guard let boundsRaw = entry[kCGWindowBounds as String],
                  let frame = CGRect(dictionaryRepresentation: boundsRaw as! CFDictionary),
                  isSubstantialWindowFrame(frame) else { continue }
            let title = (entry[kCGWindowName as String] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            candidates.append((windowID: CGWindowID(num), title: title, frame: frame))
        }
        let normPreferredTitle = preferredTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if let preferredFrame {
            let frameMatches = candidates.filter { framesWithinTolerance($0.frame, preferredFrame, tol: 8) }
            if frameMatches.count == 1 {
                return frameMatches[0]
            }
            if frameMatches.count > 1 {
                if !normPreferredTitle.isEmpty {
                    if let exact = frameMatches.first(where: { $0.title == normPreferredTitle }) {
                        return exact
                    }
                    if let loose = frameMatches.first(where: { titlesLooselyMatch($0.title, normPreferredTitle) }) {
                        return loose
                    }
                }
                return frameMatches[0]
            }
        }
        if !normPreferredTitle.isEmpty {
            if let exact = candidates.first(where: { $0.title == normPreferredTitle }) {
                return exact
            }
            if let loose = candidates.first(where: { titlesLooselyMatch($0.title, normPreferredTitle) }) {
                return loose
            }
        }
        return candidates.first
    }

    static func selectMatchingWindow<T>(
        candidates: [(item: T, title: String, frame: CGRect?)],
        targetTitle: String?,
        targetFrame: CGRect?
    ) -> WindowMatchOutcome<T> {
        guard !candidates.isEmpty else { return .missing }
        let normTitle = targetTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if let wf = targetFrame {
            let frameMatches = candidates.filter { cand in
                guard let f = cand.frame else { return false }
                return framesWithinTolerance(f, wf, tol: 8)
            }
            if frameMatches.count == 1 {
                return .matched(frameMatches[0].item)
            }
            if frameMatches.count > 1 {
                if !normTitle.isEmpty {
                    let exactTitleMatches = frameMatches.filter {
                        $0.title.trimmingCharacters(in: .whitespacesAndNewlines) == normTitle
                    }
                    if exactTitleMatches.count == 1 {
                        return .matched(exactTitleMatches[0].item)
                    }
                    if exactTitleMatches.isEmpty {
                        // Multi-profile browsers (e.g. Chrome) often append " - Google Chrome - <Profile>"
                        // to AXWindow titles while SCWindow/CGWindow titles omit the suffix.
                        let looseTitleMatches = frameMatches.filter { titlesLooselyMatch($0.title, normTitle) }
                        if looseTitleMatches.count == 1 {
                            return .matched(looseTitleMatches[0].item)
                        }
                    }
                }
                return .ambiguous
            }
        }
        if !normTitle.isEmpty {
            let exactTitleMatches = candidates.filter {
                $0.title.trimmingCharacters(in: .whitespacesAndNewlines) == normTitle
            }
            if exactTitleMatches.count == 1 { return .matched(exactTitleMatches[0].item) }
            if exactTitleMatches.count > 1 { return .ambiguous }
            let looseTitleMatches = candidates.filter { titlesLooselyMatch($0.title, normTitle) }
            if looseTitleMatches.count == 1 { return .matched(looseTitleMatches[0].item) }
            if looseTitleMatches.count > 1 { return .ambiguous }
        }
        return .missing
    }

    static func frontmostWindowInfo(pid: pid_t, bundleId: String = "", appName: String = "", ownPorts: [Int]? = nil) -> FrontmostWindowInfo {
        let trusted = AXIsProcessTrusted()
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.15)
        let focusedObj = trusted ? copyAttr(appEl, kAXFocusedWindowAttribute) : nil
        let mainObj = trusted ? copyAttr(appEl, kAXMainWindowAttribute) : nil

        let focusedWin: AXUIElement? = (focusedObj != nil && CFGetTypeID(focusedObj!) == AXUIElementGetTypeID()) ? (focusedObj as! AXUIElement) : nil
        let mainWin: AXUIElement? = (mainObj != nil && CFGetTypeID(mainObj!) == AXUIElementGetTypeID()) ? (mainObj as! AXUIElement) : nil

        let focusedTitle = focusedWin.flatMap { stringAttr($0, kAXTitleAttribute) }?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let focusedFrame = focusedWin.flatMap { rectAttr($0) }
        if !focusedTitle.isEmpty && NativeGuardrails.isUnswitchWindowTitle(focusedTitle, ownPorts: ownPorts) {
            return FrontmostWindowInfo(
                title: focusedTitle,
                frame: focusedFrame,
                windowID: 0,
                secureRects: [],
                secureCoverage: .complete,
                focusedIsUnswitch: true
            )
        }

        let mainTitle = mainWin.flatMap { stringAttr($0, kAXTitleAttribute) }?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let mainFrame = mainWin.flatMap { rectAttr($0) }
        if !mainTitle.isEmpty && NativeGuardrails.isUnswitchWindowTitle(mainTitle, ownPorts: ownPorts) && chosenPrefersMain(focusedFrame: focusedFrame, mainFrame: mainFrame) {
            return FrontmostWindowInfo(
                title: mainTitle,
                frame: mainFrame,
                windowID: 0,
                secureRects: [],
                secureCoverage: .complete,
                focusedIsUnswitch: true
            )
        }

        // Prefer the substantial document/main window if focus briefly rests in a tiny palette or formula autocomplete popup.
        let chosenWin: AXUIElement?
        let axTitle: String
        let axFrame: CGRect?
        if focusedWin != nil && (isSubstantialWindowFrame(focusedFrame) || !isSubstantialWindowFrame(mainFrame)) {
            chosenWin = focusedWin
            axTitle = focusedTitle
            axFrame = focusedFrame
        } else if mainWin != nil {
            chosenWin = mainWin
            axTitle = mainTitle
            axFrame = mainFrame
        } else {
            chosenWin = nil
            axTitle = ""
            axFrame = nil
        }

        let cg = frontmostCGWindow(
            pid: pid,
            preferredFrame: isSubstantialWindowFrame(axFrame) ? axFrame : nil,
            preferredTitle: axTitle.isEmpty ? nil : axTitle
        )
        let resolvedFrame: CGRect? = isSubstantialWindowFrame(axFrame) ? axFrame : (cg?.frame ?? axFrame)
        let cgTitle = cg?.title ?? ""
        let fallbackNativeTitle = (!NativeGuardrails.isBrowser(bundleId) && resolvedFrame != nil)
            ? appName.trimmingCharacters(in: .whitespacesAndNewlines)
            : ""
        let resolvedTitle = !axTitle.isEmpty ? axTitle : (!cgTitle.isEmpty ? cgTitle : fallbackNativeTitle)
        if !resolvedTitle.isEmpty && NativeGuardrails.isUnswitchWindowTitle(resolvedTitle, ownPorts: ownPorts) {
            return FrontmostWindowInfo(
                title: resolvedTitle,
                frame: resolvedFrame,
                windowID: 0,
                secureRects: [],
                secureCoverage: .complete,
                focusedIsUnswitch: true
            )
        }

        guard trusted else {
            return FrontmostWindowInfo(
                title: resolvedTitle,
                frame: resolvedFrame,
                windowID: cg?.windowID ?? 0,
                secureRects: [],
                secureCoverage: .accessibilityUnavailable,
                focusedIsUnswitch: false
            )
        }

        let scan = collectSecureFieldRects(appElement: appEl, root: chosenWin, windowFrame: resolvedFrame)
        return FrontmostWindowInfo(
            title: resolvedTitle,
            frame: resolvedFrame,
            windowID: cg?.windowID ?? 0,
            secureRects: scan.rects,
            secureCoverage: scan.coverage,
            focusedIsUnswitch: false
        )
    }

    private static func chosenPrefersMain(focusedFrame: CGRect?, mainFrame: CGRect?) -> Bool {
        !isSubstantialWindowFrame(focusedFrame) && isSubstantialWindowFrame(mainFrame)
    }

    /**
     * Collects visible `AXSecureTextField` bounding rectangles and explicit scan coverage for a
     * specific PID and window, requiring unambiguous AX window selection and complete BFS traversal.
     */
    static func collectSecureFieldRects(pid: pid_t, windowTitle: String?, windowFrame: CGRect?) -> SecureFieldScanResult {
        guard pid > 0, AXIsProcessTrusted() else {
            return SecureFieldScanResult(rects: [], coverage: .accessibilityUnavailable)
        }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.15)

        var chosenWin: AXUIElement?
        if let axWindows = copyAttr(appEl, kAXWindowsAttribute) as? [AXUIElement], !axWindows.isEmpty {
            let candidates = axWindows.map { win in
                (
                    item: win,
                    title: stringAttr(win, kAXTitleAttribute) ?? "",
                    frame: rectAttr(win)
                )
            }
            switch selectMatchingWindow(candidates: candidates, targetTitle: windowTitle, targetFrame: windowFrame) {
            case .matched(let win):
                chosenWin = win
            case .ambiguous:
                return SecureFieldScanResult(rects: [], coverage: .ambiguousWindow)
            case .missing:
                break
            }
        }

        if chosenWin == nil,
           let focusedObj = copyAttr(appEl, kAXFocusedWindowAttribute),
           CFGetTypeID(focusedObj) == AXUIElementGetTypeID() {
            let focusedWin = focusedObj as! AXUIElement
            let focusedFrame = rectAttr(focusedWin)
            if windowFrame == nil || (focusedFrame != nil && framesWithinTolerance(focusedFrame!, windowFrame!, tol: 8)) {
                chosenWin = focusedWin
            }
        }
        if chosenWin == nil,
           let mainObj = copyAttr(appEl, kAXMainWindowAttribute),
           CFGetTypeID(mainObj) == AXUIElementGetTypeID() {
            let mainWin = mainObj as! AXUIElement
            let mainFrame = rectAttr(mainWin)
            if windowFrame == nil || (mainFrame != nil && framesWithinTolerance(mainFrame!, windowFrame!, tol: 8)) {
                chosenWin = mainWin
            }
        }

        return collectSecureFieldRects(appElement: appEl, root: chosenWin, windowFrame: windowFrame)
    }

    /**
     * Pure bounded BFS scanner over AX or synthetic fixture trees. Reports `.complete` ONLY when the
     * root exists, traversal finishes without hitting node/time/depth/child caps, and every confirmed
     * password field had readable bounds.
     */
    static func scanSecureNodes<Node>(
        focusedElement: Node? = nil,
        root: Node?,
        windowFrame: CGRect?,
        adapter: SecureScanAdapter<Node>,
        maxNodes: Int = 600,
        maxDuration: TimeInterval = 0.15,
        maxDepth: Int = 24,
        maxChildren: Int = 250,
        maxWebTextFields: Int = 500
    ) -> SecureFieldScanResult {
        var out: [CGRect] = []
        var incompleteCoverage: SecureFieldScanResult.Coverage?

        func markIncomplete(_ coverage: SecureFieldScanResult.Coverage) {
            if coverage == .unreadableSecureBounds {
                incompleteCoverage = .unreadableSecureBounds
            } else if incompleteCoverage == nil {
                incompleteCoverage = coverage
            }
        }

        func recordSecureNode(_ node: Node, checkWindowBounds: Bool = false) {
            if let r = adapter.bounds(node) {
                if checkWindowBounds, let wf = windowFrame, !wf.intersects(r) {
                    return
                }
                let rounded = r.integral
                if !out.contains(where: { $0.integral == rounded }) {
                    out.append(r)
                }
            } else {
                markIncomplete(.unreadableSecureBounds)
            }
        }

        if let focused = focusedElement, adapter.isSecureField(focused) {
            recordSecureNode(focused, checkWindowBounds: true)
        }

        guard let root else {
            return SecureFieldScanResult(rects: out, coverage: incompleteCoverage ?? .missingRoot)
        }

        var queue: [(Node, Int)] = [(root, 0)]
        var head = 0
        var visited = 0
        let deadline = adapter.now().addingTimeInterval(maxDuration)

        while head < queue.count {
            if visited >= maxNodes || adapter.now() >= deadline {
                markIncomplete(.budgetExceeded)
                break
            }
            let (node, depth) = queue[head]
            head += 1
            visited += 1

            if adapter.isSecureField(node) {
                recordSecureNode(node)
                continue
            }

            let role = adapter.role(node)
            if depth > 0 && nonFormLeafRoles.contains(role) {
                continue
            }

            // Browser documents (Chromium, WebKit, Gecko) can expose thousands of deeply nested DOM
            // nodes under `AXWebArea`. When the browser supports `AXUIElementsForSearchPredicate`,
            // query all text fields in-process (including `AXSecureTextField` / `<input type="password">`)
            // in one IPC call while still failing closed if the cap is exceeded or bounds are unreadable.
            if role == "AXWebArea", let searchFields = adapter.searchWebAreaTextFields, let fields = searchFields(node) {
                if fields.count > maxWebTextFields {
                    markIncomplete(.budgetExceeded)
                    continue
                }
                for field in fields {
                    if adapter.now() >= deadline {
                        markIncomplete(.budgetExceeded)
                        break
                    }
                    if adapter.isSecureField(field) {
                        recordSecureNode(field, checkWindowBounds: true)
                    }
                }
                continue
            }

            guard let children = adapter.children(node, role), !children.isEmpty else { continue }
            if depth >= maxDepth {
                markIncomplete(.depthExceeded)
                continue
            }
            if children.count > maxChildren {
                markIncomplete(.childrenTruncated)
            }

            for child in children.prefix(maxChildren) {
                if let wf = windowFrame, let cf = adapter.bounds(child), !wf.intersects(cf) { continue }
                queue.append((child, depth + 1))
            }
        }

        return SecureFieldScanResult(rects: out, coverage: incompleteCoverage ?? .complete)
    }

    static func collectSecureFieldRects(appElement: AXUIElement? = nil, root: AXUIElement?, windowFrame: CGRect?) -> SecureFieldScanResult {
        var focusedNode: AXUIElement?
        if let appEl = appElement,
           let focusedObj = copyAttr(appEl, kAXFocusedUIElementAttribute),
           CFGetTypeID(focusedObj) == AXUIElementGetTypeID() {
            focusedNode = (focusedObj as! AXUIElement)
        }
        let adapter = SecureScanAdapter<AXUIElement>(
            isSecureField: { stringAttr($0, kAXSubroleAttribute) == "AXSecureTextField" },
            bounds: { rectAttr($0) },
            role: { stringAttr($0, kAXRoleAttribute) ?? "" },
            children: { el, role in
                if virtualizedContainerRoles.contains(role) {
                    if let vis = copyAttr(el, kAXVisibleChildrenAttribute) as? [AXUIElement], !vis.isEmpty {
                        return vis
                    }
                    if let visRows = copyAttr(el, kAXVisibleRowsAttribute) as? [AXUIElement], !visRows.isEmpty {
                        return visRows
                    }
                }
                return copyAttr(el, kAXChildrenAttribute) as? [AXUIElement]
            },
            searchWebAreaTextFields: { webArea in
                let predicate: [String: Any] = [
                    "AXSearchKey": "AXTextFieldSearchKey",
                    "AXDirection": "AXDirectionNext",
                    "AXResultsLimit": 501,
                ]
                var value: AnyObject?
                let err = AXUIElementCopyParameterizedAttributeValue(
                    webArea,
                    "AXUIElementsForSearchPredicate" as CFString,
                    predicate as CFDictionary,
                    &value
                )
                guard err == .success else { return nil }
                return value as? [AXUIElement]
            }
        )
        return scanSecureNodes(focusedElement: focusedNode, root: root, windowFrame: windowFrame, adapter: adapter)
    }

    /** Enables AX accessibility trees inside Chromium / Electron apps when needed. */
    static func enableRendererAccessibility(pid: pid_t, bundleId: String?) {
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.12)
        var settable = DarwinBoolean(false)
        if AXUIElementIsAttributeSettable(appEl, "AXManualAccessibility" as CFString, &settable) == .success, settable.boolValue {
            let current = copyAttr(appEl, "AXManualAccessibility") as? Bool ?? false
            if !current {
                AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
            }
            return
        }
        if NativeGuardrails.isChromium(bundleId) {
            var enhSettable = DarwinBoolean(false)
            if AXUIElementIsAttributeSettable(appEl, "AXEnhancedUserInterface" as CFString, &enhSettable) == .success, enhSettable.boolValue {
                let current = copyAttr(appEl, "AXEnhancedUserInterface") as? Bool ?? false
                if !current {
                    AXUIElementSetAttributeValue(appEl, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
                }
            }
        }
    }

    static func describeElement(
        at point: CGPoint,
        expectedPID: pid_t,
        expectedBundleId: String,
        expectedAppName: String,
        ownPorts: [Int]?,
        extraBlocked: [String] = []
    ) -> String? {
        guard !NativeGuardrails.isBlocked(expectedBundleId, appName: expectedAppName, extra: extraBlocked),
              !NativeGuardrails.isTerminal(expectedBundleId) else {
            return nil
        }
        let sys = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(sys, 0.05)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(sys, Float(point.x), Float(point.y), &hit) == .success, let start = hit else {
            return nil
        }
        var pid: pid_t = 0
        guard AXUIElementGetPid(start, &pid) == .success,
              pid == expectedPID,
              TapState.shared.frontmostPid == pid,
              !TapState.shared.secureInputEnabled,
              let window = copyAttr(start, kAXWindowAttribute), CFGetTypeID(window) == AXUIElementGetTypeID() else { return nil }
        let title = stringAttr(window as! AXUIElement, kAXTitleAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if NativeGuardrails.isBrowser(expectedBundleId) && title.isEmpty { return nil }
        if !title.isEmpty && NativeGuardrails.isUnswitchWindowTitle(title, ownPorts: ownPorts) { return nil }
        var current: AXUIElement? = start
        for _ in 0..<8 {
            guard let el = current else { break }
            let role = stringAttr(el, kAXRoleAttribute) ?? ""
            let subrole = stringAttr(el, kAXSubroleAttribute) ?? ""
            if subrole == "AXSecureTextField" { return "Password field" }
            if ["AXWindow", "AXApplication", "AXSheet", "AXWebArea"].contains(role) { break }
            let label = stringAttr(el, kAXTitleAttribute)
                ?? stringAttr(el, kAXDescriptionAttribute)
                ?? stringAttr(el, kAXHelpAttribute)
            if let label {
                let scrubbed = PhraseMemory.scrubSensitive(label).trimmingCharacters(in: .whitespacesAndNewlines)
                if !scrubbed.isEmpty {
                    return "\(role.replacingOccurrences(of: "AX", with: "")) \"\(String(scrubbed.prefix(60)))\""
                }
            }
            if let parentObj = copyAttr(el, kAXParentAttribute), CFGetTypeID(parentObj) == AXUIElementGetTypeID() {
                current = (parentObj as! AXUIElement)
            } else {
                break
            }
        }
        return nil
    }
}

enum ScreenGeometry {
    static var primaryHeight: CGFloat {
        NSScreen.screens.first?.frame.height ?? 900
    }

    /** Converts a Cocoa bottom-left screen rect into macOS top-left global AX/CG coordinates. */
    static func topLeftFrame(of screen: NSScreen) -> CGRect {
        let f = screen.frame
        let topY = primaryHeight - (f.origin.y + f.size.height)
        return CGRect(x: f.origin.x, y: topY, width: f.size.width, height: f.size.height)
    }
}
