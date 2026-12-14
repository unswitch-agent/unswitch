import { basename } from "node:path";
import { readFileSync } from "node:fs";
import { decryptRecord, encryptRecord, isSealed } from "./sealed.ts";
import { writePrivate } from "./private.ts";

let brokerKey: Buffer | undefined;
export function setBrokerRecordKey(key: Buffer | null) {
  brokerKey?.fill(0);
  brokerKey = key ? Buffer.from(key) : undefined;
}
function requiredKey() {
  if (!brokerKey) throw new Error("Private storage is locked.");
  return brokerKey;
}
export function readBrokerRecord(file: string) {
  const bytes = readFileSync(file);
  return (isSealed() ? decryptRecord(requiredKey(), "broker", basename(file), bytes) : bytes).toString("utf8");
}
export function writeBrokerRecord(file: string, value: string) {
  writePrivate(file, isSealed() ? encryptRecord(requiredKey(), "broker", basename(file), Buffer.from(value)) : value);
}
