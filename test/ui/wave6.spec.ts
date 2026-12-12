import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

test.afterEach(async ({ page }) => {
  expect(await page.pageErrors()).toEqual([]);
});

const settings = "/api/admin/settings";
const studio = "/api/admin/studio";
const adminA = "收官管理员甲";
const adminB = "收官管理员乙";

async function login(request: APIRequestContext, username: string) {
  const response = await request.post("/api/login", {
    data: { username, password: "admin-wave6-only" },
  });
  expect(response.ok()).toBe(true);
  const { token, isAdmin } = await response.json();
  expect(isAdmin).toBe(true);
  return { authorization: `Bearer ${token}` };
}

async function asAdmin(page: Page, username = adminA) {
  const headers = await login(page.request, username);
  await page.addInitScript(
    (token) => localStorage.setItem("pia.adminSession", token),
    headers.authorization.slice(7),
  );
  return headers;
}

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

test("两名管理员分别修改审核开关和额度，局部提交保留他人更新与显式清空", async ({
  page,
  request,
}) => {
  const a = await asAdmin(page);
  const b = await login(request, adminB);
  expect(a.authorization).not.toBe(b.authorization);
  const update = async (moderateUploads: boolean) => {
    expect((await request.put(settings, { headers: b, data: { moderateUploads } })).ok()).toBe(
      true,
    );
  };
  await update(false);
  await page.goto("/admin.html#settings");
  const limit = page.locator("#s-daily");
  await expect(limit).toBeEnabled();
  await expect(page.locator("#s-moderate")).not.toBeChecked();
  await update(true);
  await limit.fill("9".repeat(400));
  await expect(limit).toHaveAttribute("aria-invalid", "true");
  const save = async (value: string) => {
    await limit.fill(value);
    const submitted = page.waitForRequest(
      (r) => r.url().endsWith(settings) && r.method() === "PUT",
    );
    await page.locator("#btn-save-global").click();
    expect((await submitted).postDataJSON()).toEqual({
      defaultDailyLimit: value ? Number(value) : null,
    });
    await expect(page.locator("#global-save-state")).toContainText("所有设置已保存");
    await expect(page.locator("#btn-save-global")).toBeEnabled();
  };
  await save("63");
  await expect(page.locator("#s-moderate")).toBeChecked();
  expect(await (await request.get(settings, { headers: b })).json()).toMatchObject({
    moderateUploads: true,
    defaultDailyLimit: 63,
  });
  await save("");
});

test("管理员身份读取失败时列表只读，重试后识别本人且服务端拦截自我停用、降权和删除", async ({
  page,
  request,
}) => {
  const headers = await asAdmin(page);
  await page.route(
    "**/api/me",
    (r) => r.fulfill({ status: 503, json: { error: "身份暂不可用" } }),
    { times: 1 },
  );
  await page.goto("/admin.html#users");
  const table = page.locator("#user-table");
  await expect(table).toContainText(adminB);
  await expect(table.locator("button:enabled, input:enabled")).toHaveCount(0);
  await page.locator("#retry-identity").click();
  await expect(page.locator("#admin-who")).toContainText(adminA);
  await expect(table.getByRole("button", { name: `删除 · ${adminB}` })).toBeEnabled();
  await expect(table.getByRole("button", { name: `删除 · ${adminA}` })).toBeDisabled();
  const { slug } = await (await request.get("/api/me", { headers })).json();
  const path = `/api/admin/users/${encodeURIComponent(slug)}`;
  for (const data of [{ enabled: false }, { isAdmin: false }]) {
    expect((await request.put(path, { headers, data })).status()).toBe(400);
  }
  expect((await request.delete(path, { headers })).status()).toBe(400);
  expect((await request.get(settings, { headers })).status()).toBe(200);
});

