// Runs after the declarations of packaging/mac/Calendar.swift, without the part that takes a request. Nothing here opens a
// calendar or asks macOS for access. See tests/mac-calendar-helper.test.ts.
func rule(_ fields: Object, zone: String = "Europe/Sofia", allDay: Bool = false) throws -> String {
    ruleText(try Repeat(fields).rule(in: TimeZone(identifier: zone)!), allDay: allDay)
}
func refused(_ work: () throws -> Any) -> Bool { (try? work()) == nil }

// The few rules the page can set, and what a calendar makes of them.
precondition(try! rule(["every": "week", "by": 2, "on": ["TU", "SU"], "zone": "Europe/Sofia"]).hasPrefix("FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,SU"))
precondition(try! rule(["every": "day", "by": 1, "until": "2026-12-31"]).hasSuffix("UNTIL=20261231T215959Z"))
precondition(try! rule(["every": "month", "by": 1, "times": 4]).hasSuffix("COUNT=4"))
precondition(try! rule(["every": "year", "by": 1, "until": "2030-02-28"], zone: TimeZone.current.identifier, allDay: true).hasSuffix("UNTIL=20300228"))
for wrong: Object in [["every": "hour", "by": 1], ["every": "day", "by": 0], ["every": "day", "by": 100], ["every": "day"], ["every": "week", "by": 1], ["every": "day", "by": 1, "on": ["MO"]], ["every": "week", "by": 1, "on": ["XX"]],
                       ["every": "week", "by": 1, "on": ["MO", "MO"]], ["every": "day", "by": 1, "times": 1], ["every": "day", "by": 1, "until": "2026-12-31", "times": 3], ["every": "day", "by": 1, "until": "2026-02-30"],
                       ["every": "day", "by": 1, "until": "2026-12-31T10:00:00Z"], ["every": "day", "by": 1, "zone": "Mars/Base"], ["every": "day", "by": 1, "rule": "FREQ=DAILY"]] {
    precondition(refused { try Repeat(wrong) }, "\(wrong)")
}

// A rule from somewhere else is told in full.
let friday = EKRecurrenceRule(recurrenceWith: .monthly, interval: 1, daysOfTheWeek: [EKRecurrenceDayOfWeek(.friday, weekNumber: -1)], daysOfTheMonth: nil, monthsOfTheYear: nil,
                              weeksOfTheYear: nil, daysOfTheYear: nil, setPositions: nil, end: nil)
precondition(ruleText(friday, allDay: false).hasPrefix("FREQ=MONTHLY;INTERVAL=1;BYDAY=-1FR"))

// The times are for the event on screen, and the first of its series follows.
let sofia = TimeZone(identifier: "Europe/Sofia")!
func at(_ text: String) -> Date { try! Stamp(text).date }
let first = at("2026-10-06T07:00:00Z"), chosen = DateInterval(start: at("2026-10-27T08:00:00Z"), end: at("2026-10-27T09:00:00Z"))
func times(_ changes: Object, _ shown: DateInterval = chosen) throws -> [String] {
    let moved = try Changes(changes, creating: false).times(for: shown, first: first, allDay: false, in: sofia)
    return [moved.start, moved.end].map { Stamp.seconds.string(from: $0) }
}
// The clocks change on 25 October, and the first event is before that.
precondition(try! times(["start": "2026-10-27T09:30:00Z", "end": "2026-10-27T10:00:00Z"]) == ["2026-10-06T08:30:00Z", "2026-10-06T09:00:00Z"])
let weekly: Object = ["every": "week", "by": 1, "on": ["WE"], "zone": "Europe/Sofia", "first": "2026-10-07"]
precondition(try! times(["repeat": weekly]) == ["2026-10-07T07:00:00Z", "2026-10-07T08:00:00Z"])
precondition(try! times(["start": "2026-10-28T09:00:00Z", "end": "2026-10-28T10:00:00Z", "repeat": weekly]) == ["2026-10-07T08:00:00Z", "2026-10-07T09:00:00Z"])
// Without a rule, the one on screen stays where it is.
precondition(try! times(["repeat": NSNull()]) == ["2026-10-27T08:00:00Z", "2026-10-27T09:00:00Z"])
precondition(refused { try times(["start": "2026-10-28T09:00:00Z", "end": "2026-10-28T10:00:00Z"]) }, "another day needs a rule for it")
precondition(refused { try times(["repeat": ["every": "day", "by": 1, "zone": "Europe/Sofia"]]) }, "it has to say where it begins")
precondition(refused { try times(["repeat": ["every": "day", "by": 1, "first": "2026-10-07"]]) }, "a time needs a zone")
precondition(refused { try times(["repeat": ["every": "day", "by": 1, "zone": "Asia/Tokyo", "first": "2026-10-07"], "start": "2026-10-27T18:00:00Z", "end": "2026-10-27T19:00:00Z"]) }, "it is another day there")
let days = try! Changes(["repeat": ["every": "day", "by": 1, "first": "2026-10-20"]], creating: false)
    .times(for: DateInterval(start: at("2026-10-24"), end: at("2026-10-26")), first: at("2026-10-01"), allDay: true, in: .current)
precondition([days.start, days.end].map { Stamp.string($0, allDay: true) } == ["2026-10-20", "2026-10-22"])

// Only one event can be asked about, and only by everything that names it.
let named: Object = ["op": "details", "id": "x", "key": String(repeating: "a", count: 64), "version": String(repeating: "b", count: 64), "originalStart": "2026-10-27T08:00:00Z"]
precondition(!refused { try Action(named) })
for (name, value) in [("version", nil), ("changes", ["title": "x"]), ("span", "one")] as [(String, Any?)] {
    var other = named
    other[name] = value
    precondition(refused { try Action(other) }, name)
}
precondition(refused { try Changes(["title": "x", "start": "2026-10-27T08:00:00Z", "end": "2026-10-27T09:00:00Z", "repeat": NSNull()], creating: true) })
print("ok")
