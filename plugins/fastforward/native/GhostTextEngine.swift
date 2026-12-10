// 100% On-Device Inline Ghost-Text Completion Engine (Section 7 of FastForward spec).
// Zero keystroke content ever leaves the Mac:
//   Tier 1: Personal PhraseMemory (3-word backoff n-gram, RAM-only with 14-day TTL & secret scrubbing)
//   Tier 2: Apple On-Device FoundationModels (macOS 26+ when available)
//   Tier 3: Optional Local Loopback OpenAI-Compatible /v1/completions server
//   Tier 4: Optional macOS NSSpellChecker system dictionary
import AppKit
import ApplicationServices
import Darwin
import Foundation

#if canImport(FoundationModels)
import FoundationModels
#endif

// MARK: - Tier 1: Personal PhraseMemory (RAM-only 3-word backoff n-gram with expiry & secret scrubbing)

struct PhraseMemorySnapshot {
    var counts: [String: [String: Int]] = [:]
    var contextLastSeen: [String: TimeInterval] = [:]
    var unigrams: [String: Int] = [:]
    var unigramLastSeen: [String: TimeInterval] = [:]
    var display: [String: String] = [:]
}

final class PhraseMemory {
    private var data = PhraseMemorySnapshot()
    private var recentEvents: [(time: TimeInterval, words: [String])] = []
    private var oldestEvictedTime: TimeInterval = 0
    private let maxContexts = 40_000
    private let maxEntryAgeSeconds: TimeInterval = 14 * 86_400

    private static let sensitivePatterns: [NSRegularExpression] = [
        // Emails, SSNs, common API keys / Bearer tokens, and long high-entropy secrets
        #"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"#,
        #"\b\d{3}-\d{2}-\d{4}\b"#,
        #"\b(?:sk|ghp|gho|github_pat|xox[baprs]|AIza|AKIA)[A-Za-z0-9_-]{8,}\b"#,
        #"\bBearer\s+[A-Za-z0-9._~+/=-]{12,}"#,
        #"\b(?=[A-Za-z0-9+/_-]*[A-Z])(?=[A-Za-z0-9+/_-]*[a-z])(?=[A-Za-z0-9+/_-]*\d)[A-Za-z0-9+/_-]{20,}\b"#,
    ].compactMap { try? NSRegularExpression(pattern: $0, options: []) }

    static func scrubSensitive(_ text: String) -> String {
        var out = NativeGuardrails.scrubCardNumbers(String(text.prefix(5000)))
        for re in Self.sensitivePatterns {
            let range = NSRange(out.startIndex..<out.endIndex, in: out)
            out = re.stringByReplacingMatches(in: out, options: [], range: range, withTemplate: " ")
        }
        return out.split(whereSeparator: { $0.isWhitespace }).filter { !looksSecretToken(String($0)) }.joined(separator: " ")
    }

    func learn(_ text: String) {
        let scrubbed = Self.scrubSensitive(text)
        let tokens = tokenize(scrubbed).filter { !Self.looksSecretToken($0) }
        guard !tokens.isEmpty else { return }
        let now = Date().timeIntervalSince1970
        apply(tokens: tokens, delta: 1, now: now)
        recentEvents.append((now, tokens))
        if recentEvents.count > 400 {
            let overflow = recentEvents.count - 400
            for idx in 0..<overflow {
                if recentEvents[idx].time > oldestEvictedTime {
                    oldestEvictedTime = recentEvents[idx].time
                }
            }
            recentEvents.removeFirst(overflow)
        }
        prune(now: now)
    }

    func forgetLast(seconds: Int) {
        let clamped = min(max(seconds, 0), 86_400)
        let now = Date().timeIntervalSince1970
        let cutoff = now - TimeInterval(clamped)
        // Fail closed when the bounded undo ring already evicted events inside the requested forget window.
        if oldestEvictedTime >= cutoff {
            data = PhraseMemorySnapshot()
            recentEvents.removeAll()
            oldestEvictedTime = 0
            return
        }
        let toUndo = recentEvents.filter { $0.time >= cutoff }
        recentEvents.removeAll { $0.time >= cutoff }
        for ev in toUndo {
            apply(tokens: ev.words, delta: -1, now: now)
        }
        prune(now: now)
    }

    private static func looksSecretToken(_ token: String) -> Bool {
        if token.count >= 24 { return true }
        let digits = token.filter { $0.isNumber }.count
        if digits >= 6 && token.count >= 8 { return true }
        return false
    }

