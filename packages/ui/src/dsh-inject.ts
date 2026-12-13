// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/ui/src/dsh-inject.ts — 把 DSH 前端注入当前文档 + 提供 __DSH_TRANSPORT__（浏览器 ESM）
//
// 形态对齐官方样例 hana-dsh（它 runtime/bootstrap.js 的 src/ui/main.ts）：DSH 的 index.html
// 解析后注入本页（不用 iframe）——<base href> 指向中继前缀，DSH 的所有相对资源
// （./assets/*、manifest、favicon）与绝对路径请求都经 __DSH_TRANSPORT__ 重写到该前缀。
// 这消掉了 iframe 的两处代价：DSH 前端的 SPA 基址问题（绝对路径绕开代理前缀），以及
// iframe 的 surface 票据兜底。
//
// 宿主（DSH 内核）在 packages/client/connection 读 globalThis.__DSH_TRANSPORT__：
//   { fetch, openStream?, loadBundle?, ownsHost? }
// 本模块按浏览器面提供前三个（fetch/openStream/loadBundle）。
//
// 依赖：全部走浏览器原生 API（DOMParser / fetch / WebSocket / <script> 注入），无第三方包。

import {
  ChunkAssembler,
  MUX_CHUNK_BYTES,
  MUX_CHUNK_QUERY,
  MUX_CHUNK_QUERY_VALUE,
  decodeMuxControlFrame,
  decodeUtf8,
  encodeAck,
} from "@dshana/shared/mux-chunks.ts";
import { Decompress as ZstdDecompress } from "fzstd";

const DSH_INTERNAL_ORIGIN = "http://dsh.internal";

