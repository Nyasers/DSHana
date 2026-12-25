// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// tests/host/mux-relay.test.mjs — 中继分片模式的端到端契约（真起中继 + 真 socket）
// 覆盖：超限帧被切成多片且客户端重组逐字相同；回执驱动窗口（1 MiB 消息能全部走完）；
// 不回执时在窗口处停住且不断链；控制帧（ping/pong）不被大消息吞掉；
// 未声明分片时仍走原样透传（不切片、无回执）。
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { zstdDecompressSync } from "node:zlib";

import { startDshBridge } from "@dshana/host/bridge.ts";
import { OPCODE, framePayload, readFrameHeader, serializeFrame } from "../../packages/host/src/ws-frames.ts";
import {
  ChunkAssembler,
  MUX_CHUNK_BYTES,
  MUX_CHUNK_QUERY,
  MUX_CHUNK_QUERY_VALUE,
  decodeMuxControlFrame,
  decodeUtf8,
  encodeAck,
  encodeUtf8,
} from "@dshana/shared/mux-chunks.ts";

const KEY = "bridge-key-0123456789abcdef";
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 高熵文本：中继只对可压缩的文本有收益，验证分片本身时要用压不动的内容。 */
function randomText(length) {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=";
  let out = "";
  while (out.length < length) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

/** 极简上游：完成 WS 握手后把 socket 交给测试；记录它收到的帧（客户端帧带掩码，需解掩码）。 */
async function startUpstream() {
  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  const sockets = new Set();
  const frames = [];
  const waiters = [];
  let buffer = Buffer.alloc(0);
  let upgraded = null;
  let markReady = () => {};
  const ready = new Promise((resolve) => { markReady = resolve; });

  const pump = () => {
    for (;;) {
      const header = readFrameHeader(buffer);
      if (!header || buffer.length < header.totalLength) return;
      const raw = buffer.subarray(0, header.totalLength);
      buffer = buffer.subarray(header.totalLength);
      const frame = { opcode: header.opcode, payload: framePayload(header, raw) };
      frames.push(frame);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].match(frame)) { waiters.splice(i, 1)[0].resolve(frame); break; }
      }
    }
  };

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${createHash("sha1").update(key + GUID).digest("base64")}\r\n\r\n`,
    );
    upgraded = socket;
    markReady();
    socket.on("error", () => {});
    socket.on("data", (data) => { buffer = Buffer.concat([buffer, data]); pump(); });
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    ready,
    frames,
    send(opcode, payload) { upgraded.write(serializeFrame(opcode, payload)); },
    /** 把一整帧按 chunk 字节切开逐块写：模拟 TCP 分块到达，检验中继的缓冲与帧组装。 */
    sendInChunks(opcode, payload, chunkBytes) {
      const frame = serializeFrame(opcode, payload);
      for (let at = 0; at < frame.length; at += chunkBytes) {
        upgraded.write(frame.subarray(at, Math.min(at + chunkBytes, frame.length)));
      }
    },
    waitFrame(match, label, timeoutMs = 3000) {
      const hit = frames.find(match);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`等不到 ${label}`)), timeoutMs);
        waiters.push({ match, resolve: (f) => { clearTimeout(timer); resolve(f); } });
      });
    },
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

/** 载体替身：按 lib/mux-chunks.ts 的约定重组分片并回执（ack=false 时故意不回）。 */
function startCarrier(url, { ack = true } = {}) {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const assembler = new ChunkAssembler();
  const state = { texts: [], chunkFrames: 0, bytes: 0, closed: null };
  const waiters = [];
  const settle = () => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i].match(state)) { waiters.splice(i, 1)[0].resolve(state); }
    }
  };
  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") { state.texts.push(event.data); settle(); return; }
    const view = new Uint8Array(event.data);
    const control = decodeMuxControlFrame(view);
    if (control?.kind !== "chunk") return;
    state.chunkFrames += 1;
    state.bytes += control.payload.length;
    if (ack) ws.send(encodeAck(control.payload.length));
    const done = assembler.push(control.payload, control.last);
    if (done !== null) {
      // 中继对超限文本做了 zstd（每条消息独立），这里按信封标志解开再比文本。
      state.texts.push(control.compressed ? zstdDecompressSync(Buffer.from(done)).toString("utf8") : decodeUtf8(done));
    }
    settle();
  });
  ws.addEventListener("close", (event) => { state.closed = event.code; settle(); });
  return {
    ws,
    state,
    waitFor(match, label, timeoutMs = 4000) {
      if (match(state)) return Promise.resolve(state);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`等不到 ${label}`)), timeoutMs);
        waiters.push({ match, resolve: () => { clearTimeout(timer); resolve(state); } });
      });
    },
    close: () => { try { ws.close(); } catch { /* 忽略 */ } },
  };
}

// 分片路径的测试阈值。生产默认 64 MiB（等同不分片），端到端契约要覆盖分片就必须把
// 阈值降下来，否则每条测试消息都是单帧直发。
const TEST_CHUNK_BYTES = MUX_CHUNK_BYTES / 512; // 128 KiB
const TEST_WINDOW_BYTES = TEST_CHUNK_BYTES * 2; // 两片在途

function startBridge(upstream) {
  return startDshBridge({
    port: 0, bridgeKey: KEY, upstreamOrigin: upstream.origin, upstreamCookie: "dsh=1",
    chunkBytes: TEST_CHUNK_BYTES, windowBytes: TEST_WINDOW_BYTES,
  });
}

const chunkedUrl = (port, extra = "") =>
  `ws://127.0.0.1:${port}/api/remote.mux?dshBridge=${KEY}&${MUX_CHUNK_QUERY}=${MUX_CHUNK_QUERY_VALUE}${extra}`;

