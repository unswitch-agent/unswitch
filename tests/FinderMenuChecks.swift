import AppKit
import FinderSync

/// Opens the menu of FinderMenu.swift without Finder, and sends what a click in it would send. Only the test in install-and-launcher.test.mjs runs this.
@main
struct FinderMenuChecks {
    static func main() {
        let asked = CommandLine.arguments[1], paths = Array(CommandLine.arguments.dropFirst(2))
        let top = FinderMenu().menu(for: .contextualMenuForItems)!.items[0]
        if asked == "list" { return print(([top.title] + top.submenu!.items.map(\.title)).joined(separator: "\n")) }
        let skill = asked == "skill" ? finderMenuSkills(FinderPort.open().flatMap { FinderPort.ask($0, FinderPort.skills) }).shown[0].id : nil
        for _ in 0..<100 where FinderPort.open() == nil { usleep(50_000) }
        FinderMenu.hand(try! JSONEncoder().encode(PickedInFinder(paths: paths, skill: skill, choose: asked == "all")))
    }
}
