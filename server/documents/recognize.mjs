// Loaded only in the disposable document worker. All training data and WASM ship with the app.
// The Tesseract filesystem is in WASM memory. Never load a user-supplied language or config.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { gunzipSync } from "node:zlib";
import makeCore from "tesseract.js-core/tesseract-core-lstm.js";

const require = createRequire(import.meta.url);
let core;
export async function recognize(bytes) {
  if (!core) {
    core = await makeCore({ TesseractProgress: () => {} });
    const training = {
      eng: require.resolve("@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz"),
      por: require.resolve("@tesseract.js-data/por/4.0.0_best_int/por.traineddata.gz"),
    };
    for (const [language, path] of Object.entries(training)) {
      core.FS.writeFile("/" + language + ".traineddata", gunzipSync(readFileSync(path)));
    }
  }
  const api = new core.TessBaseAPI();
  core.FS.writeFile("/input", bytes);
  try {
    if (api.Init("/", "eng+por", 1) !== 0 || api.SetImageFile(1, 0) !== 0) throw new Error("OCR could not read the image.");
    api.SetPageSegMode(6);
    const text = api.GetUTF8Text().trim();
    return text ? "[Offline OCR — verify numbers and names]\n" + text : "";
  } finally {
    api.End();
    core.destroy(api);
    core.FS.unlink("/input");
  }
}

export async function imageText(bytes) {
  const { default: sharp } = await import("sharp");
  const image = sharp(bytes, { limitInputPixels: 16_000_000, failOn: "error" });
  const metadata = await image.metadata();
  if (!["jpeg", "png"].includes(metadata.format) || metadata.pages > 1) throw new Error("Expected one JPEG or PNG.");
  return recognize(await image.rotate().resize({ width: 2400, height: 2400, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "white" }).png().toBuffer());
}

export async function scannedPage(doc, page) {
  const size = page.getViewport({ scale: 1 });
  const scale = Math.min(2, 2000 / Math.max(size.width, size.height));
  const viewport = page.getViewport({ scale });
  if (!(viewport.width >= 1 && viewport.height >= 1 && viewport.width * viewport.height <= 4_000_000)) return "";
  const target = doc.canvasFactory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
  try {
    await page.render({ canvasContext: target.context, viewport, annotationMode: 0 }).promise;
    return await recognize(target.canvas.toBuffer("image/png"));
  } finally { doc.canvasFactory.destroy(target); }
}
