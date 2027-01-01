import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { createApiServer } from "../src/api.ts";
import {
  NOTE_ASSET_MAX_BYTES,
  NoteAssetError,
  addNoteAsset,
  getNoteAsset,
  removeNoteAsset,
} from "../src/note_assets.ts";
import type { ServiceContext } from "../src/service.ts";

const TOKEN = "t".repeat(32);
const roots: string[] = [];

function tmpRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vra-note-assets-"));
  roots.push(root);
  return root;
}

function cleanupRoot(root: string): void {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理阶段忽略 */ }
}

after(() => {
  for (const root of roots) cleanupRoot(root);
});

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("png-body"),
]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF = Buffer.from("GIF89a-gif-body", "latin1");
const WEBP = Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.from([0x10, 0, 0, 0]), Buffer.from("WEBPbody", "latin1")]);
const TEXT = Buffer.from("笔记附件正文\n", "utf8");

function ctxFor(root: string): ServiceContext {
  return { repoRoot: root, dataRoot: root, python: "python3", node: process.execPath };
}

async function withServer(fn: (base: string, root: string, port: number) => Promise<void>): Promise<void> {
  const root = tmpRoot();
  const server = createApiServer(ctxFor(root), { token: TOKEN, bodyTimeoutMs: 10_000 });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await fn(`http://127.0.0.1:${port}`, root, port);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanupRoot(root);
  }
}

async function upload(
  base: string,
  name: unknown,
  content: unknown,
  token = TOKEN,
): Promise<{ res: Response; body: unknown }> {
  const res = await fetch(`${base}/note-assets`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ name, content_base64: content }),
  });
  const body = await res.json().catch(() => null);
  return { res, body };
}

async function getAsset(
  base: string,
  id: string,
  opts: { download?: string; token?: string } = {},
): Promise<Response> {
  const url = `${base}/note-assets/${id}${opts.download ? `?download=${opts.download}` : ""}`;
  return fetch(url, { headers: { Authorization: `Bearer ${opts.token ?? TOKEN}` } });
}

