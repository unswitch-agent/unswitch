// Changes run through real chats, saved permissions and the broker. Dropbox itself is a small simulation with its published shapes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { changeDropbox } from "../server/broker/dropbox-changes.ts";
import { DropboxSession } from "../server/broker/dropbox-api.ts";
import { inspectDropbox } from "../server/broker/dropbox-files.ts";
import { buildDropboxTools, dropboxAuthorization } from "../server/connectors/direct/dropbox.ts";
import { checkedDropboxRequest, dropboxPaths, dropboxScopes, type DropboxChange, type DropboxChangeRequest, type DropboxPlace } from "../server/connectors/direct/dropbox-protocol.ts";
import type { ToolContext } from "../server/core/tools.ts";
import { storeChatFile } from "../server/store/chat-files.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import type { ApprovalPart } from "../shared/types.ts";
import { dropboxChats, dropboxRootId, dropboxToken, enrollDropbox, fakeDropbox } from "./helpers/dropbox.ts";

const account = { accountId: "dir_fixture", connectedAt: 1 };
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const field = (card: ApprovalPart, label: string) => card.fields.find(row => row.label === label)?.value;

/** The broker's part alone: look, then change what was looked at. */
function unit(roots = { root: dropboxRootId, home: dropboxRootId }) {
  const dropbox = fakeDropbox();
  const session = new DropboxSession(dropbox.answer, { token: dropboxToken, ...roots }, AbortSignal.timeout(20_000));
  const inspect = (path: string) => inspectDropbox(session, path);
  const prepare = async (change: DropboxChange) => checkedDropboxRequest({ ...account, ...change,
    reviewed: await Promise.all(dropboxPaths(change).map(inspect)) }) as DropboxChangeRequest;
  return { ...dropbox, session, inspect, prepare, run: async (change: DropboxChange) => changeDropbox(session, await prepare(change)),
    apply: (request: DropboxChangeRequest) => changeDropbox(session, request) };
}
const text = (path: string, value: string): DropboxChange => ({ op: "upload", path, data: Buffer.from(value).toString("base64"), sha256: sha256(value) });

test("a place names the shared folder around it, also for something new", async () => {
  const { add, inspect, sent } = unit();
  const file = add("/Notes/plan.md", "file", "one");
  const look = async (path: string) => { sent.length = 0; return inspect(path); };
  assert.deepEqual(await look("/notes/PLAN.md"), { path: "/Notes/plan.md", kind: "file", id: file.id, rev: file.revs[0]!.rev, size: 3, modified: file.revs[0]!.modified });
  assert.equal(sent.length, 1, "a private item needs one question");
  assert.deepEqual(await look("/notes/new/Deep/file.txt"), { path: "/Notes/new/Deep/file.txt", kind: "none" });
  assert.deepEqual(await look("/Fresh"), { path: "/Fresh", kind: "none" });

  const team = add("/Work/Team", "folder", "", { sharedId: "84528192421" });
  add("/Work/Team/Plans/q3.txt", "file", "q3");
  assert.deepEqual(await look("/Work/Team"), { path: "/Work/Team", kind: "folder", id: team.id, sharedId: "84528192421" }, "only the folder that holds it counts");
  for (const path of ["/work/team/plans/q3.txt", "/work/team/plans", "/work/team/new.txt", "/work/team/a/b/c.txt"]) assert.equal((await look(path)).sharedIn, "/Work/Team", path);
  await assert.rejects(look("/Notes/plan.md/inside.txt"), /is a file/);
  await assert.rejects(look("/" + Array.from({ length: 33 }, () => "a").join("/")), /too many folders/);

  const space = unit({ root: "1", home: "2" });
  space.add("/Alex Fixture", "folder", "", { sharedId: "2" });
  space.add("/Alex Fixture/own.txt", "file", "own");
  space.add("/Everyone/shared.txt", "file", "shared");
  assert.equal((await space.inspect("/Alex Fixture/own.txt")).sharedIn, undefined, "a person's own folder in a team is private");
  assert.equal((await space.inspect("/Alex Fixture/new.txt")).sharedIn, undefined);
  for (const path of ["/Everyone/shared.txt", "/new.txt"]) assert.equal((await space.inspect(path)).sharedIn, "/", "a team's top folder is open to the team");
});

