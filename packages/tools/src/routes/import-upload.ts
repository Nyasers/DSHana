// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/tools/src/routes/import-upload.ts — 分块上传入口（壳页 ↔ App 进程）
//
// 为什么要它：深蓝页面里的「导入 DeepSeek 会话」按钮把整个压缩包 POST 给 DSH，而壳页到 DSH 的那条
// relay 只认不带 body 的请求（1 MB 就 502、146 MB 直接 404）。App route 这层是另一条路——实测
// 16 MB 的 body 能整个到达 App 进程——所以页面把文件分块发到这里，App 拼成文件后走 submitStaged
// （拷进 staging、只把路径交给 DSH）。
//
// 端点（与 dshana-routes.ts 同一个 registrar）：
//   POST   /dshana/import-chunk?uploadId=<id>&index=<n>   一块二进制（content-type: application/octet-stream）
//   POST   /dshana/import-finish                           { uploadId, workspaceId? } → 拼文件并交给 DSH
//   DELETE /dshana/import-upload?uploadId=<id>             放弃一次上传，删掉已收的块
//
// 块先落在 `<dataDir>/.import-upload/<uploadId>/<index>.part`，拼好在 staging 目录成一份 zip；临时目录
// 无论成败都删。uploadId 只接受字母数字与短横，其它一律 400（它直接当目录名）。
import { mkdir, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { firstWorkspaceId, stagingDir, submitStaged } from "../actions/import.ts";

export const IMPORT_ROUTE_PREFIX = "/dshana";

const UPLOAD_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
/** 单块上限：实测 App route 能收 16 MB，这里留一半余量。 */
export const MAX_CHUNK_BYTES = 8 * 1024 * 1024;

const errText = (e: unknown): string => ((e as any)?.message as string) || String(e);

/** 一次上传的临时目录。 */
function uploadDir(dataDir: string, uploadId: string): string {
  return join(dataDir, ".import-upload", uploadId);
}

/**
 * 把收到的块写到临时目录。
 * @param dataDir - App 数据目录。
 * @param uploadId - 上传标识（已校验过形态）。
 * @param index - 块序号。
 * @param body - 块内容。
 * @returns 写入的字节数。
 */
async function writeChunk(dataDir: string, uploadId: string, index: number, body: Buffer): Promise<number> {
  const dir = uploadDir(dataDir, uploadId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, String(index).padStart(6, "0") + ".part"), body);
  return body.byteLength;
}

/**
 * 把块按序号拼成一个下载包，交给 DSH，并清掉临时目录。
 * @param ctx - App 上下文（要 ctx.network.fetch）。
 * @param dataDir - App 数据目录。
 * @param uploadId - 上传标识。
 * @param workspaceId - 目标工作区；缺省取第一个。
 * @param timeoutMs - 交给 DSH 那一步的超时。
 * @returns 交给 DSH 的结果（status 202 表示已接单）与拼出的文件大小。
 */
async function finishUpload(
  ctx: any,
  dataDir: string,
  uploadId: string,
  workspaceId: string,
  timeoutMs: number,
): Promise<{ ok: boolean; accepted: boolean; status: number; text: string; bytes: number; workspaceId: string }> {
  const dir = uploadDir(dataDir, uploadId);
  const parts = (await readdir(dir).catch(() => [] as string[])).filter((name) => name.endsWith(".part")).sort();
  if (parts.length === 0) {
    return { ok: false, accepted: false, status: 0, text: "这次上传没有收到任何数据块。", bytes: 0, workspaceId };
  }
  await mkdir(stagingDir(dataDir), { recursive: true });
  const zip = join(stagingDir(dataDir), "import-" + Date.now().toString(36) + "-" + Math.random().toString(16).slice(2, 10) + ".zip");
  const handle = await open(zip, "w");
  let bytes = 0;
  try {
    for (const part of parts) {
      const chunk = await readFile(join(dir, part));
      await handle.write(chunk);
      bytes += chunk.byteLength;
    }
  } finally {
    await handle.close();
  }
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);

  const target = workspaceId || firstWorkspaceId(join(dataDir, ".dsh"));
  const result = await submitStaged(ctx, { zipPath: zip, workspaceId: target, timeoutMs });
  return { ...result, bytes, workspaceId: target };
}

