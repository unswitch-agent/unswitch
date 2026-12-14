// A single offline invocation of the verified npm bundle. Only this module
// runs in the egress sandbox. No host profile mount, subprocess or direct HTTP.
// Keep the CLI's synchronous session, confirmation and audit files in memory.
import { registerHooks } from "node:module";
import { createInterface } from "node:readline";

const root = "/uber";
const files = new Map();
const requests = new Map();
const write = process.stdout.write.bind(process.stdout);
const send = value => write(JSON.stringify(value) + "\n");
let sequence = 0;

// The verified bundle imports precisely these named functions from node:fs.
// Resolve that dependency only for the bundle, leaving Node itself untouched.
export const chmodSync = () => undefined;
export const mkdirSync = () => undefined;
export const existsSync = file => files.has(file);
export const readdirSync = dir => [...files.keys()].filter(k => k.startsWith(dir + "/")).map(k => k.slice(dir.length + 1));
export const readFileSync = file => {
  if (!files.has(file)) throw new Error("Missing Uber file.");
  return files.get(file);
};
export const writeFileSync = (file, value) => files.set(file, value);
export const appendFileSync = (file, value) => files.set(file, (files.get(file) ?? "") + value);
export const rmSync = file => files.delete(file);
export const renameSync = (from, to) => {
  files.set(to, readFileSync(from));
  files.delete(from);
};

async function invoke({ bundle, args, profile, key, session, pending }) {
  const sessionPath = root + "/profiles/" + profile + "/session.enc";
  files.set(sessionPath, session);
  if (pending) files.set(root + "/pending/" + pending.token + ".json", JSON.stringify(pending));
  process.env.UBER_HOME = root;
  process.env.UBER_SESSION_KEY = key;
  const source = "data:text/javascript;base64," + bundle;
  registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === source && specifier === "node:fs") return { url: import.meta.url, shortCircuit: true };
      return next(specifier, context);
    },
  });
  globalThis.fetch = async (url, init) => {
    const id = ++sequence;
    const result = new Promise(resolve => requests.set(id, resolve));
    send({ id, url, body: init.body, cookie: init.headers.cookie });
    const { status, body, cookies } = await result;
    return new Response(body, { status, headers: cookies.map(cookie => ["set-cookie", cookie]) });
  };
  let output = "";
  process.stdout.write = chunk => {
    output += chunk;
    return true;
  };
  const { main } = await import(source);
  const code = await main(args);
  const envelope = JSON.parse(output);
  if (envelope.ok !== (code === 0)) throw new Error("Inconsistent CLI exit.");
  const token = envelope.result?.confirmToken;
  const record = token && files.get(root + "/pending/" + token + ".json");
  send({ envelope, session: files.get(sessionPath), pending: record ? JSON.parse(record) : undefined });
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let started = false;
lines.on("line", line => {
  const message = JSON.parse(line);
  if (!started) {
    started = true;
    void invoke(message).catch(() => { process.exitCode = 1; }).finally(() => {
      lines.close();
      process.stdin.destroy();
    });
  } else {
    const resolve = requests.get(message.id);
    requests.delete(message.id);
    resolve(message);
  }
});
