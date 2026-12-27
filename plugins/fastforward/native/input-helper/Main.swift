// Entrypoint for Unswitch's broker-only macOS fast input helper (`unswitch-input`).
// Communicates strictly over stdin/stdout NDJSON with the Vault Broker (zero network, zero file writes).
// Supports:
//   --release-inputs  Immediately releases any held mouse buttons and modifier keys, then exits 0.
//   --ping            Prints {"ok":true,"trusted":...} and exits 0 (sandbox & startup self-check).
//   (no args)         Persistent NDJSON server owned exclusively by the Vault Broker.
import AppKit
import ApplicationServices
import Darwin
import Foundation

private let stdoutLock = NSLock()

private func emitJSON(_ object: Any) {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object, options: []),
          var line = String(data: data, encoding: .utf8) else {
        return
    }
    line.append("\n")
    stdoutLock.withLock {
        if let bytes = line.data(using: .utf8) {
            FileHandle.standardOutput.write(bytes)
        }
    }
}

private func emitEncodableReply<T: Encodable>(id: String, ok: Bool, payload: T) {
    let encoder = JSONEncoder()
    guard let data = try? encoder.encode(payload),
          let obj = try? JSONSerialization.jsonObject(with: data, options: []) else {
        emitJSON(["reply": id, "ok": false, "error": "ENCODING_FAILED"])
        return
    }
    emitJSON(["reply": id, "ok": ok, "data": obj])
}

final class WorkspaceCache: NSObject {
    private let lock = NSLock()
    private var frontPid: pid_t = 0
    private var frontBundleId = ""
    private var frontAppName = ""
    private var generation: UInt64 = 0

    override init() {
        super.init()
        refresh()
        NSWorkspace.shared.notificationCenter.addObserver(
            self,
            selector: #selector(handleActivation(_:)),
            name: NSWorkspace.didActivateApplicationNotification,
            object: nil
        )
        NSWorkspace.shared.notificationCenter.addObserver(
            self,
            selector: #selector(handleSpaceChange(_:)),
            name: NSWorkspace.activeSpaceDidChangeNotification,
            object: nil
        )
    }

    @objc private func handleActivation(_ note: Notification) {
        refresh()
    }

    @objc private func handleSpaceChange(_ note: Notification) {
        refresh()
    }

    private func refresh() {
        let app = NSWorkspace.shared.frontmostApplication
        lock.withLock {
            frontPid = app?.processIdentifier ?? 0
            frontBundleId = app?.bundleIdentifier ?? ""
            frontAppName = app?.localizedName ?? ""
            generation &+= 1
        }
    }

    func snapshot() -> [String: Any] {
        lock.withLock {
            [
                "frontmostPid": Int(frontPid),
                "frontmostBundleId": frontBundleId,
                "frontmostApp": frontAppName,
                "generation": generation,
            ]
        }
    }
}

@main
struct InputHelperMain {
    /// Requests that click, type, scroll or move the focus.
    private static let inputOps: Set<String> = [
        "mouse_click", "hover", "drag", "mouse_wheel", "press", "focus_window", "select_browser_tab",
    ]

    static func main() {
        signal(SIGPIPE, SIG_IGN)
        let args = CommandLine.arguments
        let dispatcher = InputDispatcher()

        if args.contains("--release-inputs") {
            dispatcher.releaseAllInputs(forceAll: true)
            emitJSON(["ok": true, "released": true])
            fflush(stdout)
            exit(0)
        }

        if args.contains("--ping") {
            emitJSON(["ok": true, "trusted": AXIsProcessTrusted(), "tag": InputHelperTag.value])
            fflush(stdout)
            exit(0)
        }

        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let cache = WorkspaceCache()
        let workQueue = DispatchQueue(label: "com.unswitch.input-helper.work", qos: .userInteractive)

        var signalSources: [DispatchSourceSignal] = []
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let src = DispatchSource.makeSignalSource(signal: sig, queue: .global(qos: .userInteractive))
            src.setEventHandler {
                dispatcher.requestCancel()
                dispatcher.releaseAllInputs(forceAll: false)
                fflush(stdout)
                exit(0)
            }
            src.resume()
            signalSources.append(src)
        }