test("each change sends Dropbox exactly the reviewed item and version", async () => {
  const { add, run, changes, get, links } = unit();
  const file = add("/Résumé.txt", "file", "old");
  const rev = file.revs[0]!.rev;
  assert.deepEqual(await run({ op: "createFolder", path: "/Invoices/2026" }), { path: "/Invoices/2026" });
  assert.deepEqual(await run(text("/Invoices/日本.txt", "new")), { path: "/Invoices/日本.txt" });
  assert.deepEqual(await run(text("/résumé.txt", "better")), { path: "/Résumé.txt" });
  const newer = file.revs.at(-1)!.rev;
  assert.deepEqual(await run({ op: "restore", path: "/Résumé.txt", rev }), { path: "/Résumé.txt" });
  assert.equal(get("/résumé.txt")!.content, "old");
  assert.deepEqual(await run({ op: "copy", path: "/Résumé.txt", to: "/Copies/Résumé.txt" }), { path: "/Copies/Résumé.txt" });
  assert.deepEqual(await run({ op: "move", path: "/Invoices", to: "/Archive/Invoices" }), { path: "/Archive/Invoices" });
  assert.equal(get("/archive/invoices/日本.txt")!.content, "new", "a folder moves with its contents");
  const last = file.revs.at(-1)!.rev;
  assert.deepEqual(await run({ op: "delete", path: "/Résumé.txt" }), { path: "/Résumé.txt" });
  assert.deepEqual(await run({ op: "delete", path: "/Archive" }), { path: "/Archive" });
  assert.deepEqual(changes().map(({ route, args, bytes }) => [route.replace("files/", ""), args, ...(bytes === undefined ? [] : [bytes])]), [
    ["create_folder_v2", { path: "/Invoices/2026", autorename: false }],
    ["upload", { path: "/Invoices/日本.txt", mode: "add", autorename: false, strict_conflict: true }, "new"],
    ["upload", { path: "/Résumé.txt", mode: { ".tag": "update", update: rev }, autorename: false, strict_conflict: true }, "better"],
    ["restore", { path: "/Résumé.txt", rev }],
    ["copy_v2", { from_path: "/Résumé.txt", to_path: "/Copies/Résumé.txt", autorename: false }],
    ["move_v2", { from_path: "/Invoices", to_path: "/Archive/Invoices", autorename: false }],
    ["delete_v2", { path: "/Résumé.txt", parent_rev: last }],
    ["delete_v2", { path: "/Archive" }],
  ]);
  assert.notEqual(newer, last);
  assert.equal(links.size, 0);
});

test("a change stops when the item, its version or its readers differ from the review", async () => {
  const { add, edit, prepare, apply, changes, special, error, items } = unit();
  const file = add("/Notes/plan.md", "file", "one");
  const stale = /changed after it was reviewed/;
  const requests = await Promise.all([text("/Notes/plan.md", "two"), { op: "delete", path: "/Notes/plan.md" } as const,
    { op: "move", path: "/Notes/plan.md", to: "/Notes/new.md" } as const, { op: "link", path: "/Notes/plan.md", access: "view", audience: "public" } as const].map(prepare));
  edit(file, "someone else's work");
  for (const request of requests) await assert.rejects(apply(request), stale, request.op);
  // Edited in the instant between the last look and the change: Dropbox itself refuses the old version.
  for (const [change, route] of [[text("/Notes/plan.md", "two"), "files/upload"], [{ op: "delete", path: "/Notes/plan.md" } as const, "files/delete_v2"]] as const) {
    special.set(route, () => { special.delete(route); edit(file, "just now"); return undefined; });
    await assert.rejects(apply(await prepare(change)), stale, route);
  }
  assert.equal(file.content, "just now");
  const created = await prepare(text("/Notes/other.md", "mine"));
  add("/Notes/other.md", "file", "theirs");
  await assert.rejects(apply(created), stale);
  const shared = await prepare({ op: "createFolder", path: "/Notes/Private" });
  items.get("/notes")!.sharedId = "84528192499";
  await assert.rejects(apply(shared), stale, "a folder that became shared has new readers");
  const wrong = await prepare(text("/Notes/data.md", "a"));
  await assert.rejects(apply({ ...wrong, sha256: sha256("b") } as DropboxChangeRequest), /file changed/);
  assert.deepEqual(changes().map(row => row.route), ["files/upload", "files/delete_v2"], "only Dropbox's own two refusals left the broker");

  special.set("files/create_folder_v2", () => error("path/conflict/folder"));
  await assert.rejects(apply(await prepare({ op: "createFolder", path: "/Fresh" })), /already in the way/);
});

test("a change without a clear answer is never called done or repeated", async () => {
  const { add, run, special, error, changes } = unit();
  add("/a.txt", "file", "a");
  const change = { op: "delete", path: "/a.txt" } as const, route = "files/delete_v2";
  const answers: [() => Response, RegExp][] = [
    [() => { throw new Error("socket closed at /a.txt"); }, /did not confirm this change/], [() => new Response("<html>", { status: 502 }), /did not confirm this change/],
    [() => new Response("cut off {"), /did not confirm this change/], [() => new Response(null, { status: 307, headers: { location: "https://other.example.test/" } }), /did not confirm this change/],
    [() => new Response(null, { status: 429, headers: { "retry-after": "9" } }), /in 9 seconds/], [() => error("path_write/team_folder"), /team folder in its own settings/],
    [() => error("path_write/no_write_permission"), /only view/], [() => error("path_write/insufficient_space"), /not enough space/], [() => error("too_many_files"), /too many files/],
    [() => error("path_write/leaked"), /refused this request/], [() => error("other", 403), /does not allow this/],
  ];
  for (const [answer, reason] of answers) {
    special.set(route, answer);
    await assert.rejects(run(change), failure => failure instanceof Error && reason.test(failure.message) && !/leaked|a\.txt/.test(failure.message), String(reason));
  }
  assert.equal(changes().length, answers.length, "each was sent once");
});

