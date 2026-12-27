import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DropboxRootChanged, DropboxSession } from "../server/broker/dropbox-api.ts";
import { readDropbox } from "../server/broker/dropbox-files.ts";
import { buildDropboxTools, dropboxAuthorization } from "../server/connectors/direct/dropbox.ts";
import { checkedDropboxRequest, dropboxPath, type DropboxPage, type DropboxReadRequest, type DropboxRequest } from "../server/connectors/direct/dropbox-protocol.ts";
import type { ToolContext } from "../server/core/tools.ts";
import { DIRECT_VAULT_KEY } from "../server/store/credentials.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { dropboxChats, dropboxRootId, dropboxToken, enrollDropbox } from "./helpers/dropbox.ts";

const api = "https://api.dropboxapi.com/2/files/";
const download = "https://content.dropboxapi.com/2/files/download";
const rev = "a1c10ce0dd78";
// Shapes follow Dropbox's published examples for list_folder, search_v2 and get_metadata.
const file = (name: string, folder = "/Homework/math", fields: Record<string, unknown> = {}) => ({
  ".tag": "file", name, id: "id:a4ayc_80_OEAAAAAAAAAXw", client_modified: "2026-05-12T15:50:38Z", server_modified: "2026-05-13T15:50:38Z",
  rev, size: 12, path_lower: (folder + "/" + name).toLowerCase(), path_display: folder + "/" + name, is_downloadable: true,
  sharing_info: { read_only: true, parent_shared_folder_id: "84528192421", modified_by: "dbid:fixture-other" },
  has_explicit_shared_members: false, content_hash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", ...fields,
});
const folder = (name: string, parent = "/Homework") => ({ ".tag": "folder", name, id: "id:a4ayc_80_OEAAAAAAAAAXz",
  path_lower: (parent + "/" + name).toLowerCase(), path_display: parent + "/" + name,
  sharing_info: { read_only: false, parent_shared_folder_id: "84528192421", traverse_only: false, no_access: false } });
const cursor = "ZtkX9_EHj3x7PMkVuFIhwKYXEpwpLwyxp9vMKomUhllil9q7eWiAu";
const match = (metadata: object) => ({ metadata: { ".tag": "metadata", metadata }, match_type: { ".tag": "filename" } });
const failure = (status: number, summary: string, error: object = { ".tag": "other" }) =>
  Response.json({ error_summary: summary + "/...", error }, { status });

interface Sent { url: string; body: unknown; headers: Headers }
function unit(reply: (sent: Sent) => Response) {
  const sent: Sent[] = [];
  const send: typeof fetch = async (url, init) => {
    assert.equal(init?.method, "POST");
    assert.equal(init.redirect, "error");
    const row = { url: String(url), body: init.body === undefined ? undefined : JSON.parse(String(init.body)), headers: new Headers(init.headers) };
    assert.equal(row.headers.get("authorization"), "Bearer " + dropboxToken);
    assert.deepEqual(JSON.parse(row.headers.get("dropbox-api-path-root")!), { ".tag": "root", root: dropboxRootId });
    sent.push(row);
    return reply(row);
  };
  const session = new DropboxSession(send, { token: dropboxToken, root: dropboxRootId, home: dropboxRootId }, AbortSignal.timeout(5000));
  const run = (request: Record<string, unknown>) =>
    readDropbox(session, checkedDropboxRequest({ accountId: "dir_fixture", connectedAt: 1, ...request }) as DropboxReadRequest);
  return { sent, run };
}

test("a Dropbox folder lists one level, continues with a cursor and says what it left out", async () => {
  const { sent, run } = unit(({ url }) => Response.json(url.endsWith("/continue")
    ? { entries: [file("b.txt"), { ".tag": "deleted", name: "gone.txt", path_lower: "/gone.txt", path_display: "/gone.txt" }], cursor: "next", has_more: false }
    : { entries: [folder("math"), file("Résumé 日本.pdf"), file("Notes.paper", "/Homework", { is_downloadable: false, export_info: { export_as: "html" } }),
      { ...file("unmounted.txt"), path_display: null, path_lower: null }], cursor, has_more: true }));
  const first = await run({ op: "list", path: "" }) as DropboxPage;
  assert.deepEqual(first, { more: true, omitted: 1, cursor, entries: [
    { kind: "folder", name: "math", path: "/Homework/math" },
    { kind: "file", name: "Résumé 日本.pdf", path: "/Homework/math/Résumé 日本.pdf", size: 12, modified: "2026-05-13T15:50:38Z" },
    { kind: "file", name: "Notes.paper", path: "/Homework/Notes.paper", size: 12, modified: "2026-05-13T15:50:38Z", onlineOnly: true },
  ] });
  const next = await run({ op: "list", path: "", cursor }) as DropboxPage;
  assert.deepEqual([next.more, next.cursor, next.entries.map(entry => entry.name)], [false, undefined, ["b.txt"]]);
  assert.deepEqual(sent.map(({ url, body }) => [url, body]), [
    [api + "list_folder", { path: "", limit: 200 }], [api + "list_folder/continue", { cursor }],
  ]);
  assert.equal(sent[0]!.headers.get("content-type"), "application/json");
});