    private func apply(tokens: [String], delta: Int, now: TimeInterval) {
        let lower = tokens.map { $0.lowercased() }
        for (i, w) in lower.enumerated() {
            let nextUni = (data.unigrams[w] ?? 0) + delta
            if nextUni <= 0 {
                data.unigrams.removeValue(forKey: w)
                data.unigramLastSeen.removeValue(forKey: w)
                data.display.removeValue(forKey: w)
            } else {
                data.unigrams[w] = nextUni
                if delta > 0 {
                    data.unigramLastSeen[w] = now
                    // Only store display casing once a word repeats at least twice to avoid caching one-off strings.
                    if nextUni >= 2 { data.display[w] = tokens[i] }
                }
            }
            for k in 1...3 where i >= k {
                let ctx = lower[(i - k)..<i].joined(separator: " ")
                var nexts = data.counts[ctx] ?? [:]
                let nv = (nexts[w] ?? 0) + delta
                if nv <= 0 { nexts.removeValue(forKey: w) } else { nexts[w] = nv }
                if nexts.isEmpty {
                    data.counts.removeValue(forKey: ctx)
                    data.contextLastSeen.removeValue(forKey: ctx)
                } else {
                    data.counts[ctx] = nexts
                    if delta > 0 { data.contextLastSeen[ctx] = now }
                }
            }
        }
    }

    func prune(now: TimeInterval = Date().timeIntervalSince1970) {
        let expiryCutoff = now - maxEntryAgeSeconds
        for (ctx, seen) in data.contextLastSeen where seen < expiryCutoff {
            data.counts.removeValue(forKey: ctx)
            data.contextLastSeen.removeValue(forKey: ctx)
        }
        for (word, seen) in data.unigramLastSeen where seen < expiryCutoff {
            data.unigrams.removeValue(forKey: word)
            data.unigramLastSeen.removeValue(forKey: word)
        }

        if data.counts.count > maxContexts {
            let ranked = data.counts.map { ($0.key, $0.value.values.reduce(0, +)) }.sorted { $0.1 > $1.1 }
            var kept: [String: [String: Int]] = [:]
            var keptSeen: [String: TimeInterval] = [:]
            for (k, _) in ranked.prefix(maxContexts) {
                kept[k] = data.counts[k]
                keptSeen[k] = data.contextLastSeen[k] ?? now
            }
            data.counts = kept
            data.contextLastSeen = keptSeen
        }

        // Remove orphan unigrams and display mappings no longer referenced by any active count.
        var activeWords = Set<String>(data.unigrams.filter { $0.value >= 2 }.keys)
        for (_, nexts) in data.counts {
            for (w, c) in nexts where c >= 2 { activeWords.insert(w) }
        }
        data.display = data.display.filter { activeWords.contains($0.key) }
    }

    func predict(beforeCaret: String, minConfidence: Double) -> (text: String, confidence: Double)? {
        let trailingSpace = beforeCaret.last?.isWhitespace == true
        let rawTokens = tokenize(beforeCaret)
        guard !rawTokens.isEmpty else { return nil }

        let partial = trailingSpace ? "" : rawTokens.last!.lowercased()
        let context = (trailingSpace ? rawTokens : Array(rawTokens.dropLast())).map { $0.lowercased() }

        guard let first = nextWord(context: context, partial: partial) else { return nil }
        guard first.confidence >= minConfidence else { return nil }

        var chosenWords: [String] = []
        let firstSurface = data.display[first.word] ?? first.word
        if !partial.isEmpty {
            guard firstSurface.lowercased().hasPrefix(partial), firstSurface.count > partial.count else { return nil }
            chosenWords.append(String(firstSurface.dropFirst(partial.count)))
        } else {
            chosenWords.append(firstSurface)
        }

        // Chain up to 6 additional words while conditional probability >= 0.5, halting on sentence end.
        var rolling = context + [first.word]
        if !endsSentence(firstSurface) {
            for _ in 0..<6 {
                guard let nxt = nextWord(context: rolling, partial: ""), nxt.confidence >= 0.5 else { break }
                let surf = data.display[nxt.word] ?? nxt.word
                chosenWords.append(" " + surf)
                rolling.append(nxt.word)
                if endsSentence(surf) { break }
            }
        }

        let suggestion = chosenWords.joined()
        return suggestion.isEmpty ? nil : (suggestion, first.confidence)
    }

    private func nextWord(context: [String], partial: String) -> (word: String, confidence: Double)? {
        let minProb = partial.isEmpty ? 0.45 : 0.30
        if !partial.isEmpty && partial.count < 2 { return nil }

        for k in stride(from: min(3, context.count), through: 1, by: -1) {
            let key = context.suffix(k).joined(separator: " ")
            guard let candidates = data.counts[key], !candidates.isEmpty else { continue }
            let total = candidates.values.reduce(0, +)
            let filtered = partial.isEmpty ? candidates : candidates.filter { $0.key.hasPrefix(partial) && $0.key.count > partial.count }
            guard let best = filtered.max(by: { $0.value < $1.value }), best.value >= 2 else { continue }
            let prob = Double(best.value) / Double(max(1, total))
            if prob >= minProb { return (best.key, prob) }
        }

        if partial.count >= 2 {
            let matches = data.unigrams.filter { $0.key.hasPrefix(partial) && $0.key.count > partial.count }
            let total = matches.values.reduce(0, +)
            if let best = matches.max(by: { $0.value < $1.value }), best.value >= 3 {
                let share = Double(best.value) / Double(max(1, total))
                if share >= 0.5 { return (best.key, share * 0.8) }
            }
        }
        return nil
    }