/** 相对引用解析：拒绝外部 origin，同前缀则原样返回，否则挂到中继前缀下。 */
export function resolveIndexAssetUrl(reference, privateBase) {
  const parsed = new URL(reference, DSH_INTERNAL_ORIGIN);
  if (parsed.origin !== DSH_INTERNAL_ORIGIN && parsed.origin !== privateBase.origin) {
    throw new Error("DSH index rejected external asset origin " + parsed.origin);
  }
  if (parsed.origin === privateBase.origin && parsed.pathname.startsWith(privateBase.pathname)) return parsed;
  return new URL(parsed.pathname.replace(/^\//, "") + parsed.search, privateBase);
}

/** 运行时 URL 重写：把 DSH 前端发出的（绝对或相对）请求映射到中继前缀下。 */
export function mapRuntimeUrl(input, privateBase, pageOrigin) {
  const url = new URL(input, pageOrigin);
  if (url.origin !== pageOrigin && url.origin !== DSH_INTERNAL_ORIGIN) {
    throw new Error("DSH transport rejected external origin " + url.origin);
  }
  // 已经在中继前缀下的地址原样返回。DSH 侧代码用 `document.baseURI`（注入后就是中继前缀）拼绝对地址，
  // 拼出来已经带着 `/_hana/<key>/`；再挂一层会生成双份前缀，DSH 收到 `/api/apps/dshana/routes/...`
  // 开头的路径只能 404——chat-import 的上传就是这么挂的。
  if (url.pathname.startsWith(privateBase.pathname) || RELAY_PATH_RE.test(url.pathname)) return url;
  return new URL(url.pathname.replace(/^\//, "") + url.search, privateBase);
}

/** fetch 传输：所有请求经中继前缀发出（同源凭据已由壳页持有）。 */
export function createRuntimeFetch(privateBase, pageOrigin = window.location.origin) {
  return (input, init) => {
    if (input instanceof Request) {
      const mapped = mapRuntimeUrl(input.url, privateBase, pageOrigin);
      const preserved = new Request(mapped, input);
      return fetch(new Request(preserved, { ...init, credentials: "same-origin" }));
    }
    return fetch(mapRuntimeUrl(input, privateBase, pageOrigin), { ...init, credentials: "same-origin" });
  };
}

/** bundle 传输：DSH 客户端插件 chunk 以 <script> 形式按中继前缀加载（保持执行顺序）。 */
export function loadRuntimeBundle(privateBase, pageOrigin = window.location.origin) {
  return (url) => new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = mapRuntimeUrl(url, privateBase, pageOrigin).toString();
    script.async = false;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("DSH bundle failed to load: " + url));
    document.head.append(script);
  });
}

// ---- 请求接管----
//
// 为什么需要它：`__DSH_TRANSPORT__` 是**内核 connection 客户端**的 opt-in 钩子，只兜住内核
// 自己的请求。DSH 侧其它代码（新插件、新调用点、非 fetch 载体）照旧打原生接口，而带前导斜杠
// 的裸路径连 `<base>` 都绕开（`/` 开头按 origin 解析，不走 base 的路径）——于是
// `/api/<命名空间>.<方法>`（DSH 的 Typert 文法是 `api/remote.mux`、`api/events.host` 这样）
// 落到**宿主源**上被凭据闸挡（403 missing_credential / 404）。`/api/present.host` 就是这
// 样漏的：每升一版 DSH，多一个调用点就多一个洞。
//
// 逐个包打补丁（client-hmr 与 ui-open-in-app）的成本随 DSH 版本线性涨。这里改成**一处接管**：
// 直接包住本页的请求原语，规则只有一条。
//
// 判定规则（必须可判定，所以只用三个条件）：
//   仅当 URL 的 origin 是当前文档（或 dsh.internal）**且** pathname 既不在宿主前缀白名单下、
//   也不已经挂在中继前缀下时，才把 pathname + search 挂到中继前缀（privateBase）下；其它一律原样放行。
//   白名单只有一条 `/api/apps/`：App surface 对宿主的一切访问都绑在 `/api/apps/<appId>/...`
//   （SDK 的 hana.api.fetch 也走它）。
//   "已在中继前缀下"那一条是 404 的修复：注入页的 `document.baseURI` 就是中继前缀，
//   DSH 侧代码用相对地址拼出来的 URL 已经带着 `/_hana/<key>/`，再挂一次会拼出双份前缀——
//   chat-import 的上传就是这样把 `/api/apps/dshana/routes/_runtime/…` 当成 DSH 路径发出去、拿 404 的。
//   外部 origin 既不重写也不报错——原生语义照旧；只有 opt-in 的 transport 才该抛。

/** 宿主侧路径前缀：这些前缀下的请求归宿主，不重写。 */
export const HOST_PATH_PREFIXES = ["/api/apps/"];

/** 中继前缀的固定段：`/_hana/<bridgeKey>/`。命中就说明这个 URL 已经映射过了。 */
const RELAY_PATH_RE = /^\/_hana\/[^/]+\//;

/**
 * 只接管这几个 scheme。其余（blob: / filesystem: / data: / about: / 扩展协议）一律按原生放行：
 * 它们的 origin 判定不可靠——`blob:https://<本页>/<uuid>` 解析出来的 origin 就是本页，
 * 内层 URL 整个塞进 pathname，于是会被误判成同页路径、改写成一个并不存在的地址。
 */
const RELAY_SCHEMES = new Set(["http:", "https:", "ws:", "wss:"]);

/**
 * 判定 + 重写：返回应发出的 URL；返回 null 表示按原生放行。
 * @param input 目标 URL（字符串或 URL 均可）
 * @param privateBase 中继前缀绝对 URL（尾带 /）
 * @param [opts]
 * @returns 应发出的 URL；null = 按原生放行
 */
export function resolveRelayUrl(
  input: string | URL,
  privateBase: URL,
  opts: { pageOrigin?: string; hostPrefixes?: string[] } = {},
): URL | null {
  const pageOrigin = opts.pageOrigin || window.location.origin;
  const hostPrefixes = opts.hostPrefixes || HOST_PATH_PREFIXES;
  let url;
  try { url = new URL(String(input), pageOrigin); } catch { return null; }
  if (!RELAY_SCHEMES.has(url.protocol)) return null;
  // ws:/wss: 的 origin 与页面的 http:/https: 不等值，按协议族归一后再比（WebSocket 载体
  // 自己带 http(s) URL 的情况真实存在，不能因为 scheme 写法把人拒了）。
  const samePage = url.origin.replace(/^ws/, "http") === pageOrigin.replace(/^ws/, "http");
  if (!samePage && url.origin !== DSH_INTERNAL_ORIGIN) return null;
  if (hostPrefixes.some((prefix) => url.pathname.startsWith(prefix))) return null;
  // 已经映射过的地址原样放行（见文件头第三条判定）：再挂一层就是双份前缀。
  if (privateBase && url.pathname.startsWith(privateBase.pathname)) return null;
  if (RELAY_PATH_RE.test(url.pathname)) return null;
  return new URL(url.pathname.replace(/^\//, "") + url.search + url.hash, privateBase);
}

/** WebSocket 专用映射：http(s) → ws(s)，判定同 resolveRelayUrl。 */
export function resolveRelaySocketUrl(
  input: string | URL,
  privateBase: URL,
  opts: { pageOrigin?: string; hostPrefixes?: string[] } = {},
): URL | null {
  const mapped = resolveRelayUrl(input, privateBase, opts);
  if (!mapped) return null;
  mapped.protocol = mapped.protocol === "https:" ? "wss:" : "ws:";
  return mapped;
}

/** 把原生构造器上的静态常量（CONNECTING/OPEN/CLOSING/CLOSED）搬到包装类上。 */
function inheritStatics(Wrapped, Native) {
  for (const key of Object.keys(Native)) {
    try { Wrapped[key] = Native[key]; } catch { /* 只读则跳过 */ }
  }
  return Wrapped;
}

/**
 * 接管本页的请求原语与元素资源：fetch / XMLHttpRequest / EventSource / WebSocket / sendBeacon，
 * 以及元素自己发起的资源加载（img / video / script / iframe 等的 src、link 的 href；
 * 属性赋值与 setAttribute 两条路）。
 * 只做一件事——把「发给本页 origin、且不属于宿主前缀」的 URL 改指中继前缀。
 * 覆盖不到的载体（CSS url()、srcset、innerHTML 解析出的属性、iframe 内部 realm、
 * Worker 内部的 fetch）见下面 installTransport 的覆盖边界说明。
 * @param privateBase 中继前缀绝对 URL（尾带 /）
 * @param [opts]
 * @returns disposer（逐个还原原生接口）
 */
export function installRequestTakeover(
  privateBase: URL,
  opts: { target?: any; navigator?: any; pageOrigin?: string; hostPrefixes?: string[] } = {},
): () => void {
  const target = opts.target || window;
  const pageOrigin = opts.pageOrigin || (target.location && target.location.origin) || window.location.origin;
  const nav = opts.navigator || target.navigator || (typeof navigator === "undefined" ? null : navigator);
  const conf = { pageOrigin, hostPrefixes: opts.hostPrefixes || HOST_PATH_PREFIXES };
  const relay = (input) => resolveRelayUrl(input, privateBase, conf);
  const undo: Array<() => void> = [];

  const originalFetch = target.fetch;
  const nativeFetch = typeof originalFetch === "function" ? originalFetch.bind(target) : null;
  const NativeXHR = target.XMLHttpRequest;
  const NativeEventSource = target.EventSource;
  const NativeWebSocket = target.WebSocket;
  const originalBeacon = nav ? nav.sendBeacon : null;
  const nativeBeacon = typeof originalBeacon === "function" ? originalBeacon.bind(nav) : null;

  if (nativeFetch) {
    target.fetch = (input, init) => {
      if (input instanceof Request) {
        const mapped = relay(input.url);
        if (!mapped) return nativeFetch(input, init);
        return nativeFetch(new Request(mapped, input), { ...init, credentials: "same-origin" });
      }
      const mapped = relay(input);
      if (!mapped) return nativeFetch(input, init);
      return nativeFetch(mapped, { ...init, credentials: "same-origin" });
    };
    undo.push(() => { target.fetch = originalFetch; });
  }

  if (NativeXHR && NativeXHR.prototype && typeof NativeXHR.prototype.open === "function") {
    const nativeOpen = NativeXHR.prototype.open;
    NativeXHR.prototype.open = function open(method, url, ...rest) {
      const mapped = relay(url);
      return nativeOpen.call(this, method, mapped ? mapped.toString() : url, ...rest);
    };
    undo.push(() => { NativeXHR.prototype.open = nativeOpen; });
  }

  if (NativeEventSource) {
    class RelayedEventSource extends NativeEventSource {
      constructor(url, config) {
        const mapped = relay(url);
        super(mapped ? mapped.toString() : url, config);
      }
    }
    target.EventSource = inheritStatics(RelayedEventSource, NativeEventSource);
    undo.push(() => { target.EventSource = NativeEventSource; });
  }

  if (NativeWebSocket) {
    class RelayedWebSocket extends NativeWebSocket {
      constructor(url, protocols) {
        const mapped = resolveRelaySocketUrl(url, privateBase, conf);
        const next = mapped ? mapped.toString() : url;
        if (protocols === undefined) super(next);
        else super(next, protocols);
      }
    }
    target.WebSocket = inheritStatics(RelayedWebSocket, NativeWebSocket);
    undo.push(() => { target.WebSocket = NativeWebSocket; });
  }

  if (nativeBeacon) {
    try {
      nav.sendBeacon = (url, data) => {
        const mapped = relay(url);
        return nativeBeacon(mapped ? mapped.toString() : url, data);
      };
      undo.push(() => { nav.sendBeacon = originalBeacon; });
    } catch { /* 宿主对象不可改则跳过 */ }
  }

  // ---- 元素资源：与请求原语同一处接管 ----
  //
  // 请求原语只兜住「脚本发起」的访问。元素资源（img / video 的 src、link 的 href）由浏览器自己
  // 发起，既不经请求原语、也不受 <base> 约束（前导斜杠的绝对路径按 origin 解析，不继承 base 的
  // 路径）——插件以绝对路径伺服资源时整类落到宿主源上被凭据闸挡。这里把同一判定挂到元素资源的
  // 写入入口：属性访问器与 setAttribute 两条路都要接（`img.src = x` 不走 setAttribute）。
  //
  // 有意不覆盖，各自原因不同：
  //   · CSS url()、srcset 列表：一个值里带多条 URL，要按各自语法切分，不是单值重写能做的；
  //   · innerHTML 解析出的属性：解析器直接落属性，不经过这里的任何入口；
  //   · iframe 内部 realm 的请求：原型补丁只作用于本窗口，子文档有自己的 Element 与 fetch；
  //   · Worker 内部的 fetch：靠 __DSH_FILE_UPLOAD__ 钩子避免走那条路。
  const RESOURCE_SRC_TAGS = new Set(["IMG", "VIDEO", "AUDIO", "SOURCE", "TRACK", "IFRAME", "SCRIPT", "EMBED"]);
  /** 空值照原生传下去：`src = ""` 是清空语义，映射成中继前缀就变成真的去取一次。 */
  const remapElementUrl = (value) => (value == null || value === "" ? null : relay(value));

  // video / audio 的 src 访问器定义在 HTMLMediaElement.prototype 上（子类原型上取不到描述符），
  // 所以挂父类而不是分别挂两个子类——后者会静默落空，只剩 setAttribute 那条路还活着。
  const resourceProps: Array<[any, string]> = [
    [target.HTMLImageElement, "src"],
    [target.HTMLScriptElement, "src"],
    [target.HTMLIFrameElement, "src"],
    [target.HTMLMediaElement, "src"],
    [target.HTMLSourceElement, "src"],
    [target.HTMLTrackElement, "src"],
    [target.HTMLEmbedElement, "src"],
    [target.HTMLLinkElement, "href"],
  ];
  for (const [Ctor, prop] of resourceProps) {
    const desc = Ctor && Ctor.prototype ? Object.getOwnPropertyDescriptor(Ctor.prototype, prop) : null;
    if (!desc || typeof desc.set !== "function") continue;
    const nativeSet = desc.set;
    try {
      Object.defineProperty(Ctor.prototype, prop, {
        ...desc,
        set(value: any) {
          const mapped = remapElementUrl(value);
          return nativeSet.call(this, mapped ? mapped.toString() : value);
        },
      });
      undo.push(() => { try { Object.defineProperty(Ctor.prototype, prop, desc); } catch { /* 忽略 */ } });
    } catch { /* 不可改的宿主对象则跳过 */ }
  }

  const NativeElement = target.Element;
  if (NativeElement && NativeElement.prototype && typeof NativeElement.prototype.setAttribute === "function") {
    const nativeSetAttribute = NativeElement.prototype.setAttribute;
    try {
      NativeElement.prototype.setAttribute = function setAttribute(name: any, value: any) {
        const attr = String(name).toLowerCase();
        const tag = this && this.tagName ? String(this.tagName).toUpperCase() : "";
        // 只认资源标签的 src 与 <link> 的 href：a.href 是导航语义、base.href 是解析基准，
        // 改它们换的是页面语义，不是把同源资源换个入口。
        const isResource = (attr === "src" && RESOURCE_SRC_TAGS.has(tag)) || (attr === "href" && tag === "LINK");
        if (isResource) {
          const mapped = remapElementUrl(value);
          if (mapped) value = mapped.toString();
        }
        return nativeSetAttribute.call(this, name, value);
      };
      undo.push(() => { try { NativeElement.prototype.setAttribute = nativeSetAttribute; } catch { /* 忽略 */ } });
    } catch { /* 不可改的宿主对象则跳过 */ }
  }

  return () => {
    for (const restore of undo.reverse()) {
      try { restore(); } catch { /* 忽略 */ }
    }
  };
}

// ---- 远程流载体（api/remote.mux WS 上的多路复用）----
//
// 失败语义（跨 bundle 契约，别改）：本载体的失败经 DSH 的 `normalizeConnectionStream`
// 归一（packages/api/gateway/src/client/index.ts），那一层**只看结构标记不看 instanceof**——
// 页半与内核半是两份独立 bundle，`RemoteStreamCarrierError` 的类身份跨不过去。标记挂在
// 抛出的 Error 上：
//   · `{ kind: 'carrier' }` = 物理载体丢失（socket 断/开不出/帧不合协议）。DSH 侧据此按
//     **可重试**处理：连接代次仍在位时立刻重开一次，日志流保留已发布窗口、按游标续上。
//     丢了它，同一个失败会被 `RemoteStream.read()` 判成终态故障折成 `gateway/internal`，
//     会话历史流一次性死掉（界面停在「历史加载失败」，重连也救不回来）。
//   · `{ kind: 'remote', code, details }` = 宿主交付的逻辑失败，带上域码与 details，
//     让 DSH 侧重建出带码的 RemoteError（否则业务码全被折成 `gateway/internal`）。
// 载体失败必须按 socket 身份收场：旧 socket 迟到的 close/error 不得误杀新载体上的在途流。
const MAX_STREAMS = 128;
/** 标记键名（DSH 侧固定读这个属性名，不是我们的私有约定）。 */
const STREAM_FAILURE = "dshRemoteStreamFailure";

/** 载体失败（物理链接丢失）：kind:'carrier'，DSH 侧按可重试的载体丢失处理。 */
export function carrierFailure(message, cause?) {
  const error: any = cause === undefined ? new Error(message) : new Error(message, { cause });
  error.name = "DSHStreamCarrierError";
  error[STREAM_FAILURE] = { kind: "carrier" };
  return error;
}

/**
 * 一条压缩帧解压后的字节上限：与分片协议的单片上限同源（见 lib/mux-chunks.ts）。
 * 超过它的帧按「解不出来」收场——载体上的后续内容已不可信，摘掉重开。
 */
export const MAX_INFLATED_BYTES = MUX_CHUNK_BYTES;

/** zstd 帧魔数（小端读出的值）。 */
const ZSTD_FRAME_MAGIC = 0xfd2fb528;

/** 读小端无符号整数（本文件只用到 4 字节以内）。 */
function readLE(bytes, at, count) {
  let value = 0;
  for (let i = 0; i < count; i += 1) value += bytes[at + i] * 2 ** (8 * i);
  return value;
}

/**
 * 读帧头声明的缓冲需求。
 *
 * fzstd 在回调之前就按帧头分配窗口（single-segment 帧按声明的解压尺寸），而 zstd 允许声明到
 * 2 GB 级——那个分配发生在我们的输出上限生效**之前**，所以预算必须在这里先核。
 * @param bytes - zstd 帧字节。
 * @returns 帧头声明的字节数（窗口或整帧解压尺寸）。
 */
export function declaredFrameBytes(bytes) {
  if (bytes.length < 6) throw new Error("DSH frame is too short to be a zstd frame");
  if (readLE(bytes, 0, 4) !== ZSTD_FRAME_MAGIC) throw new Error("DSH frame is not a zstd frame");
  const descriptor = bytes[4];
  const singleSegment = (descriptor >> 5) & 1;
  const sizeFlag = descriptor >> 6;
  const dictionaryBytes = (descriptor & 3) === 3 ? 4 : descriptor & 3;
  // 尺寸字段宽度：single-segment 且未声明时为 1，否则按标志位取 1 / 2 / 4 / 8。
  const sizeBytes = sizeFlag === 0 ? singleSegment : 1 << sizeFlag;
  if (sizeBytes > 4) return Number.MAX_SAFE_INTEGER; // 8 字节声明：任何上限都拦，不必读完
  if (!singleSegment) {
    const base = 2 ** (10 + (bytes[5] >> 3));
    return base + (base / 8) * (bytes[5] & 7);
  }
  const at = 5 + dictionaryBytes;
  if (bytes.length < at + sizeBytes) throw new Error("DSH frame header is truncated");
  return sizeBytes === 0 ? 0 : readLE(bytes, at, sizeBytes) + (sizeFlag === 1 ? 256 : 0);
}

/**
 * 解开一条压缩信封消息（中继用 zstd 逐条压，见 lib/mux-chunks.ts 的 CHUNK_ZSTD）。
 *
 * 用 fzstd：纯 JS 的 zstd 解码器，约 9 KB gzip，比 brotli 那套 wasm（203 KB）小一个数量级。
 * 解压是**同步**的，所以派发不用排队——同一条 mux 流上的顺序天然是对的。
 *
 * 上限分两道守：帧头声明的缓冲需求（fzstd 在回调之前就分配它，那里拦不住）先核一遍；
 * 真正的解压在流式解码器里逐块累加，同样超限即抛错。两道都由调用方按解压失败收场。
 * @param bytes - 拼好的 zstd 字节。
 * @param limit - 解压输出的字节上限（默认 MAX_INFLATED_BYTES）。
 * @returns UTF-8 明文。
 */
export function inflateFrame(bytes, limit = MAX_INFLATED_BYTES) {
  const declared = declaredFrameBytes(bytes);
  if (declared > limit) throw new Error("DSH frame declares " + declared + " bytes, over " + limit);
  const parts = [];
  let total = 0;
  const stream = new ZstdDecompress((chunk) => {
    if (!chunk.length) return;
    total += chunk.length;
    if (total > limit) throw new Error("DSH frame inflates past " + limit + " bytes");
    parts.push(chunk);
  });
  stream.push(bytes, true);
  if (parts.length === 1) return decodeUtf8(parts[0]);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return decodeUtf8(out);
}

/** 宿主交付的逻辑失败：kind:'remote' + 域码 + details，DSH 侧原样重建成带码的 RemoteError。 */
export function remoteStreamFailure(message, code, details, cause?) {
  const error: any = cause === undefined ? new Error(message) : new Error(message, { cause });
  error.name = "DSHStreamRemoteError";
  error[STREAM_FAILURE] = {
    kind: "remote",
    code: typeof code === "string" && code ? code : "gateway/internal",
    details: details && typeof details === "object" ? details : {},
  };
  return error;
}

/** 一条远端流的收件箱（push/finish/next）。首个失败定音：后到的帧与失败不改写它。 */
class Inbox {
  values: any[];
  done: boolean;
  failure: any;
  wake: (() => void) | null;
  constructor() {
    this.values = [];
    this.done = false;
    this.failure = null;
    this.wake = null;
  }
  push(value) {
    if (this.done) return;
    this.values.push(value);
    if (this.wake) { const w = this.wake; this.wake = null; w(); }
  }
  finish(error) {
    if (this.done) return;
    this.done = true;
    this.failure = error || null;
    // 失败丢弃已缓冲的帧（那些帧属于一条已经不可信的流）；**正常收尾（end 帧）不清缓冲**——
    // item 先到、end 后到而消费端此刻没挂在 next() 上时，清掉就是真丢数据，
    // 日志流会看到「干净收尾但少一条 entry」而判协议违规。
    if (this.failure) this.values.length = 0;
    if (this.wake) { const w = this.wake; this.wake = null; w(); }
  }
  async next() {
    while (!this.values.length && !this.done) {
      await new Promise<void>((resolve) => { this.wake = resolve; });
    }
    if (this.values.length) return { value: this.values.shift(), done: false };
    if (this.failure) throw this.failure;
    return { value: undefined, done: true };
  }
}

/** 经 api/remote.mux WS 复用多条远端流的载体（对齐样例的 DshStreamMux）。 */
export function createStreamMux(
  privateBase: any,
  WebSocketCtor: any = window.WebSocket,
) {
  const wsUrl = new URL("api/remote.mux", privateBase);
  wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
  // 声明本页支持承载面分片：中继据此把超限帧按尺寸切开（宿主的 1 MiB 上游帧上限）。
  // 不声明就走原样透传（约定见 lib/mux-chunks.ts）。
  wsUrl.searchParams.set(MUX_CHUNK_QUERY, MUX_CHUNK_QUERY_VALUE);
  let socket: WebSocket | null = null;
  const streams = new Map<string, any>();
  let nextId = 0;
  /** 分片重组：一条消息的分片在同一载体上连续到达，换载体即作废。 */
  const assembler = new ChunkAssembler();

  /** 让当前全部在途流以同一失败收场（先摘表再逐个 finish：收场期间到达的帧无处投递）。 */
  const failAll = (error) => {
    if (!streams.size) return;
    const pending = [...streams.values()];
    streams.clear();
    for (const inbox of pending) inbox.finish(error);
  };

  /**
   * 一条物理载体失联：先摘掉它（后续 open 会另起一条 socket），再让在途流以载体失败收场。
   * 按身份判定——旧 socket 迟到的 error/close 不能误杀新载体上的流。
   */
  const lost = (s, error) => {
    if (s !== socket) return;
    socket = null;
    assembler.reset();
    failAll(error);
  };

  const receiveText = (raw, s) => {
    let frame;
    try { frame = JSON.parse(String(raw)); } catch {
      // 帧不合协议：对端状态已不可信，连整条载体一起摘下（重开一条），
      // 取向同内核客户端的「畸形帧 → 关 4002」。
      lost(s, carrierFailure("DSH stream carrier sent invalid JSON"));
      try { s.close(4002, "invalid Remote stream frame"); } catch { /* 忽略 */ }
      return;
    }
    const inbox = frame && typeof frame.streamId === "string" ? streams.get(frame.streamId) : undefined;
    if (!inbox) return;
    if (frame.type === "item") inbox.push(frame.value);
    else if (frame.type === "end") { inbox.finish(); streams.delete(frame.streamId); }
    else if (frame.type === "error") {
      const failure = frame.error && typeof frame.error === "object" ? frame.error : {};
      inbox.finish(remoteStreamFailure(
        typeof failure.message === "string" && failure.message ? failure.message : "DSH remote stream failed",
        failure.code,
        failure.details,
      ));
      streams.delete(frame.streamId);
    }
  };

  /**
   * 一帧入站数据：文本是 DSH 的 mux 帧；二进制只可能是分片信封（见 lib/mux-chunks.ts）。
   * 每收一片回一次执，中继据此放行后续分片——宿主对下游缓冲另有一条 1 MiB 守卫，
   * 只把帧切小不够，发得快一样会被它掐掉。
   */
  const receive = (data, s) => {
    if (typeof data === "string") { receiveText(data, s); return; }
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data)
      : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : null;
    if (bytes === null) return;
    const control = decodeMuxControlFrame(bytes);
    if (control === null || control.kind !== "chunk") return; // 不是本模块的约定：忽略
    const done = assembler.push(control.payload, control.last);
    try { s.send(encodeAck(control.payload.length)); } catch { /* 载体已断：等 onclose 收场 */ }
    if (done === null) return;
    if (!control.compressed) { receiveText(decodeUtf8(done), s); return; }
    let text;
    try {
      text = inflateFrame(done);
    } catch (error) {
      // 解压失败与「帧不合协议」同等对待：载体上的后续内容已不可信，摘掉重开。
      lost(s, carrierFailure("DSH stream carrier could not decode a frame", error));
      try { s.close(4002, "undecodable compressed frame"); } catch { /* 忽略 */ }
      return;
    }
    receiveText(text, s);
  };

  const connect = () => {
    if (socket && (socket.readyState === WebSocketCtor.OPEN || socket.readyState === WebSocketCtor.CONNECTING)) return socket;
    // 换代前先把旧载体收场：CLOSING/CLOSED 的 socket 上还挂着在途流，而它的 close 事件
    // 已经在路上（因身份判定会被丢弃），不显式收掉那些流就永久悬挂在 streams 里。
    if (socket) lost(socket, carrierFailure("DSH stream carrier closed"));
    const s = new WebSocketCtor(wsUrl.toString());
    s.binaryType = "arraybuffer"; // 分片是二进制帧：按 ArrayBuffer 收（免 Blob 的异步读取）
    assembler.reset(); // 新载体上不会再有上一条消息的分片
    socket = s; // 先登记：onerror/onclose 与 onmessage 都按身份判定
    s.onmessage = (event) => { if (s === socket) receive(event.data, s); };
    s.onerror = () => lost(s, carrierFailure("DSH stream carrier failed"));
    s.onclose = () => lost(s, carrierFailure("DSH stream carrier closed"));
    return s;
  };

  /** 发一帧。返回 false = 这条载体当场不可用（调用方按载体失败收场，不在死载体上空等）。 */
  const send = (frame): boolean => {
    const s = connect();
    const data = JSON.stringify(frame);
    if (s.readyState === WebSocketCtor.OPEN) {
      try { s.send(data); } catch { lost(s, carrierFailure("DSH stream carrier failed")); return false; }
      return true;
    }
    if (s.readyState === WebSocketCtor.CONNECTING) {
      // 握手完成后补发；期间载体若已换代，这一帧属于旧代次，丢弃（对端进程已随载体消失）。
      s.addEventListener("open", () => { try { if (s === socket) s.send(data); } catch { /* 忽略 */ } }, { once: true });
      return true;
    }
    // 既非 OPEN 也非 CONNECTING：connect() 不该交出来；真出现就按已关闭收场。
    lost(s, carrierFailure("DSH stream carrier closed"));
    return false;
  };

  return {
    url: wsUrl.toString(),
    async *openStream(endpoint, payload, signal) {
      if (signal && signal.aborted) throw signal.reason || new DOMException("Aborted", "AbortError");
      if (streams.size >= MAX_STREAMS) throw new Error("Too many DSH remote streams");
      const streamId = "hana-" + (++nextId);
      const inbox = new Inbox();
      // 先发 open 帧再登记：帧只可能在 open 之后到达，而 send 期间可能发生载体换代——
      // 登记早了会把这条刚发出去的流一并收掉（open 帧已出门，本地却当它死了）。
      // payload 必须成键出现：宿主按 exactKeys 校验 open 帧，缺键会关掉整条载体（1008），
      // 不是在途的一条流。undefined 由 JSON 丢弃，这里补成 null（正常路径永远是参数信封对象）。
      if (!send({ type: "open", streamId, endpoint, payload: payload === undefined ? null : payload })) {
        throw carrierFailure("DSH stream carrier closed before opening stream");
      }
      streams.set(streamId, inbox);
      const abort = () => {
        try { send({ type: "cancel", streamId }); } catch { /* 忽略 */ }
        inbox.finish(signal && signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
        streams.delete(streamId);
      };
      if (signal) signal.addEventListener("abort", abort, { once: true });
      try {
        for (;;) {
          const next = await inbox.next();
          if (next.done) return;
          yield next.value;
        }
      } finally {
        if (signal) signal.removeEventListener("abort", abort);
        if (streams.delete(streamId)) { try { send({ type: "cancel", streamId }); } catch { /* 忽略 */ } }
      }
    },
    dispose() {
      // 页面收尾（pagehide）：不属于载体丢失，按终态处理（与内核客户端 close() 同语义）。
      const dying = socket as any;
      socket = null;
      failAll(new Error("DSH stream carrier disposed"));
      try { if (dying) dying.close(); } catch { /* 忽略 */ }
    },
  };
}

/** 追加一个 script（module 或 classic），按顺序执行。 */
function appendScript(source: string, module = false): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    if (module) script.type = "module";
    script.src = source;
    script.async = false;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("DSH script failed: " + String(source).replace(/\/_(?:surface|hana)\/[^/]+/g, "/[private]")));
    document.head.append(script);
  });
}

