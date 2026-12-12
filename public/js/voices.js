import { closeModal, openModal, wireModalDialog } from "./dialog.js?v=6";
import { api, fetchVoiceSample } from "./api.js?v=43";
import { getRoleSpeeds, getRoleVoices, saveRoleSpeeds, saveRoleVoices } from "./settings.js?v=10";
import { pauseLineAudio } from "./tts.js?v=39";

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
export function openVoiceDialog({ scriptId, roles, myRoles = [], focusRole = null, onChange }) {
  return new Promise((resolve) => {
    const id = `pia-voices-${++seq}`;
    const samples = createSamplePlayer();
    const mine = new Set(myRoles);
    let choices = getRoleVoices(scriptId);
    let speeds = getRoleSpeeds(scriptId);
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
          <p class="pia-hint pia-hint-top" data-desc>正在加载声音…</p>
          <div class="vc-roles" data-roles></div>
          <p class="vc-error" data-error role="alert" hidden></p>
        </div>
        <div class="pia-modal-foot">
          <button class="pia-btn-ghost" type="button" data-reset hidden>全部用默认</button>
          <button class="pia-btn-go" type="submit">完成</button>
        </div>
      </form>`;
    const desc = dialog.querySelector("[data-desc]");
    const list = dialog.querySelector("[data-roles]");
    const errorEl = dialog.querySelector("[data-error]");
    const resetBtn = dialog.querySelector("[data-reset]");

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
          if (input.value) choices = { ...choices, [role.name]: input.value };
          else {
            const { [role.name]: _removed, ...rest } = choices;
            choices = rest;
          }
          saveRoleVoices(scriptId, choices);
          onChange?.();
          current.textContent = summaryText(role.name);
          syncReset();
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
        syncReset();
      });
      row.append(label, seg);
      return row;
    };

    const syncReset = () => {
      resetBtn.hidden = !roles.some((role) => chosenVoice(role.name) || speedOf(role.name) !== 1);
    };

    const render = () => {
      list.textContent = "";
      const canSpeed = speedOptions().length > 0;
      desc.textContent = data.voices.length
        ? `给每个角色挑一个音色${canSpeed ? "、调语速" : ""},只记在这台设备上;没挑的角色用默认音色「${data.default.name}」。点 ▶ 试听。`
        : `管理员还没往音色库里放音色,所有角色都用默认音色「${data.default.name}」${canSpeed ? ";可以给每个角色调语速" : ""}。`;
      if (!data.voices.length && !canSpeed) return;
      roles.forEach((role, index) => list.append(renderRole(role, index)));
      syncReset();
      const open = list.querySelector(`details[data-role="${CSS.escape(focusRole ?? roles[0]?.name ?? "")}"]`);
      if (open) {
        open.open = true;
        // 只把角色那一行滚进来:整块展开后比窗口高,滚整块会把顶上的说明顶出去
        open.querySelector("summary").scrollIntoView({ block: "nearest" });
      }
    };

    resetBtn.addEventListener("click", () => {
      samples.stopSample();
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
