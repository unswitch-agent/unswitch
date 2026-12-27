// Uses the JavaScript that `npm run build` made from the server's TypeScript, so that a start doesn't
// compile hundreds of files. Plain JavaScript, because it runs before any TypeScript loader exists.
//
// The compiled files are in the app's own dist folder, which sandboxed processes can read and not change.
// A cache in the temp folder is not an option, see boot.mjs. Each source is compared with the hash of what
// was compiled. After an edit or a pull without a new build nothing here is used, and tsx compiles as before.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

export const COMPILED_FOLDER = "server";
export const MANIFEST = "manifest.json";
export const SOURCE_FOLDERS = ["server", "shared", "plugins", "skills"];

const appRoot = new URL("../", import.meta.url);

/** Returns false when the server has to be compiled at the start instead. */
export function loadCompiledServer(root = appRoot) {
  const folder = new URL(`dist/${COMPILED_FOLDER}/`, root);
  const compiled = new Map();
  try {
    const manifest = JSON.parse(readFileSync(new URL(MANIFEST, folder), "utf8"));
    for (const [file, hash] of Object.entries(manifest)) {
      const source = new URL(file, root);
      if (createHash("sha256").update(readFileSync(source)).digest("hex") !== hash) return false;
      compiled.set(source.href, new URL(`${file}.js`, folder));
    }
  } catch {
    return false; // Not built yet, or a source file is gone.
  }
  if (!compiled.size) return false;

  // Stack traces name the TypeScript lines, as they do with tsx.
  process.setSourceMapsEnabled(true);
  registerHooks({
    load(url, context, next) {
      const file = compiled.get(url.split("?", 1)[0] ?? url);
      return file ? { format: "module", source: readFileSync(fileURLToPath(file)), shortCircuit: true } : next(url, context);
    },
  });
  return true;
}