        // Read broker NDJSON requests on a dedicated reader thread so `cancel` can preempt an in-flight drag immediately.
        let readerThread = Thread {
            while let line = readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                guard let data = trimmed.data(using: .utf8),
                      let msg = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                      let id = msg["id"] as? String,
                      let op = msg["op"] as? String else {
                    continue
                }

                if op == "cancel" {
                    dispatcher.requestCancel()
                    dispatcher.releaseAllInputs(forceAll: false)
                    emitJSON(["reply": id, "ok": true, "data": ["cancelled": true]])
                    continue
                }

                if op == "quit" {
                    dispatcher.requestCancel()
                    dispatcher.releaseAllInputs(forceAll: false)
                    emitJSON(["reply": id, "ok": true, "data": ["quit": true]])
                    fflush(stdout)
                    exit(0)
                }

                let stops = dispatcher.stops
                workQueue.async {
                    // A stop also ends input that still waits behind a slower request. Reading a window goes on.
                    guard dispatcher.begin(readAt: stops) || !inputOps.contains(op) else {
                        emitJSON(["reply": id, "ok": false, "error": "CANCELLED"])
                        return
                    }
                    handleRequest(id: id, op: op, msg: msg, dispatcher: dispatcher, cache: cache)
                }
            }
            // Broker closed stdin pipe: release any held inputs and exit cleanly.
            dispatcher.requestCancel()
            dispatcher.releaseAllInputs(forceAll: false)
            fflush(stdout)
            exit(0)
        }
        readerThread.name = "UnswitchInputHelperStdin"
        readerThread.start()

        emitJSON(["event": "ready", "trusted": AXIsProcessTrusted()])
        withExtendedLifetime((cache, signalSources, readerThread)) {
            app.run()
        }
    }

    private static func handleRequest(
        id: String,
        op: String,
        msg: [String: Any],
        dispatcher: InputDispatcher,
        cache: WorkspaceCache
    ) {
        switch op {
        case "ping":
            var info = cache.snapshot()
            info["trusted"] = AXIsProcessTrusted()
            emitJSON(["reply": id, "ok": true, "data": info])

        case "list_apps":
            emitJSON(["reply": id, "ok": true, "data": Inspector.listApps()])

        case "list_windows":
            guard AXIsProcessTrusted() else {
                emitJSON(["reply": id, "ok": false, "error": "PERM_DENIED"])
                return
            }
            let appFilter = msg["app"] as? String
            let winFilter = msg["windowId"] as? String
            let windows = Inspector.listWindows(filterApp: appFilter, filterWindowId: winFilter)
            emitEncodableReply(id: id, ok: true, payload: ["windows": windows])

        case "verify_window":
            guard let wid = msg["windowId"] as? String else {
                emitJSON(["reply": id, "ok": false, "error": "INVALID_WINDOW_ID"])
                return
            }
            let res = Inspector.verifyWindow(windowIdRaw: wid)
            emitEncodableReply(id: id, ok: res.ok, payload: res)

        case "inspect_target":
            let pid = pid_t((msg["pid"] as? NSNumber)?.intValue ?? 0)
            let bundleId = (msg["bundleId"] as? String) ?? ""
            let windowId = msg["windowId"] as? String
            let pt: CGPoint? = {
                if let x = (msg["x"] as? NSNumber)?.doubleValue,
                   let y = (msg["y"] as? NSNumber)?.doubleValue {
                    return CGPoint(x: x, y: y)
                }
                return nil
            }()
            let res = Inspector.inspectTarget(pid: pid, bundleId: bundleId, windowIdRaw: windowId, point: pt)
            emitEncodableReply(id: id, ok: res.ok, payload: res)

        case "list_browser_tabs":
            let pid = pid_t((msg["pid"] as? NSNumber)?.intValue ?? 0)
            let bundleId = (msg["bundleId"] as? String) ?? ""
            guard let windowId = msg["windowId"] as? String, !windowId.isEmpty else {
                emitJSON(["reply": id, "ok": false, "error": "INVALID_WINDOW_ID"])
                return
            }
            let res = Inspector.listBrowserTabs(pid: pid, bundleId: bundleId, windowIdRaw: windowId)
            emitEncodableReply(id: id, ok: res.ok, payload: res)

        case "select_browser_tab":
            let pid = pid_t((msg["pid"] as? NSNumber)?.intValue ?? 0)
            let bundleId = (msg["bundleId"] as? String) ?? ""
            guard let windowId = msg["windowId"] as? String, !windowId.isEmpty,
                  let title = msg["title"] as? String, !title.isEmpty else {
                emitJSON(["reply": id, "ok": false, "error": "INVALID_TAB_REQUEST"])
                return
            }
            let allowPhysical = (msg["allowPhysical"] as? Bool) == true
            let tabIndex = (msg["tabIndex"] as? NSNumber)?.intValue
            let res = Inspector.selectBrowserTab(
                pid: pid,
                bundleId: bundleId,
                windowIdRaw: windowId,
                expectedTitle: title,
                expectedIndex: tabIndex,
                allowPhysical: allowPhysical,
                dispatcher: dispatcher
            )
            emitEncodableReply(id: id, ok: res.ok, payload: res)

        case "mouse_click":
            guard let x = (msg["x"] as? NSNumber)?.doubleValue,
                  let y = (msg["y"] as? NSNumber)?.doubleValue else {
                emitJSON(["reply": id, "ok": false, "error": "INVALID_COORDS"])
                return
            }
            let button = (msg["button"] as? String) ?? "left"
            let count = (msg["count"] as? NSNumber)?.intValue ?? 1
            let modifiers = (msg["modifiers"] as? [String]) ?? []
            let ok = dispatcher.mouseClick(x: x, y: y, button: button, count: count, modifiers: modifiers)
            emitJSON(["reply": id, "ok": ok, "data": ["dispatched": ok]])

        case "hover":
            guard let x = (msg["x"] as? NSNumber)?.doubleValue,
                  let y = (msg["y"] as? NSNumber)?.doubleValue else {
                emitJSON(["reply": id, "ok": false, "error": "INVALID_COORDS"])
                return
            }
            let ok = dispatcher.hover(x: x, y: y)
            emitJSON(["reply": id, "ok": ok, "data": ["dispatched": ok]])

        case "drag":
            guard let fromX = (msg["fromX"] as? NSNumber)?.doubleValue,
                  let fromY = (msg["fromY"] as? NSNumber)?.doubleValue,
                  let toX = (msg["toX"] as? NSNumber)?.doubleValue,
                  let toY = (msg["toY"] as? NSNumber)?.doubleValue else {
                emitJSON(["reply": id, "ok": false, "error": "INVALID_COORDS"])
                return
            }
            let durationMs = (msg["durationMs"] as? NSNumber)?.intValue ?? 220
            let dropDelayMs = (msg["dropDelayMs"] as? NSNumber)?.intValue ?? 30
            let ok = dispatcher.drag(fromX: fromX, fromY: fromY, toX: toX, toY: toY, durationMs: durationMs, dropDelayMs: dropDelayMs)
            emitJSON(["reply": id, "ok": ok, "data": ["dispatched": ok]])

        case "mouse_wheel":
            guard let x = (msg["x"] as? NSNumber)?.doubleValue,
                  let y = (msg["y"] as? NSNumber)?.doubleValue else {
                emitJSON(["reply": id, "ok": false, "error": "INVALID_COORDS"])
                return
            }
            let dx = (msg["dx"] as? NSNumber)?.intValue ?? 0
            let dy = (msg["dy"] as? NSNumber)?.intValue ?? 0
            let ok = dispatcher.mouseWheel(x: x, y: y, dx: dx, dy: dy)
            emitJSON(["reply": id, "ok": ok, "data": ["dispatched": ok]])

        case "press":
            guard let combo = msg["key"] as? String, !combo.isEmpty else {
                emitJSON(["reply": id, "ok": false, "error": "INVALID_KEY"])
                return
            }
            let ok = dispatcher.pressKey(combo: combo)
            emitJSON(["reply": id, "ok": ok, "data": ["dispatched": ok]])

        case "focus_window":
            let pid = pid_t((msg["pid"] as? NSNumber)?.intValue ?? 0)
            let wid = (msg["windowId"] as? String).flatMap { Inspector.parseWindowId($0) }
            let ok = dispatcher.focusWindow(pid: pid, windowId: wid)
            emitJSON(["reply": id, "ok": ok, "data": ["focused": ok]])

        case "release_inputs":
            dispatcher.releaseAllInputs(forceAll: (msg["forceAll"] as? Bool) ?? true)
            emitJSON(["reply": id, "ok": true, "data": ["released": true]])

        default:
            emitJSON(["reply": id, "ok": false, "error": "UNKNOWN_OP"])
        }
    }
}
