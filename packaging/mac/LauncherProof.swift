import CryptoKit
import Darwin
import Foundation

/// Computes a lowercase hex HMAC-SHA256 tag. Shared between Launcher.swift and LauncherProofChecks.swift (`F9`/`F33`).
func hmacSha256Hex(secret: String, message: String) -> String {
    let key = SymmetricKey(data: Data(secret.utf8))
    let mac = HMAC<SHA256>.authenticationCode(for: Data(message.utf8), using: key)
    return mac.map { String(format: "%02x", $0) }.joined()
}

/// Constant-time UTF-8 string comparison for HMAC proof tags.
func constantTimeEquals(_ a: String, _ b: String) -> Bool {
    let ba = Array(a.utf8), bb = Array(b.utf8)
    guard ba.count == bb.count else { return false }
    var diff: UInt8 = 0
    for i in 0..<ba.count { diff |= ba[i] ^ bb[i] }
    return diff == 0
}

/// Verifies the runtime listener's HMAC reply proof before the launcher trusts 127.0.0.1:<port>
/// or opens a one-time pairing link (`F9`/`F33`).
func verifyLauncherReplyProof(
    secret: String,
    nonce: String,
    mint: Bool,
    replyProof: String,
    token: String?,
    origin: String? = nil
) -> String? {
    guard !secret.isEmpty, !nonce.isEmpty, !replyProof.isEmpty else { return nil }
    if !mint {
        let expected = hmacSha256Hex(secret: secret, message: "ok:\(nonce)")
        return constantTimeEquals(replyProof, expected) ? "" : nil
    }
    guard let token, !token.isEmpty else { return nil }
    if let origin {
        guard isValidMacNetworkOrigin(origin) else { return nil }
        let expected = hmacSha256Hex(secret: secret, message: "reply:\(nonce):\(token):\(origin)")
        return constantTimeEquals(replyProof, expected) ? token : nil
    }
    let expected = hmacSha256Hex(secret: secret, message: "reply:\(nonce):\(token)")
    return constantTimeEquals(replyProof, expected) ? token : nil
}

/// What the launcher hands over or asks for besides pairing. The proof covers the whole text.
func launcherMessageProof(secret: String, kind: String, nonce: String, body: String) -> String {
    hmacSha256Hex(secret: secret, message: "\(kind):\(nonce):\(body)")
}

/// Returns the answer only when it comes from the runtime that this launcher started.
func verifyLauncherAnswer(secret: String, kind: String, nonce: String, answer: String?, proof: String?) -> String? {
    guard !secret.isEmpty, let answer, let proof else { return nil }
    let expected = hmacSha256Hex(secret: secret, message: "\(kind)-ok:\(nonce):\(answer)")
    return constantTimeEquals(proof, expected) ? answer : nil
}

/// What the runtime has for macOS: notifications to show, and whether to ask for permission or to open the settings for it.
struct AlertOrders: Codable, Equatable {
    struct Alert: Codable, Equatable {
        let id: String
        let title: String
        let body: String
        let path: String
    }
    let alerts: [Alert]
    let ask: Bool
    let settings: Bool
}

/// The only pages that a notification opens. The runtime checks the same (shared/alerts.ts).
func isAlertPath(_ path: String) -> Bool {
    if ["/today", "/schedules", "/settings"].contains(path) { return true }
    guard path.hasPrefix("/chat/") else { return false }
    let id = path.dropFirst("/chat/".count)
    return (1...80).contains(id.utf8.count) && id.unicodeScalars.allSatisfy {
        (48...57).contains($0.value) || (65...90).contains($0.value) || (97...122).contains($0.value) || $0.value == 45 || $0.value == 95
    }
}

func alertOrders(_ answer: String?) -> AlertOrders? {
    guard let answer, let orders = try? JSONDecoder().decode(AlertOrders.self, from: Data(answer.utf8)) else { return nil }
    return AlertOrders(alerts: orders.alerts.filter { isAlertPath($0.path) }, ask: orders.ask, settings: orders.settings)
}

