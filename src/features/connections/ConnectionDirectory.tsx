import { displayOtherAppName } from "@shared/format";
import { foldSearchText } from "@shared/skill-categories";
import { BUILT_IN_CONNECTOR_IDS, type AppId, type Connection } from "@shared/types";
import { Search, X } from "lucide-react";
import { useRef, useState } from "react";
import { CategoryPill } from "@/design/CategoryPill";
import { Button, EmptyState, IconButton, TextInput } from "@/design/ui";
import { type MessageKey, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { useMessengers } from "./MessengerRow";
import { isOtherAppEnabled } from "./OtherAppsSection";

const categories = {
  all: "skills.categoryAll",
  connected: "connections.connected",
  messages: "connections.directory.messages",
  meetings: "connections.directory.meetings",
  mail: "connections.directory.mail",
  files: "connections.directory.files",
  web: "connections.directory.web",
  other: "connections.otherApps.title",
} as const satisfies Record<string, MessageKey>;
type Category = keyof typeof categories;
const categoryIds = Object.keys(categories) as Category[];
type Purpose = Exclude<Category, "all" | "connected">;
const purposes: Record<AppId, Purpose[]> = {
  gmail: ["mail"],
  outlook: ["mail"],
  "google-calendar": ["mail"],
  "icloud-calendar": ["mail"],
  "icloud-mail": ["mail"],
  "proton-mail": ["mail"],
  "yahoo-mail": ["mail"],
  "imap-mail": ["mail"],
  "caldav-calendar": ["mail"],
  "mac-calendar": ["mail"],
  "google-docs": ["files"],
  "google-sheets": ["files"],
  "google-slides": ["files"],
  "google-drive": ["files"],
  "icloud-drive": ["files"],
  onedrive: ["files"],
  notion: ["files"],
  slack: ["messages"],
  "microsoft-teams": ["messages", "meetings"],
  "google-meet": ["meetings"],
  zoom: ["meetings"],
};

export function isConnectionEnabled(conn: Connection): boolean {
  return conn.state === "ready" && !conn.userDisabled;
}

/** Local search must never submit account names or other search terms to Composio. */
export function useConnectionDirectory(connections: Connection[]) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<Category>("all");
  const otherApps = useApp((s) => s.otherApps);
  const statuses = useApp((s) => s.otherAppStatuses);
  const live = useApp((s) => Boolean(s.runtime?.composioConnected));
  const messengers = useMessengers();
  const tokens = foldSearchText(query).split(/\s+/).filter(Boolean);
  const counts: Record<Category, number> = { all: 0, connected: 0, messages: 0, meetings: 0, mail: 0, files: 0, web: 0, other: 0 };
  const include = (groups: Purpose[], connected: boolean, ...fields: (string | undefined)[]) => {
    if (tokens.length) {
      const index = foldSearchText([...fields, ...groups.map((id) => t(categories[id]))].join(" "));
      if (!tokens.every((token) => index.includes(token))) return false;
    }
    counts.all++;
    if (connected) counts.connected++;
    for (const id of groups) counts[id]++;
    return category === "all" || (category === "connected" ? connected : groups.includes(category));
  };
  const apps = connections.filter((c) =>
    include(purposes[c.app], isConnectionEnabled(c), c.name, c.app, c.vendor, c.app === "caldav-calendar" ? "WebDAV" : undefined,
      c.connector === "composio" ? "Composio" : t("connections.directBadge"), t(`connections.description.${c.app}`),
      c.account, c.accountType, ...c.accounts?.flatMap((a) => [a.alias, a.label]) ?? []));
  const saved = otherApps.filter((app) => {
    const status = live && isOtherAppEnabled(app) ? statuses[app.id] : undefined;
    return include(["other"], status?.status === "active", displayOtherAppName(app), app.id, "Composio", ...status?.accounts ?? []);
  });
  const available = (["signal", "telegram"] as const).filter((id) => messengers[id].plugin);
  const networks = available.filter((id) =>
    include(["messages"], messengers[id].accounts.length > 0, id, t(`connections.description.${id}`), ...messengers[id].accounts));
  const web = BUILT_IN_CONNECTOR_IDS.filter((id) =>
    include(["web"], false, t(`web.connectors.${id}`), t(`web.connectors.${id}Desc`)));
  const total = connections.length + otherApps.length + available.length + BUILT_IN_CONNECTOR_IDS.length;
  const discovery = !tokens.length && (category === "all" || category === "other");
  return {
    apps, saved, networks, messengers, web, discovery,
    filters: { query, setQuery, category, setCategory, counts, total, empty: !counts[category] && !discovery },
  };
}

export function DirectoryFilters({
  query, setQuery, category, setCategory, counts, total, empty,
}: ReturnType<typeof useConnectionDirectory>["filters"]) {
  const t = useT();
  const search = useRef<HTMLInputElement>(null);
  const clear = () => {
    setQuery("");
    search.current?.focus();
  };
  const reset = () => {
    setCategory("all");
    clear();
  };
  return (
    <div className="space-y-3">
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
        <TextInput type="search" ref={search} value={query} onChange={(e) => setQuery(e.target.value)}
          className="pr-10 pl-10 [&::-webkit-search-cancel-button]:hidden" autoComplete="off" spellCheck={false}
          aria-label={t("connections.directory.search")} placeholder={t("connections.directory.search")} />
        {query && (
          <IconButton label={t("skills.clearSearch")} tip={false} onClick={clear}
            className="absolute top-1/2 right-1 -translate-y-1/2">
            <X className="size-4" aria-hidden />
          </IconButton>
        )}
      </div>
      <div role="group" aria-label={t("skills.categoriesAria")} className="hidden flex-wrap gap-1.5 sm:flex">
        {categoryIds.map((id) => (
          <CategoryPill key={id} active={category === id} label={t(categories[id])} count={counts[id]}
            onClick={() => setCategory(category === id ? "all" : id)} />
        ))}
      </div>
      <select value={category} aria-label={t("skills.categoriesAria")} onChange={(e) => setCategory(e.target.value as Category)}
        className="h-11 w-full rounded-xl border border-line-strong bg-surface px-3 text-sm text-ink sm:hidden">
        {categoryIds.map((id) => <option key={id} value={id}>{t(categories[id])} ({counts[id]})</option>)}
      </select>
      {(category !== "all" || query) && (
        <div role="status">
          {empty ? (
            <EmptyState icon={<Search className="size-5" aria-hidden />} title={t("connections.directory.noMatch")}
              action={<Button onClick={reset}>{t("skills.clearFilters")}</Button>} />
          ) : (
            <div className="flex items-center justify-between gap-2 text-xs text-ink-3">
              <span>{t("skills.showingCount", { shown: counts[category], total })}</span>
              <button type="button" className="min-h-8 font-medium text-accent hover:underline" onClick={reset}>{t("skills.clearFilters")}</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
