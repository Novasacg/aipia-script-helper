import { expect, test } from "@playwright/test";

import { analysisFixture } from "./analysis-model.ts";

test("剧情分析先显示正文，切换标签可追上进度，并发订阅和取消正确结算", async ({
  page,
  request,
  context,
}) => {
  const { token } = await (
    await request.post("/api/login", {
      data: { username: "测试读者", password: "reader-test-only" },
    })
  ).json();
  const headers = { authorization: `Bearer ${token}` };
  const quota = async () =>
    (await (await request.get("/api/me", { headers })).json()).quotas.analyze.used;
  const before = await quota();
  const id = "915001";
  const content = Array.from({ length: 180 }, (_, i) => {
    const { name } = analysisFixture.characters[i % analysisFixture.characters.length];
    return `<p type="conversation" label="${name}">${name}：第${i + 1}句，我们一起找台本。</p>`;
  }).join("");
  expect(
    (
      await request.post("/api/scripts/from-browser", {
        headers,
        data: { url: id, detail: { id, name: "雨夜电台", content } },
      })
    ).ok(),
  ).toBe(true);
  await context.addInitScript(
    (value) => localStorage.setItem("pia.token", JSON.stringify(value)),
    token,
  );
  await page.goto(`/#${id}`);
  const body = page.locator("#analysis-body");
  await body.getByRole("button", { name: "生成分析" }).click();
  const overview = body.locator(".analysis-section p").first();
  await expect(overview).toContainText("雨夜");
  const partial = await overview.textContent();
  expect(partial!.length).toBeLessThan(analysisFixture.overview.length);
  expect(await (await request.get(`/api/analysis/${id}`, { headers })).json()).toBeNull();

  await page.locator("#tab-review").click();
  const hiddenText = await overview.textContent();
  const peer = await context.newPage();
  await peer.goto(`/#${id}`);
  const peerBody = peer.locator("#analysis-body");
  await peerBody.getByRole("button", { name: "生成分析" }).click();
  await expect(peerBody.locator(".char-card").first()).toContainText("听见");
  expect(await overview.textContent()).toBe(hiddenText);
  await page.locator("#tab-analysis").click();
  await expect(body.locator(".char-card").first()).toContainText("听见");
  await peerBody.getByRole("button", { name: "取消" }).click();
  await peer.close();

  const regen = body.getByRole("button", { name: "重新生成分析" });
  await expect(regen).toBeVisible({ timeout: 12_000 });
  await expect(overview).toHaveText(analysisFixture.overview);
  await expect(body.locator(".char-card")).toHaveCount(6);
  await expect(body.locator(".tip-list li")).toHaveText(analysisFixture.performanceTips);
  const cached = await (
    await request.post(`/api/analysis/${id}`, {
      headers: { ...headers, accept: "text/event-stream" },
      data: {},
    })
  ).json();
  expect(cached.fromCache).toBe(true);
  expect(await quota()).toBe(before + 1);

  await regen.click();
  await page.getByRole("dialog").getByRole("button", { name: "重新生成分析" }).click();
  await expect(body.locator(".analysis-content:visible .analysis-section p").first()).toHaveText(
    /^雨夜.*$/u,
  );
  await expect(body.locator(".analysis-content:visible .char-card")).toHaveCount(0);
  await body.getByRole("button", { name: "取消" }).click();
  await expect(regen).toBeVisible();
  await expect(overview).toHaveText(analysisFixture.overview);
  await expect.poll(quota).toBe(before + 1);
});
