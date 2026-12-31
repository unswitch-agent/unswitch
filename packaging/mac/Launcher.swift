// Unswitch for Mac: a small menu-bar app that runs the local runtime and opens it in the browser.
// Built by packaging/mac/build.sh. No third-party code. Its only network use is authenticating
// with the runtime it spawned on 127.0.0.1 to mint a single-use 60-second browser pairing link.
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreImage
import CryptoKit
import Darwin
import Foundation
import UserNotifications

let env = ProcessInfo.processInfo.environment
let fm = FileManager.default
let home = fm.homeDirectoryForCurrentUser.path
let background = CommandLine.arguments.contains("--background")
let cliBrowserOverride: String? = {
    for arg in CommandLine.arguments {
        if arg.hasPrefix("--browser=") {
            let val = String(arg.dropFirst("--browser=".count)).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if val == "default" || val == "app" { return val }
        }
    }
    if let envBrowser = env["UNSWITCH_BROWSER"]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
       envBrowser == "default" || envBrowser == "app" {
        return envBrowser
    }
    return nil
}()

func absolute(_ path: String) -> String { URL(fileURLWithPath: path).standardizedFileURL.path }
func resolved(_ path: String) -> String { URL(fileURLWithPath: path).resolvingSymlinksInPath().path }
func validPort(_ candidate: Int?) -> Int {
    guard let p = candidate, (1024...65535).contains(p) else { return 8787 }
    return p
}

#if DEBUG
// Debug-only overrides for automated launcher tests.
let dataDir = absolute(env["UNSWITCH_DATA_DIR"] ?? home + "/Library/Application Support/Unswitch")
let logDir = absolute(env["UNSWITCH_LOG_DIR"] ?? home + "/Library/Logs/Unswitch")
let firstPort = validPort(Int(env["UNSWITCH_PORT"] ?? ""))
let quiet = env["UNSWITCH_TEST_QUIET"] != nil
#else
let dataDir = absolute(home + "/Library/Application Support/Unswitch")
let logDir = absolute(home + "/Library/Logs/Unswitch")
let firstPort = 8787
let quiet = false
#endif

let resources = Bundle.main.resourcePath ?? Bundle.main.bundlePath + "/Contents/Resources"

/// Reads `Resources/install-root.txt` for per-user CLI installs (outside the .app bundle).
/// Returns `(installRoot, nodeOverride)` only if the file and directory are regular, owned by the
/// current user, and not writable by group or others.
func loadInstalledPaths() -> (installRoot: String, nodeOverride: String?)? {
    let configFile = resources + "/install-root.txt"
    var fileSt = stat()
    guard lstat(configFile, &fileSt) == 0,
          (fileSt.st_mode & S_IFMT) == S_IFREG,
          fileSt.st_uid == getuid(),
          (fileSt.st_mode & 0o022) == 0,
          let raw = try? String(contentsOfFile: configFile, encoding: .utf8) else {
        return nil
    }
    let lines = raw.split(whereSeparator: \.isNewline).map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    guard let root = lines.first else { return nil }
    let stdRoot = absolute(root)
    var dirSt = stat()
    guard lstat(stdRoot, &dirSt) == 0,
          (dirSt.st_mode & S_IFMT) == S_IFDIR,
          dirSt.st_uid == getuid(),
          (dirSt.st_mode & 0o022) == 0 else {
        return nil
    }
    let nodeLine: String? = {
        guard lines.count > 1 else { return nil }
        return trustedMacNodeBinaryPath(absolute(lines[1]))
    }()
    return (stdRoot, nodeLine)
}

let installedPaths = loadInstalledPaths()
let installRootDir: String? = installedPaths?.installRoot
let appDir: String = {
    if let root = installedPaths?.installRoot {
        return resolved(root + "/current")
    }
    return resources + "/app"
}()
let nodePath: String = {
    if let root = installedPaths?.installRoot {
        let candidates = [
            root + "/runtime/node/bin/node",
            root + "/runtime/node",
            installedPaths?.nodeOverride,
            resources + "/runtime/node",
        ].compactMap { $0 }
        for c in candidates {
            if let trusted = trustedMacNodeBinaryPath(c) {
                return trusted
            }
        }
    }
    return resources + "/runtime/node"
}()
let logFile = logDir + "/launcher.log"
/// Written while a runtime is up: "<port> <process id>". Kept inside broker-private/ so the sandboxed runtime cannot alter it.
let brokerPrivateDir = dataDir + "/broker-private"
let portFile = brokerPrivateDir + "/runtime-port"

func randomHex(bytes count: Int) -> String {
    var buf = [UInt8](repeating: 0, count: count)
    arc4random_buf(&buf, count)
    return buf.map { String(format: "%02x", $0) }.joined()
}

/// Ensures a private directory exists without following symlinks and has 0700 mode.
func ensurePrivateDir(_ dir: String) -> Bool {
    let parent = (dir as NSString).deletingLastPathComponent
    if !parent.isEmpty && parent != dir {
        try? fm.createDirectory(atPath: parent, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }
    var fd = open(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    if fd < 0 {
        guard errno == ENOENT, mkdir(dir, 0o700) == 0 else { return false }
        fd = open(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { return false }
    }
    defer { close(fd) }
    var st = stat()
    guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR, st.st_uid == getuid() else { return false }
    return fchmod(fd, 0o700) == 0
}

/// Writes a private 0600 file atomically via a unique sibling temp file and rename.
func writePrivateFile(_ path: String, contents: String) {
    let parent = (path as NSString).deletingLastPathComponent
    if parent == brokerPrivateDir, !ensurePrivateDir(brokerPrivateDir) { return }
    let tmp = "\(path).tmp.\(getpid()).\(randomHex(bytes: 8))"
    let fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0o600)
    guard fd >= 0 else { return }
    var ok = false
    defer {
        close(fd)
        if !ok { unlink(tmp) }
    }
    guard fchmod(fd, 0o600) == 0 else { return }
    let data = Data(contents.utf8)
    let wroteAll = data.withUnsafeBytes { raw -> Bool in
        guard let base = raw.baseAddress else { return data.isEmpty }
        var offset = 0
        while offset < raw.count {
            let n = Darwin.write(fd, base.advanced(by: offset), raw.count - offset)
            if n < 0 {
                if errno == EINTR { continue }
                return false
            }
            if n == 0 { return false }
            offset += n
        }
        return true
    }
    guard wroteAll else { return }
    guard rename(tmp, path) == 0 else { return }
    ok = true
}

/// Rotate launcher-only status messages when the log reaches about 5 MB.
final class Log {
    private let queue = DispatchQueue(label: "com.unswitch.app.log")
    private var fd: Int32 = -1
    private var size = 0

    init() {
        guard ensurePrivateDir(logDir) else { return }
        openFile()
    }

    private func openFile() {
        fd = open(logFile, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { return }
        var st = stat()
        guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_uid == getuid(), st.st_nlink == 1 else {
            close(fd)
            fd = -1
            return
        }
        fchmod(fd, 0o600)
        size = Int(lseek(fd, 0, SEEK_END))
    }

    private func write(_ data: Data) {
        queue.async { [self] in
            if size > 0, size + data.count > 5_000_000 {
                close(fd)
                rename(logFile, logFile + ".1")
                openFile()
            }
            guard fd >= 0 else { return }
            data.withUnsafeBytes { _ = Darwin.write(fd, $0.baseAddress, $0.count) }
            size += data.count
        }
    }

    func note(_ text: String) { write(Data("[launcher] \(text)\n".utf8)) }

    /// Returns once everything handed to write() is in the file.
    func flush() { queue.sync {} }

    func lastLines(_ count: Int) -> String {
        flush()
        let readFd = open(logFile, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard readFd >= 0 else { return "" }
        defer { close(readFd) }
        var st = stat()
        guard fstat(readFd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_uid == getuid() else { return "" }
        let start = st.st_size > 4000 ? st.st_size - 4000 : 0
        guard lseek(readFd, start, SEEK_SET) >= 0 else { return "" }
        let length = Int(st.st_size - start)
        if length <= 0 { return "" }
        var buf = [UInt8](repeating: 0, count: length)
        var offset = 0
        while offset < length {
            let n = Darwin.read(readFd, &buf[offset], length - offset)
            if n < 0 {
                if errno == EINTR { continue }
                break
            }
            if n == 0 { break }
            offset += n
        }
        let text = String(decoding: buf.prefix(offset), as: UTF8.self)
        return text.split(separator: "\n").filter { $0.hasPrefix("[launcher] ") }.suffix(count).map { String($0.prefix(300)) }.joined(separator: "\n")
    }
}

let log = Log()

/// A port can be used when 127.0.0.1 can be bound, as the runtime will do, and ::1 can also be bound
/// (ensuring nothing is listening on IPv6 loopback, which a browser may try first for "localhost").
func portIsFree(_ port: Int) -> Bool {
    guard (1024...65535).contains(port) else { return false }
    var v4 = sockaddr_in()
    (v4.sin_len, v4.sin_family, v4.sin_port) = (UInt8(MemoryLayout<sockaddr_in>.size), sa_family_t(AF_INET), in_port_t(port).bigEndian)
    v4.sin_addr.s_addr = inet_addr("127.0.0.1")
    let s4 = socket(AF_INET, SOCK_STREAM, 0)
    guard s4 >= 0 else { return false }
    var reuse: Int32 = 1
    _ = setsockopt(s4, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))
    let v4Ok = withUnsafePointer(to: &v4) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(s4, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0 }
    }
    close(s4)
    guard v4Ok else { return false }

    let s6 = socket(AF_INET6, SOCK_STREAM, 0)
    guard s6 >= 0 else { return errno == EAFNOSUPPORT || errno == EPROTONOSUPPORT }
    defer { close(s6) }
    var v6Only: Int32 = 1
    _ = setsockopt(s6, IPPROTO_IPV6, IPV6_V6ONLY, &v6Only, socklen_t(MemoryLayout<Int32>.size))
    _ = setsockopt(s6, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))
    var v6 = sockaddr_in6()
    (v6.sin6_len, v6.sin6_family, v6.sin6_port) = (UInt8(MemoryLayout<sockaddr_in6>.size), sa_family_t(AF_INET6), in_port_t(port).bigEndian)
    v6.sin6_addr = in6addr_loopback
    let rc6 = withUnsafePointer(to: &v6) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(s6, $0, socklen_t(MemoryLayout<sockaddr_in6>.size)) }
    }
    if rc6 == 0 { return true }
    return errno == EAFNOSUPPORT || errno == EADDRNOTAVAIL
}