test("links reuse what exists, never open wider than asked and are removed one by one", async () => {
  const { add, run, links, changes, special } = unit();
  const { id } = add("/Plan.pdf", "file", "plan");
  const link = (access: "view" | "edit", audience: "public" | "team") => run({ op: "link", path: "/Plan.pdf", access, audience });
  const created = await link("view", "public");
  assert.match(created.link!.url, /^https:\/\/www\.dropbox\.com\//);
  assert.deepEqual([created.link!.access, created.link!.audience], ["view", "public"]);
  assert.deepEqual(changes(), [{ route: "sharing/create_shared_link_with_settings", args: { path: id, settings: { audience: { ".tag": "public" }, access: { ".tag": "viewer" } } } }]);
  assert.deepEqual(await link("view", "public"), created, "the same link comes back");
  await assert.rejects(link("view", "team"), /already has a link with other settings/);
  assert.equal(changes().length, 1);
  await link("edit", "team");
  assert.deepEqual(await run({ op: "unshare", path: "/Plan.pdf", who: "links" }), { path: "/Plan.pdf", removed: 2 });
  assert.equal(links.size, 0);
  await assert.rejects(run({ op: "unshare", path: "/Plan.pdf", who: "links" }), /no link of its own/);

  // Some teams override the audience that was asked for.
  special.set("sharing/create_shared_link_with_settings", () => {
    const url = "https://www.dropbox.com/scl/fi/wide/item?rlkey=fixture";
    links.set(url, { id, url, access: "viewer", audience: "public", canRevoke: true });
    return Response.json({ url, name: "Plan.pdf", link_permissions: { can_revoke: true, effective_audience: { ".tag": "public" }, link_access_level: { ".tag": "viewer" } } });
  });
  await assert.rejects(link("view", "team"), /more people than requested, so it was removed/);
  assert.equal(links.size, 0);
  special.clear();
  links.set("https://www.dropbox.com/fixed", { id, url: "https://www.dropbox.com/fixed", access: "viewer", audience: "public", canRevoke: false });
  const count = changes().length;
  await assert.rejects(run({ op: "unshare", path: "/Plan.pdf", who: "links" }), /cannot remove every link/);
  assert.equal(changes().length, count, "nothing is removed halfway");
});

test("inviting reports each person, and sharing a folder waits for Dropbox", async t => {
  const { add, run, changes, members, special, error, items } = unit();
  const file = add("/Plan.pdf", "file", "plan"), people = ["ana@example.test", "bo@example.test"];
  assert.deepEqual(await run({ op: "invite", path: "/Plan.pdf", access: "edit", people, message: "Here it is" }), { path: "/Plan.pdf" });
  assert.deepEqual(changes()[0], { route: "sharing/add_file_member", args: { file: file.id, access_level: { ".tag": "editor" }, quiet: false, custom_message: "Here it is",
    members: people.map(email => ({ ".tag": "email", email })) } });
  special.set("sharing/add_file_member", () => Response.json([
    { member: { ".tag": "email", email: "Ana@example.test" }, result: { ".tag": "success", success: { ".tag": "viewer" } } },
    { member: { ".tag": "email", email: people[1] }, result: { ".tag": "member_error", member_error: { ".tag": "no_permission" } } },
  ]));
  assert.deepEqual((await run({ op: "invite", path: "/Plan.pdf", access: "view", people })).failed, [{ person: people[1], reason: "Dropbox does not let the connected account make this change." }]);
  special.set("sharing/add_file_member", () => Response.json([]));
  assert.equal((await run({ op: "invite", path: "/Plan.pdf", access: "view", people })).failed?.length, 2, "silence is not success");
  special.clear();
  await run({ op: "unshare", path: "/Plan.pdf", who: people[0]! });
  assert.deepEqual(members.get(file.id)?.map(row => row.email), [people[1]]);
  await assert.rejects(run({ op: "unshare", path: "/Plan.pdf", who: "cy@example.test" }), /comes from a folder above/);
  await run({ op: "unshare", path: "/Plan.pdf", who: "people" });
  assert.equal(members.has(file.id), false);

  add("/Trip/tickets.pdf", "file", "tickets");
  const folder = items.get("/trip")!, start = changes().length;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  const settle = async <T>(work: Promise<T>) => {
    let done = false;
    void work.then(() => { done = true; }, () => { done = true; });
    for (let turn = 0; turn < 4000 && !done; turn++) { await new Promise(setImmediate); t.mock.timers.tick(250); }
    return work;
  };
  let checks = 0;
  special.set("sharing/share_folder", () => Response.json({ ".tag": "async_job_id", async_job_id: "share-job" }));
  special.set("sharing/check_share_job_status", () => {
    if (++checks < 3) return Response.json({ ".tag": "in_progress" });
    folder.sharedId = "84528192777";
    return Response.json({ ".tag": "complete", shared_folder_id: folder.sharedId });
  });
  assert.deepEqual(await settle(run({ op: "invite", path: "/Trip", access: "view", people })), { path: "/Trip" });
  assert.deepEqual([checks, changes().slice(start).map(row => row.route)], [3, ["sharing/share_folder", "sharing/add_folder_member"]]);
  assert.deepEqual(changes().slice(start).map(row => row.args.path ?? row.args.shared_folder_id), [folder.id, "84528192777"]);
  special.set("sharing/check_job_status", () => Response.json({ ".tag": "in_progress" }));
  assert.deepEqual(await settle(run({ op: "unshare", path: "/Trip", who: people[0]! })), { path: "/Trip", pending: true });
  special.set("sharing/check_job_status", () => Response.json({ ".tag": "failed", failed: { ".tag": "remove_folder_member_error", remove_folder_member_error: { ".tag": "folder_owner" } } }));
  await assert.rejects(settle(run({ op: "unshare", path: "/Trip", who: people[1]! })), /owner of a folder/);
  special.set("sharing/check_job_status", () => new Response(null, { status: 503 }));
  await assert.rejects(settle(run({ op: "unshare", path: "/Trip", who: "people" })), /did not confirm this change/);

  add("/Solo/a.txt", "file", "a");
  special.delete("sharing/share_folder");
  special.set("sharing/add_folder_member", () => error("too_many_pending_invites"));
  await assert.rejects(settle(run({ op: "invite", path: "/Solo", access: "view", people })), /unanswered invitations.*now a shared folder, but nobody was invited/);
  await assert.rejects(settle(run({ op: "unshare", path: "/Plan.pdf", who: "links" })), /no link/);
});

test("the request format refuses scripts, loose fields and incomplete reviews", () => {
  const none = (path: string): DropboxPlace => ({ path, kind: "none" }), file = (path: string): DropboxPlace => ({ path, kind: "file", id: "id:a", rev: "a1c10ce0dd78" });
  const valid = (change: DropboxChange, ...reviewed: DropboxPlace[]) => checkedDropboxRequest({ ...account, ...change, reviewed });
  for (const path of ["/run.sh", "/Tools/setup.command", "/.zshrc", "/Project/.git/config", "/a/../b.txt", "/notes\u202Etxt.md", "/.g\u200Bit/config"]) {
    assert.throws(() => valid(text(path, "x"), none(path)), path);
    assert.throws(() => valid({ op: "move", path: "/a.txt", to: path }, file("/a.txt"), none(path)), path);
    assert.throws(() => valid({ op: "copy", path: "/a.txt", to: path }, file("/a.txt"), none(path)), path);
  }
  for (const path of ["/Project/.git", "/Project/.git/hooks", "/.vscode"]) assert.throws(() => valid({ op: "createFolder", path }, none(path)), /app settings/, path);
  for (const path of ["/Project/config", "/Photos ✈"]) assert.ok(valid({ op: "createFolder", path }, none(path)), path);
  assert.ok(valid({ op: "move", path: "/old/run.sh", to: "/new/run.sh" }, file("/old/run.sh"), none("/new/run.sh")), "a script that is already there can be tidied away");
  assert.ok(valid({ op: "delete", path: "/run.sh" }, file("/run.sh")));
  const link = { op: "link", path: "/a.txt", access: "view", audience: "public" } as const, invite = { op: "invite", path: "/a.txt", access: "view", people: ["ana@example.test"] } as const;
  for (const bad of [{ ...link, reviewed: [] }, { ...link }, { ...link, reviewed: [file("/a.txt"), file("/b.txt")] }, { ...link, audience: "everyone", reviewed: [file("/a.txt")] },
    { ...link, access: "owner", reviewed: [file("/a.txt")] }, { ...link, extra: 1, reviewed: [file("/a.txt")] }, { ...link, reviewed: [{ ...file("/a.txt"), note: "x" }] },
    { ...link, path: "", reviewed: [file("/a.txt")] }, { ...invite, people: [], reviewed: [file("/a.txt")] }, { ...invite, people: ["ana@example.test", "ana@example.test"], reviewed: [file("/a.txt")] },
    { ...invite, people: Array.from({ length: 21 }, (_, n) => `p${n}@example.test`), reviewed: [file("/a.txt")] }, { ...invite, people: ["Ana <ana@example.test>"], reviewed: [file("/a.txt")] },
    { ...invite, message: "x".repeat(1001), reviewed: [file("/a.txt")] }, { op: "unshare", path: "/a.txt", who: "everybody", reviewed: [file("/a.txt")] },
    { op: "restore", path: "/a.txt", rev: "latest", reviewed: [file("/a.txt")] }, { op: "move", path: "/a.txt", to: "", reviewed: [file("/a.txt"), none("/b")] }]) {
    assert.throws(() => checkedDropboxRequest({ ...account, ...bad }), JSON.stringify(bad));
  }
  const scopes = (change: DropboxChange, ...reviewed: DropboxPlace[]) => dropboxScopes(valid(change, ...reviewed) as DropboxChangeRequest).map(row => row.effect + " " + row.target);
  assert.deepEqual(scopes(text("/a.txt", "x"), none("/a.txt")), []);
  assert.deepEqual(scopes(text("/T/a.txt", "x"), { ...none("/T/a.txt"), sharedIn: "/T" }), ["changeShared /T"]);
  assert.deepEqual(scopes(text("/a.txt", "x"), { ...file("/a.txt"), hasPeople: true }), ["changeShared /a.txt"], "people invited to one file see its changes");
  assert.deepEqual(scopes({ op: "move", path: "/T/a.txt", to: "/U/a.txt" }, { ...file("/T/a.txt"), sharedIn: "/T" }, { ...none("/U/a.txt"), sharedIn: "/U" }), ["changeShared /T", "changeShared /U"]);
  assert.deepEqual(scopes({ op: "copy", path: "/T/a.txt", to: "/a.txt" }, { ...file("/T/a.txt"), sharedIn: "/T" }, none("/a.txt")), [], "a private copy changes nothing for others");
  assert.deepEqual(scopes({ op: "delete", path: "/T/a.txt" }, file("/T/a.txt")), ["deleteFiles /T"]);
  assert.deepEqual([scopes(link, file("/a.txt")), scopes({ ...link, access: "edit", audience: "team" }, file("/a.txt")), scopes({ ...invite, people: [...invite.people] }, file("/a.txt")),
    scopes({ op: "unshare", path: "/a.txt", who: "links" }, file("/a.txt"))], [["publicViewLink /a.txt"], ["orgEditLink /a.txt"], ["shareRead /a.txt"], ["stopSharing /a.txt"]]);
});

async function connected(t: TestContext) {
  const dropbox = fakeDropbox();
  const chats = await dropboxChats(t, dropbox.answer);
  chats.conn.readPolicy = "allow";
  return { ...chats, ...dropbox };
}

test("a chat reviews each change with its real item, then reports what Dropbox did", async t => {
  const { open, add, get, changes, members } = await connected(t);
  const plan = add("/Notes/plan.md", "file", "one");
  const { call, cards } = open();
  const done = async (name: string, args: Record<string, unknown>, kind: string, action: string, shows: Record<string, string> = {}) => {
    const count = cards().length, before = changes().length;
    const result = await call(name, args, true, "click", () => assert.equal(changes().length, before, name + " waits for the answer"));
    assert.equal(result.isError, false, name + ": " + result.text);
    assert.equal(cards().length, count + 1, name);
    const card = cards().at(-1)!;
    assert.deepEqual([card.kind, field(card, "Action")], [kind, action]);
    for (const [label, value] of Object.entries(shows)) assert.equal(field(card, label), value, name + " " + label);
    assert.doesNotMatch(JSON.stringify([card, result]), /fixture-access|id:fixture/);
    return { card, text: result.text };
  };
  await done("dropbox_create_folder", { path: "Invoices/2026/" }, "write", "Create folder", { Path: "/Invoices/2026" });
  const saved = await done("dropbox_save_file", { path: "/Invoices/2026/march.csv", text: "a,b\n1,2" }, "write", "Save new file");
  assert.equal(saved.card.body, "a,b\n1,2");
  const replaced = await done("dropbox_save_file", { path: "/notes/PLAN.md", text: "two", replace: true }, "write", "Replace file", { Path: "/Notes/plan.md" });
  assert.match(field(replaced.card, "Replaces")!, /^3 B, 2026-05-/);
  const versions = await call("dropbox_versions", { path: "/Notes/plan.md" });
  assert.match(versions.text, new RegExp(`rev: ${plan.revs[1]!.rev} \\| current[\\s\\S]*rev: ${plan.revs[0]!.rev}`));
  await done("dropbox_restore", { path: "/Notes/plan.md", rev: plan.revs[0]!.rev }, "write", "Return file to an earlier version", { "Version from": plan.revs[0]!.modified });
  assert.equal(plan.content, "one");
  await done("dropbox_move", { path: "/Notes/plan.md", to: "/Notes/roadmap.md" }, "write", "Rename file", { "New path": "/Notes/roadmap.md" });
  await done("dropbox_move", { path: "/Notes", to: "/Archive/Notes" }, "write", "Move folder and everything in it");
  await done("dropbox_copy", { path: "/Archive/Notes/roadmap.md", to: "/roadmap.md" }, "write", "Copy file");
  const linked = await done("dropbox_share", { path: "/roadmap.md", link: "anyone" }, "share", "Create a link to this file", { Link: "Anyone with the link", Access: "view" });
  assert.match(linked.text, /https:\/\/www\.dropbox\.com\/scl[\s\S]*anyone with it, with view access/);
  await done("dropbox_share", { path: "/Archive", people: ["Ana@example.test"], access: "edit", message: "Take a look" }, "share", "Share this folder and everything in it", { People: "Ana@example.test".replace("Ana", "ana") });
  assert.deepEqual([...members.values()].flat(), [{ email: "ana@example.test", access: "editor" }]);
  const sharing = await call("dropbox_sharing", { path: "/Archive/Notes/roadmap.md" });
  assert.match(sharing.text, /in the shared folder \/Archive/);
  assert.match((await call("dropbox_sharing", { path: "/Archive" })).text, /ana \| ana@example\.test \| editor/);
  await done("dropbox_stop_sharing", { path: "/Archive", who: "ana@example.test" }, "write", "Remove one person’s access");
  await done("dropbox_stop_sharing", { path: "/roadmap.md", who: "links" }, "write", "Remove every link");
  assert.match((await call("dropbox_sharing", { path: "/roadmap.md" })).text, /Only this account can open it/);
  const deleted = await done("dropbox_delete", { path: "/Archive/Notes/roadmap.md" }, "delete", "Delete file", { "Shared folder": "/Archive" });
  assert.match(deleted.text, /limited time/);
  assert.match((await call("dropbox_list", { path: "/Archive/Notes", deleted: true })).text, /roadmap\.md \| deleted/);
  const old = /rev: (\S+)/.exec((await call("dropbox_versions", { path: "/Archive/Notes/roadmap.md" })).text)![1];
  const back = await done("dropbox_restore", { path: "/Archive/Notes/roadmap.md", rev: old }, "write", "Restore deleted file");
  assert.equal(field(back.card, "Who can see this")?.includes("/Archive"), true, "the readers of the shared folder are named");
  assert.equal(get("/Archive/Notes/roadmap.md")?.content, "one");
});

test("a link that already has a password or an end date is described as it is", async t => {
  const { open, add, changes, special } = await connected(t);
  add("/Plan.pdf", "file", "plan");
  const { call } = open();
  const share = async (found: { password?: boolean; expires?: string }) => {
    special.set("sharing/list_shared_links", () => Response.json({ has_more: false, links: [{ ".tag": "file", url: "https://www.dropbox.com/scl/fi/kept/plan", name: "Plan.pdf",
      ...(found.expires ? { expires: found.expires } : {}),
      link_permissions: { can_revoke: true, effective_audience: { ".tag": "public" }, link_access_level: { ".tag": "viewer" }, require_password: Boolean(found.password) } }] }));
    const result = await call("dropbox_share", { path: "/Plan.pdf", link: "anyone" });
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /fi\/kept\/plan\nIt opens for anyone with it, with view access/);
    return result.text;
  };
  const password = /It has a password, which they need too/, ends = /It ends on 2027-03-01/;
  const both = await share({ password: true, expires: "2027-03-01T10:00:00Z" });
  assert.match(both, password);
  assert.match(both, ends);
  const dated = await share({ expires: "2027-03-01T10:00:00Z" });
  assert.match(dated, ends);
  assert.doesNotMatch(dated, /password/);
  assert.doesNotMatch(await share({}), /password|ends on/);
  assert.deepEqual(changes(), [], "the existing link is not changed");
});

