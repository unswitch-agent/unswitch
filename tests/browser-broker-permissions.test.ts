// The chat card and the vault broker each guard a page action. These tests count both sets of
// questions, so a choice that one of them accepts and the other ignores cannot go unnoticed.
import assert from "node:assert/strict";
import { it } from "node:test";
import { browserBridge } from "../plugins/browser/session-bridge.ts";
import type { BrowserSessionSnapshot } from "../server/broker/browser-authority.ts";
import { withChatDispatch } from "../server/broker/client.ts";
import { browserSiteGrants } from "../server/store/browser-sites.ts";
import { storeChatFile } from "../server/store/chat-files.ts";
import { LOCAL_USER } from "../server/store/db.ts";
import { isWebImage } from "../server/security/browser-use.ts";
import type { DispatchPermissions } from "../shared/dispatch-permissions.ts";
import type { BrowserSiteUse } from "../shared/browser-navigation.ts";
import { browserRunFixture, origin, sibling } from "./helpers/browser-run.ts";

const pointer = ["browser_pointer", { action: "click", x: 100, y: 80 }] as const;
const submit = ["browser_click", { ref: "@e1" }] as const;
const plainClick = ["browser_click", { ref: "@e2" }] as const;
const select = ["browser_select", { ref: "@e7", value: "Large" }] as const;
const typing = ["browser_type", { ref: "@e2", text: "Carrots" }] as const;
const enter = ["browser_press", { key: "Enter" }] as const;
const tab = ["browser_press", { key: "Tab" }] as const;
const remove = ["browser_click", { ref: "@e3" }] as const;
const elsewhere = ["browser_click", { ref: "@e4" }] as const;
const always = { via: "click", always: true } as const;
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 1)]);

type Fixture = Awaited<ReturnType<typeof browserRunFixture>>;
const saved = async (f: Fixture) => (await f.broker.client.call<DispatchPermissions>("permissions.list")).saved
  .filter(p => p.purpose === "Website").map(p => p.provider + " " + p.category).sort();
const site = (f: Fixture, permission: BrowserSiteUse, enabled: boolean) =>
  f.send("settings/browser-sites", { origin, permission, enabled }, "PATCH");
const file = (f: Fixture, name: string, type: string, bytes: Buffer) =>
  storeChatFile(f.state, f.chat.id, name, type, bytes, "upload").id;

it("one Always allow for a site covers every routine action in chat and in the broker, until it is revoked", { timeout: 20000 }, async t => {
  const f = await browserRunFixture(t, { paired: true });
  await f.perform(pointer, always);
  assert.deepEqual(browserSiteGrants(LOCAL_USER), [{ origin, permission: "actions" }]);
  assert.deepEqual(await saved(f), [origin + " actions"]);
  for (const action of [pointer, submit, plainClick, select, typing, tab, submit]) await f.perform(action);
  assert.deepEqual(f.prompts, [], "the broker must honour the choice made on the chat card");

  await browserBridge.stopAll();
  await f.open(origin);
  await f.perform(submit);
  assert.equal(f.prompts.length, 0);

  assert.equal((await site(f, "actions", false)).status, 200);
  assert.deepEqual(await saved(f), []);
  assert.deepEqual(browserSiteGrants(LOCAL_USER), []);
  const again = await f.review(submit);
  assert.equal(again.card?.canAlways, true);
  assert.ok(await again.choose({ decision: "deny", via: "click" }));
  assert.ok(await again.outcome);
  assert.equal((await site(f, "actions", true)).status, 200);
  await f.perform(submit);
  assert.equal(f.prompts.length, 0);
});

