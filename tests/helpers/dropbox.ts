import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { TestContext } from "node:test";
import { withChatDispatch, type BrokerClient } from "../../server/broker/client.ts";
import { Dropbox, type DropboxTokens } from "../../server/broker/dropbox.ts";
import { buildDropboxTools } from "../../server/connectors/direct/dropbox.ts";
import { clearDropboxCaches } from "../../server/connectors/direct/dropbox-tools.ts";
import { syncDirectAccountsFromBroker, syncDirectConnections } from "../../server/connectors/direct/store.ts";
import type { ToolSpec } from "../../server/core/tools.ts";
import { RunSession } from "../../server/engine/session.ts";
import { LOCAL_USER, resetUser, user } from "../../server/store/db.ts";
import type { ApprovalPart, Chat } from "../../shared/types.ts";
import { startTestBroker, type TestBrokerOptions } from "./broker-harness.ts";
import { waitsForApproval } from "./wait-for-approval.ts";

export const dropboxRootId = "3235641";
export const dropboxToken = "sl.u.fixture-access";

/** Stages the output of the separately tested sign-in, then activates it through the real broker. */
export async function enrollDropbox(t: TestContext, client: BrokerClient, email = "work@example.test", fields: Partial<DropboxTokens> = {}) {
  const take = t.mock.method(Dropbox.prototype, "take", () => ({ email, dropbox: {
    clientId: "fixturedropbox1", accountId: "dbid:" + email, accessToken: dropboxToken, refreshToken: "fixture-refresh",
    expiresAt: Date.now() + 14_400_000, root: dropboxRootId, home: dropboxRootId, ...fields,
  } }));
  const row = await client.call<{ id: string; connectedAt: number }>("direct.dropboxActivate", { id: "fixture" });
  take.mock.restore();
  await syncDirectAccountsFromBroker();
  syncDirectConnections(LOCAL_USER, "dropbox");
  return row;
}

type Answer = boolean | "always";
/** Real chats, permissions and broker. Only Dropbox itself is answered by `providerFetch`. */
export async function dropboxChats(t: TestContext, providerFetch: typeof fetch, fields: Partial<DropboxTokens> = {},
  reviewPermissionForTest?: TestBrokerOptions["reviewPermissionForTest"]) {
  resetUser(LOCAL_USER);
  clearDropboxCaches();
  const harness = startTestBroker({ classifyDisclosureForTest: async () => "low", providerFetch, reviewPermissionForTest });
  t.after(() => harness.close());
  const row = await enrollDropbox(t, harness.client, undefined, fields);
  const conn = user(LOCAL_USER).connections.find(c => c.app === "dropbox")!;
  let serial = 0;
  const open = (privateSources: string[] = [], specs: ToolSpec[] = buildDropboxTools()) => {
    const chat: Chat = { id: "dropbox-" + ++serial, title: "Fixture", createdAt: 1, updatedAt: 1, projectId: null, model: null, running: false,
      waiting: null, pinned: false, memoryPaused: true, preview: "", privateSources };
    user(LOCAL_USER).chats.push(chat);
    const run = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt-5", name: "GPT-5" }, specs, {});
    t.after(() => run.stop());
    const cards = () => run.current.parts?.filter((p): p is ApprovalPart => p.type === "approval") ?? [];
    let calls = 0;
    const call = (name: string, args: Record<string, unknown>, approve: Answer = true, via: "click" | "voice" = "click", before?: (card: ApprovalPart) => void) =>
      withChatDispatch(chat.id, async () => {
        const work = run.callTool("call-" + ++calls, name, args, AbortSignal.timeout(8000));
        while (await waitsForApproval(run, work)) {
          const card = cards().find(p => p.status === "pending");
          assert.ok(card);
          before?.(card);
          if (via === "voice") assert.equal(run.decide({ partId: card.id, decision: "approve", via, always: true }), false, "a spoken answer saves nothing");
          const { changeAccess } = card;
          const always = approve === "always" && card.kind !== "read";
          if (always && changeAccess) harness.broker["transactions"].grants.changes.card(
            { partId: card.id, decision: "approve", always, via, changeAccess }, () => true)?.();
          assert.ok(run.decide({ partId: card.id, decision: approve ? "approve" : "deny", via, ...(always ? { always, ...(changeAccess ? { changeAccess } : {}) } : {}) }));
        }
        return work;
      });
    return { chat, call, cards };
  };
  return { ...harness, row, conn, open };
}