async function deleteAsset(base: string, id: string): Promise<Response> {
  return fetch(`${base}/note-assets/${id}/delete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ id }),
  });
}

test("上传/取回/删除往返:图片默认 inline、文档 attachment、中文文件名与元数据落盘", async () => {
  await withServer(async (base, root) => {
    const name = "复盘截图 2026-12-31.png";
    const up = await upload(base, name, PNG.toString("base64"));
    assert.equal(up.res.status, 201);
    const meta = up.body as { id: string; name: string; kind: string; mime: string; size: number; created_at: string };
    assert.match(meta.id, /^[0-9a-f]{32}$/);
    assert.equal(meta.name, name);
    assert.equal(meta.kind, "image");
    assert.equal(meta.mime, "image/png");
    assert.equal(meta.size, PNG.length);
    assert.ok(!Number.isNaN(Date.parse(meta.created_at)));
    assert.equal("path" in meta, false, "API 不回传磁盘路径");
    assert.equal(JSON.stringify(meta).includes("png-body"), false, "API 不回传正文");

    const filePath = path.join(root, "note-assets", "files", meta.id);
    const metaPath = path.join(root, "note-assets", "meta", `${meta.id}.json`);
    assert.deepEqual(fs.readFileSync(filePath), PNG);
    assert.equal(JSON.parse(fs.readFileSync(metaPath, "utf8")).id, meta.id);

    const found = getNoteAsset(root, meta.id);
    assert.ok(found);
    assert.equal(found!.kind, "image");
    assert.deepEqual(fs.readFileSync(found!.path), PNG);

    const inline = await getAsset(base, meta.id);
    assert.equal(inline.status, 200);
    assert.equal(inline.headers.get("content-type"), "image/png");
    assert.equal(inline.headers.get("x-content-type-options"), "nosniff");
    const inlineDisp = inline.headers.get("content-disposition") ?? "";
    assert.ok(inlineDisp.startsWith("inline; filename*=UTF-8''"), inlineDisp);
    assert.equal(decodeURIComponent(inlineDisp.slice(inlineDisp.indexOf("UTF-8''") + 7)), name);
    assert.match(inline.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.deepEqual(Buffer.from(await inline.arrayBuffer()), PNG);

    const dl = await getAsset(base, meta.id, { download: "1" });
    assert.equal(dl.status, 200);
    const dlDisp = dl.headers.get("content-disposition") ?? "";
    assert.ok(dlDisp.startsWith("attachment; filename*=UTF-8''"), dlDisp);
    assert.equal(decodeURIComponent(dlDisp.slice(dlDisp.indexOf("UTF-8''") + 7)), name);
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), PNG);

    const docName = "理念笔记中文名.md";
    const doc = await upload(base, docName, TEXT.toString("base64"));
    assert.equal(doc.res.status, 201);
    const dm = doc.body as { id: string; name: string; kind: string; mime: string; size: number; created_at: string };
    assert.equal(dm.name, docName);
    assert.equal(dm.kind, "file");
    assert.equal(dm.mime, "text/markdown; charset=utf-8");
    assert.equal(dm.size, TEXT.length);

    const docRes = await getAsset(base, dm.id);
    assert.equal(docRes.status, 200);
    assert.equal(docRes.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(docRes.headers.get("x-content-type-options"), "nosniff");
    const docDisp = docRes.headers.get("content-disposition") ?? "";
    assert.ok(docDisp.startsWith("attachment; filename*=UTF-8''"), "非图片默认 attachment");
    assert.equal(decodeURIComponent(docDisp.slice(docDisp.indexOf("UTF-8''") + 7)), docName);
    assert.equal(await docRes.text(), TEXT.toString("utf8"));

    const del = await deleteAsset(base, meta.id);
    assert.equal(del.status, 200);
    assert.deepEqual(await del.json(), { removed: true });
    assert.equal(fs.existsSync(filePath), false);
    assert.equal(fs.existsSync(metaPath), false);
    const gone = await getAsset(base, meta.id);
    assert.equal(gone.status, 404);
    assert.equal((await gone.json() as { error: string }).error, "no_such_asset");
    const delAgain = await deleteAsset(base, meta.id);
    assert.equal(delAgain.status, 200);
    assert.deepEqual(await delAgain.json(), { removed: false }, "删除幂等");

    // 鉴权:没有有效 Bearer 一律 401;GET 列表 / 目录不暴露
    assert.equal((await getAsset(base, dm.id, { token: "wrong" })).status, 401);
    assert.equal((await upload(base, "x.txt", TEXT.toString("base64"), "wrong")).res.status, 401);
    assert.equal((await deleteAsset(base, dm.id)).status, 200);
    assert.equal((await fetch(`${base}/note-assets`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 404);
    assert.equal((await fetch(`${base}/note-assets/${dm.id}/extra`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 404);
  });
});

test("拒绝空文件、超 25MB、非 base64、危险类型与伪装图片;接受白名单扩展名与真实 MIME", async () => {
  const root = tmpRoot();
  try {
    const rejected = async (input: { name?: unknown; content_base64?: unknown }, code?: string) => {
      await assert.rejects(
        addNoteAsset(root, input),
        (e: unknown) => e instanceof NoteAssetError && (code === undefined || e.code === code),
        `${JSON.stringify(input).slice(0, 120)} 应被拒绝`,
      );
    };
    await rejected({ name: "empty.txt", content_base64: "" }, "empty_asset");
    await rejected({ name: "bad.txt", content_base64: "!!!not-base64!!!" }, "bad_asset_content");
    await rejected({ name: "missing.txt" }, "bad_asset_content");
    await rejected({ name: "", content_base64: TEXT.toString("base64") }, "bad_asset_name");
    await rejected({ name: "   ", content_base64: TEXT.toString("base64") }, "bad_asset_name");
    await rejected({ name: "x".repeat(121) + ".txt", content_base64: TEXT.toString("base64") }, "bad_asset_name");
    await rejected({ name: "noext", content_base64: TEXT.toString("base64") }, "unsupported_asset_type");
    for (const blocked of ["page.html", "page.htm", "logo.svg", "script.js", "style.css", "run.exe", "lib.dll", "a.bat", "a.cmd", "a.ps1", "a.sh", "a.jar", "a.msi", "a.dmg", "a.app"]) {
      await rejected({ name: blocked, content_base64: TEXT.toString("base64") }, "blocked_asset_type");
    }
    await rejected({ name: "fake.png", content_base64: Buffer.from("<html><script>alert(1)</script></html>").toString("base64") }, "asset_type_mismatch");
    await rejected({ name: "fake.svg.png", content_base64: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64") }, "asset_type_mismatch");
    await rejected({ name: "wrong.jpg", content_base64: PNG.toString("base64") }, "asset_type_mismatch");
    await rejected({ name: "wrong.gif", content_base64: Buffer.from("not-gif").toString("base64") }, "asset_type_mismatch");
    await rejected({ name: "wrong.webp", content_base64: Buffer.from("RIFF0000NOPE").toString("base64") }, "asset_type_mismatch");

    const big = Buffer.alloc(NOTE_ASSET_MAX_BYTES + 1, 0x61);
    await rejected({ name: "big.txt", content_base64: big.toString("base64") }, "asset_too_large");
    assert.equal(fs.existsSync(path.join(root, "note-assets")), false, "被拒的上传不留下目录或半截文件");

    const files: [string, string][] = [
      [".pdf", "application/pdf"],
      [".txt", "text/plain; charset=utf-8"],
      [".md", "text/markdown; charset=utf-8"],
      [".markdown", "text/markdown; charset=utf-8"],
      [".csv", "text/csv; charset=utf-8"],
      [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
      [".xls", "application/vnd.ms-excel"],
      [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
      [".doc", "application/msword"],
      [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
      [".ppt", "application/vnd.ms-powerpoint"],
      [".zip", "application/zip"],
    ];
    for (const [ext, mime] of files) {
      const meta = await addNoteAsset(root, { name: `资料${ext}`, content_base64: TEXT.toString("base64") });
      assert.equal(meta.kind, "file", ext);
      assert.equal(meta.mime, mime, ext);
    }
    const images: [string, Buffer, string][] = [
      [".png", PNG, "image/png"],
      [".jpg", JPEG, "image/jpeg"],
      [".jpeg", JPEG, "image/jpeg"],
      [".gif", GIF, "image/gif"],
      [".webp", WEBP, "image/webp"],
    ];
    for (const [ext, buf, mime] of images) {
      const meta = await addNoteAsset(root, { name: `图片${ext}`, content_base64: buf.toString("base64") });
      assert.equal(meta.kind, "image", ext);
      assert.equal(meta.mime, mime, ext);
    }
    // 支持 data URL 形态的 base64
    const dataUrl = await addNoteAsset(root, { name: "data-url.png", content_base64: `data:image/png;base64,${PNG.toString("base64")}` });
    assert.equal(dataUrl.kind, "image");

    // 文件名安全化:目录部分去掉、原名不参与磁盘路径
    const safe = await addNoteAsset(root, { name: "../sub/../../截图.png", content_base64: PNG.toString("base64") });
    assert.equal(safe.name, "截图.png");
    const storedNames = fs.readdirSync(path.join(root, "note-assets", "files"));
    assert.ok(storedNames.every((f) => /^[0-9a-f]{32}$/.test(f)), "磁盘文件名只有随机 32 位 hex id");
    assert.equal(fs.existsSync(path.join(root, "截图.png")), false);
    assert.equal(fs.existsSync(path.join(root, "note-assets", "截图.png")), false);
  } finally {
    cleanupRoot(root);
  }
});

test("非法 id / 路径穿越 / 损坏元数据 / 缺失文件 / 符号链接都被受控拒绝,删除幂等", async () => {
  await withServer(async (base, root) => {
    for (const bad of ["../x", "abc", "a".repeat(31), "g".repeat(32), "A".repeat(32), "a".repeat(33)]) {
      assert.throws(() => getNoteAsset(root, bad), (e: unknown) => e instanceof NoteAssetError && e.code === "bad_asset_id");
      await assert.rejects(removeNoteAsset(root, bad), (e: unknown) => e instanceof NoteAssetError && e.code === "bad_asset_id");
    }
    assert.equal(getNoteAsset(root, "a".repeat(32)), null);
    assert.equal(await removeNoteAsset(root, "a".repeat(32)), false, "删除不存在的 id 幂等");

    assert.equal((await getAsset(base, "..%2Fsecret")).status, 400);
    assert.equal((await getAsset(base, "not-an-id")).status, 400);
    const missing = await getAsset(base, "f".repeat(32));
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as { error: string }).error, "no_such_asset");
    const badDel = await deleteAsset(base, "not-an-id");
    assert.equal(badDel.status, 400);

    // 损坏元数据 / 结构不对 / 类型不匹配
    const meta = await addNoteAsset(root, { name: "a.png", content_base64: PNG.toString("base64") });
    const metaPath = path.join(root, "note-assets", "meta", `${meta.id}.json`);
    const filePath = path.join(root, "note-assets", "files", meta.id);
    fs.writeFileSync(metaPath, "{broken");
    assert.throws(() => getNoteAsset(root, meta.id), (e: unknown) => e instanceof NoteAssetError && e.code === "asset_corrupt");
    const badGet = await getAsset(base, meta.id);
    assert.equal(badGet.status, 400);
    assert.equal((await badGet.json() as { error: string }).error, "asset_corrupt");

    fs.writeFileSync(metaPath, JSON.stringify({ ...meta, extra: 1 }));
    assert.throws(() => getNoteAsset(root, meta.id), (e: unknown) => e instanceof NoteAssetError && e.code === "asset_corrupt");
    fs.writeFileSync(metaPath, JSON.stringify({ ...meta, kind: "file", mime: "application/pdf" }));
    assert.throws(() => getNoteAsset(root, meta.id), (e: unknown) => e instanceof NoteAssetError && e.code === "asset_corrupt");
    fs.writeFileSync(metaPath, JSON.stringify({ ...meta, id: "c".repeat(32) }));
    assert.throws(() => getNoteAsset(root, meta.id), (e: unknown) => e instanceof NoteAssetError && e.code === "asset_corrupt");

    // 恢复元数据;文件大小不一致 / 缺失
    fs.writeFileSync(metaPath, JSON.stringify(meta));
    fs.writeFileSync(filePath, PNG.subarray(0, PNG.length - 1));
    assert.throws(() => getNoteAsset(root, meta.id), (e: unknown) => e instanceof NoteAssetError && e.code === "asset_corrupt");
    fs.unlinkSync(filePath);
    assert.throws(() => getNoteAsset(root, meta.id), (e: unknown) => e instanceof NoteAssetError && e.code === "asset_missing");

    // 符号链接:附件文件被换掉 → 读取 / 删除都拒绝,不碰外部文件
    const outside = tmpRoot();
    const victim = path.join(outside, "victim.txt");
    fs.writeFileSync(victim, "outside");
    fs.symlinkSync(victim, filePath);
    assert.throws(() => getNoteAsset(root, meta.id), (e: unknown) => e instanceof NoteAssetError && e.code === "asset_path_symlink");
    const symlinkGet = await getAsset(base, meta.id);
    assert.equal(symlinkGet.status, 400);
    assert.equal((await symlinkGet.json() as { error: string }).error, "asset_path_symlink");
    await assert.rejects(removeNoteAsset(root, meta.id), (e: unknown) => e instanceof NoteAssetError && e.code === "asset_path_symlink");
    assert.equal(fs.readFileSync(victim, "utf8"), "outside");

    // 损坏元数据仍可由 remove 清理,且幂等
    const meta2 = await addNoteAsset(root, { name: "b.txt", content_base64: TEXT.toString("base64") });
    fs.writeFileSync(path.join(root, "note-assets", "meta", `${meta2.id}.json`), "{broken");
    assert.equal(await removeNoteAsset(root, meta2.id), true);
    assert.equal(fs.existsSync(path.join(root, "note-assets", "files", meta2.id)), false);
    assert.equal(await removeNoteAsset(root, meta2.id), false);
  });

  // 存储目录本身是符号链接(含悬空链接)时拒绝写入 / 读取,且不写到外部目录
  const root = tmpRoot();
  const outside = tmpRoot();
  fs.symlinkSync(outside, path.join(root, "note-assets"));
  try {
    await assert.rejects(
      addNoteAsset(root, { name: "c.png", content_base64: PNG.toString("base64") }),
      (e: unknown) => e instanceof NoteAssetError && e.code === "asset_path_symlink",
    );
    assert.deepEqual(fs.readdirSync(outside), [], "外部目录未被写入");
  } finally {
    cleanupRoot(root);
    cleanupRoot(outside);
  }

  const danglingRoot = tmpRoot();
  const danglingOutside = tmpRoot();
  fs.mkdirSync(path.join(danglingRoot, "note-assets", "meta"), { recursive: true });
  fs.mkdirSync(path.join(danglingRoot, "note-assets", "files"), { recursive: true });
  const danglingId = "d".repeat(32);
  fs.symlinkSync(path.join(danglingOutside, "missing.json"), path.join(danglingRoot, "note-assets", "meta", `${danglingId}.json`));
  try {
    assert.throws(
      () => getNoteAsset(danglingRoot, danglingId),
      (e: unknown) => e instanceof NoteAssetError && e.code === "asset_path_symlink",
      "悬空符号链接也要识别",
    );
  } finally {
    cleanupRoot(danglingRoot);
    cleanupRoot(danglingOutside);
  }
});

test("HTTP 上传错误受控(4xx JSON)、超大请求体 413、数据库目录未被创建", async () => {
  await withServer(async (base, root, port) => {
    const empty = await upload(base, "empty.txt", "");
    assert.equal(empty.res.status, 400);
    assert.equal((empty.body as { error: string }).error, "empty_asset");

    const html = await upload(base, "evil.html", Buffer.from("<html></html>").toString("base64"));
    assert.equal(html.res.status, 400);
    assert.equal((html.body as { error: string }).error, "blocked_asset_type");

    const svg = await upload(base, "evil.svg", Buffer.from("<svg/>").toString("base64"));
    assert.equal(svg.res.status, 400);
    assert.equal((svg.body as { error: string }).error, "blocked_asset_type");

    const disguised = await upload(base, "evil.png", Buffer.from("<html><script>x</script></html>").toString("base64"));
    assert.equal(disguised.res.status, 400);
    assert.equal((disguised.body as { error: string }).error, "asset_type_mismatch");

    const badBase64 = await upload(base, "a.txt", "not base64 $$$");
    assert.equal(badBase64.res.status, 400);
    assert.equal((badBase64.body as { error: string }).error, "bad_asset_content");

    assert.equal(fs.existsSync(path.join(root, "note-assets")), false, "被拒的上传不创建存储目录");

    // 请求体超过上传路由的上限:按 Content-Length 直接 413(不读整个请求体)
    const maxBody = Math.ceil(NOTE_ASSET_MAX_BYTES * 1.4) + 16 * 1024;
    const tooBig = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1", port, method: "POST", path: "/note-assets",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${TOKEN}`,
          "Content-Length": String(maxBody + 100),
        },
      }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on("error", () => { /* 服务端提前拒绝后可能 reset */ });
      req.flushHeaders();
    });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.headers.connection, "close");
    const parsed = JSON.parse(tooBig.body) as { error: string; retryable: boolean };
    assert.equal(parsed.error, "body_too_large");
    assert.equal(parsed.retryable, false);
  });
});
