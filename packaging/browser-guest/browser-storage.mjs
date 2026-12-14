// Only the broker and this disposable driver see storage values. A page can
// only use its own first-party Web Storage, including during a redirect.
const LIMIT = 1024 * 1024;
const MAX_ENTRIES = 4096;

// Runs in a separate Chromium world before the site's first script. Never
// invoke page-defined storage methods or seed a subframe / opaque document.
function seed({ origin, local, session }) {
  if (window !== window.top || location.protocol !== "https:" || location.origin !== origin || window.origin !== origin) return;
  for (const [area, entries] of [[localStorage, local], [sessionStorage, session]]) {
    for (const [key, value] of entries) Storage.prototype.setItem.call(area, key, value);
  }
}

export async function browserStorage(page, cdp) {
  const scripts = new Map();
  const changed = new Map();
  let currentOrigin;
  let bytes = 0;
  let overflow = false;

  // One seed per origin per VM, including origins approved after launch.
  // Another navigation after sign-out must never reapply the old login.
  cdp.on("Page.frameNavigated", ({ frame }) => {
    if (frame.parentId) return;
    currentOrigin = frame.securityOrigin;
    const identifier = scripts.get(currentOrigin);
    if (!identifier) return;
    scripts.delete(currentOrigin);
    void cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }).catch(() => {
      // Fail closed if Chromium cannot retire a one-use script.
      void page.context().close();
    });
  });

  // Observe Chromium's writes rather than evaluating code on the current
  // page at Stop. This includes logout and short-lived redirect documents
  // that have already gone away by the next periodic checkpoint.
  const update = ({ storageId, key, newValue }) => {
    const { securityOrigin: origin, storageKey, isLocalStorage } = storageId;
    if (overflow || !origin?.startsWith("https://") || storageKey !== origin + "/" || currentOrigin !== origin) return;
    let row = changed.get(origin);
    if (!row) {
      row = { local: new Map(), session: new Map() };
      changed.set(origin, row);
    }
    const area = isLocalStorage ? row.local : row.session;
    if (key === undefined) {
      for (const [name, value] of area) bytes -= name.length + value.length;
      area.clear();
    } else {
      if (area.has(key)) bytes -= key.length + area.get(key).length;
      if (newValue === undefined) area.delete(key);
      else {
        area.set(key, newValue);
        bytes += key.length + newValue.length;
      }
    }
    if (area.size > MAX_ENTRIES || bytes > LIMIT || changed.size > 272) overflow = true;
  };
  for (const name of ["domStorageItemAdded", "domStorageItemUpdated", "domStorageItemRemoved", "domStorageItemsCleared"]) {
    cdp.on("DOMStorage." + name, update);
  }
  // Chromium only runs new-document scripts for an enabled Page session.
  await cdp.send("Page.enable");
  await cdp.send("DOMStorage.enable");
  return {
    async restore(rows) {
      for (const row of rows) {
        const { identifier } = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
          worldName: "unswitch-storage",
          source: "(" + seed.toString() + ")(" + JSON.stringify(row) + ")",
        });
        scripts.set(row.origin, identifier);
      }
    },
    checkpoint() {
      if (overflow) return null;
      const rows = Array.from(changed, ([origin, areas]) => ({
        origin, local: [...areas.local], session: [...areas.session],
      }));
      return Buffer.byteLength(JSON.stringify(rows)) <= LIMIT ? rows : null;
    },
  };
}
