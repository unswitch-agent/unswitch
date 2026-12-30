// The skills beside what someone picked on a page: messages, an event or tasks. The one they choose starts right away in a
// chat of its own, with what they picked. They can also write about it themselves.
import { Wand } from "lucide-react";
import { createContext, Suspense, use, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { MAX_ABOUT } from "@shared/chat-about";
import type { ShownSkill } from "@shared/saved-skills";
import type { TileId } from "@shared/tiles";
import { lazyImport, OverlayErrorBoundary } from "@/design/ErrorBoundary";
import { Button } from "@/design/ui";
import { startChat } from "@/features/chat/startChat";
import { useT } from "@/lib/i18n";
import { aboutPicked, type PageFocus, type Picked } from "./focus";
import { usePageT } from "./usePageT";

const SkillMenu = lazyImport(() => import("@/features/skills/SkillMenu"), m => m.SkillMenu);

export interface PageAsk {
  tile: TileId;
  /** Picks this on the page, and puts the cursor in its message box. */
  ask: (part: Partial<PageFocus>) => void;
}
/** Each page with a message box of its own says how to write there. */
export const PageAskContext = createContext<PageAsk | undefined>(undefined);

export function SkillsHere({ items, kind = "tasks", bar, small, disabled, onLeave }: {
  items: readonly Picked[];
  /** What several of them are called. */
  kind?: "messages" | "tasks";
  /** An icon beside its word in the bar for several, and not a button of its own. */
  bar?: true;
  small?: true;
  disabled?: boolean;
  /** Closes the window it is in, before the page or a chat takes over. */
  onLeave?: () => void;
}) {
  const app = useT(), t = usePageT(), navigate = useNavigate();
  const page = use(PageAskContext);
  const [open, setOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  if (!page || !items.length) return null;
  const start = async (skill: ShownSkill) => {
    setOpen(false);
    setStarting(true);
    const chat = await startChat(page.tile, "", { about: aboutPicked(page.tile, kind, items, t), skill: { id: skill.id, version: skill.version } });
    setStarting(false);
    if (!chat) return;
    onLeave?.();
    navigate(chat);
  };
  const ask = () => {
    setOpen(false);
    onLeave?.();
    const ids = items.map(({ id }) => id), [first] = ids;
    page.ask(ids.length > 1 ? { chosen: ids } : { picked: first, chosen: [] });
  };
  const shared = { ref: button, disabled: disabled || starting, "aria-haspopup": "dialog", "aria-expanded": open, onClick: () => setOpen(!open) } as const;
  return <>
    {bar ? <button type="button" className="mail-act" title={app("skills.mine.start")} {...shared}><Wand className="size-5" aria-hidden /><span>{app("chat.skills")}</span></button>
      : <Button {...shared} size={small && "sm"} loading={starting} icon={<Wand className="size-4 max-sm:hidden" aria-hidden />}>{app("chat.skills")}</Button>}
    {open && (
      <OverlayErrorBoundary onError={() => setOpen(false)}>
        <Suspense fallback={null}>
          <SkillMenu side="bottom" anchor={button} instead={items.length > MAX_ABOUT ? t("skills.many", { count: MAX_ABOUT }) : undefined} onPick={skill => void start(skill)} onAsk={ask}
            onClose={() => { setOpen(false); button.current?.focus({ preventScroll: true }); }} />
        </Suspense>
      </OverlayErrorBoundary>
    )}
  </>;
}
