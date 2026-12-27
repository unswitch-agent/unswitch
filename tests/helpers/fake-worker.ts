import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { _setBrokerClientForTest, type BrokerClient } from "../../server/broker/client.ts";
import { attachJsonLineReader } from "../../server/workers/framing.mjs";
import { decodeWorkerFrame, encodeWorkerFrame } from "../../server/workers/worker-frame.mjs";
import { isRecord } from "../../shared/record.ts";

export type WorkerCall = { op: string; args: Record<string, unknown> };

/** Stands in for the model workers. Like a real one, each answers its calls in turn. Returns a function that undoes it. */
export function fakeWorkers(answer: (call: WorkerCall) => unknown, started: (count: number) => unknown = () => undefined): () => void {
  let count = 0;
  const running = new Set<EventEmitter & { kill(): boolean }>();
  const previous = _setBrokerClientForTest({
    async spawnSandboxed() {
      await started(++count);
      const stdin = new PassThrough(), stdout = new PassThrough();
      const worker = Object.assign(new EventEmitter(), {
        stdin, stdout, stderr: new PassThrough(),
        kill() {
          if (running.delete(worker)) setImmediate(() => worker.emit("exit", null, "SIGKILL"));
          return true;
        },
      });
      running.add(worker);
      let turn = Promise.resolve();
      attachJsonLineReader(stdin, (line: string) => {
        const frame: unknown = decodeWorkerFrame(line), { id, op, args } = isRecord(frame) ? frame : {};
        if (typeof id !== "number" || typeof op !== "string" || !isRecord(args)) return;
        turn = turn.then(async () => {
          const result = op === "prepare" ? null : await answer({ op, args });
          if (running.has(worker)) stdout.write(encodeWorkerFrame({ id, ok: true, result }));
        });
      });
      return worker;
    },
  } as unknown as BrokerClient);
  return () => {
    for (const worker of running) worker.kill();
    _setBrokerClientForTest(previous);
  };
}