test("Dropbox search returns matches inside a folder and only claims more when Dropbox does", async () => {
  let more = true;
  const { sent, run } = unit(() => Response.json({ matches: [match(file("Prime_Numbers.txt")), match(folder("math")),
    { metadata: { ".tag": "other" }, match_type: { ".tag": "file_content" } }], has_more: more, cursor }));
  const request = { op: "search", query: "prime numbers", path: "/Homework" };
  const page = await run(request) as DropboxPage;
  assert.deepEqual([page.entries.map(entry => entry.path), page.omitted, page.more, page.cursor],
    [["/Homework/math/Prime_Numbers.txt", "/Homework/math"], 1, true, undefined]);
  more = false;
  assert.equal((await run({ ...request, path: "" }) as DropboxPage).more, false);
  assert.deepEqual(sent.map(({ url, body }) => [url, body]), [
    [api + "search_v2", { query: "prime numbers", options: { max_results: 50, file_status: "active", path: "/Homework" } }],
    [api + "search_v2", { query: "prime numbers", options: { max_results: 50, file_status: "active" } }],
  ]);
});

test("a Dropbox file is checked first, then exactly that version is downloaded", async () => {
  const path = "/Résumé 日本.txt";
  let details: object = file("Résumé 日本.txt", "", { path_display: path });
  let body = "hello world\n";
  const { sent, run } = unit(({ url }) => url === download ? new Response(body) : Response.json(details));
  const result = await run({ op: "read", path }) as { name: string; data: string };
  assert.equal(Buffer.from(result.data, "base64").toString(), "hello world\n");
  assert.deepEqual(sent.map(row => row.url), [api + "get_metadata", download]);
  assert.deepEqual(sent[0]!.body, { path });
  assert.equal(sent[1]!.body, undefined);
  assert.equal(sent[1]!.headers.get("dropbox-api-arg"), JSON.stringify({ path: "rev:" + rev }));

  body = "hello";
  await assert.rejects(run({ op: "read", path }), /incomplete/);
  const refused = async (next: object, reason: RegExp) => {
    details = next;
    sent.length = 0;
    await assert.rejects(run({ op: "read", path }), reason);
    assert.deepEqual(sent.map(row => row.url), [api + "get_metadata"], "nothing is downloaded");
  };
  await refused(folder("math"), /is a folder/);
  await refused(file("Notes.paper", "", { is_downloadable: false }), /opens only in Dropbox/);
  await refused(file("video.txt", "", { size: 20 * 1024 * 1024 + 1 }), /20 MiB/);
  await refused(file("a.txt", "", { rev: "../other" }), /unexpected/);
  await refused({ ".tag": "deleted", name: "a.txt", path_display: "/a.txt" }, /unexpected/);
});

test("every Dropbox refusal is explained without repeating its reply", async () => {
  let reply = () => new Response();
  const { run } = unit(() => reply());
  const refuses = async (next: () => Response, reason: RegExp) => {
    reply = next;
    await assert.rejects(run({ op: "list", path: "/Private plan" }), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, reason);
      assert.doesNotMatch(error.message, /Private plan|leaked/);
      return true;
    });
  };
  await refuses(() => new Response('Error in call to API function "files/list_folder": leaked', { status: 400 }), /refused this request/);
  await refuses(() => failure(401, "expired_access_token"), /Reconnect the account/);
  await refuses(() => failure(403, "no_permission"), /does not allow/);
  await refuses(() => failure(409, "path/not_found"), /no file or folder/);
  await refuses(() => failure(409, "path/not_folder"), /is a file/);
  await refuses(() => failure(409, "path/restricted_content"), /restricts access/);
  await refuses(() => failure(409, "path/leaked"), /refused this request/);
  await refuses(() => failure(409, "reset"), /changed while browsing/);
  await refuses(() => new Response(null, { status: 429, headers: { "retry-after": "17" } }), /in 17 seconds/);
  await refuses(() => new Response("leaked", { status: 429, headers: { "retry-after": "leaked" } }), /again shortly/);
  await refuses(() => new Response("<html>leaked</html>", { status: 503 }), /having a problem/);
  await refuses(() => Response.redirect("https://other.example.test/", 307), /unexpected reply/);
  await refuses(() => new Response("leaked {"), /unexpected reply/);
  await refuses(() => Response.json({ entries: {}, has_more: false }), /unexpected reply/);
  await refuses(() => Response.json({ entries: [], has_more: true, cursor: "two\nlines" }), /unexpected reply/);
  await refuses(() => failure(422, "no_permission", { ".tag": "no_permission" }), /no longer available/);
  reply = () => failure(422, "invalid_root", { ".tag": "invalid_root", invalid_root: { ".tag": "user", root_namespace_id: "7", home_namespace_id: "7" } });
  await assert.rejects(run({ op: "list", path: "" }), error => error instanceof DropboxRootChanged && error.roots.root === "7");
});

