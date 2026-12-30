// The skills to start with a message, from the Skills button or by typing "/" at the beginning of an empty message box, or with
// what someone picked on a page.
import { MessageSquare, Search, Wand } from "lucide-react";
import { Popover } from "radix-ui";
import { type KeyboardEvent, type Ref, type RefObject, useId, useImperativeHandle, useRef, useState } from "react";
import { Link } from "react-router";
import { type ShownSkill, skillsToStart } from "@shared/saved-skills";
import { cn, TextInput } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

/** More than this many need a search field. */
const FEW = 8;
const inView = (option: HTMLElement | null) => option?.scrollIntoView({ block: "nearest" });

/** Lets the message box pass on the keys that move through the list, while the person goes on typing there. */
export interface SkillKeys { press: (event: KeyboardEvent) => boolean }

export function SkillMenu({ typed, anchor, from, side = "top", keys, instead, onPick, onAsk, onClose }: {
  /** What was typed after the slash. Without it, the button opened the list. */
  typed?: string;
  /** The message box. The list opens above all of it, so the words in it stay visible. Elsewhere, the button itself. */
  anchor: RefObject<HTMLElement | null>;
  /** The button that opened it: the list begins where this does. */
  from?: RefObject<HTMLElement | null>;
  side?: "top" | "bottom";
  keys?: Ref<SkillKeys>;
  /** Why none of them can start now, in place of the list. */
  instead?: string;
  onPick: (skill: ShownSkill) => void;
  /** Writes a message about it instead. */
  onAsk?: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const id = useId();
  const skills = useApp(s => s.savedSkills);
  const [search, setSearch] = useState("");
  // The highlight belongs to what was typed: other words begin at the top again.
  const [active, setActive] = useState({ words: "", at: 0 });
  const list = useRef<HTMLDivElement & HTMLParagraphElement>(null);
  const all = skillsToStart(skills), found = skillsToStart(skills, typed ?? search);
  const words = typed ?? search, at = Math.min(active.words === words ? active.at : 0, found.length - 1), waiting = skills.filter(({ state }) => state === "review").length;
  const byTyping = typed !== undefined, searching = !byTyping && !instead && all.length > FEW;

  const press = (event: KeyboardEvent): boolean => {
    if (event.nativeEvent.isComposing || typed && !found.length) return false;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0, skill = found[at];
    if (event.key === "Escape") onClose();
    else if (step && found.length) setActive({ words, at: (at + step + found.length) % found.length });
    else if ((event.key === "Enter" && !event.shiftKey || event.key === "Tab" && byTyping) && skill) onPick(skill);
    else return false;
    event.preventDefault();
    return true;
  };
  useImperativeHandle(keys, () => ({ press }));

  const place = useRef({
    getBoundingClientRect: () => {
      const box = anchor.current?.getBoundingClientRect() ?? new DOMRect(), start = from?.current?.getBoundingClientRect() ?? box;
      return new DOMRect(start.x, box.y, start.width, box.height);
    },
  });

  // Words that begin with a slash and name no skill are only words.
  if (typed && !found.length) return null;
  const options = { id: `${id}-list`, active: found[at] && `${id}-${found[at].id}` };
  return (
    <Popover.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <Popover.Anchor virtualRef={place} />
      <Popover.Portal>
        <Popover.Content side={side} align="start" sideOffset={8} collisionPadding={12} aria-label={t("skills.mine.start")}
          onOpenAutoFocus={event => {
            event.preventDefault();
            // On a phone the search field would bring up the keyboard over a list that someone wants to look at first.
            if (!byTyping && (!searching || window.matchMedia("(pointer: coarse)").matches)) list.current?.focus();
            else if (searching) document.getElementById(`${id}-search`)?.focus();
          }}
          onCloseAutoFocus={event => event.preventDefault()}
          onInteractOutside={event => { if (event.target instanceof Element && (byTyping ? event.target.closest("[data-composer] textarea") : (from ?? anchor).current?.contains(event.target))) event.preventDefault(); }}
          onKeyDown={event => {
            // Enter on a link or a button of the list is for that one.
            if (!byTyping && !(event.key === "Enter" && event.target instanceof Element && event.target.closest("a, button"))) press(event);
          }}
          className="float-plate z-[60] flex max-h-[min(24rem,var(--radix-popover-content-available-height))] w-[min(26rem,calc(100vw-1.5rem))] animate-pop flex-col overflow-hidden rounded-xl border border-line bg-raised shadow-float outline-none">
          {searching && (
            <div className="relative shrink-0 border-b border-line">
              <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
              <TextInput id={`${id}-search`} type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder={t("skills.mine.search")} aria-label={t("skills.mine.search")}
                role="combobox" aria-expanded aria-controls={options.id} aria-activedescendant={options.active} autoComplete="off" className="border-0! bg-transparent! pl-10 shadow-none!" />
            </div>
          )}
          {instead ? <p ref={list} tabIndex={-1} className="p-3.5 text-sm text-ink-2 outline-none">{instead}</p> : all.length ? (
            <div ref={list} id={options.id} role="listbox" tabIndex={-1} aria-label={t("skills.mine.start")} aria-activedescendant={options.active} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1 outline-none">
              {found.map((skill, index) => (
                <div key={skill.id} id={`${id}-${skill.id}`} role="option" aria-selected={index === at} ref={index === at ? inView : undefined} onPointerMove={() => { if (index !== at) setActive({ words, at: index }); }} onMouseDown={event => event.preventDefault()} onClick={() => onPick(skill)}
                  className={cn("flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm text-ink select-none", index === at && "bg-hover")}>
                  <Wand className="size-4 shrink-0 text-ink-3" aria-hidden />
                  <span className="min-w-0 flex-1"><span className="block truncate">{skill.name}</span><span className="block truncate text-xs text-ink-3">{skill.text}</span></span>
                </div>
              ))}
              {!found.length && <p className="px-2.5 py-3 text-sm text-ink-3">{t("skills.mine.noMatch")}</p>}
            </div>
          ) : (
            <div ref={list} tabIndex={-1} className="space-y-1 p-3.5 text-sm outline-none">
              <p className="font-medium text-ink">{t("skills.mine.none")}</p>
              <p className="text-ink-2">{t("skills.mine.how")}</p>
            </div>
          )}
          {onAsk && (
            <button type="button" onClick={onAsk} className="flex min-h-11 shrink-0 items-center gap-2.5 border-t border-line px-3.5 py-1.5 text-left text-sm text-ink hover:bg-hover">
              <MessageSquare className="size-4 shrink-0 text-ink-3" aria-hidden />{t("skills.mine.ask")}
            </button>
          )}
          {(waiting > 0 || all.length > 0 && !onAsk) && (
            <Link to="/skills" onClick={onClose} className="flex min-h-10 shrink-0 items-center border-t border-line px-3.5 py-1.5 text-[0.875rem] font-medium text-accent hover:bg-hover pointer-coarse:min-h-11">
              {waiting ? t("skills.mine.waiting", { count: waiting }) : t("skills.mine.manage")}
            </Link>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
