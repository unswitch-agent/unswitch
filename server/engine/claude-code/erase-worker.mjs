// Broker-only, offline worker. Its only writable mount is this installation's private CLI config.
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEEP_ON_SOFT_RESET = new Set([".credentials.json", ".claude.json"]);
const { config, sessionId, credentials } = JSON.parse(process.argv[2]);
const remove = (path) => rmSync(path, { recursive: true, force: true });
if (credentials) {
  for (const name of readdirSync(config)) remove(join(config, name));
} else {
  const projects = join(config, "projects");
  if (sessionId === undefined) {
    // Full reset with "keep keys": erase projects, history, caches, and temp state while retaining CLI auth files.
    for (const name of readdirSync(config)) {
      if (!KEEP_ON_SOFT_RESET.has(name)) remove(join(config, name));
    }
  } else if (typeof sessionId === "string" && UUID_RE.test(sessionId) && lstatSync(projects, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of readdirSync(projects, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const project = join(projects, entry.name);
      remove(join(project, sessionId + ".jsonl"));
      remove(join(project, sessionId));
    }
  }
}