    private func endsSentence(_ w: String) -> Bool {
        guard let last = w.last else { return false }
        return last == "." || last == "!" || last == "?"
    }

    private func tokenize(_ s: String) -> [String] {
        s.split { $0.isWhitespace }.map { String($0) }.filter { !$0.isEmpty }
    }
}

// MARK: - Strict Caret Join Verification (Section 7.2)

enum TextContinuationVerifier {
    static func verify(raw: String, head: String, partial: String, leadingSpace: Bool, maxWords: Int = 12) -> String? {
        var s = NativeGuardrails.sanitizeCompletion(raw).trimmingCharacters(in: .whitespaces)
        if s.isEmpty { return nil }
        for (open, close) in [("\"", "\""), ("“", "”"), ("'", "'")] {
            if s.hasPrefix(open), s.hasSuffix(close), s.count >= 2 {
                s = String(s.dropFirst().dropLast()).trimmingCharacters(in: .whitespaces)
            }
        }
        // Strip tail-prefix overlap (8..60 chars) if the model repeated the end of head.
        let maxOverlap = min(60, min(head.count, s.count))
        if maxOverlap >= 8 {
            for len in stride(from: maxOverlap, through: 8, by: -1) {
                if head.suffix(len).lowercased() == s.prefix(len).lowercased() {
                    s = String(s.dropFirst(len)).trimmingCharacters(in: .whitespaces)
                    break
                }
            }
        }
        if !partial.isEmpty {
            guard s.lowercased().hasPrefix(partial.lowercased()) else { return nil }
            s = String(s.dropFirst(partial.count))
        } else if leadingSpace && !s.hasPrefix(" ") {
            s = " " + s
        }

        let words = s.split(separator: " ", omittingEmptySubsequences: false)
        if words.count > maxWords {
            s = words.prefix(maxWords).joined(separator: " ")
        }
        guard s.count <= NativeGuardrails.maxCompletionChars else { return nil }
        guard s.rangeOfCharacter(from: .alphanumerics) != nil else { return nil }
        return s
    }
}

// MARK: - Tier 2: Apple On-Device FoundationModels (macOS 26+)

@MainActor
final class OnDeviceModelBridge {
    private var cachedAvailable: Bool?
    private var cachedAt: Date = .distantPast

    func isAvailable() -> Bool {
        if let c = cachedAvailable, Date().timeIntervalSince(cachedAt) < 60 { return c }
        #if canImport(FoundationModels)
        if #available(macOS 26.0, *) {
            let ok = SystemLanguageModel.default.availability == .available
            cachedAvailable = ok
            cachedAt = Date()
            return ok
        }
        #endif
        cachedAvailable = false
        cachedAt = Date()
        return false
    }

    func complete(appName: String, fieldLabel: String, screenContext: String, head: String, partial: String) async -> String? {
        #if canImport(FoundationModels)
        if #available(macOS 26.0, *) {
            guard isAvailable() else { return nil }
            let prompt = [
                "Continue the user's text naturally in a few words. Output ONLY the continuation.",
                "App: \(appName)",
                fieldLabel.isEmpty ? nil : "Field: \(String(fieldLabel.prefix(60)))",
                screenContext.isEmpty ? nil : "Screen context:\n\(String(screenContext.prefix(1500)))",
                partial.isEmpty ? nil : "Begin your continuation with that whole word: \(partial)",
                "Text so far:\n\(head)",
            ].compactMap { $0 }.joined(separator: "\n")
            do {
                let session = LanguageModelSession()
                let resp = try await session.respond(to: prompt, options: GenerationOptions(temperature: 0.0, maximumResponseTokens: 48))
                return resp.content
            } catch {
                return nil
            }
        }
        #endif
        return nil
    }
}

// The observer sends one completion at a time through the broker-owned duplex descriptor.
// Blocking pipe I/O runs on a dedicated serial queue (never on Swift's cooperative pool),
// validates fd 3 before use, ignores stale/cancelled requests, and fails closed on overflow/EOF.
private final class BrokerCompletion: @unchecked Sendable {
    private let queue = DispatchQueue(label: "unswitch.fastforward.broker-completion", qos: .utility)
    private let maxFrameBytes = 32_768
    private let readTimeoutMs: Int32 = 2_500
    private var pipe: FileHandle?
    private var broken = false
    private var nextId: Int = 1
    private var readBuffer = Data()
    private var timedOutPending = false

