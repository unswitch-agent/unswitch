// Runs inside the private Linux network namespace. Only the broker-selected
// Unix socket is mounted. The CLI sees a conventional localhost HTTP proxy.
import net from "node:net";
import { spawn } from "node:child_process";
const [socket, port, executable, ...args] = process.argv.slice(2);
const listener = net.createServer(incoming => {
  const broker = net.connect(socket);
  incoming.on("error", () => broker.destroy());
  broker.on("error", () => incoming.destroy());
  incoming.on("close", () => broker.destroy());
  broker.on("close", () => incoming.destroy());
  incoming.pipe(broker).pipe(incoming);
});
listener.listen(Number(port), "127.0.0.1", () => {
  const cli = spawn(executable, args, { stdio: "inherit" });
  cli.once("error", () => process.exit(1));
  cli.once("exit", code => process.exit(code ?? 1));
});
