import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { withProviderAuthority } from "../server/broker/provider-authority.ts";
import { BrokerUber } from "../server/broker/uber.ts";
import { UberCliError } from "../server/connectors/uber-operations.ts";
import type { RideReview } from "../server/connectors/uber-review.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { UBER_VAULT_KEY, vaultFile } from "../server/store/vault-paths.ts";
import { deferred } from "./helpers/deferred.ts";
import { uberHostFixture } from "./helpers/uber.ts";

const digest = (details: string) => createHash("sha256").update(details).digest("hex");
const chat = "chat_fixture";
const blocked = { code: "blocked" };
const auth = { code: "auth" };

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "unswitch-uber-broker-"));
  const open = () => new EncryptedVaultStore(dir, { backendOverride: "file", requireOsKeyring: false }).markBrokerOwned();
  const vault = open();
  const { host, invoke, calls, writes, wire, state } = uberHostFixture();
  const broker = new BrokerUber(vault, dir, host, invoke);
  t.after(() => {
    broker.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const connection = await broker.connect(wire.profile);
  const call = (op: string, args: unknown = {}, overrides: Record<string, unknown> = {}) =>
    withProviderAuthority(async () => {}, () => broker.call({
      chat, op, args, enrollment: connection.enrollment, locale: "en", ...overrides,
    }, t.signal));
  const preview = async (name: "preview" | "cancelPreview" = "preview") => {
    const response = await call(name, name === "preview" ? wire.args : {});
    assert.ok(response.review);
    assert.doesNotMatch(JSON.stringify(response), /rq_fixture|rc_fixture|confirmToken|private_|payment_fixture|trip_fixture/);
    return response.review;
  };
  const decide = (review: RideReview, overrides: Record<string, unknown> = {}, target = chat) => {
    broker.decide("/api/chats/" + target + "/decisions", JSON.stringify({
      partId: review.id, displayedHash: digest(review.details), decision: "approve", via: "click", ...overrides,
    }));
  };
  const commit = (review: RideReview, overrides?: Record<string, unknown>) =>
    call(review.action, { previewId: review.id }, overrides);
  return { broker, wire, vault, open, dir, host, invoke, state, connection, calls, writes, call, preview, decide, commit };
}

it("verifies the enrolled rider, protects the grant and requires current provider authority", async t => {
  const f = await fixture(t);
  assert.deepEqual(f.calls, ["me"]);
  assert.equal(f.connection.accountId, digest(f.wire.me.uuid));
  assert.equal(f.connection.profile, "unswitch");
  assert.deepEqual(new BrokerUber(f.open(), f.dir, f.host, f.invoke).status(), f.connection);
  assert.doesNotMatch(readFileSync(vaultFile(f.dir, "vault.enc"), "utf8"), /Example|fixture|enrollment/);
  assert.doesNotMatch(JSON.stringify(f.vault.readBlob(UBER_VAULT_KEY)), /fixture|session\.enc|@example/);
  await assert.rejects(f.broker.call({
    op: "status", args: {}, chat, enrollment: f.connection.enrollment, locale: "en",
  }, t.signal), blocked);
  await assert.rejects(f.call("status", {}, { enrollment: "stale" }), auth);
  await assert.rejects(f.call("me"), blocked);
  await assert.rejects(f.call("book", { confirm: f.wire.preview.confirmToken }), blocked);
  await assert.rejects(f.call("estimate", { ...f.wire.args, confirm: f.wire.preview.confirmToken }), { code: "invalid" });
  assert.deepEqual(f.calls, ["me"]);
  const fares = await f.call("estimate", { from: "home", to: "work" });
  const live = await f.call("status");
  assert.match(JSON.stringify(fares), /UberX/);
  assert.match(JSON.stringify(live), /Driver assigned/);
  assert.doesNotMatch(JSON.stringify([fares, live]), /private_|trip_fixture|rider_fixture|payment_fixture|fixture_key/);
  f.broker.disconnect();
  assert.equal(f.open().readBlob(UBER_VAULT_KEY), undefined);
  assert.equal(f.broker.status(), null);
});

it("binds booking to one exact card, chat, fare, rider and action even for simultaneous calls", async t => {
  const f = await fixture(t);
  const review = await f.preview();
  assert.equal(review.action, "book");
  assert.equal(review.account, f.connection.label);
  for (const value of ["UberX", "$21.10", "USD", "1 Example Road", "5 Example Road", "Example payment"]) {
    assert.ok(review.details.includes(value));
  }
  await assert.rejects(f.commit(review), blocked);
  f.decide(review, {}, "other_chat");
  f.decide(review, { partId: "other_part" });
  await assert.rejects(f.commit(review), blocked);
  f.decide(review, { via: "voice" });
  await assert.rejects(f.call("cancel", { previewId: review.id }), blocked);
  await assert.rejects(f.commit(review, { chat: "other_chat" }), blocked);
  await assert.rejects(f.call("book", { previewId: review.id, payment: "changed" }), blocked);
  assert.equal(f.writes.length, 0);
  const [receipt] = await Promise.all([f.commit(review), assert.rejects(f.commit(review), blocked)]);
  assert.deepEqual(receipt.result, { status: "requested", ride: "UberX", fare: "$21.10" });
  f.decide(review);
  await assert.rejects(f.commit(review), blocked);
  assert.deepEqual(f.writes, [{ op: "book", args: { confirm: f.wire.preview.confirmToken }, pending: f.wire.pending }]);
});

it("never upgrades denial, unrelated data, a stale quote or a permanent grant into payment authority", async t => {
  const f = await fixture(t);
  for (const invalid of [
    { decision: "deny" }, { always: true }, { via: "other" }, { displayedHash: digest("changed fare") },
    { displayedHash: undefined }, { browserSession: true }, { webPermissionKind: "query" },
  ]) {
    const review = await f.preview();
    f.decide(review, invalid);
    f.decide(review);
    await assert.rejects(f.commit(review), blocked);
  }
  const old = await f.preview();
  f.decide(old);
  const current = await f.preview();
  await assert.rejects(f.commit(old), blocked);
  f.decide(current);
  t.mock.method(Date, "now", () => current.expires);
  await assert.rejects(f.commit(current), blocked);
  assert.equal(f.writes.length, 0);
});

it("rejects overspending, ambiguous product selection and changes to the pending order", async t => {
  const f = await fixture(t);
  await assert.rejects(f.call("preview", { ...f.wire.args, maxFare: 20 }), blocked);
  await assert.rejects(f.call("preview", { ...f.wire.args, product: "Uber" }), blocked);
  f.wire.pending.payload.variables.origin.location.coordinate.longitude = 0;
  await assert.rejects(f.preview(), blocked);
  f.wire.cancelPending.payload.tripUuid = "unrelated_trip";
  await assert.rejects(f.preview("cancelPreview"), blocked);
  assert.equal(f.writes.length, 0);
});

it("requires a fresh cancellation decision and a matching confirmed trip, with no retry on ambiguity", async t => {
  const f = await fixture(t);
  const cancellation = await f.preview("cancelPreview");
  assert.equal(cancellation.action, "cancel");
  assert.match(cancellation.details, /fee/i);
  assert.match(cancellation.details, /Blue car/);
  await assert.rejects(f.commit(cancellation), blocked);
  f.decide(cancellation);
  const result = await f.commit(cancellation);
  assert.deepEqual(result, { result: { status: "cancelled" } });
  assert.deepEqual(f.writes, [{ op: "cancel", args: { confirm: f.wire.cancelPreview.confirmToken }, pending: f.wire.cancelPending }]);
  const other = await f.preview("cancelPreview");
  f.decide(other);
  f.wire.cancel.tripUuid = "unrelated_trip";
  await assert.rejects(f.commit(other), blocked);
  await assert.rejects(f.commit(other), blocked);
  assert.equal(f.writes.length, 2);
});

it("consumes confirmation before dispatch, even on an ambiguous network failure or unexpected fare", async t => {
  const f = await fixture(t);
  const review = await f.preview();
  f.decide(review);
  f.state.beforeReply = async () => { throw new UberCliError("network"); };
  await assert.rejects(f.commit(review), { code: "network" });
  await assert.rejects(f.commit(review), blocked);
  assert.equal(f.writes.length, 1);
  f.state.beforeReply = async () => {};
  const next = await f.preview();
  f.decide(next);
  f.wire.book.fare = "$42.20";
  await assert.rejects(f.commit(next), blocked);
  await assert.rejects(f.commit(next), blocked);
  assert.equal(f.writes.length, 2);
});

it("observes the CLI emergency stop and rejects replaced sessions before sending", async t => {
  const f = await fixture(t);
  const review = await f.preview();
  f.decide(review);
  f.state.frozen = true;
  await assert.rejects(f.commit(review), blocked);
  await assert.rejects(f.preview("cancelPreview"), blocked);
  await f.call("status");
  f.state.frozen = false;
  await assert.rejects(f.commit(review), blocked);
  const next = await f.preview();
  f.decide(next);
  f.state.session = "fixture_session_b";
  await assert.rejects(f.commit(next), auth);
  assert.equal(f.broker.status(), null);
  assert.equal(f.writes.length, 0);
});

it("retiring a grant prevents the next enrollment from using its approved preview", async t => {
  const f = await fixture(t);
  const review = await f.preview();
  f.decide(review);
  f.vault.clearKeepKeysState();
  f.state.session = "fixture_session_b";
  f.wire.me.uuid = "other_rider_fixture";
  const next = await f.broker.connect(f.wire.profile);
  assert.notEqual(next.enrollment, f.connection.enrollment);
  assert.notEqual(next.accountId, f.connection.accountId);
  await assert.rejects(f.commit(review), auth);
  await assert.rejects(f.commit(review, { enrollment: next.enrollment }), blocked);
  assert.equal(f.writes.length, 0);
});

it("disconnection while generating a preview prevents a late result from restoring authority", async t => {
  const f = await fixture(t);
  const started = deferred();
  const resume = deferred();
  f.state.beforeReply = async () => { started.resolve(); await resume.promise; };
  const pending = assert.rejects(f.preview(), { name: "AbortError" });
  await started.promise;
  f.broker.disconnect();
  resume.resolve();
  await pending;
  assert.equal(f.broker.status(), null);
  assert.equal(f.writes.length, 0);
});