type Item = { ".tag": "file" | "folder"; path: string; id: string; content: string; revs: { rev: string; content: string; modified: string }[]; sharedId?: string; extra: Record<string, unknown> };
export interface DropboxSent { route: string; args: Record<string, unknown>; bytes?: string }

/** A small Dropbox with the published request and reply shapes. It refuses what Dropbox refuses, such as an old version. */
export function fakeDropbox() {
  const items = new Map<string, Item>();
  const gone = new Map<string, Item>();
  const links = new Map<string, { id: string; url: string; access: string; audience: string; canRevoke: boolean }>();
  const members = new Map<string, { email: string; access: string }[]>();
  const sent: DropboxSent[] = [];
  /** Answers one route in another way, once or always. */
  const special = new Map<string, (sent: DropboxSent) => Response | undefined>();
  let serial = 0;
  const next = () => ++serial;
  const error = (summary: string, status = 409) => {
    const tags = summary.split("/");
    const nested = (rest: string[]): object => rest.length > 1 ? { ".tag": rest[0], [rest[0]!]: nested(rest.slice(1)) } : { ".tag": rest[0] };
    return Response.json({ error_summary: summary + "/..", error: nested(tags) }, { status });
  };
  const get = (path: unknown) => typeof path !== "string" ? undefined : path.startsWith("id:") ? [...items.values()].find(item => item.id === path) : items.get(path.toLowerCase());
  const parents = (path: string) => path.split("/").slice(1, -1).map((_, index, all) => "/" + all.slice(0, index + 1).join("/"));
  const holder = (path: string) => parents(path).reverse().map(get).find(item => item?.sharedId)?.sharedId;
  const show = (item: Item) => {
    const parent = holder(item.path);
    const common = { name: item.path.split("/").at(-1), id: item.id, path_lower: item.path.toLowerCase(), path_display: item.path };
    const current = item.revs.at(-1);
    if (item[".tag"] === "folder") return { ...common, ...(parent || item.sharedId ? { sharing_info: { read_only: false, traverse_only: false, no_access: false,
      ...(parent ? { parent_shared_folder_id: parent } : {}), ...(item.sharedId ? { shared_folder_id: item.sharedId } : {}) } } : {}), ...item.extra };
    return { ...common, client_modified: current!.modified, server_modified: current!.modified, rev: current!.rev, size: Buffer.byteLength(item.content),
      is_downloadable: true, content_hash: createHash("sha256").update(item.content).digest("hex"), has_explicit_shared_members: Boolean(members.get(item.id)?.length),
      ...(parent ? { sharing_info: { read_only: false, parent_shared_folder_id: parent, modified_by: "dbid:fixture-other" } } : {}), ...item.extra };
  };
  const tagged = (item: Item) => ({ ".tag": item[".tag"], ...show(item) });
  const version = (content: string) => ({ rev: (0xa1c10ce0d000 + next()).toString(16), content, modified: `2026-05-${String(10 + serial % 18).padStart(2, "0")}T15:50:38Z` });
  const add = (path: string, tag: Item[".tag"], content = "", extra: Partial<Item> = {}) => {
    for (const parent of parents(path)) if (!get(parent)) add(parent, "folder");
    const item: Item = { ".tag": tag, path, id: "id:fixture_" + next(), content, revs: tag === "file" ? [version(content)] : [], extra: {}, ...extra };
    items.set(path.toLowerCase(), item);
    return item;
  };
  const edit = (item: Item, content: string) => { item.content = content; item.revs.push(version(content)); };
  const inside = (path: string) => [...items.values()].filter(item => (item.path + "/").toLowerCase().startsWith(path.toLowerCase() + "/"));
  const link = (row: { url: string; access: string; audience: string; canRevoke: boolean }) => ({ ".tag": "file", url: row.url, name: "fixture",
    link_permissions: { can_revoke: row.canRevoke, resolved_visibility: { ".tag": row.audience === "team" ? "team_only" : row.audience },
      effective_audience: { ".tag": row.audience }, link_access_level: { ".tag": row.access }, require_password: false } });
  const person = (email: string) => ({ account_id: "dbid:" + email, email, display_name: email.split("@")[0], same_team: false });

  const routes: Record<string, (args: Record<string, unknown>, bytes: string) => unknown> = {
    "files/get_metadata": args => { const item = get(args.path); return item ? tagged(item) : error("path/not_found"); },
    "files/list_folder": args => ({ cursor: "fixture-cursor", has_more: false, entries: [
      ...[...items.values()].filter(item => parents(item.path).at(-1)?.toLowerCase() === String(args.path).toLowerCase() || (args.path === "" && !parents(item.path).length)).map(tagged),
      ...(args.include_deleted ? [...gone.values()].map(item => ({ ".tag": "deleted", name: item.path.split("/").at(-1), path_lower: item.path.toLowerCase(), path_display: item.path })) : []),
    ] }),
    "files/list_revisions": args => {
      const item = get(args.path) ?? gone.get(String(args.path).toLowerCase());
      if (!item) return error("path/not_found");
      return { is_deleted: !get(args.path), has_more: false, entries: [...item.revs].reverse().map(row => ({ name: item.path.split("/").at(-1), id: item.id, rev: row.rev, size: Buffer.byteLength(row.content), client_modified: row.modified, server_modified: row.modified })) };
    },
    "files/create_folder_v2": args => get(args.path) ? error("path/conflict/folder") : { metadata: show(add(String(args.path), "folder")) },
    "files/upload": (args, bytes) => {
      const item = get(args.path), mode = args.mode as string | { update?: string };
      if (item?.[".tag"] === "folder") return error("path/conflict/folder");
      if (typeof mode === "object" ? item?.revs.at(-1)?.rev !== mode.update : item) return error("path/conflict/file");
      if (item) edit(item, bytes);
      return show(item ?? add(String(args.path), "file", bytes));
    },
    "files/delete_v2": args => {
      const item = get(args.path);
      if (!item) return error("path_lookup/not_found");
      if (args.parent_rev && item.revs.at(-1)?.rev !== args.parent_rev) return error("path_write/conflict/file");
      const metadata = tagged(item);
      for (const row of inside(item.path)) { items.delete(row.path.toLowerCase()); gone.set(row.path.toLowerCase(), row); }
      return { metadata };
    },
    ...Object.fromEntries(["move_v2", "copy_v2"].map(route => ["files/" + route, (args: Record<string, unknown>) => {
      const from = get(args.from_path), to = String(args.to_path);
      if (!from) return error("from_lookup/not_found");
      if (get(to)) return error("to/conflict/file");
      for (const row of inside(from.path)) {
        if (route === "move_v2") items.delete(row.path.toLowerCase());
        const { [".tag"]: tag, content, path, id, revs, sharedId, extra } = row;
        add(to + path.slice(from.path.length), tag, content, route === "move_v2" ? { id, revs, sharedId, extra } : {});
      }
      return { metadata: tagged(get(to)!) };
    }])),
    "files/restore": args => {
      const path = String(args.path), item = get(path) ?? gone.get(path.toLowerCase());
      const old = item?.revs.find(row => row.rev === args.rev);
      if (!item || !old) return error("invalid_revision");
      gone.delete(path.toLowerCase());
      items.set(path.toLowerCase(), item);
      edit(item, old.content);
      return show(item);
    },
    "sharing/list_shared_links": args => ({ has_more: false, links: [...links.values()].filter(row => row.id === args.path).map(link) }),
    "sharing/create_shared_link_with_settings": args => {
      const settings = args.settings as { audience: { ".tag": string }; access: { ".tag": string } };
      const url = `https://www.dropbox.com/scl/fi/fixture${next()}/item?rlkey=fixture&dl=0`;
      const row = { id: String(args.path), url, access: settings.access[".tag"], audience: settings.audience[".tag"], canRevoke: true };
      links.set(url, row);
      return link(row);
    },
    "sharing/revoke_shared_link": args => links.delete(String(args.url)) ? null : error("shared_link_not_found"),
    "sharing/share_folder": args => { const item = get(args.path)!; item.sharedId = String(84528192421 + next()); return { ".tag": "complete", shared_folder_id: item.sharedId, name: "fixture" }; },
    "sharing/add_folder_member": args => {
      const list = args.members as { member: { email: string }; access_level: { ".tag": string } }[];
      members.set(String(args.shared_folder_id), [...members.get(String(args.shared_folder_id)) ?? [], ...list.map(row => ({ email: row.member.email, access: row.access_level[".tag"] }))]);
      return null;
    },
    "sharing/add_file_member": args => {
      const list = args.members as { email: string }[], access = (args.access_level as { ".tag": string })[".tag"];
      members.set(String(args.file), [...members.get(String(args.file)) ?? [], ...list.map(row => ({ email: row.email, access }))]);
      return list.map(member => ({ member, result: { ".tag": "success", success: { ".tag": access } } }));
    },
    "sharing/remove_folder_member": args => {
      const id = String(args.shared_folder_id), { email } = args.member as { email: string };
      members.set(id, (members.get(id) ?? []).filter(row => row.email !== email));
      return { ".tag": "async_job_id", async_job_id: "fixture-job" };
    },
    "sharing/remove_file_member_2": args => {
      const id = String(args.file), { email } = args.member as { email: string }, list = members.get(id) ?? [];
      if (!list.some(row => row.email === email)) return { ".tag": "member_error", member_error: { ".tag": "no_explicit_access" } };
      members.set(id, list.filter(row => row.email !== email));
      return { ".tag": "success", success: {} };
    },
    "sharing/unshare_file": args => { members.delete(String(args.file)); return null; },
    "sharing/unshare_folder": args => {
      const item = [...items.values()].find(row => row.sharedId === args.shared_folder_id)!;
      members.delete(item.sharedId!);
      delete item.sharedId;
      return { ".tag": "async_job_id", async_job_id: "fixture-job" };
    },
    "sharing/check_job_status": () => ({ ".tag": "complete" }),
    ...Object.fromEntries(["sharing/list_file_members", "sharing/list_folder_members"].map(route => [route, (args: Record<string, unknown>) => ({
      users: (members.get(String(args.file ?? args.shared_folder_id)) ?? []).map(row => ({ access_type: { ".tag": row.access }, user: person(row.email), is_inherited: false, permissions: [] })), groups: [], invitees: [],
    })])),
  };
  const answer: typeof fetch = async (input, init) => {
    const url = String(input), headers = new Headers(init?.headers);
    assert.equal(init?.method, "POST");
    assert.equal(headers.get("authorization"), "Bearer " + dropboxToken);
    const route = url.split("/2/")[1]!, content = url.startsWith("https://content.dropboxapi.com/2/");
    assert.ok(content || url.startsWith("https://api.dropboxapi.com/2/"), url);
    const args = JSON.parse(content ? headers.get("dropbox-api-arg")! : String(init.body)) as Record<string, unknown>;
    const bytes = route === "files/upload" ? Buffer.from(init.body as Uint8Array).toString() : undefined;
    if (bytes !== undefined) assert.equal(headers.get("content-type"), "application/octet-stream");
    const row = { route, args, ...(bytes === undefined ? {} : { bytes }) };
    sent.push(row);
    const reply = special.get(route)?.(row);
    if (reply) return reply;
    if (route === "files/download") return new Response([...items.values()].find(item => "rev:" + item.revs.at(-1)?.rev === args.path)?.content);
    assert.ok(routes[route], route);
    const result = routes[route](args, bytes ?? "");
    return result instanceof Response ? result : Response.json(result);
  };
  const reads = /get_metadata|list_|\/download|check_/;
  return { answer, sent, special, error, items, links, members, get, add, edit,
    /** What reached Dropbox apart from looking. */
    changes: () => sent.filter(row => !reads.test(row.route)) };
}