/// Starts a program in its own process group, so that it and everything it starts can be stopped together.
/// `input` reaches the program on its standard input through a pipe. Unlike the environment and the
/// arguments, other processes of the same user cannot read it.
func spawnInGroup(_ arguments: [String], environment: [String: String], directory: String, output: Int32, input: String) -> pid_t {
    var inputPipe: [Int32] = [-1, -1]
    guard pipe(&inputPipe) == 0 else { return -1 }
    _ = fcntl(inputPipe[0], F_SETFD, FD_CLOEXEC)
    _ = fcntl(inputPipe[1], F_SETFD, FD_CLOEXEC)
    var actions: posix_spawn_file_actions_t?
    posix_spawn_file_actions_init(&actions)
    posix_spawn_file_actions_adddup2(&actions, inputPipe[0], 0)
    posix_spawn_file_actions_adddup2(&actions, output, 1)
    posix_spawn_file_actions_adddup2(&actions, output, 2)
    posix_spawn_file_actions_addchdir_np(&actions, directory)
    var attributes: posix_spawnattr_t?
    posix_spawnattr_init(&attributes)
    // The launcher ignores SIGTERM and SIGINT to handle them itself. The runtime must not inherit that.
    var all = sigset_t(), none = sigset_t()
    sigfillset(&all)
    sigemptyset(&none)
    posix_spawnattr_setsigdefault(&attributes, &all)
    posix_spawnattr_setsigmask(&attributes, &none)
    posix_spawnattr_setpgroup(&attributes, 0)
    posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_CLOEXEC_DEFAULT))
    let argv = arguments.map { strdup($0) } + [nil]
    let envp = environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
    var pid: pid_t = 0
    let result = posix_spawn(&pid, arguments[0], &actions, &attributes, argv, envp)
    (argv + envp).forEach { free($0) }
    posix_spawn_file_actions_destroy(&actions)
    posix_spawnattr_destroy(&attributes)
    // Written while this process still holds the read end, so a program that died at once cannot
    // raise SIGPIPE here. Closing the write end afterwards gives the program end-of-file after the input.
    if result == 0 {
        let bytes = Array(input.utf8)
        if Darwin.write(inputPipe[1], bytes, bytes.count) != bytes.count { log.note("the started program did not receive its input") }
    }
    close(inputPipe[1])
    close(inputPipe[0])
    return result == 0 ? pid : -1
}

/// Stops a runtime and everything it started: asks first, then forces after six seconds so
/// broker cleanup (including detached Gondolin guest monitors and temp dirs) can finish cleanly.
func stopGroup(_ group: pid_t) {
    guard group > 1, kill(-group, SIGTERM) == 0 else { return }
    var waited = 0
    while kill(-group, 0) == 0, waited < 60 {
        usleep(100_000)
        waited += 1
    }
    if kill(-group, 0) == 0 {
        kill(-group, SIGKILL)
    }
}

private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

let identifier = Bundle.main.bundleIdentifier ?? "com.unswitch.app"
let reopenNotification = Notification.Name("\(identifier).open")