test("编辑供应商时同源路径仍可复用，换来源、协议或快捷填充必须重新填写 Key", async ({ page }) => {
  await asAdmin(page);
  const sent: string[] = [];
  await page.route(/\/api\/admin\/(providers|provider-probe)$/, (r) => {
    sent.push(r.request().url());
    return r.fulfill({ status: 400, json: { error: "不应提交" } });
  });
  await page.goto("/admin.html#presets/providers");
  await page.getByRole("button", { name: "编辑供应商 本地测试", exact: true }).click();
  const base = page.locator("#vendor-baseurl");
  const original = await base.inputValue();
  const key = page.locator("#vendor-apikey");
  await base.fill(original + "/other");
  await expect(key).toHaveAttribute("placeholder", /沿用原 Key/);
  await base.fill("http://127.0.0.1:1/v1");
  await expect(key).toHaveAttribute("placeholder", /重新填写/);
  await expect(page.locator("#vendor-hint")).not.toContainText("沿用");
  await page.locator("#btn-test-provider").click();
  await page.locator("#btn-save-provider").click();
  await expect(key).toBeFocused();
  expect(await key.evaluate((el: HTMLInputElement) => el.checkValidity())).toBe(false);
  await base.fill(original);
  await page.locator("#vendor-provider").selectOption("openai-responses");
  await expect(key).toHaveAttribute("placeholder", /重新填写/);
  await key.fill("temporary-test-only");
  await page.locator(".quickfill-disclosure summary").click();
  await page.locator("#provider-quickfill").getByText("DeepSeek").click();
  await expect(key).toHaveAttribute("placeholder", /重新填写/);
  await expect(key).toHaveValue("");
  expect(sent).toEqual([]);
});

test("关闭或按 Escape 清除密码明文及复制回调", async ({ page }) => {
  await asAdmin(page);
  await page.goto("/admin.html#users");
  await expect(page.locator("#user-table")).toContainText(adminA);
  for (const mode of ["关闭", "Escape"]) {
    await page.locator("#btn-new-user").click();
    await page.locator("#new-user-name").fill("临时用户" + mode);
    await page.locator("#btn-gen-pass").click();
    const secret = await page.locator("#new-user-pass").inputValue();
    await page.locator("#btn-add-user").click();
    const status = page.locator("#admin-status");
    await expect(status).toContainText(secret);
    const copy = await status.locator(".status-action").elementHandle();
    if (mode === "关闭") await status.locator(".status-close").click();
    else await page.keyboard.press("Escape");
    await expect(status).toBeEmpty();
    expect(await copy!.evaluate((el) => (el as HTMLElement).onclick === null)).toBe(true);
    await expect(page.locator("#new-user-pass")).toHaveValue("");
    expect(await page.locator("body").textContent()).not.toContain(secret);
  }
});

test("批量删除期间禁止关闭与重复提交，中断后区分四类结果并重新核对列表", async ({ page }) => {
  await asAdmin(page);
  const hold = barrier();
  const rows = Array.from({ length: 401 }, (_, i) => ({
    id: String(970000 + i),
    title: `清理样本 ${i}`,
    dialogueCount: 8,
    fetchedAt: "2026-01-01",
  }));
  let reads = 0,
    writes = 0;
  await page.route("**/api/admin/scripts", (r) =>
    r.fulfill({ json: ++reads === 1 ? rows : rows.slice(200) }),
  );
  await page.route("**/api/admin/scripts/delete", async (r) => {
    const { ids } = r.request().postDataJSON();
    writes++;
    if (writes === 1) {
      await hold.wait;
      return r.fulfill({
        json: { deleted: ids.slice(0, 199), failed: [{ id: ids[199], error: "单本失败" }] },
      });
    }
    return r.abort();
  });
  await page.goto("/admin.html#scripts");
  await expect(page.locator("#admin-script-count")).toContainText("401 / 401");
  await page.locator("#script-pick-all").check();
  await page.locator("#btn-script-bulk-delete").click();
  const confirm = page.locator("#btn-script-delete-confirm");
  await confirm.click();
  await expect.poll(() => writes).toBe(1);
  await page.keyboard.press("Escape");
  await page.mouse.click(2, 2);
  await expect(page.locator("#script-delete-dialog")).toBeVisible();
  await expect(confirm).toBeDisabled();
  await confirm.dispatchEvent("click");
  expect(writes).toBe(1);
  hold.release();
  await expect(page.locator("#admin-status")).toContainText(
    "已确认删除 199 本，已确认失败 1 本，已提交结果未知 200 本，尚未提交 1 本",
  );
  await expect(page.locator("#admin-script-count")).toContainText("201 / 201");
  expect([reads, writes]).toEqual([2, 2]);
});

