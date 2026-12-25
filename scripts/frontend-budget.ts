import { gzipSync } from "node:zlib";

type Output = { type: "asset" } | {
  type: "chunk"; isEntry: boolean; code: string; imports: readonly string[]; moduleIds: readonly string[];
  modules?: Readonly<Record<string, { code: string | null }>>;
};

// Check the actual bundled modules so a barrel export or a new static import
// cannot silently pull the slide renderer back into startup under another name.
const deferredSlides = /(?:^|\/)(?:src\/features\/chat\/PresentationPreview\.tsx|shared\/presentation\/slides-[^/]+\.mjs)(?:\?|$)/;

// Compress each script separately as served. Include every static dependency
// once, even if a future build moves code out of the entry into shared chunks.
export function initialJavaScriptGzip(bundle: Record<string, Output>): number {
  return initialChunks(bundle).reduce((sum, chunk) => sum + gzipSync(chunk.code).byteLength, 0);
}

/** Texts that startup code uses although they load after it, so they would show as nothing on a slow connection. */
export function earlyTexts(bundle: Record<string, Output>, later: readonly string[]): string[] {
  const code = initialChunks(bundle).flatMap(chunk => Object.entries(chunk.modules ?? {}))
    .filter(([id]) => !/\/src\/locales\//.test(id.replaceAll("\\", "/"))).map(([, item]) => item.code ?? "").join("\n");
  const named = new Set([...code.matchAll(/["'`]([\w-]+(?:\.[\w-]+)+)["'`]/g)].map(match => match[1]));
  const built = [...new Set([...code.matchAll(/`([\w-]+\.[\w.-]*)\$\{/g)].map(match => match[1]))];
  return later.filter(key => named.has(key) || built.some(start => key.startsWith(start)));
}

function initialChunks(bundle: Record<string, Output>) {
  const entries = Object.keys(bundle).filter(name => {
    const item = bundle[name];
    return item.type === "chunk" && item.isEntry;
  });
  if (!entries.length) throw new Error("No initial JavaScript entry found");

  const seen = new Map<string, Extract<Output, { type: "chunk" }>>();
  const visit = (name: string) => {
    if (seen.has(name)) return;
    const chunk = bundle[name];
    if (chunk?.type !== "chunk") throw new Error(`Missing initial JavaScript chunk ${name}`);
    const slide = chunk.moduleIds.find(id => deferredSlides.test(id.replaceAll("\\", "/")));
    if (slide) throw new Error(`Presentation previews must load on demand. Found ${slide} in initial chunk ${name}`);
    seen.set(name, chunk);
    chunk.imports.forEach(visit);
  };
  entries.forEach(visit);
  return [...seen.values()];
}
