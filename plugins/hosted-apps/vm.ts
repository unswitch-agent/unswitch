// Runs app code, each app in an offline Linux VM of its own. Nothing of an app runs on the computer itself.
// It is the VM that local MCP servers run in, so the vault process starts it with the same limits: no network, no folders.
import { readFileSync } from "node:fs";
import { type BrokerChildHandle, getBrokerClient } from "../../server/broker/client.ts";
import { isRecord } from "../../shared/record.ts";
import type { AppInput } from "./types.ts";
import { attachJsonLineReader, encodeJsonLine } from "../../server/workers/framing.mjs";

const MAX_RUNNING = 2;
const IDLE_MS = 3 * 60_000;
const START_MS = 180_000;
const ANSWER_MS = 10_000;
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;

const HARNESS = readFileSync(new URL("./guest.mjs", import.meta.url), "utf8");

/** One step of an app: a press, or what Unswitch read for it. With neither, the app only draws its page again, or says what it wants read. */
export interface AppStep { action?: string; input?: AppInput; results?: Record<string, unknown>; failed?: string[]; only?: "reads" }
export interface AppRequest extends AppStep { code: string; data?: unknown; zone: string; language: string }
export interface AppAnswer { reads: unknown; data: unknown; screen: unknown; tile: unknown; actions: string[]; log: string[] }

/** Something the app itself did wrong. Its message may have the app's own words in it. */
export class AppFault extends Error {
  constructor(message: string, readonly log: string[] = []) { super(message); }
}
/** The VM can't be used on this computer, or not now. The app is not to blame. */
export class AppsUnavailable extends Error {}

interface Machine {
  child: BrokerChildHandle;
  waiting: Map<number, (reply: Record<string, unknown> | undefined) => void>;
  busy: number;
  idle?: NodeJS.Timeout;
}

// In the order of their last use. A promise, so that two presses at once start one VM.
const machines = new Map<string, Promise<Machine>>();
const ready = new Map<string, Machine>();
let sequence = 0;

function stop(id: string, machine: Machine) {
  clearTimeout(machine.idle);
  if (ready.get(id) === machine) { ready.delete(id); machines.delete(id); }
  machine.child.kill("SIGKILL");
  for (const done of machine.waiting.values()) done(undefined);
  machine.waiting.clear();
}

export function stopApp(id: string) {
  const machine = ready.get(id);
  if (machine) stop(id, machine);
}
export const stopAllApps = () => { for (const id of ready.keys()) stopApp(id); };

async function start(id: string): Promise<Machine> {
  const child = await getBrokerClient().spawnSandboxed({
    kind: "stdio-mcp", command: "/usr/bin/node", args: ["--max-old-space-size=256", "--input-type=module", "-e", HARNESS],
  }, AbortSignal.timeout(START_MS)).catch((error: unknown) => {
    throw new AppsUnavailable("Apps run in a small Linux VM, and it could not be started on this computer.", { cause: error });
  });
  const machine: Machine = { child, waiting: new Map(), busy: 0 };
  child.on("error", () => stop(id, machine));
  child.on("close", () => stop(id, machine));
  child.stderr.resume();
  attachJsonLineReader(child.stdout, line => {
    let reply: unknown;
    try { reply = JSON.parse(line); } catch { return stop(id, machine); }
    if (!isRecord(reply) || typeof reply.id !== "number") return stop(id, machine);
    machine.waiting.get(reply.id)?.(reply);
    machine.waiting.delete(reply.id);
  }, { maxFrameBytes: MAX_ANSWER_BYTES, onOverflow: () => stop(id, machine) });
  ready.set(id, machine);
  return machine;
}

async function machineFor(id: string): Promise<Machine> {
  const running = machines.get(id);
  if (running) { machines.delete(id); machines.set(id, running); return running; }
  // The one that was used longest ago makes room. Its data is not in there, so nothing is lost.
  for (const other of machines.keys()) {
    if (machines.size < MAX_RUNNING) break;
    if (ready.get(other)?.busy === 0) stopApp(other);
  }
  if (machines.size >= MAX_RUNNING) throw new AppsUnavailable("Two other apps are busy. Try again in a moment.");
  const starting = start(id);
  machines.set(id, starting);
  starting.catch(() => machines.delete(id));
  return starting;
}

/** One question to an app. A VM that doesn't answer in time is ended, whatever its code is doing. */
export async function runApp(id: string, request: AppRequest, { within = ANSWER_MS } = {}): Promise<AppAnswer> {
  const machine = await machineFor(id);
  clearTimeout(machine.idle);
  machine.busy++;
  const number = ++sequence;
  let late: NodeJS.Timeout | undefined, tooLate = false;
  try {
    const reply = await new Promise<Record<string, unknown> | undefined>(resolve => {
      machine.waiting.set(number, resolve);
      late = setTimeout(() => { tooLate = true; stop(id, machine); }, within);
      machine.child.stdin.write(encodeJsonLine({ id: number, now: Date.now(), ...request }));
    });
    if (!reply) throw new AppFault(tooLate ? `The app did not answer within ${Math.round(within / 1_000)} seconds and was stopped.` : "The app stopped unexpectedly. It may have used too much memory or answered with too much.");
    const log = Array.isArray(reply.log) ? reply.log.filter(line => typeof line === "string").slice(0, 50) : [];
    if (reply.ok !== true) throw new AppFault(typeof reply.error === "string" ? reply.error.slice(0, 1_000) : "The app failed.", log);
    return { reads: reply.reads, data: reply.data, screen: reply.screen, tile: reply.tile, log, actions: Array.isArray(reply.actions) ? reply.actions.filter(name => typeof name === "string") : [] };
  } finally {
    clearTimeout(late);
    machine.busy--;
    if (ready.get(id) === machine && !machine.busy) {
      machine.idle = setTimeout(() => stop(id, machine), IDLE_MS);
      machine.idle.unref();
    }
  }
}
