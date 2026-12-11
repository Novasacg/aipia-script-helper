import { sha256Hex } from "../core/hash.ts";

export async function weakEtag(body: string): Promise<string> {
  return `W/"${(await sha256Hex(body)).slice(0, 16)}"`;
}

/** 按 RFC 9110 弱比较匹配 If-None-Match(支持逗号分隔列表、通配符与强/弱前缀差异)。 */
export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const target = etag.replace(/^W\//, "");
  return header.split(",").some((part) => {
    const trimmed = part.trim();
    return trimmed === "*" || trimmed.replace(/^W\//, "") === target;
  });
}