    private final class CancellationFlag: @unchecked Sendable {
        private let lock = NSLock()
        private var _cancelled = false
        var isCancelled: Bool { lock.withLock { _cancelled } }
        func cancel() { lock.withLock { _cancelled = true } }
    }

    init() {
        var st = stat()
        let validFd = fcntl(3, F_GETFD) != -1 && fstat(3, &st) == 0 &&
            ((st.st_mode & S_IFMT) == S_IFIFO || (st.st_mode & S_IFMT) == S_IFSOCK)
        if validFd {
            pipe = FileHandle(fileDescriptor: 3, closeOnDealloc: false)
        } else {
            broken = true
        }
    }

    private enum PollResult {
        case readable
        case timeout
        case closed
    }

    private func pollReadable(fd: Int32, timeoutMs: Int32) -> PollResult {
        var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        while true {
            let res = Darwin.poll(&pfd, 1, timeoutMs)
            if res > 0 {
                if (pfd.revents & Int16(POLLIN)) != 0 { return .readable }
                if (pfd.revents & Int16(POLLHUP | POLLERR | POLLNVAL)) != 0 { return .closed }
                return .timeout
            }
            if res == 0 { return .timeout }
            if errno == EINTR { continue }
            return .closed
        }
    }

    private func readNextLine(handle: FileHandle, timeoutMs: Int32) -> (line: Data?, timedOut: Bool) {
        let fd = handle.fileDescriptor
        while true {
            if let nl = readBuffer.firstIndex(of: 10) {
                let line = Data(readBuffer.prefix(upTo: nl))
                readBuffer.removeSubrange(...nl)
                return (line, false)
            }
            if readBuffer.count > maxFrameBytes {
                failClosed()
                return (nil, false)
            }
            switch pollReadable(fd: fd, timeoutMs: timeoutMs) {
            case .timeout:
                return (nil, true)
            case .closed:
                failClosed()
                return (nil, false)
            case .readable:
                let remaining = (maxFrameBytes + 1) - readBuffer.count
                let chunkLimit = min(4096, max(1, remaining))
                guard let more = try? handle.read(upToCount: chunkLimit), !more.isEmpty else {
                    failClosed()
                    return (nil, false)
                }
                readBuffer.append(more)
            }
        }
    }

    func complete(prompt: String, model: String) async -> String? {
        if Task.isCancelled { return nil }
        let cancelFlag = CancellationFlag()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                queue.async { [self] in
                    guard !cancelFlag.isCancelled, !self.broken, let handle = self.pipe else {
                        continuation.resume(returning: nil)
                        return
                    }
                    // If a previous completion timed out locally, drain its late reply before sending another
                    // so we never violate the broker's single-in-flight contract or lose framing.
                    if self.timedOutPending {
                        let drained = self.readNextLine(handle: handle, timeoutMs: 25)
                        if drained.timedOut || drained.line == nil {
                            continuation.resume(returning: nil)
                            return
                        }
                        self.timedOutPending = false
                    }
                    let reqId = self.nextId
                    self.nextId &+= 1
                    do {
                        var frame = try JSONSerialization.data(withJSONObject: ["id": reqId, "prompt": prompt, "model": model])
                        guard frame.count <= self.maxFrameBytes else {
                            continuation.resume(returning: nil)
                            return
                        }
                        frame.append(10)
                        try handle.write(contentsOf: frame)
                        while !self.broken {
                            let res = self.readNextLine(handle: handle, timeoutMs: self.readTimeoutMs)
                            if res.timedOut {
                                self.timedOutPending = true
                                continuation.resume(returning: nil)
                                return
                            }
                            guard let line = res.line else {
                                continuation.resume(returning: nil)
                                return
                            }
                            let value = try JSONSerialization.jsonObject(with: line) as? [String: Any]
                            if let replyId = value?["id"] as? Int, replyId != reqId {
                                continue
                            }
                            continuation.resume(returning: cancelFlag.isCancelled ? nil : (value?["text"] as? String))
                            return
                        }
                        continuation.resume(returning: nil)
                    } catch {
                        self.failClosed()
                        continuation.resume(returning: nil)
                    }
                }
            }
        } onCancel: {
            cancelFlag.cancel()
        }
    }

    private func failClosed() {
        broken = true
        timedOutPending = false
        readBuffer.removeAll()
        if let handle = pipe {
            try? handle.close()
            pipe = nil
        }
    }
}

// MARK: - GhostTextEngine Coordinator

