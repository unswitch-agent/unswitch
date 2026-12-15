// These tools require ordinary random-access files, including SQLite WALs, while
// running. Their actual storage is an encrypted filesystem, even on SIGKILL.
// A mount is never a prerequisite for a profile that doesn't use these tools.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, statfsSync } from "node:fs";
import { dirname, join } from "node:path";
import { brokerDirectory, safeRmTree, writePrivateExclusive } from "../store/private.ts";
import { ensureFolder, move, present, readOwned } from "../store/profile-files.ts";
import { decryptRecord, encryptRecord, isSealed, subkey } from "../store/sealed.ts";
import { importChildFiles, stageChildFiles, finishChildFiles } from "./child-volume-migration.ts";

type Kind = "work" | "signal";
const profiles = new Map<string, Record<Kind, Volume>>();
const refused = () => new Error("Could not verify encrypted child storage. Preserve the profile and unlock the original volume.");
const unavailable = () => new Error(process.platform === "darwin"
  ? "The private encrypted disk image is unavailable."
  : "Private tools require gocryptfs, FUSE and fusermount3 on the Linux host.");

function invoke(tool: string, args: string[], password?: Buffer) {
  // Never put passphrases on a command line, in the environment or in a file.
  const file = lstatSync(tool, { throwIfNoEntry: false });
  if (!file?.isFile() || file.uid !== 0 || (file.mode & 0o022)) throw unavailable();
  const result = spawnSync(tool, args, {
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, cwd: "/", timeout: 90_000,
    input: password, stdio: ["pipe", "ignore", "ignore"],
  });
  if (result.status !== 0 || result.error) throw unavailable();
}

function mounted(dir: string) {
  return present(dir) && ensureFolder(dir).dev !== ensureFolder(dirname(dir)).dev;
}

class Volume {
  readonly point: string;
  readonly base: string;
  readonly key: Buffer;
  readonly source: string;
  private attached = false;
  private verified?: { id: Buffer; workImage?: string };
  private readonly ready: string;

  constructor(dir: string, root: Buffer, readonly name: Kind) {
    this.key = subkey(root, "volume/" + name);
    const broker = join(dir, "broker-private");
    this.point = name === "work" ? join(dir, "child-work") : join(broker, "signal-mount");
    this.source = name === "work" ? this.point : join(broker, "signal-device");
    this.base = join(broker, "child-volumes", name);
    this.ready = join(this.base, "active");
  }

  private authenticateMounted() {
    if (!mounted(this.point)) throw refused();
    if (process.platform === "linux" && statfsSync(this.point).type !== 0x65735546) throw refused();
    const tag = readOwned(join(this.point, ".unswitch-volume"));
    const id = decryptRecord(this.key, "volume", "mounted", tag);
    if (!id.equals(this.identity())) throw refused();
    return id;
  }

  private identity() {
    const id = decryptRecord(this.key, "volume", "identity", readOwned(join(this.base, "identity")));
    if (id.length !== 33 || (id[0] !== 0 && id[0] !== 1)) throw refused();
    if (this.verified && !id.equals(this.verified.id)) throw refused();
    return id;
  }

  private authenticateActive(id: Buffer) {
    const saved = decryptRecord(this.key, "volume", "active", readOwned(this.ready));
    if (!saved.equals(id)) throw refused();
  }

  private macWorkImage() {
    ensureFolder(dirname(this.base));
    ensureFolder(this.base);
    const image = ensureFolder(join(this.base, "disk.sparsebundle"));
    return image.dev + "/" + image.ino;
  }

  private initialize(legacy = false) {
    brokerDirectory(dirname(this.base));
    brokerDirectory(this.base);
    if (!present(join(this.base, "identity"))) {
      if (readdirSync(this.base).length) throw refused();
      // Remember whether publication requires an authenticated legacy snapshot.
      // A lost snapshot must never turn an existing login into an empty profile.
      const id = Buffer.concat([Buffer.from([Number(legacy)]), randomBytes(32)]);
      writePrivateExclusive(join(this.base, "identity"), encryptRecord(this.key, "volume", "identity", id));
    }
    const id = this.identity();
    if (legacy && id[0] !== 1) throw refused();
    if (present(this.ready)) {
      if (legacy) throw refused();
      this.authenticateActive(id);
    } else if (id[0] === 1 && !legacy && !present(join(this.base, "pending"))) {
      throw refused();
    }
  }

  prepare() {
    const attached = mounted(this.point);
    ensureFolder(dirname(this.base));
    const checkLegacy = !attached || this.name === "signal";
    let legacy = false;
    if (checkLegacy && present(this.source)) {
      ensureFolder(this.source);
      legacy = this.name === "signal" || readdirSync(this.source).length > 0;
    }
    if (legacy || present(this.base)) this.initialize(legacy);
    if (attached) this.authenticateMounted();
    if (checkLegacy) {
      const retired = join(dirname(this.base), "..", this.name + ".retired");
      stageChildFiles(this.source, retired, this.base, this.key, this.name === "signal");
    }
    if (attached) this.open(false);
  }

