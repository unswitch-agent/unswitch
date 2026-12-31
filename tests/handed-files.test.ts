// Files and folders sent from the file manager: who may hand them over, what is refused, and who can fetch the copies.
import "./setup-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { Hono } from "hono";
import type { HandedSource, Seen } from "../server/broker/handed-files.ts";
import { MAX_CONNECTOR_FILE_BYTES } from "../shared/connector-files.ts";
import { type Handed, MAX_HANDED, MAX_HANDED_TEXT_BYTES, MAX_LEFT_NAMED } from "../shared/handed-files.ts";
import type { TestBrokerHarness } from "./helpers/broker-harness.ts";
import type { PairedTestBrowser } from "./helpers/signed-request.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-handed-data-"));
process.env.UNSWITCH_DATA_DIR = dataDir;
const { HANDED_PART_BYTES, HandedFiles, picturesIn, windowsPictures, windowsSource } = await import("../server/broker/handed-files.ts");
const { bringMacFile, macWindowAddress } = await import("../server/broker/mac-ui.ts");
const { startTestBroker } = await import("./helpers/broker-harness.ts");
const { pairTestBrowser } = await import("./helpers/signed-request.ts");
const gate = await import("../server/security/gate.ts");
const { handedLauncherRoutes, handedRoutes } = await import("../server/routes/handed.ts");
const { sessionRoutes } = await import("../server/routes/session.ts");
const { LOCAL_USER, user } = await import("../server/store/db.ts");