test("TTS 非法成功响应保留草稿，重试只发改动字段，清 Key 时禁止并发保存并丢弃旧声音", async ({
  page,
}) => {
  const headers = await asAdmin(page);
  const data = await (await page.request.get(settings, { headers })).json();
  data.tts.hasKey = true;
  data.tts.apiKeyMasked = "fixture***";
  await page.route("**/api/admin/settings", (r) => r.fulfill({ json: data }));
  const hold = barrier();
  const writes: unknown[] = [];
  await page.route("**/api/admin/tts-voices", (r) =>
    r.fulfill({ json: { ok: true, voices: [{ voiceId: "old", name: "上一个声音" }] } }),
  );
  await page.route("**/api/admin/tts", async (r) => {
    const body = r.request().postDataJSON();
    writes.push(body);
    if (writes.length === 1) return r.fulfill({ body: "<html>error</html>" });
    if (body.clearApiKey) {
      await hold.wait;
      data.tts.hasKey = false;
    } else data.tts.dailyLimit = body.dailyLimit;
    return r.fulfill({ json: { ok: true } });
  });
  await page.goto("/admin.html#presets/tts");
  const save = page.locator("#btn-save-tts");
  await expect(page.locator("#btn-tts-pick-voice")).toBeEnabled();
  await page.locator("#tts-daily").fill("99");
  await save.click();
  await expect(page.locator("#admin-status")).toContainText("JSON");
  await expect(page.locator("#tts-save-state")).toContainText("未保存");
  await save.click();
  await expect(page.locator("#tts-save-state")).toContainText("已保存");
  await expect(save).toBeEnabled();
  await page.locator("#tts-apikey").fill("never-send-this");
  await page.locator("#btn-tts-voices").click();
  await expect(page.locator("#btn-tts-pick-voice")).toBeEnabled();
  await page.locator("#btn-tts-clear-key").click();
  await page.locator(".pia-modal [data-go]").click();
  await expect(save).toBeDisabled();
  hold.release();
  await expect(page.locator("#tts-apikey")).toHaveValue("");
  await expect(page.locator("#btn-tts-pick-voice")).toBeDisabled();
  await expect(save).toBeEnabled();
  expect(writes).toEqual([{ dailyLimit: 99 }, { dailyLimit: 99 }, { clearApiKey: true }]);
});

test("默认模型顺序保存，失败回读权威值且保留另一张卡片未保存的模型", async ({ page }) => {
  const headers = await asAdmin(page);
  const data = await (await page.request.get(settings, { headers })).json();
  await page.route("**/api/admin/settings", (r) => r.fulfill({ json: data }));
  const first = barrier();
  const writes: string[] = [];
  await page.route("**/api/admin/default-preset", async (r) => {
    writes.push(r.request().postDataJSON().id);
    if (writes.length === 1) {
      await first.wait;
      data.defaultPreset = "stream";
      return r.fulfill({ json: { ok: true } });
    }
    return r.fulfill({ status: 500, json: { error: "模拟失败" } });
  });
  await page.goto("/admin.html#presets/providers");
  await page.getByRole("button", { name: "为 本地标注测试 添加模型" }).click();
  const field = page.getByLabel("本地标注测试的模型 ID", { exact: true });
  await field.fill("pending-model");
  await page.locator("#ai-view-assignments").click();
  const select = page.locator("#default-preset");
  await select.selectOption("stream");
  await expect.poll(() => writes.length).toBe(1);
  await select.selectOption("ann-stream");
  expect(writes).toEqual(["stream"]);
  first.release();
  await expect(page.locator("#admin-status")).toContainText("模拟失败");
  await expect(select).toHaveValue("stream");
  expect(writes).toEqual(["stream", "ann-stream"]);
  await page.locator("#ai-view-providers").click();
  await expect(field).toHaveValue("pending-model");
});