  private attach(active: boolean) {
    const id = this.identity();
    const mac = process.platform === "darwin";
    const image = join(this.base, mac ? "disk.sparsebundle" : "cipher");
    if (present(join(this.base, mac ? "cipher" : "disk.sparsebundle"))) throw refused();
    if (present(image)) ensureFolder(image);
    else if (active) throw refused();
    if (process.platform !== "linux" && !mac) throw unavailable();
    if (!mac && (!present("/dev/fuse") || !present("/usr/bin/fusermount3"))) throw unavailable();
    brokerDirectory(this.point);
    if (readdirSync(this.point).length || mounted(this.point)) throw refused();
    const secret = subkey(this.key, "password", id);
    const input = Buffer.from(secret.toString("hex") + (mac ? "\0" : "\n"));
    secret.fill(0);
    try {
      if (mac) {
        if (!active && !present(image)) {
          invoke("/usr/bin/hdiutil", ["create", "-size", "32g", "-type", "SPARSEBUNDLE", "-fs", "APFS",
            "-uid", String(process.getuid?.()), "-gid", String(process.getgid?.()), "-mode", "0700",
            "-volname", "Unswitch", "-encryption", "AES-256", "-stdinpass", image], input);
        }
        invoke("/usr/bin/hdiutil", ["attach", "-owners", "on", "-nobrowse", "-noautoopen",
          "-mountpoint", this.point, "-stdinpass", image], input);
      } else {
        if (!present(image)) {
          brokerDirectory(image);
          invoke("/usr/bin/gocryptfs", ["-quiet", "-init", image], input);
        }
        invoke("/usr/bin/gocryptfs", ["-quiet", image, this.point], input);
      }
      if (!mounted(this.point)) throw refused();
      const tag = join(this.point, ".unswitch-volume");
      if (!active && !present(tag)) writePrivateExclusive(tag, encryptRecord(this.key, "volume", "mounted", id));
    } finally { input.fill(0); }
  }

  open(create: boolean) {
    if (this.verified) {
      // macOS can unmount APFS while leaving the sparsebundle attached.
      // Reopen only this broker's verified work image. Never rerun migration
      // or scratch cleanup, or remount storage under a live Signal database.
      if (this.verified.workImage !== undefined) {
        if (this.macWorkImage() !== this.verified.workImage) throw refused();
        this.authenticateActive(this.verified.id);
        if (!mounted(this.point)) this.attach(true);
      }
      this.authenticateMounted();
      return true;
    }
    if (!create && !present(this.base)) return false;
    this.initialize();
    const active = present(this.ready);
    if (!mounted(this.point)) this.attach(active);
    const id = this.authenticateMounted();
    this.attached = true;
    const workImage = this.name === "work" && process.platform === "darwin" ? this.macWorkImage() : undefined;
    if (!active) {
      importChildFiles(this.point, this.base, this.key);
      writePrivateExclusive(this.ready, encryptRecord(this.key, "volume", "active", this.identity()));
    }
    finishChildFiles(this.base);
    if (this.name === "work") {
      // Interrupted runs may leave stale scratch inside a valid encrypted volume.
      for (const entry of readdirSync(this.point, { withFileTypes: true })) {
        if (entry.isDirectory() && /^(?:turn-|vm-|browser-|tls-|claude-tmp$)/.test(entry.name)) safeRmTree(join(this.point, entry.name));
      }
    }
    this.verified = { id, workImage };
    return true;
  }

  close() {
    try {
      if (!this.attached || !mounted(this.point)) return;
      this.authenticateMounted();
      if (process.platform === "darwin") invoke("/usr/bin/hdiutil", ["detach", this.point]);
      else invoke("/usr/bin/fusermount3", ["-u", this.point]);
    } finally {
      this.key.fill(0);
    }
  }
}

export function prepareChildVolumes(dir: string, root: Buffer) {
  const canonical = realpathSync(dir);
  if (profiles.has(canonical)) throw refused();
  const work = new Volume(canonical, root, "work");
  const signal = new Volume(canonical, root, "signal");
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    profiles.delete(canonical);
    try { work.close(); } finally { signal.close(); }
  }
  try {
    const broker = join(canonical, "broker-private");
    ensureFolder(broker);
    brokerDirectory(join(broker, "child-volumes"));
    // Before this version gateway certificates lived beside the vault. Include
    // verified remnants of a crashed helper in the same migration as its work.
    for (const entry of readdirSync(broker)) {
      if (!/^tls-[a-zA-Z0-9]{6}$/.test(entry)) continue;
      const src = join(broker, entry);
      if (mounted(work.point) || mounted(src) || readdirSync(src).some(n => !["private", "public", "config"].includes(n))) throw refused();
      move(src, join(brokerDirectory(work.point), entry));
    }
    work.prepare();
    signal.prepare();
    profiles.set(canonical, { work, signal });
    return { close };
  } catch (error) {
    close();
    throw error;
  }
}

export function requireChildVolume(dir: string, name: Kind, create = true) {
  const volumes = profiles.get(realpathSync(dir));
  if (!volumes) {
    // Isolated, unsealed unit fixtures construct a broker without the production supervisor.
    if (process.env.NODE_ENV === "test" && !isSealed()) return true;
    throw refused();
  }
  return volumes[name].open(create);
}
