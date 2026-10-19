import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const names = ['林夏', '周野', '顾言', '苏棠', '陈默', '许宁', '沈川', '旁白', '叶青', '陆遥'];
const paragraphs = names.map((role, i) => ({ id: `line-${i}`, index: i, type: 'dialogue', role, text: '雨已经停了。我们终于可以把那封迟来的信，一起读完。' }));
const doc = {
  id: 'visual', title: '雨停之前', description: '多角色与标注的阅读回归', source: 'upload',
  roles: names.map((name, colorIndex) => ({ name, colorIndex, lineCount: 1 })), paragraphs,
};
async function openReader(page) {
  await page.addInitScript(() => localStorage.setItem('pia.token', JSON.stringify('visual-test')));
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    let body;
    if (path === '/api/me') body = { name: '预览', used: 0, limit: 10, bookmarkletImportEnabled: true, bookmarklet: { status: 'none', expiresAt: null } };
    else if (path === '/api/scripts') body = [{ id: doc.id, title: doc.title, source: doc.source, dialogueCount: paragraphs.length, hasAnnotations: true }];
    else if (path === '/api/scripts/visual') body = doc;
    else if (path === '/api/annotations/visual') body = { complete: true, items: Object.fromEntries(paragraphs.map(p => [p.id, { performance: '轻声，慢慢说完。', scene: '雨夜的书店。', subtext: '我想留下。' }])) };
    else if (path === '/api/analysis/visual') body = { overview: '重逢的旧友终于读完一封信。', characters: [{name: '林夏', profile: '克制地表达期待。'}], overallScore: 82, scoreComment: '人物关系清晰。', aiProbability: 28, aiReason: '语感自然。' };
    else return route.fulfill({ status: 404, json: {error: 'unexpected request'} });
    return route.fulfill({ json: body });
  });
  await page.goto('/#visual');
  await expect(page.locator('#login-gate')).toBeHidden();
  await expect(page.locator('#reader-title')).toHaveText(doc.title);
  await expect(page.locator('.ann-bar')).toHaveCount(names.length);
}

test('tablet and split-window reading preserve a usable dialogue width', async ({page}) => {
  await openReader(page);
  for (const width of [769, 800, 900, 1024, 1100, 1179, 1180]) {
    await page.setViewportSize({width, height: 900});
    await expect.poll(() => page.locator('.dialogue .text').first().evaluate(el => el.getBoundingClientRect().width)).toBeGreaterThan(240);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
  }
  // 顶栏吸顶:读到深处也随手可点
  await page.setViewportSize({width: 1024, height: 600});
  await page.evaluate(() => window.scrollTo(0, 700));
  await expect.poll(() => page.locator('#reader-bar').evaluate(el => el.getBoundingClientRect().top)).toBe(0);
  await expect(page.locator('#reader-bar')).toHaveClass(/show-title/);
});

test('a short desktop window keeps the shelf reachable and focused delete visible', async ({page}) => {
  await page.setViewportSize({width: 1280, height: 500});
  await openReader(page);
  await page.locator('#btn-back').click();
  await expect(page.locator('#library')).toBeVisible();
  const link = page.locator('#script-list .grow');
  await link.focus();
  await expect(link).toBeInViewport();
  await page.keyboard.press('Tab');
  const del = page.locator('#script-list .del');
  await expect(del).toBeFocused();
  await expect(del).toHaveCSS('opacity', '1');
  await expect(del).toBeInViewport();
});

