const evidenceLabels = {
  context_break: "前后状态衔接",
  unearned_turn: "转折与因果铺垫",
  interaction_loop: "对话推进",
  voice_convergence: "人物表达趋同",
  audio_medium_mismatch: "有声媒介错位",
  formulaic_progression: "模板化情绪推进",
  generation_residue: "生成过程残留",
};

export function aiTraceIndex(data) {
  if (data.aiAssessment?.status === "insufficient") return null;
  const value = data.aiProbability;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
    ? Math.round(value) : null;
}

export function aiTraceLabel(value) {
  if (value === null) return "证据不足";
  if (value >= 80) return "多重疑点";
  if (value >= 60) return "多处疑点";
  if (value >= 40) return "有待复核";
  if (value >= 20) return "少量疑点";
  return value > 0 ? "疑点待复核" : "本次未检出";
}

export function aiTraceColor(value) {
  if (value === null || value < 40) return "var(--muted)";
  return value >= 80 ? "var(--danger)" : "var(--perf)";
}

function paragraph(text, className) {
  const element = document.createElement("p");
  element.className = className;
  element.textContent = text;
  return element;
}

function appendReferences(item, refs, onReference) {
  if (!Array.isArray(refs)) return;
  for (const ref of refs) {
    if (!ref || typeof ref.quote !== "string") continue;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ai-evidence-ref";
    const canLocate = Number.isInteger(ref.index) && ref.index >= 0 && typeof ref.paragraphId === "string";
    button.disabled = !canLocate;
    const label = document.createElement("span");
    label.className = "ai-evidence-location";
    label.textContent = canLocate ? `原文 #${ref.index}` : "原文引用";
    const quote = document.createElement("q");
    quote.textContent = ref.quote;
    button.append(label, quote);
    if (canLocate) button.addEventListener("click", () => onReference(ref));
    item.append(button);
  }
}

function evidenceGroup(label, entries, onReference, counter = false, current = true) {
  const group = document.createElement("details");
  group.className = "ai-evidence-group";
  const summary = document.createElement("summary");
  summary.textContent = `${label}（${entries.length}）`;
  const list = document.createElement("ol");
  list.className = "ai-evidence-list";
  for (const entry of entries) {
    const item = document.createElement("li");
    if (!counter || entry.kind) {
      const title = document.createElement("h5");
      const verdict = current
        ? entry.verdict === "ambiguous" ? " · 现象待复核" : " · 现象成立"
        : entry.verdict === "ambiguous" ? " · 解释两可" : "";
      title.textContent = (counter ? "反驳方向：" : "") + (evidenceLabels[entry.kind] ?? "文本线索") + (counter ? "" : verdict);
      item.append(title);
    }
    if (counter && typeof entry.claim === "string" && entry.claim) {
      item.append(paragraph(`针对主张：${entry.claim}`, "ai-evidence-claim"));
    }
    item.append(paragraph(entry.explanation, "ai-evidence-explanation"));
    appendReferences(item, entry.refs, onReference);
    if (!counter && entry.alternative) {
      item.append(paragraph(`其他可能：${entry.alternative}`, "ai-evidence-alternative"));
    }
    if (counter && typeof entry.limitation === "string" && entry.limitation) {
      item.append(paragraph(`反证局限：${entry.limitation}`, "ai-evidence-alternative"));
    }
    list.append(item);
  }
  group.append(summary, list);
  return group;
}

