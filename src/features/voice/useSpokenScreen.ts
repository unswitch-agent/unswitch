// Unswitch's own screens, used by voice. Short wishes are understood and carried out in this window. The assistant can ask for
// the same steps through its screen tool. What someone dictates goes into what they are writing, and to nobody else.
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { ChatAbout } from "@shared/chat-about";
import { SCREEN_PAGES, type ScreenAnswer, type ScreenPage, type ScreenStep } from "@shared/screen";
import { PLACES } from "@/app/places";
import { pressSaid, pressTip } from "@/features/screen/press";
import { inSight, runScreen } from "@/features/screen/run";
import { pageAt, useHands } from "@/features/screen/useHands";
import { api } from "@/lib/api";
import { type MessageKey, useT } from "@/lib/i18n";
import { subscribeScreen } from "@/lib/screenEvents";
import { dictation, pageAbout } from "@/lib/screenParts";
import { useApp } from "@/lib/store";
import { dictated, pressed, understand } from "./spoken";
import { transcribe } from "./voiceApi";

const pause = (time: number) => new Promise<void>(done => setTimeout(done, time));
/** The editor loads when it is needed, and a first message gets its chat a moment before voice mode knows it. */
const EDITOR_MS = 4_000, CHAT_MS = 2_000, LOOK_AGAIN = 60;
async function soon(ready: () => boolean, patience: number): Promise<boolean> {
  for (const end = Date.now() + patience; !ready(); await pause(LOOK_AGAIN)) if (Date.now() > end) return false;
  return true;
}
const NAV: Partial<Record<ScreenPage, MessageKey>> = { calendar: "nav.calendar", tasks: "nav.tasks", inbox: "nav.inbox", chat: "nav.newChat" };
/** Said aloud, because the assistant isn't asked about these. The rest is left to the assistant. */
const SAYS: Partial<Record<ScreenAnswer, MessageKey>> = { missing: "voice.screen.missing", not_allowed: "voice.screen.notAllowed", by_hand: "voice.screen.byHand", failed: "voice.screen.failed" };
/** A letter without words, which the person says next. */
const isBlank = (step: ScreenStep | undefined) => step?.do === "write" && step.draft !== "event" && !step.text;

/** What was heard, unless it is for the assistant: true, or what to say about it. */
export type Take = (text: string, asked: boolean) => Promise<string | true | undefined>;

