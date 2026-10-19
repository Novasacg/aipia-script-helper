import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AiEvidenceError,
  AiReviewOut,
  assessAiTraces,
  type AiReviewOutput,
} from "../src/core/ai-assessment.ts";
import { audioReviewCandidates } from "../src/core/analysis-audio.ts";
import type { AiEvidenceKind, ScriptDoc } from "../src/types.ts";

type Observation = AiReviewOutput["evidence"][number];
const counterScope = {
  kind: "unearned_turn" as const,
  claim: "结尾选择没有任何铺垫。",
  limitation: "有铺垫不排除推进过程仍然模板化，也不能说明创作来源。",
};

function makeDoc(count = 24): ScriptDoc {
  return {
    id: "synthetic-ai-review",
    url: "https://example.invalid/script",
    title: "合成文本证据测试",
    description: "不对应任何真实作者或剧本来源标签。",
    source: "upload",
    fetchedAt: "2026-10-17T00:00:00.000Z",
    parserVersion: 1,
    contentHash: "synthetic-only",
    maybeTruncated: false,
    roles: [{ name: "甲", roleId: null, colorIndex: 0, lineCount: count }],
    paragraphs: Array.from({ length: count }, (_, index) => ({
      id: `paragraph-${index}`,
      index,
      type: "dialogue",
      role: "甲",
      text: `段落${String(index).padStart(2, "0")}记录门口脚步和未曾转交的钥匙。`,
    })),
  };
}

function observation(
  doc: ScriptDoc,
  kind: AiEvidenceKind,
  indices: number[],
  verdict: Observation["verdict"] = "unexplained",
): Observation {
  return {
    kind,
    explanation: "测试已提交观察的服务端核验，不断言合成文字的真实来源。",
    alternative: "人物可能故意隐瞒，或省略了过渡；这是待审查的替代解释。",
    verdict,
    refs: indices.map((index) => ({
      index,
      quote: doc.paragraphs.find((paragraph) => paragraph.index === index)!.text,
    })),
  };
}

function review(evidence: Observation[] = [], extra: Partial<AiReviewOutput> = {}): AiReviewOutput {
  return { status: "assessed", evidence, counterEvidence: [], limitations: [], ...extra };
}

function highEvidence(doc: ScriptDoc): Observation[] {
  return [
    observation(doc, "context_break", [0, 1]),
    observation(doc, "context_break", [7, 8]),
    observation(doc, "interaction_loop", [13, 14]),
    observation(doc, "generation_residue", [22]),
  ];
}

function summary(doc: ScriptDoc, evidence: Observation[]) {
  const result = assessAiTraces(doc, review(evidence));
  return { score: result.aiProbability, scope: result.aiAssessment.scope, reason: result.aiReason };
}

function rejectsEvidence(doc: ScriptDoc, input: AiReviewOutput, reason: string) {
  assert.throws(() => assessAiTraces(doc, input), (error: unknown) => {
    assert.ok(error instanceof AiEvidenceError);
    assert.ok(error.message.endsWith(`:${reason}`), error.message);
    assert.doesNotMatch(error.message, /PRIVATE_|未曾转交的钥匙/);
    return true;
  });
}

test("痕迹证据必须逐字落在指定原文，不能靠改写或错段得到分数", () => {
  const doc = makeDoc();
  const item = observation(doc, "context_break", [0, 1]);
  for (const quote of ["PRIVATE_模型自行编造的原文", item.refs[0].quote.replace("。", "！")]) {
    rejectsEvidence(doc, review([{ ...item, refs: [{ index: 0, quote }, item.refs[1]] }]), "quote_mismatch");
  }
  rejectsEvidence(doc, review([{ ...item, refs: [{ ...item.refs[0], index: 2 }, item.refs[1]] }]), "quote_mismatch");
  rejectsEvidence(doc, review([{ ...item, refs: [{ ...item.refs[0], index: 999 }, item.refs[1]] }]), "invalid_index");
});

test("证据段号拒绝字符串、小数和负数，不猜测或截断编号", () => {
  const doc = makeDoc();
  const item = observation(doc, "context_break", [0, 1]);
  for (const index of ["0", "12.5", 0.5, -1]) {
    const input = review([{ ...item, refs: [{ ...item.refs[0], index } as never, item.refs[1]] }]);
    assert.equal(AiReviewOut.safeParse(input).success, false, String(index));
  }
});