@MainActor
final class GhostTextEngine {
    struct CaretContext {
        let fieldKey: String
        let appName: String
        let bundleId: String
        let windowTitle: String
        let fieldLabel: String
        let beforeCaret: String
        let caretRect: CGRect
        let belowField: Bool
    }

    private let overlay = GhostOverlay()
    private let phrases = PhraseMemory()
    private let onDevice = OnDeviceModelBridge()
    private var brokerCompletion: BrokerCompletion?
    var allowBrokerCompletion: Bool = false
    private var config = ObserverConfig()
    private var activeSuggestion: String = ""
    private var activeCaret: CaretContext?
    private var lastKeyTime: Date = .distantPast
    private var generation: UInt64 = 0
    private var debounceTask: Task<Void, Never>?
    private var llmTask: Task<Void, Never>?
    private var learnedText: [String: String] = [:]
    private var lastFieldKey: String = ""
    private var lastFieldText: String = ""
    private var lastFieldApp: String = ""
    private var lastFieldBundleId: String = ""
    private var lastFieldWindow: String = ""

    var onFieldCommitted: ((String, String, String, String) -> Void)?
    var latestScreenTextProvider: ((String) -> String)?

    var hasSuggestion: Bool { !activeSuggestion.isEmpty }
    var isRecentlyTyped: Bool { Date().timeIntervalSince(lastKeyTime) < 3.0 }
    var onDeviceAvailable: Bool { onDevice.isAvailable() }

    func clearPendingField() {
        lastFieldKey = ""
        lastFieldText = ""
        lastFieldApp = ""
        lastFieldBundleId = ""
        lastFieldWindow = ""
    }

    func configure(_ next: ObserverConfig) {
        let prevBlocked = Set(config.extraBlockedBundleIds.map { $0.lowercased() })
        let nextBlocked = Set(next.extraBlockedBundleIds.map { $0.lowercased() })
        config = next
        clearPendingField()
        if !config.ghostTextEnabled || config.paused || prevBlocked != nextBlocked {
            dismiss()
            learnedText.removeAll()
        }
    }

    func pruneMemory() {
        phrases.prune()
    }

    func forget(seconds: Int) {
        generation &+= 1
        clearPendingField()
        dismiss()
        learnedText.removeAll()
        phrases.forgetLast(seconds: seconds)
    }

    var isObserving = false

    private var canRecordTyped: Bool {
        !config.paused && isObserving && config.promptPrepEnabled && config.shareTypedContext
    }