test("with two accounts, a change that names neither asks which one to use", async t => {
  const { open, client, add, sent, conn } = await connected(t);
  add("/a.txt", "file", "a");
  await enrollDropbox(t, client, "home@example.test");
  conn.readPolicy = "allow";
  const { call, cards } = open();
  try {
    const result = await call("dropbox_delete", { path: "/a.txt" });
    assert.equal(result.isError, true);
    assert.match(result.text, /work@example\.test[\s\S]*home@example\.test/);
    assert.deepEqual([sent, cards()], [[], []]);
    assert.equal((await call("dropbox_delete", { path: "/a.txt", account: "home@example.test" })).isError, false);
  } finally { await client.call("direct.clearAll"); }
});

test("declining, spoken answers and read-only access all keep their meaning", async t => {
  const { open, add, changes, conn, sent } = await connected(t);
  add("/a.txt", "file", "a");
  const { call, cards } = open();
  assert.equal((await call("dropbox_delete", { path: "/a.txt" }, false)).isError, true);
  assert.deepEqual(changes(), []);
  assert.equal((await call("dropbox_create_folder", { path: "/Spoken" }, true, "voice")).isError, false);
  assert.deepEqual([changes().length, conn.standing], [1, []], "a spoken yes covers one change");
  assert.equal((await call("dropbox_create_folder", { path: "/Next" }, false)).isError, true);
  assert.equal(cards().length, 3);
  conn.access = "read";
  sent.length = 0;
  const refused = await call("dropbox_delete", { path: "/a.txt" });
  assert.match(refused.text, /read.only/i);
  assert.deepEqual([sent, cards().length], [[], 3], "read-only access asks neither the person nor Dropbox");
});

