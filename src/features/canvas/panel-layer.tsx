// Panels are mounted once, in one layer, and never move in the page. The desktop and phone views only draw
// empty slots. The layer places each panel over its slot, so no arrangement can lose a draft, caret or scroll.
import { memo, useLayoutEffect, useRef, type ReactNode } from "react";

const slots = new Map<string, HTMLElement>();
const listeners = new Set<() => void>();
export const placePanels = () => { for (const listener of listeners) listener(); };

export function PanelSlot({ id }: { id: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const slot = ref.current;
    if (!slot) return;
    slots.set(id, slot);
    const observer = new ResizeObserver(placePanels);
    observer.observe(slot);
    placePanels();
    return () => {
      observer.disconnect();
      if (slots.get(id) === slot) slots.delete(id);
      placePanels();
    };
  }, [id]);
  return <div ref={ref} data-slot={id} aria-owns={`panel-${id}`} className="h-full w-full" />;
}

export const PanelLayer = memo(function PanelLayer({ ids, title, onUse, children }: {
  ids: readonly string[]; title: (id: string) => string; onUse: (id: string) => void; children: (id: string) => ReactNode;
}) {
  const layer = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Runs straight away, not on the next frame, so a panel never trails behind the divider being dragged.
    const place = () => {
      const root = layer.current;
      if (!root) return;
      const origin = root.getBoundingClientRect();
      // Read every slot before writing any style, so the page is laid out once.
      const boxes = [...root.querySelectorAll<HTMLElement>(":scope > [data-panel]")]
        .map(host => ({ host, box: slots.get(host.dataset.panel ?? "")?.getBoundingClientRect() }));
      for (const { host, box } of boxes) {
        const shown = !!box && box.width > 0 && box.height > 0;
        // Hidden panels keep their size and stay in the page, which keeps their scroll position.
        host.style.visibility = shown ? "visible" : "hidden";
        host.inert = !shown;
        if (!shown) continue;
        host.style.left = `${box.left - origin.left}px`;
        host.style.top = `${box.top - origin.top}px`;
        host.style.width = `${box.width}px`;
        host.style.height = `${box.height}px`;
      }
    };
    listeners.add(place);
    window.addEventListener("resize", place);
    place();
    return () => { listeners.delete(place); window.removeEventListener("resize", place); };
  }, []);
  // A panel added while another fills the view has no slot of its own, and must not cover that one.
  useLayoutEffect(placePanels, [ids]);
  return (
    // `clip`, not `hidden`: focusing a field or scrolling to a card can still scroll a hidden box, which shifts every panel.
    <div ref={layer} className="canvas-panels pointer-events-none absolute inset-0 overflow-clip">
      {ids.map(id => (
        <section key={id} id={`panel-${id}`} data-panel={id} tabIndex={-1} aria-label={title(id)} onPointerDownCapture={() => onUse(id)} onFocusCapture={() => onUse(id)}
          className="pointer-events-auto absolute flex flex-col overflow-clip bg-surface outline-none">
          {children(id)}
        </section>
      ))}
    </div>
  );
});