    func handleKeystroke(keyCode: UInt16, flags: CGEventFlags) {
        guard !config.paused && (config.ghostTextEnabled || canRecordTyped) else { return }
        if flags.contains(.maskCommand) || flags.contains(.maskControl) {
            dismiss()
            return
        }
        lastKeyTime = Date()

        // Return (36), Enter (76), Tab (48): discard ghost text and flush incremental phrase learning.
        if keyCode == 36 || keyCode == 76 || keyCode == 48 {
            dismiss()
            flushLearning()
            return
        }

        generation &+= 1
        let gen = generation
        debounceTask?.cancel()
        debounceTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 25_000_000) // 25ms post-keystroke settle
            guard !Task.isCancelled, let self, self.generation == gen else { return }
            self.evaluateCaret(generation: gen)
        }
    }

    func appActivated() {
        dismiss()
        flushLearning()
    }

    func dismiss() {
        debounceTask?.cancel()
        llmTask?.cancel()
        activeSuggestion = ""
        activeCaret = nil
        TapState.shared.ghostVisible = false
        overlay.hide()
    }

    func acceptAll() -> Bool {
        guard !activeSuggestion.isEmpty, let original = activeCaret, let live = readCaretContext(),
              original.fieldKey == live.fieldKey, original.beforeCaret == live.beforeCaret else { dismiss(); return false }
        let text = activeSuggestion
        dismiss()
        TapState.shared.expectGhostInsertion()
        SyntheticInput.type(text)
        return true
    }

    func acceptWord() -> Bool {
        guard !activeSuggestion.isEmpty, let original = activeCaret, let live = readCaretContext(),
              original.fieldKey == live.fieldKey, original.beforeCaret == live.beforeCaret else { dismiss(); return false }
        let s = activeSuggestion
        var idx = s.startIndex
        while idx < s.endIndex && s[idx].isWhitespace { idx = s.index(after: idx) }
        while idx < s.endIndex && !s[idx].isWhitespace { idx = s.index(after: idx) }
        let chunk = String(s[..<idx])
        let rest = String(s[idx...])
        guard !chunk.isEmpty else { return false }

        activeSuggestion = rest
        if rest.isEmpty { dismiss() }
        TapState.shared.expectGhostInsertion()
        SyntheticInput.type(chunk)

        if !rest.isEmpty {
            let gen = generation
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 60_000_000)
                guard let self, self.generation == gen, !self.activeSuggestion.isEmpty else { return }
                if let ctx = self.readCaretContext() {
                    self.showSuggestion(self.activeSuggestion, at: ctx)
                }
            }
        }
        return true
    }

    private func evaluateCaret(generation gen: UInt64) {
        guard let ctx = readCaretContext() else {
            dismiss()
            return
        }

        if ctx.fieldKey != lastFieldKey {
            flushLearning()
            lastFieldKey = ctx.fieldKey
        }
        lastFieldText = ctx.beforeCaret
        lastFieldApp = ctx.appName
        lastFieldBundleId = ctx.bundleId
        lastFieldWindow = ctx.windowTitle

        // When Ghost Text is off and only shareTypedContext is capturing during active observation, stop before suggestions.
        guard config.ghostTextEnabled else { return }

        // Typed-through retention: slice typed prefix without re-invoking models.
        if let prev = activeCaret, prev.fieldKey == ctx.fieldKey, !activeSuggestion.isEmpty,
           ctx.beforeCaret.hasPrefix(prev.beforeCaret) {
            let delta = String(ctx.beforeCaret.dropFirst(prev.beforeCaret.count))
            if !delta.isEmpty && activeSuggestion.hasPrefix(delta) {
                let remaining = String(activeSuggestion.dropFirst(delta.count))
                if !remaining.isEmpty {
                    showSuggestion(remaining, at: ctx)
                    return
                }
            }
        }

        // Tier 1: Personal PhraseMemory
        let appleReady = config.onDeviceCompletions && onDevice.isAvailable()
        let phraseMinConf = appleReady ? 0.6 : 0.25
        if let hit = phrases.predict(beforeCaret: ctx.beforeCaret, minConfidence: phraseMinConf) {
            showSuggestion(hit.text, at: ctx)
            return
        }

        // Tier 2 / Tier 3 async cascade (0.3s debounce).
        let shouldRunApple = appleReady
        let shouldRunLocalLLM = !shouldRunApple && config.localLLMEnabled
        if shouldRunApple || shouldRunLocalLLM {
            llmTask?.cancel()
            llmTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: 300_000_000)
                guard !Task.isCancelled, let self, self.generation == gen else { return }
                if let text = await self.runLocalModelCompletion(ctx: ctx, useApple: shouldRunApple) {
                    guard !Task.isCancelled, self.generation == gen else { return }
                    self.showSuggestion(text, at: ctx)
                } else if self.config.dictionaryCompletions, let dict = self.dictionarySuggestion(ctx.beforeCaret) {
                    self.showSuggestion(dict, at: ctx)
                } else {
                    self.dismiss()
                }
            }
            return
        }

        // Tier 4: System Dictionary (NSSpellChecker)
        if config.dictionaryCompletions, let dict = dictionarySuggestion(ctx.beforeCaret) {
            showSuggestion(dict, at: ctx)
            return
        }

        dismiss()
    }

    private func runLocalModelCompletion(ctx: CaretContext, useApple: Bool) async -> String? {
        let rawBefore = String(ctx.beforeCaret.suffix(1500))
        guard !rawBefore.hasSuffix("\n"), !rawBefore.hasSuffix("\r") else { return nil }
        let trailingSpace = rawBefore.last?.isWhitespace == true
        let scrubbedFull = PhraseMemory.scrubSensitive(rawBefore)
        let tail = String(scrubbedFull.suffix(800))
        let words = tail.split { $0.isWhitespace }
        guard words.count >= 3 else { return nil }

        let partial = trailingSpace ? "" : String(words.last!.prefix(24))
        let head = partial.isEmpty ? tail : String(tail.dropLast(partial.count))
        let leadingSpace = !trailingSpace && partial.isEmpty && (head.last.map { ".,!?;:".contains($0) } ?? false)

        if useApple {
            let ocr = PhraseMemory.scrubSensitive(latestScreenTextProvider?(ctx.appName) ?? "")
            let fieldLabel = PhraseMemory.scrubSensitive(ctx.fieldLabel)
            guard let raw = await onDevice.complete(appName: ctx.appName, fieldLabel: fieldLabel, screenContext: ocr, head: head, partial: partial) else {
                return nil
            }
            return TextContinuationVerifier.verify(raw: raw, head: head, partial: partial, leadingSpace: leadingSpace)
        }

        guard allowBrokerCompletion,
              NativeGuardrails.isLoopbackURL(config.localLLMURL, ownPorts: config.ownPorts) != nil else {
            return nil
        }
        let client = brokerCompletion ?? {
            let created = BrokerCompletion()
            brokerCompletion = created
            return created
        }()
        guard let text = await client.complete(prompt: scrubbedFull, model: config.localLLMModel) else {
            return nil
        }
        let preserveSpace = !trailingSpace && NativeGuardrails.sanitizeCompletion(text).first?.isWhitespace == true
        return TextContinuationVerifier.verify(raw: text, head: tail, partial: "", leadingSpace: preserveSpace)
    }

    private func dictionarySuggestion(_ beforeCaret: String) -> String? {
        guard let last = beforeCaret.last, last.isLetter || last == "'" else { return nil }
        var start = beforeCaret.endIndex
        while start > beforeCaret.startIndex {
            let prev = beforeCaret.index(before: start)
            let ch = beforeCaret[prev]
            if ch.isLetter || ch == "'" { start = prev } else { break }
        }
        let partial = String(beforeCaret[start...])
        guard partial.count >= 3 else { return nil }
        let range = NSRange(location: 0, length: partial.utf16.count)
        let guesses = NSSpellChecker.shared.completions(forPartialWordRange: range, in: partial, language: nil, inSpellDocumentWithTag: 0) ?? []
        guard let pick = guesses.first(where: { $0.count >= partial.count + 2 && $0.lowercased().hasPrefix(partial.lowercased()) }) else {
            return nil
        }
        return String(pick.dropFirst(partial.count))
    }

    private func showSuggestion(_ text: String, at ctx: CaretContext) {
        let clean = NativeGuardrails.sanitizeCompletion(text)
        guard !clean.isEmpty else {
            dismiss()
            return
        }
        // Refuse displaying or accepting suggestions that cannot render completely without visual clipping (`F122`).
        guard overlay.show(GhostPlacement(text: clean, caretTopLeft: ctx.caretRect, belowField: ctx.belowField)) else {
            dismiss()
            return
        }
        activeSuggestion = clean
        activeCaret = ctx
        TapState.shared.ghostVisible = true
    }

    func flushLearning() {
        guard !lastFieldKey.isEmpty, !lastFieldText.isEmpty else { return }
        let key = lastFieldKey
        let text = lastFieldText
        let originApp = lastFieldApp
        let originBundleId = lastFieldBundleId
        let originWindow = lastFieldWindow
        lastFieldText = ""

        guard !config.paused && (config.ghostTextEnabled || canRecordTyped),
              !NativeGuardrails.isBlocked(originBundleId, appName: originApp, extra: config.extraBlockedBundleIds),
              !NativeGuardrails.isTerminal(originBundleId),
              !NativeGuardrails.isUnswitchWindowTitle(originWindow, ownPorts: config.ownPorts) else {
            return
        }

        let prev = learnedText[key] ?? ""
        let fresh: String
        if text.hasPrefix(prev) {
            fresh = String(text.dropFirst(prev.count)).trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            fresh = text.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if learnedText.count > 200 { learnedText.removeAll() }
        learnedText[key] = text
        if fresh.count >= 2 {
            let scrubbed = PhraseMemory.scrubSensitive(fresh).trimmingCharacters(in: .whitespacesAndNewlines)
            if config.ghostTextEnabled {
                phrases.learn(fresh)
            }
            if canRecordTyped, scrubbed.count >= 2 {
                onFieldCommitted?(originApp, originBundleId, originWindow, String(scrubbed.suffix(120)))
            }
        }
    }

    private func readCaretContext() -> CaretContext? {
        if NativeGuardrails.isSecureInputEnabled() { return nil }
        guard let app = NSWorkspace.shared.frontmostApplication else { return nil }
        let bid = app.bundleIdentifier ?? ""
        let appName = app.localizedName ?? ""
        if NativeGuardrails.isBlocked(bid, appName: appName, extra: config.extraBlockedBundleIds) || NativeGuardrails.isTerminal(bid) {
            return nil
        }
        let windowTitle = AXHelper.frontmostWindowTitle(pid: app.processIdentifier)
        if windowTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || NativeGuardrails.isUnswitchWindowTitle(windowTitle, ownPorts: config.ownPorts) {
            return nil
        }
        let sys = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(sys, 0.05)
        guard let focusedObj = AXHelper.copyAttr(sys, kAXFocusedUIElementAttribute),
              CFGetTypeID(focusedObj) == AXUIElementGetTypeID() else {
            return nil
        }
        let el = focusedObj as! AXUIElement
        // Reject non-activating floating panels (1Password Quick Access, Spotlight, Raycast, SecurityAgent)
        // whose focused AX element belongs to a different process than `frontmostApplication`.
        var focusedPid: pid_t = 0
        guard AXUIElementGetPid(el, &focusedPid) == .success, focusedPid == app.processIdentifier else {
            return nil
        }
        guard let elWinObj = AXHelper.copyAttr(el, kAXWindowAttribute),
              CFGetTypeID(elWinObj) == AXUIElementGetTypeID() else {
            return nil
        }
        let elWinTitle = AXHelper.stringAttr(elWinObj as! AXUIElement, kAXTitleAttribute) ?? ""
        if elWinTitle.isEmpty || NativeGuardrails.isUnswitchWindowTitle(elWinTitle, ownPorts: config.ownPorts) {
            return nil
        }
        let subrole = AXHelper.stringAttr(el, kAXSubroleAttribute) ?? ""
        if subrole == "AXSecureTextField" { return nil }
        let role = AXHelper.stringAttr(el, kAXRoleAttribute) ?? ""
        var valueSettable = DarwinBoolean(false)
        _ = AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &valueSettable)
        guard ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(role) || valueSettable.boolValue else {
            return nil
        }
        guard let fullText = AXHelper.stringAttr(el, kAXValueAttribute), !fullText.isEmpty else { return nil }

        // Require non-selection caret at end of line.
        guard let rangeVal = AXHelper.copyAttr(el, kAXSelectedTextRangeAttribute),
              CFGetTypeID(rangeVal) == AXValueGetTypeID() else {
            return nil
        }
        var sel = CFRange(location: 0, length: 0)
        guard AXValueGetValue(rangeVal as! AXValue, .cfRange, &sel), sel.length == 0 else { return nil }

        let ns = fullText as NSString
        guard sel.location >= 0, sel.location <= ns.length else { return nil }
        if sel.location < ns.length {
            let nextChar = ns.substring(with: NSRange(location: sel.location, length: 1))
            if nextChar != "\n" && nextChar != "\r" { return nil }
        }
        let beforeCaret = ns.substring(to: sel.location)
        guard beforeCaret.count >= 2 else { return nil }

        let fieldFrame = AXHelper.rectAttr(el) ?? CGRect(x: 100, y: 100, width: 300, height: 24)
        var caretRect: CGRect?
        var belowField = false

        // Primary: AXBoundsForRange(caret - 1, 1) -> right edge
        if sel.location > 0 {
            var r = CFRange(location: sel.location - 1, length: 1)
            if let rv = AXValueCreate(.cfRange, &r) {
                var out: AnyObject?
                if AXUIElementCopyParameterizedAttributeValue(el, kAXBoundsForRangeParameterizedAttribute as CFString, rv, &out) == .success,
                   let out, CFGetTypeID(out) == AXValueGetTypeID() {
                    var rect = CGRect.zero
                    if AXValueGetValue(out as! AXValue, .cgRect, &rect), rect.height > 2 {
                        caretRect = CGRect(x: rect.maxX, y: rect.minY, width: 1, height: rect.height)
                    }
                }
            }
        }
        // Secondary: AXBoundsForRange(caret, 0)
        if caretRect == nil {
            var r = CFRange(location: sel.location, length: 0)
            if let rv = AXValueCreate(.cfRange, &r) {
                var out: AnyObject?
                if AXUIElementCopyParameterizedAttributeValue(el, kAXBoundsForRangeParameterizedAttribute as CFString, rv, &out) == .success,
                   let out, CFGetTypeID(out) == AXValueGetTypeID() {
                    var rect = CGRect.zero
                    if AXValueGetValue(out as! AXValue, .cgRect, &rect), rect.height > 2 {
                        caretRect = rect
                    }
                }
            }
        }
        // Chromium / Electron fallback: AXSelectedTextMarkerRange -> AXBoundsForTextMarkerRange
        if caretRect == nil, let markerRange = AXHelper.copyAttr(el, "AXSelectedTextMarkerRange") {
            var out: AnyObject?
            if AXUIElementCopyParameterizedAttributeValue(el, "AXBoundsForTextMarkerRange" as CFString, markerRange, &out) == .success,
               let out, CFGetTypeID(out) == AXValueGetTypeID() {
                var rect = CGRect.zero
                if AXValueGetValue(out as! AXValue, .cgRect, &rect), rect.height > 2 {
                    caretRect = rect
                }
            }
        }
        if caretRect == nil {
            belowField = true
            caretRect = CGRect(x: fieldFrame.minX, y: fieldFrame.maxY + 2, width: 1, height: 18)
        }

        let label = AXHelper.stringAttr(el, kAXTitleAttribute) ?? AXHelper.stringAttr(el, kAXPlaceholderValueAttribute) ?? ""
        let key = "\(app.processIdentifier)|\(role)|\(label.prefix(40))|\(Int(fieldFrame.minX))"
        return CaretContext(
            fieldKey: key,
            appName: app.localizedName ?? bid,
            bundleId: bid,
            windowTitle: elWinTitle,
            fieldLabel: label,
            beforeCaret: beforeCaret,
            caretRect: caretRect!,
            belowField: belowField
        )
    }
}