test("certain problems are explained before anyone is asked", async t => {
  const { open, add, changes } = await connected(t);
  add("/a.txt", "file", "a");
  add("/Folder/b.txt", "file", "b");
  add("/Doc.paper", "file", "p", { extra: { is_downloadable: false } });
  add("/Viewed/c.txt", "file", "c", { extra: { sharing_info: { read_only: true, parent_shared_folder_id: "7" } } });
  const { call, cards } = open();
  for (const [name, args, reason] of [
    ["dropbox_create_folder", { path: "/folder" }, /already exists/], ["dropbox_create_folder", { path: "/" }, /inside Dropbox/],
    ["dropbox_save_file", { path: "/a.txt", text: "x" }, /set replace/], ["dropbox_save_file", { path: "/Folder", text: "x" }, /as a text file/],
    ["dropbox_save_file", { path: "/report.docx", text: "x" }, /use its file_id/], ["dropbox_save_file", { path: "/setup.sh", text: "x" }, /Scripts and app settings/],
    ["dropbox_save_file", { path: "/x.txt" }, /either text or the file_id/], ["dropbox_save_file", { path: "/Doc.paper", text: "x", replace: true }, /only in Dropbox/],
    ["dropbox_save_file", { path: "/Viewed/c.txt", text: "x", replace: true }, /can only view/], ["dropbox_delete", { path: "/Viewed/c.txt" }, /can only view/],
    ["dropbox_delete", { path: "/missing.txt" }, /no file or folder/], ["dropbox_move", { path: "/a.txt", to: "/Folder" }, /Add the item’s name/],
    ["dropbox_move", { path: "/a.txt", to: "/A.txt" }, /capital letters/], ["dropbox_move", { path: "/Folder", to: "/Folder/Inner" }, /inside itself/],
    ["dropbox_copy", { path: "/a.txt", to: "/folder/B.txt" }, /already exists at the new path/], ["dropbox_restore", { path: "/a.txt", rev: "a1c10ce0dfff" }, /does not list that version/],
    ["dropbox_share", { path: "/a.txt" }, /Either invite people or create a link/], ["dropbox_share", { path: "/a.txt", link: "anyone", people: ["ana@example.test"] }, /Either invite/],
    ["dropbox_share", { path: "/a.txt", people: ["Ana"] }, /complete email address/], ["dropbox_stop_sharing", { path: "/a.txt", who: "Ana" }, /complete email address/],
  ] as const) {
    const result = await call(name, args);
    assert.equal(result.isError, true, name);
    assert.match(result.text, reason, name + JSON.stringify(args));
  }
  assert.deepEqual([cards(), changes()], [[], []]);
});