/**
 * 把 DSH 的 index.html 注入当前文档：设 <base>，搬 head 里的 stylesheet/modulepreload/
 * 内联与外部 script，最后加载 module entry；卸载壳页自举 UI，准备 #root 容器。
 * @param indexHtml DSH index 原文（经中继取回）
 * @param privateBase 中继前缀绝对 URL（尾带 /）
 * @param [opts] 形如 { containerId }（缺省 "root"）
 */
export async function injectDshIndex(
  indexHtml: string,
  privateBase: URL,
  opts: { containerId?: string } = {},
): Promise<void> {
  const containerId = (opts && opts.containerId) || "root";
  const parsed = new DOMParser().parseFromString(indexHtml, "text/html");
  // 清掉壳页自举 UI，准备 DSH 挂载容器
  const boot = document.getElementById("hana-dsh-boot");
  if (boot) boot.remove();
  let container = document.getElementById(containerId);
  if (!container) {
    container = document.createElement("div");
    container.id = containerId;
    document.body.append(container);
  } else {
    container.replaceChildren();
  }
  // base 必须先于任何资源解析插入
  const base = document.createElement("base");
  base.href = privateBase.toString();
  document.head.prepend(base);
  // head 忠实搬运，**保持原顺序**（样式与脚本的相对次序决定优先级；只搬不重排）。
  // 两条要点：① <style> 必须一起搬——主题插件的静态 fallback 就挂在它上面，漏搬即丢；
  // ② 内联/外部脚本与样式在同一趟有序遍历里处理，不按类型分块。
  // module entry 最后加载（它依赖前面的东西）。
  let moduleEntry: string | null = null;
  for (const node of parsed.head.children) {
    const tag = node.tagName.toLowerCase();
    if (tag === "link") {
      const rel = node.getAttribute("rel") || "";
      if (rel !== "stylesheet" && rel !== "modulepreload") continue;
      const href = node.getAttribute("href");
      if (!href) continue;
      const next = document.createElement("link");
      next.rel = (node as HTMLLinkElement).rel;
      next.href = resolveIndexAssetUrl(href, privateBase).toString();
      if ((node as HTMLLinkElement).crossOrigin) next.crossOrigin = (node as HTMLLinkElement).crossOrigin;
      document.head.append(next);
      continue;
    }
    if (tag === "style") {
      const style = document.createElement("style");
      if (node.id) style.id = node.id;
      style.textContent = node.textContent;
      document.head.append(style);
      continue;
    }
    if (tag !== "script") continue;
    const src = node.getAttribute("src");
    const isModule = (node.getAttribute("type") || "").toLowerCase() === "module";
    if (isModule && src) { moduleEntry = src; continue; }
    if (!src) {
      const script = document.createElement("script");
      script.textContent = node.textContent;
      document.head.append(script);
      continue;
    }
    await appendScript(resolveIndexAssetUrl(src, privateBase).toString());
  }
  if (!moduleEntry) throw new Error("DSH index did not declare a module entry");
  // body 内联脚本（**必须早于 module entry**）：dsh 自己的 boot-theme 行就在 <body> 开头——
  // 它设 documentElement.style.colorScheme、body[data-ds-dark-theme]、--dsh-content-font-size。
  // 漏了它 dsh 的明暗标记与内容字号就不会初始化。
  for (const source of parsed.body.querySelectorAll("script:not([src])")) {
    const script = document.createElement("script");
    script.textContent = source.textContent;
    document.head.append(script);
  }
  await appendScript(resolveIndexAssetUrl(moduleEntry, privateBase).toString(), true);
}

