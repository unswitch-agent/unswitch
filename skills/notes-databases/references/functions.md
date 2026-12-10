# Obsidian Bases Functions Reference

Common functions available in inline ```` ```base ```` YAML formulas and filters.

## Global Functions

| Function | Signature | Description |
|---|---|---|
| `date()` | `date(string): date` | Parse string to date (`YYYY-MM-DD HH:mm:ss`) |
| `duration()` | `duration(string): duration` | Parse duration string (`"7d"`, `"1M"`, `"2h"`) |
| `now()` | `now(): date` | Current date and time |
| `today()` | `today(): date` | Current date at `00:00:00` |
| `if()` | `if(condition, trueResult, falseResult?)` | Conditional branch |
| `min()` / `max()` | `min(n1, n2, ...): number` | Minimum or maximum number |
| `number()` | `number(any): number` | Convert value to number |
| `link()` | `link(path, display?): Link` | Build a vault link |
| `list()` | `list(element): List` | Wrap scalar in a list |
| `file()` | `file(path): file` | Resolve file object |
| `icon()` | `icon(name): icon` | Lucide icon by name |

## Date & Duration

- **Date fields**: `date.year`, `date.month`, `date.day`, `date.hour`, `date.minute`, `date.second`
- **Date methods**: `date.date()`, `date.format("YYYY-MM-DD")`, `date.time()`, `date.relative()`, `date.isEmpty()`
- **Duration fields**: `duration.days`, `duration.hours`, `duration.minutes`, `duration.seconds`, `duration.milliseconds`
- Subtracting two dates returns a `Duration`—access `.days` (or `.hours`) *before* rounding:
  - Correct: `(date(due) - today()).days.round(0)`
  - Arithmetic units: `y`/`year`, `M`/`month`, `w`/`week`, `d`/`day`, `h`/`hour`, `m`/`minute`, `s`/`second` (e.g. `today() + "7d"`).

## String, Number & List Methods

- **String** (`.length`): `contains`, `containsAll`, `containsAny`, `startsWith`, `endsWith`, `isEmpty`, `lower`, `title`, `trim`, `replace`, `repeat`, `reverse`, `slice`, `split`
- **Number**: `abs`, `ceil`, `floor`, `round(digits?)`, `toFixed(precision)`, `isEmpty`
- **List** (`.length`): `contains`, `containsAll`, `containsAny`, `filter(expr)`, `map(expr)`, `reduce(expr, init)`, `flat`, `join(sep)`, `reverse`, `slice`, `sort`, `unique`, `isEmpty`

## File, Link, Object & RegExp Methods

- **File**: `file.asLink(display?)`, `file.hasLink(other)`, `file.hasTag(...tags)`, `file.hasProperty(name)`, `file.inFolder(folder)`
- **Link**: `link.asFile()`, `link.linksTo(file)`
- **Object**: `object.isEmpty()`, `object.keys()`, `object.values()`
- **RegExp**: `/pattern/.matches(string)`