/// What was picked, as the runtime expects it (`offer` in server/broker/handed-files.ts). A message holds 48 KB of text and
/// locations. Text beyond that is cut at a whole letter, and further locations are only counted.
func handedFilesBody(paths: [String], text: String? = nil, links: [String] = [], picture: String? = nil, skill: String? = nil, choose: Bool = false) -> String? {
    var room = 48 * 1024
    let selected = text ?? ""
    let kept = selected.prefix { letter in
        room -= String(letter).utf8.count
        return room >= 0
    }
    room = max(room, 0)
    let sent = paths.prefix { path in
        room -= path.utf8.count
        return room >= 0
    }
    guard !sent.isEmpty || !kept.isEmpty || !links.isEmpty || picture != nil || skill != nil || choose else { return nil }
    var body: [String: Any] = [:]
    if !sent.isEmpty { body["paths"] = Array(sent) }
    if sent.count < paths.count { body["more"] = paths.count - sent.count }
    if !kept.isEmpty { body["text"] = String(kept) }
    if kept.endIndex < selected.endIndex { body["cut"] = true }
    if !links.isEmpty { body["links"] = Array(links.prefix(20)) }
    if let picture { body["picture"] = picture }
    if let skill { body["skill"] = skill }
    if choose { body["choose"] = true }
    guard let data = try? JSONSerialization.data(withJSONObject: body, options: [.withoutEscapingSlashes, .sortedKeys]) else { return nil }
    return String(data: data, encoding: .utf8)
}

/// What the Unswitch menu in Finder (FinderMenu.swift) and the launcher say to each other. macOS keeps the menu in a sandbox that
/// reaches this one port of Unswitch, and neither files nor the network. Every program that runs as this person outside a sandbox
/// reaches it too, just as it can run `unswitch send`, so a message does no more than a click in the menu.
enum FinderPort {
    #if DEBUG
    static let name = ProcessInfo.processInfo.environment["UNSWITCH_FINDER_PORT"] ?? "com.unswitch.app.files"
    #else
    static let name = "com.unswitch.app.files"
    #endif
    /// Asks for the skills. The answer is the list of `MenuSkill` that the runtime signed for the launcher.
    static let skills: Int32 = 1
    /// Hands over `PickedInFinder`. Any answer means that the launcher has it.
    static let files: Int32 = 2

    static func open() -> CFMessagePort? {
        CFMessagePortCreateRemote(nil, name as CFString)
    }

    static func ask(_ port: CFMessagePort, _ message: Int32, _ data: Data = Data(), wait: CFTimeInterval = 1) -> Data? {
        var answer: Unmanaged<CFData>?
        let result = CFMessagePortSendRequest(port, message, data as CFData, 0.5, wait, CFRunLoopMode.defaultMode.rawValue, &answer)
        return result == kCFMessagePortSuccess ? answer?.takeRetainedValue() as Data? : nil
    }

    /// Asks again for half a minute while the launcher starts, after `start` was called once to start it.
    static func reach(start: () -> Void) -> CFMessagePort? {
        for wait in 0..<60 {
            if let port = open() { return port }
            if wait == 0 { start() }
            Thread.sleep(forTimeInterval: 0.5)
        }
        return nil
    }
}

struct MenuSkill: Codable, Equatable {
    let id: String
    let name: String
}

struct PickedInFinder: Codable, Equatable {
    var paths: [String]
    var text: String?
    var skill: String?
    var choose = false
}

/// What `Unswitch --send` and `Unswitch --skills` ask for. The `unswitch` command starts the program of the app this way, because
/// only that can use the port.
enum SentFromCommand: Equatable {
    case skills
    case send(PickedInFinder)

