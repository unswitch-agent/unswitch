import path from "node:path";
import type { Exposure } from "../../shared/disclosure.ts";
import { spawnWrapped, wrapDisclosureReviewerCommand } from "../security/process-sandbox.ts";

export async function classify(binary: string, weights: string, input: string, signal: AbortSignal): Promise<Exposure> {
  if (Buffer.byteLength(input) > 8192 || signal.aborted) return "uncertain";
  const child = spawnWrapped(wrapDisclosureReviewerCommand(binary, weights), { cwd: path.parse(binary).root, stdio: ["pipe", "pipe", "ignore"] });
  return new Promise(resolve => {
    let output = "";
    const cancel = () => { child.kill("SIGKILL"); };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    child.stdin!.on("error", cancel);
    child.stdout!.on("data", (bytes: Buffer) => {
      if (bytes.length + output.length > 16) { output = "invalid"; cancel(); }
      else output += bytes.toString("utf8");
    });
    let settled = false;
    const finish = (risk: Exposure) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", cancel);
      resolve(risk);
    };
    child.once("error", () => finish("uncertain"));
    child.once("close", code => {
      const risk = output.trim();
      finish(!signal.aborted && code === 0 && (risk === "low" || risk === "medium" || risk === "high") ? risk : "uncertain");
    });
    child.stdin!.end(input);
  });
}