/**
 * 从宿主的 pick 结果里取路径：没有（用户取消）返回 null。DSH 的目录流程把 null 当取消。
 * @param result - `hana.resources.pick` 的返回值。
 * @returns 选中的绝对路径，或 null。
 */
export function pickedPathOf(result) {
  const first = result && Array.isArray(result.resources) ? result.resources[0] : null;
  const path = first && typeof first === "object" && typeof first.path === "string" ? first.path : "";
  return path || null;
}

/**
 * 安装 `__DSH_DIRECTORY_PICKER__`（DSH 客户端在目录流程激活时读它）。
 *
 * DSH 的 native 目录流程有两个来源：本地桌面桥（官方桌面壳由 preload 注入）优先，没桥才叫宿主
 * 进程的 OS chooser。后者要在宿主进程里 spawn 一个 worker 子进程跑 `IFileOpenDialog`（koffi 走 COM），
 * 还先合成一次 Alt 把弹窗抢到前台——上游写明它只适合「操作者坐在宿主屏幕前」，而本形态里受管
 * runtime 是沙箱里的后台子进程，那条路开不出来（客户端就把异常当错误弹出来）。这里注入桥：弹窗改由
 * 宿主出（`hana.resources.pick`，`mode=directory`），用户面对的是自己的机器，不经沙箱。
 * @param sdk - 壳页的宿主 UI SDK。它在本包里是**模块作用域的导入**（app 脚本的
 *   `import { hana } from "@hana/plugin-sdk"`），不在 `globalThis` 上，所以调用方必须传进来；
 *   全局只当兼底，供别的宿主形态。
 * @returns disposer：删掉桥（并恢复先前的值）。
 */
