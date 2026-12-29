// Loaded only in the disposable document worker. All training data and WASM ship with the app.
// The Tesseract filesystem is in WASM memory. Never load a user-supplied language or config.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { gunzipSync } from "node:zlib";

const require = createRequire(import.meta.url);
// The smallest module that uses SIMD. Only very old processors refuse it. Without
// SIMD a detailed photo takes more than twice as long, enough to run out of time.
const simdModule = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11);
let core;

// Tesseract scores the words it detected on a 0–100 scale. A single garbled
// number can matter even on a clear page. Missing words have no score at all.
function uncertainText(api) {
  if (api.MeanTextConf() < 80) return true;
  const words = api.GetIterator();
  try {
    do {
      if (words.Confidence(core.RIL_WORD) < 50) return true;
    } while (words.Next(core.RIL_WORD));
    return false;
  } finally { core.destroy(words); }
}

export async function recognize(bytes) {
  if (!core) {
    const { default: makeCore } = WebAssembly.validate(simdModule)
      ? await import("tesseract.js-core/tesseract-core-simd-lstm.js")
      : await import("tesseract.js-core/tesseract-core-lstm.js");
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
    return {
      text: text ? "[Offline OCR — verify numbers and names]\n" + text : "",
      uncertain: !text || uncertainText(api),
    };
  } finally {
    api.End();
    core.destroy(api);
    core.FS.unlink("/input");
  }
}

async function normalizedImage(bytes, size) {
  const { default: sharp } = await import("sharp");
  const image = sharp(bytes, { limitInputPixels: 16_000_000, failOn: "error" });
  const metadata = await image.metadata();
  if (!["jpeg", "png"].includes(metadata.format) || metadata.pages > 1) throw new Error("Expected one JPEG or PNG.");
  return image.rotate().resize({ width: size, height: size, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "white" });
}

export async function imageText(bytes) {
  const image = await normalizedImage(bytes, 2400);
  const png = await image.png().toBuffer();
  try {
    return await recognize(png);
  } catch {
    // Only a successfully decoded image can be eligible for a visual retry.
    return { text: "", uncertain: true };
  }
}

// Sharp strips metadata by default. Always re-encode, even for a small JPEG.
export async function ocrJpeg(bytes) {
  const image = await normalizedImage(bytes, 2000);
  const jpeg = await image.jpeg({ quality: 90 }).toBuffer();
  if (!jpeg.length || jpeg.length > 4 * 1024 * 1024) throw new Error("Invalid OCR image size.");
  return jpeg;
}

export async function renderScannedPage(doc, page) {
  const size = page.getViewport({ scale: 1 });
  const scale = Math.min(2, 2000 / Math.max(size.width, size.height));
  const viewport = page.getViewport({ scale });
  if (!(viewport.width >= 1 && viewport.height >= 1 && viewport.width * viewport.height <= 4_000_000)) {
    throw new Error("Invalid PDF page dimensions.");
  }
  const target = doc.canvasFactory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
  try {
    await page.render({ canvasContext: target.context, viewport, annotationMode: 0 }).promise;
    return target.canvas.toBuffer("image/png");
  } finally { doc.canvasFactory.destroy(target); }
}
