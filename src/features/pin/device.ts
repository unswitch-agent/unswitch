// How a page becomes an app here. Only Chrome, Edge and their relatives let a page ask for it, so everywhere else the person
// follows the browser's own menu, and each one keeps it in another place.

type System = "mac" | "windows" | "linux" | "ios" | "android";
type Browser = "safari" | "chrome" | "edge" | "firefox" | "other";
interface Device { system: System; browser: Browser }

export function deviceOf({ userAgent: ua, maxTouchPoints }: Pick<Navigator, "userAgent" | "maxTouchPoints">): Device {
  // An iPad says that it is a Mac, and only its touch screen tells them apart.
  const system = /iPhone|iPad|iPod/.test(ua) || /Macintosh/.test(ua) && maxTouchPoints > 1 ? "ios"
    : /Android/.test(ua) ? "android" : /Windows/.test(ua) ? "windows" : /Macintosh/.test(ua) ? "mac" : "linux";
  const browser = /\bEdg(?:A|iOS)?\//.test(ua) ? "edge" : /\b(?:Firefox|FxiOS)\//.test(ua) ? "firefox"
    : /\b(?:Chrome|CriOS)\//.test(ua) ? "chrome" : /\bSafari\//.test(ua) ? "safari" : "other";
  return { system, browser };
}

/** Where the browser keeps it, or nothing when this browser can't do it. */
export function howToPin({ system, browser }: Device) {
  if (system === "ios" || system === "android") return `pin.how.${system}` as const;
  if (browser === "safari" || browser === "edge" || browser === "chrome") return `pin.how.${browser}` as const;
  return browser === "firefox" && system === "windows" ? "pin.how.firefox" : undefined;
}

/** An installed app is only in the Dock or the taskbar while it is open, until the person says that it stays. */
export function howToKeep({ system, browser }: Device) {
  const there = system === "ios" || system === "android" || browser === "safari" || browser === "firefox";
  return there ? undefined : `pin.keep.${system}` as const;
}

/** Safari gives each of its apps a storage of its own, so the new one is not signed in yet. Chrome and Edge share theirs. */
export const signsInAgain = ({ system, browser }: Device): boolean => system === "ios" || system === "mac" && browser === "safari";
