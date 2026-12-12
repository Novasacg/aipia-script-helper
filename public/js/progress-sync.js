/**
 * 云端阅读进度与最近阅读状态同步：
 * - 将用户语义阅读位置、同会话防乱序序号与网络补写队列从书架 UI 控制器抽离。
 * - retryUnconfirmedProgress() 严格复用原已记录位置与原 clientSeq，绝不重采 DOM 覆盖云端进度。
 */

export function validReadPos(pos) {
  return pos && Number.isInteger(pos.i) && pos.i >= 0 && Number.isInteger(pos.p) && pos.p >= 0 && pos.p <= 100
    ? { i: pos.i, p: pos.p }
    : null;
}

export const parseTimeMs = (iso) => (typeof iso === "string" && iso ? Date.parse(iso) || 0 : 0);

export function createProgressSync({
  api,
  appState,
  getToken,
  getLibraryItems,
  currentScriptId,
  onItemReadingApplied,
}) {
  const cloudReading = new Map(); // id -> { lastReadAt: string | null, readPos: { i, p } | null }
  const pendingProgress = new Map();
  const unsyncedProgress = new Map(); // id -> { readPos, lastReadAt, seq }
  const confirmedProgressSeq = new Map(); // id -> highest server-confirmed seq in this page session
  const progressSeqs = new Map(); // id -> monotonic seq in this page session
  const progressClientSession = (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function")
    ? crypto.randomUUID().slice(0, 16)
    : `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  let progressDuringListRequest = null;

  function beginListRequestTracking() {
    const map = new Map();
    progressDuringListRequest = map;
    return map;
  }

  function endListRequestTracking(map) {
    if (progressDuringListRequest === map) progressDuringListRequest = null;
  }

  function readPosOf(id) {
    const rec = cloudReading.get(String(id));
    if (rec) return rec.readPos;
    const item = getLibraryItems()?.find((entry) => String(entry.id) === String(id));
    return validReadPos(item?.readPos);
  }

  function lastReadMsOf(item) {
    const rec = cloudReading.get(String(item.id));
    return parseTimeMs(rec?.lastReadAt ?? item.lastReadAt);
  }

  function applyReadingToLibraryItem(id, { lastReadAt, readPos }) {
    const key = String(id);
    const prev = cloudReading.get(key);
    const nextRec = {
      lastReadAt: lastReadAt !== undefined ? (typeof lastReadAt === "string" && lastReadAt ? lastReadAt : null) : (prev?.lastReadAt ?? null),
      readPos: readPos !== undefined ? validReadPos(readPos) : (prev?.readPos ?? null),
    };
    const lastReadChanged = prev?.lastReadAt !== nextRec.lastReadAt;
    cloudReading.set(key, nextRec);
    progressDuringListRequest?.set(key, nextRec);
    onItemReadingApplied?.(key, nextRec, { lastReadChanged });
    return nextRec;
  }

  function syncFromList(list) {
    const keepIds = new Set();
    const activeId = currentScriptId() ? String(currentScriptId()) : "";
    let patched = false;
    for (const item of list) {
      const key = String(item.id);
      keepIds.add(key);
      const pending = progressDuringListRequest?.get(key) ?? pendingProgress.get(key) ?? unsyncedProgress.get(key);
      if (pending) {
        // 刚保存的进度还在发往云端:保留本页较新值,避免较早出发的列表响应把界面闪回旧进度
        if (pending.lastReadAt) item.lastReadAt = pending.lastReadAt;
        else delete item.lastReadAt;
        if (pending.readPos) item.readPos = pending.readPos;
        else delete item.readPos;
        cloudReading.set(key, { lastReadAt: pending.lastReadAt, readPos: pending.readPos });
        patched = true;
        continue;
      }
      const existing = cloudReading.get(key);
      const serverReadAt = typeof item.lastReadAt === "string" && item.lastReadAt ? item.lastReadAt : null;
      const serverPos = validReadPos(item.readPos);
      if (activeId && key === activeId && existing && parseTimeMs(existing.lastReadAt) > parseTimeMs(serverReadAt)) {
        // 启动并行预取时 GET /api/scripts/:id 可能先于旧的 GET /api/scripts 返回:保留更新的打开时间
        item.lastReadAt = existing.lastReadAt;
        if (existing.readPos) item.readPos = existing.readPos;
        patched = true;
        continue;
      }
      cloudReading.set(key, { lastReadAt: serverReadAt, readPos: serverPos });
    }
    for (const key of Array.from(cloudReading.keys())) {
      if (!keepIds.has(key) && !pendingProgress.has(key) && key !== activeId) {
        cloudReading.delete(key);
      }
    }
    return patched;
  }

  function clearFor(ids) {
    for (const rawId of ids) {
      const key = String(rawId);
      cloudReading.delete(key);
      progressDuringListRequest?.delete(key);
      pendingProgress.delete(key);
      unsyncedProgress.delete(key);
      confirmedProgressSeq.delete(key);
    }
  }

  function clearAll() {
    cloudReading.clear();
    pendingProgress.clear();
    unsyncedProgress.clear();
    confirmedProgressSeq.clear();
    progressSeqs.clear();
    progressDuringListRequest = null;
  }

  function snapshotOf(full) {
    const key = String(full.id);
    const rec = cloudReading.get(key);
    const readPos = rec?.readPos ?? validReadPos(full.readPos);
    const lastReadAt = rec?.lastReadAt ?? (typeof full.lastReadAt === "string" && full.lastReadAt ? full.lastReadAt : undefined);
    return {
      id: full.id,
      ...(typeof full.addedAt === "string" && full.addedAt ? { addedAt: full.addedAt } : {}),
      ...(lastReadAt ? { lastReadAt } : {}),
      ...(readPos ? { readPos } : {}),
    };
  }

  function maybeClearPending(key, state) {
    const cur = pendingProgress.get(key);
    if (cur === state && !cur.inFlight && cur.keepaliveInFlight === 0 && !cur.queued && cur.settledSeq >= cur.seq) {
      pendingProgress.delete(key);
    }
  }

  function markProgressConfirmed(key, seq) {
    confirmedProgressSeq.set(key, Math.max(confirmedProgressSeq.get(key) ?? 0, seq));
    const unsynced = unsyncedProgress.get(key);
    if (unsynced && seq >= unsynced.seq) unsyncedProgress.delete(key);
  }

  function markProgressFailed(key, seq, pos, lastReadAt) {
    // 已有更新序号落盘或已发出更新进度时,丢弃过期失败记录,避免联网重试把进度倒退
    if (seq <= (confirmedProgressSeq.get(key) ?? 0)) return;
    if (seq < (progressSeqs.get(key) ?? 0)) return;
    const prev = unsyncedProgress.get(key);
    if (!prev || seq >= prev.seq) unsyncedProgress.set(key, { readPos: pos, lastReadAt, seq });
  }

  function hasLocalProgress(id) {
    const key = String(id);
    return pendingProgress.has(key) || unsyncedProgress.has(key);
  }

  function hasUnsyncedProgress(id) {
    return unsyncedProgress.has(String(id));
  }

  function hasUnconfirmedProgress(id) {
    const key = String(id);
    if (unsyncedProgress.has(key)) return true;
    const pending = pendingProgress.get(key);
    if (!pending) return false;
    // 最新序号已通过 keepalive 发出时不再重复触发(例如 goLibrary -> clearCurrent 连续调用)
    if (pending.keepaliveSeq >= pending.seq) return false;
    return Boolean(pending.inFlight || pending.queued || pending.seq > (confirmedProgressSeq.get(key) ?? 0));
  }

  /**
   * 仅重发已记录但尚未被服务端确认的进度(复用原 readPos 与原 clientSeq)，
   * 绝不重采当前 DOM 滚动位置，避免续读未完成时离页把真实进度覆盖为第 0 段。
   */
  function retryUnconfirmedProgress(id, { keepalive = false } = {}) {
    if (!appState.readerUnlocked || !getToken()) return false;
    const key = String(id);
    const pending = pendingProgress.get(key);
    if (pending) {
      if (keepalive && pending.keepaliveSeq >= pending.seq) return false;
      if (!keepalive && (pending.inFlight || pending.queued)) return false;
      if (pending.seq > (confirmedProgressSeq.get(key) ?? 0)) {
        saveCloudProgress(key, pending.readPos, { keepalive });
        return true;
      }
      return false;
    }
    const unsynced = unsyncedProgress.get(key);
    if (!unsynced) return false;
    if (unsynced.seq !== progressSeqs.get(key) || unsynced.seq <= (confirmedProgressSeq.get(key) ?? 0)) {
      unsyncedProgress.delete(key);
      return false;
    }
    saveCloudProgress(key, unsynced.readPos, { keepalive });
    return true;
  }

  function retryPendingProgress() {
    if (!appState.readerUnlocked || !getToken() || !unsyncedProgress.size) return;
    for (const [key, entry] of Array.from(unsyncedProgress.entries())) {
      if (entry.seq !== progressSeqs.get(key) || entry.seq <= (confirmedProgressSeq.get(key) ?? 0)) {
        unsyncedProgress.delete(key);
        continue;
      }
      if (pendingProgress.has(key)) continue;
      saveCloudProgress(key, entry.readPos);
    }
  }

  function saveCloudProgress(id, pos, { keepalive = false } = {}) {
    const clean = validReadPos(pos);
    if (!clean || !appState.readerUnlocked || !getToken()) return;
    const key = String(id);
    let state = pendingProgress.get(key);
    // 一次位置变更只分配一个序号。离线重发、离页 keepalive 均沿用它。
    const last = state ?? unsyncedProgress.get(key);
    const retry = last && last.seq === progressSeqs.get(key) &&
      last.readPos.i === clean.i && last.readPos.p === clean.p;
    if (retry && state && (!keepalive || state.keepaliveSeq === state.seq)) return;
    const seq = retry ? last.seq : (progressSeqs.get(key) ?? 0) + 1;
    progressSeqs.set(key, seq);
    unsyncedProgress.delete(key);
    const nowIso = retry ? last.lastReadAt : new Date().toISOString();
    applyReadingToLibraryItem(key, { lastReadAt: nowIso, readPos: clean });

    if (!state) {
      state = { seq: 0, settledSeq: 0, keepaliveSeq: 0, inFlight: false, keepaliveInFlight: 0, queued: null, readPos: clean, lastReadAt: nowIso };
      pendingProgress.set(key, state);
    }
    state.seq = seq;
    state.readPos = clean;
    state.lastReadAt = nowIso;
    const payload = (targetPos, targetSeq) => ({
      ...targetPos,
      clientSession: progressClientSession,
      clientSeq: targetSeq,
    });

    if (keepalive) {
      // 返回书架 / 切后台 / 关闭页面时用 keepalive 直发,不等前序请求排队,确保云端落盘
      state.queued = null;
      state.keepaliveSeq = seq;
      state.keepaliveInFlight += 1;
      void api.saveReadProgress(key, payload(clean, seq), { keepalive: true }).then((res) => {
        if (res?.ok === true) {
          markProgressConfirmed(key, seq);
          const cur = pendingProgress.get(key);
          if (cur === state && cur.seq === seq) {
            applyReadingToLibraryItem(key, { lastReadAt: res.lastReadAt ?? nowIso, readPos: res.readPos ?? clean });
          }
        } else if (pendingProgress.get(key) === state) {
          markProgressFailed(key, seq, clean, nowIso);
        }
      }).catch(() => {
        if (pendingProgress.get(key) === state) markProgressFailed(key, seq, clean, nowIso);
      }).finally(() => {
        state.keepaliveInFlight = Math.max(0, state.keepaliveInFlight - 1);
        state.settledSeq = Math.max(state.settledSeq, seq);
        maybeClearPending(key, state);
      });
      return;
    }

    if (state.inFlight) {
      state.queued = clean;
      return;
    }
    state.inFlight = true;
    const pump = async (targetPos, targetSeq) => {
      try {
        const res = await api.saveReadProgress(key, payload(targetPos, targetSeq));
        if (res?.ok === true) {
          markProgressConfirmed(key, targetSeq);
          const cur = pendingProgress.get(key);
          if (cur === state && cur.seq === targetSeq) {
            applyReadingToLibraryItem(key, { lastReadAt: res.lastReadAt ?? cur.lastReadAt, readPos: res.readPos ?? targetPos });
          }
        } else if (pendingProgress.get(key) === state) {
          markProgressFailed(key, targetSeq, targetPos, state.lastReadAt);
        }
      } catch {
        if (pendingProgress.get(key) === state) markProgressFailed(key, targetSeq, targetPos, state.lastReadAt);
        /* 离线或偶发网络波动不打断阅读;网络恢复或离页时自动重发 */
      }
      const cur = pendingProgress.get(key);
      state.settledSeq = Math.max(state.settledSeq, targetSeq);
      if (cur !== state) return;
      if (cur.queued) {
        const nextPos = cur.queued;
        const nextSeq = cur.seq;
        cur.queued = null;
        await pump(nextPos, nextSeq);
        return;
      }
      cur.inFlight = false;
      maybeClearPending(key, state);
    };
    void pump(clean, seq);
  }

  return {
    beginListRequestTracking,
    endListRequestTracking,
    readPosOf,
    lastReadMsOf,
    applyReadingToLibraryItem,
    syncFromList,
    clearFor,
    clearAll,
    snapshotOf,
    hasLocalProgress,
    hasUnsyncedProgress,
    hasUnconfirmedProgress,
    retryUnconfirmedProgress,
    retryPendingProgress,
    saveCloudProgress,
  };
}