test("Dropbox requests accept a person's path and refuse every unknown or incomplete one", () => {
  for (const [raw, path] of [[undefined, ""], ["", ""], ["/", ""], [".", ""], ["Invoices/", "/Invoices"], [" /Ana Ç/日本 ", "/Ana Ç/日本"], ["id:abc", "/id:abc"]]) {
    assert.equal(dropboxPath(raw), path);
  }
  for (const raw of ["a//b", "a\nb", "a\0", "/" + "x".repeat(4096), 7, {}]) assert.throws(() => dropboxPath(raw), /valid Dropbox path/);
  const account = { accountId: "dir_fixture", connectedAt: 1 };
  for (const request of [
    { op: "delete", path: "/a" }, { op: "deletePermanently", path: "/a" }, { op: "read", path: "" }, { op: "read", path: "rev:" + rev }, { op: "read", path: "/a", cursor },
    { op: "list", path: "/a/" }, { op: "list", path: "", recursive: true }, { op: "list", path: "", cursor: "a b" }, { op: "list" },
    { op: "search", path: "", query: " " }, { op: "search", path: "", query: "x".repeat(201) }, { op: "search", path: "", query: "a\nb" },
  ]) assert.throws(() => checkedDropboxRequest({ ...account, ...request }), JSON.stringify(request));
  assert.throws(() => checkedDropboxRequest({ op: "list", path: "" }));
});

type Reply = (sent: Sent) => Response | undefined;
async function connected(t: TestContext, reviewPermission?: Parameters<typeof dropboxChats>[3]) {
  const sent: Sent[] = [];
  let special: Reply = () => undefined;
  const chats = await dropboxChats(t, async (url, init) => {
    const row = { url: String(url), body: init?.body === undefined || init.body === null ? undefined : JSON.parse(String(init.body)), headers: new Headers(init?.headers) };
    sent.push(row);
    const reply = special(row);
    if (reply) return reply;
    if (row.url === download) return new Response("Total: 42 EUR");
    if (row.url.endsWith("get_metadata")) return Response.json(file("Invoice.txt", "/Homework", { size: 13 }));
    if (row.url.endsWith("search_v2")) return Response.json({ matches: [match(file("Invoice.txt", "/Homework"))], has_more: false });
    return Response.json({ entries: [folder("math"), file("Invoice.txt", "/Homework")], cursor, has_more: !row.url.endsWith("/continue") });
  }, {}, reviewPermission);
  return { ...chats, sent, reply: (next: Reply) => { special = next; } };
}

