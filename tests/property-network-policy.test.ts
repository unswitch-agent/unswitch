import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
  assertPublicHostLiteral,
  assertSafePublicUrlWithPin,
  isPrivateOrReservedIp,
  type LookupEntry,
} from "../server/security/ssrf.ts";
import { evaluateWebRules } from "../server/security/web-policy-eval.ts";
import type { AppId } from "../shared/types.ts";
import type { WebRule } from "../shared/web-policy.ts";

const NUM_RUNS = 150;

const byteArb = fc.integer({ min: 0, max: 255 });
const ipv4TupleArb = fc.tuple(byteArb, byteArb, byteArb, byteArb);
const hex4 = (n: number): string => n.toString(16).padStart(4, "0");

const randomCase = (value: string, bits: readonly boolean[]): string =>
  value
    .split("")
    .map((ch, i) => (bits[i % Math.max(bits.length, 1)] ? ch.toUpperCase() : ch.toLowerCase()))
    .join("");

const ipv4String = (a: number, b: number, c: number, d: number): string => `${a}.${b}.${c}.${d}`;

const privateIpv4TupleArb: fc.Arbitrary<[number, number, number, number]> = fc.oneof(
  fc.tuple(fc.constant(0), byteArb, byteArb, byteArb), // 0.0.0.0/8
  fc.tuple(fc.constant(10), byteArb, byteArb, byteArb), // 10.0.0.0/8
  fc.tuple(fc.constant(100), fc.integer({ min: 64, max: 127 }), byteArb, byteArb), // 100.64.0.0/10
  fc.tuple(fc.constant(127), byteArb, byteArb, byteArb), // 127.0.0.0/8
  fc.tuple(fc.constant(169), fc.constant(254), byteArb, byteArb), // 169.254.0.0/16
  fc.tuple(fc.constant(172), fc.integer({ min: 16, max: 31 }), byteArb, byteArb), // 172.16.0.0/12
  fc.tuple(fc.constant(192), fc.constant(0), fc.constant(0), byteArb), // 192.0.0.0/24
  fc.tuple(fc.constant(192), fc.constant(0), fc.constant(2), byteArb), // 192.0.2.0/24
  fc.tuple(fc.constant(192), fc.constant(88), fc.constant(99), byteArb), // 192.88.99.0/24
  fc.tuple(fc.constant(192), fc.constant(168), byteArb, byteArb), // 192.168.0.0/16
  fc.tuple(fc.constant(198), fc.integer({ min: 18, max: 19 }), byteArb, byteArb), // 198.18.0.0/15
  fc.tuple(fc.constant(198), fc.constant(51), fc.constant(100), byteArb), // 198.51.100.0/24
  fc.tuple(fc.constant(203), fc.constant(0), fc.constant(113), byteArb), // 203.0.113.0/24
  fc.tuple(fc.integer({ min: 224, max: 255 }), byteArb, byteArb, byteArb), // 224.0.0.0/4+
);

const reservedIpv6Arb: fc.Arbitrary<string> = fc.oneof(
  fc.constant("::"),
  fc.constant("::1"),
  fc.constant("0:0:0:0:0:0:0:0"),
  fc.constant("0:0:0:0:0:0:0:1"),
  fc.tuple(byteArb, byteArb, byteArb, byteArb).map(([a, b, c, d]) => `::${hex4((a << 8) | b)}:${hex4((c << 8) | d)}`), // ::/96
  fc.tuple(byteArb, byteArb, byteArb, byteArb).map(([a, b, c, d]) => `::ffff:0:${hex4((a << 8) | b)}:${hex4((c << 8) | d)}`), // ::ffff:0:0:0/96
  fc.tuple(byteArb, byteArb, byteArb, byteArb).map(([a, b, c, d]) => `64:ff9b::${hex4((a << 8) | b)}:${hex4((c << 8) | d)}`), // 64:ff9b::/96
  fc.integer({ min: 0, max: 0xffff }).map((g) => `64:ff9b:1:${hex4(g)}::1`), // 64:ff9b:1::/48
  fc.integer({ min: 0, max: 0xffff }).map((g) => `100::${hex4(g)}`), // 100::/64
  fc.integer({ min: 0, max: 0x1ff }).map((g) => `2001:${hex4(g)}::1`), // 2001::/23
  fc.integer({ min: 0, max: 0xffff }).map((g) => `2001:db8:${hex4(g)}::1`), // 2001:db8::/32
  fc.integer({ min: 0, max: 0xffff }).map((g) => `2002:${hex4(g)}::1`), // 2002::/16
  fc.integer({ min: 0, max: 0x0fff }).map((g) => `3fff:${hex4(g)}::1`), // 3fff::/20
  fc.integer({ min: 0, max: 0xffff }).map((g) => `5f00:${hex4(g)}::1`), // 5f00::/16
  fc.integer({ min: 0xfc00, max: 0xfdff }).map((g) => `${hex4(g)}::1`), // fc00::/7
  fc.integer({ min: 0xfe80, max: 0xfebf }).map((g) => `${hex4(g)}::1`), // fe80::/10
  fc.integer({ min: 0xfec0, max: 0xfeff }).map((g) => `${hex4(g)}::1`), // fec0::/10
  fc.integer({ min: 0xff00, max: 0xffff }).map((g) => `${hex4(g)}::1`), // ff00::/8
);

