// The Unswitch menu in Finder's right-click menu: one entry with the icon, and in it "Send to Unswitch" and the skills.
// It is a Finder extension inside Unswitch.app, which the person turns on in System Settings. Finder loads it in a sandbox, so it
// looks at no file. It passes the locations that were picked on to the launcher (FinderPort in LauncherProof.swift).
import Cocoa
import FinderSync

@objc(FinderMenu) final class FinderMenu: FIFinderSync {
    /// Finder keeps only the title, the picture and the number of an entry, so the skills stay here until one is picked.
    private var shown: [MenuSkill] = []
    private static let send = 0, all = -1
    private let launcher = DispatchQueue(label: "launcher", qos: .userInitiated)

    override init() {
        super.init()
        FIFinderSyncController.default().directoryURLs = [URL(fileURLWithPath: "/")]
    }

    override func menu(for kind: FIMenuKind) -> NSMenu? {
        guard kind == .contextualMenuForItems else { return nil }
        let found = finderMenuSkills(Self.port().flatMap { Self.ask($0, FinderPort.skills) })
        shown = found.shown
        let list = NSMenu(title: "Unswitch")
        func add(_ title: String, _ tag: Int) {
            list.addItem(withTitle: title, action: #selector(pick(_:)), keyEquivalent: "").tag = tag
        }
        add(Self.text("Send to Unswitch"), Self.send)
        for (at, skill) in shown.enumerated() { add(skill.name, at + 1) }
        if found.more { add(Self.text("All skills…"), Self.all) }
        let top = NSMenuItem(title: "Unswitch", action: nil, keyEquivalent: "")
        top.image = NSImage(named: "Menu")
        top.submenu = list
        let menu = NSMenu(title: "")
        menu.addItem(top)
        return menu
    }

    @objc func pick(_ entry: NSMenuItem) {
        let paths = (FIFinderSyncController.default().selectedItemURLs() ?? []).map(\.path)
        guard !paths.isEmpty else { return }
        let skill = shown.indices.contains(entry.tag - 1) ? shown[entry.tag - 1].id : nil
        guard let message = try? JSONEncoder().encode(PickedInFinder(paths: paths, skill: skill, choose: entry.tag == Self.all)) else { return }
        launcher.async { Self.hand(message) }
    }

    /// When Unswitch is closed, macOS starts it, and it takes the files as soon as it listens.
    static func hand(_ message: Data) {
        for wait in 0..<60 {
            if let port = port() {
                _ = ask(port, FinderPort.files, message)
                return
            }
            if wait == 0 {
                // Unswitch.app/Contents/PlugIns/UnswitchFinder.appex
                let app = Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
                NSWorkspace.shared.openApplication(at: app, configuration: NSWorkspace.OpenConfiguration())
            }
            Thread.sleep(forTimeInterval: 0.5)
        }
    }

    static func port() -> CFMessagePort? {
        CFMessagePortCreateRemote(nil, FinderPort.name as CFString)
    }

    static func ask(_ port: CFMessagePort, _ message: Int32, _ data: Data = Data()) -> Data? {
        var answer: Unmanaged<CFData>?
        let result = CFMessagePortSendRequest(port, message, data as CFData, 0.5, 1, CFRunLoopMode.defaultMode.rawValue, &answer)
        return result == kCFMessagePortSuccess ? answer?.takeRetainedValue() as Data? : nil
    }

    private static func text(_ key: String) -> String {
        Bundle.main.localizedString(forKey: key, value: nil, table: nil)
    }
}
