import { timingSafeEqual } from "node:crypto";

/** Compare encoded bytes, including malformed non-ASCII input, without leaking a prefix. */
export function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