// The system's folder for temporary files is a link on a Mac, and what is handed over is named by its real location.
const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-handed-")));
const put = (name: string, text: string | Buffer = name) => {
  const file = path.join(folder, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
after(() => { for (const dir of [folder, dataDir]) fs.rmSync(dir, { recursive: true, force: true }); });

/** On Windows, this process runs in Linux too, and asks the launcher about files. The real one is in windows-launcher-folders.test.ts. */
const skip = process.platform === "win32" ? "Reads files as Linux and the Mac keep them" : false;

const offer = async (files: InstanceType<typeof HandedFiles>, body: unknown) => {
  const id = await files.offer(JSON.stringify(body));
  assert.match(id ?? "", /^[a-f0-9]{32}$/);
  return id!;
};

describe("what was picked in the file manager", () => {
  it("keeps files and folders apart, and leaves out what is private, gone, too large or something else", { skip }, async () => {
    const files = new HandedFiles(), note = put("invoice.txt", "Total 12,00"), inside = put("Project/plan.md");
    fs.symlinkSync(put(".ssh/id_ed25519", "fixture"), path.join(folder, "harmless.txt"));
    fs.symlinkSync(note, path.join(folder, "link to invoice.txt"));
    fs.truncateSync(put("film.mov"), MAX_CONNECTOR_FILE_BYTES + 1);
    const id = await offer(files, { paths: [
      note, path.dirname(inside), path.join(folder, "link to invoice.txt"), path.join(folder, ".ssh/id_ed25519"), path.join(folder, "harmless.txt"),
      put("Project/.git/config"), put("Project/.env"), path.join(folder, "gone.txt"), path.join(folder, "film.mov"), os.homedir(), "/dev/null", "relative.txt\n",
    ], skill: "skl_0123456789abcdef" });
    const got = files.take(id, "window");
    assert.deepEqual(got?.files.map(({ index, bytes }) => ({ index, bytes })), [{ index: 0, bytes: 11 }, { index: 1, bytes: 11 }]);
    assert.deepEqual(got?.folders, [{ name: "Project", path: path.join(folder, "Project") }]);
    assert.equal(got?.skill, "skl_0123456789abcdef");
    const why = Object.fromEntries(got!.left.map(item => [item.name, item.why]));
    assert.deepEqual(why, {
      id_ed25519: "private", "harmless.txt": "private", config: "private", ".env": "private", "gone.txt": "missing", "film.mov": "large",
      [path.basename(os.homedir())]: "folder", null: why.null, "?": "private",
    });
    assert.ok(["kind", "private"].includes(why.null ?? ""));
  });

  it("gives an ID that works once, for one window, for a short time", { skip }, async () => {
    let now = 1_000_000;
    const files = new HandedFiles(undefined, () => now), note = put("once.txt", "once");
    const id = await offer(files, { paths: [note] });
    assert.equal(files.take("0".repeat(32), "window"), undefined);
    assert.equal(files.take(id, ""), undefined);
    assert.ok(files.take(id, "window"));
    assert.equal(files.take(id, "window"), undefined, "a second time");
    assert.equal((await files.read(id, "window", 0, 0)).toString(), "once");
    assert.equal((await files.read(id, "window", 0, 4)).length, 0);
    await assert.rejects(files.read(id, "other window", 0, 0));
    await assert.rejects(files.read(id, "window", 1, 0));
    await assert.rejects(files.read(id, "window", 0, -1));
    now += 10 * 60_000;
    await assert.rejects(files.read(id, "window", 0, 0), "after ten minutes");

    const late = await offer(files, { paths: [note] });
    now += 60_000;
    assert.equal(files.take(late, "window"), undefined, "after a minute");
    const untaken = await offer(files, { paths: [note] });
    await assert.rejects(files.read(untaken, undefined, 0, 0), "before a window took it");
    files.clear();
    assert.equal(files.take(untaken, "window"), undefined);
  });

  it("carries selected text and links without a file, and only addresses of web pages", async () => {
    const files = new HandedFiles();
    const id = await offer(files, { text: "Total\r\n12,00\u0000 \u{e0041}€ 🧾", links: ["https://example.com/rates", "https://example.com/rates", " http://example.org ", "javascript:alert(1)", "file:///etc/passwd", "https://alice:secret@example.com/", "example.com", 7] });
    const got = files.take(id, "window"), text = Buffer.from("Total\n12,00 € 🧾");
    assert.deepEqual(got, { files: [{ index: 0, name: "", bytes: text.length, from: "selection" }], folders: [], left: [], links: ["https://example.com/rates", "http://example.org/"] });
    assert.deepEqual(await files.read(id, "window", 0, 0), text);
    assert.equal((await files.read(id, "window", 0, text.length)).length, 0);
    await assert.rejects(files.read(id, "other window", 0, 0));
    await assert.rejects(files.read(id, "window", 1, 0));
    const address = await offer(files, { text: " https://example.com/a?b=1\n" });
    assert.deepEqual(files.take(address, "window"), { files: [], folders: [], left: [], links: ["https://example.com/a?b=1"] }, "an address on its own is a link");
    assert.equal(files.take(await offer(files, { text: "first part", cut: true }), "window")?.cut, true, "the launcher says that it cut the text");
    for (const nothing of [{ text: " \n\u0007" }, { links: ["javascript:alert(1)"] }, { text: 7, links: "https://example.com" }, { paths: [] }]) assert.equal(await files.offer(JSON.stringify(nothing)), undefined);
  });

  it("cuts long text at a whole letter and says so", async () => {
    const files = new HandedFiles(), id = await offer(files, { text: `a${"€".repeat(MAX_HANDED_TEXT_BYTES)}` });
    const got = files.take(id, "window"), data = await files.read(id, "window", 0, 0);
    assert.equal(got?.cut, true);
    assert.ok(data.length <= MAX_HANDED_TEXT_BYTES && data.length > MAX_HANDED_TEXT_BYTES - 3);
    assert.doesNotMatch(data.toString(), /\ufffd/);
  });

  it("opens a skill or the list of skills with nothing at all", async () => {
    const files = new HandedFiles(), skill = "skl_0123456789abcdef", empty = { files: [], folders: [], left: [] };
    assert.deepEqual(files.take(await offer(files, { skill }), "window"), { ...empty, skill });
    assert.deepEqual(files.take(await offer(files, { choose: true }), "window"), { ...empty, choose: true });
    assert.equal(await files.offer(JSON.stringify({ skill: "../../etc" })), undefined);
  });

  it("takes a picture of the screen once, and leaves nothing of it on the disk", { skip }, async () => {
    const pictures = path.join(folder, "pictures"), files = new HandedFiles(undefined, Date.now, picturesIn(pictures));
    const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("fixture")]), [good, other, linked, gone] = ["a", "b", "c", "d"].map(letter => letter.repeat(32));
    const kept = put(`pictures/${good}.png`, png);
    const id = await offer(files, { picture: good, paths: [put("beside.txt", "beside")] });
    assert.equal(fs.existsSync(kept), false);
    assert.deepEqual(files.take(id, "window")?.files, [{ index: 0, name: "", bytes: png.length, from: "screen" }, { index: 1, name: "beside.txt", bytes: 6 }]);
    assert.deepEqual(await files.read(id, "window", 0, 0), png);
    assert.equal((await files.read(id, "window", 1, 0)).toString(), "beside");
    put(`pictures/${other}.png`, "not a picture");
    fs.symlinkSync(put("elsewhere.png", png), path.join(pictures, `${linked}.png`));
    for (const picture of [good, other, linked, gone, "../elsewhere", undefined]) assert.equal(await files.offer(JSON.stringify({ picture })), undefined, String(picture));
    assert.ok(fs.existsSync(path.join(folder, "elsewhere.png")));
  });

  it("never reads what took the place of a file that was checked", { skip }, async () => {
    const files = new HandedFiles(), note = put("swapped.txt", "first");
    const changed = await offer(files, { paths: [note] });
    files.take(changed, "window");
    fs.writeFileSync(note, "another text");
    await assert.rejects(files.read(changed, "window", 0, 0));
    const linked = await offer(files, { paths: [note] });
    files.take(linked, "window");
    fs.rmSync(note);
    fs.symlinkSync(put(".ssh/id_rsa", "another text"), note);
    await assert.rejects(files.read(linked, "window", 0, 0));
  });

  it("waits for a file that is online only, once, until it is here or the window gives up", async () => {
    const place = "/Users/alice/Library/CloudStorage/Drive/plan.txt", waits: AbortSignal[] = [];
    let arrive = () => {}, seen: Seen = { path: place, folder: false, file: true, bytes: 4, id: "stub", online: true };
    const files = new HandedFiles({
      closed: () => false,
      look: async () => ({ ...seen }),
      bring: (_seen, signal) => new Promise((resolve, reject) => { waits.push(signal); arrive = resolve; signal.addEventListener("abort", () => reject(new Error("stopped"))); }),
      read: async ({ id }) => Buffer.from(id),
    });
    const id = await offer(files, { paths: [place] }), window = new AbortController();
    assert.deepEqual(files.take(id, "window")?.files, [{ index: 0, name: "plan.txt", bytes: 4 }], "handing over never waits for it");
    const given = files.read(id, "window", 0, 0, window.signal);
    window.abort();
    await assert.rejects(given, /stopped/);
    const got = files.read(id, "window", 0, 0);
    seen = { ...seen, id: "here", online: false };
    arrive();
    assert.equal(String(await got), "here", "it is read as it is after it arrived");
    assert.equal(String(await files.read(id, "window", 0, 4)), "here");
    assert.equal(waits.length, 2, "the next part does not wait again");

    seen = { ...seen, id: "stub", online: true };
    const other = await offer(files, { paths: [place] });
    files.take(other, "window");
    const swapped = files.read(other, "window", 0, 0);
    seen = { ...seen, path: "/Users/alice/.ssh/id_rsa" };
    arrive();
    await assert.rejects(swapped, /changed/);
  });

  it("can stop the program that waits", { skip }, async () => {
    await bringMacFile(put("here.txt"), AbortSignal.timeout(10_000));
    await assert.rejects(bringMacFile(path.join(folder, "nothing.txt"), AbortSignal.timeout(10_000)), /did not arrive/);
    // A pipe that nobody writes to holds up a reader just like a file that does not arrive.
    const pipe = path.join(folder, "waits"), started = Date.now();
    execFileSync("mkfifo", [pipe]);
    await assert.rejects(bringMacFile(pipe, AbortSignal.timeout(200)), { name: "AbortError" });
    assert.ok(Date.now() - started < 5_000);
  });

  it("takes as many as a chat holds and only counts what is far beyond that", { skip }, async () => {
    const files = new HandedFiles(), many = Array.from({ length: MAX_HANDED + MAX_LEFT_NAMED + 5 }, (_, at) => put(`many/${at}.txt`));
    const got = files.take(await offer(files, { paths: [...many, many[0]], more: 7, choose: true }), "window");
    assert.equal(got?.files.length, MAX_HANDED);
    assert.equal(got?.left.length, MAX_LEFT_NAMED);
    assert.ok(got?.left.every(({ why }) => why === "many"));
    assert.equal(got?.more, 12);
    assert.equal(got?.choose, true);
  });

  it("takes nothing from a message it can't read", async () => {
    const files = new HandedFiles();
    for (const body of ["", "{}", "[]", '{"paths":[]}', '{"paths":[1,""]}', '{"paths":"/tmp"}', `{"paths":["${folder}"],"skill":"rm -rf"}`]) assert.equal(await files.offer(body), undefined, body);
  });

  it("fetches a picture of the screen from the launcher on Windows, in parts", async () => {
    const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(HANDED_PART_BYTES + 5, 1)]), held = "ab".repeat(16);
    const asked: number[] = [], files = new HandedFiles(undefined, Date.now, windowsPictures({
      async readHandedPicture(id: string, offset: number, length: number) {
        if (id !== held) throw new Error("gone");
        asked.push(offset);
        return { part: png.subarray(offset, offset + length), bytes: png.length };
      },
    }));
    const id = await offer(files, { picture: held, choose: true });
    assert.deepEqual(files.take(id, "window")?.files, [{ index: 0, name: "", bytes: png.length, from: "screen" }]);
    assert.deepEqual(asked, [0, HANDED_PART_BYTES]);
    assert.equal(await files.offer(JSON.stringify({ picture: "cd".repeat(16) })), undefined, "a picture that is gone");
  });

  it("asks the launcher on Windows, and judges both the location and where it leads", async () => {
    const asked: string[] = [], real: Record<string, Partial<Seen>> = {
      "C:\\Users\\alice\\Documents\\plan.docx": {}, "C:\\Users\\alice\\Desktop\\link.txt": { path: "C:\\Users\\alice\\.ssh\\id_rsa" },
      "D:\\Vault\\odd.txt": { closed: true }, "C:\\Users\\alice\\Documents": { folder: true, file: false },
    };
    const source: HandedSource = windowsSource({
      async seeHandedFile(at: string) {
        asked.push(at);
        const found = real[at];
        if (!found) throw new Error("missing");
        return { path: at, folder: false, file: true, bytes: 4, id: "1", closed: false, ...found };
      },
      async readHandedFile(at: string, id: string) { return Buffer.from(`${at}:${id}`); },
    });
    const files = new HandedFiles(source);
    const got = files.take(await offer(files, { paths: [...Object.keys(real), "C:\\Users\\alice\\AppData\\Roaming\\x.txt", "C:\\Users\\alice\\.aws\\credentials", "\\\\server\\share\\a.txt"] }), "window");
    assert.deepEqual(got?.files.map(({ name }) => name), ["plan.docx"]);
    assert.deepEqual(got?.folders.map(({ name }) => name), ["Documents"]);
    assert.deepEqual(got?.left, [
      { name: "link.txt", why: "private" }, { name: "odd.txt", why: "private" }, { name: "x.txt", why: "private" }, { name: "credentials", why: "private" }, { name: "a.txt", why: "missing" },
    ]);
    assert.deepEqual(asked.sort(), Object.keys(real).sort(), "a private or remote location is never even looked at");
  });
});