final class AppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    private enum State: String {
        case starting = "Starting…", running = "Running on this computer", stopped = "Stopped"
    }

    private var statusItem: NSStatusItem?
    private let statusLine = NSMenuItem(title: State.stopped.rawValue, action: nil, keyEquivalent: "")
    private var state = State.stopped { didSet { statusLine.title = state.rawValue } }
    private var port = firstPort
    private var pid: pid_t = 0
    private var launcherSecret = ""
    private var openWhenUp = !background
    /// A second launch arrived before the runtime was up: open the address then, without pairing.
    private var openPlainWhenUp = false
    /// "New Window" was requested before the runtime was up.
    private var newWindowWhenUp = false
    /// Menu bar "Pair Browser…" was clicked before the runtime was up: mint a pairing link when ready.
    private var pairWhenUp = false
    /// Menu bar "Generate Pairing Link…" was clicked before the runtime was up.
    private var copyPairWhenUp = false
    /// Files were sent from Finder before the runtime was up.
    private var handedWhenUp: [String] = []
    /// Where the menu in Finder reaches this launcher, for as long as it is held here.
    private var finderPort: CFMessagePort?
    /// The skills for the menus, as the runtime last gave them.
    private var menuSkills: Data?
    /// The menus of this app that list the skills. They are filled while they open.
    private let skillMenus = NSHashTable<NSMenu>.weakObjects()
    private let shortcutsItem = NSMenuItem(title: "Keyboard Shortcuts", action: #selector(toggleShortcuts), keyEquivalent: "")
    /// In the menu bar. It names its shortcut only while that works.
    private var screenPartItem: NSMenuItem?
    private var hotKeys: [EventHotKeyRef] = []
    private var hotKeyHandler: EventHandlerRef?
    private var capturing = false
    private let menuSkillsLock = NSLock()
    private var focusInFlight = false
    private var quitting = false
    private var updating = false
    private var asking = false
    private var tailscalePollGeneration = 0
    private var signals: [DispatchSourceSignal] = []
    private var backgroundActivity: NSObjectProtocol?
    private let noRedirectDelegate = NoRedirectDelegate()
    private lazy var session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.connectionProxyDictionary = [:]
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        return URLSession(configuration: configuration, delegate: noRedirectDelegate, delegateQueue: nil)
    }()

    /// macOS keeps the permission with the app bundle, and ends a program that asks without one.
    private lazy var notifications: UNUserNotificationCenter? =
        quiet || Bundle.main.bundleIdentifier == nil || !Bundle.main.bundlePath.hasSuffix(".app") ? nil : .current()
    /// macOS answered the last request with an error.
    private var promptRefused = false

    private func installMainMenu() {
        let mainMenu = NSMenu()
        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.autoenablesItems = false
        let openItem = appMenu.addItem(withTitle: "Open Unswitch", action: #selector(openApp), keyEquivalent: "")
        openItem.target = self
        let newWindowItem = appMenu.addItem(withTitle: "New Window", action: #selector(openNewWindow), keyEquivalent: "n")
        newWindowItem.target = self
        let pairItem = appMenu.addItem(withTitle: "Pair Browser…", action: #selector(pairBrowser), keyEquivalent: "")
        pairItem.target = self
        let copyPairItem = appMenu.addItem(withTitle: "Generate Pairing Link…", action: #selector(generatePairingLink), keyEquivalent: "")
        copyPairItem.target = self
        appMenu.addItem(.separator())
        let updateItem = appMenu.addItem(withTitle: "Check for Updates…", action: #selector(checkUpdates), keyEquivalent: "")
        updateItem.target = self
        let logItem = appMenu.addItem(withTitle: "Show Log", action: #selector(showLog), keyEquivalent: "")
        logItem.target = self
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit Unswitch", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        NSApp.mainMenu = mainMenu
    }

    private func ensureDockPresence() {
        guard !quiet else { return }
        if NSApp.activationPolicy() != .regular {
            NSApp.setActivationPolicy(.regular)
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMainMenu()
        // Set before the launch ends, or a click that started the app is lost.
        notifications?.delegate = self
        NSApp.servicesProvider = self
        // Finder reads the entries at the next sign-in otherwise.
        if !quiet { NSUpdateDynamicServices() }
        listenToFinder()
        restoreServices()
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        let image = NSImage(systemSymbolName: "bubble.left.and.text.bubble.right", accessibilityDescription: "Unswitch")
        image?.isTemplate = true
        item.button?.image = image
        if image == nil { item.button?.title = "U" }
        item.button?.setAccessibilityTitle("Unswitch")
        item.button?.toolTip = "Unswitch"
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.addItem(withTitle: "Open Unswitch", action: #selector(openApp), keyEquivalent: "").target = self
        menu.addItem(withTitle: "New Window", action: #selector(openNewWindow), keyEquivalent: "").target = self
        menu.addItem(.separator())
        screenPartItem = addSkillEntries(to: menu)
        shortcutsItem.target = self
        menu.addItem(shortcutsItem)
        menu.addItem(.separator())
        menu.addItem(withTitle: "Pair Browser…", action: #selector(pairBrowser), keyEquivalent: "").target = self
        menu.addItem(withTitle: "Generate Pairing Link…", action: #selector(generatePairingLink), keyEquivalent: "").target = self
        statusLine.isEnabled = false
        menu.addItem(statusLine)
        menu.addItem(.separator())
        menu.addItem(withTitle: "Check for Updates…", action: #selector(checkUpdates), keyEquivalent: "").target = self
        menu.addItem(withTitle: "Show Log", action: #selector(showLog), keyEquivalent: "").target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit Unswitch", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        item.menu = menu
        statusItem = item
        acceptDrops(on: item)
        clearPictures()
        setShortcuts(UserDefaults.standard.bool(forKey: Self.shortcutsKey))

        DistributedNotificationCenter.default().addObserver(
            self,
            selector: #selector(openFromSecondLaunch),
            name: reopenNotification,
            object: nil
        )

        // A plain "kill" of the launcher quits it properly, taking the runtime with it.
        for number in [SIGTERM, SIGINT] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { NSApp.terminate(nil) }
            source.resume()
            signals.append(source)
        }
        _ = ensurePrivateDir(dataDir)
        backgroundActivity = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical],
            reason: "Keep local Unswitch runtime and scheduled tasks responsive"
        )
        stopLeftover()
        startRuntime()
    }

    /// A runtime left behind by a launcher that was force-quit would still hold the port and the data: stop it first.
    private func stopLeftover() {
        var dirSt = stat()
        guard lstat(brokerPrivateDir, &dirSt) == 0, (dirSt.st_mode & S_IFMT) == S_IFDIR, dirSt.st_uid == getuid() else { return }
        let fd = open(portFile, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { return }
        defer { close(fd) }
        var fileSt = stat()
        guard fstat(fd, &fileSt) == 0, (fileSt.st_mode & S_IFMT) == S_IFREG, fileSt.st_uid == getuid(), fileSt.st_size > 0, fileSt.st_size <= 256 else { return }
        var buf = [UInt8](repeating: 0, count: Int(fileSt.st_size))
        let n = Darwin.read(fd, &buf, buf.count)
        guard n > 0, let text = String(bytes: buf.prefix(n), encoding: .utf8) else { return }
        let parts = text.split(whereSeparator: \.isWhitespace)
        guard parts.count == 2, let group = pid_t(parts[1]), group > 1 else { return }
        var members = [pid_t](repeating: 0, count: 256)
        let count = proc_listpgrppids(group, &members, Int32(members.count * MemoryLayout<pid_t>.size))
        let ours = members.prefix(Int(max(count, 0)) / MemoryLayout<pid_t>.stride).contains { member in
            var path = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
            return proc_pidpath(member, &path, UInt32(path.count)) > 0 && resolved(String(cString: path)) == resolved(nodePath)
        }
        guard ours else { return }
        log.note("stopping a runtime left over from an earlier launch")
        stopGroup(group)
    }

    private func startRuntime() {
        guard pid == 0, !quitting else { return }
        // Wait briefly for `firstPort` (8787) to release after a restart/update before drifting to
        // a fallback port, since paired browser sessions and the Tailscale HTTPS port depend on it.
        var preferredFree = portIsFree(firstPort)
        if !preferredFree {
            for _ in 0..<16 {
                usleep(150_000)
                if portIsFree(firstPort) {
                    preferredFree = true
                    break
                }
            }
        }
        guard let free = preferredFree ? firstPort : (firstPort..<min(firstPort + 10, 65536)).first(where: portIsFree) else {
            log.note("no free port from \(firstPort) to \(min(firstPort + 9, 65535))")
            return runtimeStopped()
        }
        port = free
        if free != firstPort {
            log.note("WARNING: default port \(firstPort) is occupied by another process; starting on port \(free). Sessions are bound to their pairing origin.")
            DispatchQueue.main.async {
                let alert = NSAlert()
                alert.alertStyle = .warning
                alert.messageText = "Unswitch started on port \(free)"
                alert.informativeText = "Port \(firstPort) was already in use by another process on this computer. Unswitch switched to port \(free) and requires a fresh pairing link for this port. Check what is using port \(firstPort) if this was unexpected."
                alert.addButton(withTitle: "OK")
                alert.runModal()
            }
        }
        let secret = randomHex(bytes: 32)
        launcherSecret = secret

        // Never persist child output. It can contain credentials and application data.
        let sink = open("/dev/null", O_WRONLY | O_CLOEXEC)
        guard sink >= 0 else { return runtimeStopped() }
        defer { close(sink) }
        // System directories come before user-writable paths; only required env vars are passed on.
        // The secret itself goes to the runtime's standard input: the environment of a process (and of
        // the tsx wrapper in front of it) can be read by anything running as the same user.
        let environment = [
            "NODE_ENV": "production",
            "UNSWITCH_PORT": String(port),
            "UNSWITCH_DATA_DIR": dataDir,
            "UNSWITCH_LOG_DIR": logDir,
            "UNSWITCH_APP_PATH": Bundle.main.bundlePath,
            "UNSWITCH_BUNDLED_MODELS_DIR": resources + "/models",
            "UNSWITCH_LAUNCHER_SECRET_STDIN": "1",
            "HOME": home,
            "USER": NSUserName(),
            "LANG": env["LANG"] ?? "en_US.UTF-8",
            "TMPDIR": env["TMPDIR"] ?? NSTemporaryDirectory(),
            "PATH": "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin:\(home)/.local/bin",
        ]
        log.note("starting the runtime on port \(port)")
        let child = spawnInGroup([nodePath, "--disable-sigusr1", "server/boot.mjs"], environment: environment, directory: appDir, output: sink, input: secret + "\n")
        guard child > 0 else {
            log.note("the runtime could not be started")
            return runtimeStopped()
        }
        pid = child
        state = .starting
        writePrivateFile(portFile, contents: "\(port) \(child)\n")
        Thread.detachNewThread {
            var status: Int32 = 0
            while waitpid(child, &status, 0) < 0, errno == EINTR {}
            DispatchQueue.main.async { self.runtimeExited(child, status) }
        }
        verifyRuntimeReady(child)
    }

    private typealias TailscaleSetupError = (code: String?, message: String, actionUrl: String?, command: String?)

    /// Calls POST /internal/launcher-pair with an HMAC-SHA256 challenge and verifies the runtime's
    /// reply HMAC before trusting the listener on 127.0.0.1:<port>.
    private func callLauncherPair(
        mint: Bool,
        network: Bool = false,
        completion: @escaping (
            _ tokenOrOk: String?,
            _ hasSessions: Bool,
            _ origin: String?,
            _ setupError: TailscaleSetupError?
        ) -> Void
    ) {
        guard !launcherSecret.isEmpty, let url = URL(string: "http://127.0.0.1:\(port)/internal/launcher-pair") else {
            return completion(nil, false, nil, nil)
        }
        let secret = launcherSecret
        let nonce = String(format: "%012llx", UInt64(Date().timeIntervalSince1970 * 1000)) + randomHex(bytes: 24)
        let prefix = mint ? "pair" : "check"
        let proof = hmacSha256Hex(secret: secret, message: "\(prefix):\(nonce)")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = network ? 70 : 2
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var payload: [String: Any] = ["nonce": nonce, "proof": proof, "mint": mint]
        if mint && network { payload["target"] = "network" }
        request.httpBody = try? JSONSerialization.data(withJSONObject: payload)

        session.dataTask(with: request) { data, response, _ in
            guard let http = response as? HTTPURLResponse else {
                return DispatchQueue.main.async { completion(nil, false, nil, nil) }
            }
            if http.statusCode == 409,
               let data,
               let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
               let errMsg = obj["error"] as? String {
                let code = obj["code"] as? String
                let rawAction = obj["actionUrl"] as? String
                let safeAction = rawAction.flatMap { isAllowedTailscaleSetupURL($0) ? $0 : nil }
                let rawCommand = obj["command"] as? String
                let command = rawCommand == "sudo tailscale set --operator=$USER" ? rawCommand : nil
                return DispatchQueue.main.async {
                    completion(nil, false, nil, (code: code, message: errMsg, actionUrl: safeAction, command: command))
                }
            }
            guard
                http.statusCode == 200,
                let data,
                let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                obj["ok"] as? Bool == true,
                let replyProof = obj["proof"] as? String
            else {
                return DispatchQueue.main.async { completion(nil, false, nil, nil) }
            }

            let replyOrigin = (mint && network) ? (obj["origin"] as? String) : nil
            let verified = verifyLauncherReplyProof(
                secret: secret,
                nonce: nonce,
                mint: mint,
                replyProof: replyProof,
                token: obj["token"] as? String,
                origin: replyOrigin
            )
            let hasSessions = obj["hasSessions"] as? Bool ?? false
            let verifiedOrigin = verified != nil ? replyOrigin : nil
            DispatchQueue.main.async { completion(verified, hasSessions, verifiedOrigin, nil) }
        }.resume()
    }

    /// Hands over files, for which the answer is their one-time ID, or asks for the skills.
    private func callLauncher(_ kind: String, _ body: String = "", completion: @escaping (String?) -> Void) {
        guard !launcherSecret.isEmpty, let url = URL(string: "http://127.0.0.1:\(port)/internal/launcher-\(kind)") else {
            return completion(nil)
        }
        let secret = launcherSecret
        let nonce = String(format: "%012llx", UInt64(Date().timeIntervalSince1970 * 1000)) + randomHex(bytes: 24)
        let proof = launcherMessageProof(secret: secret, kind: kind, nonce: nonce, body: body)
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        // Looking at files on a slow drive takes a while.
        request.timeoutInterval = 30
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["nonce": nonce, "proof": proof, "body": body])
        session.dataTask(with: request) { data, response, _ in
            let obj = (response as? HTTPURLResponse)?.statusCode == 200
                ? data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any] : nil
            let answer = verifyLauncherAnswer(
                secret: secret, kind: kind, nonce: nonce, answer: obj?["answer"] as? String, proof: obj?["proof"] as? String
            )
            DispatchQueue.main.async { completion(answer) }
        }.resume()
    }

    /// Shows the prompt of macOS. It only appears for the first answer, and does nothing after that. It closes after a few
    /// seconds, so Unswitch says first where to look. macOS can also refuse without a prompt, and then still says that nobody was asked.
    private func askForNotifications() {
        notifications?.requestAuthorization(options: [.alert, .sound]) { _, error in
            if let error = error as NSError? { log.note("macOS did not allow notifications (\(error.domain) \(error.code))") }
            DispatchQueue.main.async {
                self.promptRefused = error != nil
                self.waitForAlerts(self.pid, answered: true)
            }
        }
    }

    /// Waits at the runtime for notifications, for as long as this one runs. Each answer comes after 20 seconds at the latest.
    /// With `answered` it only tells the runtime at once what the person chose, while another call keeps waiting.
    private func waitForAlerts(_ child: pid_t, answered: Bool = false) {
        guard let notifications, child == pid, state == .running else { return }
        notifications.getNotificationSettings { settings in
            let status = settings.authorizationStatus
            DispatchQueue.main.async {
                guard child == self.pid, self.state == .running else { return }
                let allowed: String
                switch status {
                case .notDetermined: allowed = self.promptRefused ? "none" : "ask"
                case .denied: allowed = "off"
                default: allowed = "on"
                }
                self.callLauncher("alerts", #"{"state":"\#(allowed)","answered":\#(answered)}"#) { answer in
                    guard let orders = alertOrders(answer) else {
                        if answered { return }
                        return DispatchQueue.main.asyncAfter(deadline: .now() + 5) { self.waitForAlerts(child) }
                    }
                    for alert in orders.alerts { self.showAlert(alert) }
                    if orders.ask { self.askForNotifications() }
                    if orders.settings { self.openNotificationSettings() }
                    if !answered { self.waitForAlerts(child) }
                }
            }
        }
    }

    private func showAlert(_ alert: AlertOrders.Alert) {
        let content = UNMutableNotificationContent()
        content.title = alert.title
        content.body = alert.body
        content.sound = .default
        content.userInfo = ["path": alert.path]
        notifications?.add(UNNotificationRequest(identifier: alert.id, content: content, trigger: nil)) { error in
            if let error = error as NSError? { log.note("macOS did not show a notification (\(error.domain) \(error.code))") }
        }
    }

    private func openNotificationSettings() {
        guard let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(identifier)") else { return }
        NSWorkspace.shared.open(url)
    }

    /// Without this, macOS shows nothing while Unswitch is the app in front.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .list, .sound])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let path = response.notification.request.content.userInfo["path"] as? String
        DispatchQueue.main.async {
            if let path, isAlertPath(path) { self.openAlert(path) }
            completionHandler()
        }
    }

    /// Brings the open window to the front and has it show the page. Without a window, a new one opens there.
    private func openAlert(_ path: String) {
        guard state == .running else { return openApp() }
        focusExistingChromiumWindow(port: port) { focused in
            if focused { return self.callLauncher("alerts", #"{"opened":"\#(path)","state":"on"}"#) { _ in } }
            guard let url = URL(string: "http://localhost:\(self.port)\(path)") else { return }
            self.openBrowserURL(url)
        }
    }

    /// "Send to Unswitch" under Services, for files in Finder and for selected text and links in other apps. Any program in the login session can call a service, so this fills in a message for the
    /// person to send, and never creates a pairing link for a runtime that is up.
    @objc func sendToUnswitch(_ pasteboard: NSPasteboard, userData: String?, error: AutoreleasingUnsafeMutablePointer<NSString?>?) {
        send(picked(pasteboard))
    }

    /// "Run Unswitch skill…" under Services. The skills are listed in the window. A list opened here, at the pointer, stayed invisible
    /// on macOS 27 when Finder had asked for it.
    @objc func runUnswitchSkill(_ pasteboard: NSPasteboard, userData: String?, error: AutoreleasingUnsafeMutablePointer<NSString?>?) {
        send(picked(pasteboard, choose: true))
    }

    /// The Unswitch menu in Finder asks and sends here.
    private func listenToFinder() {
        var context = CFMessagePortContext(version: 0, info: Unmanaged.passUnretained(self).toOpaque(), retain: nil, release: nil, copyDescription: nil)
        let port = CFMessagePortCreateLocal(nil, FinderPort.name as CFString, { _, message, data, info in
            guard let info else { return nil }
            let launcher = Unmanaged<AppDelegate>.fromOpaque(info).takeUnretainedValue()
            return launcher.answerFinder(message, data as Data?).map { Unmanaged.passRetained($0 as CFData) }
        }, &context, nil)
        guard let port else { return log.note("the menu in Finder can't reach this copy of Unswitch") }
        CFMessagePortSetDispatchQueue(port, DispatchQueue(label: FinderPort.name, qos: .userInteractive))
        finderPort = port
    }

    /// Runs on the queue of the port. Finder waits for the answer before it opens its menu, so a busy runtime gets half a second,
    /// and then the list is the one it gave last.
    private func answerFinder(_ message: Int32, _ data: Data?) -> Data? {
        if message == FinderPort.files, let data, let picked = try? JSONDecoder().decode(PickedInFinder.self, from: data) {
            DispatchQueue.main.async { self.send(handedFilesBody(paths: picked.paths, text: picked.text, skill: picked.skill, choose: picked.choose)) }
            return Data("ok".utf8)
        }
        guard message == FinderPort.skills else { return nil }
        let answered = DispatchSemaphore(value: 0)
        DispatchQueue.main.async { self.askForSkills { answered.signal() } }
        _ = answered.wait(timeout: .now() + 0.5)
        return menuSkillsLock.withLock { menuSkills }
    }

    /// Puts the two entries of Services back into the right-click menu, once, where v0.1.30 hid them.
    private func restoreServices() {
        let hidden = "finderMenuReplacesServices"
        guard !quiet, Bundle.main.bundleIdentifier == FinderServices.app, UserDefaults.standard.bool(forKey: hidden) else { return }
        let preferences = FinderServices.preferences as CFString, key = FinderServices.key as CFString
        let now = CFPreferencesCopyAppValue(key, preferences) as? [String: Any] ?? [:]
        CFPreferencesSetAppValue(key, FinderServices.restored(now) as CFDictionary, preferences)
        guard CFPreferencesAppSynchronize(preferences) else { return }
        UserDefaults.standard.removeObject(forKey: hidden)
        NSUpdateDynamicServices()
    }

    private func askForSkills(_ done: @escaping () -> Void = {}) {
        callLauncher("skills") { list in
            if let list { self.menuSkillsLock.withLock { self.menuSkills = Data(list.utf8) } }
            done()
        }
    }

    /// Files if there are any. Finder also offers their names as text, and a link comes with its title.
    private func picked(_ pasteboard: NSPasteboard, choose: Bool = false) -> String? {
        let found = pasteboard.readObjects(forClasses: [NSURL.self]) as? [NSURL] ?? []
        let paths = found.compactMap { $0.isFileURL ? $0.filePathURL?.path : nil }
        if !paths.isEmpty { return handedFilesBody(paths: paths, choose: choose) }
        let links = found.compactMap(\.absoluteString), text = pasteboard.string(forType: .string)
        guard !links.isEmpty || text?.isEmpty == false else { return nil }
        return handedFilesBody(paths: [], text: links.isEmpty ? text : nil, links: links, choose: choose)
    }

    private func send(_ body: String?) {
        guard let body else { return }
        ensureDockPresence()
        if state == .running { return handOver(body, pairing: false) }
        handedWhenUp.append(body)
        if state == .stopped { startRuntime() }
    }

    private func handOver(_ body: String, pairing: Bool) {
        let targetPort = port
        callLauncher("files", body) { id in
            guard let id, let url = buildMacHandedURL(port: targetPort, handed: id) else {
                log.note("could not hand over files from Finder")
                // Without the files, but never without any answer to the click.
                return pairing ? self.openPairedBrowser() : self.openPlainBrowser()
            }
            if pairing { return self.openPairedBrowser(handed: id) }
            if quiet { return log.note("would open http://localhost:\(targetPort)/ with files from Finder") }
            self.openBrowserURL(url)
        }
    }

    /// Up means our exact spawned runtime answered with a valid HMAC identity proof.
    // Recovery confirmation and migration can keep the broker offline on first launch.
    private func verifyRuntimeReady(_ child: pid_t, deadline: Date = Date().addingTimeInterval(30 * 60)) {
        guard child == pid, state == .starting else { return }
        callLauncherPair(mint: false) { verified, hasSessions, _, _ in
            guard child == self.pid, self.state == .starting else { return }
            guard verified != nil else {
                if Date() >= deadline {
                    log.note("the runtime did not become ready within 30 minutes; stopping it")
                    DispatchQueue.global(qos: .userInitiated).async { stopGroup(child) }
                    return
                }
                return DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { self.verifyRuntimeReady(child, deadline: deadline) }
            }
            self.state = .running
            log.note("the runtime is up and verified")
            self.waitForAlerts(child)
            if !self.handedWhenUp.isEmpty {
                // The window with the files takes the place of the one that opens at the start.
                for body in self.handedWhenUp { self.handOver(body, pairing: self.openWhenUp && !hasSessions) }
                self.openWhenUp = false
                self.openPlainWhenUp = false
            }
            if self.copyPairWhenUp {
                self.showCopyablePairingLink()
            } else if self.pairWhenUp {
                self.openPairedBrowser()
            } else if self.newWindowWhenUp {
                if hasSessions { self.openPlainBrowser() } else { self.openPairedBrowser() }
            } else if self.openWhenUp {
                if hasSessions { self.openExistingOrPlainBrowser() } else { self.openPairedBrowser() }
            } else if self.openPlainWhenUp {
                self.openExistingOrPlainBrowser()
            }
            self.copyPairWhenUp = false
            self.pairWhenUp = false
            self.newWindowWhenUp = false
            self.openWhenUp = false
            self.openPlainWhenUp = false
            self.handedWhenUp = []
        }
    }

    private func prefersDefaultBrowser() -> Bool {
        if let cliBrowserOverride { return cliBrowserOverride == "default" }
        guard let root = installRootDir else { return false }
        let prefsFile = root + "/launcher-prefs.json"
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: prefsFile)),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return false
        }
        return (obj["browser"] as? String)?.lowercased() == "default"
    }

    private func findChromiumBinary() -> String? {
        let candidates = [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            home + "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            home + "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
            home + "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            home + "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
        ]
        return findTrustedMacChromiumBinary(candidates: candidates)
    }

    private func openBrowserURL(_ url: URL) {
        guard let plan = planMacBrowserLaunch(
            url: url,
            preferDefault: prefersDefaultBrowser(),
            chromiumBinaryPath: findChromiumBinary()
        ) else {
            log.note("refusing unexpected browser URL")
            return
        }
        switch plan {
        case .chromiumAppProcess(let chromeBin, let appFlag):
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: chromeBin)
            proc.arguments = [appFlag]
            proc.standardInput = FileHandle.nullDevice
            proc.standardOutput = FileHandle.nullDevice
            proc.standardError = FileHandle.nullDevice
            do {
                try proc.run()
                if let bundlePath = chromiumAppBundlePath(fromBinaryPath: chromeBin),
                   let bid = Bundle(path: bundlePath)?.bundleIdentifier,
                   let chromeApp = NSRunningApplication.runningApplications(withBundleIdentifier: bid).first {
                    NSApp.yieldActivation(to: chromeApp)
                    chromeApp.activate()
                }
                return
            } catch {
                log.note("Chromium app-mode launch failed, falling back to default browser")
            }
            NSWorkspace.shared.open(url)
        case .workspaceOpen(let targetUrl, let appBundlePath):
            if let appBundlePath {
                let config = NSWorkspace.OpenConfiguration()
                NSWorkspace.shared.open([targetUrl], withApplicationAt: URL(fileURLWithPath: appBundlePath), configuration: config) { _, err in
                    if err != nil {
                        DispatchQueue.main.async { NSWorkspace.shared.open(targetUrl) }
                    }
                }
                return
            }
            NSWorkspace.shared.open(targetUrl)
        }
    }

    private func openPairedBrowser(handed: String? = nil) {
        let targetPort = port
        callLauncherPair(mint: true) { token, _, _, _ in
            guard let token, let url = buildMacPairingURL(port: targetPort, token: token, handed: handed) else {
                log.note("could not mint a pairing link for port \(targetPort)")
                return
            }
            if quiet {
                log.note("would open http://localhost:\(targetPort)/ with a one-time pairing token")
                return
            }
            self.openBrowserURL(url)
        }
    }

    private func makeQRCodeImage(_ text: String, size: CGFloat = 180) -> NSImage? {
        guard let data = text.data(using: .utf8),
              let filter = CIFilter(name: "CIQRCodeGenerator") else {
            return nil
        }
        filter.setValue(data, forKey: "inputMessage")
        filter.setValue("M", forKey: "inputCorrectionLevel")
        guard let output = filter.outputImage else { return nil }
        let extent = output.extent.integral
        guard extent.width > 0, extent.height > 0 else { return nil }
        let innerSize = max(size - 16, extent.width)
        let scale = max(1, floor(innerSize / extent.width))
        let nearest = output.samplingNearest().transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        let ctx = CIContext(options: nil)
        guard let cgImage = ctx.createCGImage(nearest, from: nearest.extent) else { return nil }
        let renderedSize = extent.width * scale
        let canvasSize = renderedSize + 16
        return NSImage(size: NSSize(width: canvasSize, height: canvasSize), flipped: false) { rect in
            NSColor.white.setFill()
            rect.fill()
            NSGraphicsContext.current?.imageInterpolation = .none
            NSImage(cgImage: cgImage, size: NSSize(width: renderedSize, height: renderedSize))
                .draw(in: NSRect(x: 8, y: 8, width: renderedSize, height: renderedSize))
            return true
        }
    }

    private func copyPairingLinkToPasteboard(_ urlString: String) {
        let pb = NSPasteboard.general
        pb.clearContents()
        let item = NSPasteboardItem()
        item.setString(urlString, forType: .string)
        item.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType"))
        item.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.TransientType"))
        pb.writeObjects([item])
        let expectedChangeCount = pb.changeCount
        DispatchQueue.main.asyncAfter(deadline: .now() + 65) {
            if pb.changeCount == expectedChangeCount {
                pb.clearContents()
            }
        }
    }

    private func tailscaleActionButtonTitle(for code: String?) -> String {
        switch code {
        case "not_installed": return "Install Tailscale…"
        case "needs_login": return "Sign in to Tailscale…"
        case "https_disabled", "cert_failed": return "Open Tailscale DNS…"
        default: return "Open Tailscale…"
        }
    }

    private func installedTailscaleAppPath() -> String? {
        ["/Applications/Tailscale.app", home + "/Applications/Tailscale.app"].compactMap { trustedMacAppBundlePath($0) }.first
    }

    private func shouldPollTailscaleSetup(_ code: String?) -> Bool {
        guard let code else { return false }
        return code == "not_installed" || code == "not_connected" || code == "needs_login" || code == "https_disabled"
    }

    private func pollForTailscalePairing(generation: Int, waitingCode: String?, deadline: Date) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) {
            guard generation == self.tailscalePollGeneration, !self.quitting, self.state == .running, Date() < deadline else {
                return
            }
            self.callLauncherPair(mint: true, network: true) { token, _, networkOrigin, setupError in
                guard generation == self.tailscalePollGeneration, !self.quitting, self.state == .running else { return }
                if let setupError {
                    if setupError.code != waitingCode {
                        log.note("tailscale setup state changed")
                        self.presentTailscaleSetupAlert(setupError: setupError, generation: generation)
                        return
                    }
                    if Date() < deadline {
                        self.pollForTailscalePairing(generation: generation, waitingCode: waitingCode, deadline: deadline)
                    }
                    return
                }
                if let token, let networkOrigin {
                    self.presentPairingLinkAlert(token: token, networkOrigin: networkOrigin)
                } else if Date() < deadline {
                    self.pollForTailscalePairing(generation: generation, waitingCode: waitingCode, deadline: deadline)
                }
            }
        }
    }

    private func presentTailscaleSetupAlert(setupError: TailscaleSetupError, generation: Int) {
        guard !quiet else { return }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "Tailscale setup required"
        alert.informativeText = setupError.message
        if let command = setupError.command {
            let cmdField = NSTextField(frame: NSRect(x: 0, y: 0, width: 400, height: 32))
            cmdField.isEditable = false
            cmdField.isSelectable = true
            cmdField.isBezeled = true
            cmdField.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
            cmdField.stringValue = command
            alert.accessoryView = cmdField
            alert.addButton(withTitle: "Copy Command")
            alert.addButton(withTitle: "Try Again")
            alert.addButton(withTitle: "Cancel")
            NSApp.activate(ignoringOtherApps: true)
            let response = alert.runModal()
            if response == .alertFirstButtonReturn {
                let pb = NSPasteboard.general
                pb.clearContents()
                pb.setString(command, forType: .string)
            } else if response == .alertSecondButtonReturn {
                showCopyablePairingLink()
            }
        } else if let actionUrl = setupError.actionUrl, let openUrl = URL(string: actionUrl) {
            alert.addButton(withTitle: tailscaleActionButtonTitle(for: setupError.code))
            alert.addButton(withTitle: "Try Again")
            alert.addButton(withTitle: "Cancel")
            NSApp.activate(ignoringOtherApps: true)
            let response = alert.runModal()
            if response == .alertFirstButtonReturn {
                NSWorkspace.shared.open(openUrl)
                if shouldPollTailscaleSetup(setupError.code) {
                    pollForTailscalePairing(generation: generation, waitingCode: setupError.code, deadline: Date().addingTimeInterval(180))
                }
            } else if response == .alertSecondButtonReturn {
                showCopyablePairingLink()
            }
        } else if let tailscaleAppPath = installedTailscaleAppPath() {
            alert.addButton(withTitle: "Open Tailscale")
            alert.addButton(withTitle: "Try Again")
            alert.addButton(withTitle: "Cancel")
            NSApp.activate(ignoringOtherApps: true)
            let response = alert.runModal()
            if response == .alertFirstButtonReturn {
                NSWorkspace.shared.open(URL(fileURLWithPath: tailscaleAppPath))
                if shouldPollTailscaleSetup(setupError.code) {
                    pollForTailscalePairing(generation: generation, waitingCode: setupError.code, deadline: Date().addingTimeInterval(180))
                }
            } else if response == .alertSecondButtonReturn {
                showCopyablePairingLink()
            }
        } else {
            alert.addButton(withTitle: "Try Again")
            alert.addButton(withTitle: "Cancel")
            NSApp.activate(ignoringOtherApps: true)
            if alert.runModal() == .alertFirstButtonReturn {
                showCopyablePairingLink()
            }
        }
    }

    private func presentPairingLinkAlert(token: String, networkOrigin: String) {
        let targetPort = port
        guard let url = buildMacNetworkPairingURL(origin: networkOrigin, token: token) else {
            log.note("could not mint a pairing link for port \(targetPort)")
            if !quiet {
                let alert = NSAlert()
                alert.alertStyle = .warning
                alert.messageText = "Could not generate a pairing link"
                alert.informativeText = "Make sure Unswitch and Tailscale are running and unlocked, then try again."
                alert.addButton(withTitle: "OK")
                NSApp.activate(ignoringOtherApps: true)
                alert.runModal()
            }
            return
        }
        if quiet {
            log.note("would copy a one-time network pairing link")
            return
        }
        copyPairingLinkToPasteboard(url.absoluteString)
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 420, height: 56))
        field.isEditable = false
        field.isSelectable = true
        field.isBezeled = true
        field.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
        field.usesSingleLineMode = false
        field.cell?.wraps = true
        field.stringValue = url.absoluteString

        let accessory: NSView
        if let qrImage = makeQRCodeImage(url.absoluteString, size: 180) {
            let container = NSView(frame: NSRect(x: 0, y: 0, width: 420, height: 246))
            let qrView = NSImageView(frame: NSRect(x: 120, y: 66, width: 180, height: 180))
            qrView.image = qrImage
            qrView.imageScaling = .scaleProportionallyDown
            container.addSubview(qrView)
            container.addSubview(field)
            accessory = container
        } else {
            accessory = field
        }

        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "One-time pairing link"
        alert.informativeText = "Copied to your clipboard. Scan the QR code with your phone or open this link on another device signed into your Tailscale account within 60 seconds — it works once."
        alert.accessoryView = accessory
        alert.addButton(withTitle: "Done")
        alert.addButton(withTitle: "Copy Link")
        NSApp.activate(ignoringOtherApps: true)
        let response = alert.runModal()
        if response == .alertSecondButtonReturn {
            copyPairingLinkToPasteboard(url.absoluteString)
        }
    }

    private func showCopyablePairingLink() {
        let targetPort = port
        tailscalePollGeneration += 1
        let gen = tailscalePollGeneration
        callLauncherPair(mint: true, network: true) { token, _, networkOrigin, setupError in
            guard gen == self.tailscalePollGeneration, !self.quitting else { return }
            if let setupError {
                log.note("tailscale setup required for pairing link")
                self.presentTailscaleSetupAlert(setupError: setupError, generation: gen)
                return
            }
            guard let token, let networkOrigin else {
                log.note("could not mint a pairing link for port \(targetPort)")
                if !quiet {
                    let alert = NSAlert()
                    alert.alertStyle = .warning
                    alert.messageText = "Could not generate a pairing link"
                    alert.informativeText = "Make sure Unswitch and Tailscale are running and unlocked, then try again."
                    alert.addButton(withTitle: "OK")
                    NSApp.activate(ignoringOtherApps: true)
                    alert.runModal()
                }
                return
            }
            self.presentPairingLinkAlert(token: token, networkOrigin: networkOrigin)
        }
    }

    /// Opens the app address with no pairing token. A browser that is already paired carries on;
    /// any other browser is shown how to open Unswitch from the menu bar.
    private func openPlainBrowser() {
        guard let url = URL(string: "http://localhost:\(port)/") else { return }
        if quiet {
            log.note("would open http://localhost:\(port)/ without a pairing token")
            return
        }
        openBrowserURL(url)
    }

    private func focusExistingChromiumWindowViaAX(chromeApp: NSRunningApplication) -> Bool? {
        guard AXIsProcessTrusted() else { return nil }
        let appEl = AXUIElementCreateApplication(chromeApp.processIdentifier)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &value) == .success,
              let windows = value as? [AXUIElement] else {
            return nil
        }
        var prefixMatch: AXUIElement?
        var exactMatch: AXUIElement?
        for win in windows {
            var titleRef: CFTypeRef?
            guard AXUIElementCopyAttributeValue(win, kAXTitleAttribute as CFString, &titleRef) == .success,
                  let title = titleRef as? String,
                  isUnswitchWindowTitle(title) else {
                continue
            }
            if title.trimmingCharacters(in: .whitespacesAndNewlines) == "Unswitch" {
                exactMatch = win
                break
            }
            if prefixMatch == nil { prefixMatch = win }
        }
        guard let targetWin = exactMatch ?? prefixMatch else {
            return false
        }
        var minRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(targetWin, kAXMinimizedAttribute as CFString, &minRef) == .success,
           let minimized = minRef as? Bool, minimized {
            _ = AXUIElementSetAttributeValue(targetWin, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        }
        _ = AXUIElementSetAttributeValue(targetWin, kAXMainAttribute as CFString, kCFBooleanTrue)
        _ = AXUIElementPerformAction(targetWin, kAXRaiseAction as CFString)
        NSApp.yieldActivation(to: chromeApp)
        chromeApp.activate()
        return true
    }

    private func focusExistingChromiumWindow(port targetPort: Int, completion: @escaping (Bool) -> Void) {
        if quiet || prefersDefaultBrowser() {
            completion(false)
            return
        }
        guard let chromeBin = findChromiumBinary(),
              let bundlePath = chromiumAppBundlePath(fromBinaryPath: chromeBin),
              let bid = Bundle(path: bundlePath)?.bundleIdentifier,
              let chromeApp = NSRunningApplication.runningApplications(withBundleIdentifier: bid).first else {
            completion(false)
            return
        }
        if let axOutcome = focusExistingChromiumWindowViaAX(chromeApp: chromeApp) {
            completion(axOutcome)
            return
        }
        guard !focusInFlight else { return }
        focusInFlight = true
        let urlPrefix = "http://localhost:\(targetPort)/"
        let jxa = """
        function run(argv) {
          var bid = argv[0];
          var prefix = argv[1];
          var app = Application(bid);
          if (!app.running()) return 'not-found';
          var wins = app.windows();
          for (var i = 0; i < wins.length; i++) {
            var w = wins[i];
            try {
              var t = w.activeTab();
              if (t && String(t.url()).indexOf(prefix) === 0) {
                if (w.minimized()) w.minimized = false;
                w.index = 1;
                app.activate();
                return 'focused';
              }
            } catch (e) {}
          }
          for (var i = 0; i < wins.length; i++) {
            var w = wins[i];
            try {
              var tabs = w.tabs();
              for (var j = 0; j < tabs.length; j++) {
                if (String(tabs[j].url()).indexOf(prefix) === 0) {
                  w.activeTabIndex = j + 1;
                  if (w.minimized()) w.minimized = false;
                  w.index = 1;
                  app.activate();
                  return 'focused';
                }
              }
            } catch (e) {}
          }
          return 'not-found';
        }
        """
        DispatchQueue.global(qos: .userInitiated).async {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
            proc.arguments = ["-l", "JavaScript", "-e", jxa, "--", bid, urlPrefix]
            proc.standardInput = FileHandle.nullDevice
            let outPipe = Pipe()
            proc.standardOutput = outPipe
            proc.standardError = FileHandle.nullDevice
            var focused = false
            do {
                try proc.run()
                let data = outPipe.fileHandleForReading.readDataToEndOfFile()
                proc.waitUntilExit()
                if proc.terminationStatus == 0 {
                    let text = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    focused = text == "focused"
                }
            } catch {
                focused = false
            }
            DispatchQueue.main.async {
                self.focusInFlight = false
                if focused {
                    NSApp.yieldActivation(to: chromeApp)
                    chromeApp.activate()
                }
                completion(focused)
            }
        }
    }

    private func openExistingOrPlainBrowser() {
        focusExistingChromiumWindow(port: port) { focused in
            if !focused { self.openPlainBrowser() }
        }
    }

    private func runtimeExited(_ child: pid_t, _ status: Int32) {
        guard child == pid, !quitting else { return }
        if state == .starting, status & 0x7f == 0 {
            switch (status >> 8) & 0xff {
            case 77: log.note("The process sandbox did not pass its check. Run unswitch doctor to see why.")
            case 78: log.note("Storage locked. Unlock the key store or use unswitch storage recover.")
            case 79: log.note("This profile is from Unswitch 0.1.3 or earlier. Open it once with Unswitch 0.1.22, then update again.")
            default: break
            }
        }
        log.note("the runtime stopped (\(status & 0x7f == 0 ? "exit code \((status >> 8) & 0xff)" : "signal \(status & 0x7f)"))")
        stopGroup(child)
        runtimeStopped()
    }

    /// Shows the stop and asks once what to do. Nothing is restarted unless the person chooses it.
    private func runtimeStopped() {
        pid = 0
        launcherSecret = ""
        state = .stopped
        try? fm.removeItem(atPath: portFile)
        guard !asking, !quitting else { return }
        asking = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "Unswitch stopped"
            alert.informativeText = "The part of Unswitch that runs on this computer stopped. The last lines of its log:\n\n" + log.lastLines(6)
            alert.addButton(withTitle: "Restart")
            alert.addButton(withTitle: "Quit")
            var restart = false
            if quiet {
                log.note("would ask: Restart or Quit")
            } else {
                NSApp.activate(ignoringOtherApps: true)
                restart = alert.runModal() == .alertFirstButtonReturn
                if !restart { NSApp.terminate(nil) }
            }
            self.asking = false
            if restart {
                self.openWhenUp = true
                self.startRuntime()
            }
        }
    }

    /// Opens or focuses Unswitch in its standalone app window if already paired, or mints a one-time pairing link if not yet paired.
    @objc private func openApp() {
        ensureDockPresence()
        if state == .running {
            callLauncherPair(mint: false) { verified, hasSessions, _, _ in
                if shouldMintPairingOnMenuOpen(verified: verified != nil, hasSessions: hasSessions) {
                    self.openPairedBrowser()
                } else {
                    self.openExistingOrPlainBrowser()
                }
            }
            return
        }
        openWhenUp = true
        if state == .stopped { startRuntime() }
    }

    /// Explicitly opens a fresh standalone Unswitch window (or pairs if not yet paired).
    @objc private func openNewWindow() {
        ensureDockPresence()
        if state == .running {
            callLauncherPair(mint: false) { verified, hasSessions, _, _ in
                if shouldMintPairingOnMenuOpen(verified: verified != nil, hasSessions: hasSessions) {
                    self.openPairedBrowser()
                } else {
                    self.openPlainBrowser()
                }
            }
            return
        }
        newWindowWhenUp = true
        if state == .stopped { startRuntime() }
    }

    /// Mints a fresh one-time pairing link for the current or another browser. Used only by explicit menu click.
    @objc private func pairBrowser() {
        ensureDockPresence()
        if state == .running { return openPairedBrowser() }
        pairWhenUp = true
        if state == .stopped { startRuntime() }
    }

    /// Mints a one-time pairing link, copies it as concealed/transient pasteboard data, and displays it for manual copying.
    @objc private func generatePairingLink() {
        ensureDockPresence()
        if state == .running { return showCopyablePairingLink() }
        copyPairWhenUp = true
        if state == .stopped { startRuntime() }
    }

    /// A second launch or reopen event asked for the app. Any process in the login session can trigger
    /// those events, so they never mint a pairing token: an existing window is focused or a plain window opens.
    @objc private func openFromSecondLaunch() {
        ensureDockPresence()
        if state == .running { return openExistingOrPlainBrowser() }
        openPlainWhenUp = true
        if state == .stopped { startRuntime() }
    }

    @objc private func showLog() {
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: logFile)])
    }

    private func validReleaseVersion(_ raw: String) -> Bool {
        guard let re = try? NSRegularExpression(pattern: "^[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?$") else {
            return false
        }
        let range = NSRange(raw.startIndex..<raw.endIndex, in: raw)
        return re.firstMatch(in: raw, range: range) != nil
    }

    private func validReleaseUrl(_ raw: String) -> URL? {
        guard raw.hasPrefix("https://github.com/unswitch-agent/unswitch/releases/"),
              let url = URL(string: raw) else {
            return nil
        }
        return url
    }

    private func tailUpdateLog(_ path: String, maxBytes: Int = 1200) -> String {
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)), !data.isEmpty else {
            return "Check \(path) for details."
        }
        let slice = data.count > maxBytes ? data.suffix(maxBytes) : data[...]
        return String(decoding: slice, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func showUpdateFailure(message: String, updateLogPath: String) {
        DispatchQueue.main.async {
            guard !self.quitting else { return }
            self.updating = false
            self.statusLine.title = self.state.rawValue
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "Update Failed"
            alert.informativeText = message
            alert.addButton(withTitle: "OK")
            alert.addButton(withTitle: "Show Update Log")
            NSApp.activate(ignoringOtherApps: true)
            let response = alert.runModal()
            if response == .alertSecondButtonReturn {
                NSWorkspace.shared.open(URL(fileURLWithPath: updateLogPath))
            }
        }
    }

    private func installUpdate(version: String, cliScript: String) {
        guard !updating, let root = installRootDir, validReleaseVersion(version) else { return }
        updating = true
        statusLine.title = "Updating to \(version)…"
        _ = ensurePrivateDir(logDir)
        let updateLogPath = logDir + "/update.log"
        let logFd = open(updateLogPath, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard logFd >= 0 else {
            showUpdateFailure(message: "Could not open update log at \(updateLogPath).", updateLogPath: updateLogPath)
            return
        }
        let devNullFd = open("/dev/null", O_RDONLY | O_CLOEXEC)
        guard devNullFd >= 0 else {
            close(logFd)
            showUpdateFailure(message: "Could not prepare update process input.", updateLogPath: updateLogPath)
            return
        }

        let argvStrings = [nodePath, "--disable-sigusr1", cliScript, "update", "--version", version]
        let envStrings = [
            "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
            "HOME=\(home)",
            "UNSWITCH_HOME=\(root)",
        ]
        var fileActions: posix_spawn_file_actions_t?
        posix_spawn_file_actions_init(&fileActions)
        posix_spawn_file_actions_adddup2(&fileActions, devNullFd, STDIN_FILENO)
        posix_spawn_file_actions_adddup2(&fileActions, logFd, STDOUT_FILENO)
        posix_spawn_file_actions_adddup2(&fileActions, logFd, STDERR_FILENO)
        if devNullFd > STDERR_FILENO { posix_spawn_file_actions_addclose(&fileActions, devNullFd) }
        if logFd > STDERR_FILENO { posix_spawn_file_actions_addclose(&fileActions, logFd) }

        var attr: posix_spawnattr_t?
        posix_spawnattr_init(&attr)
        posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETPGROUP))
        posix_spawnattr_setpgroup(&attr, 0)

        var cArgs: [UnsafeMutablePointer<CChar>?] = argvStrings.map { strdup($0) }
        cArgs.append(nil)
        var cEnv: [UnsafeMutablePointer<CChar>?] = envStrings.map { strdup($0) }
        cEnv.append(nil)
        defer {
            for ptr in cArgs { if let p = ptr { free(p) } }
            for ptr in cEnv { if let p = ptr { free(p) } }
            posix_spawn_file_actions_destroy(&fileActions)
            posix_spawnattr_destroy(&attr)
            close(devNullFd)
            close(logFd)
        }

        var childPid: pid_t = 0
        let spawnErr = posix_spawn(&childPid, nodePath, &fileActions, &attr, &cArgs, &cEnv)
        guard spawnErr == 0, childPid > 0 else {
            showUpdateFailure(
                message: "Could not start the Unswitch updater (error \(spawnErr)).",
                updateLogPath: updateLogPath
            )
            return
        }
        log.note("started signed update to \(version) (pid \(childPid))")
        DispatchQueue.global(qos: .userInitiated).async {
            var status: Int32 = 0
            var res: pid_t = -1
            repeat {
                res = waitpid(childPid, &status, 0)
            } while res == -1 && errno == EINTR
            if self.quitting { return }
            let exitedOk = res == childPid && (status & 0x7f) == 0 && ((status >> 8) & 0xff) == 0
            if exitedOk {
                DispatchQueue.main.async {
                    self.updating = false
                    self.statusLine.title = self.state.rawValue
                }
            } else {
                let detail = self.tailUpdateLog(updateLogPath)
                self.showUpdateFailure(
                    message: "Unswitch could not finish updating to \(version).\n\n\(detail)",
                    updateLogPath: updateLogPath
                )
            }
        }
    }

    @objc private func checkUpdates() {
        if updating {
            let alert = NSAlert()
            alert.alertStyle = .informational
            alert.messageText = "Unswitch Updates"
            alert.informativeText = "Unswitch is currently installing an update."
            alert.addButton(withTitle: "OK")
            NSApp.activate(ignoringOtherApps: true)
            alert.runModal()
            return
        }
        let cliScript = appDir + "/cli/unswitch.mjs"
        guard fm.isExecutableFile(atPath: nodePath), fm.fileExists(atPath: cliScript) else {
            if let releasesUrl = URL(string: "https://github.com/unswitch-agent/unswitch/releases") {
                NSWorkspace.shared.open(releasesUrl)
            }
            return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: nodePath)
            proc.arguments = ["--disable-sigusr1", cliScript, "update", "--check", "--json"]
            var childEnv = [
                "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
                "HOME": home,
            ]
            if let root = installRootDir { childEnv["UNSWITCH_HOME"] = root }
            proc.environment = childEnv
            let outPipe = Pipe()
            let errPipe = Pipe()
            proc.standardOutput = outPipe
            proc.standardError = errPipe
            proc.standardInput = FileHandle.nullDevice
            var outputText = "Could not check for updates."
            var parsedInfo: (current: String, latest: String, available: Bool, releaseUrl: String)?
            do {
                try proc.run()
                let data = outPipe.fileHandleForReading.readDataToEndOfFile()
                let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
                proc.waitUntilExit()
                let trimmed = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let errTrimmed = String(data: errData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if proc.terminationStatus == 0,
                   let jsonData = trimmed.data(using: .utf8),
                   let obj = try? JSONSerialization.jsonObject(with: jsonData) as? [String: Any],
                   let latest = obj["latestVersion"] as? String,
                   let current = obj["currentVersion"] as? String,
                   let available = obj["updateAvailable"] as? Bool {
                    let urlStr = (obj["releaseUrl"] as? String) ?? "https://github.com/unswitch-agent/unswitch/releases"
                    parsedInfo = (current, latest, available, urlStr)
                } else if !trimmed.isEmpty {
                    outputText = trimmed
                } else if !errTrimmed.isEmpty {
                    outputText = errTrimmed
                }
            } catch {
                outputText = "Could not run update check: \(error.localizedDescription)"
            }
            DispatchQueue.main.async {
                if let info = parsedInfo, info.available, self.validReleaseVersion(info.latest) {
                    let alert = NSAlert()
                    alert.alertStyle = .informational
                    alert.messageText = "Update Available: Unswitch \(info.latest)"
                    if installRootDir != nil {
                        alert.informativeText = "You have version \(info.current). Install this signed update and restart Unswitch now?"
                        alert.addButton(withTitle: "Install Update")
                        alert.addButton(withTitle: "Later")
                        NSApp.activate(ignoringOtherApps: true)
                        if alert.runModal() == .alertFirstButtonReturn {
                            self.installUpdate(version: info.latest, cliScript: cliScript)
                        }
                    } else {
                        alert.informativeText = "You have version \(info.current). Open the release page to download Unswitch \(info.latest)?"
                        alert.addButton(withTitle: "Download Update…")
                        alert.addButton(withTitle: "Later")
                        NSApp.activate(ignoringOtherApps: true)
                        if alert.runModal() == .alertFirstButtonReturn, let url = self.validReleaseUrl(info.releaseUrl) {
                            NSWorkspace.shared.open(url)
                        }
                    }
                    return
                }
                if let info = parsedInfo, !info.available {
                    outputText = "Unswitch is up to date (\(info.current))."
                }
                let alert = NSAlert()
                alert.alertStyle = .informational
                alert.messageText = "Unswitch Updates"
                alert.informativeText = outputText
                alert.addButton(withTitle: "OK")
                NSApp.activate(ignoringOtherApps: true)
                alert.runModal()
            }
        }
    }

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        let menu = NSMenu()
        menu.autoenablesItems = false
        let newWin = menu.addItem(withTitle: "New Window", action: #selector(openNewWindow), keyEquivalent: "")
        newWin.target = self
        addSkillEntries(to: menu)
        let pair = menu.addItem(withTitle: "Pair Browser…", action: #selector(pairBrowser), keyEquivalent: "")
        pair.target = self
        let copyPair = menu.addItem(withTitle: "Generate Pairing Link…", action: #selector(generatePairingLink), keyEquivalent: "")
        copyPair.target = self
        return menu
    }

    /// The app was opened again while it is running (for example from the Applications folder or Apple Event).
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openFromSecondLaunch()
        return false
    }

    func applicationWillTerminate(_ notification: Notification) {
        quitting = true
        tailscalePollGeneration += 1
        DistributedNotificationCenter.default().removeObserver(self)
        let child = pid
        pid = 0
        launcherSecret = ""
        if child > 0 {
            log.note("quitting: stopping the runtime")
            stopGroup(child)
            try? fm.removeItem(atPath: portFile)
        }
        if let token = backgroundActivity {
            ProcessInfo.processInfo.endActivity(token)
            backgroundActivity = nil
        }
        log.flush()
    }
}

