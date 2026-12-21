import { gzipSync } from "node:zlib";

type Output = { type: "asset" } | {
  type: "chunk"; isEntry: boolean; code: string; imports: readonly string[]; moduleIds: readonly string[];
};

// Check the actual bundled modules so a barrel export or a new static import
// cannot silently pull the slide renderer back into startup under another name.
const deferredSlides = /(?:^|\/)(?:src\/features\/chat\/PresentationPreview\.tsx|shared\/presentation\/slides-[^/]+\.mjs)(?:\?|$)/;

// Compress each script separately as served. Include every static dependency
// once, even if a future build moves code out of the entry into shared chunks.
export function initialJavaScriptGzip(bundle: Record<string, Output>): number {
  const entries = Object.keys(bundle).filter(name => {
    const item = bundle[name];
    return item.type === "chunk" && item.isEntry;
  });
  if (!entries.length) throw new Error("No initial JavaScript entry found");

  const seen = new Set<string>();
  const visit = (name: string): number => {
    if (seen.has(name)) return 0;
    seen.add(name);
    const chunk = bundle[name];
    if (chunk?.type !== "chunk") throw new Error(`Missing initial JavaScript chunk ${name}`);
    const slide = chunk.moduleIds.find(id => deferredSlides.test(id.replaceAll("\\", "/")));
    if (slide) throw new Error(`Presentation previews must load on demand. Found ${slide} in initial chunk ${name}`);
    return chunk.imports.reduce((sum, file) => sum + visit(file), gzipSync(chunk.code).byteLength);
  };
  return entries.reduce((sum, name) => sum + visit(name), 0);
}