it("a click the chat allows without a card is asked about once, and Always allow there reaches Settings", { timeout: 20000 }, async t => {
  const f = await browserRunFixture(t, { paired: true, interactive: true });
  const waiting = new Promise<void>(resolve => {
    const off = f.broker.client.onHostEvent((event, data) => { if (event === "permissions_changed" && data?.permission) { off(); resolve(); } });
  });
  const first = f.perform(plainClick);
  await Promise.race([waiting, first.then(() => assert.fail("The broker must ask before the first action"))]);
  const permission = (await f.broker.client.call<DispatchPermissions>("permissions.list")).pending!;
  assert.equal(permission.onceOnly, undefined);
  assert.equal(permission.provider, origin);
  assert.match(permission.detail ?? "", /click/);
  assert.equal((await f.send("permissions/dispatch", { action: "always", permission })).status, 200);
  await first;
  assert.deepEqual(browserSiteGrants(LOCAL_USER), [{ origin, permission: "actions" }]);
  for (const action of [plainClick, submit, pointer]) await f.perform(action);
  const entry = (await f.broker.client.call<DispatchPermissions>("permissions.list")).saved.find(p => p.provider === origin);
  assert.ok(entry);
  assert.equal(entry.detail, undefined, "a saved choice keeps the site, never what was clicked or typed");
  assert.equal((await f.send("permissions/dispatch", { action: "revoke", permission: entry })).status, 200);
  assert.deepEqual(browserSiteGrants(LOCAL_USER), []);
});

it("typing, session and one-off choices stay exactly as wide as the card said", { timeout: 20000 }, async t => {
  const f = await browserRunFixture(t, { paired: true });
  await f.perform(["browser_type", { ref: "@e2", text: "fixture words ".repeat(20) }], always);
  assert.deepEqual(await saved(f), [origin + " typing"]);
  await f.perform(typing);
  assert.equal(f.prompts.length, 0);
  // A typing choice is not an action choice.
  const click = await f.review(plainClick);
  assert.ok((await click.execute()).isError);
  assert.deepEqual(f.prompts.map(p => p.category), ["actions"]);

  // Approving one action once covers that action alone.
  await f.perform(submit, { via: "click" });
  assert.equal(f.prompts.length, 1);
  const next = await f.review(plainClick);
  assert.ok((await next.execute()).isError);
  assert.equal(f.prompts.length, 2);

  // The session choice covers keys as well, ends with the session and saves nothing.
  await f.perform(enter, { via: "click", browserSession: { actions: true } });
  for (const action of [enter, submit, pointer, plainClick]) await f.perform(action);
  assert.equal(f.prompts.length, 2);
  assert.deepEqual(await saved(f), [origin + " typing"]);
  await browserBridge.stopAll();
  await f.open(origin);
  const later = await f.review(plainClick);
  assert.ok((await later.execute()).isError);
  assert.equal(f.prompts.length, 3);
});

it("sensitive controls, other sites and forged choices are never covered", { timeout: 20000 }, async t => {
  const f = await browserRunFixture(t, { paired: true });
  await f.perform(pointer, always);
  for (const action of [remove, elsewhere]) {
    const step = await f.review(action);
    assert.equal(step.card?.canAlways, false);
    assert.equal(await step.choose({ decision: "approve", ...always }), false);
    assert.ok(await step.choose({ decision: "approve", via: "click" }));
    const before = f.prompts.length;
    assert.ok((await step.execute()).isError);
    assert.equal(f.prompts.length, before + 1);
    assert.equal(f.prompts.at(-1)?.onceOnly, true);
  }
  // A choice for one site means nothing on another.
  await f.open(sibling);
  const other = await f.review(submit);
  assert.equal(other.card?.canAlways, true);
  const consent = { origin, permission: "actions" } as const;
  assert.equal(await other.choose({ decision: "approve", ...always, browserConsent: consent }), false, "the choice must name the displayed site");
  assert.equal(await other.choose({ decision: "approve", via: "voice", always: true }), false);
  assert.ok(await other.choose({ decision: "deny", via: "click" }));
  assert.ok(await other.outcome);

  // A runtime decision without the browser's signature grants nothing at the broker.
  const unsigned = await f.review(submit);
  assert.ok(unsigned.decide({ decision: "approve", ...always }));
  const before = f.prompts.length;
  assert.ok((await unsigned.execute()).isError);
  assert.equal(f.prompts.length, before + 1);
  assert.deepEqual(await saved(f), [origin + " actions"]);
});

it("choosing an option follows the same page and site checks as a click", { timeout: 20000 }, async t => {
  const f = await browserRunFixture(t, { paired: true });
  await f.perform(pointer, always);
  for (const action of [plainClick, select]) {
    await f.perform(action);
    const step = await f.review(action);
    await f.open(origin + "/next");
    const count = f.commands.length;
    const result = await step.execute();
    assert.ok(result.isError, action[0] + " was reviewed on another page");
    assert.match(result.text, /changed\. Review/);
    assert.equal(f.commands.length, count);
  }
  await f.broker.client.call("browser.revokeOrigin", { origin });
  for (const action of [plainClick, select]) {
    const count = f.commands.length;
    const result = await (await f.review(action)).execute();
    assert.ok(result.isError);
    assert.match(result.text, /requires explicit approval/);
    assert.equal(f.commands.length, count, "the site is no longer allowed");
  }
  assert.deepEqual(f.prompts, []);
});

