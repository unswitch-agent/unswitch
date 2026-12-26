// Start-up bootstrap. Plain JavaScript on purpose: it runs before any TypeScript loader exists.
//
//   node server/boot.mjs                  starts the outside Vault Broker, which starts the runtime
//   node server/boot.mjs --role=runtime   what the broker runs inside the OS sandbox
//
// A built app has the server compiled already (see compiled.mjs). Otherwise tsx compiles it here.
//
// Why not the `tsx` command: tsx keeps a cache of compiled files in the temp folder
// (`$TMPDIR/tsx-<uid>`) and trusts whatever it finds there. Sandboxed processes can write to the
// temp folder, and the broker runs outside the sandbox, so a planted cache entry would be code the
// broker runs with full access. The switch below turns the cache off. It has to be set before tsx
// is loaded, because tsx decides when it loads: hence the dynamic import after the assignment.
// (A static import would be hoisted above it.)

import { loadCompiledServer } from "./compiled.mjs";

// Node opens its debugger on a local port when it is sent SIGUSR1, and any process of the same
// user can send that signal, including a sandboxed one. A debugger is full control of this process.
// The start commands pass --disable-sigusr1; this listener is the second line, for a start that
// forgot the flag: with a listener in place the signal reaches it and opens nothing.
process.on("SIGUSR1", () => {});

process.env.TSX_DISABLE_CACHE = "1";

const runtime = process.argv.includes("--role=runtime");
// The role comes from how this process was started, never from a variable it happened to inherit.
if (runtime) process.env.UNSWITCH_ROLE = "runtime";
else delete process.env.UNSWITCH_ROLE;

if (!loadCompiledServer()) {
  const { register } = await import("tsx/esm/api");
  register();
}

if (runtime) {
  const { readSecretLine, isInheritedPipe } = await import("./security/secret-pipe.ts");
  const { setSealingKey } = await import("./store/sealed.ts");
  const secret = isInheritedPipe(0) && readSecretLine(0, /^[a-f0-9]{64}$/);
  if (!secret) throw new Error("Runtime storage key missing.");
  setSealingKey(Buffer.from(secret, "hex"));
}
await import(runtime ? "./index.ts" : "./start.ts");
