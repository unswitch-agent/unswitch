// Keeps the rows a person sees where they are when others come or go above them. Not every browser does that by itself.
import { Component, type ReactNode, type RefObject } from "react";

/** `rows` finds what must not move, in the order it is on the page. */
interface Props { within: RefObject<HTMLElement | null>; rows: string; children: ReactNode }
interface Seen { page: Element; top: number; names: (string | null)[] }

const topOf = (element: Element) => element.getBoundingClientRect().top;
/** A message has an ID, and an hour its name. */
const nameOf = (row: Element) => row.getAttribute("data-message") ?? row.textContent;

/** A class, because only a class is asked just before the page changes. */
export class Steady extends Component<Props> {
  private rows = () => [...this.props.within.current?.querySelectorAll(this.props.rows) ?? []];

  override getSnapshotBeforeUpdate(): Seen | null {
    const rows = this.rows(), [first] = rows, page = first?.closest(".page-scroll");
    // At the start of the list, what is new is there to be seen.
    if (!first || !page || topOf(first) >= topOf(page)) return null;
    const edge = topOf(page), reader = this.props.within.current?.querySelector(".uc-reader")?.getBoundingClientRect();
    // Someone in the middle of a long message is reading that, and it doesn't move with the list.
    if (reader && reader.height > 0 && reader.top < edge - 1) return null;
    const from = rows.findIndex(row => row.getBoundingClientRect().bottom > edge), row = rows[from];
    return row ? { page, top: topOf(row), names: rows.slice(from).map(nameOf) } : null;
  }

  override componentDidUpdate(_props: Props, _state: unknown, seen: Seen | null) {
    if (!seen) return;
    const rows = new Map<string | null, Element>(this.rows().map(row => [nameOf(row), row]));
    // When the first one is gone, the next one takes its place.
    const row = rows.get(seen.names.find(name => rows.has(name)) ?? null);
    const by = row ? topOf(row) - seen.top : 0;
    if (Math.abs(by) >= 1) seen.page.scrollTop += by;
  }

  override render() { return this.props.children; }
}