test("mux-relay: 超限消息切成多片，客户端重组逐字相同", async () => {
  const upstream = await startUpstream();
  const bridge = await startBridge(upstream);
  const carrier = startCarrier(chunkedUrl(bridge.port));
  try {
    await upstream.ready;
    const message = randomText(1_500_000);
    upstream.send(OPCODE.TEXT, encodeUtf8(message));
    await carrier.waitFor((s) => s.texts.includes(message), "重组后的完整消息");
    assert.ok(carrier.state.chunkFrames >= 3, "1.5 MB 高熵文本即使压过也要至少切成 3 片");
    assert.ok(carrier.state.bytes <= encodeUtf8(message).length, "分片载荷合计不应超过原文");
  } finally {
    carrier.close();
    await bridge.close();
    await upstream.close();
  }
});

test("mux-relay: 可压缩文本先压缩再切，片数明显少于原文所需", async () => {
  const upstream = await startUpstream();
  const bridge = await startBridge(upstream);
  const carrier = startCarrier(chunkedUrl(bridge.port));
  try {
    await upstream.ready;
    const message = "x".repeat(1_000_000);
    upstream.send(OPCODE.TEXT, encodeUtf8(message));
    await carrier.waitFor((s) => s.texts.includes(message), "解压后的完整消息");
    assert.ok(carrier.state.chunkFrames <= 2, "重复文本压到 1–2 片就够（未压缩要 8 片）");
    assert.ok(carrier.state.bytes < 100_000, "压缩后的线上字节应远少于 1 MB");
  } finally {
    carrier.close();
    await bridge.close();
    await upstream.close();
  }
});

test("mux-relay: 回执驱动窗口——1 MiB 消息（超过窗口）也能整条走完", async () => {
  const upstream = await startUpstream();
  const bridge = await startBridge(upstream);
  const carrier = startCarrier(chunkedUrl(bridge.port));
  try {
    await upstream.ready;
    const message = randomText(2_000_000);
    upstream.send(OPCODE.TEXT, encodeUtf8(message));
    await carrier.waitFor((s) => s.texts.includes(message), "整条 2 MiB 消息");
    assert.ok(carrier.state.bytes > TEST_WINDOW_BYTES, "总量应超过窗口，证明回执确实在放行后续分片");
    assert.ok(carrier.state.chunkFrames > TEST_WINDOW_BYTES / TEST_CHUNK_BYTES, "分片数应多于窗口内的片数");
  } finally {
    carrier.close();
    await bridge.close();
    await upstream.close();
  }
});