test("同一观察不能把一个段落重复引用为两处证据", () => {
  const doc = makeDoc();
  rejectsEvidence(doc, review([observation(doc, "context_break", [0, 0])]), "duplicate_index");
  rejectsEvidence(doc, review([], {
    counterEvidence: [{ ...counterScope, explanation: "不能重复计数。", refs: [
      { index: 0, quote: doc.paragraphs[0].text },
      { index: 0, quote: doc.paragraphs[0].text },
    ] }],
  }), "duplicate_index");
});

test("图片和边界不能当引文，关键预录音音效可以定位并参与分布判断", () => {
  const doc = makeDoc();
  for (const type of ["image", "boundary"] as const) {
    const invalid = { ...doc, paragraphs: doc.paragraphs.map((paragraph, index) => index === 0 ? { ...paragraph, type } : paragraph) };
    rejectsEvidence(invalid, review([observation(invalid, "context_break", [0, 1])]), "invalid_index");
  }
  const sound = { ...doc, paragraphs: doc.paragraphs.map((paragraph) => ({ ...paragraph, type: "sound" as const })) };
  const result = assessAiTraces(sound, review(highEvidence(sound)));
  assert.equal(result.aiProbability, 80);
  assert.equal(result.aiAssessment.scope, "distributed");
  assert.equal(result.aiAssessment.evidence[0].refs[0].paragraphId, "paragraph-0");
});

test("引用允许 XML 转义和排版空白，返回真实原文及服务端段落 ID", () => {
  const doc = makeDoc();
  doc.paragraphs[0].text = "标记 <门口> & 钥匙 保留\n在这里，不改字。";
  const item = observation(doc, "generation_residue", [0]);
  item.refs[0].quote = "标记&lt;门口&gt;&amp;钥匙保留在这里，不改字。";
  const result = assessAiTraces(doc, review([item]));
  assert.deepEqual(result.aiAssessment.evidence[0].refs, [{
    index: 0,
    paragraphId: "paragraph-0",
    quote: doc.paragraphs[0].text,
  }]);
});

test("正文中原有的字面 XML 实体也可精确引用，不能被二次解码拒绝", () => {
  const doc = makeDoc();
  doc.paragraphs[0].text = "请保留 &lt;script&gt; 原样不要替换";
  const item = observation(doc, "generation_residue", [0]);
  const result = assessAiTraces(doc, review([item]));
  assert.equal(result.aiAssessment.evidence[0].refs[0].quote, doc.paragraphs[0].text);
});

test("跨段机制须有两段上下文和足量引用，生成残留允许单处锚点", () => {
  const doc = makeDoc();
  for (const kind of ["context_break", "unearned_turn", "interaction_loop", "voice_convergence"] as const) {
    rejectsEvidence(doc, review([observation(doc, kind, [0])]), "missing_context");
  }
  const short = observation(doc, "context_break", [0, 1]);
  short.refs = [{ index: 0, quote: "门口" }, { index: 1, quote: "脚步" }];
  rejectsEvidence(doc, review([short]), "insufficient_quote");
  assert.equal(assessAiTraces(doc, review([observation(doc, "generation_residue", [0])])).aiProbability, 20);
});

test("反证同样必须核对原文，不能用虚构反证生成零分", () => {
  const doc = makeDoc();
  rejectsEvidence(doc, review([], {
    counterEvidence: [{ ...counterScope, explanation: "声称有伏笔。", refs: [{ index: 0, quote: "PRIVATE_并不存在的伏笔" }] }],
  }), "quote_mismatch");
  rejectsEvidence(doc, review([], {
    counterEvidence: [{ ...counterScope, explanation: "两字应答不足以给无疑点结果背书。", refs: [{ index: 0, quote: "门口" }] }],
  }), "insufficient_quote");
});

test("同一事实换机制名称或通过中间引用传递重叠，只计一组", () => {
  const doc = makeDoc();
  const context = observation(doc, "context_break", [0, 1]);
  const sameFacts = observation(doc, "voice_convergence", [0, 1]);
  assert.equal(assessAiTraces(doc, review([context, sameFacts])).aiProbability, 20);
  const other = observation(doc, "interaction_loop", [2, 3]);
  const bridge = observation(doc, "generation_residue", [1, 2]);
  const expected = summary(doc, [context, other, bridge]);
  assert.equal(expected.score, 20);
  assert.deepEqual(summary(doc, [bridge, other, context]), expected);
});

