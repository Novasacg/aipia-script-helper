import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";

import { build } from "vite-plus";

const outDir = resolve("apps/server/dist/web");
const entries = ["main", "admin", "studio"];
const styles = ["base", "login", "app", "shelf", "reader", "admin", "studio"];
type Chunk = { file: string; imports?: string[] };
const manifest: Record<string, Chunk> = {};

// 登录入口独立打包，去掉只在登录后才需要的接口和弹窗逻辑。
for (const loginOnly of [false, true]) {
  const manifestPath = loginOnly ? ".vite/login.json" : ".vite/manifest.json";
  await build({
    configFile: false,
    root: resolve("public"),
    publicDir: false,
    build: {
      outDir,
      emptyOutDir: !loginOnly,
      target: "es2022",
      manifest: manifestPath,
      modulePreload: { polyfill: false },
      rolldownOptions: {
        external: /^\/js\/vendor\//,
        input: loginOnly
          ? [resolve("public/js/login.js")]
          : [
              ...entries.map((name) => resolve("public/js", name + ".js")),
              ...styles.map((name) => resolve("public/css", name + ".css")),
            ],
      },
    },
  });

  Object.assign(manifest, JSON.parse(await readFile(resolve(outDir, manifestPath), "utf8")));
}

// 模板由会话与路由选择，只预加载该入口的静态依赖，避免在书架拉取阅读器和 PDF。
function renderPage(html: string): string {
  const seen = new Set<string>();
  function preload(id: string): string {
    if (seen.has(id)) return "";
    seen.add(id);
    const { file, imports = [] } = manifest[id];
    return `<link rel="modulepreload" href="/${file}">\n` + imports.map(preload).join("");
  }
  return html
    .replace(/(?:<link rel="modulepreload" href="\/([^"]+)">\s*)+/g, (block) => {
      const id = block.match(/href="\/([^"]+)"/)![1];
      return preload(manifest[id] ? id : id.split("?")[0]);
    })
    .replace(/(href|src)="\/((?:css|js)\/[\w.-]+)\?v=[\w.-]+"/g, (attr, key, id) =>
      id === "css/font-assets.css" ? attr : `${key}="/${manifest[id].file}"`,
    );
}

// 首访复用登录页模板。只加载选中的入口，保留 /login.html 供退出、重登和直接访问。
const login = renderPage(await readFile("public/login.html", "utf8"));
await writeFile(resolve(outDir, "login.html"), login);
for (const page of ["index", "admin", "studio"]) {
  let html = renderPage(await readFile(`public/${page}.html`, "utf8"));
  if (page === "index") {
    const [_, assets, view, entry] = login.match(
      /(<link rel="stylesheet"[\s\S]+?)<\/head>\s*<body>([\s\S]+?)(<script type="module"[^>]+><\/script>)/,
    )!;
    html = html
      .replace(
        '<template id="shelf-assets">',
        () =>
          `<template id="login-assets">\n${assets}${entry}</template>\n<template id="shelf-assets">`,
      )
      .replaceAll('<link rel="stylesheet" href=', '<link rel="stylesheet" blocking="render" href=')
      .replace("</body>", () => `<template id="login-view">${view}</template>\n</body>`);
  }
  await writeFile(resolve(outDir, page + ".html"), html);
}

// 将高压缩比的 CPU 成本放在构建期，线上只协商编码并返回对应字节。
const files = [
  ...Object.values(manifest).map(({ file }) => file),
  "index.html",
  "login.html",
  "admin.html",
  "studio.html",
];
await Promise.all(
  files.map(async (file) => {
    const path = resolve(outDir, file);
    const bytes = await readFile(path);
    await Promise.all([
      writeFile(path + ".gz", gzipSync(bytes, { level: 9 })),
      writeFile(path + ".br", brotliCompressSync(bytes)),
    ]);
  }),
);
