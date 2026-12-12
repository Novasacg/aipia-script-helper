import { analysisView, annotationView, scriptReviewView, scriptView } from "../http/views.ts";
import type { AnalysisView, AnnotationView, ScriptReviewView, ScriptView } from "../http/views.ts";
import type { KVStore } from "../storage/types.ts";
import type { AnalysisDoc, AnnotationDoc, ScriptDoc } from "../types.ts";
import { analysisCacheIdentity, loadAnalysisCacheState } from "./analysis-cache.ts";
import { annotationCacheIdentity, loadAnnotationCache } from "./annotation-cache.ts";
import { clutterView, type ClutterView } from "./clutter.ts";
import { listScriptEntries, newestFirst } from "./latest-cache.ts";
import { isCurrentScript, ScriptUnavailableError } from "./script-lifecycle.ts";
import { loadScript } from "./script-loader.ts";
import { reviewCacheIdentity, loadReviewCacheState } from "./script-review.ts";

export interface OnboardingDemoBundle {
  source: "cached" | "builtin";
  scriptId: string;
  script: ScriptView & { clutter: ClutterView | null };
  annotations: AnnotationView;
  analysis: AnalysisView | null;
  review: ScriptReviewView | null;
}

function builtin(): OnboardingDemoBundle {
  const id = "onboarding-demo";
  const lines: Array<[string, string, string, string, string, ("cut" | "follow" | "beat")?]> = [
    ["林夏", "你还留着这把钥匙？", "意外试探 · “还”轻挑", "楼道灯光昏黄，她停在门口没进屋", "我以为你早就把这里忘了"],
    ["周野", "锁没换，我就没扔。", "装作随意 · 答得干脆", "握着钥匙，拇指蹭着齿口", "一直给自己留着回来的借口", "cut"],
    ["林夏", "可那扇门，去年就换了。", "平静揭穿 · “门”后停半拍", "往旁让半步，露出崭新的锁", "再说一句实话，我就让你进来"],
    ["周野", "……我知道。", "轻叹收声 · 半口气送出", "钥匙悬在半空，插不进新锁", "留着它，只是因为你", "beat"],
    ["林夏", "进来吧，面快坨了。", "转软招呼 · 后半句放轻", "转身往屋里走，厨房蒸汽轻响", "多下的那一碗，等的就是你"],
    ["周野", "好。我把门带上。", "心定松气 · 后半句放轻", "跨过门槛，把旧钥匙收回口袋", "这一次，我想留下来", "cut"],
  ];
  const paragraphs: ScriptView["paragraphs"] = [{ id: "bgm", index: 0, type: "bgm", text: "晚归 · 钢琴独奏" }];
  const items: AnnotationView["items"] = {};
  for (const [role, text, performance, scene, subtext, entry] of lines) {
    const index = paragraphs.length;
    const pid = `p${index}`;
    paragraphs.push({ id: pid, index, type: "dialogue", role, text });
    items[pid] = { performance, scene, subtext, ...(entry ? { entry } : {}) };
    if (index === 3) paragraphs.push({ id: "sound", index: index + 1, type: "sound", text: "钥匙轻碰门把" });
  }
  return {
    source: "builtin", scriptId: id, review: null,
    script: {
      id, title: "门里的那碗面", description: "一把旧钥匙，一顿留到深夜的晚饭。",
      source: "upload", maybeTruncated: false, clutter: null, paragraphs,
      roles: ["林夏", "周野"].map((name, colorIndex) => ({ name, colorIndex, lineCount: 3 })),
    },
    annotations: { items, skipped: [], complete: true },
    analysis: {
      overview: "深夜，周野拿着旧钥匙回来。林夏只问了门锁的事，两个人却都在等对方先提那次告别。",
      characters: [
        { name: "林夏", profile: "早就备好了两碗面，却要等周野承认想回来，才肯让出门口的位置。" },
        { name: "周野", profile: "把思念藏进一句关于门锁的借口。借口被看穿后，他终于肯跨过门槛。" },
      ],
      performanceTips: ["隔着门槛的前三句保持距离。钥匙碰响以后，把空白留给周野，最后两句再缩近彼此的音量。"],
    },
  };
}

async function cachedAnnotations(store: KVStore, script: ScriptDoc) {
  const ids = new Set(script.paragraphs.filter(p => p.type === "dialogue").map(p => p.id));
  const usable = (doc: AnnotationDoc) => doc.scriptId === script.id && doc.contentHash === script.contentHash &&
    Object.entries(doc.items ?? {}).some(([id, item]) => ids.has(id) && [item?.performance, item?.scene, item?.subtext]
      .some(value => typeof value === "string" && value.trim()));
  const { doc } = await loadAnnotationCache(store, script.id, await annotationCacheIdentity(script), { currentOnly: true });
  if (doc && usable(doc)) return doc;
  return (await listScriptEntries<AnnotationDoc>(store, "ann", script.id))
    .filter(entry => usable(entry.doc))
    .sort((a, b) => Number(a.doc.complete === false) - Number(b.doc.complete === false) || newestFirst(a, b))[0]?.doc;
}

async function cachedAnalysis(store: KVStore, script: ScriptDoc) {
  const usable = (doc: AnalysisDoc) => doc.scriptId === script.id && doc.contentHash === script.contentHash &&
    typeof doc.overview === "string" && doc.overview.trim() && Array.isArray(doc.characters);
  const { doc } = await loadAnalysisCacheState(store, await analysisCacheIdentity(script), { currentOnly: true });
  if (doc && usable(doc)) return doc;
  return (await listScriptEntries<AnalysisDoc>(store, "an", script.id))
    .filter(entry => usable(entry.doc)).sort(newestFirst)[0]?.doc;
}

export async function loadOnboardingDemo(store: KVStore, preferredId = "226466"): Promise<OnboardingDemoBundle> {
  try {
    const script = await loadScript(store, preferredId, { migrate: false });
    if (script?.roles.some(role => !role.voiceEffect)) {
      const [ann, analysis, review] = await Promise.all([
        cachedAnnotations(store, script), cachedAnalysis(store, script),
        reviewCacheIdentity(script).then((identity) => loadReviewCacheState(store, identity, { migrate: false })),
      ]);
      if (ann && analysis && await isCurrentScript(store, script.id, script.contentHash)) {
        return {
          source: "cached", scriptId: script.id, script: { ...scriptView(script), clutter: await clutterView(store, script) },
          annotations: annotationView(ann), analysis: analysisView(analysis), review: review.doc ? scriptReviewView(review.doc) : null,
        };
      }
    }
  } catch (err) {
    if (!(err instanceof ScriptUnavailableError)) throw err;
  }
  return builtin();
}
