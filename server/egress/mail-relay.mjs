// The typed mail adapter negotiates TLS end to end with the enrolled mail
// service. This process can copy bytes only between its two inherited sockets.
import { once } from "node:events";
import { Socket } from "node:net";
const upstream = new Socket({ fd: 3, readable: true, writable: true });
const adapter = new Socket({ fd: 4, readable: true, writable: true });
const close = () => { upstream.destroy(); adapter.destroy(); process.stdin.destroy(); };
for (const endpoint of [upstream, adapter]) {
  endpoint.on("error", close);
  endpoint.on("close", close);
}
upstream.pipe(adapter);
const approvals = process.stdin[Symbol.asyncIterator]();
try {
  for await (const bytes of adapter) {
    process.stdout.write(Buffer.from([1]));
    const approval = await approvals.next();
    if (approval.done || approval.value.length !== 1 || approval.value[0] !== 1) break;
    if (!upstream.write(bytes)) await once(upstream, "drain");
  }
} catch {
  // A closed authority channel or socket stops delivery.
} finally { close(); }
