// Shared NDJSON protocol types, macOS guardrails, and Accessibility helpers for the
// Unswitch Fast-Forward & Ghost-Text native macOS helper.
import AppKit
import ApplicationServices
import Carbon
import Darwin
import Foundation

@_silgen_name("_AXUIElementGetWindow")
private func _AXUIElementGetWindow(_ element: AXUIElement, _ windowID: UnsafeMutablePointer<CGWindowID>) -> AXError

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
    var nextClicks: Bool = false
    var nextClickHints: Bool = false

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
        self.nextClicks = try c.decodeIfPresent(Bool.self, forKey: .nextClicks) ?? false
        self.nextClickHints = try c.decodeIfPresent(Bool.self, forKey: .nextClickHints) ?? false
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
    var clicks: Bool?

    func apply(_ input: ObserverConfig) -> ObserverConfig {
        var next = input
        next.computerUseEnabled = desktop && input.computerUseEnabled == true
        next.promptPrepEnabled = prompt && input.promptPrepEnabled
        next.shareTypedContext = next.promptPrepEnabled && typed && input.shareTypedContext
        next.ghostTextEnabled = ghost && input.ghostTextEnabled
        next.nextClicks = clicks == true && input.nextClicks
        next.nextClickHints = next.nextClicks && input.nextClickHints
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
    let liveDesktop: Bool?
    let label: String?
    let escHint: String?
    let windowId: UInt32?
    let app: String?
    let bundleId: String?
    let minimized: Bool?
    let bringToFront: Bool?
    let screen: Int?
    let picks: [NextClickPick]?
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

    struct NodeInspection {
        let role: String
        let isSecure: Bool
        let bounds: CGRect?
    }

    struct SecureScanAdapter<Node> {
        let isSecureField: (Node) -> Bool
        let bounds: (Node) -> CGRect?
        let role: (Node) -> String
        let children: (Node, _ role: String) -> [Node]?
        let inspectNode: ((Node) -> NodeInspection)?
        let searchWebAreaTextFields: ((Node) -> [Node]?)?
        let now: () -> Date

        init(
            isSecureField: @escaping (Node) -> Bool,
            bounds: @escaping (Node) -> CGRect?,
            role: @escaping (Node) -> String,
            children: @escaping (Node, _ role: String) -> [Node]?,
            inspectNode: ((Node) -> NodeInspection)? = nil,
            searchWebAreaTextFields: ((Node) -> [Node]?)? = nil,
            now: @escaping () -> Date = { Date() }
        ) {
            self.isSecureField = isSecureField
            self.bounds = bounds
            self.role = role
            self.children = children
            self.inspectNode = inspectNode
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
        "AXMenuButton",
        "AXToolbar",
        "AXRuler",
        "AXSlider",
        "AXProgressIndicator",
        "AXBusyIndicator",
        "AXLevelIndicator",
        "AXValueIndicator",
        "AXRelevanceIndicator",
        "AXIncrementor",
        "AXColorWell",
        "AXDateField",
        "AXHeading",
        "AXColumn",
        "AXSplitter",
        "AXGrowArea",
        "AXPopUpButton",
        "AXDisclosureTriangle",
        "AXTab",
        "AXTabButton",
        "AXLink",
        "AXListMarker",
        // Leaf text inputs: `isSecureField` (AXSecureTextField) is always checked BEFORE `nonFormLeafRoles`,
        // so non-secure leaf text controls never need a redundant `kAXChildrenAttribute` IPC round-trip.
        "AXTextField",
        "AXTextArea",
        "AXComboBox",
        "AXSearchField",
    ]

    private static let virtualizedContainerRoles: Set<String> = [
        "AXTable",
        "AXOutline",
        "AXList",
        "AXGrid",
        "AXSpreadsheet",
        "AXScrollArea",
        "AXLayoutArea",
        "AXRow",
        "AXSheet",
    ]

    private static let tableChildAttrs: CFArray = [
        kAXVisibleChildrenAttribute as CFString,
        kAXVisibleRowsAttribute as CFString,
        "AXVisibleCells" as CFString,
        kAXChildrenAttribute as CFString,
    ] as CFArray

    private static let visibleOrAllChildAttrs: CFArray = [
        kAXVisibleChildrenAttribute as CFString,
        kAXChildrenAttribute as CFString,
    ] as CFArray

    private static let tableLikeRoles: Set<String> = [
        "AXTable",
        "AXOutline",
        "AXGrid",
        "AXSpreadsheet",
        "AXLayoutArea",
    ]

    // Native spreadsheet grid and Ribbon containers host thousands of plain cells/formatting buttons, never NSSecureTextField password inputs.
    // Dialogs (AXSheet/AXDialog), popovers, AXWebArea sign-in panes, and kAXFocusedUIElementAttribute are still fully scanned.
    private static let spreadsheetGridRoles: Set<String> = [
        "AXTable",
        "AXGrid",
        "AXSpreadsheet",
        "AXLayoutArea",
        "AXOutline",
        "AXRow",
        "AXCell",
        "AXTabGroup",
    ]

    private static let spreadsheetAppBundleIds: Set<String> = [
        "com.microsoft.excel",
        "com.apple.iwork.numbers",
    ]

    private static func copyFirstNonEmptyChildren(_ element: AXUIElement, attrs: CFArray) -> [AXUIElement]? {
        var valuesRef: CFArray?
        let err = AXUIElementCopyMultipleAttributeValues(element, attrs, [], &valuesRef)
        if err == .success, let arr = valuesRef as? [AnyObject] {
            for item in arr {
                if let list = item as? [AXUIElement], !list.isEmpty {
                    return list
                }
            }
            return nil
        }
        return copyAttr(element, kAXChildrenAttribute) as? [AXUIElement]
    }

    private static let scanMultiAttrs: CFArray = [
        kAXRoleAttribute as CFString,
        kAXSubroleAttribute as CFString,
        kAXPositionAttribute as CFString,
        kAXSizeAttribute as CFString,
    ] as CFArray

    /** Fetches role, secure subrole, position, and size in one Mach AX IPC round-trip. */
    static func inspectNodeAttrs(_ element: AXUIElement) -> NodeInspection {
        var valuesRef: CFArray?
        let err = AXUIElementCopyMultipleAttributeValues(element, scanMultiAttrs, [], &valuesRef)
        if err == .success, let arr = valuesRef as? [AnyObject], arr.count == 4 {
            let role = arr[0] as? String ?? ""
            let subrole = arr[1] as? String ?? ""
            var rect: CGRect?
            let posObj = arr[2]
            let sizeObj = arr[3]
            if CFGetTypeID(posObj) == AXValueGetTypeID(), CFGetTypeID(sizeObj) == AXValueGetTypeID() {
                var pt = CGPoint.zero
                var sz = CGSize.zero
                if AXValueGetValue(posObj as! AXValue, .cgPoint, &pt),
                   AXValueGetValue(sizeObj as! AXValue, .cgSize, &sz),
                   sz.width > 1, sz.height > 1 {
                    rect = CGRect(origin: pt, size: sz)
                }
            }
            return NodeInspection(role: role, isSecure: subrole == "AXSecureTextField", bounds: rect)
        }
        let role = stringAttr(element, kAXRoleAttribute) ?? ""
        let subrole = stringAttr(element, kAXSubroleAttribute) ?? ""
        let bounds = rectAttr(element)
        return NodeInspection(role: role, isSecure: subrole == "AXSecureTextField", bounds: bounds)
    }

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

    static func titlesLooselyMatch(_ a: String, _ b: String) -> Bool {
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

    static func cgWindowNumber(of element: AXUIElement) -> CGWindowID? {
        var wid: CGWindowID = 0
        if _AXUIElementGetWindow(element, &wid) == .success, wid > 0 {
            return wid
        }
        return nil
    }

    /// Disambiguates AX windows by exact CGWindowID first (separating identically sized windows in multi-window
    /// apps such as Chrome), falling back to `(title, frame)` matching only when CGWindowID bridging is unavailable.
    static func selectMatchingWindowWithID<T>(
        candidates: [(item: T, windowID: CGWindowID?, title: String, frame: CGRect?)],
        targetWindowID: CGWindowID?,
        targetTitle: String?,
        targetFrame: CGRect?
    ) -> WindowMatchOutcome<T> {
        if let targetWid = targetWindowID, targetWid != 0 {
            let idMatches = candidates.filter { $0.windowID == targetWid }
            if idMatches.count == 1 {
                return .matched(idMatches[0].item)
            }
            if idMatches.count > 1 {
                return .ambiguous
            }
        }
        return selectMatchingWindow(
            candidates: candidates.map { (item: $0.item, title: $0.title, frame: $0.frame) },
            targetTitle: targetTitle,
            targetFrame: targetFrame
        )
    }

    /// Without `scanSecureFields` the window counts as not scanned, so nothing may be captured from it.
    static func frontmostWindowInfo(
        pid: pid_t, bundleId: String = "", appName: String = "", ownPorts: [Int]? = nil, scanSecureFields: Bool
    ) -> FrontmostWindowInfo {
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

        let scan = scanSecureFields
            ? collectSecureFieldRects(appElement: appEl, root: chosenWin, windowFrame: resolvedFrame, bundleId: bundleId)
            : SecureFieldScanResult(rects: [], coverage: .missingRoot)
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
    static func collectSecureFieldRects(
        pid: pid_t,
        windowID: CGWindowID? = nil,
        windowTitle: String?,
        windowFrame: CGRect?,
        bundleId: String? = nil,
        maxNodes: Int = 1500,
        maxDuration: TimeInterval = 0.35,
        maxDepth: Int = 28,
        maxChildren: Int = 500,
        messagingTimeout: Float = 0.25
    ) -> SecureFieldScanResult {
        guard pid > 0, AXIsProcessTrusted() else {
            return SecureFieldScanResult(rects: [], coverage: .accessibilityUnavailable)
        }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, messagingTimeout)

        var chosenWin: AXUIElement?
        if let axWindows = copyAttr(appEl, kAXWindowsAttribute) as? [AXUIElement], !axWindows.isEmpty {
            let candidates = axWindows.map { win in
                (
                    item: win,
                    windowID: cgWindowNumber(of: win),
                    title: stringAttr(win, kAXTitleAttribute) ?? "",
                    frame: rectAttr(win)
                )
            }
            switch selectMatchingWindowWithID(
                candidates: candidates,
                targetWindowID: windowID,
                targetTitle: windowTitle,
                targetFrame: windowFrame
            ) {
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
            let focusedWid = cgWindowNumber(of: focusedWin)
            let widOk = windowID == nil || windowID == 0 || focusedWid == nil || focusedWid == windowID
            let focusedFrame = rectAttr(focusedWin)
            if widOk && (windowFrame == nil || (focusedFrame != nil && framesWithinTolerance(focusedFrame!, windowFrame!, tol: 8))) {
                chosenWin = focusedWin
            }
        }
        if chosenWin == nil,
           let mainObj = copyAttr(appEl, kAXMainWindowAttribute),
           CFGetTypeID(mainObj) == AXUIElementGetTypeID() {
            let mainWin = mainObj as! AXUIElement
            let mainWid = cgWindowNumber(of: mainWin)
            let widOk = windowID == nil || windowID == 0 || mainWid == nil || mainWid == windowID
            let mainFrame = rectAttr(mainWin)
            if widOk && (windowFrame == nil || (mainFrame != nil && framesWithinTolerance(mainFrame!, windowFrame!, tol: 8))) {
                chosenWin = mainWin
            }
        }

        return collectSecureFieldRects(
            appElement: appEl,
            root: chosenWin,
            windowFrame: windowFrame,
            bundleId: bundleId,
            maxNodes: maxNodes,
            maxDuration: maxDuration,
            maxDepth: maxDepth,
            maxChildren: maxChildren
        )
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
        bundleId: String? = nil,
        maxNodes: Int = 1500,
        maxDuration: TimeInterval = 0.35,
        maxDepth: Int = 28,
        maxChildren: Int = 500,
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

        func recordSecureNode(_ node: Node, prefetchedBounds: CGRect? = nil, hasPrefetchedBounds: Bool = false, checkWindowBounds: Bool = false) {
            let resolvedBounds = hasPrefetchedBounds ? prefetchedBounds : adapter.bounds(node)
            if let r = resolvedBounds {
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

        if let focused = focusedElement {
            if let inspect = adapter.inspectNode {
                let fInfo = inspect(focused)
                if fInfo.isSecure {
                    recordSecureNode(focused, prefetchedBounds: fInfo.bounds, hasPrefetchedBounds: true, checkWindowBounds: true)
                }
            } else if adapter.isSecureField(focused) {
                recordSecureNode(focused, checkWindowBounds: true)
            }
        }

        guard let root else {
            return SecureFieldScanResult(rects: out, coverage: incompleteCoverage ?? .missingRoot)
        }

        var queue: [(Node, Int)] = [(root, 0)]
        var head = 0
        var visited = 0
        var poppedTotal = 0
        let maxPoppedTotal = max(maxNodes * 4, 4000)
        let deadline = adapter.now().addingTimeInterval(maxDuration)

        while head < queue.count {
            if visited >= maxNodes || poppedTotal >= maxPoppedTotal || adapter.now() >= deadline {
                markIncomplete(.budgetExceeded)
                break
            }
            let (node, depth) = queue[head]
            head += 1
            poppedTotal += 1

            let info: NodeInspection
            let hasBounds: Bool
            if let inspect = adapter.inspectNode {
                info = inspect(node)
                hasBounds = true
            } else {
                let isSec = adapter.isSecureField(node)
                let role = adapter.role(node)
                let bounds = (isSec || (depth > 0 && windowFrame != nil)) ? adapter.bounds(node) : nil
                info = NodeInspection(role: role, isSecure: isSec, bounds: bounds)
                hasBounds = isSec || (depth > 0 && windowFrame != nil)
            }

            if info.isSecure {
                visited += 1
                recordSecureNode(node, prefetchedBounds: info.bounds, hasPrefetchedBounds: hasBounds, checkWindowBounds: depth > 0)
                continue
            }

            if depth > 0, let wf = windowFrame, let cf = info.bounds, !wf.intersects(cf) {
                continue
            }

            visited += 1

            if depth > 0 && nonFormLeafRoles.contains(info.role) {
                continue
            }

            if depth > 0,
               let bid = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
               spreadsheetAppBundleIds.contains(bid),
               spreadsheetGridRoles.contains(info.role) {
                continue
            }

            // Browser documents (Chromium, WebKit, Gecko) can expose thousands of deeply nested DOM
            // nodes under `AXWebArea`. When the browser supports `AXUIElementsForSearchPredicate`,
            // query all text fields in-process (including `AXSecureTextField` / `<input type="password">`)
            // in one IPC call while still failing closed if the cap is exceeded or bounds are unreadable.
            if info.role == "AXWebArea", let searchFields = adapter.searchWebAreaTextFields, let fields = searchFields(node) {
                if fields.count > maxWebTextFields {
                    markIncomplete(.budgetExceeded)
                    continue
                }
                for field in fields {
                    if adapter.now() >= deadline {
                        markIncomplete(.budgetExceeded)
                        break
                    }
                    if let inspect = adapter.inspectNode {
                        let fInfo = inspect(field)
                        if fInfo.isSecure {
                            recordSecureNode(field, prefetchedBounds: fInfo.bounds, hasPrefetchedBounds: true, checkWindowBounds: true)
                        }
                    } else if adapter.isSecureField(field) {
                        recordSecureNode(field, checkWindowBounds: true)
                    }
                }
                continue
            }

            guard let children = adapter.children(node, info.role), !children.isEmpty else { continue }
            if depth >= maxDepth {
                markIncomplete(.depthExceeded)
                continue
            }
            if children.count > maxChildren {
                markIncomplete(.childrenTruncated)
            }

            for child in children.prefix(maxChildren) {
                queue.append((child, depth + 1))
            }
        }

        return SecureFieldScanResult(rects: out, coverage: incompleteCoverage ?? .complete)
    }

    static func collectSecureFieldRects(
        appElement: AXUIElement? = nil,
        root: AXUIElement?,
        windowFrame: CGRect?,
        bundleId: String? = nil,
        maxNodes: Int = 1500,
        maxDuration: TimeInterval = 0.35,
        maxDepth: Int = 28,
        maxChildren: Int = 500
    ) -> SecureFieldScanResult {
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
                if tableLikeRoles.contains(role) {
                    return copyFirstNonEmptyChildren(el, attrs: tableChildAttrs)
                }
                if virtualizedContainerRoles.contains(role) {
                    return copyFirstNonEmptyChildren(el, attrs: visibleOrAllChildAttrs)
                }
                return copyAttr(el, kAXChildrenAttribute) as? [AXUIElement]
            },
            inspectNode: { inspectNodeAttrs($0) },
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
                // WebKit and Chromium return `.noValue` when the page has zero text fields.
                if err == .noValue { return [] }
                guard err == .success else { return nil }
                return (value as? [AXUIElement]) ?? []
            }
        )
        return scanSecureNodes(
            focusedElement: focusedNode,
            root: root,
            windowFrame: windowFrame,
            adapter: adapter,
            bundleId: bundleId,
            maxNodes: maxNodes,
            maxDuration: maxDuration,
            maxDepth: maxDepth,
            maxChildren: maxChildren
        )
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
            if !NativeGuardrails.isChromium(bundleId) {
                return
            }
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

    /** Looks up the live AX title of the matching window for `pid` without scanning other apps. */
    static func matchingWindowTitle(pid: pid_t, windowID: CGWindowID? = nil, windowTitle: String?, windowFrame: CGRect?) -> String? {
        guard pid > 0, AXIsProcessTrusted() else { return nil }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.1)
        if let axWindows = copyAttr(appEl, kAXWindowsAttribute) as? [AXUIElement], !axWindows.isEmpty {
            let candidates = axWindows.map { win in
                (item: win, windowID: cgWindowNumber(of: win), title: stringAttr(win, kAXTitleAttribute) ?? "", frame: rectAttr(win))
            }
            if case .matched(let win) = selectMatchingWindowWithID(
                candidates: candidates,
                targetWindowID: windowID,
                targetTitle: windowTitle,
                targetFrame: windowFrame
            ) {
                return (stringAttr(win, kAXTitleAttribute) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        if let focusedObj = copyAttr(appEl, kAXFocusedWindowAttribute),
           CFGetTypeID(focusedObj) == AXUIElementGetTypeID() {
            let win = focusedObj as! AXUIElement
            let focusedWid = cgWindowNumber(of: win)
            if let targetWid = windowID, targetWid != 0, let focusedWid, focusedWid != targetWid {
                return nil
            }
            if let wf = windowFrame, let ff = rectAttr(win), !framesWithinTolerance(ff, wf, tol: 8) {
                return nil
            }
            return (stringAttr(win, kAXTitleAttribute) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return nil
    }

    struct CommitElementInspection: Encodable {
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
        let errorCode: String?
    }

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
                return String(PhraseMemory.scrubSensitive(text).prefix(120))
            }
        }
        let role = stringAttr(el, kAXRoleAttribute) ?? ""
        if role == "AXStaticText" || buttonLikeRoles.contains(role) {
            if let val = stringAttr(el, kAXValueAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines), !val.isEmpty {
                return String(PhraseMemory.scrubSensitive(val).prefix(120))
            }
        }
        return ""
    }

    /**
     * Read-only broker AX inspection for commit-gate verification (Phase 2).
     * Enables renderer accessibility for Chromium/Electron PIDs, walks up bounded ancestors
     * from child `AXImage`/`AXStaticText` hits to the enclosing actionable control, and reports
     * focused element and window default button labels.
     */
    static func inspectCommitContext(
        pid: pid_t,
        bundleId: String,
        appName: String,
        windowTitle: String?,
        windowFrame: CGRect?,
        point: CGPoint?,
        ownPorts: [Int],
        extraBlocked: [String]
    ) -> CommitElementInspection {
        func fail(_ code: String) -> CommitElementInspection {
            CommitElementInspection(
                ok: false, found: false, role: "", subrole: "", label: "",
                isButtonLike: false, isCanvasLike: false, isSecure: false,
                focusedRole: "", focusedLabel: "", defaultButtonLabel: "",
                windowTitle: "", errorCode: code
            )
        }
        guard pid > 0, AXIsProcessTrusted() else { return fail("PERM_DENIED") }
        guard !NativeGuardrails.isBlocked(bundleId, appName: appName, extra: extraBlocked),
              !NativeGuardrails.isTerminal(bundleId) else { return fail("BLOCKED") }
        guard !NativeGuardrails.isSecureInputEnabled() else { return fail("SECURE_INPUT") }

        enableRendererAccessibility(pid: pid, bundleId: bundleId)
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.5)

        var chosenWin: AXUIElement?
        if let axWindows = copyAttr(appEl, kAXWindowsAttribute) as? [AXUIElement], !axWindows.isEmpty {
            let candidates = axWindows.map { win in
                (item: win, title: stringAttr(win, kAXTitleAttribute) ?? "", frame: rectAttr(win))
            }
            if case .matched(let win) = selectMatchingWindow(candidates: candidates, targetTitle: windowTitle, targetFrame: windowFrame) {
                chosenWin = win
            }
        }
        if chosenWin == nil,
           let focusedObj = copyAttr(appEl, kAXFocusedWindowAttribute),
           CFGetTypeID(focusedObj) == AXUIElementGetTypeID() {
            chosenWin = (focusedObj as! AXUIElement)
        }
        let liveTitle = chosenWin.flatMap { stringAttr($0, kAXTitleAttribute) }?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !liveTitle.isEmpty && NativeGuardrails.isUnswitchWindowTitle(liveTitle, ownPorts: ownPorts) {
            return fail("UNSWITCH_WINDOW")
        }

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
            return CommitElementInspection(
                ok: true, found: false, role: "", subrole: "", label: "",
                isButtonLike: false, isCanvasLike: false, isSecure: focusedIsSecure,
                focusedRole: focusedRole, focusedLabel: focusedLabel,
                defaultButtonLabel: defaultButtonLabel, windowTitle: liveTitle, errorCode: nil
            )
        }

        var hit: AXUIElement?
        let hitErr = AXUIElementCopyElementAtPosition(appEl, Float(pt.x), Float(pt.y), &hit)
        guard hitErr == .success, let start = hit else {
            return CommitElementInspection(
                ok: true, found: false, role: "", subrole: "", label: "",
                isButtonLike: false, isCanvasLike: true, isSecure: false,
                focusedRole: focusedRole, focusedLabel: focusedLabel,
                defaultButtonLabel: defaultButtonLabel, windowTitle: liveTitle, errorCode: nil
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

        // Walk up bounded ancestors when hit-testing lands on a child AXImage/AXStaticText/AXGroup inside a button or menu item.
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
        return CommitElementInspection(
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
            errorCode: nil
        )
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
