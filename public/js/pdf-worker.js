// Classic worker: the vendored browser build exposes pdfMake on self. Nothing
// here measures the DOM or consults installed fonts, screen size or CSS.
importScripts("./vendor/pdfmake-0.3.15.min.js?v=1");

const FONT_DIR = "/fonts/noto-serif-sc/";
const COLORS = ["#98553e", "#39678a", "#37664e", "#7e4975", "#79612f", "#39696f", "#68528f", "#705933", "#526b33", "#805269"];
const ANNOTATIONS = [
  ["performance", "演", "#83581c"], ["scene", "景", "#386d8c"], ["subtext", "心", "#745ba0"],
];
const pt = (mm) => mm * 72 / 25.4;

async function readAsset(url) {
  const response = await fetch(url, { credentials: "same-origin", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error("PDF 字体加载失败，请重试");
  return response;
}

async function paperFonts() {
  const manifest = await readAsset(FONT_DIR + "pdf-glyphs-v1.json");
  const cdn = manifest.headers.get("x-pia-font-base");
  const index = await manifest.json();
  const byGlyph = new Map();
  for (const [file, chars] of Object.entries(index)) {
    for (const ch of chars) byGlyph.set(ch, file);
  }
  const used = new Set();
  const missing = new Set();
  // Keep the same slice for consecutive glyphs so words and CJK punctuation
  // remain one paragraph for pdfmake's Unicode line breaker.
  function runs(value, style = {}) {
    const parts = [];
    for (const ch of String(value ?? "").replace(/\r\n?/g, "\n").replace(/\t/g, "    ")) {
      const font = byGlyph.get(ch === "\n" ? " " : ch);
      if (!font) {
        missing.add(ch);
        continue;
      }
      used.add(font);
      const last = parts.at(-1);
      if (last?.font === font) last.text += ch;
      else parts.push({ text: ch, font, ...style });
    }
    return parts;
  }
  const base = byGlyph.get(" ");
  used.add(base);
  async function load() {
    const files = [...used];
    let cursor = 0;
    const workers = Array.from({ length: Math.min(8, files.length) }, async () => {
      while (cursor < files.length) {
        const file = files[cursor++];
        const path = FONT_DIR + file;
        const readBytes = async (url) => (await readAsset(url)).arrayBuffer();
        const buffer = cdn ? await readBytes(cdn + path).catch(() => readBytes(path)) : await readBytes(path);
        const bytes = new Uint8Array(buffer);
        pdfMake.addVirtualFileSystem({ [file]: { data: bytes } });
        // Use numeric variation settings rather than a shared family name: each
        // WOFF2 slice must retain its own glyph table in the PDF engine cache.
        pdfMake.addFonts({ [file]: { normal: [file, { wght: 400 }], bold: [file, { wght: 650 }] } });
      }
    });
    await Promise.all(workers);
  }
  return { runs, base, missing, load };
}

function documentDefinition(job, fonts) {
  const { doc, annotations, analysis, myRoles, pictures, prefs, page, source, date } = job;
  const { runs } = fonts;
  const mobile = prefs.layout === "mobile";
  const mono = prefs.color === "mono";
  const ink = mono ? "#222222" : "#272322";
  const muted = mono ? "#555555" : "#595450";
  const accent = mono ? ink : "#81432d";
  const roles = new Map(doc.roles.map((r) => [r.name, mono ? ink : COLORS[((r.colorIndex % 10) + 10) % 10] || ink]));
  const mine = new Set(prefs.highlightMine ? myRoles : []);
  const width = pt(page.widthMm - 2 * page.marginX);
  const height = pt(page.heightMm - 2 * page.marginY);
  const content = [];
  const images = {};
  const imageKeys = new Map();
  function add(value, options = {}) {
    content.push({ text: runs(value), ...options });
  }
  function heading(value) {
    add(value, { fontSize: 14, bold: true, color: accent, margin: [0, 9, 0, 4] });
  }

  if (prefs.cover) add("走本记 · 台本批注", { color: accent, margin: [0, 18, 0, 8] });
  add(doc.title || "未命名剧本", { fontSize: mobile ? 22 : 27, bold: true, margin: [0, 0, 0, 8] });
  if (prefs.cover) {
    const count = doc.dialogueCount;
    add([source, `本号 ${doc.id}`, `${count} 句台词`].filter(Boolean).join("　·　"), { fontSize: 10, color: muted });
    if (doc.maybeTruncated) add("可能不完整（疑似截断或付费预览）", { color: accent });
  }
  const desc = doc.description;
  if (desc) add(desc, { margin: [0, 6, 0, 8] });
  if (prefs.cover) {
    if (doc.roles.length) heading("出场角色");
    for (const role of doc.roles) add(`${role.name}　${role.lineCount} 句`, { color: roles.get(role.name) });
    add("导出于 " + date, { color: muted, fontSize: 9, margin: [0, 12, 0, 0] });
  }

  const coverEnd = content.length;
  if (prefs.analysis && analysis) {
    heading("剧本分析");
    if (analysis.truncated) add("仅基于可见片段（疑似截断或付费预览），仅供参考");
    if (analysis.overview) { heading("剧情简介"); add(analysis.overview); }
    if (analysis.characters?.length) heading("人物小传");
    for (const c of analysis.characters || []) {
      add(c.name, { bold: true, color: roles.get(c.name) || ink });
      add(c.profile, { margin: [0, 0, 0, 5] });
    }
    if (analysis.performanceTips?.length) heading("演绎建议");
    for (const [i, tip] of (analysis.performanceTips || []).entries()) add(`${i + 1}. ${tip}`);
  }
  for (const p of doc.paragraphs) {
    if (p.type === "boundary") {
      content.push({ canvas: [{ type: "line", x1: 0, y1: 0, x2: width, y2: 0, lineWidth: 0.5, lineColor: mono ? "#bbbbbb" : "#bbb6ae" }], margin: [0, 5, 0, 5] });
    } else if (p.type === "image") {
      if (!p.src) continue;
      const pic = pictures.get(p.src);
      if (!pic) { add("[插图加载失败]", { color: muted }); continue; }
      if (!imageKeys.has(p.src)) {
        const key = "img" + imageKeys.size;
        imageKeys.set(p.src, key);
        images[key] = pic.data;
      }
      content.push({ image: imageKeys.get(p.src), fit: [Math.min(pic.width * 0.75, width), height - 12], alignment: "center", margin: [0, 6, 0, 6] });
    } else if (p.type === "dialogue" || p.type === "cast") {
      const color = roles.get(p.role) || ink;
      const label = { color, bold: true };
      if (p.type === "dialogue" && mine.has(p.role)) label.background = mono ? "#dedede" : "#f3e4bf";
      const cue = [p.voiceEffect && "【音】", p.cue].filter(Boolean).join(" ");
      const stack = [{ text: [
        ...runs((p.role || "?") + "　", label),
        ...runs(cue ? cue + " " : "", { color: muted }), ...runs(p.text),
      ], margin: [0, 5, 0, 1] }];
      if (p.type === "dialogue") {
        const ann = annotations[p.id];
        for (const [key, tag, tint] of ANNOTATIONS) {
          const note = ann?.[key];
          if (!prefs[key] || !note) continue;
          let line = note;
          if (key === "performance") {
            const cues = [];
            if (ann.entry === "cut") cues.push("抢话");
            else if (ann.entry === "beat") cues.push("停一拍");
            if (ann.distance === "whisper") cues.push("耳语");
            else if (ann.distance === "far") cues.push("远喊");
            if (cues.length) line = `[${cues.join("·")}] ${note}`;
          }
          stack.push({ text: runs(tag + "　" + line), fontSize: mobile ? 10 : 9, color: mono ? muted : tint, margin: [9, 0, 0, 0] });
        }
      }
      // pdfmake releases oversized stacks to flow across as many pages as needed.
      content.push({ stack, unbreakable: true });
    } else if (p.text?.trim()) {
      if (p.type === "heading") { heading(p.text); continue; }
      const kind = { sound: "音效", bgm: "BGM" }[p.type];
      const prefix = kind && !p.text.trimStart().toUpperCase().startsWith(kind) ? kind + "　" : "";
      add(prefix + p.text, {
        bold: ["emphasis", "announce"].includes(p.type),
        alignment: p.align === "center" || ["prelude", "lyrics"].includes(p.type) ? "center" : "left",
        color: kind ? accent : ink, margin: [0, 4, 0, 3],
      });
    }
  }
  if (prefs.cover && content[coverEnd]) content[coverEnd].pageBreak = "before";
  return {
    info: { title: doc.title || "剧本", creator: "走本记" },
    pageSize: { width: pt(page.widthMm), height: pt(page.heightMm) },
    pageMargins: [pt(page.marginX), pt(page.marginY), pt(page.marginX), pt(page.marginY)],
    defaultStyle: { font: fonts.base, color: ink, fontSize: mobile ? 13 : 11.5, lineHeight: 1.12 },
    images, content,
  };
}

self.onmessage = async ({ data }) => {
  try {
    const fonts = await paperFonts();
    const definition = documentDefinition(data, fonts);
    if (fonts.missing.size) {
      self.postMessage({ missing: [...fonts.missing].slice(0, 6).join(" ") });
      return;
    }
    await fonts.load();
    self.postMessage({ progress: "正在排版并嵌入文字…" });
    const blob = await pdfMake.createPdf(definition).getBlob();
    self.postMessage({ blob });
  } catch (error) {
    self.postMessage({ error: error.message || String(error) });
  }
};
