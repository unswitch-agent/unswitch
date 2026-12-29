// Applies the saved look before the first paint, to avoid a flash. Kept in its own file so the
// page needs no inline script, which lets the content security policy forbid them all.
try {
  var meta = document.querySelector('meta[name="brand-storage-prefix"]');
  var prefix = (meta && meta.getAttribute("content")) || "unswitch.";
  var t = localStorage.getItem(prefix + "theme") || "system";
  var dark = t === "dark" || (t === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.documentElement.dataset.color = localStorage.getItem(prefix + "color") || "blue";
  document.documentElement.dataset.text = localStorage.getItem(prefix + "text") || "default";
  document.documentElement.dataset.ground = localStorage.getItem(prefix + "ground") || "deep";
} catch {
  // Without browser storage, the page starts with its default look.
}