export function useSpokenScreen({ bar, onBar, onEnd, onProblem }: {
  bar: boolean; /** The page has to be in view. */ onBar: () => void; onEnd: () => void; /** Something on the page went wrong. */ onProblem: (words: string) => void;
}) {
  const t = useT(), hands = useHands();
  const [dictating, setDictating] = useState(false);
  const latest = useRef({ t, bar, onBar, onEnd, onProblem, dictating });
  latest.current = { t, bar, onBar, onEnd, onProblem, dictating };

  // The person may close the window they were writing in.
  useEffect(() => {
    if (!dictating) return;
    const look = window.setInterval(() => { if (!dictation() && !useApp.getState().screenQuestion) setDictating(false); }, 400);
    return () => window.clearInterval(look);
  }, [dictating]);

  // Someone who talks to the page may not be looking when a change is refused a moment later.
  useEffect(() => useApp.subscribe(({ toasts }, before) => {
    if (toasts === before.toasts || !latest.current.bar) return;
    for (const toast of toasts) if (toast.tone === "bad" && !before.toasts.includes(toast)) latest.current.onProblem(toast.text);
  }), []);

  const startDictating = useCallback(async () => { if (await soon(() => !!dictation(), EDITOR_MS)) setDictating(true); }, []);

  useEffect(() => subscribeScreen(({ id, chatId, steps }) => {
    void (async () => {
      if (!await soon(() => useApp.getState().voiceFor === chatId, CHAT_MS)) return;
      latest.current.onBar();
      await pause(LOOK_AGAIN);
      const reply = await runScreen(steps, "assistant", hands);
      // The turn may have been stopped meanwhile, and then nobody waits for the answer.
      await api.answerScreen(id, reply).catch(() => undefined);
      if (reply.answer === "done" && isBlank(steps.at(-1))) await startDictating();
    })();
  }), [hands, startDictating]);

  const take = useCallback<Take>(async (text, asked) => {
    const { t, bar, onBar, onEnd, dictating } = latest.current;
    const pen = dictating ? dictation() : undefined;
    const act = async (steps: readonly ScreenStep[]) => (await runScreen(steps, "person", hands)).answer;
    if (pen) {
      const said = dictated(text);
      switch (said.do) {
        case "stop": setDictating(false); return true;
        case "scratch": pen.takeBack(); return true;
        case "line": pen.skip(); return true;
        case "paragraph": pen.skip(true); return true;
        case "send": { const say = SAYS[await act([{ do: "act", act: "send" }])]; return say ? t(say) : true; }
        case "subject": if (!pen.subject(said.words)) pen.add(text.trim()); return true;
        case "write": pen.add(said.words); return true;
      }
    }
    // There is nowhere left to write it. It was still meant for the letter, so it is neither a wish nor a message.
    if (dictating) { setDictating(false); return true; }
    const names = Object.fromEntries(SCREEN_PAGES.map(page => [page, t(NAV[page] ?? PLACES[page as keyof typeof PLACES].label)]));
    // Over a conversation, “the first one” is part of the talk. Only a whole wish such as “go to my inbox” leaves it.
    const spoken = understand(text, { names, asked: asked || !bar, onCalendar: bar && pageAt(hands.here()) === "calendar" });
    if (!spoken) {
      if (pressTip(text)) return true;
      // Next to a page, “filter unread” is about its button. When the page has none, the assistant hears it.
      const wish = bar && !asked ? pressed(text) : undefined, answer = wish && await pressSaid(wish, pageAt(hands.here()));
      return answer === "done" || answer === "asked" ? true : answer === "by_hand" || answer === "failed" ? t(SAYS[answer] ?? "voice.screen.failed") : undefined;
    }
    if (spoken === "end") { onEnd(); return true; }
    if (spoken === "dictate") { if (!dictation()) return undefined; setDictating(true); return true; }
    if (spoken.steps.some(step => step.do !== "look")) onBar();
    const answer = await act(spoken.steps), say = SAYS[answer];
    if (answer === "done" && spoken.dictate) await startDictating();
    return answer === "done" || answer === "asked" ? true : say ? t(say) : undefined;
  }, [hands, startDictating]);

  /** Sentences are written down in the order they were said, and the next one is heard while this one is still turned into text. */
  const written = useRef<{ abort?: AbortController; last: Promise<void> }>({ last: Promise.resolve() });
  /** None of this is ever sent to the assistant, also when there is nowhere left to write it. */
  const writeDown = useCallback((audio: Float32Array, pendingRef: RefObject<AbortController | null>, { language, still, tell, note }: {
    language: string | undefined; still: () => boolean; tell: (words: string) => void; note: (words: string | null) => void;
  }) => {
    const now = written.current;
    const abort = now.abort && now.abort === pendingRef.current && !now.abort.signal.aborted ? now.abort : new AbortController();
    pendingRef.current = now.abort = abort;
    now.last = now.last.then(async () => {
      if (abort.signal.aborted) return;
      try {
        const { text } = await transcribe(audio, abort.signal, language);
        if (!text.trim() || abort.signal.aborted || !still()) return;
        note(null);
        const done = await take(text, false);
        if (typeof done === "string") tell(done);
      } catch (err) {
        if (!abort.signal.aborted) note(err instanceof Error ? err.message : latest.current.t("voice.transcribeError"));
      }
    });
  }, [take]);

  return { take, writeDown, inSight: () => inSight(hands), dictating, stopDictating: () => setDictating(false) };
}

/** What goes along with something spoken from a page. A whole page goes along once, and one message or event whenever it is another one. */
export function alongWith(first: boolean, last: string | undefined): ChatAbout | undefined {
  const about = pageAbout();
  return !about || about.whole && !first || JSON.stringify(about) === last ? undefined : about;
}