test("an item that changes while its card is open is not touched", async t => {
  const { open, add, edit, changes } = await connected(t);
  const file = add("/a.txt", "file", "a");
  const result = await open().call("dropbox_delete", { path: "/a.txt" }, true, "click", () => edit(file, "new work"));
  assert.equal(result.isError, true);
  assert.match(result.text, /changed/i);
  assert.deepEqual([changes(), file.content], [[], "new work"]);
});

test("routine edits, shared folders and deletion are allowed separately", async t => {
  const { open, add, conn, changes, client } = await connected(t);
  add("/Team", "folder", "", { sharedId: "84528192421" });
  add("/Other", "folder", "", { sharedId: "84528192422" });
  add("/Team/a.txt", "file", "a");
  const run = async (name: string, args: Record<string, unknown>, answer: boolean | "always" = false) => {
    const { call, cards } = open();
    const result = await call(name, args, answer);
    return { asked: cards().length, card: cards()[0], ok: !result.isError, text: result.text };
  };
  const save = (path: string, answer?: boolean | "always") => run("dropbox_save_file", { path, text: "x" }, answer);
  assert.equal((await save("/one.txt", "always")).ok, true);
  assert.deepEqual([await save("/two.txt"), await run("dropbox_move", { path: "/one.txt", to: "/three.txt" })].map(row => [row.asked, row.ok]), [[0, true], [0, true]], "one choice covers private edits");
  const team = await save("/Team/one.txt", "always");
  assert.deepEqual(team.card!.sensitiveScopes, [{ effect: "changeShared", target: "/Team" }]);
  assert.deepEqual([(await save("/Team/two.txt")).asked, (await save("/team/New/three.txt")).asked], [0, 0], "saved for this shared folder");
  assert.equal((await save("/Other/one.txt")).asked, 1, "and for no other one");
  assert.equal((await run("dropbox_move", { path: "/Team/a.txt", to: "/Other/a.txt" })).asked, 1, "both shared folders count");
  const gone = await run("dropbox_delete", { path: "/Team/one.txt" });
  assert.deepEqual([gone.asked, gone.card!.sensitiveScopes], [1, [{ effect: "deleteFiles", target: "/Team" }]]);
  for (const args of [{ link: "anyone" }, { link: "team", access: "edit" }, { people: ["ana@example.test"] }]) assert.equal((await run("dropbox_share", { path: "/two.txt", ...args })).asked, 1);
  const count = changes().length;
  // Another sign-in to the same account starts without the old permissions.
  await enrollDropbox(t, client);
  conn.readPolicy = "allow";
  assert.deepEqual([(await save("/four.txt")).asked, (await save("/Team/four.txt")).asked, changes().length], [1, 1, count]);
});

