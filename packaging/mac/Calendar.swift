// One broker request per process. Only calendar discovery may request macOS access.
// Never forward EventKit errors, raw identifiers, notes or invitees.
import AppKit
import CryptoKit
import EventKit
import Foundation

typealias Object = [String: Any]
enum Failure: String, Error { case denied, changed, invalid, failed }
let inputLimit = 64 * 1024
let outputLimit = 1024 * 1024

func readRequest() throws -> Object {
    var data = Data()
    while let chunk = try FileHandle.standardInput.read(upToCount: inputLimit + 1 - data.count), !chunk.isEmpty {
        data.append(chunk)
        guard data.count <= inputLimit else { throw Failure.invalid }
    }
    guard let value = try? JSONSerialization.jsonObject(with: data) as? Object else { throw Failure.invalid }
    // An ambiguous object with duplicate keys must never open a permission prompt.
    if value["op"] as? String == "calendars" {
        guard let text = String(data: data, encoding: .utf8),
              text.range(of: #"^\s*\{\s*"op"\s*:\s*"calendars"\s*\}\s*$"#, options: .regularExpression) != nil
        else { throw Failure.invalid }
    }
    return value
}

func token(_ raw: Any?) throws -> String {
    guard let value = raw as? String, value.utf8.count == 64,
          value.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { throw Failure.invalid }
    return value
}

func digest(_ parts: [String?]) throws -> String {
    let bytes = try JSONEncoder().encode(parts)
    return SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
}

// EventKit returns floating all-day dates in the Mac's default time zone.
// The end of an all-day event is the next exclusive date, including over DST.
struct Stamp {
    let date: Date
    let allDay: Bool

    static func formatter(_ format: String, zone: TimeZone) -> DateFormatter {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = zone
        f.dateFormat = format
        f.isLenient = false
        return f
    }
    static let day = formatter("yyyy-MM-dd", zone: .current)
    static let seconds = formatter("yyyy-MM-dd'T'HH:mm:ss'Z'", zone: .gmt)
    static let millis = formatter("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", zone: .gmt)

    init(_ raw: Any?) throws {
        guard var value = raw as? String else { throw Failure.invalid }
        let format: DateFormatter
        switch value.utf8.count {
        case 10: format = Self.day
        case 20: format = Self.seconds
        case 22...24:
            guard value.hasSuffix("Z"), value.dropFirst(19).hasPrefix(".") else { throw Failure.invalid }
            value = value.dropLast() + String(repeating: "0", count: 24 - value.utf8.count) + "Z"
            format = Self.millis
        default: throw Failure.invalid
        }
        guard let parsed = format.date(from: value), format.string(from: parsed) == value else { throw Failure.invalid }
        date = parsed
        allDay = format === Self.day
    }

    static func string(_ date: Date, allDay: Bool) -> String {
        (allDay ? day : millis).string(from: date)
    }
}

struct Changes {
    static let allowed: Set<String> = ["title", "start", "end", "location", "description"]
    let title, location, notes: String?
    let start, end: Stamp?

    init(_ object: Object, creating: Bool) throws {
        guard !object.isEmpty, Set(object.keys).isSubset(of: Self.allowed) else { throw Failure.invalid }
        func text(_ name: String, _ limit: Int) throws -> String? {
            guard let raw = object[name] else { return nil }
            guard let value = raw as? String, value.utf8.count <= limit, !value.contains("\0") else { throw Failure.invalid }
            return value
        }
        title = try text("title", 1024)
        location = try text("location", 4096)
        notes = try text("description", 32768)
        start = try object["start"].map(Stamp.init)
        end = try object["end"].map(Stamp.init)
        if creating && (title == nil || start == nil || end == nil) { throw Failure.invalid }
        if let title, title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { throw Failure.invalid }
        if let start, let end, start.allDay != end.allDay || start.date >= end.date { throw Failure.invalid }
    }

    func apply(to event: EKEvent) throws {
        if start != nil || end != nil {
            let allDay = start?.allDay ?? event.isAllDay
            guard allDay == (end?.allDay ?? event.isAllDay),
                  let from = start?.date ?? event.startDate, let to = end?.date ?? event.endDate, from < to
            else { throw Failure.invalid }
            if event.isAllDay != allDay || event.startDate == nil {
                event.isAllDay = allDay
                event.timeZone = allDay ? nil : .gmt
            }
            if start != nil { event.startDate = from }
            // Explicitly preserve the old end when changing the start alone.
            event.endDate = to
        }
        describe(event)
    }

    private func describe(_ event: EKEvent) {
        if let title { event.title = title }
        if let location { event.location = location.isEmpty ? nil : location }
        if let notes { event.notes = notes.isEmpty ? nil : notes }
    }

    // The times are for the event on screen. The first of its series gets the same
    // clock time and length, and keeps its day, because the rule names the days.
    func apply(to first: EKEvent, asChosenFor event: EKEvent) throws {
        if start != nil || end != nil {
            guard !event.isAllDay, !first.isAllDay, start?.allDay != true, end?.allDay != true,
                  let was = event.startDate, let from = start?.date ?? event.startDate,
                  let to = end?.date ?? event.endDate, from < to, let begins = first.startDate else { throw Failure.invalid }
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = event.timeZone ?? .current
            let clock = calendar.dateComponents([.hour, .minute, .second], from: from)
            guard calendar.isDate(from, inSameDayAs: was), let hour = clock.hour, let minute = clock.minute, let second = clock.second,
                  let moved = calendar.date(bySettingHour: hour, minute: minute, second: second, of: begins),
                  calendar.isDate(moved, inSameDayAs: begins) else { throw Failure.invalid }
            first.startDate = moved
            first.endDate = moved.addingTimeInterval(to.timeIntervalSince(from))
        }
        describe(first)
    }
}

enum Reach: String { case one, all }

struct Target {
    static let required: Set<String> = ["key", "version", "originalStart"]
    static let optional: Set<String> = ["span", "guests"]
    let key, version: String
    let start: Stamp
    // Which ones of a series, and how many guests the person was told about.
    let span: Reach?
    let guests: Int

    init(_ object: Object) throws {
        key = try token(object["key"])
        version = try token(object["version"])
        start = try Stamp(object["originalStart"])
        span = try object["span"].map {
            guard let raw = $0 as? String, let value = Reach(rawValue: raw) else { throw Failure.invalid }
            return value
        }
        guests = try object["guests"].map {
            guard let value = $0 as? Int, value > 0, value <= 10_000 else { throw Failure.invalid }
            return value
        } ?? 0
    }
}

enum Action {
    case calendars, verify, list(Date, Date), create(Changes), update(Target, Changes?)

    init(_ object: Object) throws {
        let fields = Set(object.keys).subtracting(["op", "id"])
        switch object["op"] as? String {
        case "calendars" where object.count == 1: self = .calendars
        case "verify" where fields.isEmpty: self = .verify
        case "list" where fields == ["start", "end"]:
            let start = try Stamp(object["start"]), end = try Stamp(object["end"])
            guard !start.allDay, !end.allDay, start.date < end.date,
                  end.date.timeIntervalSince(start.date) <= 366 * 86400 else { throw Failure.invalid }
            self = .list(start.date, end.date)
        case "create":
            self = .create(try Changes(object.filter { fields.contains($0.key) }, creating: true))
        case "edit" where fields.subtracting(Target.optional) == Target.required.union(["changes"]):
            guard let changes = object["changes"] as? Object else { throw Failure.invalid }
            self = .update(try Target(object), try Changes(changes, creating: false))
        case "delete" where fields.subtracting(Target.optional) == Target.required:
            self = .update(try Target(object), nil)
        default: throw Failure.invalid
        }
    }
}

func calendarID(_ calendar: EKCalendar) throws -> String {
    guard let source = calendar.source, !source.sourceIdentifier.isEmpty, !calendar.calendarIdentifier.isEmpty
    else { throw Failure.changed }
    return try digest(["calendar", source.sourceIdentifier, String(source.sourceType.rawValue), source.title,
                       calendar.calendarIdentifier, String(calendar.type.rawValue), calendar.title])
}

func writable(_ calendar: EKCalendar) -> Bool {
    calendar.allowsContentModifications && !calendar.isSubscribed && calendar.type != .birthday && calendar.type != .subscription
}

func selectedCalendar(_ store: EKEventStore, id: String) throws -> EKCalendar {
    let matches = try store.calendars(for: .event).filter { try calendarID($0) == id }
    guard matches.count == 1, let calendar = matches.first, writable(calendar) else { throw Failure.changed }
    return calendar
}

@MainActor func confirm(_ calendar: EKCalendar) throws {
    guard let source = calendar.source else { throw Failure.changed }
    func label(_ raw: String) throws -> String {
        let value = raw.replacingOccurrences(of: #"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, value.utf16.count <= 512 else { throw Failure.changed }
        return value
    }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let alert = NSAlert()
    alert.messageText = "Connect this calendar to Unswitch?"
    alert.informativeText = """
        Calendar  \(try label(calendar.title))
        Account  \(try label(source.title))

        Unswitch can read, create, edit, and delete events in this calendar. Your configured AI models can see the event data you request.
        """
    alert.addButton(withTitle: "Cancel").keyEquivalent = "\r"
    alert.addButton(withTitle: "Connect").keyEquivalent = ""
    app.activate()
    guard alert.runModal() == .alertSecondButtonReturn else { throw Failure.denied }
}

func dateToken(_ date: Date?) -> String? {
    date.map { String($0.timeIntervalSinceReferenceDate.bitPattern) }
}

func eventKey(_ event: EKEvent, id: String) throws -> String {
    guard let identifier = event.eventIdentifier, !identifier.isEmpty, !event.calendarItemIdentifier.isEmpty
    else { throw Failure.changed }
    return try digest(["event", id, identifier, event.calendarItemIdentifier, event.calendarItemExternalIdentifier,
                       dateToken(event.creationDate), dateToken(event.occurrenceDate)])
}

func eventVersion(_ event: EKEvent, key: String) throws -> String {
    func participant(_ person: EKParticipant) throws -> String {
        try digest([person.url.absoluteString, person.name, String(person.isCurrentUser), String(person.participantRole.rawValue),
                    String(person.participantType.rawValue), String(person.participantStatus.rawValue)])
    }
    let guests = try (event.attendees ?? []).map(participant).sorted()
    let alarms = try (event.alarms ?? []).map {
        try digest([String($0.type.rawValue), dateToken($0.absoluteDate), String($0.relativeOffset),
                    String($0.proximity.rawValue), $0.soundName, $0.emailAddress, $0.structuredLocation?.title])
    }.sorted()
    return try digest(["version", key, dateToken(event.lastModifiedDate), dateToken(event.startDate),
                       dateToken(event.endDate), String(event.isAllDay), event.timeZone?.identifier,
                       event.title, event.notes, event.location, event.url?.absoluteString,
                       String(event.status.rawValue), String(event.availability.rawValue),
                       String(event.isDetached), String(event.hasRecurrenceRules), String(event.hasAttendees),
                       try event.organizer.map(participant), guests.joined(), alarms.joined()])
}

func repeats(_ event: EKEvent) -> Bool {
    event.isDetached || event.hasRecurrenceRules || !(event.recurrenceRules ?? []).isEmpty
}

func guests(_ event: EKEvent) -> Int {
    (event.attendees ?? []).filter { !$0.isCurrentUser }.count
}

// EventKit doesn't expose a "do not notify invitees" switch. A request must name
// the series and the number of guests, so neither changes without the person's OK.
// Only the organizer changes a meeting, and nothing with an outgoing alarm changes.
// A provider may also mark the account owner as organizer on a personal event.
func changeable(_ event: EKEvent) -> Bool {
    let named = event.attendees ?? []
    return event.hasAttendees == !named.isEmpty && (event.organizer?.isCurrentUser ?? named.isEmpty) &&
        event.status != .canceled && event.status != .tentative && event.birthdayContactIdentifier == nil &&
        (event.alarms ?? []).allSatisfy { $0.type == .display || $0.type == .audio }
}

// What a chat may change: a single event without guests.
func editable(_ event: EKEvent) -> Bool {
    changeable(event) && !repeats(event) && !event.hasAttendees && (event.attendees ?? []).isEmpty
}

func fetch(_ store: EKEventStore, calendar: EKCalendar, id: String, from: Date, to: Date) throws -> [EKEvent] {
    let predicate = store.predicateForEvents(withStart: from, end: to, calendars: [calendar])
    var matches = [EKEvent]()
    store.enumerateEvents(matching: predicate) { event, stop in
        matches.append(event)
        if matches.count > 1000 { stop.pointee = true }
    }
    guard matches.count <= 1000 else { throw Failure.failed }
    return try matches.filter { event in
        guard let source = event.calendar, try calendarID(source) == id, writable(source),
              let start = event.startDate, let end = event.endDate, end >= start else { throw Failure.changed }
        return event.status != .canceled && start < to && (end > from || start >= from)
    }
}

func eventList(_ events: [EKEvent], id: String) throws -> Object {
    var remaining = outputLimit
    let rows = try events.sorted { $0.startDate < $1.startDate }.map { event -> Object in
        let key = try eventKey(event, id: id)
        let summary = event.title ?? "(untitled event)"
        remaining -= summary.utf8.count + (event.location?.utf8.count ?? 0)
        guard remaining >= 0 else { throw Failure.failed }
        var row: Object = ["key": key, "version": try eventVersion(event, key: key), "summary": summary,
                          "start": Stamp.string(event.startDate, allDay: event.isAllDay),
                          "end": Stamp.string(event.endDate, allDay: event.isAllDay), "editable": editable(event),
                          "change": changeable(event)]
        if repeats(event) {
            row["repeats"] = event.isDetached ? "alone" : "series"
            row["series"] = try digest(["series", id, event.calendarItemIdentifier])
        }
        if guests(event) > 0 { row["guests"] = guests(event) }
        // Separate stable watch identity from the occurrence-specific edit key.
        if !event.isDetached && !event.hasRecurrenceRules && (event.recurrenceRules ?? []).isEmpty {
            row["watchID"] = try digest(["watch", id, event.calendarItemIdentifier, dateToken(event.creationDate)])
        }
        row["location"] = event.location
        return row
    }
    return ["events": rows]
}

func originalEvent(_ store: EKEventStore, calendar: EKCalendar, id: String, target: Target) throws -> EKEvent {
    let start = target.start.date
    let matches = try fetch(store, calendar: calendar, id: id, from: start.addingTimeInterval(-1),
                            to: start.addingTimeInterval(1)).filter { try eventKey($0, id: id) == target.key }
    guard matches.count == 1, let event = matches.first, event.refresh(),
          let current = event.calendar, try calendarID(current) == id, writable(current),
          let date = event.startDate, event.isAllDay == target.start.allDay,
          Stamp.string(date, allDay: event.isAllDay) == Stamp.string(start, allDay: event.isAllDay),
          try eventKey(event, id: id) == target.key, try eventVersion(event, key: target.key) == target.version,
          changeable(event), repeats(event) == (target.span != nil), guests(event) == target.guests
    else { throw Failure.changed }
    return event
}

// A change to a whole series starts at its first event, so that it isn't split in two.
func firstOfSeries(_ store: EKEventStore, of event: EKEvent) throws -> EKEvent {
    guard !event.isDetached, let identifier = event.eventIdentifier, let first = store.event(withIdentifier: identifier),
          !first.isDetached, first.hasRecurrenceRules, first.calendarItemIdentifier == event.calendarItemIdentifier,
          let from = first.startDate, let chosen = event.startDate, from <= chosen,
          changeable(first), guests(first) == guests(event) else { throw Failure.changed }
    return first
}

@MainActor func handle(_ input: Object) async throws -> Object {
    let action = try Action(input)
    if case .calendars = action {
        let store = EKEventStore()
        if EKEventStore.authorizationStatus(for: .event) != .fullAccess {
            guard (try? await store.requestFullAccessToEvents()) == true else { throw Failure.denied }
        }
        guard EKEventStore.authorizationStatus(for: .event) == .fullAccess else { throw Failure.denied }
        let calendars = store.calendars(for: .event)
        guard calendars.count <= 1000 else { throw Failure.failed }
        let rows = try calendars.map { calendar -> Object in
            guard let source = calendar.source else { throw Failure.changed }
            return ["id": try calendarID(calendar), "title": calendar.title, "source": source.title, "writable": writable(calendar)]
        }
        return ["calendars": rows]
    }

    let id = try token(input["id"])
    guard EKEventStore.authorizationStatus(for: .event) == .fullAccess else { throw Failure.denied }
    let store = EKEventStore()
    let calendar = try selectedCalendar(store, id: id)
    switch action {
    case .calendars: throw Failure.invalid
    case .verify:
        try confirm(calendar)
        _ = try selectedCalendar(store, id: id)
    case let .list(from, to):
        return try eventList(fetch(store, calendar: calendar, id: id, from: from, to: to), id: id)
    case let .create(changes):
        let event = EKEvent(eventStore: store)
        event.calendar = calendar
        try changes.apply(to: event)
        event.alarms = nil
        guard editable(event), !event.hasAlarms else { throw Failure.failed }
        try store.save(event, span: .thisEvent)
    case let .update(target, changes):
        let event = try originalEvent(store, calendar: calendar, id: id, target: target)
        if target.span == .all {
            let first = try firstOfSeries(store, of: event)
            if let changes {
                try changes.apply(to: first, asChosenFor: event)
                try store.save(first, span: .futureEvents)
            } else {
                try store.remove(first, span: .futureEvents)
            }
        } else if let changes {
            try changes.apply(to: event)
            try store.save(event, span: .thisEvent)
        } else {
            try store.remove(event, span: .thisEvent)
        }
    }
    return ["ok": true]
}

do {
    let response = try await handle(readRequest())
    let data = try JSONSerialization.data(withJSONObject: response)
    guard data.count <= outputLimit else { throw Failure.failed }
    FileHandle.standardOutput.write(data)
} catch {
    let code = (error as? Failure) ?? .failed
    FileHandle.standardOutput.write(Data("{\"error\":\"\(code.rawValue)\"}".utf8))
}
