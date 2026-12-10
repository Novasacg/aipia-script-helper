import { JSONParser } from "@streamparser/json";

const ANALYSIS_LIMITS = { overview: 420, profile: 220, tip: 180 } as const;

export function analysisText(value: string, field: keyof typeof ANALYSIS_LIMITS): string {
  const limit = ANALYSIS_LIMITS[field];
  const text = value.trim();
  if (text.length <= limit) return text;
  let end = 0, count = 0;
  for (const char of text) {
    end += char.length;
    if (++count === limit) break;
  }
  return text.slice(0, end);
}

export type AnalysisPart =
  | { field: "overview"; text: string }
  | { field: "profile"; name: string; text: string }
  | { field: "tip"; index: number; text: string };

/** 每次模型尝试独占一份草稿。订阅者可读取最新字段，不能修改。 */
export type AnalysisDraft = ReadonlyMap<string, AnalysisPart>;

export function createAnalysisPreview(roles: string[], publish: (draft: AnalysisDraft) => void) {
  const draft = new Map<string, AnalysisPart>();
  const allowed = new Set(roles);
  const names = new Map<number, string>();
  const profiles = new Map<number, string>();
  const parser = new JSONParser({
    paths: ["$.overview", "$.characters.*.name", "$.characters.*.profile", "$.performanceTips.*"],
    emitPartialTokens: true,
    emitPartialValues: true,
  });
  let changed = false;
  let started = false;
  let invalid = false;
  let highSurrogate = "";

  function set(id: string, part: AnalysisPart) {
    if (!part.text || draft.get(id)?.text === part.text) return;
    draft.set(id, part);
    changed = true;
  }

  parser.onValue = ({ key, stack, value, partial }) => {
    if (typeof value !== "string") return;
    if (stack.length === 1 && key === "overview") {
      set("overview", { field: "overview", text: analysisText(value, "overview") });
    } else if (stack[1]?.key === "performanceTips" && typeof key === "number" && key < 3) {
      set(`tip:${key}`, { field: "tip", index: key, text: analysisText(value, "tip") });
    } else if (stack[1]?.key === "characters") {
      const index = stack[2]?.key;
      if (typeof index !== "number" || index >= 12) return;
      if (key === "name" && !partial) {
        const name = value.trim();
        if (allowed.delete(name)) names.set(index, name);
      }
      if (key === "profile") profiles.set(index, analysisText(value, "profile"));
      const name = names.get(index), text = profiles.get(index);
      if (name && text) set(`profile:${name}`, { field: "profile", name, text });
    }
  };
  // 可修复的非标准 JSON 仍交由最终校验处理；原始模型文本不进入网页。
  parser.onError = () => { invalid = true; };

  return {
    draft,
    feed: (delta: string) => {
      if (invalid || parser.isEnded) return;
      if (!started) {
        const start = delta.indexOf("{");
        if (start < 0) return;
        delta = delta.slice(start);
        started = true;
      }
      // Tokenizer 把每个输入块单独编码为 UTF-8，先接回被中转拆开的代理对。
      delta = highSurrogate + delta;
      highSurrogate = /[\uD800-\uDBFF]$/.test(delta) ? delta.slice(-1) : "";
      if (highSurrogate) delta = delta.slice(0, -1);
      if (delta) parser.write(delta);
      if (changed) {
        changed = false;
        publish(draft);
      }
    },
  };
}
