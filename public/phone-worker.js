// What a phone does for Unswitch while no window is open there: it takes what Android's share menu sends, and it shows
// notifications. There is one for the whole phone, and it is in Start, so that Android shows both under the app's own name.
//
// Sharing. Android's share menu sends a form to the app that was installed there. This takes it on the phone itself, because
// the server refuses every form that a browser sends by itself. It keeps the shared things until the window that opens next
// fetches them (src/features/files/shared.ts), and only ever the last ones. It handles no other request.
//
// Any web page can send such a form too. That is why nothing here is believed: text and files only ever become attachments
// of a message that nobody has sent yet.
const HOME = "/app/start/";
const SHARED = `${HOME}shared`;
const SHELF = "unswitch-shared";
/** As many and as large as a chat can hold. See shared/handed-files.ts. */
const MOST_FILES = 64;
const LARGEST_FILE = 64 * 1024 * 1024;
const LARGEST_SHARE = 256 * 1024 * 1024;

const word = value => typeof value === "string" ? value.slice(0, 200_000) : "";

async function keep(request) {
  const go = result => Response.redirect(new URL(`${HOME}#shared=${result}`, self.location.origin).href, 303);
  try {
    const form = await request.formData(), id = crypto.randomUUID().replaceAll("-", "");
    await caches.delete(SHELF);
    const shelf = await caches.open(SHELF), files = [];
    let room = LARGEST_SHARE;
    // A form without files still has one, without a name and empty.
    for (const [at, file] of form.getAll("files").filter(item => typeof item !== "string" && (item.name || item.size)).entries()) {
      const kept = at < MOST_FILES && file.size <= Math.min(LARGEST_FILE, room);
      if (kept) {
        room -= file.size;
        await shelf.put(`${SHARED}/${id}/${at}`, new Response(file));
      }
      files.push({ name: file.name, bytes: file.size, kept });
    }
    await shelf.put(`${SHARED}/${id}`, Response.json({ title: word(form.get("title")), text: word(form.get("text")), url: word(form.get("url")), files }));
    return go(id);
  } catch {
    // For example when the phone has no room left. The window says that it has to be shared again.
    return go("lost");
  }
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", event => {
  if (event.request.method === "POST" && new URL(event.request.url).pathname === SHARED) event.respondWith(keep(event.request));
});

// Notifications. Only the server of this Unswitch can write one, because only it has the keys (server/broker/web-push.ts).
// They say that something waits and never what. Browsers want one shown for every message, so an unreadable one shows too.
const read = data => { try { return data?.json() ?? {}; } catch { return {}; } };

self.addEventListener("push", event => {
  const { title, body, path, base, tag } = read(event.data);
  event.waitUntil(self.registration.showNotification(title || "Unswitch", {
    body, icon: "/app-icons/start-full.png", badge: "/app-icons/badge.png", data: { path, base },
    // The same thing waiting again replaces its earlier notification, and is heard again.
    ...(tag ? { tag, renotify: true } : {}),
  }));
});

/** The window that is open goes to the page. Without one, a new one opens there. */
async function openPage({ path = "/", base = "" }) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const open = windows.find(client => client.focused) ?? windows.find(client => client.visibilityState === "visible") ?? windows[0];
  try {
    if (open) return (await open.focus()).postMessage({ type: "unswitch.open", path });
  } catch {
    // Some browsers don't let a window come to the front. A new one does.
  }
  return self.clients.openWindow(new URL(base + path, self.location.origin).href);
}

self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil(openPage(event.notification.data ?? {}));
});
