// 同时处理最多两本。读原站和写本站共用请求间隔，搜索重绘只更新候选与可见性。
const missKey = "pia.coverMiss";
const countKey = "pia.coverSyncCount";
const cooldown = 6 * 60 * 60 * 1000;

function readMisses() {
  try {
    const raw = localStorage.getItem(missKey);
    const entries = Object.entries(JSON.parse(raw) || {});
    const fresh = entries.filter(([id, at]) => /^\d+$/.test(id) && Number.isFinite(at) && at > Date.now() - cooldown);
    const result = Object.fromEntries(fresh);
    if (entries.length !== fresh.length) localStorage.setItem(missKey, JSON.stringify(result));
    return result;
  } catch { return {}; }
}

export function createCoverSync({ api, session, apply }) {
  let misses = readMisses();
  let count = 0;
  try { count = Number(sessionStorage.getItem(countKey)) || 0; } catch {}
  let controller = new AbortController();
  let candidates = new Set();
  const visible = new Set();
  const busy = new Set();
  const writes = [];
  let timer;
  // 首次收到书架列表后再退让 600ms,不与首屏封面和关键接口争抢带宽
  let nextStart = 0;
  let observingRows = false;
  let rejectedSession;

  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!target.isConnected) continue;
      if (isIntersecting) visible.add(target.dataset.id);
      else visible.delete(target.dataset.id);
    }
    schedule();
  }, { rootMargin: "200px 0px" });

  function nextCandidate() {
    for (const key of visible) {
      if (candidates.has(key)) return key;
    }
    // 已挂观察器时仅补全可见及即将进入视口的行,避免替折叠外数百本空耗带宽
    return observingRows ? null : candidates.values().next().value ?? null;
  }

  function schedule() {
    const token = session();
    if (timer || !token || token === rejectedSession) return;
    if (!writes.length && (count >= 80 || busy.size >= 2 || !nextCandidate())) return;
    timer = setTimeout(step, Math.max(0, nextStart - Date.now()));
  }

  function fail(id, current) {
    if (!current()) return;
    misses = { ...readMisses(), [id]: Date.now() };
    try { localStorage.setItem(missKey, JSON.stringify(misses)); } catch {}
  }

  function step() {
    timer = undefined;
    const token = session();
    if (!token || token === rejectedSession) return;
    const { signal } = controller;
    const current = () => !signal.aborted && token === session();
    if (writes.length) {
      const { id, photo, owner } = writes.shift();
      if (owner !== token) {
        busy.delete(id);
        schedule();
        return;
      }
      api.saveCover(id, photo, signal).then(({ cover }) => {
        if (current()) apply(id, cover);
      }).catch(error => {
        if (current() && error.status === 401) {
          stop();
          rejectedSession = token;
        } else fail(id, current);
      }).finally(() => {
        if (!signal.aborted) { busy.delete(id); schedule(); }
      });
    } else {
      if (count >= 80 || busy.size >= 2) return;
      const id = nextCandidate();
      if (!id) return;
      candidates.delete(id);
      busy.add(id);
      count++;
      try { sessionStorage.setItem(countKey, String(count)); } catch {}
      api.fetchAipiaxiMeta(id, signal).then(({ photo }) => {
        if (!current()) {
          if (!signal.aborted) busy.delete(id);
          return;
        }
        // 字段缺失没有确认“无图”，与上游临时错误一样稍后再试。
        if (typeof photo !== "string") throw new Error("详情缺少封面字段");
        writes.push({ id, photo, owner: token });
      }).catch(() => {
        fail(id, current);
        if (!signal.aborted) busy.delete(id);
      }).finally(schedule);
    }
    nextStart = Date.now() + 250;
    schedule();
  }

  function stop() {
    controller.abort();
    controller = new AbortController();
    observer.disconnect();
    clearTimeout(timer);
    timer = undefined;
    candidates.clear();
    busy.clear();
    visible.clear();
    writes.length = 0;
    count = 0;
    nextStart = 0;
    observingRows = false;
    rejectedSession = undefined;
    try { sessionStorage.removeItem(countKey); } catch {}
  }

  return {
    update(items, list) {
      observer.disconnect();
      visible.clear();
      if (!nextStart) nextStart = Date.now() + 600;
      candidates = new Set(items.filter(item => item.cover === undefined && item.source !== "upload" &&
        /^\d+$/.test(item.id) && !busy.has(String(item.id)) && !(misses[item.id] > Date.now() - cooldown))
        .map(item => String(item.id)));
      observingRows = false;
      for (const row of list.children) {
        if (!candidates.has(row.dataset.id)) continue;
        observer.observe(row);
        observingRows = true;
      }
      // 初次可见性通知之后才挑第一本。后台隐藏或筛选无结果时仍可慢速补全。
      if (!observingRows || writes.length) schedule();
    },
    observeRows(rows) {
      for (const row of rows) {
        if (candidates.has(row.dataset.id)) {
          observer.observe(row);
          observingRows = true;
        }
      }
    },
    stop,
  };
}