async function project(page: Page, id: string) {
  const headers = await asAdmin(page, "制作台管理员");
  const content = ["开场台词。", "第二句台词。", "收场台词。"]
    .map((text) => `<p type="conversation" label="夏">夏：${text}</p>`)
    .join("");
  expect(
    (
      await page.request.post("/api/scripts/from-browser", {
        headers,
        data: { url: id, detail: { id, name: "收官测试本" + id, content } },
      })
    ).ok(),
  ).toBe(true);
  expect(
    (
      await page.request.post(studio, {
        headers,
        data: { scriptId: id, source: "annotation", roles: { 夏: { voiceId: "voc_historical" } } },
      })
    ).ok(),
  ).toBe(true);
  const path = `${studio}/${id}`;
  const read = async () => (await page.request.get(path, { headers })).json();
  const view = await read();
  expect(view.lines).toHaveLength(3);
  const canvas = view.project.canvas;
  canvas.viewport = { x: 20, y: 20, zoom: 0.8 };
  canvas.scenes[view.scenes[0].id] = { x: 260, y: 50 };
  Object.assign(canvas.nodes[0], { x: 690, y: 60 });
  expect(
    (
      await page.request.put(path + "/canvas", {
        headers,
        data: { canvas, baseRevision: view.project.canvasRev },
      })
    ).ok(),
  ).toBe(true);
  const open = async () => {
    await page.goto(`/studio.html?id=${id}`);
    await expect(page.locator(".line-main")).toHaveCount(3);
  };
  return { path, read, open, headers };
}

test("Studio 历史声音保留原 ID，角色及画布真实 409 保留本地编辑，视口单独最小提交", async ({
  page,
  request,
}) => {
  const { path, read, open } = await project(page, "965001");
  const headers = await login(request, adminB);
  await open();
  const viewport = page.waitForRequest((r) => r.url().endsWith(path + "/canvas"));
  await page.locator("#tb-zoom-in").click();
  const payload = (await viewport).postDataJSON();
  expect(payload.viewportOnly).toBe(true);
  expect(Object.keys(payload.canvas)).toEqual(["viewport"]);
  expect(payload.canvas.viewport.zoom).toBeGreaterThan(0.8);
  await page.locator("#tb-roles").click();
  const voice = page.locator('#roles-form [data-k="voiceId"]');
  await expect(voice).toHaveValue("voc_historical");
  await expect(voice.locator("option:checked")).toContainText("当前使用");
  await voice.selectOption("");
  expect(
    (await request.patch(path, { headers, data: { baseRevision: 0, source: "director" } })).ok(),
  ).toBe(true);
  await page.locator("#roles-save").click();
  await expect(page.locator("#roles-error")).toContainText("版本冲突");
  await expect(voice).toHaveValue("");
  await page.locator("#roles-dialog .dialog-foot [data-close]").click();
  await page.locator("#tb-roles").click();
  await expect(voice).toHaveValue("");
  await page.locator("#roles-refresh").click();
  await page.locator(".pia-modal [data-go]").click();
  await expect(voice).toHaveValue("voc_historical");
  await page.locator("#roles-dialog .dialog-foot [data-close]").click();
  const { project: stored } = await read();
  stored.canvas.nodes[0].x += 1;
  expect(
    (
      await request.put(path + "/canvas", {
        headers,
        data: { canvas: stored.canvas, baseRevision: stored.canvasRev },
      })
    ).ok(),
  ).toBe(true);
  await page.locator(".line-main").first().click();
  const text = page.locator('[data-field="text"]');
  await text.fill("未提交的台词");
  await page.locator('[data-act="line-new-style"]').click();
  await expect(page.locator("#notice")).toContainText("画布版本冲突");
  await expect(page.locator(".node.style")).toHaveCount(1);
  await expect(text).toHaveValue("未提交的台词");
  await page.locator("[data-refresh-canvas]").click();
  await page.locator(".pia-modal [data-go]").click();
  await expect(page.locator(".node.style")).toHaveCount(0);
  await expect(text).toHaveValue("未提交的台词");
});