test("a chat browses, continues, searches and reads Dropbox without seeing the sign-in", async t => {
  const { conn, sent, open } = await connected(t);
  assert.deepEqual([conn.state, conn.access, conn.readPolicy], ["ready", "ask", "chat"]);
  const { call, cards } = open();
  const listed = await call("dropbox_list", {});
  assert.equal(listed.isError, false, listed.text);
  assert.match(listed.text, /- math \| folder \| path: \/Homework\/math[\s\S]*- Invoice\.txt \| 12 B \| changed 2026-05-13 \| path: \/Homework\/Invoice\.txt/);
  assert.match(listed.text, new RegExp("cursor=" + cursor));
  assert.deepEqual(cards().map(card => [card.kind, card.readDuration]), [["read", "chat"]], "the first read asks once");
  assert.equal((await call("dropbox_list", { cursor })).isError, false);
  assert.match((await call("dropbox_search", { query: "invoice" })).text, /Invoice\.txt/);
  const read = await call("dropbox_read", { paths: ["/Homework/Invoice.txt"] });
  assert.match(read.text, /Total: 42 EUR/);
  assert.equal(cards().length, 1, "and not again in this chat");
  assert.deepEqual(sent.map(row => row.url.replace(api, "")),
    ["list_folder", "list_folder/continue", "search_v2", "get_metadata", download]);
  assert.doesNotMatch(JSON.stringify([listed, read, user(LOCAL_USER)]), /fixture-access|fixture-refresh|3235641/);
  const other = open();
  assert.match((await other.call("dropbox_list", { cursor })).text, /browse again without one/, "a cursor stays in its chat");
  assert.equal((await other.call("dropbox_list", {}, false)).isError, true);
  assert.equal(sent.length, 5, "declining reads nothing");
  const spoken = open();
  assert.equal((await spoken.call("dropbox_list", {}, true, "voice")).isError, false);
  assert.equal((await spoken.call("dropbox_read", { paths: ["/Homework/Invoice.txt"] })).isError, false);
  assert.deepEqual([spoken.cards().length, conn.readPolicy], [1, "chat"], "one spoken yes covers this chat only");
  assert.equal((await open().call("dropbox_list", {}, false)).isError, true, "and the next chat asks again");
});

test("a batch explains each Dropbox file it could not read and still returns the others", async t => {
  const { sent, open, reply } = await connected(t);
  reply(({ url, body }) => {
    if (!url.endsWith("get_metadata")) return;
    const { path } = body as { path: string };
    if (path === "/gone.txt") return failure(409, "path/not_found");
    if (path === "/Plan.docx") return Response.json(file("Plan.docx", "", { is_downloadable: false }));
  });
  const { call } = open();
  const result = await call("dropbox_read", { paths: ["/Homework/Invoice.txt", "/gone.txt", "/Plan.docx", "/clip.mov"] });
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /Invoice\.txt\nTotal: 42 EUR/);
  assert.match(result.text, /gone\.txt: Dropbox has no file or folder at that path/);
  assert.match(result.text, /Plan\.docx: This file opens only in Dropbox/);
  assert.match(result.text, /clip\.mov: Unsupported format/);
  assert.equal(sent.filter(row => row.url === download).length, 1);
  for (const paths of [[], ["/a.txt", "/A.txt"], Array.from({ length: 11 }, (_, n) => `/${n}.txt`), [""], "/a.txt"]) {
    assert.equal((await call("dropbox_read", { paths })).isError, true);
  }
});

test("reading several files stops at the first one that is not allowed anymore", async t => {
  const asked: string[] = [];
  let answer: "always" | "deny" = "always";
  const { broker, conn, sent, open, reply } = await connected(t, async permission => { asked.push(permission.category); return answer; });
  conn.readPolicy = "allow";
  const { call } = open();
  // The access is taken back while the first file is on its way.
  reply(({ url }) => {
    if (url !== download || answer === "deny") return;
    answer = "deny";
    broker["transactions"].grants.revoke();
  });
  const paths = ["/a.txt", "/b.txt", "/c.txt", "/d.txt"];
  const result = await call("dropbox_read", { paths });
  assert.equal(result.isError, true, result.text);
  assert.match(result.text, /declined/);
  assert.equal(sent.filter(row => row.url === download).length, 1);
  assert.equal(asked.length, 2, "nobody is asked again for the other files: " + asked.join(", "));
});

test("Dropbox counts as used only once a file was read", async t => {
  const { conn, open, reply } = await connected(t);
  const { call } = open();
  delete conn.lastUsedAt;
  reply(() => failure(409, "path/not_found"));
  assert.equal((await call("dropbox_read", { paths: ["/gone.txt"] })).isError, true);
  assert.equal(conn.lastUsedAt, undefined);
  reply(() => undefined);
  assert.equal((await call("dropbox_read", { paths: ["/Homework/Invoice.txt"] })).isError, false);
  assert.ok(conn.lastUsedAt);
});

