import { safeExternalUrl } from "./safeUrl.ts";

/** True for an absolute https: or mailto: address outside this app and outside loopback hosts (`F262`). */
export function isOutsideLink(href: string | undefined): href is string {
  if (!href) return false;
  if (/^mailto:[^\s]+$/i.test(href)) return true;
  return safeExternalUrl(href, false) !== null;
}

