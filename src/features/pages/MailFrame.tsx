// A message with its own formatting, in a frame of its own. The server already left only harmless tags, and this frame can't
// run scripts, send forms or load anything, whatever the message says. See server/pages/mail-html.ts.
import { useRef, useState } from "react";
import type { OpenMessage } from "@shared/pages";
import { Button, Notice } from "@/design/ui";
import { pageApi } from "./pageApi";
import { picturesOf } from "./openMessages";
import { usePageT } from "./usePageT";

const POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:";
const LOOK = `:root{color-scheme:light}html{background:#fff}body{margin:0;padding:1rem;background:#fff;color:#1b2333;font:16px/1.5 -apple-system,"Segoe UI",system-ui,sans-serif;overflow-wrap:break-word}
img{max-width:100%}img:not([height]){height:auto}img[data-blank]{background:#e6ebf3}img[data-blank]:not([width]):not([style*=width]){width:1.5rem}a{color:#185ccc}pre{white-space:pre-wrap}blockquote{margin:.5rem 0 .5rem .25rem;border-left:3px solid #d3ddec;padding-left:.75rem}`;
/** A newsletter is made for one width. On a smaller screen it shrinks, but never so far that nobody can read it. */
const SMALLEST = 0.5;

/** Holds the place of a picture that is not loaded. It has a height but no shape, so a wide one doesn't become tall. */
const BLANK = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" height="24"/>');
const page = (html: string, language: string) =>
  `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${POLICY}"><meta name="referrer" content="no-referrer"><style>${LOOK}</style></head><body>${html}</body></html>`;

function fit(frame: HTMLIFrameElement) {
  const body = frame.contentDocument?.body, root = frame.contentDocument?.documentElement;
  if (!body || !root) return;
  body.style.zoom = "";
  const room = frame.clientWidth, wide = root.scrollWidth;
  if (room && wide > room + 1) body.style.zoom = String(Math.max(SMALLEST, room / wide));
  frame.style.height = `${Math.ceil(root.getBoundingClientRect().height)}px`;
}

const asData = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(new Error("The picture could not be read."));
  reader.readAsDataURL(blob);
});

export function MailFrame({ id, subject, message, html }: { id: string; subject: string; message: OpenMessage; html: string }) {
  const t = usePageT();
  const frame = useRef<HTMLIFrameElement>(null);
  const watcher = useRef<ResizeObserver>(undefined);
  const [state, setState] = useState<"off" | "loading" | "some" | "on">(() => Object.keys(picturesOf(id)).length ? "on" : "off");
  const { pictures = [], inside = [] } = message;

  const put = (mark: "picture" | "inside", index: number, src: string) => {
    for (const image of frame.current?.contentDocument?.querySelectorAll(`img[data-${mark}="${index}"]`) ?? []) {
      image.setAttribute("src", src);
      image.toggleAttribute("data-blank", src === BLANK);
    }
  };
  const putAll = () => {
    const known = picturesOf(id);
    pictures.forEach((url, index) => put("picture", index, known[url] ?? BLANK));
  };
  const loaded = () => {
    const now = frame.current, body = now?.contentDocument?.body;
    if (!now || !body) return;
    watcher.current?.disconnect();
    // The message grows as its pictures arrive, and the page can get wider or narrower.
    watcher.current = new ResizeObserver(() => fit(now));
    watcher.current.observe(now);
    watcher.current.observe(body);
    fit(now);
    putAll();
    // These came along with the message, so showing them tells nobody anything.
    inside.forEach((part, index) => { if (part) void pageApi.file(id, part).then(asData).then(src => put("inside", index, src), () => undefined); });
  };
  const show = async () => {
    setState("loading");
    const found = await pageApi.pictures(pictures).then(answer => answer.pictures, () => ({}));
    Object.assign(picturesOf(id), found);
    putAll();
    const count = Object.keys(found).length;
    setState(!count ? "some" : count < pictures.length ? "some" : "on");
  };

  return <>
    {pictures.length > 0 && state !== "on" && (
      <Notice className="mt-4 flex-wrap [&>div]:basis-48" action={state !== "some" && <Button size="sm" loading={state === "loading"} onClick={() => void show()}>{t("mail.showPictures")}</Button>}>
        <span role="status">{t(state === "some" ? "mail.picturesMissing" : "mail.pictures")}</span>
      </Notice>
    )}
    <iframe ref={frame} className="mail-frame" title={t("mail.body", { subject })} srcDoc={page(html, document.documentElement.lang)} onLoad={loaded}
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" referrerPolicy="no-referrer" />
  </>;
}
