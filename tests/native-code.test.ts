import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { createServer } from "node:net";
import { once } from "node:events";
import path from "node:path";
import { duplexPair } from "node:stream";
import test from "node:test";
import JSZip from "jszip";
import { BrokerServer } from "../server/broker/service.ts";
import { BrokerClient, _setBrokerClientForTest } from "../server/broker/client.ts";
import { probeSandbox, resetFileHelper } from "../server/files/sandbox/index.ts";
import { renderOffice } from "../server/documents/renderer.mjs";
import { codeSession } from "../server/engine/code-session.ts";
import { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER } from "../server/store/db.ts";
import { WEB_REQUEST } from "../server/tools/web.ts";
import { guestAvailable } from "../server/guest/launch.ts";
import { isMacCiWithoutHvf } from "./helpers/mac-hvf.ts";

process.env.NODE_ENV = "test";

test("the Linux guest executes native programs and sends external effects through the active run", { skip: process.platform === "win32", timeout: 600_000 }, async t => {
  if (isMacCiWithoutHvf()) {
    t.skip("Virtualized macOS CI runner does not expose nested Hypervisor.framework (HVF)");
    return;
  }
  assert.ok(guestAvailable(), "Install QEMU and build the Unswitch guest for this host architecture.");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "code-broker-"));
  const canary = path.join(dir, "host-only");
  fs.writeFileSync(canary, "disposable sentinel");
  const broker = new BrokerServer({ dataDir: dir, confirmHostPermission: async () => {} });
  const [left, right] = duplexPair();
  broker.attach(left);
  const client = new BrokerClient(right);
  const shared = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mounted-share-")));
  fs.writeFileSync(path.join(shared, "input.bin"), Buffer.from([0, 128, 255]));
  // This test places client and supervisor in one process. Perform the supervisor's
  // real OS verification before installing the in-process runtime client.
  await client.call("permissions.folder", { path: shared, mode: "write" });
  await client.call("sandbox.fileStatus", {});
  _setBrokerClientForTest(client);
  assert.equal((await probeSandbox()).level, "os");
  const pkg = "fixture-install";
  const packageDir = path.join(dir, "package");
  fs.mkdirSync(packageDir);
  fs.writeFileSync(path.join(packageDir, "package.json"), JSON.stringify({ name: pkg, version: "1.0.0", scripts: { install: "node build.cjs" } }));
  fs.writeFileSync(path.join(packageDir, "build.cjs"), 'const fs = require("node:fs"); if (fs.existsSync(' + JSON.stringify(canary) + ')) process.exit(1); fs.writeFileSync("installed", "private build");');
  const archive = execFileSync("tar", ["czf", "-", "-C", dir, "package"]);
  const registry = "https://registry.npmjs.org/" + pkg;
  const tarball = registry + "/-/" + pkg + "-1.0.0.tgz";
  const pyIndex = "https://pypi.org/simple/fixture-wheel/";
  const wheelName = "fixture_wheel-1.0-py3-none-any.whl";
  const wheelUrl = "https://files.pythonhosted.org/packages/fixture/" + wheelName;
  const zip = new JSZip();
  const distInfo = "fixture_wheel-1.0.dist-info/";
  zip.file("fixture_wheel.py", 'answer = "installed wheel"\n');
  zip.file(distInfo + "METADATA", "Metadata-Version: 2.1\nName: fixture-wheel\nVersion: 1.0\n");
  zip.file(distInfo + "WHEEL", "Wheel-Version: 1.0\nGenerator: unswitch-test\nRoot-Is-Purelib: true\nTag: py3-none-any\n");
  zip.file(distInfo + "RECORD", ["fixture_wheel.py", ...["METADATA", "WHEEL", "RECORD"].map(key => distInfo + key)].map(name => name + ",,\n").join(""));
  const wheel = await zip.generateAsync({ type: "nodebuffer" });
  let corrupt = false;
  let requests = 0;
  let publicReads = 0;
  const session = new RunSession(LOCAL_USER, { id: "code-fixture", title: "fixture", projectId: null,
    createdAt: 1, updatedAt: 1, model: null, pinned: false, memoryPaused: true, running: false, waiting: null, preview: "",
  }, { id: "fixture", provider: "fixture", name: "fixture" }, [{ ...WEB_REQUEST, brokeredHttp: false, run: args => {
    if (args.url === "https://example.test/public") {
      publicReads++;
      return { summary: "read", text: "read", httpResponse: { status: 200, contentType: "text/plain", body: "public" } };
    }
    if (args.url === registry || args.url === tarball) {
      const dist = { tarball, integrity: "sha512-" + createHash("sha512").update(archive).digest("base64") };
      const json = { name: pkg, "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { name: pkg, version: "1.0.0", hasInstallScript: true, dist } } };
      return { summary: "registry", text: "registry", httpResponse: args.url === registry
        ? { status: 200, contentType: "application/json", body: JSON.stringify(json) }
        : { status: 200, contentType: "application/octet-stream", encoding: "base64", body: (corrupt ? Buffer.from("altered") : archive).toString("base64") } };
    }
    if (args.url === pyIndex || args.url === wheelUrl) {
      const index = { meta: { "api-version": "1.0" }, name: "fixture-wheel",
        files: [{ filename: wheelName, url: wheelUrl, hashes: { sha256: createHash("sha256").update(wheel).digest("hex") } }] };
      return { summary: "PyPI fixture", text: "PyPI fixture", httpResponse: args.url === pyIndex
        ? { status: 200, contentType: "application/vnd.pypi.simple.v1+json", body: JSON.stringify(index) }
        : { status: 200, contentType: "application/octet-stream", encoding: "base64", body: wheel.toString("base64") } };
    }
    if (args.url === "https://example.test/binary") {
      assert.equal(args.bodyBase64, "AP8=");
      requests++;
      return { summary: "binary", text: "binary", httpResponse: { status: 200, contentType: "application/octet-stream", encoding: "base64", body: "/wA=" } };
    }
    assert.equal(args.url, "http://example.test/write");
    assert.equal(args.body, "approved bytes");
    requests++;
    return { summary: "received", text: "received", httpResponse: { status: 200, contentType: "text/plain", body: "received" } };
  } }]);
  const grant = { id: "fixture-folder", name: "Fixture", path: shared, mode: "write" as const, writePolicy: "ask" as const, addedAt: Date.now() };
  session.state.folders = [grant];
  t.signal.addEventListener("abort", () => session.stop(), { once: true });
  const workspace = await codeSession(session);
  assert.ok(workspace);
  session.specs.set("run_code", workspace.tool);
  let directConnections = 0;
  const hostOnly = createServer(socket => { directConnections++; socket.end("host-only-fixture"); });
  hostOnly.listen(0, "127.0.0.1");
  await once(hostOnly, "listening");
  const address = hostOnly.address();
  assert.ok(address && typeof address !== "string");
  try {
    let lastRefused: { path: string; reason: string }[] = [];
    const refusedChanges = () => lastRefused;
    const execute = async (script: string) => {
      const outcome = await session.callTool(crypto.randomUUID(), "run_code", { script });
      assert.equal(outcome.isError, false, outcome.text);
      const unwrapped = outcome.text.match(/<code-workspace-[a-f0-9]+>\n([\s\S]*?)\n<\/code-workspace-[a-f0-9]+>/);
      assert.ok(unwrapped, "run_code output must be wrapped with wrapUntrusted");
      const result = JSON.parse(unwrapped[1]);
      assert.equal(result.exitCode, 0, result.stderr);
      lastRefused = result.refusedChanges ?? [];
      return result.stdout as string;
    };
    assert.equal(await execute([
      "set -eu",
      "test ! -r " + canary,
      "test ! -w /dev/shm",
      "node -e 'process.stdout.write(\"node \")'",
      "python3 -c 'open(\"binary\", \"wb\").write(bytes([0,255]))'",
      "mv binary renamed",
      "echo 'int answer(void) { return 42; }' > extension.c",
      "cc -shared -fPIC extension.c -o extension.so",
      "python3 -c 'import ctypes; print(ctypes.CDLL(\"./extension.so\").answer())'",
      "echo 'int main(void) { return 0; }' > app.c",
      "cc app.c -o app && ./app",
    ].join("\n")), "node 42\n");
    assert.equal(await execute("od -An -t x1 renamed | tr -d ' '"), "00ff\n");
    // An ordinary native socket with a completely empty inherited environment
    // must never exchange bytes with a host service. A synthetic gateway may
    // accept the virtual TCP handshake before rejecting the protocol.
    assert.equal(await execute([
      "env -i PATH=/usr/bin:/bin python3 - <<'PYTHON'",
      "import socket",
      "for address in ('127.0.0.1', '192.168.127.1'):",
      "    try:",
      "        with socket.create_connection((address, " + address.port + "), timeout=1) as channel:",
      "            channel.sendall(b'fixture')",
      "            assert channel.recv(64) != b'host-only-fixture'",
      "    except OSError: pass",
      "PYTHON",
    ].join("\n")), "");
    assert.equal(directConnections, 0);
    const gmail = session.state.connections.find(c => c.app === "gmail")!;
    gmail.webProtectionInstalled = true;
    session.state.settings.webRules = [{ scope: "site", target: "http://gmail.googleapis.com", access: "read", decision: "allow" }];
    session.state.settings.webRules.push({ scope: "url", target: "https://example.test/public", access: "read", decision: "allow" });
    const publicRequest = execute("curl -fsS https://example.test/public");
    const uncertain = await waitForReview();
    assert.equal(uncertain.type, "approval");
    assert.ok(session.decide({ partId: uncertain.id, decision: "approve" }));
    assert.equal(await publicRequest, "public");
    assert.equal(publicReads, 1);
    assert.equal(session.privateDataRead, false);
    assert.match(await execute("curl -sS http://gmail.googleapis.com/"), /Gmail/);
    assert.match(await execute("curl -sS https://gmail.googleapis.com/"), /Gmail/);
    const python = [
      "python3 - <<'PYTHON'",
      "import urllib.request, urllib.error",
      "try: urllib.request.urlopen('https://gmail.googleapis.com/')",
      "except urllib.error.HTTPError as e: print(e.read().decode())",
      "PYTHON",
    ].join("\n");
    assert.match(await execute(python), /Gmail/);
    assert.equal(requests, 0);
    const send = () => execute("curl -sS -X POST -H 'Content-Type: text/plain' --data-binary 'approved bytes' http://example.test/write");
    async function waitForReview() {
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        t.signal.throwIfAborted();
        const review = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
        if (review) return review;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error("The guest operation did not reach its policy review.");
    }
    async function answer(decision: "approve" | "deny") {
      const card = await waitForReview();
      assert.ok(session.decide({ partId: card.id, decision }));
    }
    const denied = send();
    await answer("deny");
    assert.match(await denied, /declined/);
    assert.equal(requests, 0);
    const accepted = send();
    await answer("approve");
    assert.equal(await accepted, "received");
    assert.equal(requests, 1);
    const binary = execute("set -eu; curl -fsS --data-binary @renamed https://example.test/binary -o response; od -An -t x1 response | tr -d ' '");
    await answer("approve");
    assert.equal(await binary, "ff00\n");
    assert.equal(requests, 2);
    assert.equal(await execute("curl --silent --pinnedpubkey 'sha256//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' https://example.test/binary >/dev/null || echo pin-rejected"), "pin-rejected\n");
    assert.equal(requests, 2);
    // Review the metadata lookup and archive download separately.
    async function install(script: string, expected: string, destinations: string[]) {
      const reviewed = new Set<string>();
      let installed = false;
      const completed = execute(script).then(result => { assert.equal(result, expected); installed = true; });
      while (!installed) {
        await Promise.race([completed, new Promise(resolve => setTimeout(resolve, 10))]);
        const card = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
        if (card?.type === "approval") {
          const url = JSON.parse(card.details!).url;
          assert.ok(destinations.includes(url));
          reviewed.add(url);
          assert.ok(session.decide({ partId: card.id, decision: "approve" }));
        }
      }
      assert.deepEqual(reviewed, new Set(destinations));
    }
    await install("npm install --ignore-scripts=false --no-save fixture-install@1.0.0 >/dev/null && cat node_modules/fixture-install/installed",
      "private build", [registry, tarball]);
    await install("python3 -m pip install --retries 0 --no-deps --target /work/python fixture-wheel==1.0 >/dev/null && PYTHONPATH=/work/python python3 -c 'import fixture_wheel; print(fixture_wheel.answer)'",
      "installed wheel\n", [pyIndex, wheelUrl]);
    corrupt = true;
    const changed = execute("curl -sS " + tarball);
    await answer("approve");
    assert.equal(await changed, "Package integrity check failed.");
    const virtual = "/shared/fixture-folder";
    assert.equal(await execute("ls /shared"), "fixture-folder\n");
    assert.equal(await execute("od -An -t x1 " + virtual + "/input.bin | tr -d ' '"), "0080ff\n");
    assert.ok(session.privateDataRead);
    const afterRead = execute("curl -sS https://example.test/public");
    await answer("deny");
    assert.match(await afterRead, /declined/);
    assert.equal(publicReads, 1);
    assert.equal(await execute("test ! -e " + shared + " && test ! -c /mount-device && test ! -r /dev/fuse && ls " + virtual), "input.bin\n");
    const write = "python3 -c 'from pathlib import Path; Path(\"" + virtual + "/output.png\").write_bytes(bytes([0,255,34]))'";
    const rejected = execute(write + " 2>/dev/null || echo rejected");
    await answer("deny");
    assert.equal(await rejected, "rejected\n");
    assert.equal(fs.existsSync(path.join(shared, "output.png")), false);
    const approved = execute(write);
    await answer("approve");
    assert.equal(await approved, "");
    assert.deepEqual(fs.readFileSync(path.join(shared, "output.png")), Buffer.from([0,255,34]));
    const multipleFlush = execute([
      "python3 - <<'PYTHON'",
      "import os",
      "with open('" + virtual + "/output.png', 'wb') as file:",
      "    file.write(bytes([0, 255, 34]))",
      "    file.flush()",
      "    os.fsync(file.fileno())",
      "    os.fsync(file.fileno())",
      "PYTHON",
    ].join("\n"));
    await answer("approve");
    assert.equal(await multipleFlush, "");
    const before = session.current.parts?.filter(p => p.type === "approval").length ?? 0;
    const concurrent = execute(write + " 2>/dev/null || echo changed");
    await waitForReview();
    fs.writeFileSync(path.join(shared, "output.png"), Buffer.from([0,255,34,77]));
    await answer("approve");
    assert.equal(await concurrent, "changed\n");
    assert.deepEqual(fs.readFileSync(path.join(shared, "output.png")), Buffer.from([0,255,34,77]));
    assert.equal(session.current.parts?.filter(p => p.type === "approval").length, before + 1);
    const renaming = execute("mv " + virtual + "/output.png " + virtual + "/final.png");
    await answer("approve");
    assert.equal(await renaming, "");
    assert.equal(fs.existsSync(path.join(shared, "output.png")), false);
    assert.deepEqual(fs.readFileSync(path.join(shared, "final.png")), Buffer.from([0,255,34,77]));
    const making = execute("mkdir " + virtual + "/created");
    await answer("approve");
    assert.equal(await making, "");
    // Our own check refuses a link (95) before the request reaches the shared folder.
    const cards = session.current.parts?.filter(p => p.type === "approval").length;
    assert.equal(await execute([
      "python3 - <<'PYTHON'",
      "import os",
      "try: os.symlink('/etc/passwd', '" + virtual + "/link')",
      "except OSError as error: print(error.errno)",
      "PYTHON",
    ].join("\n")), "95\n");
    assert.throws(() => fs.lstatSync(path.join(shared, "link")), { code: "ENOENT" });
    assert.equal(session.current.parts?.filter(p => p.type === "approval").length, cards);
    const removing = execute("rm " + virtual + "/final.png");
    await answer("approve");
    assert.equal(await removing, "");
    assert.equal(fs.existsSync(path.join(shared, "final.png")), false);
    // Python rewrites a workbook in place, as openpyxl does. The original stays until a checked file replaces it.
    const plan = path.join(shared, "plan.xlsx");
    fs.writeFileSync(plan, await renderOffice({ kind: "spreadsheet", title: "Plan", columns: ["Item", "Total"], rows: [["Rent", "42"]] }, "xlsx"));
    const rewrite = (formula: string) => execute([
      "python3 - <<'PYTHON'",
      "import zipfile",
      "name = '" + virtual + "/plan.xlsx'",
      "with zipfile.ZipFile(name) as book: parts = [(part, book.read(part)) for part in book.namelist()]",
      "try:",
      "    with zipfile.ZipFile(name, 'w', zipfile.ZIP_DEFLATED) as book:",
      "        for part, data in parts: book.writestr(part, data.replace(b'<v>42', b'<f>" + formula + "</f><v>42'))",
      "    print('saved')",
      "except OSError as error: print(error.strerror)",
      "PYTHON",
    ].join("\n"));
    const saving = rewrite("SUM(B2:B9)");
    await answer("approve");
    assert.equal(await saving, "saved\n");
    assert.deepEqual(refusedChanges(), []);
    const saved = fs.readFileSync(plan);
    assert.match(await (await JSZip.loadAsync(saved)).file("xl/worksheets/sheet1.xml")!.async("string"), /<f>SUM\(B2:B9\)<\/f>/);
    assert.equal(await rewrite("WEBSERVICE(A1)"), "Permission denied\n");
    assert.deepEqual(refusedChanges().map(change => change.path), [virtual + "/plan.xlsx"]);
    assert.match(refusedChanges()[0]?.reason ?? "", /uses WEBSERVICE/);
    assert.deepEqual(fs.readFileSync(plan), saved);
    // Keep a descriptor open across a trusted review so the kernel page cache
    // cannot mask a revoked grant. The first byte has already been disclosed.
    const held = execute([
      "python3 - <<'PYTHON'",
      "import os, urllib.error, urllib.request",
      "with open('" + virtual + "/input.bin', 'rb', buffering=0) as source:",
      "    assert source.read(1) == bytes([0])",
      "    try: urllib.request.urlopen('https://example.test/public')",
      "    except urllib.error.HTTPError: pass",
      "    try: print(os.pread(source.fileno(), 1, 1))",
      "    except OSError: print('revoked')",
      "PYTHON",
    ].join("\n"));
    await waitForReview();
    session.state.folders = [];
    await answer("deny");
    assert.equal(await held, "revoked\n");
    assert.equal(await execute("cat " + virtual + "/input.bin 2>/dev/null || echo revoked"), "revoked\n");
    const running = session.callTool("cancel-native", "run_code", { script: "sleep 30 & wait" });
    await new Promise(r => setTimeout(r, 100));
    session.stop();
    assert.equal((await running).isError, true);
  } finally {
    workspace.close();
    await new Promise<void>(resolve => hostOnly.close(() => resolve()));
    resetFileHelper();
    _setBrokerClientForTest(null);
    client.close();
    await broker.stop();
    fs.rmSync(shared, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("losing the broker channel terminates the VM with background code still running", { skip: process.platform === "win32", timeout: 240_000 }, async t => {
  if (isMacCiWithoutHvf()) {
    t.skip("Virtualized macOS CI runner does not expose nested Hypervisor.framework (HVF)");
    return;
  }
  const { attachJsonLineReader } = await import("../server/workers/framing.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "code-loss-"));
  const broker = new BrokerServer({ dataDir: dir });
  const [host, runtime] = duplexPair();
  broker.attach(host);
  t.signal.addEventListener("abort", () => host.destroy(), { once: true });
  const client = new BrokerClient(runtime);
  try {
    const worker = await client.spawnSandboxed({ kind: "run-guest" });
    await new Promise<void>((resolve, reject) => {
      worker.on("error", reject);
      worker.once("close", () => reject(new Error("Guest closed before the background program started.")));
      attachJsonLineReader(worker.stdout, line => {
        if (line === "UNSWITCH-GUEST/1") worker.stdin.write("C+\n");
        else if (line.startsWith("C{")) {
          const frame = JSON.parse(line.slice(1));
          if (frame.op === "ready") {
            worker.stdin.write('C{"op":"exec","script":"sleep 120 </dev/null >/dev/null 2>&1 &"}\n');
          } else if (frame.op === "exit") {
            assert.equal(frame.code, 0);
            resolve();
          }
        }
      });
    });
    const pids = [worker.pid!];
    if (process.platform !== "win32") {
      const rows = execFileSync("ps", ["-axo", "ppid=,pid=,comm="], { encoding: "utf8" }).split("\n");
      const descendants = rows.map(line => line.trim().split(/\s+/, 3));
      // On Linux the kernel namespaces add bubblewrap parent processes to each role's tree.
      const brokerTree = new Set([process.pid]);
      for (const parent of brokerTree)
        for (const [ppid, pid] of descendants) if (Number(ppid) === parent) brokerTree.add(Number(pid));
      const monitors = descendants.filter(([ppid, pid, name]) =>
        (process.platform === "linux" ? brokerTree.has(Number(pid)) : Number(ppid) === process.pid) &&
        path.basename(name ?? "") === "gondolind");
      assert.equal(monitors.length, 1);
      pids.push(Number(monitors[0][1]));
      for (const parent of pids) {
        for (const [ppid, pid] of descendants) if (Number(ppid) === parent) pids.push(Number(pid));
      }
      for (const executable of ["gondolind", "qemu-system-"]) {
        assert.ok(descendants.some(([, pid, name]) => pids.includes(Number(pid)) && name?.includes(executable)),
          "The run must own its " + executable + " process. It has " + JSON.stringify(pids) + " of:\n" +
          descendants.filter(([ppid, pid]) => brokerTree.has(Number(pid)) || pids.includes(Number(ppid)) || pids.includes(Number(pid)))
            .concat(descendants.filter(([, , name]) => name?.includes(executable))).map(row => row.join(" ")).join("\n"));
      }
    }
    host.destroy();
    for (const pid of pids) {
      const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
      for (let n = 0; n < 500 && alive(); n++) await new Promise(done => setTimeout(done, 20));
      assert.equal(alive(), false);
    }
  } finally { client.close(); await broker.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
