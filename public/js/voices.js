import { closeModal, openModal, wireModalDialog } from "./dialog.js?v=6";
import { api, fetchVoiceSample } from "./api.js?v=43";
import { getRoleSpeeds, getRoleVoices, saveRoleSpeeds, saveRoleVoices } from "./settings.js?v=10";
import { pauseLineAudio } from "./tts.js?v=40";

/**
 * 角色音色:玩家给每个角色挑一个声音(从后台的预设音色库里按男女挑)、调语速,只记在这台设备上。
 * 选择存 localStorage `pia.voices.{剧本}` = { 角色: voice_id };没挑的角色用默认声音。
 * 语速存 `pia.voiceSpeeds.{剧本}` = { 角色: 倍数 },档位由服务端给(声音列表的 speeds),没调的 1 倍速。
 * 选的声音被管理员移出音色库后,服务端自动回落默认声音,这里不用清理。
 */
const SILENT_WAV = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";
const GENDERS = [["male", "男声"], ["female", "女声"]];
/** 后台改了音色库后,玩家最多这么久能看到新声音 */
const LIST_TTL_MS = 5 * 60_000;
const ICON_PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>';
const ICON_STOP = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor"/></svg>';

export { getRoleSpeeds, getRoleVoices };

let listCache = null;

function loadVoices() {
  if (listCache && Date.now() - listCache.at < LIST_TTL_MS) return listCache.promise;
  const entry = { promise: api.ttsVoices(), at: Date.now() };
  entry.promise.catch(() => {
    if (listCache === entry) listCache = null;
  });
  listCache = entry;
  return entry.promise;
}

// 只读明确的年龄和声线标签。普通人名、职业、性格都不给性别或年龄加分。
function ageDigits(text) {
  const digits = "零一二三四五六七八九";
  return text.normalize("NFKC").replace(/两岁/gu, "2岁").replace(/([一二三四五六七八九]?十)?([一二三四五六七八九]?)岁/gu,
    (match, high, low) => {
      if (!high && !low) return match;
      const tens = high ? (high === "十" ? 1 : digits.indexOf(high[0])) : 0;
      return String(10 * tens + digits.indexOf(low)) + "岁";
    });
}

function ageGroup(text) {
  const years = Number(/(?:^|\D)(\d{1,2})\s*岁/u.exec(text)?.[1]);
  if (Number.isFinite(years)) return years < 13 ? 0 : years < 40 ? 1 : years < 60 ? 2 : 3;
  if (/儿童|孩童|幼[儿年童]|婴儿|童[声音年]|小孩|正太|萝莉|[男女][童孩]/u.test(text)) return 0;
  if (/老[年人伯翁妪者太]|年迈|高龄|爷爷|奶奶|外婆|外公|阿婆/u.test(text)) return 3;
  if (/中年|大[叔妈]|青叔/u.test(text)) return 2;
  if (/青[年攻受]|年轻|少[男女年御]|御姐|成年|成人/u.test(text)) return 1;
  return null;
}

// 音色的名称/备注里可以有修饰词。角色介绍只接受清楚标明的身份，避免把「设计机器人」当成机器人。
function voiceKind(text) {
  if (/机[器械]人|机械[音声]|电子[音声]|系统(?:提示|播报)?[音声]|人工智能|智能助手|\b(?:AI|robot)\b/iu.test(text)) return "machine";
  if (/非人|人外|怪物|怪兽|妖兽|兽人|外星人/u.test(text)) return "creature";
  return "human";
}

