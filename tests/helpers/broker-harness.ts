// Reusable in-process Vault Broker harness for unit and integration tests.
// Wires a real BrokerServer to the runtime BrokerClient over crossed in-memory Duplex streams
// (zero OS sockets or ports), so tests exercise the exact production broker IPC boundary.

import { Duplex, PassThrough } from "node:stream";
import { _setBrokerClientForTest, BrokerClient } from "../../server/broker/client.ts";
import { BrokerServer, type BrokerServerOptions } from "../../server/broker/service.ts";
import { _setProviderPolicyForTest } from "../../server/egress/dispatch.ts";
import { EncryptedVaultStore } from "../../server/store/credentials.ts";

export interface TestBrokerHarness {
  broker: BrokerServer;
  client: BrokerClient;
  vault: EncryptedVaultStore;
  /** Swaps the mock fetch used by Garmin, Oura, and ElevenLabs proxies inside the broker. */
  setProviderFetch: (fn: typeof fetch | null) => void;
  close: () => void;
}

export type TestBrokerOptions = Omit<BrokerServerOptions, "providerFetch"> & {
  /** Pass `null` to opt out of the mock fetch and exercise the broker's real `isolatedFetch` (F290). */
  providerFetch?: typeof fetch | null;
  /** Desktop helper fixtures can stand in for the native hardware Escape listener. */
  simulateDesktopEscape?: boolean;
  interactivePermissions?: boolean;
};

export function startTestBroker(opts: TestBrokerOptions = {}): TestBrokerHarness {
  let activeFetch: typeof fetch | null = opts.providerFetch ?? null;
  const delegatingFetch: typeof fetch = (input, init) => {
    if (!activeFetch) {
      return Promise.reject(new Error("Unexpected network fetch in test broker without a configured providerFetch mock."));
    }
    return activeFetch(input, init);
  };

  const vault = opts.vault ?? new EncryptedVaultStore(opts.dataDir);
  const { providerFetch: requestedFetch, simulateDesktopEscape, interactivePermissions, ...rest } = opts;
  const broker = new BrokerServer({
    ...rest,
    vault,
    allowUnsignedMcpForTest: opts.allowUnsignedMcpForTest ?? true,
    reviewPermissionForTest: interactivePermissions ? undefined : opts.reviewPermissionForTest ?? (async p => p.onceOnly ? "once" : "always"),
    confirmHostPermission: opts.confirmHostPermission ?? (async () => undefined),
    ...(requestedFetch === null ? {} : { providerFetch: delegatingFetch }),
  });

  if (simulateDesktopEscape) broker.desktopEscapeReady = () => true;

  const c2s = new PassThrough();
  const s2c = new PassThrough();
  const makeChannel = (rx: PassThrough, tx: PassThrough): Duplex => {
    const ch = new Duplex({
      read() {},
      write(chunk, enc, cb) {
        tx.write(chunk, enc, cb);
      },
      final(cb) {
        tx.end(cb);
      },
    });
    rx.on("data", (chunk) => ch.push(chunk));
    rx.on("end", () => ch.push(null));
    return ch;
  };
  const clientChannel = makeChannel(s2c, c2s);
  const serverChannel = makeChannel(c2s, s2c);

  broker.attach(serverChannel);
  const client = new BrokerClient(clientChannel);
  const previousClient = _setBrokerClientForTest(client);
  const previousPolicy = _setProviderPolicyForTest((url, method) => {
    if (!broker.isWebPolicyReady() && !vault.locked) return;
    broker.authorizeProvider(url, method);
  });

  return {
    broker,
    client,
    vault,
    setProviderFetch: (fn) => {
      activeFetch = fn;
    },
    close: () => {
      _setProviderPolicyForTest(previousPolicy);
      _setBrokerClientForTest(previousClient);
      client.close();
      void broker.stop();
    },
  };
}