    /// Reads `--skills`, or `--send [--skill ID] [--choose] [--text] -- FILES`. With `--text`, the text is on the standard input,
    /// because every program can read the arguments of another one. Nil for anything else.
    static func read(_ arguments: [String], input: () -> String?) -> SentFromCommand? {
        if arguments == ["--skills"] { return .skills }
        guard arguments.first == "--send" else { return nil }
        var picked = PickedInFinder(paths: []), rest = arguments.dropFirst()
        while let option = rest.popFirst(), option != "--" {
            switch option {
            case "--choose": picked.choose = true
            case "--text":
                guard let text = input() else { return nil }
                picked.text = text
            case "--skill":
                guard let id = rest.popFirst(), isSkillId(id) else { return nil }
                picked.skill = id
            default: return nil
            }
        }
        picked.paths = rest.filter { !$0.isEmpty }
        return picked.paths.isEmpty && picked.text == nil && picked.skill == nil && !picked.choose ? nil : .send(picked)
    }
}

func isSkillId(_ id: String) -> Bool {
    guard let prefix = ["skl_", "lp_"].first(where: id.hasPrefix) else { return false }
    let rest = id.dropFirst(prefix.count).utf8
    return rest.count == 16 && rest.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}

/// The entries of the menu below "Send to Unswitch". As on the other systems, it has the ten skills used last, and a way to the
/// rest. Without an answer it only has that way, which also starts Unswitch when it is closed.
func finderMenuSkills(_ answer: Data?) -> (shown: [MenuSkill], more: Bool) {
    guard let answer, let all = try? JSONDecoder().decode([MenuSkill].self, from: answer) else { return ([], true) }
    return (Array(all.prefix(10)), all.count > 10)
}

/// The two entries under Services in Finder's right-click menu. They stay there also while the Unswitch menu is on, because Finder leaves
/// that menu out in the folders of Dropbox, Google Drive and other clouds. v0.1.30 hid them while the menu was on, in the preferences
/// `pbs`, where macOS keeps where the entries of Services show. This takes that back, and leaves everything else in there as it is.
enum FinderServices {
    static let app = "com.unswitch.app", preferences = "pbs", key = "NSServicesStatus"
    /// The title and the message of each entry, as `write_mac_info_plist` in bundle-lib.sh has them.
    static let entries = ["Send to Unswitch - sendToUnswitch", "Run Unswitch skill… - runUnswitchSkill"].map { "\(app) - \($0)" }

    static func restored(_ now: [String: Any]) -> [String: Any] {
        var next = now
        for name in entries {
            // Anything else was set by the person in System Settings.
            guard var entry = now[name] as? [String: Any], entry["enabled_context_menu"] as? Bool == false,
                  entry["presentation_modes"] as? [String: Bool] == ["ContextMenu": false, "ServicesMenu": true] else { continue }
            entry["enabled_context_menu"] = nil
            entry["presentation_modes"] = nil
            next[name] = entry.isEmpty ? nil : entry
        }
        return next
    }
}

enum MacBrowserLaunchPlan: Equatable {
    case chromiumAppProcess(binaryPath: String, appFlag: String)
    case workspaceOpen(url: URL, appBundlePath: String?)
}

/// The one-time ID of files from Finder. Only a paired window can use it.
private func isHandedId(_ id: some StringProtocol) -> Bool {
    id.utf8.count == 32 && id.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}

private func isHexToken64(_ token: String) -> Bool {
    token.count == 64 && token.unicodeScalars.allSatisfy {
        (48...57).contains($0.value) || (97...102).contains($0.value) || (65...70).contains($0.value)
    }
}

private func isValidTailscaleLabel(_ label: Substring) -> Bool {
    guard !label.isEmpty, label.count <= 63 else { return false }
    guard label.first != "-", label.last != "-" else { return false }
    return label.unicodeScalars.allSatisfy { scalar in
        (48...57).contains(scalar.value) || (97...122).contains(scalar.value) || scalar.value == 45
    }
}