function roleTraits(name, intro = "") {
  // 忽略关系和剧情里的其他人，如「有个八岁的女儿」「男主的朋友」。
  const fields = ageDigits(name + "，" + intro.slice(0, 120)).split(/[\s,、。;·()[\]【】]+/u)
    .map(t => t.replace(/^(?:性别|年龄|身份|声线)[:：]?/u, ""));
  const tags = fields.filter(t => /^(?:\d{1,2}岁)?(?:幼[年儿童]|童[年声]|儿童|婴儿|青年|成年|中年|老年|年轻|少年|少女|老人|年迈|小)?(?:[男女](?:青年|性|声|童|孩|生|主|配|人|[一二三四五六七八九\d]+)?)?(?:\d{1,2}岁)?$/u.test(t));
  const female = /(?:妈妈|母亲|奶奶|外婆|姐姐|妹妹|女儿|女士|小姐|妻子|老妪|老太太|老太婆|阿婆)$/u.test(name) || tags.some(t => t.includes("女"));
  const male = /(?:爸爸|父亲|爷爷|外公|哥哥|弟弟|儿子|先生|丈夫|老伯|老翁)$/u.test(name) || tags.some(t => t.includes("男"));
  const machine = fields.some(t => /^(?:智能|家用|服务|导航)?(?:机[器械]人|机械[音声]|电子[音声]|系统[音声]?|人工智能|智能助手|AI(?:助手)?|robot)[A-Z\d一二三四五六七八九]*$/iu.test(t));
  const creature = fields.some(t => /^(?:非人|人外|怪物|怪兽|妖兽|兽人|外星人)[A-Z\d一二三四五六七八九]*$/iu.test(t));
  return {
    gender: female === male ? null : female ? "female" : "male",
    age: ageGroup(tags.join(" ")) ?? ageGroup(name),
    kind: machine ? "machine" : creature ? "creature" : "human",
  };
}

function voiceTraits(v) {
  const note = ageDigits(v.note || "");
  const name = ageDigits(v.name || "");
  const label = name + " " + note;
  const age = ageGroup(note) ?? ageGroup(name);
  const general = /通用|日常|百搭|自然对话/u.test(label);
  return { ...v, age, kind: voiceKind(label), preference: general ? 0 : age === 1 ? 1 : 2 };
}

function candidates(voices, { gender, age, kind }) {
  const pool = gender ? voices.filter(v => v.gender === gender) : voices;
  // 先限定适用声线，再错开对话。没有合适的特殊音色时可回落普通人声，反过来不行。
  if (kind !== "human" || age === 0 || age === 3) {
    const exact = pool.filter(v => v.kind === kind && (kind !== "human" || v.age === age));
    if (exact.length) return exact;
  }
  return pool.filter(v => v.kind === "human" && v.age !== 0 && v.age !== 3);
}

/** 利用已加载的音色和剧本。先排有明确要求的角色，音色不够时优先错开经常互相接话的两人。 */
function assignVoices(roles, cast, lines, data, choices, manual) {
  const intros = new Map(cast.map(p => [p.role, p.text]));
  const voices = data.voices.map(voiceTraits);
  const ids = new Set(voices.map(v => v.voiceId));
  const fallback = data.default.voiceId;
  if (!ids.has(fallback)) voices.push(voiceTraits(data.default));
  const partners = new Map(roles.map(r => [r.name, new Map()]));
  const connect = (a, b) => {
    const others = partners.get(a);
    if (others) others.set(b, (others.get(b) ?? 0) + 1);
  };
  for (let i = 1; i < lines.length; i++) {
    const a = lines[i - 1].role, b = lines[i].role;
    if (a === b || lines[i].beat) continue;
    connect(a, b);
    connect(b, a);
  }

  const assigned = new Map();
  const uses = new Map();
  const take = (name, id) => {
    assigned.set(name, id);
    uses.set(id, (uses.get(id) ?? 0) + 1);
  };
  const pending = [];
  for (const { name, lines: count } of roles) {
    if (manual.has(name) || Object.hasOwn(choices, name)) {
      take(name, ids.has(choices[name]) ? choices[name] : fallback);
      continue;
    }
    const traits = roleTraits(name, intros.get(name));
    const pool = candidates(voices, traits);
    if (!pool.length) take(name, fallback);
    else pending.push({ name, count, age: traits.age, pool });
  }
  pending.sort((a, b) => a.pool.length - b.pool.length || Number(a.age === null) - Number(b.age === null) || b.count - a.count);
  const changes = new Map();
  for (const { name, pool, age } of pending) {
    const conflicts = new Map();
    for (const [other, weight] of partners.get(name)) {
      const id = assigned.get(other);
      if (id) conflicts.set(id, (conflicts.get(id) ?? 0) + weight);
    }
    // 无年龄信息时，先用未分配的普通人声，再按通用性择优。
    const mismatch = v => age === null ? 0 : v.age === null ? 0.5 : Math.abs(v.age - age);
    const [best] = pool.slice().sort((a, b) =>
      (conflicts.get(a.voiceId) ?? 0) - (conflicts.get(b.voiceId) ?? 0) ||
      mismatch(a) - mismatch(b) || (uses.get(a.voiceId) ?? 0) - (uses.get(b.voiceId) ?? 0) ||
      a.preference - b.preference);
    take(name, best.voiceId);
    if (ids.has(best.voiceId)) changes.set(name, best.voiceId);
  }
  return { changes, shared: uses.size < assigned.size };
}

