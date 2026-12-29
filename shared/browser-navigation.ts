import { httpTarget } from "./http-target.ts";

export type BrowserNavigation =
  | { direction: "open"; url: string; approvedOrigin?: string; remember?: boolean }
  | { direction: "back" | "forward" | "reload" };

/** Address-bar shorthand is HTTPS. The proxy accepts only default ports.
 * Private network and Web Policy checks still run at the broker. */
export function browserAddress(input: string): URL | undefined {
  // Markdown link destinations can escape query separators, including on
  // hash-routed pages. A backslash in the authority or path stays invalid.
  const value = input.trim();
  const start = value.search(/[?#]/);
  const raw = start < 0 ? value : value.slice(0, start) + value.slice(start).replaceAll("\\&", "&");
  if (!raw || raw.length > 8192 || /[\r\n\t\\]/.test(raw)) return;
  const address = /^[a-z][a-z\d+.-]*:/i.test(raw) ? raw : "https://" + raw;
  if (!/^https?:\/\/[^/]/i.test(address)) return;
  const target = httpTarget(address);
  if (!target || target.port || !target.hostname.includes(".") || !/^[a-z0-9.-]+$/.test(target.hostname)) return;
  target.hash = new URL(address).hash;
  if (target.href.length > 8192) return;
  return target;
}

// "links" covers direct navigation including private URL data. It does not
// enroll this origin as a resource for unrelated pages ("access").
export const BROWSER_SITE_PERMISSIONS = ["access", "links", "resources", "typing", "actions", "uploads"] as const;
// What the AI does on an open page. The broker keeps its own signed copy of these choices.
export const BROWSER_SITE_USES = ["typing", "actions", "uploads"] as const;
export type BrowserSiteUse = typeof BROWSER_SITE_USES[number];
/** Sent with a signed card decision, so the broker saves exactly the site the card named. */
export type BrowserConsent = { origin: string; permission?: BrowserSiteUse; scopeId?: string };
export type BrowserSitePermission = { origin: string; permission: typeof BROWSER_SITE_PERMISSIONS[number] };
export function isBrowserConsent(value: unknown): value is BrowserConsent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { origin, permission, scopeId, ...rest } = value as Record<string, unknown>;
  return !Object.keys(rest).length && typeof origin === "string" && browserAddress(origin)?.origin === origin &&
    (permission === undefined || BROWSER_SITE_USES.some(use => use === permission)) &&
    (scopeId === undefined || (typeof scopeId === "string" && /^[\w-]{1,120}$/.test(scopeId)));
}
/** What the broker must know about the site named on a card. Opening a site is not one of its choices. */
export function browserConsent(card: { remember?: { kind: string; site?: BrowserSitePermission }; browserSession?: BrowserSessionOffer }): BrowserConsent | undefined {
  const site = card.remember?.kind === "browser-site" ? card.remember.site : undefined;
  const origin = site?.origin ?? card.browserSession?.origin;
  if (!origin) return;
  const permission = BROWSER_SITE_USES.find(use => use === site?.permission);
  const scopeId = card.browserSession?.scopeId;
  return { origin, ...(permission ? { permission } : {}), ...(scopeId ? { scopeId } : {}) };
}

export function isBrowserSitePermissionKind(value: unknown): value is BrowserSitePermission["permission"] {
  return BROWSER_SITE_PERMISSIONS.some(kind => kind === value);
}

export function isBrowserOpenPermission(permission: BrowserSitePermission["permission"]) {
  return permission === "access" || permission === "links";
}

// Action and control arguments are local browser instructions. URLs and typed
// text have explicit disclosure payloads. Selections and uploads retain the
// generic outbound checks. Unknown tools get no reusable browser privileges.
export const BROWSER_TOOL_POLICIES = {
  browser_open: "open",
  browser_click: "action",
  browser_pointer: "action",
  browser_press: "key",
  browser_type: "typing",
  browser_select: "payload",
  browser_upload: "payload",
  browser_snapshot: "control",
  browser_scroll: "control",
  browser_navigate: "control",
  browser_request_takeover: "control",
  browser_close: "control",
} as const;

export function browserToolPolicy(tool: string, owner?: { pluginId?: string; app?: string }, target?: string) {
  if (owner && (owner.pluginId !== "browser" || owner.app !== "browser" || target !== "browser")) return;
  if (Object.hasOwn(BROWSER_TOOL_POLICIES, tool)) return BROWSER_TOOL_POLICIES[tool as keyof typeof BROWSER_TOOL_POLICIES];
}

export function isBrowserPageAction(policy: ReturnType<typeof browserToolPolicy>) {
  return policy === "action" || policy === "typing" || policy === "key";
}

// Options live only in the supervised VM. The approval supplies the scope and origin.
export type BrowserSessionChoice = { actions?: true; resources?: true };
export type BrowserSessionOffer = BrowserSessionChoice & { origin: string; scopeId: string | null; revision: number };
export type BrowserSessionGrant = {
  scopeId: string | null; revision: number; origin: string; choice: BrowserSessionChoice;
  /** Runtime only. Save once the broker has accepted the matching scope and revision. */
  rememberResources?: true;
};
export function browserSessionChoice(value: unknown): BrowserSessionChoice | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const keys = Object.keys(value);
  if (!keys.length || !keys.every(key => (key === "actions" || key === "resources") && Reflect.get(value, key) === true)) return;
  return { ...(keys.includes("actions") ? { actions: true } : {}), ...(keys.includes("resources") ? { resources: true } : {}) };
}

/** The broker has closed the session. A new browser_open starts a working one with the saved sign-ins. */
export const BROWSER_TAB_CRASHED = "The page's tab crashed, often because the page needs too much memory. The browser session was closed and unsent form entries were lost. Call browser_open to start again.";

export type BrowserLoginInfo = { origin: string; username: string; id: string };
export type BrowserFile = { name: string; mime: string; data: string };
export type BrowserFilePicker = { id: number; multiple: boolean };
export const MAX_BROWSER_UPLOAD = 12 * 1024 * 1024;
export const MAX_BROWSER_FILES = 10;