test("声线趋同、转折宣告与复述循环属于同一评分族，不能凑三族高分", () => {
  const doc = makeDoc();
  const evidence = [
    observation(doc, "voice_convergence", [0, 1]),
    observation(doc, "unearned_turn", [11, 12]),
    observation(doc, "interaction_loop", [22, 23]),
  ];
  const result = assessAiTraces(doc, review(evidence));
  assert.equal(result.aiAssessment.scope, "distributed");
  assert.equal(result.aiProbability, 39);
});

test("两可观察低权重记录，但不能帮明确证据跨越档位或进入最高档", () => {
  const doc = makeDoc();
  const fourClear = [
    observation(doc, "context_break", [0, 1]),
    observation(doc, "context_break", [6, 7]),
    observation(doc, "interaction_loop", [14, 15]),
    observation(doc, "voice_convergence", [22, 23]),
  ];
  const base = assessAiTraces(doc, review(fourClear));
  assert.equal(base.aiProbability, 79);
  const augmented = assessAiTraces(doc, review([
    ...fourClear,
    observation(doc, "generation_residue", [9], "ambiguous"),
    observation(doc, "generation_residue", [19], "ambiguous"),
  ]));
  assert.equal(augmented.aiProbability, base.aiProbability);
  const twoClear = fourClear.filter((_, index) => index === 0 || index === 3);
  assert.equal(assessAiTraces(doc, review([...twoClear,
    observation(doc, "generation_residue", [9], "ambiguous"),
  ])).aiProbability, 48);
});

test("全为两可时最多计两组低权重，不能靠数量成为高档判断", () => {
  const doc = makeDoc();
  const evidence = [
    observation(doc, "context_break", [0, 1], "ambiguous"),
    observation(doc, "context_break", [4, 5], "ambiguous"),
    observation(doc, "interaction_loop", [8, 9], "ambiguous"),
    observation(doc, "voice_convergence", [12, 13], "ambiguous"),
    observation(doc, "generation_residue", [17], "ambiguous"),
    observation(doc, "generation_residue", [22], "ambiguous"),
  ];
  assert.equal(assessAiTraces(doc, review(evidence.slice(0, 1))).aiProbability, 8);
  assert.equal(assessAiTraces(doc, review(evidence)).aiProbability, 16);
});

test("两处相距较远的独立线索可记录分布，但不能绕过高档数量门槛", () => {
  const doc = makeDoc();
  const result = assessAiTraces(doc, review([
    observation(doc, "context_break", [0, 1]),
    observation(doc, "interaction_loop", [22, 23]),
  ]));
  assert.equal(result.aiAssessment.scope, "distributed");
  assert.equal(result.aiProbability, 40);
});

test("高档需要分散的独立明确证据，局部和截断材料均封顶", () => {
  const doc = makeDoc();
  const spread = highEvidence(doc);
  assert.equal(assessAiTraces(doc, review(spread)).aiProbability, 80);
  const local = [
    observation(doc, "context_break", [0, 1]),
    observation(doc, "context_break", [2, 3]),
    observation(doc, "interaction_loop", [4, 5]),
    observation(doc, "generation_residue", [6]),
  ];
  const localResult = assessAiTraces(doc, review(local));
  assert.equal(localResult.aiProbability, 59);
  assert.equal(localResult.aiAssessment.scope, "local");
  const truncated = assessAiTraces({ ...doc, maybeTruncated: true }, review(spread));
  assert.equal(truncated.aiProbability, 59);
  assert.ok(truncated.aiAssessment.limitations.some((item) => item.includes("截断")));
  const six = [...spread,
    observation(doc, "unearned_turn", [17, 18]),
    observation(doc, "generation_residue", [23]),
  ];
  assert.equal(assessAiTraces(doc, review(six)).aiProbability, 95);
});

test("无观察无反证是证据不足，而不是零分；模型主动声明不足也不输出指数", () => {
  const doc = makeDoc();
  const empty = assessAiTraces(doc, review());
  assert.equal(empty.aiProbability, null);
  assert.equal(empty.aiAssessment.status, "insufficient");
  assert.equal(empty.aiAssessment.scope, "undetermined");
  assert.ok(empty.aiAssessment.limitations.length > 0);
  const explicit = assessAiTraces(doc, review(highEvidence(doc), { status: "insufficient" }));
  assert.equal(explicit.aiProbability, null);
});