/* ── 样音:自己的 Audio,不打断台词朗读的播放条状态(只是先暂停) ── */
function setSampleButton(button, state) {
  if (!button) return;
  button.dataset.state = state;
  button.innerHTML = state === "playing" ? ICON_STOP : ICON_PLAY;
  const name = button.dataset.name;
  button.setAttribute("aria-label", state === "playing" ? `停止试听「${name}」` : `试听「${name}」`);
}

function createSamplePlayer() {
  let sampleAudio = null;
  const sampleUrls = new Map();
  let sampleRun = 0;
  let sampleButton = null;
  let owner = null;
  let sampleAbort = null;
  let hasSampleSource = false;

  function stopSample() {
    sampleRun++;
    hasSampleSource = false;
    sampleAbort?.abort();
    sampleAbort = null;
    sampleAudio?.pause();
    setSampleButton(sampleButton, "idle");
    sampleButton = null;
    owner = null;
  }

  /** 必须在点击处理里同步调用:iOS 只认用户手势里的第一次 play() */
  function sampleElement() {
    if (!sampleAudio) {
      sampleAudio = new Audio();
      const reset = () => {
        if (hasSampleSource) stopSample();
      };
      sampleAudio.addEventListener("ended", reset);
      sampleAudio.addEventListener("error", reset);
      sampleAudio.src = SILENT_WAV;
      sampleAudio.play().catch(() => {});
    }
    return sampleAudio;
  }

  async function toggleSample(button, voiceId, onError, rate = 1) {
    if (sampleButton === button) return stopSample();
    stopSample();
    const el = sampleElement();
    pauseLineAudio();
    const run = sampleRun;
    sampleButton = button;
    owner = button.closest("details");
    setSampleButton(button, "loading");
    try {
      let url = sampleUrls.get(voiceId);
      if (!url) {
        sampleAbort = new AbortController();
        const blob = await fetchVoiceSample(voiceId, { signal: sampleAbort.signal });
        if (run !== sampleRun) return;
        url = URL.createObjectURL(blob);
        sampleUrls.set(voiceId, url);
      }
      if (run !== sampleRun) return;
      if (!owner?.open || !button.closest("dialog[open]")) return stopSample();
      el.src = url;
      hasSampleSource = true;
      // 换 src 会把倍速重置成 defaultPlaybackRate,两个都设;样音是现成的录音,按这个角色的语速变速放个大概
      el.defaultPlaybackRate = rate;
      el.playbackRate = rate;
      await el.play();
      if (run === sampleRun) setSampleButton(button, "playing");
    } catch (error) {
      if (run !== sampleRun) return;
      stopSample();
      if (error?.name !== "AbortError") onError(error);
    }
  }

  function dispose() {
    stopSample();
    if (sampleAudio) {
      sampleAudio.removeAttribute("src");
      sampleAudio.load();
      sampleAudio = null;
    }
    for (const url of sampleUrls.values()) URL.revokeObjectURL(url);
    sampleUrls.clear();
  }

  function syncOwner(details) {
    if (owner && (!owner.open || (details.open && details !== owner))) stopSample();
  }

  return { toggleSample, stopSample, syncOwner, dispose };
}

let seq = 0;
/**
 * 打开「角色音色」弹窗;关闭后 resolve。
 * roles: [{ name, color, lines }](只含有可朗读台词的角色,按正文角色顺序)
 * focusRole: 打开时展开的角色(播放条上点「音色」时是正在读的那句的角色)
 */
