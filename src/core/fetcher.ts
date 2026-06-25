const ARTICLE_HOSTS = new Set(["www.aipiaxi.com", "aipiaxi.com"]);

/** 从纯数字 ID 或 aipiaxi 链接(article-detail / 旧版 Index/post)提取剧本 ID */
export function extractArticleId(input: string): string | null {
  const s = input.trim();
  if (/^\d+$/.test(s)) return s;
  try {
    const u = new URL(s);
    if (!ARTICLE_HOSTS.has(u.hostname)) return null;
    const m =
      u.pathname.match(/^\/article-detail\/(\d+)/) ??
      u.pathname.match(/^\/Index\/post\/id\/(\d+)/i);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function articleUrl(id: string): string {
  return `https://www.aipiaxi.com/article-detail/${id}`;
}

export async function fetchArticlePage(id: string): Promise<string> {
  const res = await fetch(articleUrl(id), {
    headers: {
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      "accept-language": "zh-CN,zh;q=0.9",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`抓取失败:HTTP ${res.status}`);
  return await res.text();
}