test("有可核对反证的零指数明确不代表确认纯人工，反证也不机械抵扣明确证据", () => {
  const doc = makeDoc();
  const counterEvidence = [{
    ...counterScope,
    explanation: "首尾重复的物件有具体状态变化，应进一步检查它的剧情作用。",
    refs: [{ index: 0, quote: doc.paragraphs[0].text }, { index: 23, quote: doc.paragraphs[23].text }],
  }];
  const empty = assessAiTraces(doc, review([], { counterEvidence }));
  assert.equal(empty.aiProbability, 0);
  assert.equal(empty.aiAssessment.status, "assessed");
  assert.match(empty.aiReason, /不等于确认纯人工/);
  const strong = assessAiTraces(doc, review(highEvidence(doc), { counterEvidence }));
  assert.equal(strong.aiProbability, 80);
});

test("交换观察、引文以及同类重叠组内的顺序不改变指数或分布结论", () => {
  const doc = makeDoc();
  const a = observation(doc, "context_break", [0, 1]);
  const b = observation(doc, "context_break", [1, 20]);
  const c = observation(doc, "context_break", [13, 14]);
  const d = observation(doc, "generation_residue", [17]);
  const permutations = [[a, b, c, d], [b, a, c, d], [d, c, b, a], [c, a, d, b]];
  const expected = summary(doc, permutations[0]);
  for (const evidence of permutations) {
    assert.deepEqual(summary(doc, evidence), expected);
    assert.deepEqual(summary(doc, evidence.map((item) => ({ ...item, refs: [...item.refs].reverse() }))), expected);
  }
});

test("人物改名、元数据措辞和有效引文中的同长度标点编辑不改变评分", () => {
  const doc = makeDoc();
  const changed: ScriptDoc = {
    ...doc,
    title: "换了标题也不改变正文证据",
    description: "作者说明里的 AI 字样不参与评分。",
    roles: [{ ...doc.roles[0], name: "新人物名" }],
    paragraphs: doc.paragraphs.map((paragraph) => ({ ...paragraph, role: "新人物名", text: paragraph.text.replace("。", "！") })),
  };
  assert.deepEqual(summary(changed, highEvidence(changed)), summary(doc, highEvidence(doc)));
});

test("长作者附注、歌词和角色表不能给本来局部的证据刷跨正文区段", () => {
  const doc = makeDoc();
  const evidence = [
    observation(doc, "context_break", [0, 1]),
    observation(doc, "context_break", [2, 3]),
    observation(doc, "interaction_loop", [4, 5]),
    observation(doc, "generation_residue", [6]),
  ];
  const padded = { ...doc, paragraphs: [...doc.paragraphs] };
  padded.paragraphs.splice(3, 0,
    { id: "note", index: 100, type: "heading", text: "作者后记与制作说明。".repeat(1000) },
    { id: "lyrics", index: 101, type: "lyrics", text: "重复播放的歌词。".repeat(1000) },
    { id: "cast", index: 102, type: "cast", text: "人物介绍与声音建议。".repeat(1000) },
  );
  assert.deepEqual(summary(padded, evidence), summary(doc, evidence));
});


test("已提交的媒介失配观察允许单句引用，模板推进要求三个节点（不测试模型语义识别）", () => {
  const doc = makeDoc();
  doc.paragraphs[0].text = "我只念了一个音，你怎么知道我说的是‘在’，而不是‘再’？";
  const audio = observation(doc, "audio_medium_mismatch", [0]);
  const result = assessAiTraces(doc, review([audio]));
  assert.equal(result.aiProbability, 20);
  assert.equal(result.aiAssessment.version, 2);
  rejectsEvidence(doc, review([observation(doc, "formulaic_progression", [11, 12])]), "missing_context");
  const formula = observation(doc, "formulaic_progression", [19, 21, 23]);
  assert.equal(assessAiTraces(doc, review([audio, formula])).aiProbability, 40);
  // 同一收束链改称无铺垫/对话循环不能再次累计。
  assert.equal(assessAiTraces(doc, review([audio, formula,
    observation(doc, "unearned_turn", [21, 23]),
  ])).aiProbability, 40);
});