// MARK: - Skills from the menu bar, the Dock, a shortcut, and a part of the screen

extension AppDelegate: NSMenuDelegate, NSWindowDelegate {
    private static let shortcutsKey = "keyboardShortcuts"
    private static let pickKey: UInt32 = 1, screenKey: UInt32 = 2
    private var picturesDir: String { brokerPrivateDir + "/pictures" }

    /// Returns the entry that captures a part of the screen.
    @discardableResult private func addSkillEntries(to menu: NSMenu) -> NSMenuItem {
        let skills = NSMenuItem(title: "Run Skill", action: nil, keyEquivalent: ""), list = NSMenu(title: "Run Skill")
        list.autoenablesItems = false
        list.delegate = self
        // The Dock makes its menu anew each time and asks no delegate. The menu before it is gone by then.
        skillMenus.add(list)
        fill(list)
        skills.submenu = list
        menu.addItem(skills)
        let part = menu.addItem(withTitle: "Capture Part of the Screen…", action: #selector(capturePart), keyEquivalent: "")
        part.target = self
        part.keyEquivalentModifierMask = [.control, .option, .command]
        askForSkills { for list in self.skillMenus.allObjects { self.fill(list) } }
        return part
    }

    func menuWillOpen(_ menu: NSMenu) {
        askForSkills { self.fill(menu) }
    }

    private func fill(_ list: NSMenu) {
        let found = finderMenuSkills(menuSkillsLock.withLock { menuSkills })
        list.removeAllItems()
        for skill in found.shown {
            let entry = list.addItem(withTitle: skill.name, action: #selector(startSkill(_:)), keyEquivalent: "")
            entry.target = self
            entry.representedObject = skill.id
        }
        if !found.shown.isEmpty { list.addItem(.separator()) }
        list.addItem(withTitle: "All Skills…", action: #selector(chooseSkill), keyEquivalent: "").target = self
    }

    /// Without anything to work on. The skill asks for what it needs.
    @objc private func startSkill(_ entry: NSMenuItem) {
        guard let id = entry.representedObject as? String else { return }
        send(handedFilesBody(paths: [], skill: id))
    }

    @objc private func chooseSkill() {
        send(handedFilesBody(paths: [], choose: true))
    }

    /// Files, text and links dropped on the icon in the menu bar. The window of the icon passes them on to its delegate.
    private func acceptDrops(on item: NSStatusItem) {
        item.button?.window?.registerForDraggedTypes([.fileURL, .URL, .string])
        item.button?.window?.delegate = self
    }

    @objc func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation { .copy }

    @objc func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        guard let body = picked(sender.draggingPasteboard, choose: true) else { return false }
        send(body)
        return true
    }

    // MARK: Shortcuts

    /// Off until the person turns them on here. No page can do that.
    @objc private func toggleShortcuts() {
        let on = hotKeys.isEmpty
        UserDefaults.standard.set(on, forKey: Self.shortcutsKey)
        setShortcuts(on)
        // Without this permission the shortcut opens the skills without the selected text.
        if on, !hotKeys.isEmpty { _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary) }
    }

    private func setShortcuts(_ on: Bool) {
        for key in hotKeys { UnregisterEventHotKey(key) }
        hotKeys = []
        screenPartItem?.keyEquivalent = ""
        defer { shortcutsItem.state = hotKeys.isEmpty ? .off : .on }
        shortcutsItem.toolTip = "⌃⌥⌘U runs a skill on the selected text. ⌃⌥⌘S captures part of the screen."
        guard on, !quiet else { return }
        if hotKeyHandler == nil {
            var pressed = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
            InstallEventHandler(GetApplicationEventTarget(), { _, event, info in
                var key = EventHotKeyID()
                guard let info, GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size, nil, &key) == noErr else {
                    return OSStatus(eventNotHandledErr)
                }
                let launcher = Unmanaged<AppDelegate>.fromOpaque(info).takeUnretainedValue()
                DispatchQueue.main.async { launcher.pressed(key.id) }
                return noErr
            }, 1, &pressed, Unmanaged.passUnretained(self).toOpaque(), &hotKeyHandler)
        }
        for (code, id) in [(kVK_ANSI_U, Self.pickKey), (kVK_ANSI_S, Self.screenKey)] {
            var key: EventHotKeyRef?
            let made = RegisterEventHotKey(UInt32(code), UInt32(controlKey | optionKey | cmdKey), EventHotKeyID(signature: 0x554E5357, id: id), GetApplicationEventTarget(), 0, &key)
            guard made == noErr, let key else {
                log.note("another app uses a keyboard shortcut of Unswitch (\(made))")
                continue
            }
            hotKeys.append(key)
            if id == Self.screenKey { screenPartItem?.keyEquivalent = "s" }
        }
    }

