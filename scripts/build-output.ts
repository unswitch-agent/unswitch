// Two steps after the web app is built, both written into its folder so that every package includes them:
// compressed copies of the static files, and the server's TypeScript as JavaScript (read by server/compiled.mjs).
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { transform } from "esbuild";
import { COMPILED_FOLDER, MANIFEST, SOURCE_FOLDERS } from "../server/compiled.mjs";

const COMPRESSIBLE = /\.(?:js|css|svg|json|webmanifest|txt|wasm)$/;
const NOT_SOURCE = new Set(["build", "build-browser", "node_modules"]);

const files = (root: string, dir: string): string[] => readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? NOT_SOURCE.has(entry.name) ? [] : files(root, `${dir}/${entry.name}`) : entry.isFile() ? [`${dir}/${entry.name}`] : []);

/** Writes a .br and a .gz beside each text file that gets smaller. Returns how many files have them. */
export async function compressAssets(outDir: string): Promise<number> {
  const made = await Promise.all(files(outDir, "assets").filter(file => COMPRESSIBLE.test(file)).map(async file => {
    const path = join(outDir, file), data = readFileSync(path);
    if (data.length < 1_024) return 0;
    const [br, gz] = await Promise.all([
      promisify(brotliCompress)(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 10, [constants.BROTLI_PARAM_SIZE_HINT]: data.length } }),
      promisify(gzip)(data, { level: 9 }),
    ]);
    if (gz.length > data.length * 0.9) return 0;
    writeFileSync(`${path}.br`, br);
    writeFileSync(`${path}.gz`, gz);
    return 1;
  }));
  return made.reduce<number>((sum, one) => sum + one, 0);
}

/** Compiles each server file on its own, so paths and import.meta.url stay those of the source. */
export async function compileServer(root: string, outDir: string): Promise<number> {
  const sources = SOURCE_FOLDERS.flatMap(dir => files(root, dir)).filter(file => file.endsWith(".ts") && !file.endsWith(".d.ts")).sort();
  const manifest: Record<string, string> = {};
  await Promise.all(sources.map(async file => {
    const source = readFileSync(join(root, file));
    // Node looks for the source named here beside the module, and a compiled module has the address of its source.
    const { code } = await transform(source, { loader: "ts", format: "esm", target: "node22", sourcefile: basename(file), sourcemap: "inline", sourcesContent: false });
    const target = join(outDir, COMPILED_FOLDER, `${file}.js`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, code);
    manifest[file] = createHash("sha256").update(source).digest("hex");
  }));
  writeFileSync(join(outDir, COMPILED_FOLDER, MANIFEST), JSON.stringify(Object.fromEntries(sources.map(file => [file, manifest[file]]))));
  return sources.length;
}