test('dense annotated scripts keep useful reading space across resolution boundaries', async ({ page }) => {
  await openReader(page);
  for (const [width, height] of [
    [1280, 720], [1366, 768], [1440, 900], [1920, 1080], [2560, 1440],
    [1024, 768], [820, 1180], [768, 1024], [769, 1024], [1100, 768], [1101, 768],
    [320, 568], [390, 844], [844, 390], [640, 400],
  ]) {
    await test.step(width + '×' + height, async () => {
      await page.setViewportSize({ width, height });
      // 宽屏(≥1180)分析是右侧栏；更窄时是屏外抽屉(translateX + visibility:hidden),未打开时不可见。
      const panel = page.locator('#analysis-panel');
      if (width >= 1180) {
        await expect(panel).toBeInViewport();
      } else {
        await expect(panel).not.toBeInViewport();
        await expect(panel).toBeHidden();
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
      const firstLine = await page.locator('.dialogue').first().boundingBox();
      // Even short landscape and zoomed windows expose the beginning of the script.
      expect(firstLine.y + firstLine.height).toBeLessThan(height);
      if (width >= 1280) {
        await expect(page.locator('.ann-bar').nth(2)).toBeInViewport({ ratio: 1 });
      }
      if (width <= 640) {
        const roles = page.locator('#role-chips');
        expect((await roles.boundingBox()).height).toBeLessThanOrEqual(50);
      }
    });
  }
});

test('Escape closes a toolbar panel even before the next animation frame', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  await openReader(page);
  await page.evaluate(() => {
    document.querySelector('#btn-display').click();
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await expect(page.locator('#display-panel')).toBeHidden();
  await expect(page.locator('#btn-display')).toBeFocused();
});

test.describe('touch reading density', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('many roles stay in one scrollable row and the controls keep touch targets', async ({ page }) => {
    await openReader(page);
    await expect(page.locator('.dialogue .text').first()).toBeInViewport({ ratio: 1 });
    const chips = page.locator('.role-chip');
    expect((await page.locator('#role-chips').boundingBox()).height).toBeLessThanOrEqual(54);
    await chips.last().focus();
    await expect(chips.last()).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Space');
    await expect(chips.last()).toHaveAttribute('aria-pressed', 'true');
    const tall = async (controls) => {
      // 移动端 transform 可把 44 CSS px 报成 43.999992，容忍浮点误差而非实际缩小触控区域。
      for (const control of controls) expect((await control.boundingBox()).height).toBeGreaterThanOrEqual(43.99);
    };
    await tall([chips.last(), page.locator('#btn-back'), page.locator('#btn-analysis'), page.locator('#btn-display'), page.locator('#btn-more')]);
    await page.locator('#btn-display').click();
    await tall([page.locator('#font-inc'), page.locator('#font-bold'), page.locator('.type-toggles label').first(), page.locator('.switch-row'), page.locator('#display-panel .seg button').first()]);
    await page.locator('#btn-more').click();
    await tall([page.locator('#btn-print'), page.locator('#btn-reannotate')]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
    await page.setViewportSize({ width: 844, height: 390 });
    await page.locator('#btn-print').click();
    await expect(page.getByRole('button', { name: /^下载 PDF/ })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: /^系统打印/ })).toBeInViewport({ ratio: 1 });
  });

  test('the shelf keeps touch targets and the search box does not zoom on focus', async ({ page }) => {
    await openReader(page);
    await page.locator('#btn-back').click();
    for (const control of [page.locator('#account-btn'), page.locator('#btn-upload'), page.locator('#script-list .del')]) {
      expect((await control.boundingBox()).height).toBeGreaterThanOrEqual(44);
    }
    // 「添加」看起来是 36px 的小胶囊，靠透明伪元素把点按区扩到 44px 以上
    expect(await page.locator('#btn-fetch').evaluate((e) => {
      const r = e.getBoundingClientRect();
      const x = r.left + r.width / 2;
      return r.height + 9 >= 44 && document.elementFromPoint(x, r.top - 4.5) === e && document.elementFromPoint(x, r.bottom + 4.5) === e;
    })).toBe(true);
    // iOS 输入框字号小于 16px 时会在聚焦时放大整页
    await expect(page.locator('#script-url')).toHaveCSS('font-size', '16px');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
  });
});

for (const colorScheme of ['light', 'dark']) {
  test('reader, shelf, menus, and export retain text contrast in ' + colorScheme + ' mode', async ({page}) => {
    await page.emulateMedia({colorScheme});
    await openReader(page);
    await page.evaluate(() => document.fonts.ready);
    const check = async () => {
      const result = await new AxeBuilder({page}).withRules(['color-contrast']).analyze();
      expect(result.violations.map(v => v.nodes.map(n => ({target: n.target, message: n.failureSummary}))).flat()).toEqual([]);
    };
    await check();
    await page.locator('.role-chip').first().click();
    await check();
    await page.locator('#btn-display').click();
    await check();
    await page.locator('#btn-more').click();
    await check();
    await page.locator('#btn-print').click();
    await check();
    await page.keyboard.press('Escape');
    await page.locator('#btn-back').click();
    await page.locator('#script-url').fill('雨');
    await check();
    await page.locator('#account-btn').click();
    await check();
  });
}

test.describe('phone toolbar', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('back, analysis, display and more stay on one row without overflowing', async ({ page }) => {
    await openReader(page);
    for (const width of [320, 375, 390]) {
      await page.setViewportSize({ width, height: 700 });
      // 标注已完成时主按钮本就隐藏(「重新标注」收在更多里),只比较可见的
      const mids = await page.evaluate(() => ['#btn-back', '#btn-annotate', '#btn-analysis', '#btn-display', '#btn-more']
        .map((selector) => document.querySelector(selector))
        .filter((el) => el.getClientRects().length > 0)
        .map((el) => { const r = el.getBoundingClientRect(); return Math.round(r.top + r.height / 2); }));
      expect(mids.length).toBe(4);
      expect(new Set(mids).size, '顶栏在 ' + width + 'px 宽时换行了: ' + mids).toBe(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
      // 手机上演/景/心收进「Aa」,不挤顶栏
      await expect(page.locator('.bar-toggles')).toBeHidden();
    }
    await page.locator('#btn-display').click();
    await expect(page.locator('#toggle-scene')).toBeVisible();
    await page.locator('#display-panel .type-toggles label').nth(1).click();
    await expect(page.locator('body')).toHaveClass(/hide-scene/);
    await expect(page.locator('.ann-scene').first()).toBeHidden();
  });
});

test('wide screens show labelled toolbar buttons, quick annotation toggles and the analysis column', async ({ page }) => {
  await openReader(page);
  for (const width of [1440, 1180]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.locator('#btn-back')).toContainText('书架');
    await expect(page.locator('#btn-analysis')).toContainText('分析');
    await expect(page.locator('.bar-toggles')).toBeVisible();
    await expect(page.locator('#analysis-panel')).toBeVisible();
  }
  // 快捷开关与「Aa」面板里的同一开关保持同步
  await page.locator('.bar-toggles label').first().click();
  await expect(page.locator('body')).toHaveClass(/hide-performance/);
  await page.locator('#btn-display').click();
  await expect(page.locator('#toggle-performance')).not.toBeChecked();
  await page.locator('#display-panel .type-toggles label').first().click();
  await expect(page.locator('.bar-toggles input').first()).toBeChecked();
  await expect(page.locator('body')).not.toHaveClass(/hide-performance/);
});