func isValidMacNetworkOrigin(_ raw: String) -> Bool {
    guard let components = URLComponents(string: raw),
          components.scheme == "https",
          components.user == nil,
          components.password == nil,
          components.path.isEmpty,
          components.query == nil,
          components.fragment == nil,
          let host = components.host,
          let port = components.port,
          (1024...65535).contains(port),
          raw == "https://\(host):\(port)" else {
        return false
    }
    guard host.count <= 253, host.hasSuffix(".ts.net") else { return false }
    let labels = host.split(separator: ".", omittingEmptySubsequences: false)
    guard labels.count >= 3 else { return false }
    return labels.allSatisfy { isValidTailscaleLabel($0) }
}

func isAllowedTailscaleSetupURL(_ raw: String) -> Bool {
    guard let components = URLComponents(string: raw),
          components.scheme == "https",
          components.user == nil,
          components.password == nil,
          let host = components.host?.lowercased(),
          host == "tailscale.com" || host == "login.tailscale.com" else {
        return false
    }
    return true
}

func isValidMacLaunchURL(_ url: URL) -> Bool {
    guard url.scheme == "http", url.host == "localhost", let p = url.port, (1024...65535).contains(p) else {
        return false
    }
    if let frag = url.fragment {
        if frag.hasPrefix("f=") { return isHandedId(frag.dropFirst(2)) }
        guard frag.hasPrefix("k=") else { return false }
        let parts = frag.dropFirst(2).components(separatedBy: "&f=")
        return isHexToken64(parts[0]) && (parts.count == 1 || (parts.count == 2 && isHandedId(parts[1])))
    }
    guard url.query == nil else { return false }
    return url.path == "/" || url.path.isEmpty || isAlertPath(url.path)
}

func chromiumAppBundlePath(fromBinaryPath binaryPath: String?) -> String? {
    guard let binaryPath, !binaryPath.isEmpty else { return nil }
    guard let range = binaryPath.range(of: ".app/Contents/MacOS/") else { return nil }
    return String(binaryPath[..<range.lowerBound]) + ".app"
}

/// Plans macOS browser launches so pairing URLs (bearing `#k=`) never appear in process `argv`
/// and repeat plain launches continue opening in standalone Chromium `--app=` windows when configured.
func planMacBrowserLaunch(url: URL, preferDefault: Bool, chromiumBinaryPath: String?) -> MacBrowserLaunchPlan? {
    guard isValidMacLaunchURL(url) else { return nil }
    let hasPairingToken = url.fragment?.hasPrefix("k=") == true
    if hasPairingToken {
        return .workspaceOpen(
            url: url,
            appBundlePath: preferDefault ? nil : chromiumAppBundlePath(fromBinaryPath: chromiumBinaryPath)
        )
    }
    if !preferDefault, let chromiumBinaryPath, !chromiumBinaryPath.isEmpty {
        return .chromiumAppProcess(binaryPath: chromiumBinaryPath, appFlag: "--app=\(url.absoluteString)")
    }
    return .workspaceOpen(url: url, appBundlePath: nil)
}

func shouldUseRegularActivationPolicy(background: Bool) -> Bool {
    !background
}

func shouldMintPairingOnMenuOpen(verified: Bool, hasSessions: Bool) -> Bool {
    !verified || !hasSessions
}

func isUnswitchWindowTitle(_ title: String) -> Bool {
    let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed == "Unswitch" ||
        trimmed.hasPrefix("Unswitch —") ||
        trimmed.hasPrefix("Unswitch -") ||
        trimmed.hasPrefix("Unswitch –")
}

func buildMacPairingURL(port: Int, token: String, handed: String? = nil) -> URL? {
    guard (1024...65535).contains(port) else { return nil }
    let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
    let files = handed.map { "&f=\($0)" } ?? ""
    guard let url = URL(string: "http://localhost:\(port)/#k=\(trimmed)\(files)"), isValidMacLaunchURL(url) else {
        return nil
    }
    return url
}

