import CoreGraphics

@main struct ExcelCellHitChecks {
    static func main() {
        let frame = CGRect(x: -1280, y: 50, width: 1000, height: 640)
        let cell = CGRect(x: -1200, y: 200, width: 70, height: 20)
        let center = CGPoint(x: cell.midX, y: cell.midY)
        func hit(
            _ role: String, label: String = "", secure: Bool = false,
            actionable: Bool = false, bounds: CGRect? = nil
        ) -> Inspector.ExcelHit {
            Inspector.ExcelHit(role: role, subrole: secure ? "AXSecureTextField" : "",
                               label: label, bounds: bounds, actionable: actionable)
        }
        let parent = hit("AXCell", bounds: cell)
        let unknown = hit("AXUnknown")
        var lookups = 0
        func recover(
            _ path: [Inspector.ExcelHit?], at point: CGPoint = center,
            appHit: Int? = nil, topHit: Int? = 0,
            bundle: String? = "com.microsoft.Excel", frontPid: pid_t? = 123, focus: CGWindowID? = 42
        ) -> (cell: Int, label: String)? {
            Inspector.verifiedExcelCell(
                at: point, pid: 123, frontPid: frontPid, frontBundle: bundle,
                windowId: 42, focusedWindowId: focus, windowBounds: frame, appHit: appHit,
                topHit: { lookups += 1; return topHit }, same: ==,
                inspect: { path[$0] }, parent: { $0 + 1 < path.count ? $0 + 1 : nil }
            )
        }

        // The system-wide lookup is never made for another app, workbook or screen point.
        precondition(recover([parent], bundle: "com.example.editor") == nil)
        precondition(recover([parent], bundle: nil) == nil)
        precondition(recover([parent], frontPid: 321) == nil)
        precondition(recover([parent], focus: 43) == nil)
        precondition(recover([parent], focus: nil) == nil)
        precondition(recover([parent], at: .zero) == nil)
        precondition(lookups == 0)

        // A miss and a presentation child both need an exact, visible cell at the point.
        precondition(recover([parent])?.cell == 0)
        precondition(recover([unknown, hit("AXGroup"), parent], appHit: 0)?.cell == 2)
        precondition(recover([unknown, parent], appHit: 0, topHit: 1) == nil)
        precondition(recover([parent], topHit: nil) == nil)
        precondition(recover([unknown, nil, parent]) == nil) // failed PID or window attestation
        precondition(recover([hit("AXCell")]) == nil)
        precondition(recover([hit("AXCell", bounds: .infinite)]) == nil)
        precondition(recover([parent], at: CGPoint(x: cell.maxX + 1, y: cell.midY)) == nil)
        precondition(recover(Array(repeating: unknown, count: 5) + [parent]) == nil)
        for role in ["AXGrid", "AXTable", "AXCanvas", "AXLink", "AXMenuItem", "AXButton", "AXTextField"] {
            precondition(recover([unknown, hit(role), parent]) == nil)
        }
        precondition(recover([hit("AXUnknown", actionable: true), parent]) == nil)
        precondition(recover([hit("AXUnknown", secure: true), parent]) == nil)
        precondition(recover([hit("AXCell", secure: true, bounds: cell)]) == nil)
        let destructive = hit("AXUnknown", label: "Delete")
        precondition(recover([destructive, parent])?.label == "Delete")
        precondition(recover([destructive, hit("AXCell", label: "B7", bounds: cell)]) == nil)

        // The focused element of a password field can be the field itself or a part inside it.
        func focusIsSecure(_ subroles: [String]) -> Bool {
            Inspector.inSecureField(0, subrole: { subroles[$0] }, parent: { $0 + 1 < subroles.count ? $0 + 1 : nil })
        }
        precondition(focusIsSecure(["AXSecureTextField", "", "AXStandardWindow"]))
        precondition(focusIsSecure(["", "", "AXSecureTextField", ""]))
        precondition(!focusIsSecure(["AXSearchField", "", "AXStandardWindow"]))

        // A stop ends the running request and every request read before it. One read later runs.
        let dispatcher = InputDispatcher()
        let read = dispatcher.stops
        precondition(dispatcher.begin(readAt: read) && !dispatcher.isCancelled())
        dispatcher.requestCancel()
        precondition(dispatcher.isCancelled())
        precondition(!dispatcher.begin(readAt: read) && dispatcher.isCancelled())
        precondition(dispatcher.begin(readAt: dispatcher.stops) && !dispatcher.isCancelled())
    }
}
