import { openVoicePicker, TTS_AGE, TTS_TONE, voiceLabel } from "./voice-picker.js?v=11";
import { askConfirm } from "./dialog.js?v=6";
import { changedFields, formatLimit, formatLimitValue, parseLimitText, validateLimitInput } from "./admin-ui.js?v=6";

export function createAdminTts({ $, req, mutate, handle, showStatus, drafts, isDirty, updateSaveState, refreshSettings, settingsReady, signal }) {
  /* ── 示范朗读(Breeze TTS 2) ── */
  /* Key 只进不出:服务端只回打码后的样子,输入框永远是空的,留空保存 = 沿用原 Key */
  function renderTts(t) {
    ttsState = t;
    const badge = $("tts-active");
    badge.textContent = t.active ? "已开启" : "未开启";
    badge.className = t.active ? "badge tag-on" : "badge";
    $("tts-key-note").textContent = t.hasKey
      ? `后台已存 Key:${t.apiKeyMasked};留空保存 = 沿用。`
      : t.env.hasKey
        ? `使用服务器 .env 的 Key:${t.env.apiKeyMasked};在这里填写可覆盖。`
        : "还没有 Key:在 BreezeBlue 控制台 Developer → API Keys 创建后粘贴到这里。";
    $("btn-tts-clear-key").hidden = !t.hasKey;
    $("tts-apikey").placeholder = t.hasKey || t.env.hasKey ? "留空 = 沿用当前 Key" : "填写 BreezeBlue API Key";
    $("tts-model").placeholder = `服务器默认 ${t.env.model}`;
    $("tts-voice").placeholder = t.env.voiceId ? `服务器默认 ${t.env.voiceId}` : "如 voc_xxxxxxxxxxxx";
    $("tts-daily").placeholder = `服务器默认 ${formatLimit(t.env.dailyLimit)}`;
    $("tts-candidates").options[0].textContent = t.env.candidates ? `服务器默认(${t.env.candidates} 遍)` : "服务器默认";
    if (isDirty("tts")) return;
    $("tts-enabled").checked = t.enabled;
    $("tts-apikey").value = "";
    $("tts-model").value = t.model ?? "";
    $("tts-voice").value = t.voiceId ?? "";
    $("tts-daily").value = formatLimitValue(t.dailyLimit);
    $("tts-candidates").value = t.candidates ? String(t.candidates) : "";
    $("tts-director").checked = t.director;
    validateLimitInput($("tts-daily"));
    syncVoiceName();
    ttsLibraryDraft = structuredClone(t.voiceLibrary ?? []);
    renderVoiceLibrary();
    drafts.tts.baseline = ttsFields();
    updateSaveState("tts");
  }

  /** 默认声音输入框下面显示这个 voice_id 在声音库里是谁 */
  function syncVoiceName() {
    const id = $("tts-voice").value.trim();
    const voice = id ? ttsVoices?.get(id) : null;
    $("tts-voice-name").textContent = voice ? `当前:${voiceLabel(voice)}` : id && ttsVoices ? "当前 voice_id 不在声音库列表里(自己粘贴的也能用)" : "";
  }

  /** 声音库按钮:列出前叫「列出声音库」,列出后点它强制重新拉取 */
  function syncVoiceButtons() {
    $("btn-tts-voices").textContent = ttsVoices ? "刷新声音库" : "列出声音库";
    const pick = $("btn-tts-pick-voice");
    pick.disabled = !ttsVoices?.size;
    pick.textContent = ttsVoicesLoading ? "正在读取声音库…" : "从声音库挑选…";
    syncLibraryAdd();
  }

  const formatFetchedAt = (iso) => new Date(iso).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

  function voiceListSummary(zhCount, otherCount, truncated) {
    if (!zhCount && !otherCount) return "✗ 没有找到中文声音,可在 Breeze Studio 设计一个后保存";
    let text = zhCount ? `✓ 找到 ${zhCount} 个中文声音` : "✓ 没有中文声音";
    if (otherCount) text += `,另有 ${otherCount} 个其他语言的儿童声音`;
    if (truncated) text += "(声音太多,只列出了一部分)";
    return text;
  }

  function setTtsProbe(message, ok) {
    const el = $("tts-probe-result");
    el.textContent = message || "";
    el.className = "probe-result" + (ok === true ? " ok" : ok === false ? " err" : "");
  }

  /** 列声音/试听按表单当前值走(未保存的新 Key 也行),留空的项由服务端回落已存设置与 .env */
  function ttsProbeBody() {
    return {
      apiKey: $("tts-apikey").value.trim() || undefined,
      voiceId: $("tts-voice").value.trim() || undefined,
      model: $("tts-model").value.trim() || undefined,
    };
  }

  let voicesRequestSeq = 0;
  let voicesRequest;

  function resetVoices() {
    voicesRequestSeq++;
    voicesRequest?.abort();
    voicesRequest = null;
    stopVoiceAudio();
    ttsVoices = null;
    ttsVoicesLoading = false;
    $("btn-tts-voices").disabled = false;
    $("tts-library-status").textContent = "";
    setTtsProbe("");
    syncVoiceButtons();
    syncVoiceName();
  }

  /** 默认读服务端缓存(同一个 Key、7 天内);refresh 才让服务端重新翻页拉全 */
  async function listTtsVoices({ refresh = false } = {}) {
    const seq = ++voicesRequestSeq;
    voicesRequest?.abort();
    voicesRequest = new AbortController();
    const btn = $("btn-tts-voices");
    btn.disabled = true;
    ttsVoicesLoading = true;
    syncVoiceButtons();
    setTtsProbe(refresh ? "正在重新拉取声音库…" : "正在读取声音库…", null);
    try {
      const r = await req("/api/admin/tts-voices", { method: "POST", body: { apiKey: ttsProbeBody().apiKey, refresh }, signal: voicesRequest.signal });
      if (seq !== voicesRequestSeq) return;
      if (!r.ok) {
        setTtsProbe(`✗ ${r.message}`, false);
        return;
      }
      const others = (r.otherVoices ?? []).map((v) => ({ ...v, otherLanguage: true }));
      ttsVoices = new Map([...r.voices, ...others].map((v) => [v.voiceId, v]));
      const when = r.fetchedAt ? ` · 列表更新于 ${formatFetchedAt(r.fetchedAt)}` : "";
      setTtsProbe(voiceListSummary(r.voices.length, others.length, r.truncated) + when, r.voices.length + others.length > 0);
    } catch (err) {
      if (seq === voicesRequestSeq) setTtsProbe(`✗ ${err.message}`, false);
    } finally {
      if (seq === voicesRequestSeq) {
        voicesRequest = null;
        btn.disabled = false;
        ttsVoicesLoading = false;
        syncVoiceButtons();
        syncVoiceName();
      }
    }
  }

  /** 有 Key 时打开示范朗读页就自动列一次声音,格子里才能显示声音名、才能添加 */
  function ensureTtsVoices() {
    if (ttsVoices || ttsVoicesLoading || !ttsState || !(ttsState.hasKey || ttsState.env.hasKey)) return;
    handle(listTtsVoices)();
  }

  /** 取一段音频 Blob:tts-preview 合成后台样句(按表单当前值走,body.voiceId 可指定声音),tts-sample 下载声音库样音 */
  function requestTtsAudio(path, body) {
    previewRequest = new AbortController();
    return req(path, { method: "POST", body, audio: true, signal: previewRequest.signal });
  }

  let ttsPreviewUrl = "";
  async function previewTts() {
    const btn = $("btn-tts-preview");
    btn.disabled = true;
    stopVoiceAudio();
    const seq = voicePreviewSeq;
    setTtsProbe("合成中…", null);
    try {
      const blob = await requestTtsAudio("/api/admin/tts-preview", ttsProbeBody());
      if (seq !== voicePreviewSeq) return;
      const audio = $("tts-preview-audio");
      ttsPreviewUrl = URL.createObjectURL(blob);
      audio.src = ttsPreviewUrl;
      audio.hidden = false;
      setTtsProbe("✓ 试听已生成", true);
      audio.play().catch(() => {});
    } catch (err) {
      if (seq === voicePreviewSeq) setTtsProbe(`✗ ${err.message}`, false);
    } finally {
      btn.disabled = false;
    }
  }

  function ttsFields() {
    return {
      enabled: $("tts-enabled").checked,
      apiKey: $("tts-apikey").value.trim(),
      voiceId: $("tts-voice").value.trim() || null,
      model: $("tts-model").value.trim() || null,
      dailyLimit: parseLimitText($("tts-daily").value),
      candidates: $("tts-candidates").value ? Number($("tts-candidates").value) : null,
      director: $("tts-director").checked,
      voiceLibrary: ttsLibraryDraft.map(({ voiceId, name, gender, note }) => ({ voiceId, name, gender, note })),
    };
  }
  drafts.tts.read = ttsFields;
  let savingTts = false;
  async function saveTts(clear = false) {
    if (!settingsReady() || savingTts) return;
    const daily = $("tts-daily");
    if (!clear && !validateLimitInput(daily)) return daily.reportValidity();
    const body = clear ? { clearApiKey: true } : changedFields(drafts.tts);
    if (!Object.keys(body).length) return updateSaveState("tts");
    savingTts = true;
    $("btn-save-tts").disabled = $("btn-tts-clear-key").disabled = $("tts-apikey").disabled = true;
    try {
      if (clear && !await askConfirm({ title: "清除 Breeze API Key", body: "清除后将使用服务器设置的 Key。服务器没有 Key 时，示范朗读会停用。", confirmLabel: "清除 Key", danger: true })) return;
      await mutate("/api/admin/tts", { method: "PUT", body });
      if (clear || body.apiKey) {
        $("tts-apikey").value = "";
        for (const voice of ttsLibraryDraft) voice.hasSample = false;
        resetVoices();
      }
      if (!clear) Object.assign(drafts.tts.baseline, { ...body, apiKey: "" });
      updateSaveState("tts");
      const message = clear ? "后台 Key 已清除" : "示范朗读设置已保存";
      showStatus(message);
      if (await refreshSettings() === false) showStatus(`${message}，但配置刷新失败，请重试`, true);
    } catch (err) {
      showStatus(`${clear ? "清除" : "保存"}失败，${err.message}`, true);
    } finally {
      savingTts = false;
      $("btn-save-tts").disabled = $("btn-tts-clear-key").disabled = $("tts-apikey").disabled = !settingsReady();
    }
  }

  /* 预设音色库:玩家在阅读页给角色挑声音的范围,只按男女分;顺序就是玩家看到的顺序 */
  const LIBRARY_GENDERS = [["male", "男声"], ["female", "女声"]];
  const MAX_LIBRARY_VOICES = 200;
  let ttsState = null;
  /** 列出过的声音:voiceId → 声音;没列过为 null */
  let ttsVoices = null;
  let ttsVoicesLoading = false;
  /** [{voiceId, name, gender, note, hasSample}];名字/备注的输入框直接改这里的对象 */
  let ttsLibraryDraft = [];

  function markTtsDirty() {
    updateSaveState("tts");
  }

  /** 从声音库加进来时的默认备注:年龄段 + 前两个语气,如「青年 · 温暖 · 沉稳」 */
  const defaultVoiceNote = (v) => [TTS_AGE[v.age], ...v.tone.slice(0, 2).map((tone) => TTS_TONE[tone] ?? tone)].filter(Boolean).join(" · ");

  function syncLibraryAdd() {
    const add = $("btn-tts-library-add");
    const full = ttsLibraryDraft.length >= MAX_LIBRARY_VOICES;
    add.disabled = !ttsVoices?.size || full;
    add.textContent = ttsVoicesLoading ? "正在读取声音库…" : !ttsVoices ? "先列出声音库" : full ? `已满 ${MAX_LIBRARY_VOICES} 个` : "＋ 从声音库添加…";
  }

  function libraryButton(text, control, onClick) {
    const button = Object.assign(document.createElement("button"), { type: "button", className: "ghost mini", textContent: text });
    button.dataset.control = control;
    button.onclick = handle(onClick);
    return button;
  }

  /** 同性别组里和前/后一个交换位置 */
  function moveLibraryVoice(voice, neighbor, control) {
    const a = ttsLibraryDraft.indexOf(voice);
    const b = ttsLibraryDraft.indexOf(neighbor);
    [ttsLibraryDraft[a], ttsLibraryDraft[b]] = [ttsLibraryDraft[b], ttsLibraryDraft[a]];
    markTtsDirty();
    renderVoiceLibrary({ voiceId: voice.voiceId, control });
  }

  function libraryRow(voice, index, group) {
    const li = document.createElement("li");
    li.className = "voice-lib-row";
    li.dataset.voice = voice.voiceId;
    const name = Object.assign(document.createElement("input"), { type: "text", value: voice.name, maxLength: 30, spellcheck: false, className: "voice-lib-name", title: voice.voiceId });
    name.setAttribute("aria-label", `声音名字(${voice.voiceId})`);
    name.oninput = () => {
      voice.name = name.value;
      relabel();
    };
    const note = Object.assign(document.createElement("input"), { type: "text", value: voice.note, maxLength: 40, placeholder: "备注,如 少年 · 热血", className: "voice-lib-note" });
    note.oninput = () => { voice.note = note.value; };
    const gender = document.createElement("select");
    gender.append(new Option("男声", "male"), new Option("女声", "female"));
    gender.value = voice.gender;
    gender.dataset.control = "gender";
    gender.onchange = () => {
      voice.gender = gender.value;
      markTtsDirty();
      renderVoiceLibrary({ voiceId: voice.voiceId, control: "gender" });
    };

    const actions = document.createElement("div");
    actions.className = "voice-lib-actions";
    const isPlayingThis = playingLibraryVoiceId === voice.voiceId;
    const play = libraryButton(isPlayingThis ? "■" : "▶", "play", () => previewLibraryVoice(voice, play));
    const up = libraryButton("↑", "up", () => moveLibraryVoice(voice, group[index - 1], "up"));
    up.disabled = index === 0;
    const down = libraryButton("↓", "down", () => moveLibraryVoice(voice, group[index + 1], "down"));
    down.disabled = index === group.length - 1;
    const remove = libraryButton("×", "remove", () => {
      if (playingLibraryVoiceId === voice.voiceId) stopVoiceAudio();
      ttsLibraryDraft = ttsLibraryDraft.filter((item) => item !== voice);
      markTtsDirty();
      const next = group[index + 1] ?? group[index - 1];
      renderVoiceLibrary(next ? { voiceId: next.voiceId, control: "remove" } : null);
      if (!next) $("btn-tts-library-add").focus();
    });
    actions.append(play, up, down, remove);
    // 读屏念的名字跟着改名走
    const relabel = () => {
      const label = voice.name.trim() || voice.voiceId;
      note.setAttribute("aria-label", `${label} 的备注`);
      gender.setAttribute("aria-label", `${label} 归到男声还是女声`);
      play.setAttribute("aria-label", playingLibraryVoiceId === voice.voiceId ? `停止试听 ${label}` : `试听 ${label}`);
      up.setAttribute("aria-label", `${label} 上移`);
      down.setAttribute("aria-label", `${label} 下移`);
      remove.setAttribute("aria-label", `从音色库移除 ${label}`);
    };
    relabel();
    li.append(name, note, gender, actions);
    return li;
  }

  function renderVoiceLibrary(focus) {
    const host = $("tts-library");
    host.textContent = "";
    for (const [gender, label] of LIBRARY_GENDERS) {
      const group = ttsLibraryDraft.filter((voice) => voice.gender === gender);
      const section = document.createElement("section");
      section.className = "voice-lib-group";
      section.append(Object.assign(document.createElement("h3"), { textContent: `${label} · ${group.length} 个` }));
      const list = document.createElement("ol");
      list.className = "voice-lib-list";
      list.setAttribute("aria-label", label);
      if (!group.length) list.append(Object.assign(document.createElement("li"), { className: "voice-lib-empty", textContent: `还没有${label}` }));
      group.forEach((voice, i) => list.append(libraryRow(voice, i, group)));
      section.append(list);
      host.append(section);
    }
    $("tts-library-count").textContent = ttsLibraryDraft.length ? `${ttsLibraryDraft.length} 个` : "";
    syncLibraryAdd();
    if (focus) {
      const row = host.querySelector(`[data-voice="${CSS.escape(focus.voiceId)}"]`);
      // 移到顶/底后那个方向的按钮会禁用:焦点换到另一个方向
      (row?.querySelector(`[data-control="${focus.control}"]:not(:disabled)`)
        ?? row?.querySelector('[data-control="up"]:not(:disabled), [data-control="down"]:not(:disabled), [data-control="remove"]'))?.focus();
    }
  }

  async function addLibraryVoices() {
    if (!ttsVoices?.size) return;
    await openVoicePicker({
      title: "往音色库里添加声音",
      voices: [...ttsVoices.values()],
      chosen: ttsLibraryDraft.map((voice) => voice.voiceId),
      multi: true,
      max: MAX_LIBRARY_VOICES,
      onPick: (v) => {
        // Breeze 的「中性」声音先归到男声,后台可以改
        ttsLibraryDraft.push({ voiceId: v.voiceId, name: v.name, gender: v.gender === "female" ? "female" : "male", note: defaultVoiceNote(v), hasSample: Boolean(v.previewUrl) });
        markTtsDirty();
        renderVoiceLibrary();
      },
      onRemove: (v) => {
        const idx = ttsLibraryDraft.findIndex((voice) => voice.voiceId === v.voiceId);
        if (idx < 0) return;
        ttsLibraryDraft.splice(idx, 1);
        markTtsDirty();
        renderVoiceLibrary();
      },
      onClose: stopVoiceAudio,
      onPreview: previewVoice,
    });
    renderVoiceLibrary();
  }

  let voiceAudio = null;
  let voiceAudioUrl = "";
  let voicePreviewSeq = 0;
  let previewRequest;
  let playingLibraryVoiceId = "";
  function syncLibraryPlayButtons() {
    const byId = new Map(ttsLibraryDraft.map((v) => [v.voiceId, v]));
    for (const row of $("tts-library").querySelectorAll(".voice-lib-row")) {
      const id = row.dataset.voice;
      const play = row.querySelector('[data-control="play"]');
      if (!play) continue;
      const playing = id === playingLibraryVoiceId;
      const voice = byId.get(id);
      const label = voice?.name?.trim() || id;
      play.textContent = playing ? "■" : "▶";
      play.setAttribute("aria-label", playing ? `停止试听 ${label}` : `试听 ${label}`);
    }
  }
  function stopVoiceAudio() {
    voicePreviewSeq += 1;
    playingLibraryVoiceId = "";
    previewRequest?.abort();
    previewRequest = null;
    if (voiceAudioUrl) {
      voiceAudio.pause();
      voiceAudio.removeAttribute("src");
      URL.revokeObjectURL(voiceAudioUrl);
      voiceAudioUrl = "";
    }
    if (ttsPreviewUrl) {
      const preview = $("tts-preview-audio");
      preview.pause();
      preview.removeAttribute("src");
      preview.hidden = true;
      URL.revokeObjectURL(ttsPreviewUrl);
      ttsPreviewUrl = "";
    }
    syncLibraryPlayButtons();
  }
  async function playVoiceBlob(blob) {
    const preview = $("tts-preview-audio");
    if (preview && !preview.paused) preview.pause();
    if (!voiceAudio) {
      voiceAudio = new Audio();
      voiceAudio.addEventListener("ended", () => {
        if (playingLibraryVoiceId) {
          playingLibraryVoiceId = "";
          syncLibraryPlayButtons();
        }
      });
    }
    if (voiceAudioUrl) URL.revokeObjectURL(voiceAudioUrl);
    voiceAudioUrl = URL.createObjectURL(blob);
    voiceAudio.src = voiceAudioUrl;
    await voiceAudio.play();
  }

  /** sample = 声音库自带样音(免费);synth = 用这个声音合成后台样句(约 4 个额度) */
  async function previewVoice(voice, kind, setStatus, { libraryVoiceId = "" } = {}) {
    const sample = kind === "sample";
    stopVoiceAudio();
    const seq = voicePreviewSeq;
    playingLibraryVoiceId = libraryVoiceId;
    syncLibraryPlayButtons();
    setStatus(sample ? `正在下载「${voice.name}」的样音…` : `正在合成「${voice.name}」的试读…`, null);
    try {
      const body = { ...ttsProbeBody(), voiceId: voice.voiceId };
      const blob = await requestTtsAudio(sample ? "/api/admin/tts-sample" : "/api/admin/tts-preview", body);
      if (seq !== voicePreviewSeq) return;
      await playVoiceBlob(blob);
      if (seq !== voicePreviewSeq) return;
      setStatus(`✓ 正在播放「${voice.name}」${sample ? "的样音" : ""}`, true);
    } catch (err) {
      if (seq === voicePreviewSeq) {
        playingLibraryVoiceId = "";
        syncLibraryPlayButtons();
        setStatus(`✗ ${err.message || "播放失败"}`, false);
      }
    }
  }

  /** 音色库的 ▶/■:再点停止;有声音库样音就放样音(免费),没有就合成一句中文试读 */
  async function previewLibraryVoice(voice, button) {
    const status = $("tts-library-status");
    if (playingLibraryVoiceId === voice.voiceId) {
      stopVoiceAudio();
      status.textContent = "";
      status.className = "probe-result";
      return;
    }
    const catalog = ttsVoices?.get(voice.voiceId);
    button.disabled = true;
    try {
      await previewVoice(
        { ...catalog, ...voice, name: voice.name.trim() || voice.voiceId },
        voice.hasSample || catalog?.previewUrl ? "sample" : "synth",
        (text, ok) => {
          status.textContent = text;
          status.className = "probe-result" + (ok === true ? " ok" : ok === false ? " err" : "");
        },
        { libraryVoiceId: voice.voiceId },
      );
    } finally {
      button.disabled = false;
    }
  }

  async function pickDefaultVoice() {
    if (!ttsVoices?.size) return;
    await openVoicePicker({
      title: "挑选默认声音",
      voices: [...ttsVoices.values()],
      chosen: [$("tts-voice").value.trim()].filter(Boolean),
      onPick: (voice) => {
        $("tts-voice").value = voice.voiceId;
        markTtsDirty();
        syncVoiceName();
        setTtsProbe("");
      },
      onClose: stopVoiceAudio,
      onPreview: previewVoice,
    });
  }

  $("btn-save-tts").onclick = handle(() => saveTts());
  $("btn-tts-clear-key").onclick = handle(() => saveTts(true));
  $("btn-tts-voices").onclick = handle(() => listTtsVoices({ refresh: Boolean(ttsVoices) }));
  $("btn-tts-pick-voice").onclick = handle(pickDefaultVoice);
  $("btn-tts-library-add").onclick = handle(addLibraryVoices);
  $("btn-tts-preview").onclick = handle(previewTts);
  $("tts-voice").addEventListener("input", syncVoiceName);
  $("tts-apikey").addEventListener("input", resetVoices);
  $("tts-settings").addEventListener("input", () => setTtsProbe(""));
  window.addEventListener("pagehide", stopVoiceAudio, { signal });
  signal.addEventListener("abort", stopVoiceAudio, { once: true });
  return { renderTts, ensureTtsVoices, stopVoiceAudio };
}
