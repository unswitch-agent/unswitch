import { browserAddress } from "@shared/browser-navigation";
import { Button, cn, IconButton, StatusPill, Switch } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import type { SidePanelSlotProps } from "@/lib/pluginUi";
import { ChatWaitsBar } from "@/features/chat/ChatWaits";
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Globe,
  Hand,
  Lock,
  Play,
  Send,
  ShieldAlert,
  Square,
  X,
} from "lucide-react";
import type { ClipboardEvent, KeyboardEvent, PointerEvent, WheelEvent } from "react";
import { useNavigate } from "react-router";
import { BrowserFiles, BrowserLogin } from "./BrowserPrivateInput";
import { BrowserStrip, useAtChat } from "./BrowserStrip";
import { BrowserToolbar } from "./BrowserToolbar";
import { useBrowserPanel, type BrowserBlockedOriginView } from "./useBrowserSession";

function resourcePriority(item: BrowserBlockedOriginView) {
  if (item.navigation) return -1;
  if (item.resources.includes("style")) return 0;
  if (item.resources.includes("script")) return 1;
  return item.resources.length ? 2 : 3;
}

function normalizedCoords(el: HTMLCanvasElement, clientX: number, clientY: number) {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return { nx: 0, ny: 0 };
  return {
    nx: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
    ny: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
  };
}

