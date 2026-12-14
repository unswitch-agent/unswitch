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

export type BrowserSitePermission = { origin: string; permission: "access" | "typing" | "resources" };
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

export type BrowserLoginInfo = { origin: string; username: string; id: string };
export type BrowserFile = { name: string; mime: string; data: string };
export type BrowserFilePicker = { id: number; multiple: boolean };
export const MAX_BROWSER_UPLOAD = 12 * 1024 * 1024;
export const MAX_BROWSER_FILES = 10;
