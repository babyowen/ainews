// npm run build && node test/browser-auto-report-edition.cjs [dist-directory]
// All network requests are fulfilled from fixtures or the local Vite build.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');

const dist = path.resolve(process.argv[2] || 'dist');
const keyword = '公积金';
const config = { ...require('../config/auto-report-config.json'), revision: 'fixture' };

async function check(browser, mode) {
  const page = await browser.newPage();
  const admin = !['zh', 'yzgjj'].includes(mode);
  const user = { username: admin ? 'admin' : mode, keywords: [keyword], role: admin ? 'admin' : 'restricted', routes: ['/auto-report'] };
  let failure = mode === 'users' || mode === 'config';
  const saves = [];
  await page.addInitScript(() => sessionStorage.setItem('keydigest_auth_token', 'fixture'));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url()).pathname;
    if (url === '/auto-report') return route.fulfill({ path: path.join(dist, 'index.html') });
    if (url.startsWith('/assets/')) return route.fulfill({ path: path.join(dist, url) });
    if (url === '/api/auth/me') return route.fulfill({ json: { user } });
    if (url === '/api/config/auto-report') {
      if (route.request().method() === 'POST') {
        const saved = route.request().postDataJSON();
        saves.push(saved);
        if (mode === 'stale') return route.fulfill({ status: 409, json: { error: '配置已变更' } });
        return route.fulfill({ json: { config: saved, success: true } });
      }
      if (failure && mode === 'config') return route.fulfill({ status: 500, json: { error: '配置读取失败' } });
      return route.fulfill({ json: config });
    }
    if (url === '/api/admin/users') {
      if (failure && mode === 'users') return route.fulfill({ status: 500, json: {} });
      return route.fulfill({ json: { users: [
        { username: 'zh', userId: 'owner', keywords: [keyword], role: 'restricted' },
        { username: 'empty', keywords: [], role: 'restricted' },
        { username: 'unrelated', keywords: ['养老'], role: 'restricted' },
      ] } });
    }
    if (url === '/api/auto-report/history') {
      const standard = { id: 1, keyword, edition_username: null, status: 'success', pdf_status: 'success' };
      const special = { ...standard, id: 2, edition_username: 'zh' };
      return route.fulfill({ json: { data: mode === 'yzgjj' ? [standard] : [special, standard] } });
    }
    return route.fulfill({ json: [] });
  });
  try {
    await page.goto('http://fixture.invalid/auto-report');
    const labels = page.locator('.arc-history-keyword');
    await labels.first().waitFor();
    const expected = [keyword + '标准版'];
    if (mode !== 'yzgjj') expected.unshift(keyword + (admin ? 'zh 专属版' : '专属版'));
    assert.deepEqual(await labels.allTextContents(), expected);
    assert.equal(await page.locator('.arc-editions-section').count(), Number(admin));
    if (!admin) return;
    const save = page.getByRole('button', { name: '保存配置' });
    const select = page.getByLabel('专属版用户');
    if (failure) {
      const retry = page.getByText('重新加载配置');
      await retry.waitFor();
      assert.ok(await save.isDisabled());
      assert.ok(await select.isDisabled());
      assert.equal(saves.length, 0);
      failure = false;
      await retry.click();
    }
    await page.waitForSelector('.arc-config-fields:not([disabled])');
    const add = page.getByRole('button', { name: '添加专属版' });
    for (const name of ['empty', 'unrelated']) {
      await select.selectOption(name);
      assert.ok(await add.isDisabled());
      assert.equal(await page.getByLabel('专属版关键词').inputValue(), '');
    }
    await select.selectOption('zh');
    await add.click();
    await save.click();
    if (mode === 'stale') {
      await page.getByText('配置已变更').waitFor();
      assert.ok(await save.isDisabled());
      assert.ok(await page.getByText('重新加载配置').isVisible());
      return;
    }
    await page.getByText('自动周报配置已保存').waitFor();
    assert.equal(saves[0].editions[0].userId, 'owner');
    assert.equal(saves[0].editions[0].keyword, keyword);
    assert.deepEqual(saves[0].keywords, config.keywords);
    await page.locator('.arc-editions-table .arc-enable-switch > span').click();
    await page.getByLabel('启用zh的公积金专属版').waitFor();
    await save.click();
    await page.waitForSelector('.arc-config-fields:not([disabled])');
    assert.equal(saves[1].editions[0].enabled, false);
    await page.getByRole('button', { name: '删除' }).click();
    await save.click();
    await page.waitForSelector('.arc-config-fields:not([disabled])');
    assert.deepEqual(saves[2].editions, []);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const mode of ['admin', 'config', 'users', 'stale', 'zh', 'yzgjj']) {
      await check(browser, mode);
      console.log('passed', mode);
    }
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
