import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { signalRequest } from "../connectors/signal-operations.ts";
import { createAsyncQueue } from "../core/async-lock.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import { present } from "../store/profile-files.ts";
import { brokerDirectory, safeRmTree } from "../store/private.ts";
import { SIGNAL_VAULT_KEY as KEY, VAULT_DIR_NAME } from "../store/vault-paths.ts";
import { authorizeProviderSend, providerAuthority } from "./provider-authority.ts";
import { requireChildVolume } from "./child-volumes.ts";
import { projectSignal } from "./signal-cli.ts";
import { ensureSignalCli, signalInstalled, signalSupported } from "./signal-install.ts";
import { SignalProcess } from "./signal-process.ts";

interface Enrollment { enrollment: string; id: string; label: string }
const failed = () => new Error("The Signal device is unavailable.");

/** Separate device data from both the verified program and any independently installed signal-cli. */
export class SignalDevice {
  private client?: SignalProcess;
  private lifetime = new AbortController();
  private queue = createAsyncQueue();
  private readonly device: string;

  constructor(private dataDir: string, private vault: EncryptedVaultStore) {
    this.device = join(dataDir, VAULT_DIR_NAME, "signal-mount", "device");
  }

  private saved() {
    if (this.vault.locked) throw failed();
    const account = this.vault.readBlob<Enrollment>(KEY);
    if (!account || typeof account.enrollment !== "string" || !account.enrollment ||
        typeof account.id !== "string" || !/^[a-f0-9]{64}$/.test(account.id)) return;
    return account;
  }

  status() {
    if (this.vault.locked) return { locked: true };
    const saved = this.saved();
    let device: boolean;
    try {
      device = requireChildVolume(this.dataDir, "signal", false) && present(this.device);
    } catch { return { locked: true }; }
    // A missing or unavailable volume must not look like a revoked enrollment
    // to the plugin's automatic orphan cleanup on startup.
    if (saved && !device) return { locked: true };
    return { supported: signalSupported(), installed: signalInstalled(this.dataDir), running: this.client?.alive === true,
      enrollment: device ? saved?.enrollment : undefined, accountId: saved?.id, orphan: device !== !!saved };
  }

  private async open(signal: AbortSignal, progress: (n: number) => void) {
    await this.client?.close();
    this.client = undefined;
    const cli = await ensureSignalCli(this.dataDir, signal, progress);
    signal.throwIfAborted();
    if (this.vault.locked) throw failed();
    const client = this.client = SignalProcess.launch(cli, brokerDirectory(this.device));
    await client.verify(signal);
    return client;
  }

  link(emit: (event: unknown) => void, abort: AbortSignal) {
    const signal = AbortSignal.any([abort, this.lifetime.signal]);
    return this.queue(async () => {
      if (signal.aborted || this.saved()) throw failed();
      requireChildVolume(this.dataDir, "signal");
      if (present(this.device)) throw failed();
      const check = this.vault.bindBlobEnrollment(KEY);
      try {
        const client = await this.open(signal, percent => emit({ phase: "installing", percent }));
        const { id, label } = await client.link(signal, uri => emit({ phase: "pairing", uri }));
        signal.throwIfAborted();
        check();
        const account = { id, label, enrollment: randomUUID() };
        this.vault.writeBlob(KEY, account);
        return account;
      } catch {
        await this.client?.close();
        this.client = undefined;
        safeRmTree(this.device);
        throw failed();
      }
    });
  }

  private check(enrollment: unknown, id: unknown) {
    if (!requireChildVolume(this.dataDir, "signal", false)) throw failed();
    const saved = this.saved();
    if (!saved || saved.enrollment !== enrollment || saved.id !== id || !present(this.device)) throw failed();
  }

  private online(enrollment: unknown, id: unknown, abort: AbortSignal) {
    const signal = AbortSignal.any([abort, this.lifetime.signal]);
    return this.queue(async () => {
      signal.throwIfAborted();
      this.check(enrollment, id);
      const running = this.client?.alive ? this.client : undefined;
      if (!running && !signalInstalled(this.dataDir)) throw failed();
      try {
        const client = running ?? await this.open(signal, () => undefined);
        const account = await client.account(signal);
        if (account.id !== id) throw failed();
        this.check(enrollment, id);
        return { client, account };
      } catch {
        // Cancelling a read should not discard an already running device's buffer.
        if (running && abort.aborted) throw failed();
        await this.client?.close();
        this.client = undefined;
        throw failed();
      }
    });
  }

  async resume(enrollment: unknown, id: unknown, abort: AbortSignal) {
    await this.online(enrollment, id, abort);
    return true;
  }

  async read(params: Record<string, unknown>, abort: AbortSignal) {
    if (!providerAuthority()) throw failed();
    const request = signalRequest(params.name, params.args);
    await authorizeProviderSend();
    const { enrollment, accountId } = params;
    const { client, account } = await this.online(enrollment, accountId, abort);
    const result = projectSignal(client.recent(account.identifier), account, request);
    await authorizeProviderSend();
    this.check(enrollment, accountId);
    if (!client.alive || abort.aborted) throw failed();
    return result;
  }

  close() {
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.client?.stop();
    return this.queue(async () => {
      await this.client?.close();
      this.client = undefined;
    });
  }

  disconnect() {
    const stopped = this.close();
    return this.queue(async () => {
      await stopped;
      const available = requireChildVolume(this.dataDir, "signal", false);
      try { this.vault.eraseBlobs([KEY]); }
      finally { if (available) safeRmTree(this.device); }
      if (available && present(this.device)) throw failed();
      return true;
    });
  }
}
