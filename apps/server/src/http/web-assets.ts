import { existsSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import type { Context, Hono } from "hono";
import { parseAccept } from "hono/utils/accept";
import { etagMatches, weakEtag } from "./etag.ts";

interface Asset {
  raw: Buffer<ArrayBuffer>;
  gzip: Buffer<ArrayBuffer>;
  br: Buffer<ArrayBuffer>;
  etag: string;
  type: string;
}

function makeAsset(raw: Buffer<ArrayBuffer>, type: string, etag: string): Asset {
  return {
    raw, type, etag,
    gzip: gzipSync(raw),
    br: brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }),
  };
}

export function selectEncoding(header: string | undefined): "br" | "gzip" | "raw" {
  if (!header) return "raw";
  const quality = new Map(parseAccept(header.toLowerCase()).map(({ type, q }) => [type, q]));
  const fallback = quality.get("*") ?? 0;
  const br = quality.get("br") ?? fallback;
  const gzip = quality.get("gzip") ?? fallback;
  if (Math.max(br, gzip) <= 0 || (quality.get("identity") ?? 0) > Math.max(br, gzip)) return "raw";
  return br >= gzip ? "br" : "gzip";
}

function serveAsset(c: Context, asset: Asset) {
  c.header("content-type", asset.type + "; charset=utf-8");
  c.header("etag", asset.etag);
  c.header("vary", "Accept-Encoding");
  if (etagMatches(c.req.header("if-none-match"), asset.etag)) return c.body(null, 304);
  const encoding = selectEncoding(c.req.header("accept-encoding"));
  if (encoding !== "raw") c.header("content-encoding", encoding);
  c.header("content-length", String(asset[encoding].length));
  return c.body(asset[encoding]);
}

// 生产构建的 HTML、JS 和 CSS 由同一次发布生成，只在启动时读盘。按文件名注册路由，
// 不直接对外提供 dist 中的服务端代码、清单和压缩副本。
async function loadBuilt(path: string): Promise<Asset> {
  const [raw, gzip, br] = await Promise.all(["", ".gz", ".br"].map(ext => readFile(path + ext)));
  const type = path.endsWith(".html") ? "text/html" : path.endsWith(".js") ? "text/javascript" : "text/css";
  return { raw, gzip, br, type, etag: await weakEtag(raw.toString()) };
}

// 源码模式仍允许直接编辑 public/，同一页面的并发刷新共享一次 stat。
function developmentPage(path: string) {
  let cached: { stamp: string; asset: Asset } | undefined;
  let pending: Promise<Asset> | undefined;
  async function refresh() {
    const { mtimeMs, size } = await stat(path);
    const stamp = mtimeMs + ":" + size;
    if (cached?.stamp === stamp) return cached.asset;
    const raw = await readFile(path);
    const asset = makeAsset(raw, "text/html", await weakEtag(raw.toString()));
    cached = { stamp, asset };
    return asset;
  }
  return () => pending ??= refresh().finally(() => { pending = undefined; });
}

export async function registerWebAssets(server: Hono, root: string, fontCss: string) {
  const built = existsSync(root);
  const font = makeAsset(Buffer.from(fontCss), "text/css", await weakEtag(fontCss));
  server.get("/css/font-assets.css", c => serveAsset(c, font));
  for (const page of ["index.html", "login.html", "admin.html", "studio.html"]) {
    const asset = built ? await loadBuilt(join(root, page)) : null;
    const refresh = developmentPage(join("public", page));
    const handler = async (c: Context) => serveAsset(c, asset ?? await refresh());
    server.get("/" + page, handler);
    if (page === "index.html") server.get("/", handler);
  }
  if (!built) return;
  const assets = new Map<string, Asset>();
  for (const dir of ["assets", "previous"]) {
    const path = join(root, dir);
    if (dir === "previous" && !existsSync(path)) continue;
    const names = (await readdir(path)).filter(name => /^[\w-]+\.(js|css)$/.test(name) && !assets.has(name));
    await Promise.all(names.map(async name => assets.set(name, await loadBuilt(join(path, name)))));
  }
  server.get("/assets/:name", c => {
    const asset = assets.get(c.req.param("name"));
    return asset ? serveAsset(c, asset) : c.notFound();
  });
}
