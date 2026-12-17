import type { GeminiLiveSocket } from "../../server/broker/gemini-live.ts";

export class MockLiveSocket implements GeminiLiveSocket {
  readyState = 0; // CONNECTING
  readonly sent: string[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  private listeners = new Map<string, Set<(arg: unknown) => void>>();

  constructor(readonly url: string) {}

  addEventListener(type: "open" | "message" | "close" | "error", listener: (arg: never) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener as (arg: unknown) => void);
  }

  removeEventListener(type: "open" | "message" | "close" | "error", listener: (arg: never) => void): void {
    this.listeners.get(type)?.delete(listener as (arg: unknown) => void);
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("Socket not open");
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    this.closeCalls.push({ code, reason });
    this.fire("close", { code: code ?? 1000, reason: reason ?? "" });
  }

  open(): void {
    this.readyState = 1;
    this.fire("open", undefined);
  }

  serverSend(payload: Record<string, unknown>): void {
    this.fire("message", { data: JSON.stringify(payload) });
  }

  emitError(message: string): void {
    this.fire("error", { message });
  }

  private fire(type: string, payload: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(payload);
    }
  }
}