function keyModifiers(e: { altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean }) {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

/** Live supervised Hosted Browser: beside the chat on a wide window, a strip above it on a narrow one, or over voice mode. */
export function BrowserPanel({ overlay = false }: SidePanelSlotProps) {
  const t = useT();
  const b = useBrowserPanel();
  const active = b.active;
  const navigate = useNavigate();
  const atChat = useAtChat(active?.chatId);
  const sites = useApp(s => s.settings.browserSitePermissions);
  if (!active) return null;

  if (b.shape === "strip") return <BrowserStrip b={b} active={active} overlay={overlay} />;
  if (b.shape === "pill") {
    return (
      <div className="float-plate fixed right-4 bottom-4 z-40 flex items-center gap-2 rounded-md border border-line bg-surface px-3 py-2 shadow-overlay">
        <Globe className="size-4 text-accent" aria-hidden />
        <button
          type="button"
          onClick={() => b.toggleMinimized(false)}
          className="text-xs font-medium text-ink hover:underline"
        >
          {t("browser.panel.restore")}
        </button>
        <Button size="sm" variant="danger" title={t("browser.panel.stopNote")} onClick={() => void b.stop()}>
          <Square className="size-3 fill-current" aria-hidden />
          {t("common.stop")}
        </Button>
      </div>
    );
  }

  // Here the view covers the chat, so the way back is the first thing on it.
  const covers = overlay || b.narrow;
  const back = () => {
    b.toggleMinimized(true);
    if (!overlay && !atChat) navigate(`/chat/${active.chatId}`);
    else requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-browser-open]")?.focus());
  };
  const isTakeover = active.mode === "takeover";
  const isPaused = active.mode === "paused";
  const blocked = [...active.blockedOrigins].sort((a, b) => resourcePriority(a) - resourcePriority(b));
  const parent = browserAddress(active.currentUrl)?.origin;
  const approvedSite = parent && active.approvedOrigins.includes(parent) ? parent : undefined;
  const actionsSaved = !!approvedSite && !!sites?.some(site => site.origin === approvedSite && site.permission === "actions");
  const resourcesAllowed = !!parent && !!active.resourceOrigins?.includes(parent);
  const resourcesSaved = !!sites?.some(site => site.origin === parent && site.permission === "resources");
  const savingPermission = b.pending.includes("permission");
  const savingChatTyping = b.pending.includes("chatTyping");
  const pageAssetsBlocked = blocked.some((item) => item.resources.length > 0);
  const destinationBlocked = blocked.some(item => item.navigation && !item.hardDenied);
  const critical = blocked.some(item => !item.navigation && resourcePriority(item) < 2 && !item.hardDenied);
  const expanded = b.blockedOpen ?? (destinationBlocked || ((isTakeover || isPaused) && critical));
  const canReload = /^https?:\/\//i.test(active.currentUrl);
  const offerReload = (item: BrowserBlockedOriginView) =>
    isTakeover && canReload && !item.navigation && !item.hardDenied && resourcePriority(item) < 2;
  const statusTone = isTakeover ? "warn" : isPaused ? "bad" : "ok";
  const statusLabel = isTakeover
    ? t("browser.status.takeover")
    : isPaused
      ? t("browser.status.paused")
      : t("browser.status.agent");

  const onPointer = (action: "down" | "up" | "move") => (e: PointerEvent<HTMLCanvasElement>) => {
    if (!isTakeover) return;
    if (action === "down") e.currentTarget.focus();
    const { nx, ny } = normalizedCoords(e.currentTarget, e.clientX, e.clientY);
    const button = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
    b.queueInput(
      {
        kind: "mouse",
        action,
        nx,
        ny,
        button,
        ...(action === "move" && e.buttons ? { buttons: e.buttons } : {}),
        clickCount: action === "down" ? Math.max(1, e.detail || 1) : 1,
        modifiers: keyModifiers(e),
      },
      action !== "move",
    );
  };

  const onWheel = (e: WheelEvent<HTMLCanvasElement>) => {
    if (!isTakeover) return;
    const { nx, ny } = normalizedCoords(e.currentTarget, e.clientX, e.clientY);
    b.queueInput({ kind: "wheel", nx, ny, dx: Math.round(e.deltaX), dy: Math.round(e.deltaY) }, false);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLCanvasElement>) => {
    if (!isTakeover || b.reloading) return;
    // Let the host dispatch a user-initiated paste. Sending "v" to the guest
    // would type a literal character and its own clipboard is empty.
    if (["Meta", "Control", "Alt", "Shift"].includes(e.key)) return;
    if (((e.metaKey || e.ctrlKey) && (e.key.toLowerCase() === "v" || e.code === "KeyV")) ||
        (e.shiftKey && e.key === "Insert")) return;
    e.preventDefault();
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
      b.queueInput({ kind: "key", action: "press", key: "Control+a" }, true);
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      b.queueInput({ kind: "text", text: e.key }, true);
    } else {
      b.queueInput({ kind: "key", action: "press", key: e.key }, true);
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLCanvasElement>) => {
    if (!isTakeover || b.reloading) return;
    e.preventDefault();
    e.stopPropagation();
    const text = e.clipboardData.getData("text/plain");
    if (text) b.insertText(text);
  };

  return (
    <aside
      aria-label={t("browser.panel.aria")}
      onKeyDownCapture={(e) => {
        if (!isTakeover || b.busy) return;
        const shortcut = e.metaKey || e.ctrlKey;
        const key = e.key.toLowerCase();
        if (shortcut && key === "l") {
          e.currentTarget.querySelector<HTMLInputElement>('input[inputmode="url"]')?.select();
        } else if ((shortcut && key === "r") || key === "f5") {
          if (canReload) void b.navigate({ direction: "reload" });
        } else if (e.altKey && (key === "arrowleft" || key === "arrowright")) {
          void b.navigate({ direction: key === "arrowleft" ? "back" : "forward" });
        } else return;
        e.preventDefault();
        e.stopPropagation();
      }}
      className={cn(
        overlay
          ? "safe-t safe-b absolute inset-0 z-20 flex animate-fade flex-col overflow-hidden bg-surface"
          : "side-panel safe-t safe-b fixed inset-0 z-30 flex animate-fade flex-col bg-surface xl:static xl:z-auto xl:w-[46%] xl:max-w-[46rem] xl:min-w-[26rem] xl:shrink-0 xl:border-l xl:border-line xl:pt-0 xl:pb-0",
      )}
    >
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-3 py-2.5 [@media(max-height:480px)]:gap-1 [@media(max-height:480px)]:py-1">
        {covers && (
          <Button size="sm" variant="ghost" className="-ml-1.5 max-sm:mr-auto max-sm:pl-2" icon={<ArrowLeft className="size-4" aria-hidden />} onClick={back}>
            {t(overlay ? "browser.panel.backToVoice" : "chat.backToChat")}
          </Button>
        )}
        <div className={cn("flex min-w-0 flex-1 items-center gap-2", covers && "max-sm:order-last", !isTakeover && "min-w-36 max-sm:basis-full",
          isTakeover && "max-sm:basis-full [@media(max-height:480px)]:sr-only")}>
          {!isTakeover && active.currentUrl.startsWith("https://") && <Lock className="size-3.5 shrink-0 text-ink-3" aria-hidden />}
          <div className="min-w-0 flex-1">
            {!isTakeover && (
              <p className="truncate font-mono text-xs text-ink" title={active.currentUrl}>
                <bdi>{active.currentUrl || "about:blank"}</bdi>
              </p>
            )}
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 [@media(max-height:480px)]:sr-only">
              <StatusPill tone={statusTone}>{statusLabel}</StatusPill>
              {!active.cookieSyncFailed && <span className="text-[0.75rem] text-ink-3">{t("browser.panel.cookies")}</span>}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 max-sm:gap-1">
          {isTakeover ? (
            <Button size="sm" variant="primary" disabled={b.busy} onClick={() => void b.setMode("agent")}>
              <Play className="size-3.5 max-sm:hidden" aria-hidden />
              {t("browser.action.handBack")}
            </Button>
          ) : isPaused && !active.resumeTakeover && !b.takeoverPending ? (
            <Button size="sm" variant="primary" disabled={b.busy} onClick={() => void b.setMode("agent")}>
              <Play className="size-3.5" aria-hidden />
              {t("browser.action.resume")}
            </Button>
          ) : (
            <Button size="sm" variant="secondary" disabled={b.busy} onClick={() => void b.setMode("takeover")}>
              <Hand className="size-3.5 max-sm:hidden" aria-hidden />
              {t("browser.action.takeControl")}
            </Button>
          )}
          {isPaused && !active.resumeTakeover && !b.takeoverPending && (
            <Button size="sm" disabled={b.busy} onClick={() => void b.setMode("takeover")}>
              {t("browser.action.takeControl")}
            </Button>
          )}
          {(b.busy || b.streamError) && (
            <Button size="sm" onClick={b.reconnect}>{t("browser.action.reconnect")}</Button>
          )}
          <Button size="sm" variant="danger" title={t("browser.panel.stopNote")} onClick={() => void b.stop()}>
            <Square className="size-3 fill-current" aria-hidden />
            {t("common.stop")}
          </Button>
          {!covers && (
            <IconButton size="sm" label={t("browser.panel.minimize")} onClick={() => b.toggleMinimized(true)}>
              <X className="size-4" />
            </IconButton>
          )}
        </div>
      </header>
      {covers && !overlay && <ChatWaitsBar chatId={active.chatId} onChat={back} />}
      {active.cookieSyncFailed && (
        <p role="alert" className="shrink-0 border-b border-line px-3 py-1 text-xs">{t("browser.cookies.syncFailed")}</p>
      )}
      {isTakeover && (
        <BrowserToolbar
          key={`${active.scopeId}-${active.modeEpoch}-${active.currentUrl}`}
          active={active}
          busy={b.busy}
          navigating={b.reloading}
          navigate={b.navigate}
        />
      )}

      <div ref={b.noticesRef} className="min-h-0 max-h-[32%] overflow-y-auto overscroll-contain [overflow-anchor:none] peer-data-[review=true]:hidden">
        {(isPaused || b.reloadSuggested) && canReload && (
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-sunken/70 px-3 py-2 text-xs">
            <span className="min-w-32 flex-1 text-ink-2">{t(b.reloadSuggested ? "browser.blocked.retry" : "browser.panel.pauseHint")}</span>
            <Button size="sm" loading={b.reloading} disabled={b.busy} onClick={() => void b.navigate({ direction: "reload" })}>
              {t(isTakeover ? "browser.action.reload" : "browser.action.takeoverReload")}
            </Button>
          </div>
        )}

        <details key={active.scopeId} className="border-b border-line px-3 py-1.5 text-xs text-ink-2">
          <summary className="cursor-pointer font-medium text-ink">
            {t("browser.session.title")}
            {b.chatTyping && <span className="ml-2 text-accent">{t("browser.chatTyping.on")}</span>}
            {active.sessionActions && <span className="ml-2 text-accent">{t("browser.session.actionsOn")}</span>}
            {actionsSaved && <span className="ml-2 text-accent">{t("browser.site.actionsOn")}</span>}
            {resourcesAllowed && <span className="ml-2 text-accent">{t("browser.session.resourcesOn")}</span>}
          </summary>
          {b.chatTyping !== undefined && (
            <div className="mt-2 flex items-start justify-between gap-3">
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <p className="font-medium text-ink">{t("browser.chatTyping.label")}</p>
                <p>{t("browser.chatTyping.hint")}</p>
                {savingChatTyping && <p role="status">{t("browser.chatTyping.saving")}</p>}
              </div>
              <Switch label={t("browser.chatTyping.label")} checked={b.chatTyping} disabled={savingChatTyping}
                onChange={enabled => void b.setChatTyping(enabled)} />
            </div>
          )}
          <div className="mt-2 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="font-medium text-ink">{t("browser.session.actions")}</p>
              <p>{t("browser.session.actionsHint")}</p>
            </div>
            <Switch label={t("browser.session.actions")} checked={!!active.sessionActions} disabled={savingPermission}
              onChange={enabled => void b.setPermission("actions", enabled)} />
          </div>
          {approvedSite && (
            <div className="mt-2 flex items-start justify-between gap-3">
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <p className="font-medium text-ink">{t("browser.site.actions")}</p>
                <p>{t("browser.site.actionsHint", { site: approvedSite })}</p>
              </div>
              <Switch label={t("browser.site.actionsHint", { site: approvedSite })} checked={actionsSaved} disabled={savingPermission}
                onChange={enabled => void b.setPermission("savedActions", enabled)} />
            </div>
          )}
          {approvedSite && (
            <div className="mt-2 flex items-start justify-between gap-3 pb-1">
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <p className="font-medium text-ink">{t("browser.session.resources", { site: approvedSite })}</p>
                <p>{t("browser.session.resourcesHint")}</p>
              </div>
              <Switch label={t("browser.session.resources", { site: approvedSite })} checked={resourcesAllowed} disabled={savingPermission}
                onChange={enabled => void b.setPermission("resources", enabled)} />
            </div>
          )}
          {approvedSite && (
            <div className="mt-2 flex items-start justify-between gap-3 pb-1">
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <p className="font-medium text-ink">{t("browser.site.alwaysResources")}</p>
                <p>{t("browser.site.resourcesHint", { site: approvedSite })}</p>
              </div>
              <Switch label={t("browser.site.alwaysResources")} checked={resourcesSaved} disabled={savingPermission}
                onChange={enabled => void b.setPermission("savedResources", enabled)} />
            </div>
          )}
        </details>
        {isTakeover && active.filePicker && (
          <BrowserFiles key={active.scopeId + "-" + active.filePicker.id} active={active} picker={active.filePicker} />
        )}
        {b.takeoverPending && !isTakeover && !active.resumeTakeover && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-warn/10 px-3 py-2 text-xs text-ink">
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{b.takeoverPending.reason}</span>
            <Button size="sm" variant="primary" disabled={b.busy} onClick={() => void b.setMode("takeover")}>
              <Hand className="size-3.5" aria-hidden />
              {t("browser.action.takeControl")}
            </Button>
          </div>
        )}

        {b.streamError && (
          <div className="shrink-0 border-b border-line bg-bad/10 px-3 py-1.5 text-xs text-bad" role="alert">
            {b.streamError}
          </div>
        )}

        {blocked.length > 0 && (
          <div className={cn("border-b border-line px-3 py-2 text-xs", pageAssetsBlocked ? "bg-warn/10" : "bg-sunken/70")}>
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => b.setBlockedOpen(!expanded)}
              className="flex w-full items-center justify-between gap-2 text-left font-medium text-ink"
            >
              <span className="inline-flex items-center gap-1.5">
                <ShieldAlert className="size-3.5 shrink-0 text-warn" aria-hidden />
                {t(destinationBlocked ? "browser.blocked.navigation" : critical ? "browser.blocked.critical" : pageAssetsBlocked ? "browser.blocked.assets" : "browser.blocked.summary", { count: blocked.length })}
              </span>
              {expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            </button>
            {approvedSite && !resourcesAllowed && blocked.some(row => !row.hardDenied && !row.navigation && row.resourceParent === approvedSite) && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Button size="sm" className="h-auto! min-h-8 max-w-full py-1 whitespace-normal!" disabled={savingPermission}
                  onClick={() => void b.setPermission("resources", true)}>
                  {t("browser.session.allowResources")}
                </Button>
                {!resourcesSaved && (
                  <Button size="sm" className="h-auto! min-h-8 max-w-full py-1 whitespace-normal!" disabled={savingPermission}
                    onClick={() => void b.setPermission("savedResources", true)}>
                    {t("browser.site.alwaysResources")}
                  </Button>
                )}
                <span className="min-w-32 flex-1 text-ink-2 [overflow-wrap:anywhere]">
                  <bdi>{parent}</bdi> · {t("browser.session.resourcesHint")}
                </span>
              </div>
            )}
            {expanded && (
              <ul className="mt-2 space-y-1.5">
                {blocked.map((item) => (
                  <li key={item.origin} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface px-2.5 py-1.5">
                    <div className="min-w-36 flex-1 [overflow-wrap:anywhere]">
                      <p className="font-mono text-[0.75rem] text-ink">{item.origin}</p>
                      {item.resources.length > 0 && (
                        <p className="text-[0.75rem] text-ink-2">{item.resources.map((kind) => t(`browser.blocked.${kind}`)).join(" · ")}</p>
                      )}
                      {offerReload(item) && (
                        <p className="text-[0.75rem] text-ink-3">{t("browser.blocked.sessionHint")}</p>
                      )}
                      {item.navigation && !item.hardDenied
                        ? <p className="text-[0.75rem] text-ink-3">{t("browser.blocked.navigationHint")}</p>
                        : (item.hardDenied || !item.resources.length) && <p className="text-[0.75rem] text-ink-3">{item.reason}</p>}
                    </div>
                    {item.hardDenied ? (
                      <StatusPill tone="bad">{t("browser.blocked.denied")}</StatusPill>
                    ) : offerReload(item) ? (
                      <Button size="sm" variant="primary" disabled={b.busy || b.pending.includes(item.origin)} onClick={() => void b.navigate({ direction: "reload" }, item.origin)}>
                        {t("browser.blocked.allowReload")}
                      </Button>
                    ) : (
                      <Button size="sm" variant="secondary" disabled={b.pending.includes(item.origin)} onClick={() => void b.approveOrigin(item.origin)}>
                        {t("browser.blocked.allow")}
                      </Button>
                    )}
                    {!item.hardDenied && (
                      <Button size="sm" variant="secondary" disabled={b.pending.includes(item.origin) || (b.busy && offerReload(item))} onClick={() => {
                        if (offerReload(item)) void b.navigate({ direction: "reload" }, item.origin, true);
                        else void b.approveOrigin(item.origin, true);
                      }}>
                        {t(offerReload(item) ? "browser.site.alwaysReload" : "browser.site.always")}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      <div className="relative flex min-h-[20%] min-w-0 flex-1 items-center justify-center overflow-hidden bg-bg p-2 peer-data-[review=true]:min-h-0">
        <canvas
          ref={b.canvasRef}
          tabIndex={isTakeover ? 0 : -1}
          width={active.viewport.width}
          height={active.viewport.height}
          style={{ aspectRatio: `${active.viewport.width} / ${active.viewport.height}` }}
          onPointerDown={onPointer("down")}
          onPointerUp={onPointer("up")}
          onPointerMove={onPointer("move")}
          onWheel={onWheel}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onContextMenu={(e) => {
            if (isTakeover) e.preventDefault();
          }}
          className={cn(
            "block h-auto max-h-full w-auto max-w-full rounded-lg border border-line bg-surface shadow-soft outline-none",
            isTakeover ? "cursor-crosshair ring-2 ring-warn/50" : "cursor-default",
          )}
        />
      </div>

      {isTakeover && (
        <div
          className="flex shrink-0 items-center gap-2 border-t border-line bg-surface px-3 py-2"
        >
          {active.currentUrl.startsWith("https://") && <BrowserLogin key={active.scopeId + "-" + active.docEpoch} active={active} />}
          <input
            key={`${active.scopeId}-${active.modeEpoch}-${active.docEpoch}`}
            ref={b.textRef}
            type="password"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            disabled={b.reloading}
            aria-label={t("browser.takeover.typePlaceholder")}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                b.sendMobileText(true);
              }
            }}
            placeholder={t("browser.takeover.typePlaceholder")}
            className="min-w-0 flex-1 rounded-xl border border-line-strong bg-bg px-3 py-2 text-base text-ink outline-none focus:border-accent"
          />
          <Button size="sm" disabled={b.reloading} onClick={() => b.sendMobileText(false)}>
            {t("browser.takeover.insert")}
          </Button>
          <IconButton label={t("browser.takeover.sendEnter")} disabled={b.reloading} onClick={() => b.sendMobileText(true)}>
            <Send className="size-4" />
          </IconButton>
        </div>
      )}

      <footer className="shrink-0 border-t border-line px-3 py-1.5 text-[0.75rem] text-ink-3 [@media(max-height:480px)]:sr-only">
        {t("browser.panel.stopNote")}
      </footer>
    </aside>
  );
}