test("Studio 批量清除仅移除已确认且版本未变化的草稿，锁定取消和单句还原失败保留输入", async ({
  page,
}) => {
  const { path, open } = await project(page, "965002");
  const hold = barrier();
  let edits = 0;
  await page.route("**" + path + "/lines", async (r) => {
    if (++edits === 1) {
      const response = await r.fetch();
      await hold.wait;
      return r.fulfill({ response });
    }
    return r.fulfill({ status: 200, body: "bad json" });
  });
  await open();
  const lines = page.locator(".line-main");
  const text = page.locator('[data-field="text"]');
  await lines.first().click();
  await lines.nth(1).click({ modifiers: ["Shift"] });
  await text.fill("原草稿");
  await page.locator('[data-act="clear-selected"]').click();
  await page.locator(".pia-modal [data-go]").click();
  await expect.poll(() => edits).toBe(1);
  await text.fill("提交后又输入的新草稿");
  hold.release();
  await expect(page.locator('[data-act="save-line"]')).toBeEnabled();
  await lines.first().click();
  await lines.nth(1).click({ modifiers: ["Shift"] });
  await expect(text).toHaveValue("提交后又输入的新草稿");
  await expect(page.locator(".insp-dirty")).toBeVisible();
  await page.locator('[data-act="lock-selected"]').click();
  await expect(page.locator(".pia-modal")).toContainText("未保存");
  await page.locator(".pia-modal [data-cancel]").click();
  expect(edits).toBe(1);
  await page.locator('[data-act="reset-line"]').click();
  await page.locator(".pia-modal [data-go]").click();
  await expect(page.locator("#toast")).toContainText("JSON");
  await expect(text).toHaveValue("提交后又输入的新草稿");
  await expect(page.locator(".insp-dirty")).toBeVisible();
});

test("Studio 增量只更新变动行，完成后完整刷新失败自动重试并同步末句", async ({ page }) => {
  const { path, read, open } = await project(page, "965003");
  const view = await read();
  const job = {
    runId: "fixture",
    state: "running",
    running: true,
    total: 3,
    done: 0,
    reused: 0,
    synthesized: 0,
    failed: 0,
  };
  const since: number[] = [];
  let reads = 0;
  await page.route("**" + path, async (r) => {
    reads++;
    if (reads === 2) return r.fulfill({ status: 503, json: { error: "稍后重试" } });
    if (reads === 1) return r.fulfill({ json: { ...view, job, changeSeq: 12 } });
    view.lines[2].overrides.text = "权威末句";
    return r.fulfill({
      json: { ...view, job: { ...job, running: false, state: "done", done: 3 }, changeSeq: 14 },
    });
  });
  await page.route("**" + path + "/job?*", (r) => {
    const params = new URL(r.request().url()).searchParams;
    since.push(Number(params.get("since")));
    const next = { ...view.lines[0], overrides: { text: "首句已更新" } };
    return r.fulfill({
      json: {
        job:
          since.length === 1
            ? { ...job, done: 1 }
            : { ...job, running: false, state: "done", done: 3 },
        changeSeq: 12 + since.length,
        changedPids: [next.pid],
        inflight: [],
        lines: [next],
        stats: view.project.stats,
        direction: view.direction,
        rolesRev: view.project.rolesRev,
        canvasRev: view.project.canvasRev,
      },
    });
  });
  await open();
  await page.locator(".line-main").nth(1).click();
  const input = page.locator('[data-field="text"]');
  await input.fill("轮询中编辑");
  await expect(page.locator(".line .text").first()).toHaveText("首句已更新", { timeout: 7000 });
  expect(reads).toBe(1);
  await expect(page.locator(".line .text").last()).toHaveText("权威末句", { timeout: 7000 });
  await expect(page.locator("#tb-progress")).toContainText("已完成");
  expect([reads, since]).toEqual([3, [12, 13]]);
  await expect(input).toHaveValue("轮询中编辑");
});

