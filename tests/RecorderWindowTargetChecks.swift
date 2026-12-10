import CoreGraphics

@main struct RecorderWindowTargetChecks {
    static func main() {
        let secondary = CGRect(x: -1280, y: -300, width: 800, height: 600)
        func target(_ frame: CGRect?, title: String = "Document", blocked: Bool = false, generation: UInt64 = 1) -> RecorderWindowTarget? {
            RecorderWindowTarget(bundle: "example.editor", title: title, frame: frame, restricted: blocked, generation: generation)
        }
        precondition(target(secondary)?.frame == secondary)
        precondition(target(nil) == nil && target(.zero) == nil)
        precondition(target(CGRect(x: 0, y: 0, width: 12, height: 9)) == nil)
        precondition(target(secondary, blocked: true) == nil && target(secondary, title: "") == nil)
        precondition(target(secondary) != target(secondary, title: "Other document"))
        precondition(target(secondary) != target(secondary, generation: 3))
        precondition(target(secondary) != target(secondary.offsetBy(dx: 1440, dy: 300)))
    }
}