describe("handing files over", { skip }, () => {
  const secret = randomBytes(32).toString("hex"), origin = `http://127.0.0.1:${gate.PORT}`, host = new URL(origin).host;
  const sign = (text: string) => createHmac("sha256", secret).update(text).digest("hex");
  const nonce = () => Date.now().toString(16).padStart(12, "0") + randomBytes(24).toString("hex");
  const app = new Hono();
  let harness: TestBrokerHarness, page: PairedTestBrowser;

  before(async () => {
    harness = startTestBroker({ dataDir, launcherSecret: secret });
    app.use("/api/*", gate.sameOriginOnly);
    app.use("/api/*", gate.sessionOnly);
    app.route("/api", sessionRoutes).route("/api", handedRoutes);
    app.use("/internal/*", gate.noBrowsers);
    app.route("/internal", handedLauncherRoutes);
    page = await pairTestBrowser(app, origin, harness.broker.mintPairingToken());
  });
  after(() => harness.close());
  beforeEach(() => { user(LOCAL_USER).folders = []; });

  const launcher = (kind: "files" | "skills", body: string, change: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
    const once = nonce(), message = { nonce: once, proof: sign(`${kind}:${once}:${body}`), body, ...change };
    return { once, answer: app.request(`${origin}/internal/launcher-${kind}`, { method: "POST", headers: { host, "content-type": "application/json", ...headers }, body: JSON.stringify(message) }) };
  };
  const handOver = async (body: object) => {
    const { once, answer } = launcher("files", JSON.stringify(body)), res = await answer;
    assert.equal(res.status, 200);
    const { answer: id, proof } = await res.json() as { answer: string; proof: string };
    assert.equal(proof, sign(`files-ok:${once}:${id}`), "the launcher can tell that the answer comes from the app it started");
    return id;
  };

  it("takes them from the launcher only", async () => {
    const body = JSON.stringify({ paths: [put("signed.txt")] });
    assert.equal((await launcher("files", body, { proof: "0".repeat(64) }).answer).status, 401);
    assert.equal((await launcher("files", body, { body: JSON.stringify({ paths: ["/etc/hosts"] }) }).answer).status, 401, "the proof covers the locations");
    assert.equal((await launcher("skills", "", {}).answer).status, 200);
    const pairing = nonce();
    assert.equal((await launcher("files", body, { nonce: pairing, proof: sign(`pair:${pairing}`) }).answer).status, 401);
    const once = nonce(), used = { nonce: once, proof: sign(`files:${once}:${body}`) };
    assert.equal((await launcher("files", body, used).answer).status, 200);
    assert.equal((await launcher("files", body, used).answer).status, 401, "a message counts once");
    assert.notEqual((await launcher("files", body, {}, { origin }).answer).status, 200, "a page can't hand anything over");
  });

  it("gives a paired window copies of the files, whole and in order", async () => {
    const large = randomBytes(HANDED_PART_BYTES + 12_345), id = await handOver({ paths: [put("large.bin", large), put("empty.txt", "")] });
    assert.notEqual((await app.request(`${origin}/api/handed/${id}`, { method: "POST", headers: { host, origin } })).status, 200, "without a pairing");
    const taken = await page.request(`/api/handed/${id}`, { method: "POST" });
    assert.equal(taken.status, 200);
    const got = await taken.json() as Handed;
    assert.deepEqual(got.files, [{ index: 0, name: "large.bin", bytes: large.length }, { index: 1, name: "empty.txt", bytes: 0 }]);
    assert.ok(!JSON.stringify(got).includes(folder), "a file has a name here and no location");
    const copy = await page.request(`/api/handed/${id}/0`);
    assert.equal(copy.headers.get("content-type"), "application/octet-stream");
    assert.ok(Buffer.from(await copy.arrayBuffer()).equals(large));
    assert.equal((await (await page.request(`/api/handed/${id}/1`)).arrayBuffer()).byteLength, 0);
    assert.equal((await page.request(`/api/handed/${id}/2`)).status, 404);
    assert.equal((await page.request(`/api/handed/${id}`, { method: "POST" })).status, 404);
    const other = await pairTestBrowser(app, origin, harness.broker.mintPairingToken());
    assert.equal((await other.request(`/api/handed/${id}/0`)).status, 404, "another window gets nothing");
  });

  it("lists the skills that can start, last used first, and none that the person keeps out of the menus", async t => {
    const state = user(LOCAL_USER), made = { version: 1, text: "Sort it.", createdAt: 1, updatedAt: 1 };
    state.savedSkills = [
      { ...made, id: "skl_00000000000000a1", name: "Older", state: "on", lastUsedAt: 5 }, { ...made, id: "skl_00000000000000a2", name: "Newer", state: "on", lastUsedAt: 9 },
      { ...made, id: "skl_00000000000000a3", name: "Off", state: "off" }, { ...made, id: "skl_00000000000000a4", name: "Not read yet", state: "review" },
    ];
    t.after(() => { state.savedSkills = []; delete state.settings.skillsInFileMenus; });
    const names = async () => {
      const { once, answer } = launcher("skills", ""), { answer: list, proof } = await (await answer).json() as { answer: string; proof: string };
      assert.equal(proof, sign(`skills-ok:${once}:${list}`));
      return (JSON.parse(list) as { name: string }[]).map(({ name }) => name);
    };
    assert.deepEqual(await names(), ["Newer", "Older"]);
    state.settings.skillsInFileMenus = false;
    // The menu on a Mac asks each time and keeps no names, so there the switch is not shown and changes nothing.
    assert.deepEqual(await names(), process.platform === "darwin" ? ["Newer", "Older"] : []);
  });

  it("opens System Settings at the menu in Finder, which only the person can turn on", async t => {
    const { menu } = await (await page.request("/api/finder-menu")).json() as { menu: string | null };
    assert.ok(process.platform === "darwin" ? menu === null || ["on", "off"].includes(menu) : menu === null);
    const call = t.mock.method(harness.client, "call", async () => true);
    const opened = await new Hono().route("/api", handedRoutes).request(`${origin}/api/finder-menu`, { method: "POST", headers: { host } });
    call.mock.restore();
    assert.deepEqual(await opened.json(), { opened: true });
    assert.deepEqual(call.mock.calls.map(made => made.arguments), [["mac.openWindow", { destination: "finder-menu" }]]);
    assert.match(macWindowAddress("finder-menu") ?? "", /^x-apple\.systempreferences:.*=com\.apple\.fileprovider-nonui$/, "the list that has it, not the login items");
  });

  it("says whether a folder is shared already", async () => {
    const mine = path.join(folder, "Project"), other = path.join(folder, "Other");
    fs.mkdirSync(mine, { recursive: true }); fs.mkdirSync(other, { recursive: true });
    user(LOCAL_USER).folders = [{ id: "folder_fixture", path: mine, name: "Project", mode: "read", writePolicy: "never", addedAt: 1 }];
    const got = await (await page.request(`/api/handed/${await handOver({ paths: [mine, other] })}`, { method: "POST" })).json() as Handed;
    assert.deepEqual(got.folders, [{ name: "Project", path: mine, shared: true }, { name: "Other", path: other, shared: false }]);
  });
});