test("Studio 批量合成须等待在途保存并确认其他句草稿，复用与冲突提示准确", async ({ page }) => {
  const { path, open, read } = await project(page, "965004");
  const hold = barrier();
  let saves = 0,
    syntheses = 0;
  await page.route("**" + path, async (r) => {
    const view = await read();
    view.tts.enabled = true;
    return r.fulfill({ json: view });
  });
  await page.route("**" + path + "/lines", async (r) => {
    if (++saves === 1) await hold.wait;
    return r.continue();
  });
  await page.route("**" + path + "/synthesize", async (r) => {
    if (++syntheses === 2)
      return r.fulfill({
        status: 409,
        json: { code: "studio_job_conflict", error: "另一范围正在运行" },
      });
    return r.fulfill({
      json: {
        started: false,
        reused: true,
        job: { state: "running", running: true, total: 3, done: 0, reused: 0, synthesized: 0 },
      },
    });
  });
  await open();
  const lines = page.locator(".line-main");
  const input = page.locator('[data-field="text"]');
  await lines.first().click();
  await input.fill("第一句修改");
  await lines.nth(1).click();
  await input.fill("第二句修改");
  await page.locator('[data-act="save-line"]').click();
  await expect.poll(() => saves).toBe(1);
  await page.locator("#tb-synth").click();
  await expect(page.locator("#tb-synth")).toBeDisabled();
  expect(syntheses).toBe(0);
  hold.release();
  await page.getByRole("button", { name: "先保存再合成" }).click();
  await expect(page.locator("#toast")).toContainText("复用现有任务");
  const result = await read();
  expect(result.lines[0].overrides.text).toBe("第一句修改");
  expect(result.lines[1].overrides.text).toBe("第二句修改");
  await page.locator("#tb-synth").click();
  await expect(page.locator("#toast")).toContainText("合成任务冲突");
  await expect(page.locator("#tb-synth")).toBeEnabled();
  expect([saves, syntheses]).toEqual([2, 2]);
});

test("Studio 旧音频与缺失分开统计，切换版本取消在途下载，单播和连播解码失败可重试", async ({
  page,
}) => {
  const { path, read, open } = await project(page, "965005");
  const view = await read();
  for (const [i, status] of ["failed", "stale"].entries()) {
    const id = String(i + 1).padStart(16, "0");
    Object.assign(view.lines[i], {
      status,
      selected: id,
      takes: [{ id, current: false, frames: 40, origin: "cache" }],
    });
  }
  await page.route("**" + path, (r) => r.fulfill({ json: view }));
  const hold = barrier();
  let downloads = 0;
  await page.route("**" + path + "/takes/*", async (r) => {
    if (++downloads === 1) await hold.wait;
    return r.fulfill({ contentType: "audio/mpeg", body: "invalid mp3" });
  });
  await open();
  await page.locator("#tb-export").click();
  const summary = page.locator("#export-summary");
  for (const text of ["使用旧版本音频 2 句", "合成失败但有旧音频 1 句", "缺失音频 1 句"])
    await expect(summary).toContainText(text);
  await page.keyboard.press("Escape");
  const play = page.locator(".line .play");
  const aborted = page.waitForEvent("requestfailed", (r) => r.url().includes("/takes/"));
  await play.first().click();
  await expect.poll(() => downloads).toBe(1);
  await play.nth(1).click();
  await aborted;
  hold.release();
  await expect(page.locator("#toast")).toContainText("音频解码或播放失败，请重试");
  await expect(page.locator(".line.playing")).toHaveCount(0);
  await page.locator("#tb-play").click();
  await expect.poll(() => downloads).toBe(3);
  await expect(page.locator("#tb-play")).toHaveText("从这句起连播");
  await expect(page.locator("#toast")).toContainText("音频解码或播放失败");
});