export function installDirectoryPickerBridge(sdk) {
  const host = globalThis as any;
  const previous = host.__DSH_DIRECTORY_PICKER__;
  host.__DSH_DIRECTORY_PICKER__ = {
    async pick() {
      const api = sdk || host.hana;
      if (!api || !api.resources || typeof api.resources.pick !== "function") {
        throw new Error(api ? "宿主 SDK 里没有 resources.pick" : "壳页没拿到宿主 SDK（它不在 globalThis 上，得由壳页传）");
      }
      return pickedPathOf(await api.resources.pick({ mode: "directory" }));
    },
  };
  return () => {
    try { delete host.__DSH_DIRECTORY_PICKER__; } catch { /* 忽略 */ }
    if (previous !== undefined) host.__DSH_DIRECTORY_PICKER__ = previous;
  };
}

/**
 * 安装 __DSH_TRANSPORT__ 与 __DSH_FILE_UPLOAD__（注入 index 前调用）。返回 disposer。
 *
 * 覆盖边界（全树核对）：`__DSH_TRANSPORT__` 在全树里**只有
 * DSH 内核的 connection 客户端（dsh-client-connection）在读**，所以它只兜住内核自己的请求；
 * 浏览器侧其余 DSH 插件一律走原生 fetch/EventSource 或各自的钩子：
 *   · dsh-client-file-upload 读 `globalThis.__DSH_FILE_UPLOAD__`（官方为此设的钩子）。不设它
 *     → 回退到内联 Worker 载体（Blob Worker），而 Worker 里的 fetch 是**同源**（= 当前文档的
 *     宿主源，不是中继前缀）→ 宿主凭据闸 403 missing_credential。官方 ui/bootstrap.js 也是
 *     在这里一并设的（__DSH_FILE_UPLOAD__ 挨着 __DSH_TRANSPORT__）。
 *   · dsh-client-ui-open-in-app 的 /open-in-app/apps（裸 fetch）没有官方钩子可接，会落到宿主源
 *     被 403；这一处**逐个打补丁**：fetch 换 __DSH_TRANSPORT__.fetch（integrations/ui-open-in-app）。
 *     client-hmr 已不在名单里：它的 plugin-events 走 connection 的 Remote 流载体，不再有 EventSource。
 *
 * 一处接管：installRequestTakeover 直接包住本页的 fetch / XMLHttpRequest / EventSource /
 * WebSocket / sendBeacon 五原语，以及元素自己发起的资源加载（img / video / script / iframe 等的
 * src、link 的 href；属性赋值与 setAttribute 两条路），凡「发给本页 origin、且不在宿主前缀
 * /api/apps/ 下」的 URL 一律改指中继前缀。
 * 上面那处逐包补丁保留（同一目标、互为兼容，不另增第三处）；__DSH_TRANSPORT__ 仍是内核 connection
 * 客户端的 opt-in 通道，语义不变（它对外部 origin 抛错，接管层则原样放行）。
 */
