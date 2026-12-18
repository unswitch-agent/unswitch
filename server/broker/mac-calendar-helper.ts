import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { envName } from "../../shared/brand.ts";
import { APP_ROOT } from "../files/paths.ts";
import { detectProcessSandboxEngine, spawnWrapped, wrapCalendarCommand } from "../security/process-sandbox.ts";
import { PINNED_APPLE_TEAM_ID } from "../security/release-signing.ts";
import { fileSha256, trustedBinaryFile, verifyDigestFile, verifySealedMacAppBinary, verifyStandaloneMacBinary } from "../security/sealed-binary.ts";
import { authorizeProviderSend } from "./provider-authority.ts";
import { BROKER_ROLE_ENV } from "./protocol.ts";

const codesignId = "com.unswitch.calendar";
const failed = () => ({ error: "failed" });
let pinned: { binary: string; digest: string } | undefined;

// A CLI install can still be started by a thin launcher from before the helper
// shipped. Only use the standalone seal if that launcher points at this release.
function thinLauncher(bundle: string): boolean {
  const resources = path.join(bundle, "Contents/Resources");
  const marker = path.join(resources, "install-root.txt");
  if (fs.existsSync(path.join(resources, "runtime/unswitch-calendar")) ||
      fs.existsSync(path.join(resources, "calendar.sha256")) || !trustedBinaryFile(marker) ||
      fs.lstatSync(marker).size > 8192) return false;
  const root = fs.readFileSync(marker, "utf8").split("\n")[0]?.trim();
  return Boolean(root && path.isAbsolute(root) && fs.realpathSync(path.join(root, "current")) === APP_ROOT);
}

/** Prefer the enclosing app even if its launch environment is missing. A broken
 * bundle must never fall back to an unsealed executable in a source checkout. */
function calendarHelper() {
  if (process.platform !== "darwin" || process.env[BROKER_ROLE_ENV] === "runtime" || Number.parseInt(os.release(), 10) < 23 ||
      detectProcessSandboxEngine() !== "macos-seatbelt") return;
  const enclosing = APP_ROOT.match(/^(.+\.app)\/Contents\/Resources\/app$/)?.[1];
  const app = enclosing || process.env[envName("APP_PATH")];
  if (!app && PINNED_APPLE_TEAM_ID !== null) return;
  let bundle = app ? fs.realpathSync(app) : null;
  if (bundle && !enclosing && PINNED_APPLE_TEAM_ID === null && thinLauncher(bundle)) bundle = null;
  const root = bundle ? path.join(bundle, "Contents/Resources") : path.join(APP_ROOT, "server/calendar/build");
  const binary = path.join(root, bundle ? "runtime/unswitch-calendar" : "unswitch-calendar");
  const digestFile = path.join(root, "calendar.sha256");
  if (fs.realpathSync(binary) !== binary || fs.realpathSync(digestFile) !== digestFile ||
      fs.lstatSync(binary).size > 8 * 1024 * 1024 || fs.lstatSync(digestFile).size > 128 ||
      !verifyDigestFile(binary, digestFile)) return;
  fs.accessSync(binary, fs.constants.X_OK);
  const digest = fileSha256(binary);
  if (pinned && (pinned.binary !== binary || pinned.digest !== digest)) return;
  if (!bundle && !pinned && !verifyStandaloneMacBinary(binary, digestFile, codesignId)) return;
  pinned ??= { binary, digest };
  return { binary, digestFile, bundle, digest };
}

/** Check installation without starting EventKit or asking for any permissions. */
export function macCalendarAvailable(): boolean {
  try { return Boolean(calendarHelper()); } catch { return false; }
}

/** Only the broker can start this fixed command. Neither calendar data nor
 * credentials travel in argv, the environment, logs or error messages. */
export async function runMacCalendar(input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  try {
    const request = JSON.stringify(input);
    if (signal?.aborted || Buffer.byteLength(request) > 64 * 1024) return failed();
    const helper = calendarHelper();
    if (!helper) return failed();
    const { binary, digestFile, bundle, digest } = helper;
    if (bundle && !await verifySealedMacAppBinary({ binaryReal: binary, bundleReal: bundle, digestFile, codesignId })) {
      return failed();
    }
    const wrapped = wrapCalendarCommand(binary);
    // Signature verification can take seconds. Recheck consent and enrollment after it.
    await authorizeProviderSend();
    if (signal?.aborted || fs.realpathSync(binary) !== binary || fileSha256(binary) !== digest) return failed();
    const child = spawnWrapped(wrapped, { cwd: "/", stdio: ["pipe", "pipe", "ignore"] });
    return await new Promise<unknown>((resolve) => {
      let size = 0;
      const chunks: Buffer[] = [];
      const stop = () => {
        child.kill("SIGKILL");
        resolve(failed());
      };
      const timer = setTimeout(stop, 120_000);
      signal?.addEventListener("abort", stop, { once: true });
      child.once("error", stop);
      child.once("close", code => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        if (code !== 0 || signal?.aborted) return resolve(failed());
        try {
          resolve(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
        } catch {
          resolve(failed());
        }
      });
      child.stdout?.on("error", stop);
      child.stdout?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024 * 1024) return stop();
        chunks.push(chunk);
      });
      child.stdin?.on("error", stop);
      child.stdin?.end(request);
    });
  } catch {
    return failed();
  }
}
