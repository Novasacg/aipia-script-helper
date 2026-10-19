import { expect, test } from '@playwright/test';

const names = ['林夏', '周野', '顾言', '苏棠', '陈默', '许宁', '沈川', '叶青'];
const paragraphs = Array.from({ length: 40 }, (_, i) => ({
  id: `p-${i}`, index: i, type: 'dialogue', role: names[i % names.length],
  text: i === 39 ? '最后这一句台词很长很长，要一直写到行尾，确认不会被浮动按钮挡住任何一个字。' : '雨已经停了，我们把那封信读完吧。',
}));
const doc = {
  id: 'mp2', title: '移动端回归', description: '', source: 'upload',
  roles: names.map((name, colorIndex) => ({ name, colorIndex, lineCount: 5 })), paragraphs,
};

async function mockApi(page) {
  await page.addInitScript(() => localStorage.setItem('pia.token', JSON.stringify('mp2-test')));
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body;
    if (path === '/api/me') body = { name: '预览', used: 0, limit: 10, bookmarkletImportEnabled: false };
    else if (path === '/api/scripts') body = [{ id: doc.id, title: doc.title, source: doc.source, dialogueCount: paragraphs.length, hasAnnotations: false }];
    else if (path === `/api/scripts/${doc.id}`) body = doc;
    else if (path === `/api/annotations/${doc.id}`) body = null;
    else if (path === `/api/analysis/${doc.id}`) body = null;
    else return route.fulfill({ status: 404, json: { error: 'unexpected' } });
    return route.fulfill({ json: body });
  });
}

test.describe('390px 触屏', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('选角色后滚到底，最后一行不被「我的下一句」挡住', async ({ page }) => {
    await mockApi(page);
    await page.goto(`/#${doc.id}`);
    await expect(page.locator('#reader-title')).toHaveText(doc.title);
    await page.locator('.role-chip').nth(names.indexOf('叶青')).click();
    await page.evaluate(() => scrollTo(0, 0));
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    const pill = await page.locator('#next-mine').boundingBox();
    const last = await page.evaluate(() => {
      const t = [...document.querySelectorAll('#reader .dialogue .text')].at(-1);
      const r = document.createRange(); r.selectNodeContents(t);
      const b = [...r.getClientRects()].at(-1); return { bottom: b.bottom, right: b.right };
    });
    if (pill) expect(last.bottom <= pill.y - 4 || last.right <= pill.x).toBe(true);
  });

  test('角色 chip 横滑有渐隐提示，滑到最右后消失', async ({ page }) => {
    await mockApi(page);
    await page.goto(`/#${doc.id}`);
    const chips = page.locator('#role-chips');
    await expect(chips).toHaveClass(/fade-end/);
    await chips.evaluate((el) => { el.scrollLeft = el.scrollWidth; el.dispatchEvent(new Event('scroll')); });
    await expect(chips).not.toHaveClass(/fade-end/);
    await expect(chips).toHaveClass(/fade-start/);
    const box = await chips.boundingBox();
    const lastChip = await page.locator('.role-chip').last().boundingBox();
    expect(lastChip.x + lastChip.width).toBeLessThanOrEqual(box.x + box.width + 0.5);
  });

  test('书架搜索框用短 placeholder,× 点击区 ≥44px', async ({ page }) => {
    await mockApi(page);
    await page.goto('/');
    const input = page.locator('#script-url');
    await expect(input).toHaveAttribute('placeholder', '链接、本号或书名');
    await expect(input).toHaveAttribute('aria-label', /书架搜索/);
    const del = await page.locator('#script-list .del').boundingBox();
    expect(del.width).toBeGreaterThanOrEqual(43.99);
    expect(del.height).toBeGreaterThanOrEqual(43.99);
    expect(del.x + del.width).toBeLessThanOrEqual(390 - 8);
  });
});

test('桌面:长 placeholder,chip 换行无渐隐，⋯ 菜单有分隔线', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockApi(page);
  await page.goto('/');
  await expect(page.locator('#script-url')).toHaveAttribute('placeholder', '粘贴剧本链接或本号,也可搜索书架');
  await page.locator('#script-list a, #script-list .grow').first().click();
  await expect(page.locator('#reader-title')).toHaveText(doc.title);
  await expect(page.locator('#role-chips')).not.toHaveClass(/fade-/);
  await page.locator('#btn-more').click();
  await expect(page.locator('#more-menu .menu-sep[role="separator"]')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await page.locator('#btn-print').evaluate((b) => b.click());
  await expect(page.getByRole('button', { name: /^下载 PDF/ })).toContainText('文字不可选');
  await expect(page.getByRole('button', { name: /^系统打印/ })).toContainText('文字可选');
});

test.describe('后台表格 390px 冻结首列', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('横向滚动时第一列不动', async ({ page }) => {
    await page.route('**/mp2-admin-fixture.html', (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
      <link rel="stylesheet" href="/css/app.css"><link rel="stylesheet" href="/css/admin.css">
      <body class="admin"><div class="table-wrap"><table id="user-table"><thead><tr><th>账号</th><th>额度</th><th>状态</th><th>操作</th></tr></thead>
      <tbody><tr><td>someone</td><td>1</td><td>正常</td><td>停用</td></tr></tbody></table></div></body>` }));
    await page.goto('/mp2-admin-fixture.html');
    const cell = page.locator('tbody td').first();
    const before = (await cell.boundingBox()).x;
    await page.locator('.table-wrap').evaluate((el) => { el.scrollLeft = 200; });
    expect(await page.locator('.table-wrap').evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    expect(Math.abs((await cell.boundingBox()).x - before)).toBeLessThan(1);
  });
});
