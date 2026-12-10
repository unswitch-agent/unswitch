// Leaf runtime-broker presence flag shared without pulling `server/broker/client.ts` into broker-only modules.
let brokerClientActive = false;

export function isBrokerActive(): boolean {
  return brokerClientActive;
}

export function setBrokerActive(active: boolean): void {
  brokerClientActive = active;
}
