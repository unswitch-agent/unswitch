// Pictures a message points to come through the vault, one request at a time, and only pictures come back.
import assert from "node:assert/strict";
import { it } from "node:test";
import { publicPicture } from "../server/broker/mail-pictures.ts";
import { pictureKind } from "../server/files/picture-kind.ts";

type Send = NonNullable<Parameters<typeof publicPicture>[4]>;
type Answer = Awaited<ReturnType<Send>>;
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
const answer = (body: Buffer | string, over: Partial<Answer> = {}): Answer => ({ status: 200, contentType: "image/png", location: null, bodyBase64: Buffer.from(body).toString("base64"), ...over });

/** Looks a picture up on a pretend web. `web` answers by address. */
async function look(url: string, web: Record<string, Answer>, allowed: (url: string) => boolean = () => true) {
  const asked: { url: string; headers: string }[] = [];
  const send: Send = async (_dir, request, _signal, check) => {
    check?.();
    asked.push({ url: request.url, headers: JSON.stringify(request.headers).toLowerCase() });
    return web[request.url] ?? answer("", { status: 404 });
  };
  const picture = await publicPicture("/unused", url, allowed, AbortSignal.timeout(5_000), send).catch((err: Error) => err.message);
  return { picture, asked };
}

it("brings back a picture and says nothing about who asked", async () => {
  const { picture, asked } = await look("https://news.example.com/a.png", { "https://news.example.com/a.png": answer(png) });
  assert.deepEqual(picture, { type: "image/png", data: png.toString("base64") });
  assert.equal(asked.length, 1);
  assert.doesNotMatch(asked[0]?.headers ?? "", /cookie|referer|authorization/);
});

it("goes by the bytes, whatever the server calls them", async () => {
  for (const body of ["<svg onload='x()'></svg>", "<html></html>", ""]) assert.equal((await look("https://news.example.com/a.png", { "https://news.example.com/a.png": answer(body) })).picture, null);
  assert.equal((await look("https://news.example.com/gone.png", {})).picture, null);
  const kinds = { "image/jpeg": Buffer.from([0xff, 0xd8, 0xff, 0xe0]), "image/gif": Buffer.from("GIF89a.."), "image/webp": Buffer.from("RIFF0000WEBPVP8 "), "image/avif": Buffer.from("0000ftypavif") };
  for (const [kind, bytes] of Object.entries(kinds)) assert.equal(pictureKind(bytes), kind);
});

it("follows a few redirects, and checks each address again", async () => {
  const to = (location: string) => answer("", { status: 302, location });
  const web = { "https://news.example.com/a": to("/b"), "https://news.example.com/b": to("https://pictures.example.net/c.png"), "https://pictures.example.net/c.png": answer(png) };
  const { picture, asked } = await look("https://news.example.com/a", web);
  assert.ok(typeof picture === "object" && picture);
  assert.deepEqual(asked.map(({ url }) => url), Object.keys(web));
  const stopped = await look("https://news.example.com/a", web, url => !url.includes("example.net"));
  assert.match(String(stopped.picture), /web rule/);
  assert.equal(stopped.asked.length, 2, "nothing is sent to an address a rule blocks");
  const circle = await look("https://news.example.com/a", { "https://news.example.com/a": to("/a") });
  assert.deepEqual([circle.picture, circle.asked.length], [null, 4]);
});