it("images can always be uploaded to a site, while documents, other forms and credentials are still checked", { timeout: 20000 }, async t => {
  const f = await browserRunFixture(t, { paired: true });
  const photo = file(f, "photo.jpg", "image/jpeg", jpeg), second = file(f, "second.jpg", "image/jpeg", Buffer.concat([jpeg, Buffer.from("two")]));
  const upload = (ids: string[], ref = "@e5") => ["browser_upload", { ref, file_ids: ids }] as const;
  const card = await f.perform(upload([photo]), always);
  assert.deepEqual(card?.remember, { kind: "browser-site", site: { origin, permission: "uploads" } });
  assert.deepEqual(await saved(f), [origin + " uploads"]);
  await f.perform(upload([second, photo]));
  assert.equal(f.prompts.length, 0);
  assert.equal(f.commands.filter(op => op === "upload").length, 2);

  // The image choice does not allow clicks.
  assert.ok((await (await f.review(plainClick)).execute()).isError);
  assert.equal(f.prompts.pop()?.category, "actions");

  const text = file(f, "notes.txt", "text/plain", Buffer.from("fixture notes"));
  const disguised = file(f, "photo.png", "image/png", Buffer.from("fixture notes"));
  const drawing = file(f, "drawing.svg", "image/svg+xml", Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"/>"));
  for (const action of [upload([text]), upload([photo, text]), upload([disguised]), upload([drawing]), upload([photo], "@e6")]) {
    const step = await f.review(action);
    assert.equal(step.card?.oneTimeReason, "browser-upload");
    assert.equal(await step.choose({ decision: "approve", ...always }), false);
    assert.ok(await step.choose({ decision: "deny", via: "click" }));
    assert.ok(await step.outcome);
  }
  // The broker applies the same rule by itself, whatever the runtime asks for.
  const snap = browserBridge.getSnapshotForChat(f.chat.id)!;
  const send = (name: string, bytes: Buffer, ref = "@e5") => withChatDispatch(f.chat.id, () => f.broker.client.call<BrowserSessionSnapshot>("browser.action", {
    scopeId: snap.scopeId, action: { op: "upload", ref, origin, docEpoch: snap.docEpoch, files: [{ name, mime: "image/png", data: bytes.toString("base64") }] },
  }));
  await assert.rejects(send("photo.png", Buffer.from("fixture notes")));
  assert.equal(f.prompts.pop()?.onceOnly, true);
  await assert.rejects(send("photo.jpg", jpeg, "@e6"));
  assert.equal(f.prompts.pop()?.onceOnly, true);
  await assert.rejects(send("photo.jpg", Buffer.concat([jpeg, Buffer.from("\n-----BEGIN PRIVATE KEY-----\nZml4dHVyZQ==\n-----END PRIVATE KEY-----\n")])), /credential/i);
  assert.equal(f.prompts.length, 0);

  assert.equal((await site(f, "uploads", false)).status, 200);
  assert.deepEqual(await saved(f), []);
  const again = await f.review(upload([photo]));
  assert.equal(again.card?.canAlways, true);
  assert.ok(await again.choose({ decision: "deny", via: "click" }));
  assert.ok(await again.outcome);
});

it("recognizes image content rather than a claimed type", () => {
  const cases: [string, boolean][] = [["\xff\xd8\xff\xe0", true], ["\x89PNG\r\n\x1a\n", true], ["GIF89a", true], ["RIFF0000WEBPVP8 ", true],
    ["0000ftypheic", true], ["0000ftypavif", true], ["RIFF0000WAVE", false], ["0000ftypisom", false], ["<svg></svg>", false], ["%PDF-1.7", false], ["", false]];
  for (const [bytes, image] of cases) assert.equal(isWebImage(Buffer.from(bytes, "latin1")), image, JSON.stringify(bytes));
});