export interface DshTransport {
  /** 整页收尾（pagehide）：还原全部接管 + 断流。 */
  dispose(): void;
}

export function installTransport(
  privateBase: URL,
  { role, bridge, sdk }: { role?: string; bridge?: Record<string, unknown>; sdk?: any } = {},
): DshTransport {
  // 请求接管先装：它必须早于任何 DSH 侧代码执行（注入 index 前调用本函数）。
  const restoreTakeover = installRequestTakeover(privateBase);
  const mux = createStreamMux(privateBase, undefined);
  const runtimeFetch = createRuntimeFetch(privateBase);
  window.__DSH_TRANSPORT__ = {
    fetch: runtimeFetch,
    openStream: (endpoint, payload, signal) => mux.openStream(endpoint, payload, signal),
    loadBundle: loadRuntimeBundle(privateBase),
  };
  window.__DSH_FILE_UPLOAD__ = { fetch: runtimeFetch };
  // 宿主桥：DSH 客户端集成（integrations/ui-layout 等）读此对象判断「本文件属于哪个面」。
  // 名字是我们的（样例叫 __HANA_DSH__，我们写自己的 overlay，不沿用它的全局名）。
  //   role       main 卡 → workspace（中+右，无 DSH 侧栏）；FP 面板 → navigation（纯侧栏）。
  //   runtimeUrl 把路径映射到私有运行时基址——给**不能被 fetch 型 transport 包装**的载体用：
  //              dsh-client-hmr 的 EventSource 只能换地址（样例 bridge.runtimeUrl(EVENTS_ENDPOINT)）。
  window.__DSHANA__ = {
    role: role || "workspace",
    runtimeUrl: (path) => mapRuntimeUrl(String(path), privateBase, window.location.origin).toString(),
    // 壳页传入的额外桥面（当前是设置视图读/写/订阅，见 packages/ui/src/app.ts 的 VIEW_STATE_API）：
    // integrations/ui-settings-general 靠它做「FP 点设置、主卡打开」。
    ...(bridge && typeof bridge === "object" ? bridge : {}),
  };
  // 剪贴板：不做任何接管。宿主能力 `app/ui/clipboard-write` 已撤（card slot 里本就不允许），
  // 而嵌入场景的 `navigator.clipboard.writeText` 又被 Permissions-Policy 关死——两条路都不通，
  // 装影子只会把失败变成“看起来好像做过什么”。交给 DSH 上游 `writeClipboard` 自己如实报错。

  // 目录选择器桥：同样必须在 DSH 注入之前（客户端在流程激活时读一次）。SDK 由壳页传入——
  // 它是模块作用域的导入，不在 globalThis 上。
  const restoreDirectoryPicker = installDirectoryPickerBridge(sdk);
  return {
    dispose() {
      try { restoreDirectoryPicker(); } catch { /* 忽略 */ }
      try { restoreTakeover(); } catch { /* 忽略 */ }
      try { delete window.__DSH_TRANSPORT__; } catch { /* 忽略 */ }
      try { delete window.__DSH_FILE_UPLOAD__; } catch { /* 忽略 */ }
      try { delete window.__DSHANA__; } catch { /* 忽略 */ }
      mux.dispose();
    },
  };
}