/**
 * 挂上分块上传的三个端点。
 * @param app - 宿主传入的 Hono sub-app（duck-typed）。
 * @param deps - 依赖（dataDir、ctx、log）。
 * @returns 同一个 app。
 */
export function registerImportUploadRoutes(app: any, deps: { dataDir: string; ctx?: any; log?: (...a: any[]) => void }) {
  const { dataDir, ctx } = deps;
  const log = deps.log || (() => {});
  const json = (c: any, status: number, body: any) =>
    typeof c?.json === "function" ? c.json(body, status) : { status, body };

  if (typeof app?.post === "function") {
    app.post(IMPORT_ROUTE_PREFIX + "/import-chunk", async (c) => {
      const uploadId = String((c?.req?.query?.("uploadId") || "")).trim();
      const indexText = String((c?.req?.query?.("index") || "")).trim();
      const index = Number(indexText);
      if (!UPLOAD_ID_RE.test(uploadId)) return json(c, 400, { ok: false, error: "uploadId 形态不对（字母数字与短横，8-64 位）" });
      if (!Number.isInteger(index) || index < 0) return json(c, 400, { ok: false, error: "index 必须是非负整数" });
      try {
        const raw = typeof c?.req?.arrayBuffer === "function"
          ? Buffer.from(await c.req.arrayBuffer())
          : Buffer.from(await c.req.text(), "binary");
        if (raw.byteLength === 0) return json(c, 400, { ok: false, error: "块内容为空" });
        if (raw.byteLength > MAX_CHUNK_BYTES) {
          return json(c, 413, { ok: false, error: "单块超过 " + Math.round(MAX_CHUNK_BYTES / 1048576) + " MB" });
        }
        const written = await writeChunk(dataDir, uploadId, index, raw);
        return json(c, 200, { ok: true, index, bytes: written });
      } catch (e) {
        log("warn", "[import-upload] 收块失败：" + errText(e));
        return json(c, 500, { ok: false, error: errText(e) });
      }
    });

    app.post(IMPORT_ROUTE_PREFIX + "/import-finish", async (c) => {
      try {
        const body = typeof c?.req?.json === "function" ? await c.req.json() : null;
        const uploadId = String(body?.uploadId || "").trim();
        const workspaceId = String(body?.workspaceId || "").trim();
        const timeoutSec = Number(body?.timeout);
        if (!UPLOAD_ID_RE.test(uploadId)) return json(c, 400, { ok: false, error: "uploadId 形态不对（字母数字与短横，8-64 位）" });
        const timeoutMs = timeoutSec > 0 ? Math.round(timeoutSec * 1000) : 30 * 60 * 1000;
        const result = await finishUpload(ctx, dataDir, uploadId, workspaceId, timeoutMs);
        log("info", "[import-upload] finish " + uploadId + " → " + result.status + " " + result.text);
        return json(c, result.ok ? 202 : 200, result);
      } catch (e) {
        log("warn", "[import-upload] finish 失败：" + errText(e));
        return json(c, 500, { ok: false, error: errText(e) });
      }
    });
  }

  if (typeof app?.delete === "function") {
    app.delete(IMPORT_ROUTE_PREFIX + "/import-upload", async (c) => {
      const uploadId = String((c?.req?.query?.("uploadId") || "")).trim();
      if (!UPLOAD_ID_RE.test(uploadId)) return json(c, 400, { ok: false, error: "uploadId 形态不对（字母数字与短横，8-64 位）" });
      await rm(uploadDir(dataDir, uploadId), { recursive: true, force: true }).catch(() => undefined);
      return json(c, 200, { ok: true });
    });
  }

  return app;
}

/** 注册信息（单测/诊断用）：挂载的端点清单（method path）。 */
export function importUploadRoutesTable() {
  return [
    ["POST", IMPORT_ROUTE_PREFIX + "/import-chunk"],
    ["POST", IMPORT_ROUTE_PREFIX + "/import-finish"],
    ["DELETE", IMPORT_ROUTE_PREFIX + "/import-upload"],
  ];
}