export function openVoiceDialog({ scriptId, roles, cast = [], lines = [], myRoles = [], focusRole = null, onChange }) {
  return new Promise((resolve) => {
    const id = `pia-voices-${++seq}`;
    const samples = createSamplePlayer();
    const mine = new Set(myRoles);
    let choices = getRoleVoices(scriptId);
    let speeds = getRoleSpeeds(scriptId);
    const manual = new Set();
    let assigned = new Map();
    let data = null;
    const dialog = document.createElement("dialog");
    dialog.className = "pia-modal-dialog voice-dialog";
    dialog.setAttribute("aria-labelledby", `${id}-title`);
    dialog.innerHTML = `
      <form class="pia-modal" method="dialog">
        <div class="pia-modal-head">
          <h3 id="${id}-title">角色音色</h3>
          <button class="pia-modal-x" type="button" title="关闭" aria-label="关闭" data-close>✕</button>
        </div>
        <div class="pia-modal-body">
          <p class="pia-hint pia-hint-top" data-desc role="status">正在加载声音…</p>
          <div class="vc-roles" data-roles></div>
          <p class="vc-error" data-error role="alert" hidden></p>
        </div>
        <div class="pia-modal-foot">
          <button class="pia-btn-ghost" type="button" data-reset title="全部用默认音色和语速" hidden>重置</button>
          <button class="pia-btn-ghost" type="button" data-assign hidden>自动分配</button>
          <button class="pia-btn-go" type="submit">完成</button>
        </div>
      </form>`;
    const desc = dialog.querySelector("[data-desc]");
    const list = dialog.querySelector("[data-roles]");
    const errorEl = dialog.querySelector("[data-error]");
    const resetBtn = dialog.querySelector("[data-reset]");
    const assignBtn = dialog.querySelector("[data-assign]");

    const showError = (error) => {
      errorEl.textContent = error instanceof Error ? error.message : String(error);
      errorEl.hidden = false;
    };
    const voiceById = (voiceId) => data?.voices.find((v) => v.voiceId === voiceId) ?? null;
    /** 存着的选择已不在音色库里时按默认显示(服务端也会回落默认) */
    const chosenVoice = (role) => voiceById(choices[role]);
    const speedOptions = () => data?.speeds?.length > 1 ? data.speeds : [];
    const speedOf = (role) => speedOptions().includes(speeds[role]) ? speeds[role] : 1;

    const playButton = (voice, role) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "vc-play";
      button.dataset.name = voice.name;
      button.hidden = !voice.sample;
      setSampleButton(button, "idle");
      button.addEventListener("click", () => {
        errorEl.hidden = true;
        void samples.toggleSample(button, voice.voiceId, showError, speedOf(role));
      });
      return button;
    };

    const voiceOption = (group, voice, { value, checked, label, note, role }) => {
      const row = document.createElement("div");
      row.className = "vc-voice";
      const l = document.createElement("label");
      const input = document.createElement("input");
      input.type = "radio";
      input.name = group;
      input.value = value;
      input.checked = checked;
      // 名字和备注挨着排,读屏会连成一串:名字当名称,备注当说明
      input.setAttribute("aria-label", label);
      const name = document.createElement("span");
      name.className = "vc-name";
      name.textContent = label;
      l.append(input, name);
      if (note) {
        const small = document.createElement("small");
        small.id = `${group}-${value || "default"}-note`;
        small.textContent = note;
        input.setAttribute("aria-describedby", small.id);
        l.append(small);
      }
      row.append(l, playButton(voice, role));
      return row;
    };

    const summaryText = (role) => {
      const name = chosenVoice(role)?.name ?? `默认 · ${data.default.name}`;
      return speedOf(role) === 1 ? name : `${name} · ${speedOf(role)}×`;
    };

    const renderRole = (role, index) => {
      const details = document.createElement("details");
      details.className = "vc-role";
      details.dataset.role = role.name;
      const summary = document.createElement("summary");
      const dot = document.createElement("span");
      dot.className = "vc-dot";
      dot.style.background = role.color;
      const name = document.createElement("span");
      name.className = "vc-role-name";
      name.textContent = role.name;
      const meta = document.createElement("span");
      meta.className = "vc-meta";
      meta.textContent = `${role.lines} 句${mine.has(role.name) ? " · 我演" : ""}`;
      const current = document.createElement("span");
      current.className = "vc-current";
      current.textContent = summaryText(role.name);
      summary.append(dot, name, meta, current);
      details.append(summary);

      // 声音列表展开时才画:角色多、音色库大时一次画全要上千行
      let body = null;
      const fill = () => {
        body = document.createElement("div");
        body.className = "vc-role-body";
        const group = `${id}-r${index}`;
        if (speedOptions().length) body.append(speedRow(role, group, current));
        body.append(voiceOption(group, data.default, {
          value: "", checked: !chosenVoice(role.name), label: `默认 · ${data.default.name}`, note: "", role: role.name,
        }));

        const genders = GENDERS.filter(([g]) => data.voices.some((v) => v.gender === g));
        if (genders.length) {
          const seg = document.createElement("div");
          seg.className = "pia-seg vc-tabs";
          seg.setAttribute("role", "radiogroup");
          seg.setAttribute("aria-label", "声音类别");
          const panel = document.createElement("div");
          panel.className = "vc-voices";
          const startGender = chosenVoice(role.name)?.gender ?? genders[0][0];
          const renderPanel = (gender) => {
            samples.stopSample();
            panel.textContent = "";
            for (const voice of data.voices.filter((v) => v.gender === gender)) {
              panel.append(voiceOption(group, voice, {
                value: voice.voiceId, checked: choices[role.name] === voice.voiceId, label: voice.name, note: voice.note, role: role.name,
              }));
            }
          };
          for (const [gender, label] of genders) {
            const l = document.createElement("label");
            const input = document.createElement("input");
            input.type = "radio";
            input.name = `${group}-tab`;
            input.value = gender;
            input.checked = gender === startGender;
            input.addEventListener("change", () => renderPanel(gender));
            const span = document.createElement("span");
            span.textContent = `${label} ${data.voices.filter((v) => v.gender === gender).length}`;
            l.append(input, span);
            seg.append(l);
          }
          renderPanel(startGender);
          body.append(seg, panel);
        }
        body.addEventListener("change", (e) => {
          const input = e.target;
          if (input.name !== group) return;
          manual.add(role.name);
          assigned.delete(role.name);
          if (input.value) choices = { ...choices, [role.name]: input.value };
          else {
            const { [role.name]: _removed, ...rest } = choices;
            choices = rest;
          }
          saveRoleVoices(scriptId, choices);
          onChange?.();
          current.textContent = summaryText(role.name);
          syncActions();
        });
        details.append(body);
      };
      // 同一时间只展开一个角色,列表才不会拉得太长
      details.addEventListener("toggle", () => {
        samples.syncOwner(details);
        if (!details.open) return;
        if (!body) fill();
        for (const other of list.querySelectorAll("details[open]")) if (other !== details) other.open = false;
      });
      return details;
    };

    /** 语速:一排档位,选了马上记下;正在合成/已缓存的旧语速音频不受影响,后面的句子按新语速读 */
    const speedRow = (role, group, current) => {
      const row = document.createElement("div");
      row.className = "vc-speed";
      const label = document.createElement("span");
      label.className = "vc-speed-label";
      label.id = `${group}-speed`;
      label.textContent = "语速";
      label.title = "角色合成语速(按此速度生成示范朗读;播放条倍速仅本机变速)";
      const seg = document.createElement("div");
      seg.className = "pia-seg";
      seg.setAttribute("role", "radiogroup");
      seg.setAttribute("aria-labelledby", label.id);
      for (const speed of speedOptions()) {
        const l = document.createElement("label");
        const input = document.createElement("input");
        input.type = "radio";
        input.name = `${group}-speed`;
        input.value = String(speed);
        input.checked = speed === speedOf(role.name);
        input.setAttribute("aria-label", speed === 1 ? "正常语速" : `${speed} 倍语速`);
        const span = document.createElement("span");
        span.textContent = `${speed}×`;
        l.append(input, span);
        seg.append(l);
      }
      seg.addEventListener("change", (e) => {
        const speed = Number(e.target.value);
        const { [role.name]: _removed, ...rest } = speeds;
        speeds = speed === 1 ? rest : { ...rest, [role.name]: speed };
        saveRoleSpeeds(scriptId, speeds);
        onChange?.();
        current.textContent = summaryText(role.name);
        syncActions();
      });
      row.append(label, seg);
      return row;
    };

    const syncActions = () => {
      resetBtn.hidden = !roles.some((role) => chosenVoice(role.name) || speedOf(role.name) !== 1);
      assignBtn.hidden = roles.length < 2 || !data.voices.some(v => v.voiceId !== data.default.voiceId) ||
        (!assigned.size && roles.every(r => manual.has(r.name) || Object.hasOwn(choices, r.name)));
      assignBtn.textContent = assigned.size ? "撤销分配" : "自动分配";
      assignBtn.title = assigned.size ? "撤销本次分配，保留之后的手动修改" : "只分配未选的音色，保留手选和语速";
      if (data.voices.length) desc.textContent = assigned.size
        ? `已分配 ${assigned.size} 个角色。撤销时保留手选。`
        : `点 ▶ 试听，设置保存在本机。未选时用「${data.default.name}」。${assignBtn.hidden ? "" : "自动分配只补未选音色，保留手选和语速。"}`;
    };

    const render = (expanded = focusRole ?? roles[0]?.name) => {
      list.textContent = "";
      const canSpeed = speedOptions().length > 0;
      syncActions();
      if (!data.voices.length) desc.textContent = `管理员还没往音色库里放音色,所有角色都用默认音色「${data.default.name}」${canSpeed ? ";可以给每个角色调语速" : ""}。`;
      if (!data.voices.length && !canSpeed) return;
      roles.forEach((role, index) => list.append(renderRole(role, index)));
      const open = list.querySelector(`details[data-role="${CSS.escape(expanded ?? "")}"]`);
      if (open) {
        open.open = true;
        // 只把角色那一行滚进来:整块展开后比窗口高,滚整块会把顶上的说明顶出去
        open.querySelector("summary").scrollIntoView({ block: "nearest" });
      }
    };

    assignBtn.addEventListener("click", () => {
      const expanded = list.querySelector("details[open]")?.dataset.role ?? null;
      choices = getRoleVoices(scriptId);
      speeds = getRoleSpeeds(scriptId);
      let shared = false;
      if (assigned.size) {
        // 只撤销本轮且至今未被改过的选择，包括其他标签页同时改音色的情况。
        for (const [name, voiceId] of assigned) {
          if (choices[name] === voiceId) delete choices[name];
        }
        assigned.clear();
      } else {
        const result = assignVoices(roles, cast, lines, data, choices, manual);
        if (!result.changes.size) {
          desc.textContent = "暂时没有可匹配的音色，已保留原来的选择。";
          return;
        }
        assigned = result.changes;
        shared = result.shared;
        choices = { ...choices, ...Object.fromEntries(assigned) };
      }
      samples.stopSample();
      errorEl.hidden = true;
      saveRoleVoices(scriptId, choices);
      onChange?.();
      render(expanded);
      if (shared) desc.textContent += "部分角色共用音色。";
    });

    resetBtn.addEventListener("click", () => {
      samples.stopSample();
      manual.clear();
      assigned.clear();
      choices = {};
      speeds = {};
      saveRoleVoices(scriptId, choices);
      saveRoleSpeeds(scriptId, speeds);
      onChange?.();
      render();
      (list.querySelector("details[open] summary") ?? dialog.querySelector(".pia-btn-go"))?.focus({ preventScroll: true });
    });

    wireModalDialog(dialog, { onClose() {
      samples.dispose();
      dialog.remove();
      resolve();
    } });
    dialog.querySelector("[data-close]").onclick = () => closeModal(dialog);
    dialog.querySelector("form").addEventListener("submit", (e) => {
      e.preventDefault();
      closeModal(dialog);
    });

    const fetchAndRender = () => {
      desc.textContent = "正在加载声音…";
      list.setAttribute("aria-busy", "true");
      errorEl.hidden = true;
      list.textContent = "";
      loadVoices().then((result) => {
        if (!dialog.open) return;
        list.removeAttribute("aria-busy");
        data = result;
        render();
        (list.querySelector("details[open] summary") ?? dialog.querySelector(".pia-btn-go"))?.focus({ preventScroll: true });
      }, (error) => {
        if (!dialog.open) return;
        list.removeAttribute("aria-busy");
        desc.textContent = "声音列表加载失败。";
        showError(error);
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "pia-btn-ghost";
        retry.textContent = "重试加载";
        retry.onclick = () => {
          listCache = null;
          fetchAndRender();
        };
        list.replaceChildren(retry);
        retry.focus({ preventScroll: true });
      });
    };

    openModal(dialog);
    fetchAndRender();
  });
}