test("mux-relay: 客户端不回执时在窗口处停住（不把宿主 1 MiB 守卫撞爆）", async () => {
  const upstream = await startUpstream();
  const bridge = await startBridge(upstream);
  const carrier = startCarrier(chunkedUrl(bridge.port), { ack: false });
  try {
    await upstream.ready;
    const payload = encodeUtf8(randomText(2_000_000));
    upstream.send(OPCODE.TEXT, payload);
    await carrier.waitFor((s) => s.bytes > 0, "第一批分片");
    await sleep(200);
    assert.ok(carrier.state.bytes < payload.length, "不回执时不得把整条消息推完");
    assert.ok(carrier.state.bytes <= TEST_WINDOW_BYTES, "在途字节不得超过窗口");
    assert.equal(carrier.state.closed, null, "窗口用尽只是等待，不是断链");
  } finally {
    carrier.close();
    await bridge.close();
    await upstream.close();
  }
});

test("mux-relay: 控制帧（ping）不被大消息吞掉，pong 原样回到上游", async () => {
  const upstream = await startUpstream();
  const bridge = await startBridge(upstream);
  const carrier = startCarrier(chunkedUrl(bridge.port));
  try {
    await upstream.ready;
    upstream.send(OPCODE.TEXT, encodeUtf8(randomText(600_000)));
    upstream.send(OPCODE.PING, new Uint8Array([1, 2, 3]));
    const pong = await upstream.waitFrame((f) => f.opcode === OPCODE.PONG, "宿主回的 pong");
    assert.deepEqual([...pong.payload], [1, 2, 3], "pong 载荷应与 ping 一致");
  } finally {
    carrier.close();
    await bridge.close();
    await upstream.close();
  }
});

test("mux-relay: 未声明分片时仍走原样透传（大帧不切片、无回执）", async () => {
  const upstream = await startUpstream();
  const bridge = await startBridge(upstream);
  const carrier = startCarrier(`ws://127.0.0.1:${bridge.port}/api/remote.mux?dshBridge=${KEY}`);
  try {
    await upstream.ready;
    const message = "原样 " + "z".repeat(300_000);
    upstream.send(OPCODE.TEXT, encodeUtf8(message));
    await carrier.waitFor((s) => s.texts.includes(message), "原样透传的大帧");
    assert.equal(carrier.state.chunkFrames, 0, "原路不得出现二进制分片");
    await sleep(120);
    assert.equal(upstream.frames.length, 0, "原路不得有回执帧");
  } finally {
    carrier.close();
    await bridge.close();
    await upstream.close();
  }
});

// 生产配置的阈值是 MUX_CHUNK_BYTES（等于不分片），大 snapshot 走单帧直传路径。
// 这条用例把一帧拆成 8 KiB 逐块送达，检验缓冲与帧组装不依赖「一次到达」。
test("mux-relay: 整帧按 8 KiB 分块送达时，单帧直传仍逐字相同", async () => {
  const upstream = await startUpstream();
  const bridge = await startDshBridge({
    port: 0, bridgeKey: KEY, upstreamOrigin: upstream.origin, upstreamCookie: "dsh=1",
  });
  const carrier = startCarrier(chunkedUrl(bridge.port));
  try {
    await upstream.ready;
    const message = randomText(2_000_000);
    upstream.sendInChunks(OPCODE.TEXT, encodeUtf8(message), 8 * 1024);
    await carrier.waitFor((s) => s.texts.includes(message), "分块送达后重组的整条消息", 8000);
    assert.equal(carrier.state.chunkFrames, 0, "不分片配置下不该出现分片帧");
  } finally {
    carrier.close();
    await bridge.close();
    await upstream.close();
  }
});
