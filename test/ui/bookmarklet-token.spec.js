import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const TOKEN = 'pia-b-' + 'ab12'.repeat(12);
const LATER = '2027-01-17T00:00:00.000Z';

async function mock(page, { bookmarklet = { status: 'none', expiresAt: null } } = {}) {
  const calls = { rotate: 0, revoke: 0 };
  await page.addInitScript(() => localStorage.setItem('pia.token', JSON.stringify('bm-ui-test')));
  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === '/api/me') return route.fulfill({ json: { name: '书签测试', used: 0, limit: 10, bookmarkletImportEnabled: true, bookmarklet } });
    if (path === '/api/scripts') return route.fulfill({ json: [] });
    if (path === '/api/me/bookmarklet-token/rotate' && req.method() === 'POST') {
      calls.rotate++;
      return route.fulfill({ json: { token: TOKEN, expiresAt: LATER, bookmarklet: { status: 'active', expiresAt: LATER } } });
    }
    if (path === '/api/me/bookmarklet-token' && req.method() === 'DELETE') {
      calls.revoke++;
      return route.fulfill({ json: { ok: true, bookmarklet: { status: 'none', expiresAt: null } } });
    }
    return route.fulfill({ status: 404, json: { error: 'unexpected' } });
  });
  await page.goto('/');
  await expect(page.locator('#login-gate')).toBeHidden();
  await page.locator('#btn-bookmarklet-help').click();
  return calls;
}

test('未生成 → 生成后显示一次性链接、焦点在链接、存储里没有 token;刷新后消失', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const calls = await mock(page);
  await expect(page.locator('#bm-status')).toContainText('尚未生成');
  await expect(page.locator('#bm-result')).toBeHidden();
  await page.locator('#bm-generate').click();
  const link = page.locator('#bookmarklet');
  await expect(link).toBeFocused();
  expect(await link.getAttribute('href')).toMatch(/^javascript:/);
  expect(calls.rotate).toBe(1);
  await expect(page.locator('#bm-status')).toContainText('到期');
  await expect(page.locator('#bm-generate')).toHaveText('重新生成');
  await expect(page.locator('.bm-desktop')).toBeVisible();
  const stored = await page.evaluate(() => JSON.stringify(localStorage) + JSON.stringify(sessionStorage) + document.body.outerHTML.replace(/href="[^"]*"/g, ''));
  expect(stored).not.toContain(TOKEN);
  const results = await new AxeBuilder({ page }).include('#bookmarklet-section').analyze();
  expect(results.violations.filter((v) => ['serious', 'critical'].includes(v.impact))).toEqual([]);
  await page.reload();
  await page.locator('#btn-bookmarklet-help').click();
  await expect(page.locator('#bm-result')).toBeHidden();
});

test('有效时重新生成先确认，焦点在「取消」,Esc 不发请求并还原焦点', async ({ page }) => {
  const calls = await mock(page, { bookmarklet: { status: 'active', expiresAt: LATER } });
  await expect(page.locator('#bm-status')).toContainText('有效');
  await page.locator('#bm-generate').click();
  const dialog = page.locator('dialog[open]');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused();
  const results = await new AxeBuilder({ page }).include('dialog[open]').analyze();
  expect(results.violations.filter((v) => ['serious', 'critical'].includes(v.impact))).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('#bm-generate')).toBeFocused();
  expect(calls.rotate).toBe(0);
});

test('停用书签:确认后发 DELETE,结果区隐藏，状态回到未生成', async ({ page }) => {
  const calls = await mock(page, { bookmarklet: { status: 'active', expiresAt: LATER } });
  await page.locator('#bm-revoke').click();
  await page.locator('dialog[open]').getByRole('button', { name: '停用' }).click();
  await expect(page.locator('#bm-status')).toContainText('尚未生成');
  expect(calls.revoke).toBe(1);
  await expect(page.locator('#bm-result')).toBeHidden();
  await expect(page.locator('#bm-revoke')).toBeHidden();
});

test('复制书签代码后播报「已复制」', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await mock(page);
  await page.locator('#bm-generate').click();
  await page.locator('#bm-copy').click();
  await expect(page.locator('#bm-live')).toHaveText('已复制');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/^javascript:/);
});

test('共享口令:不显示生成按钮，提示不支持', async ({ page }) => {
  await mock(page, { bookmarklet: { status: 'unsupported', expiresAt: null } });
  await expect(page.locator('#bm-status')).toContainText('共享口令登录不支持');
  await expect(page.locator('#bm-generate')).toBeHidden();
});

test('旧书签被作废时提示「旧书签已失效，请重新生成」;过期显示已过期', async ({ page }) => {
  await mock(page, { bookmarklet: { status: 'none', expiresAt: null, legacyRevoked: true } });
  await expect(page.locator('#bm-status')).toHaveText('旧书签已失效，请重新生成');
});

test('过期状态', async ({ page }) => {
  await mock(page, { bookmarklet: { status: 'expired', expiresAt: '2026-01-01T00:00:00.000Z' } });
  await expect(page.locator('#bm-status')).toContainText('已过期');
  await expect(page.locator('#bm-generate')).toHaveText('生成书签');
});

test.describe('触屏', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('390px 显示手机步骤', async ({ page }) => {
    await mock(page);
    await page.locator('#bm-generate').click();
    await expect(page.locator('.bm-mobile')).toBeVisible();
    await expect(page.locator('.bm-desktop')).toBeHidden();
  });
});