func buildMacHandedURL(port: Int, handed: String) -> URL? {
    guard let url = URL(string: "http://localhost:\(port)/#f=\(handed)"), isValidMacLaunchURL(url) else { return nil }
    return url
}

func isTrustedMacPathPermissions(mode: mode_t, uid: uid_t, gid: gid_t, currentUid: uid_t = getuid()) -> Bool {
    guard uid == 0 || uid == currentUid else { return false }
    guard (mode & 0o002) == 0 else { return false }
    // Allow standard macOS /Applications admin (gid 80) or wheel (gid 0) group-writability,
    // while rejecting world-writable or general-group-writable (e.g. staff) paths.
    if (mode & 0o020) != 0 && gid != 0 && gid != 80 {
        return false
    }
    return true
}

private func resolvedTrustedMacPath(_ path: String, expectedType: mode_t, currentUid: uid_t) -> String? {
    let resolvedPath = URL(fileURLWithPath: path).resolvingSymlinksInPath().path
    var st = stat()
    guard lstat(resolvedPath, &st) == 0,
          (st.st_mode & S_IFMT) == expectedType,
          isTrustedMacPathPermissions(mode: st.st_mode, uid: st.st_uid, gid: st.st_gid, currentUid: currentUid) else {
        return nil
    }
    let parentPath = URL(fileURLWithPath: resolvedPath).deletingLastPathComponent().path
    var parentSt = stat()
    guard stat(parentPath, &parentSt) == 0,
          (parentSt.st_mode & S_IFMT) == S_IFDIR,
          ((parentSt.st_mode & 0o002) == 0 || (parentSt.st_mode & 0o1000) != 0) else {
        return nil
    }
    return resolvedPath
}

func trustedMacExecutablePath(_ path: String, currentUid: uid_t = getuid()) -> String? {
    guard let resolvedPath = resolvedTrustedMacPath(path, expectedType: S_IFREG, currentUid: currentUid),
          FileManager.default.isExecutableFile(atPath: resolvedPath) else {
        return nil
    }
    return resolvedPath
}

/// Validates a candidate Node.js binary path from `install-root.txt` or runtime directories.
/// Rejects symlinks to non-`node` binaries, world/group-writable paths, and temporary directories.
func trustedMacNodeBinaryPath(_ path: String, currentUid: uid_t = getuid()) -> String? {
    guard let resolvedPath = trustedMacExecutablePath(path, currentUid: currentUid) else {
        return nil
    }
    guard URL(fileURLWithPath: resolvedPath).lastPathComponent == "node" else {
        return nil
    }
    let blockedPrefixes = ["/tmp/", "/private/tmp/", "/var/tmp/", "/private/var/tmp/"]
    if blockedPrefixes.contains(where: { resolvedPath.hasPrefix($0) }) {
        return nil
    }
    return resolvedPath
}

func trustedMacAppBundlePath(_ path: String, currentUid: uid_t = getuid()) -> String? {
    guard URL(fileURLWithPath: path).resolvingSymlinksInPath().path.hasSuffix(".app"),
          let resolvedBundle = resolvedTrustedMacPath(path, expectedType: S_IFDIR, currentUid: currentUid),
          let execPath = Bundle(path: resolvedBundle)?.executablePath,
          trustedMacExecutablePath(execPath, currentUid: currentUid) != nil else {
        return nil
    }
    return resolvedBundle
}

func findTrustedMacChromiumBinary(candidates: [String], currentUid: uid_t = getuid()) -> String? {
    candidates.compactMap { trustedMacExecutablePath($0, currentUid: currentUid) }.first
}

func buildMacNetworkPairingURL(origin: String, token: String) -> URL? {
    let trimmedOrigin = origin.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
    guard isValidMacNetworkOrigin(trimmedOrigin), isHexToken64(trimmedToken) else { return nil }
    return URL(string: "\(trimmedOrigin)/#k=\(trimmedToken)")
}