test("a path that cannot be saved as a destination is reviewed each time", async t => {
  const { open, add, conn } = await connected(t);
  add("/Family 👨‍👩‍👧", "folder", "", { sharedId: "84528192421" });
  const { call, cards } = open();
  const made = await call("dropbox_create_folder", { path: "/Family 👨‍👩‍👧/Trip" });
  assert.equal(made.isError, false, made.text);
  assert.deepEqual([cards().length, cards()[0]!.canAlways, conn.standing], [1, false, []]);
});

test("a chat file keeps its format, and a downloaded one always needs a person", async t => {
  const { open, add, conn, changes, get } = await connected(t);
  conn.access = "write";
  const { chat, call, cards } = open();
  const report = storeChatFile(user(LOCAL_USER), chat.id, "Report.pdf", "application/pdf", Buffer.from("%PDF-1.4 fixture"), "upload");
  assert.match((await call("dropbox_save_file", { path: "/Report.docx", file_id: report.id })).text, /Keep the \.pdf ending/);
  const saved = await call("dropbox_save_file", { path: "/Report.pdf", file_id: report.id });
  assert.equal(saved.isError, false, saved.text);
  assert.equal(get("/Report.pdf")?.content, "%PDF-1.4 fixture");
  const received = storeChatFile(user(LOCAL_USER), chat.id, "Invoice.pdf", "application/pdf", Buffer.from("%PDF-1.4 received"), "connector");
  const before = cards().length;
  assert.equal((await call("dropbox_save_file", { path: "/Invoice.pdf", file_id: received.id })).isError, false);
  const card = cards().at(-1)!;
  assert.deepEqual([cards().length, card.canAlways], [before + 1, false]);
  assert.match(field(card, "File")!, /^Invoice\.pdf \(17 B/);
  assert.equal(changes().length, 2);
  add("/Old.pdf", "file", "old");
  assert.match((await call("dropbox_save_file", { path: "/Old.pdf", file_id: report.id })).text, /set replace/);
});

test("the broker makes only the change that was reviewed, once", async t => {
  const { open, add, row, client, changes, conn } = await connected(t);
  conn.access = "write";
  add("/a.txt", "file", "a");
  const change = { op: "createFolder", path: "/New", reviewed: [{ path: "/New", kind: "none" }] };
  const request = (operation: Record<string, unknown>) => ({ accountId: row.id, connectedAt: row.connectedAt, ...operation });
  await assert.rejects(client.call("direct.dropboxOp", request(change)), /direct connector authorization/);
  const tools = buildDropboxTools().map(tool => ({ ...tool, run: async () => {
    for (const other of [{ ...change, path: "/Else" }, { ...change, reviewed: [{ path: "/New", kind: "none", sharedIn: "/Team" }] }, { op: "delete", path: "/New", reviewed: change.reviewed }]) {
      await assert.rejects(client.call("direct.dropboxOp", request(other)), /differs from the reviewed/);
    }
    return { text: "refused", summary: "Done" };
  } }));
  assert.match((await open([], tools).call("dropbox_create_folder", { path: "/New" })).text, /refused/);
  assert.deepEqual(changes(), []);
  const ctx = { userId: LOCAL_USER, chatId: "fixture", reviewedTarget: JSON.stringify({ change: "", places: change.reviewed }) } as ToolContext;
  const looking = dropboxAuthorization("dropbox_create_folder", { path: "/New" }, ctx, true), changing = dropboxAuthorization("dropbox_create_folder", { path: "/New" }, ctx);
  assert.equal(looking("direct.dropboxOp", request({ op: "inspect", path: "/New" })), "read");
  assert.throws(() => looking("direct.dropboxOp", request(change)), /differs/, "looking cannot change anything");
  assert.equal(changing("direct.dropboxOp", request(change)), "write");
  assert.throws(() => changing("direct.dropboxOp", request(change)), /differs/);
});

test("a change follows a new team root only after looking again", async t => {
  const dropbox = fakeDropbox();
  dropbox.add("/a.txt", "file", "a");
  let root = dropboxRootId;
  const { open, conn } = await dropboxChats(t, async (url, init) => {
    if (JSON.parse(new Headers(init?.headers).get("dropbox-api-path-root")!).root === root) return dropbox.answer(url, init);
    return Response.json({ error_summary: "invalid_root/..", error: { ".tag": "invalid_root", invalid_root: { ".tag": "team", root_namespace_id: root, home_namespace_id: "8", home_path: "/Alex Fixture" } } }, { status: 422 });
  });
  conn.readPolicy = "allow";
  const { call } = open();
  // The team appears while the card is open. The same path now lies in the team's folder, so its readers differ.
  const result = await call("dropbox_delete", { path: "/a.txt" }, true, "click", () => { root = "7"; });
  assert.match(result.text, /changed/i);
  assert.deepEqual(dropbox.changes(), []);
  const again = await call("dropbox_create_folder", { path: "/New" }, true, "click", card => assert.deepEqual(card.sensitiveScopes, [{ effect: "changeShared", target: "/" }]));
  assert.equal(again.isError, false, again.text);
  assert.equal(dropbox.changes().length, 1);
});

test("private text from another source is named on the card before it reaches Dropbox", async t => {
  const { open, conn } = await connected(t);
  conn.access = "write";
  const { call, cards } = open(["notes"]);
  assert.equal((await call("dropbox_save_file", { path: "/summary.md", text: "From my notes" }, false)).isError, true);
  assert.equal(cards().length, 1, "allowed edits still ask when the chat has read something private");
  assert.equal(cards()[0]!.body, "From my notes");
  assert.equal(user(LOCAL_USER).connections.find(c => c.app === "dropbox")!.access, "write");
});
