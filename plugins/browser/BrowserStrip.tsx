import { browserAddress } from "@shared/browser-navigation";
import { Button, buttonClass, cn, Dot, IconButton } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { Globe, Maximize2, MessageSquare, Square } from "lucide-react";
import { useLocation, useNavigate } from "react-router";
import type { BrowserSessionView, useBrowserPanel } from "./useBrowserSession";

/** True where the chat the browser works for is on screen. */
export function useAtChat(chatId: string | undefined): boolean {
  const { pathname } = useLocation();
  return pathname === `/chat/${chatId}` || pathname.startsWith("/canvas/");
}

/** What the page needs from the person, if anything, and otherwise who is using it. */
function useStripState(b: ReturnType<typeof useBrowserPanel>, active: BrowserSessionView) {
  const t = useT();
  const asks = active.mode !== "takeover" && !!b.takeoverPending && !active.resumeTakeover;
  const site = active.blockedOrigins.some(item => item.navigation && !item.hardDenied);
  if (asks || site) return { text: t(asks ? "browser.strip.takeControl" : "browser.strip.siteWaits"), tone: "warn" as const, urgent: true };
  if (b.streamError) return { text: b.streamError, tone: "bad" as const, urgent: false };
  if (active.mode === "takeover") return { text: t("browser.status.takeover"), tone: "warn" as const, urgent: true };
  return active.mode === "paused" ? { text: t("browser.status.paused"), tone: "bad" as const, urgent: true } : { text: t("browser.status.agent"), tone: "accent" as const, urgent: false };
}

/** The browser beside a page it must not cover: a small live picture, where it is, and the way in. */
export function BrowserStrip({ b, active, overlay }: { b: ReturnType<typeof useBrowserPanel>; active: BrowserSessionView; overlay: boolean }) {
  const t = useT();
  const navigate = useNavigate();
  const atChat = useAtChat(active.chatId);
  const { text, tone, urgent } = useStripState(b, active);
  const host = browserAddress(active.currentUrl)?.host;
  return (
    <section aria-label={t("browser.panel.aria")}
      className={cn("flex items-center gap-1.5 bg-surface pr-2 pl-3", overlay ? "absolute inset-x-3 top-[calc(env(safe-area-inset-top)+4rem)] z-20 rounded-md border border-line py-1.5 shadow-overlay" : "browser-strip")}>
      <button type="button" data-browser-open onClick={() => b.toggleMinimized(false)} className="group flex min-w-0 flex-1 items-center gap-3 rounded-md py-1 text-left">
        <span className="grid h-10 w-16 shrink-0 place-items-center overflow-hidden rounded-sm bg-sunken text-ink-3 [@media(max-height:480px)]:h-8 [@media(max-height:480px)]:w-13" aria-hidden>
          {b.ownsView ? <canvas ref={b.canvasRef} width={active.viewport.width} height={active.viewport.height} className="size-full object-cover object-top" /> : <Globe className="size-5" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-ink"><bdi>{host ?? t("browser.strip.opening")}</bdi></span>
          <span className={cn("flex items-center gap-1.5 text-[0.8125rem]", urgent ? "font-medium text-ink" : "text-ink-2")}><Dot tone={tone} pulse={tone === "accent"} /><span className="truncate">{text}</span></span>
        </span>
        <span className={cn(buttonClass({ size: "sm", variant: urgent ? "primary" : "secondary" }), "max-[22rem]:sr-only")}>
          <Maximize2 className="size-3.5 max-sm:hidden" aria-hidden />{t("common.open")}<span className="sr-only"> {t("browser.strip.view")}</span>
        </span>
      </button>
      {!atChat && !overlay && <IconButton label={t("chat.backToChat")} onClick={() => navigate(`/chat/${active.chatId}`)}><MessageSquare className="size-4.5" /></IconButton>}
      <Button size="sm" variant="danger" className="px-3!" title={t("browser.panel.stopNote")} aria-label={t("browser.strip.stop")} onClick={() => void b.stop()}>
        <Square className="size-3 fill-current" aria-hidden /><span className="max-sm:hidden">{t("common.stop")}</span>
      </Button>
    </section>
  );
}
