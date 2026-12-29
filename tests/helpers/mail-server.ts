// A mail server on this computer, so the IMAP client is the real one and only the mail is made up.
import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { ImapFlow } from "imapflow";
import { buildImapOptions } from "../../server/broker/direct-mail-transport.ts";

/** What a message is made of, as the server says it, and what each part holds. */
export interface Letter { made: string; parts: Record<string, string | Buffer> }
/** The headers of a message that is a single text, as its structure has them. */
function mimeOf(made: string) {
  const [, kind = "PLAIN", charset = "utf-8", encoding = "7BIT"] = /^\("TEXT" "(\w+)" \("CHARSET" "([^"]+)".*?\) NIL NIL "([\w-]+)"/.exec(made) ?? [];
  return `Content-Type: text/${kind.toLowerCase()}; charset=${charset}\r\nContent-Transfer-Encoding: ${encoding}\r\n\r\n`;
}
/** A mail server on this computer with `count` messages. It answers a search on one line, as many do. `changes`: it counts them, as RFC 7162 says. */
export async function mailServer(t: TestContext, count: number, letters: readonly Letter[] = [], refuses?: RegExp, changes?: { now: number }) {
  const first = 1_200_000, asked: string[] = [];
  const row = (seq: number, made = "") => `* ${seq} FETCH (UID ${first + seq} FLAGS (${seq % 2 ? "" : "\\Seen"}) INTERNALDATE "25-Dec-2026 09:30:00 +0000" ` +
    `ENVELOPE ("Fri, 25 Dec 2026 09:30:00 +0000" "Mail ${seq}" (("Ana" NIL "ana" "example.test")) NIL NIL (("Me" NIL "me" "example.test")) NIL NIL NIL "<${seq}@example.test>")${made})\r\n`;
  const said = (seq: number, items: string): Buffer => {
    const { made, parts } = letters[seq - 1] ?? { made: "NIL", parts: {} }, places = [...items.matchAll(/BODY\.PEEK\[(TEXT|HEADER|[\d.]+?)(\.MIME)?\](?:<0\.(\d+)>)?/gi)];
    if (!places.length) return Buffer.from(items.includes("BODYSTRUCTURE") && !items.includes("ENVELOPE") ? `* ${seq} FETCH (UID ${first + seq} BODYSTRUCTURE ${made})\r\n` : row(seq, items.includes("BODYSTRUCTURE") ? ` BODYSTRUCTURE ${made}` : ""));
    const answers = places.flatMap(([, name = "", mime, limit]) => {
      const bytes = mime || name === "HEADER" ? Buffer.from(mimeOf(made)) : Buffer.from(parts[name === "TEXT" ? "1" : name] ?? "").subarray(0, Number(limit ?? Infinity));
      return [Buffer.from(` BODY[${name}${mime ?? ""}]${limit ? "<0>" : ""} {${bytes.length}}\r\n`), bytes];
    });
    return Buffer.concat([Buffer.from(`* ${seq} FETCH (UID ${first + seq} RFC822.SIZE 100`), ...answers, Buffer.from(")\r\n")]);
  };
  const server = createServer(socket => {
    socket.on("error", () => {}).write(`* OK [CAPABILITY IMAP4rev1${changes ? " CONDSTORE" : ""}] Ready\r\n`);
    createInterface(socket).on("line", line => {
      const [tag, command = "", ...rest] = line.split(" "), what = command === "UID" ? "UID " + rest.shift() : command;
      if (/SEARCH|FETCH/.test(what)) asked.push(`${what} ${rest.join(" ")}`);
      if (refuses?.test(line)) { socket.write(`${tag} NO Not here\r\n`); return; }
      if (what === "CAPABILITY") socket.write(`* CAPABILITY IMAP4rev1${changes ? " CONDSTORE" : ""}\r\n`);
      else if (what === "SELECT" || what === "EXAMINE") socket.write(`* ${count} EXISTS\r\n* 0 RECENT\r\n* FLAGS (\\Seen)\r\n* OK [UIDVALIDITY 7] Ok\r\n* OK [UIDNEXT ${first + count + 1}] Ok\r\n${changes ? `* OK [HIGHESTMODSEQ ${changes.now}] Ok\r\n` : ""}`);
      else if (what === "UID SEARCH") socket.write("* SEARCH " + Array.from({ length: count }, (_, index) => first + index + 1).join(" ") + "\r\n");
      else if (what.endsWith("FETCH")) for (const range of rest[0]!.split(",")) {
        const [from = 0, to = from] = range.split(":").map(end => end === "*" ? count : Number(end) - (what === "FETCH" ? 0 : first));
        for (let seq = from; seq <= to; seq++) socket.write(said(seq, rest.slice(1).join(" ")));
      }
      else if (what === "LOGOUT") socket.write("* BYE Bye\r\n");
      socket.write(`${tag} OK Done\r\n`);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  // The limits are the ones the app uses. Only the way to the server differs.
  const client = new ImapFlow({ ...buildImapOptions("imap-mail", { app: "imap-mail", id: "fixture", connectedAt: 1, email: "me@example.test", password: "fixture-password",
    mailProvider: "custom", imapHost: "imap.example.test", smtpHost: "smtp.example.test" }), host: "127.0.0.1", port, secure: false, doSTARTTLS: false });
  client.on("error", () => {});
  t.after(() => client.close());
  await client.connect();
  return { client, asked };
}