/** 模型文本只作为文字渲染；引用定位由阅读器校验当前剧本后执行。 */
export function appendAiAssessment(container, data, onReference) {
  const value = aiTraceIndex(data);
  const assessment = data.aiAssessment;
  const current = assessment?.version === 2;
  const tone = !current || value === null || value < 40 ? "neutral" : value >= 80 ? "strong" : "review";
  container.append(paragraph(current ? aiTraceLabel(value) : "旧版结果", `ai-verdict ai-verdict-${tone}`));
  if (data.aiReason) container.append(paragraph(current ? data.aiReason : `旧版说明：${data.aiReason}`, "ai-comment"));

  if (current || assessment?.version === 1) {
    const evidence = Array.isArray(assessment.evidence) ? assessment.evidence.filter(Boolean) : [];
    const counterEvidence = Array.isArray(assessment.counterEvidence) ? assessment.counterEvidence.filter(Boolean) : [];
    if (current && assessment.status === "assessed" && evidence.length) {
      const scope = assessment.scope === "local" ? "尚未形成分散的独立线索" :
        assessment.scope === "distributed" ? "线索分布在多处正文" : "尚无明确的计分依据";
      container.append(paragraph(scope, "ai-meta"));
    }
    if (evidence.length) container.append(evidenceGroup(current ? "查看依据" : "查看旧版依据", evidence, onReference, false, current));
    if (counterEvidence.length) container.append(evidenceGroup(current ? "查看反向证据" : "查看旧版反向证据", counterEvidence, onReference, true, current));
    const limitations = Array.isArray(assessment.limitations) ? assessment.limitations.filter(Boolean) : [];
    if (limitations.length) {
      const group = document.createElement("details");
      group.className = "ai-evidence-group ai-limitations";
      const summary = document.createElement("summary");
      summary.textContent = "判断局限";
      const list = document.createElement("ul");
      list.className = "ai-evidence-list";
      for (const limitation of limitations) {
        const item = document.createElement("li");
        item.textContent = limitation;
        list.append(item);
      }
      group.append(summary, list);
      container.append(group);
    }
  }
  if (!current) container.append(paragraph("旧版规则结果，仅供回看；重新生成后可按当前规则复核。", "ai-meta"));
  container.append(paragraph(current
    ? "指数只描述文本痕迹，不能确认创作来源；低分也不等于纯人工。"
    : "旧版结果不适用于新规则分档；仅凭文本不能确认创作来源。", "ai-meta"));
}

/* ── AI 写作可能性(整体风格判断,3 次独立评分取中位数) ── */
export const AI_STYLE_HIGH = 70;
export const AI_STYLE_LOW = 40;

export function aiStyleScore(style) {
  const value = style?.score;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(value) : null;
}

export function aiStyleLabel(value) {
  if (value === null) return "暂无判断";
  if (value >= AI_STYLE_HIGH) return "较像 AI 主体生成";
  if (value >= AI_STYLE_LOW) return "难以判断";
  return "未见明显 AI 写作特征";
}

export function aiStyleColor(value) {
  if (value === null || value < AI_STYLE_LOW) return "var(--muted)";
  return value >= AI_STYLE_HIGH ? "var(--danger)" : "var(--perf)";
}

function cueList(label, cues) {
  const group = document.createElement("details");
  group.className = "ai-evidence-group";
  const summary = document.createElement("summary");
  summary.textContent = `${label}（${cues.length}）`;
  const list = document.createElement("ol");
  list.className = "ai-evidence-list";
  for (const entry of cues) {
    const item = document.createElement("li");
    item.append(paragraph(entry.cue, "ai-evidence-explanation"));
    if (entry.quote) {
      const quote = document.createElement("q");
      quote.className = "ai-style-quote";
      quote.textContent = entry.quote;
      item.append(quote);
    }
    list.append(item);
  }
  group.append(summary, list);
  return group;
}

/** 模型文本只作为文字渲染;引文已在服务端核对确实出现在正文里。 */
export function appendAiStyle(container, style) {
  const value = aiStyleScore(style);
  const tone = value === null || value < AI_STYLE_LOW ? "neutral" : value >= AI_STYLE_HIGH ? "strong" : "review";
  const verdict = paragraph(`AI 写作可能性：${aiStyleLabel(value)}`, `ai-verdict ai-verdict-${tone}`);
  verdict.dataset.aiStyle = String(value ?? "");
  container.append(verdict);
  const samples = Array.isArray(style?.samples) ? style.samples.filter((n) => Number.isFinite(n)) : [];
  if (samples.length > 1) container.append(paragraph(`独立评估 ${samples.length} 次：${samples.join(" / ")}，取中位数。`, "ai-meta"));
  const aiCues = Array.isArray(style?.aiCues) ? style.aiCues.filter((c) => c && typeof c.cue === "string") : [];
  const humanCues = Array.isArray(style?.humanCues) ? style.humanCues.filter((c) => c && typeof c.cue === "string") : [];
  if (aiCues.length) container.append(cueList("像 AI 的地方", aiCues));
  if (humanCues.length) container.append(cueList("像人工的地方", humanCues));
  container.append(paragraph("这是模型对整体文风的判断，只供参考，不能作为认定或指控作者使用 AI 的依据；刻意模仿真人口吻的 AI 本常会被判低。", "ai-meta"));
}