test("反证必须有明确反驳对象和适用边界，铺垫不能自动抵消其他现象", () => {
  const doc = makeDoc();
  const counter = { ...counterScope, explanation: "开头约定解释了结尾母题的来历。",
    refs: [{ index: 0, quote: doc.paragraphs[0].text }, { index: 20, quote: doc.paragraphs[20].text }] };
  for (const field of ["kind", "claim", "limitation"] as const) {
    const invalid = { ...counter } as Record<string, unknown>;
    delete invalid[field];
    assert.equal(AiReviewOut.safeParse(review([], { counterEvidence: [invalid as never] })).success, false);
  }
  const evidence = [observation(doc, "audio_medium_mismatch", [3]),
    observation(doc, "formulaic_progression", [19, 21, 23])];
  const result = assessAiTraces(doc, review(evidence, { counterEvidence: [counter] }));
  assert.equal(result.aiProbability, 40);
  assert.equal(result.aiAssessment.counterEvidence[0].claim, counter.claim);
  assert.equal(result.aiAssessment.counterEvidence[0].limitation, counter.limitation);
});

test("三族独立分散问题可进入高档，不以泄露生成指令为必要条件", () => {
  const doc = makeDoc();
  const result = assessAiTraces(doc, review([
    observation(doc, "audio_medium_mismatch", [0]),
    observation(doc, "context_break", [7, 8]),
    observation(doc, "context_break", [13, 14]),
    observation(doc, "formulaic_progression", [20, 22, 23]),
  ]));
  assert.equal(result.aiProbability, 80);
  assert.equal(result.aiAssessment.scope, "distributed");
});

test("两可观察与明确证据传递重叠时不另加分，顺序不影响结果", () => {
  const doc = makeDoc();
  const evidence = [observation(doc, "context_break", [0, 1]),
    observation(doc, "interaction_loop", [1, 2], "ambiguous"),
    observation(doc, "voice_convergence", [2, 3], "ambiguous")];
  assert.equal(assessAiTraces(doc, review(evidence)).aiProbability, 20);
  assert.deepEqual(summary(doc, evidence), summary(doc, [...evidence].reverse()));
});

test("两可的新机制不能解除单明确族的39上限", () => {
  const doc = makeDoc();
  const clear = [observation(doc, "context_break", [0, 1]), observation(doc, "context_break", [22, 23])];
  assert.equal(assessAiTraces(doc, review(clear)).aiProbability, 39);
  for (const extra of [
    [observation(doc, "audio_medium_mismatch", [10], "ambiguous")],
    [observation(doc, "audio_medium_mismatch", [10], "ambiguous"), observation(doc, "generation_residue", [15], "ambiguous")],
  ]) assert.equal(assessAiTraces(doc, review([...clear, ...extra])).aiProbability, 39);
});


test("短词对比预检不猜读音、不自动计分，候选可以被有原文的反证解释", () => {
  const doc = makeDoc();
  doc.paragraphs[0].text = "你说的是‘蓝’而不是‘绿’，这两个颜色怎么会一样？";
  assert.deepEqual(audioReviewCandidates(doc), [0]);
  rejectsEvidence(doc, review([], { counterEvidence: [{ ...counterScope,
    explanation: "开头已有铺垫。", refs: [{ index: 1, quote: doc.paragraphs[1].text }],
  }] }), "missing_review");
  const counter = { kind: "audio_medium_mismatch" as const, claim: "两种颜色只能看字形区分。",
    explanation: "蓝和绿的发音不同，听者可以直接区别。", limitation: "仅排除此句的字形依赖。",
    refs: [{ index: 0, quote: doc.paragraphs[0].text }] };
  const result = assessAiTraces(doc, review([], { counterEvidence: [counter] }));
  assert.equal(result.aiProbability, 0);
  assert.equal(assessAiTraces(doc, review([], { status: "insufficient", limitations: ["无法理解当前语境。"] })).aiProbability, null);
});

test("可听性候选不依赖中文引号形式，也不把一般引用和附注全部标成异常", () => {
  const doc = makeDoc();
  for (const [left, right] of [["‘", "’"], ["“", "”"], ["'", "'"], ['"', '"'], ["「", "」"], ["『", "』"]]) {
    doc.paragraphs[0].text = `你怎么知道说的是${left}他${right}，万一是${left}她${right}呢？`;
    assert.deepEqual(audioReviewCandidates(doc), [0]);
  }
  doc.paragraphs[0].text = "我喜欢‘蓝’和‘绿’两种颜色。";
  assert.deepEqual(audioReviewCandidates(doc), []);
  doc.paragraphs[0].text = "你怎么知道说的是‘他’，万一是‘她’呢？";
  doc.paragraphs[0].type = "heading";
  assert.deepEqual(audioReviewCandidates(doc), []);
});