test("标签弹窗加载失败可见，审核成功后刷新失败不会误报审核失败", async ({ page }) => {
  await asAdmin(page);
  let reads = 0;
  let accepted = false;
  const row = { id: "962001", title: "审核样本", dialogueCount: 10, fetchedAt: "2026-01-01" };
  await page.route(/\/(js\/tag-dialog\.js\?|assets\/tag-dialog-[\w-]+\.js$)/, (r) => r.abort());
  await page.route("**/api/admin/scripts", (r) =>
    ++reads === 1
      ? r.fulfill({ json: [row] })
      : r.fulfill({ status: 503, json: { error: "剧本列表不可用" } }),
  );
  await page.route("**/api/admin/tag-suggestions", (r) =>
    r.fulfill({
      json: {
        items: accepted
          ? []
          : [
              {
                title: row.title,
                scriptId: row.id,
                sugId: "s1",
                userName: "建议人",
                updatedAt: row.fetchedAt,
              },
            ],
      },
    }),
  );
  await page.route("**/api/admin/tag-suggestions/*/*/accept", (r) => {
    accepted = true;
    return r.fulfill({ json: { ok: true } });
  });
  await page.goto("/admin.html#scripts");
  await page.getByRole("button", { name: "编辑《审核样本》的标签" }).click();
  await expect(page.locator("#admin-status")).toContainText("操作失败");
  await page.getByRole("button", { name: "采纳《审核样本》的标签建议" }).click();
  await expect(page.locator("#admin-status")).toContainText("审核已完成，但列表刷新失败");
  expect(accepted).toBe(true);
  expect(reads).toBe(2);
});

test("Studio 3001 句长场次在提交前拦截超限连线和范围合成，切换选择不改动无关卡片", async ({
  page,
}) => {
  const { path, read } = await project(page, "965006");
  const view = await read();
  view.tts.enabled = true;
  const line = view.lines[0];
  view.lines = Array.from({ length: 3001 }, (_, i) => ({ ...line, index: i, pid: "p" + i }));
  view.scenes[0].lines = view.lines.map((item: { pid: string }) => item.pid);
  const writes: string[] = [];
  await page.route("**" + path, (r) => r.fulfill({ json: view }));
  await page.route("**" + path + "/*", (r) => {
    writes.push(r.request().url());
    return r.fulfill({ status: 400, json: { error: "不应提交" } });
  });
  await page.goto("/studio.html?id=965006");
  const lines = page.locator(".line-main");
  await expect(lines).toHaveCount(3001);
  const unrelatedChanges = await page.evaluate(() => {
    const observer = new MutationObserver(() => {});
    observer.observe(document.querySelector('.line[data-pid="p100"]')!, {
      attributes: true,
      subtree: true,
      childList: true,
    });
    const controls = document.querySelectorAll<HTMLButtonElement>(".line-main");
    controls[0]!.click();
    controls[1]!.click();
    const changes = observer.takeRecords().length;
    observer.disconnect();
    return changes;
  });
  expect(unrelatedChanges).toBe(0);
  await lines.first().click();
  await lines.last().dispatchEvent("click", { shiftKey: true });
  await expect(page.locator("#selbar")).toContainText("已选 3001 句");
  await page.locator('[data-act="new-style"]').click();
  await expect(page.locator("#toast")).toContainText("最多 3000 条连线");
  await expect(page.locator(".node.style")).toHaveCount(0);
  await page.locator('[data-act="synth-selected"]').click();
  await expect(page.locator("#toast")).toContainText("1 至 3000 句");
  await page.locator('[data-act="synth-scene"]').click();
  await expect(page.locator("#toast")).toContainText("1 至 3000 句");
  expect(writes).toEqual([]);
});

