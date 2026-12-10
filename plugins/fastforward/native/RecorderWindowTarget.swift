import CoreGraphics

/// Capture, redaction and screenshot reuse must refer to the same continuous focus interval.
struct RecorderWindowTarget: Equatable {
    let bundle: String
    let title: String
    let frame: CGRect
    let generation: UInt64

    init?(bundle: String, title: String, frame: CGRect?, restricted: Bool, generation: UInt64) {
        guard !restricted, !bundle.isEmpty, !title.isEmpty, let frame,
              frame.origin.x.isFinite, frame.origin.y.isFinite,
              frame.width >= 240, frame.height >= 160, frame.width <= 32768, frame.height <= 32768 else { return nil }
        self.bundle = bundle
        self.title = title
        self.frame = frame.integral
        self.generation = generation
    }
}