test("a changed team folder is saved and tried once more, never in a loop", async t => {
  const { sent, open, reply, vault } = await connected(t);
  const roots: string[] = [];
  const moved = (accepted: string | undefined): Reply => ({ headers }) => {
    const { root } = JSON.parse(headers.get("dropbox-api-path-root")!) as { root: string };
    roots.push(root);
    return root === accepted ? undefined : failure(422, "invalid_root", { ".tag": "invalid_root", invalid_root: { ".tag": "user", root_namespace_id: "7", home_namespace_id: "7" } });
  };
  const { call } = open();
  reply(moved("7"));
  assert.equal((await call("dropbox_list", {})).isError, false);
  assert.equal((await call("dropbox_search", { query: "invoice" })).isError, false);
  assert.deepEqual(roots, [dropboxRootId, "7", "7"]);
  const [saved] = vault.readBlob<{ dropbox: { root: string; refreshToken: string } }[]>(DIRECT_VAULT_KEY)!;
  assert.deepEqual([saved?.dropbox.root, saved?.dropbox.refreshToken], ["7", "fixture-refresh"]);
  reply(moved(undefined));
  sent.length = 0;
  assert.match((await call("dropbox_list", {})).text, /team folder changed/);
  assert.equal(sent.length, 2);
});

test("text from another source is reviewed before it reaches Dropbox, but Dropbox's own paths are not", async t => {
  const { conn, open, sent } = await connected(t);
  conn.readPolicy = "allow";
  const { call, cards } = open(["notes"]);
  assert.equal((await call("dropbox_list", {})).isError, false);
  assert.equal((await call("dropbox_read", { paths: ["/homework/INVOICE.txt"] })).isError, false);
  assert.deepEqual(cards(), [], "a listed path tells Dropbox nothing new");
  const count = sent.length;
  for (const [name, args] of [["dropbox_search", { query: "acquisition of Fixture Ltd" }], ["dropbox_list", { path: "/acquisition" }],
    ["dropbox_read", { paths: ["/Homework/Invoice.txt", "/acquisition.txt"] }]] as const) {
    const before = cards().length;
    assert.equal((await call(name, args, false)).isError, true, name);
    assert.equal(cards().length, before + 1, name);
    assert.match(JSON.stringify(cards().at(-1)), /acquisition/, name + " shows what would leave");
  }
  assert.equal(sent.length, count);
});

test("the broker sends only what the reviewed Dropbox tool planned", async t => {
  const { client, row, sent, open, conn } = await connected(t);
  conn.readPolicy = "allow";
  const request = (operation: Record<string, unknown>) => ({ accountId: row.id, connectedAt: row.connectedAt, ...operation });
  await assert.rejects(client.call("direct.dropboxOp", request({ op: "list", path: "" })), /direct connector authorization/);
  const planned = { op: "read", path: "/Homework/Invoice.txt" };
  for (const [params, reason] of [
    [request({ op: "read", path: "/other.txt" }), /differs from the reviewed/], [request({ op: "list", path: "" }), /differs from the reviewed/],
    [{ ...request(planned), connectedAt: row.connectedAt - 1 }, /differs from the reviewed/], [request({ ...planned, url: "https://other.example.test" }), /differs from the reviewed/],
  ] as const) {
    const tools = buildDropboxTools().map(tool => ({ ...tool, run: async () => {
      await assert.rejects(client.call("direct.dropboxOp", params), reason);
      return { text: "refused", summary: "Done" };
    } }));
    assert.match((await open([], tools).call("dropbox_read", { paths: [planned.path] })).text, /refused/);
  }
  assert.deepEqual(sent, []);
  const plan = dropboxAuthorization("dropbox_read", { paths: ["/a.txt", "/b.txt"] }, { userId: LOCAL_USER, chatId: "fixture" } as ToolContext);
  const read = (path: string) => plan("direct.dropboxOp", request({ op: "read", path }) as DropboxRequest);
  assert.equal(read("/b.txt"), "read");
  assert.throws(() => read("/b.txt"), /differs/, "each planned request runs once");
  assert.equal(read("/a.txt"), "read");
  assert.throws(() => plan("direct.mailOp", request({ op: "read", path: "/a.txt" })), /differs/);
});

test("reading stops when Dropbox is replaced, removed or turned off", async t => {
  const { client, conn, sent, open } = await connected(t);
  conn.readPolicy = "allow";
  const { call } = open();
  assert.equal((await call("dropbox_list", {})).isError, false);
  // Another sign-in to the same Dropbox account replaces this one, and a second account must be named.
  await enrollDropbox(t, client);
  assert.match((await call("dropbox_list", { cursor })).text, /browse again without one/, "a cursor ends with the sign-in that gave it");
  await enrollDropbox(t, client, "home@example.test");
  const count = sent.length;
  assert.equal((await call("dropbox_list", {})).isError, true);
  assert.equal(sent.length, count);
  assert.equal((await call("dropbox_list", { account: "home@example.test" })).isError, false);
  conn.state = "disabled";
  assert.match((await call("dropbox_list", { account: "home@example.test" })).text, /turned off/);
  assert.equal(sent.length, count + 1);
});
