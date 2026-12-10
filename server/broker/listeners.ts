import net from "node:net";
import { once } from "node:events";

/** The supervisor binds both host loopback addresses before starting the network-isolated runtime. */
export async function openRuntimeListeners(port: number) {
  const opened: net.Server[] = [];
  async function bind(host: string) {
    const server = net.createServer(socket => socket.destroy());
    const listening = once(server, "listening");
    server.listen({ host, port, ipv6Only: host === "::1" });
    await listening;
    opened.push(server);
    const fd = (server as net.Server & { _handle?: { fd?: number } })._handle?.fd;
    if (fd === undefined || fd < 0) throw new Error("Could not transfer the browser listener.");
    return fd;
  }
  const close = () => { for (const server of opened) server.close(); };
  try {
    const ipv4 = await bind("127.0.0.1");
    let ipv6: number | undefined;
    try { ipv6 = await bind("::1"); } catch (error) {
      if (!["EADDRNOTAVAIL", "EAFNOSUPPORT", "EPROTONOSUPPORT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    return { ipv4, ipv6, close };
  } catch (error) { close(); throw error; }
}