const labelArb = fc.string({
  unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")),
  minLength: 2,
  maxLength: 10,
});

const publicHostArb = fc
  .tuple(labelArb, labelArb)
  .map(([sub, dom]) => `${sub}.${dom}.example.test`);

describe("property-based network policy invariants", () => {
  describe("SSRF IP classification and DNS pinning", () => {
    it("rejects every private, loopback, metadata, CGNAT, documentation, and multicast IPv4 range", () => {
      fc.assert(
        fc.property(privateIpv4TupleArb, ([a, b, c, d]) => {
          assert.equal(isPrivateOrReservedIp(ipv4String(a, b, c, d)), true);
        }),
        { numRuns: NUM_RUNS },
      );
    });

    it("keeps IPv4-mapped IPv6 forms equivalent to IPv4 across wrappers, hex, zones, and casing", () => {
      fc.assert(
        fc.property(
          ipv4TupleArb,
          fc.boolean(),
          fc.boolean(),
          fc.boolean(),
          fc.array(fc.boolean(), { minLength: 4, maxLength: 24 }),
          ([a, b, c, d], useDotted, bracketed, withZone, caseBits) => {
            const v4 = ipv4String(a, b, c, d);
            const expected = isPrivateOrReservedIp(v4);
            const hi = ((a << 8) | b).toString(16);
            const lo = ((c << 8) | d).toString(16);
            const mappedBody = useDotted ? `::ffff:${v4}` : `::ffff:${hi}:${lo}`;
            const zoned = withZone ? `${mappedBody}%en0` : mappedBody;
            const formatted = bracketed ? `[${zoned}]` : ` ${zoned} `;
            assert.equal(isPrivateOrReservedIp(randomCase(formatted, caseBits)), expected);
          },
        ),
        { numRuns: NUM_RUNS },
      );
    });

    it("rejects all reserved IPv6 blocks and fails closed on non-IP inputs", () => {
      fc.assert(
        fc.property(reservedIpv6Arb, fc.boolean(), (ip6, bracketed) => {
          const input = bracketed ? `[${ip6}%eth0]` : ip6;
          assert.equal(isPrivateOrReservedIp(input), true);
        }),
        { numRuns: NUM_RUNS },
      );

      fc.assert(
        fc.property(
          fc.string({ minLength: 0, maxLength: 64 }).filter((s) => !/^[\da-f:.[\]% ]+$/i.test(s)),
          (garbage) => {
            assert.equal(isPrivateOrReservedIp(garbage), true);
          },
        ),
        { numRuns: NUM_RUNS },
      );

      for (const pub of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:4700::1", "2001:4860:4860::8888"]) {
        assert.equal(isPrivateOrReservedIp(pub), false, pub);
      }
    });

    it("rejects non-http(s), credentials, and local hostnames before DNS lookup", () => {
      fc.assert(
        fc.property(
          fc.constantFrom("file:///etc/passwd", "ftp://example.test/a", "javascript:alert(1)", "http://user:pass@example.test/"),
          (badUrl) => {
            assert.throws(() => assertPublicHostLiteral(new URL(badUrl)));
          },
        ),
        { numRuns: 20 },
      );

      fc.assert(
        fc.property(
          labelArb,
          fc.constantFrom("localhost", ".localhost", ".local", ".internal"),
          (sub, suffix) => {
            const host = suffix === "localhost" ? "localhost" : `${sub}${suffix}`;
            assert.throws(() => assertPublicHostLiteral(new URL(`https://${host}/path`)));
          },
        ),
        { numRuns: NUM_RUNS },
      );
    });

    it("rejects mixed public+private DNS answers and pins the first public answer", async () => {
      await fc.assert(
        fc.asyncProperty(
          publicHostArb,
          privateIpv4TupleArb,
          fc.boolean(),
          async (host, [a, b, c, d], privateFirst) => {
            const privEntry: LookupEntry = { address: ipv4String(a, b, c, d), family: 4 };
            const pubEntry: LookupEntry = { address: "93.184.216.34", family: 4 };
            const mixed = privateFirst ? [privEntry, pubEntry] : [pubEntry, privEntry];

            await assert.rejects(() => assertSafePublicUrlWithPin(`https://${host}/data`, async () => mixed));
            await assert.rejects(() => assertSafePublicUrlWithPin(`https://${host}/data`, async () => []));
            await assert.rejects(() =>
              assertSafePublicUrlWithPin(`https://${host}/data`, async () => {
                throw new Error("ENOTFOUND");
              }),
            );

            const secondPub: LookupEntry = { address: "1.1.1.1", family: 4 };
            const pinned = await assertSafePublicUrlWithPin(`https://${host}/data`, async () => [pubEntry, secondPub]);
            assert.deepEqual(pinned.pinned, pubEntry);
            assert.equal(pinned.addresses.length, 2);
          },
        ),
        { numRuns: 50 },
      );
    });
  });

  describe("Web policy rule evaluation", () => {
    const httpMethodArb = fc.constantFrom("GET", "HEAD", "POST", "PUT", "DELETE", "PATCH");

    it("enforces deny dominance and read/write access separation", () => {
      fc.assert(
        fc.property(
          publicHostArb,
          labelArb,
          httpMethodArb,
          fc.constantFrom<"site" | "url">("site", "url"),
          fc.boolean(),
          (host, slug, method, denyScope, includeAllow) => {
            const rawUrl = `https://${host}/${slug}`;
            const access: WebRule["access"] = method === "GET" || method === "HEAD" ? "read" : "write";
            const oppositeAccess: WebRule["access"] = access === "read" ? "write" : "read";

            const allowRules: WebRule[] = includeAllow
              ? [
                  { target: `https://${host}`, scope: "site", access, decision: "allow" },
                  { target: rawUrl, scope: "url", access, decision: "allow" },
                ]
              : [];
            const oppositeRule: WebRule = { target: `https://${host}`, scope: "site", access: oppositeAccess, decision: "allow" };

            // Opposite access method allow rule never authorizes this method.
            const oppResult = evaluateWebRules(rawUrl, method, [oppositeRule], [], []);
            assert.equal(oppResult.decision, "review");

            // Adding a matching deny rule overrides any matching allow rules.
            const denyTarget = denyScope === "site" ? `https://${host}` : rawUrl;
            const denied = evaluateWebRules(
              rawUrl,
              method,
              [...allowRules, { target: denyTarget, scope: denyScope, access, decision: "deny" }],
              [],
              [],
            );
            assert.equal(denied.decision, "deny");
            if (denied.decision === "deny") {
              assert.equal(denied.source, "user-rule");
            }
          },
        ),
        { numRuns: NUM_RUNS },
      );
    });

    it("enforces connector precedence, removal override, host wildcards, and fail-closed path tricks", () => {
      const connectorServices: readonly { app: AppId; target: string; name: string }[] = [
        { app: "gmail", target: "*.mail.example.test", name: "Gmail" },
        { app: "google-docs", target: "docs.example.test/document", name: "Google Docs" },
      ];

      fc.assert(
        fc.property(
          labelArb,
          httpMethodArb,
          fc.constantFrom("%25", "%2e", "%2f", "%3f", "%5c", "%3b", "%3B", "%00", "%09", "%20", "%7f", ";", "//"),
          fc.boolean(),
          (sub, method, trickyToken, removeService) => {
            const access: WebRule["access"] = method === "GET" || method === "HEAD" ? "read" : "write";
            const wildcardUrl = `https://${sub}.mail.example.test/inbox`;
            const allowRule: WebRule = { target: `https://${sub}.mail.example.test`, scope: "site", access, decision: "allow" };
            const removed = removeService ? ["gmail:*.mail.example.test"] : [];

            const wildcardEval = evaluateWebRules(wildcardUrl, method, [allowRule], connectorServices, removed);
            if (removeService) {
              assert.equal(wildcardEval.decision, "allow");
            } else {
              assert.deepEqual(wildcardEval, {
                decision: "deny",
                reason: "Use the Gmail connector for this destination.",
                source: "connector",
              });
            }

            // Lookalike prefix domain must never match `*.mail.example.test`.
            const lookalikeUrl = `https://${sub}-mail.example.test/inbox`;
            assert.equal(evaluateWebRules(lookalikeUrl, method, [], connectorServices, []).decision, "review");

            // Encoded/ambiguous path on a service with path parts must fail closed to connector deny.
            const trickyUrl = `https://docs.example.test/safe/${trickyToken}document`;
            const trickyEval = evaluateWebRules(trickyUrl, method, [{ target: "https://docs.example.test", scope: "site", access, decision: "allow" }], connectorServices, []);
            assert.deepEqual(trickyEval, {
              decision: "deny",
              reason: "Use the Google Docs connector for this destination.",
              source: "connector",
            });
          },
        ),
        { numRuns: NUM_RUNS },
      );

      // A space or separator after the name is still that name. One inside another name is an ordinary address.
      for (const path of ["document%20/d/1", "document%09/d/1", "document%3bv=1/d/1", "document%00/d/1"]) {
        assert.equal(evaluateWebRules("https://docs.example.test/" + path, "GET", [], connectorServices, []).decision, "deny", path);
      }
      assert.equal(evaluateWebRules("https://docs.example.test/maps/New%20York%20City/2", "GET", [], connectorServices, []).decision, "review");
    });
  });
});