test("多块标注模拟只返回本次任务行号，忽略全文、首组复放和补充建议", async ({ request }) => {
  const headers = await login(request, adminB);
  const config = await (await request.get(settings, { headers })).json();
  const base = new URL(config.providers.find((p: { id: string }) => p.id === "local-ann").baseUrl);
  expect(base.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  const context = "<script_text>\n#0 夏：第一句\n#1 夏：第二句\n#2 夏：第三句\n</script_text>\n\n";
  const header = "请只为下列 1 行台词生成标注(index 必须与下方编号完全一致):\n";
  const second = header + "#1 夏:第二句\n\n【玩家补充的改进方向】\n#9 非任务行";
  for (const messages of [
    [{ role: "user", content: context + second }],
    [
      { role: "user", content: context + header + "#0 夏:第一句" },
      { role: "assistant", content: "已完成首组" },
      { role: "user", content: second },
    ],
  ]) {
    const response = await request.post(base.origin + "/v1/chat/completions", {
      data: { messages },
    });
    expect(response.ok()).toBe(true);
    const indices = Array.from((await response.text()).matchAll(/旧演#(\d+)/g), (match) =>
      Number(match[1]),
    );
    expect(indices).toEqual([1]);
  }
});

test("Studio 草稿未保存时双击重生成，延迟 PATCH 期间不并发触发多次合成", async ({ page }) => {
  const { path, read } = await project(page, "965007");
  const view = await read();
  view.tts.enabled = true;
  const pid = view.lines[0].pid as string;
  let releasePatch!: () => void;
  const patchGate = new Promise<void>((resolve) => {
    releasePatch = resolve;
  });
  let patchCount = 0;
  let takesCount = 0;
  await page.route("**" + path, (r) => r.fulfill({ json: view }));
  await page.route("**" + path + "/lines", async (r) => {
    if (r.request().method() === "PATCH") {
      patchCount += 1;
      await patchGate;
      view.lines[0].overrides.text = "改过的台词";
      return r.fulfill({ json: { lines: [view.lines[0]], skipped: [] } });
    }
    return r.continue();
  });
  await page.route(`**${path}/lines/${pid}/takes`, (r) => {
    takesCount += 1;
    return r.fulfill({ json: { added: [{ id: "tk-1", current: true }] } });
  });

  await page.goto("/studio.html?id=965007");
  await page.locator(`.line[data-pid="${pid}"] .line-main`).click();
  const textInput = page.locator('#inspector [data-field="text"]');
  await textInput.fill("改过的台词");
  const regenBtn = page.locator('#inspector [data-act="regen"]').first();
  await regenBtn.evaluate((btn: HTMLButtonElement) => {
    btn.click();
    btn.click();
  });
  await expect.poll(() => patchCount).toBe(1);
  // S.busy 在 saveLine 发出前已锁定该句，面板立即进入合成中状态并隐藏/禁用重生成按钮
  await expect(page.locator('#inspector [data-act="regen"]')).toHaveCount(0);
  releasePatch();
  await expect.poll(() => takesCount).toBe(1);
  await page.waitForTimeout(150);
  expect(patchCount).toBe(1);
  expect(takesCount).toBe(1);
});
