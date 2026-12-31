// Views that can stand in the Dock, taskbar or Home Screen as apps of their own.
//
// Browsers tell the apps of one site apart by their scope, the part of the address each one owns. When two scopes overlap,
// installing the first keeps the browser from offering the second. So each pinned view has a prefix, `/app/notes/`, and its
// window runs all of Unswitch below it: a chat opened there is `/app/notes/chat/…`. The prefix also tells the window which
// view to come back to, with nothing to remember. Used by the page server, the dev server and the page itself.
import { BRAND, brandCopy } from "./brand.ts";

/** Every tab the app has, by the word in its address. A saved tile goes by its ID instead. */
export const PIN_VIEWS = ["start", "today", "projects", "files", "notes", "schedules", "memory", "canvas", "connections", "skills", "calendar", "tasks", "inbox"] as const;
/** Each has two pictures in public/app-icons, made by scripts/app-icons.ts. The rest are for saved tiles, by type. */
export const PIN_ICONS = [...PIN_VIEWS, "list", "note", "file", "audio", "chart", "number", "stats", "progress"] as const;
export type PinIcon = (typeof PIN_ICONS)[number];

const ADDRESS = /^\/app\/(tile_[0-9a-f]{16}|[a-z]+)(?=\/|$)/;
const MANIFEST = "manifest.webmanifest";
const MAX_NAME = 60;

const isPinIcon = (value: string | null): value is PinIcon => PIN_ICONS.some(icon => icon === value);

/** The pinned view an address belongs to. */
export function pinIn(pathname: string): string | undefined {
  const pin = ADDRESS.exec(pathname)?.[1];
  return pin && (pin.startsWith("tile_") || PIN_VIEWS.some(view => view === pin)) ? pin : undefined;
}

export const pinBase = (pin: string) => `/app/${pin}`;
/** The page a pinned view opens on, without the prefix. */
export const pinHome = (pin: string) => pin.startsWith("tile_") ? `/tile/${pin}` : `/${pin}`;
/** An address the way the app's own pages know it, whichever window it was read in. */
export function ownPath(pathname: string): string {
  const pin = pinIn(pathname);
  return pin ? pathname.slice(pinBase(pin).length) || "/" : pathname;
}

/** Where Android's share menu sends things. It is inside Start, which is all of Unswitch. See public/phone-worker.js. */
export const SHARE_PIN = "start";
export const SHARE_PATH = `${pinBase(SHARE_PIN)}/shared`;

export const pinIconPath = (icon: PinIcon, full?: "full") => `/app-icons/${icon}${full ? "-full" : ""}.png`;
/** `share` asks for an app that also stands in the share menu of the phone. */
export const pinManifestPath = ({ pin, name, icon, share }: { pin: string; name: string; icon: PinIcon; share?: boolean }) =>
  `${pinBase(pin)}/${MANIFEST}?${new URLSearchParams({ name, icon, ...(share && pin === SHARE_PIN ? { share: "1" } : {}) })}`;

/**
 * What the browser reads to install a view. It asks for this without a sign-in, so the name comes along in the address and
 * nothing is looked up: the answer never says anything about the person that the question didn't.
 */
export function pinManifest(url: URL): Record<string, unknown> | undefined {
  const pin = pinIn(url.pathname);
  if (!pin || ownPath(url.pathname) !== `/${MANIFEST}`) return undefined;
  const asked = url.searchParams.get("icon"), own = PIN_ICONS.find(icon => icon === pin);
  const icon = own ?? (isPinIcon(asked) ? asked : "list");
  const name = (url.searchParams.get("name") ?? "").replace(/\p{C}+/gu, " ").trim().slice(0, MAX_NAME) || brandCopy(BRAND.defaultLocale).name;
  const home = `${pinBase(pin)}/`;
  const picture = { sizes: "512x512", type: "image/png" };
  return {
    id: home, name, short_name: name, start_url: home, scope: home, display: "standalone", background_color: "#164189",
    icons: [{ src: pinIconPath(icon), purpose: "any", ...picture }, { src: pinIconPath(icon, "full"), purpose: "maskable", ...picture }],
    ...(pin === SHARE_PIN && url.searchParams.get("share") === "1" ? {
      share_target: {
        action: SHARE_PATH, method: "POST", enctype: "multipart/form-data",
        params: { title: "title", text: "text", url: "url", files: [{ name: "files", accept: ["*/*"] }] },
      },
    } : {
      // Opening it again shows the window that is there. Loading that window anew could lose what is being written in it.
      // Together with the share menu this would lose what was shared, and Android shows the open window by itself.
      launch_handler: { client_mode: ["focus-existing", "auto"] },
    }),
  };
}