    private func pressed(_ id: UInt32) {
        if id == Self.screenKey { return capturePart() }
        send(handedFilesBody(paths: [], text: selectedText(), choose: true))
    }

    /// The selection of the app in front, read once because the person pressed the shortcut. Never from a password field, or while
    /// an app protects what is typed.
    private func selectedText() -> String? {
        guard AXIsProcessTrusted(), !IsSecureEventInputEnabled(), let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != getpid(),
              !Self.neverRead().contains(front.bundleIdentifier ?? "") else { return nil }
        let app = AXUIElementCreateApplication(front.processIdentifier)
        AXUIElementSetMessagingTimeout(app, 0.5)
        func read(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
            var value: CFTypeRef?
            return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
        }
        guard let focused = read(app, kAXFocusedUIElementAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID() else { return nil }
        let element = focused as! AXUIElement
        AXUIElementSetMessagingTimeout(element, 0.5)
        guard read(element, kAXSubroleAttribute) as? String != kAXSecureTextFieldSubrole else { return nil }
        return read(element, kAXSelectedTextAttribute) as? String
    }

    /// Password managers and the like, from the list that Computer Use keeps as well. Without the list, nothing is read.
    private static func neverRead() -> Set<String> {
        guard let data = fm.contents(atPath: appDir + "/shared/desktop-guardrails.json"),
              let lists = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let apps = lists["defaultBlockedBundleIds"] as? [String] else { return [NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""] }
        return Set(apps)
    }

    // MARK: Part of the screen

    /// macOS draws the crosshair and takes the picture. Only the chosen part is ever written, to the private folder of the vault
    /// process, which deletes it as it reads it. Escape leaves nothing.
    @objc private func capturePart() {
        guard !capturing else { return }
        guard CGPreflightScreenCaptureAccess() else {
            _ = CGRequestScreenCaptureAccess()
            return
        }
        guard ensurePrivateDir(brokerPrivateDir), ensurePrivateDir(picturesDir) else { return log.note("no private folder for a picture of the screen") }
        let id = randomHex(bytes: 16), file = "\(picturesDir)/\(id).png"
        let tool = Process()
        tool.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        tool.arguments = ["-i", "-x", "-o", "-t", "png", file]
        tool.standardInput = FileHandle.nullDevice
        tool.standardOutput = FileHandle.nullDevice
        tool.standardError = FileHandle.nullDevice
        tool.terminationHandler = { _ in
            DispatchQueue.main.async {
                self.capturing = false
                if fm.fileExists(atPath: file) { self.send(handedFilesBody(paths: [], picture: id, choose: true)) }
            }
        }
        do {
            try tool.run()
            capturing = true
        } catch { log.note("could not capture a part of the screen") }
    }

    /// Pictures that nobody took, for example because Unswitch ended first.
    private func clearPictures() {
        for name in (try? fm.contentsOfDirectory(atPath: picturesDir)) ?? [] where name.hasSuffix(".png") {
            try? fm.removeItem(atPath: "\(picturesDir)/\(name)")
        }
    }
}

// One copy at a time. A second launch asks the already-running launcher to open the app address (without pairing).
@main
enum UnswitchLauncherMain {
    static func main() {
        let arguments = Array(CommandLine.arguments.dropFirst())
        if arguments.first == "--send" || arguments.first == "--skills" { exit(answerCommand(arguments)) }
        if NSRunningApplication.runningApplications(withBundleIdentifier: identifier).contains(where: { $0.processIdentifier != getpid() }) {
            if !background {
                DistributedNotificationCenter.default().postNotificationName(reopenNotification, object: nil, userInfo: nil, deliverImmediately: true)
            }
            log.flush()
            exit(0)
        }

        let delegate = AppDelegate()
        NSApplication.shared.delegate = delegate
        NSApplication.shared.setActivationPolicy(shouldUseRegularActivationPolicy(background: background) ? .regular : .accessory)
        NSApplication.shared.run()
    }

    /// `unswitch send` and `unswitch skills` start this program next to the one that runs. It passes the message on and ends.
    private static func answerCommand(_ arguments: [String]) -> Int32 {
        let asked = SentFromCommand.read(arguments) {
            // One byte more than what goes along, so that the launcher sees that there was more.
            guard let data = try? FileHandle.standardInput.read(upToCount: 48 * 1024 + 4) else { return nil }
            return String(decoding: data, as: UTF8.self)
        }
        guard let asked else { return 64 }
        let port = FinderPort.reach {
            let quietly = NSWorkspace.OpenConfiguration()
            quietly.arguments = ["--background"]
            quietly.activates = false
            if !quiet { NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: quietly) }
        }
        guard let port else { return 69 }
        switch asked {
        case .skills:
            guard let list = FinderPort.ask(port, FinderPort.skills, wait: 3) else { return 69 }
            FileHandle.standardOutput.write(list + Data("\n".utf8))
        case .send(let picked):
            guard let message = try? JSONEncoder().encode(picked), FinderPort.ask(port, FinderPort.files, message, wait: 3) != nil else { return 69 }
        }
        return 0
    }
}
