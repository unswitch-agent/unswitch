// In-guest unprivileged (uid 1002) TCP-to-mux proxy bridge.
// Listens strictly on 127.0.0.1:18800 inside the Browser Gondolin VM and multiplexes
// Chromium proxy TCP streams over stdin/stdout binary frames to `browser-proxy-worker.mjs`.
import fs from "node:fs";
import net from "node:net";

const MUX_OPEN = 1;
const MUX_DATA = 2;
const MUX_WINDOW = 3;
const MUX_FIN = 4;
const MUX_RST = 5;
const MUX_HEADER_BYTES = 9;
const MAX_MUX_FRAME_BYTES = 64 * 1024;
const MAX_CONCURRENT_STREAMS = 64;
const STREAM_WINDOW_BYTES = 256 * 1024;
const PROXY_PORT = 18800;

function encodeFrame(type, streamId, payload = Buffer.alloc(0)) {
  const hdr = Buffer.allocUnsafe(MUX_HEADER_BYTES);
  hdr[0] = type;
  hdr.writeUInt32BE(streamId >>> 0, 1);
  hdr.writeUInt32BE(payload.length >>> 0, 5);
  return payload.length ? Buffer.concat([hdr, payload]) : hdr;
}

const streams = new Map();
let nextStreamId = 1;
let closed = false;

function writeMux(type, streamId, payload) {
  if (closed) return;
  try {
    process.stdout.write(encodeFrame(type, streamId, payload));
  } catch {
    shutdown(1);
  }
}

function flushSocketQueue(entry) {
  while (entry.pending.length && entry.sendWindow > 0 && !entry.closed) {
    const head = entry.pending[0];
    const rem = head.buf.length - head.offset;
    const take = Math.min(rem, entry.sendWindow, MAX_MUX_FRAME_BYTES);
    const slice = head.buf.subarray(head.offset, head.offset + take);
    head.offset += take;
    entry.sendWindow -= take;
    writeMux(MUX_DATA, entry.id, slice);
    if (head.offset >= head.buf.length) entry.pending.shift();
  }
  if (!entry.closed) {
    if (entry.pending.length > 0 || entry.sendWindow === 0) entry.socket.pause();
    else entry.socket.resume();
  }
}

function closeStream(id, sendRst) {
  const entry = streams.get(id);
  if (!entry || entry.closed) return;
  entry.closed = true;
  streams.delete(id);
  entry.pending.length = 0;
  if (sendRst) writeMux(MUX_RST, id);
  try {
    entry.socket.destroy();
  } catch {
    // Already destroyed.
  }
}

const server = net.createServer((socket) => {
  if (closed || streams.size >= MAX_CONCURRENT_STREAMS) {
    socket.destroy();
    return;
  }
  const id = nextStreamId++;
  if (nextStreamId > 0x7fffffff) nextStreamId = 1;
  const entry = { id, socket, sendWindow: STREAM_WINDOW_BYTES, pending: [], closed: false };
  streams.set(id, entry);
  writeMux(MUX_OPEN, id);

  socket.on("data", (chunk) => {
    if (entry.closed) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    entry.pending.push({ buf, offset: 0 });
    flushSocketQueue(entry);
  });
  socket.on("end", () => {
    if (!entry.closed) writeMux(MUX_FIN, id);
  });
  socket.on("error", () => closeStream(id, true));
  socket.on("close", () => closeStream(id, true));
});

let muxBuf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  if (closed) return;
  const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  muxBuf = muxBuf.length ? Buffer.concat([muxBuf, part]) : part;
  while (muxBuf.length >= MUX_HEADER_BYTES) {
    const type = muxBuf[0];
    const streamId = muxBuf.readUInt32BE(1);
    const len = muxBuf.readUInt32BE(5);
    if (len > MAX_MUX_FRAME_BYTES) {
      shutdown(1);
      return;
    }
    if (muxBuf.length < MUX_HEADER_BYTES + len) break;
    const payload = len ? Buffer.from(muxBuf.subarray(MUX_HEADER_BYTES, MUX_HEADER_BYTES + len)) : Buffer.alloc(0);
    muxBuf = muxBuf.subarray(MUX_HEADER_BYTES + len);

    const entry = streams.get(streamId);
    if (!entry) continue;
    if (type === MUX_DATA) {
      const ok = entry.socket.write(payload);
      const sendCredit = () => {
        if (entry.closed) return;
        const credit = Buffer.allocUnsafe(4);
        credit.writeUInt32BE(payload.length >>> 0, 0);
        writeMux(MUX_WINDOW, streamId, credit);
      };
      if (ok) sendCredit();
      else entry.socket.once("drain", sendCredit);
    } else if (type === MUX_WINDOW) {
      if (payload.length === 4) {
        entry.sendWindow = Math.min(STREAM_WINDOW_BYTES * 4, entry.sendWindow + payload.readUInt32BE(0));
        flushSocketQueue(entry);
      }
    } else if (type === MUX_FIN) {
      try {
        entry.socket.end();
      } catch {
        closeStream(streamId, false);
      }
    } else if (type === MUX_RST) {
      closeStream(streamId, false);
    } else {
      shutdown(1);
      return;
    }
  }
});

function shutdown(code) {
  if (closed) return;
  closed = true;
  for (const id of [...streams.keys()]) closeStream(id, false);
  server.close();
  process.exit(code);
}

process.stdin.on("end", () => shutdown(0));
process.stdin.on("error", () => shutdown(1));
process.stdout.on("error", () => shutdown(1));
process.on("SIGTERM", () => shutdown(0));

server.on("error", () => shutdown(1));
server.listen(PROXY_PORT, "127.0.0.1", () => {
  try {
    fs.writeFileSync("/proxy/ready", "1", { mode: 0o644 });
  } catch {
    // Best-effort readiness marker.
  }
});
