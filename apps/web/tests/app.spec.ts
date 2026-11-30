// 端到端测试文件用于验证备忘录式工作区在桌面与移动端的浏览和管理员编辑能力，避免核心交互链路回归。
import { expect, test } from '@playwright/test';

const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4XmP4DwQACfsD/aDGNzUAAAAASUVORK5CYII=', 'base64');

type Asset = {
  id: string;
  kind: 'snippet' | 'image' | 'file';
  title: string;
  textContent?: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  previewKind: 'text' | 'image' | 'pdf' | 'unsupported';
  width?: number;
  height?: number;
  charCount?: number;
  storageDriver: 'local' | 'minio';
  uploaderIp: string;
  createdAt: string;
};

// test.beforeEach 为每个用例注入独立的 API 路由桩状态。
test.beforeEach(async ({ page }) => {
  await installRoutes(page);
});

// 桌面端覆盖过滤图片列表后进入大图内容画布查看详情。
test('桌面端可过滤列表并查看图片内容画布', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop');
  await page.goto('/');
  await expect(page.getByRole('toolbar', { name: '顶部操作' })).toBeVisible();
  await page.getByRole('tab', { name: '图片', exact: true }).click();
  await expect(page.getByRole('region', { name: '共享列表', exact: true })).toContainText('窗边照片');
  await page.getByRole('button', { name: /窗边照片/ }).click();
  await expect(page.getByRole('region', { name: '内容画布' }).locator('img[alt="窗边照片"]')).toBeVisible();
});

// 文本文件应能在现有内容画布中阅读，并保留原文件下载入口。
test('文件筛选可预览纯文本并下载原件', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  await page.getByRole('button', { name: /交接说明/ }).click();
  const canvas = page.getByRole('region', { name: '内容画布' });
  await expect(canvas.frameLocator('iframe').locator('body')).toContainText('请核对交接记录。');
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('link', { name: '下载内容', exact: true }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe('交接说明.txt');
  expect(await download.failure()).toBeNull();
});

// 行自身响应选中按键，行内复制按钮和下载链接保留各自的键盘操作。
test('键盘可独立选中、复制和下载共享项', async ({ page }) => {
  await installClipboardMock(page);
  await page.goto('/');
  const note = page.getByRole('button', { name: /欢迎便签/ });
  const file = page.getByRole('button', { name: /交接说明/ });
  await file.focus();
  await page.keyboard.press('Space');
  await expect(file).toHaveAttribute('data-active', 'true');
  const copy = note.getByRole('button', { name: '复制', exact: true });
  for (const key of ['Enter', 'Space']) {
    await expect(page.getByRole('status')).toBeHidden();
    await copy.focus();
    await page.keyboard.press(key);
    await expect(page.getByRole('status')).toContainText('文字已复制');
    await expect(file).toHaveAttribute('data-active', 'true');
  }
  await note.focus();
  await page.keyboard.press('Enter');
  await expect(note).toHaveAttribute('data-active', 'true');
  await file.getByRole('link', { name: '下载' }).focus();
  const download = page.waitForEvent('download');
  await page.keyboard.press('Enter');
  expect((await download).suggestedFilename()).toBe('交接说明.txt');
  await expect(note).toHaveAttribute('data-active', 'true');
});

// 双列工作区的窄侧栏与单列断点均保持每个筛选标签完整。
test('共享流筛选标签单行可读且能切换', async ({ page }) => {
  await page.goto('/');
  for (const width of [1440, 1261, 1260, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const tabs = page.getByRole('tablist', { name: '资产过滤' });
    const rects = await tabs.getByRole('tab').evaluateAll(buttons => buttons.map(button => {
      const range = document.createRange();
      range.selectNodeContents(button);
      return Array.from(range.getClientRects()).filter(rect => rect.width > 0).map(rect => rect.top);
    }));
    for (const tops of rects) expect(new Set(tops).size, `标签在 ${width}px 下换行`).toBe(1);
    const bounds = await tabs.boundingBox();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await page.getByRole('tab', { name: '图片' }).click();
    await expect(page.getByRole('button', { name: /窗边照片/ })).toBeVisible();
    await page.getByRole('tab', { name: '全部' }).click();
  }
});

// 长文件名不能把共享列表、详情栏或整页撑出视口。
test('长文件名在列表和详情内换行', async ({ page }) => {
  const title = 'release-2026-' + 'asset'.repeat(34) + '.txt';
  const sample = seedAssets().find(asset => asset.id === 'seed-text')!;
  await page.route('**/api/v1/assets', route => route.fulfill(json({ items: [{ ...sample, title, originalName: title }] })));
  await page.goto('/');
  for (const width of [1440, 1261, 1260, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const row = page.getByRole('button', { name: new RegExp(title) });
    await row.click();
    await expect(page.getByLabel('共享详情').getByRole('heading', { name: title })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const header = await row.getByRole('heading').boundingBox();
    const bounds = await row.boundingBox();
    expect(header!.x + header!.width).toBeLessThanOrEqual(bounds!.x + bounds!.width);
  }
});

// 桌面端覆盖便签复制按钮与顶部提示。
test('桌面端文字资产支持复制并显示顶部提示', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop');
  await installClipboardMock(page);
  await page.goto('/');
  await expect(page.getByRole('button', { name: '复制内容' })).toBeVisible();
  await expect(page.getByRole('button', { name: '复制', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '复制内容' }).click();
  await expect(page.getByRole('status')).toContainText('文字已复制到剪贴板。');
});

// 桌面端覆盖顶部三个操作入口和快捷新建弹窗开启行为。
test('桌面端顶部操作区可打开管理与快捷新建弹窗', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop');
  await page.goto('/');
  await expect(page.getByRole('button', { name: '打开管理面板' })).toBeVisible();
  await expect(page.getByRole('button', { name: '切换到深色主题' })).toBeVisible();
  await expect(page.getByRole('button', { name: '打开快捷新建' })).toBeVisible();
  await page.getByRole('button', { name: '打开快捷新建' }).click();
  await expect(page.getByRole('dialog', { name: '快捷新建' })).toBeVisible();
  await page.getByRole('button', { name: '关闭弹窗' }).click();
  await page.getByRole('button', { name: '打开管理面板' }).click();
  await expect(page.getByRole('dialog', { name: '管理模式' })).toBeVisible();
});

// 两种弹窗都应接管键盘焦点，关闭后返回各自的工具栏按钮。
test('弹窗限制键盘焦点并在关闭后归还', async ({ page }) => {
  await page.goto('/');
  for (const [label, title] of [['打开快捷新建', '快捷新建'], ['打开管理面板', '管理模式']]) {
    const opener = page.getByRole('button', { name: label });
    await opener.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: title });
    await expect(dialog).toBeVisible();
    if (title === '管理模式') await expect(dialog.getByPlaceholder('输入管理口令')).toBeFocused();
    const first = dialog.getByRole('button', { name: '关闭弹窗' });
    await first.focus();
    await page.keyboard.press('Shift+Tab');
    expect(await dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Tab');
    await expect(first).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
  }
});

// 桌面端覆盖管理员编辑便签后的保存链路。
test('桌面端管理员可编辑便签并保存', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop');
  await page.goto('/');
  await unlockAdmin(page);
  await page.getByPlaceholder('输入共享标题').fill('修订后的便签');
  await page.getByPlaceholder('输入便签正文').fill('新的便签正文');
  await page.getByRole('button', { name: '保存更改' }).click();
  await expect(page.getByRole('button', { name: /修订后的便签/ })).toBeVisible();
  await expect(page.getByPlaceholder('输入便签正文')).toHaveValue('新的便签正文');
});

// 会话失效时保留编辑草稿，重新解锁后由用户主动保存。
test('保存被拒绝后可重新解锁并继续编辑', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));
  let attempts = 0;
  await page.route('**/api/v1/assets/seed-snippet', async route => {
    if (route.request().method() === 'PATCH' && ++attempts === 1) {
      return route.fulfill(json({ message: 'unauthorized' }, 401));
    }
    return route.fallback();
  });
  await page.goto('/');
  await unlockAdmin(page);
  await page.getByPlaceholder('输入便签正文').fill('保留这一稿');
  await page.getByRole('button', { name: '保存更改' }).click();
  await expect(page.getByRole('alert')).toContainText('重新解锁');
  await unlockAdmin(page);
  await expect(page.getByPlaceholder('输入便签正文')).toHaveValue('保留这一稿');
  expect(attempts).toBe(1);
  await page.getByRole('button', { name: '保存更改' }).click();
  await expect(page.getByRole('button', { name: '保存更改' })).toBeDisabled();
  await expect(page.getByText('共享项已更新。', { exact: true })).toBeVisible();
  expect(attempts).toBe(2);
  expect(errors).toEqual([]);
});

// 桌面端覆盖快捷新建弹窗中的便签发布链路。
test('桌面端快捷新建弹窗可创建便签', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop');
  await page.goto('/');
  await page.getByRole('button', { name: '打开快捷新建' }).click();
  const dialog = page.getByRole('dialog', { name: '快捷新建' });
  await dialog.getByPlaceholder('标题，可留空').fill('桌面端新便签');
  await dialog.getByPlaceholder('输入将要共享的文字').fill('从顶部入口直接写下一段内容');
  await dialog.getByRole('button', { name: '发布文字' }).click();
  await expect(page.getByRole('button', { name: /桌面端新便签/ })).toBeVisible();
  await expect(dialog).toBeHidden();
});

// 桌面端覆盖快捷新建弹窗中的文件上传链路。
test('桌面端快捷新建弹窗可上传文件', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop');
  await page.goto('/');
  await page.getByRole('button', { name: '打开快捷新建' }).click();
  const fileChooserPromise = page.waitForEvent('filechooser');
  await page.getByTestId('quick-create-file-input').click();
  const fileChooser = await fileChooserPromise;
  await fileChooser.setFiles({
    name: 'meeting-note.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('hello'),
  });
  await expect(page.getByRole('button', { name: /meeting-note.txt/ })).toBeVisible();
  await expect(page.getByRole('dialog', { name: '快捷新建' })).toBeHidden();
});

// 桌面端覆盖快捷新建弹窗中的拖拽上传链路。
test('桌面端快捷新建弹窗可拖拽上传文件', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop');
  await page.goto('/');
  await page.getByRole('button', { name: '打开快捷新建' }).click();
  const dialog = page.getByRole('dialog', { name: '快捷新建' });
  const dataTransfer = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['hello'], 'drop-note.txt', { type: 'text/plain' }));
    return transfer;
  });
  await dialog.locator('.dropzone').dispatchEvent('dragover', { dataTransfer });
  await dialog.locator('.dropzone').dispatchEvent('drop', { dataTransfer });
  await expect(page.getByRole('button', { name: /drop-note.txt/ })).toBeVisible();
  await expect(dialog).toBeHidden();
});

// 第二项被拒绝时，展示第一项并说明剩余文件尚未尝试。
test('批量上传中途失败保留已上传结果', async ({ page }) => {
  let sent = 0;
  await page.route('**/api/v1/assets/files', async route => {
    sent++;
    if (sent === 1) return route.fallback();
    return route.fulfill(json({ message: '存储暂不可用' }, 503));
  });
  await page.goto('/');
  await page.getByRole('button', { name: '打开快捷新建' }).click();
  await page.getByTestId('quick-create-file-input').setInputFiles(
    ['first.txt', 'second.txt', 'third.txt'].map(name => ({ name, mimeType: 'text/plain', buffer: Buffer.from(name) }))
  );
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('已确认上传 1/3 项');
  await expect(alert).toContainText('second.txt');
  await expect(alert).toContainText('存储暂不可用');
  await expect(alert).toContainText('1 项尚未尝试');
  await expect(page.getByRole('dialog', { name: '快捷新建' })).toBeVisible();
  await page.getByRole('button', { name: '关闭弹窗' }).click();
  await expect(page.getByRole('button', { name: /first\.txt/ })).toBeVisible();
  expect(sent).toBe(2);
});

// 桌面端覆盖上传超限时的错误提示和弹窗保留行为。
test('桌面端快捷新建上传超限会显示提示', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop');
  await page.route('**/api/v1/assets/files', async (route) => {
    await route.fulfill({ status: 413, body: '<html>too large</html>', headers: { 'Content-Type': 'text/html' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '打开快捷新建' }).click();
  await page.locator('[data-testid="quick-create-file-input"]').setInputFiles({
    name: 'huge.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from('too large'),
  });
  await expect(page.getByRole('alert')).toContainText('上传请求过大，请减小文件后重试。');
  await expect(page.getByRole('dialog', { name: '快捷新建' })).toBeVisible();
});

// 桌面端覆盖管理员重命名图片标题。
test('桌面端管理员可重命名图片标题', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop');
  await page.goto('/');
  await unlockAdmin(page);
  await page.getByRole('button', { name: /窗边照片/ }).click();
  const titleInput = page.getByPlaceholder('输入共享标题');
  await titleInput.fill('封面图片');
  await page.getByRole('button', { name: '保存更改' }).click();
  await expect(page.getByRole('button', { name: /封面图片/ })).toBeVisible();
  await expect(titleInput).toHaveValue('封面图片');
});

// 移动端覆盖顶部工具栏、主题切换和快捷新建弹窗可见性。
test('移动端顶部工具栏仍可切换主题并打开快捷新建', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile');
  await page.goto('/');
  await expect(page.getByRole('button', { name: '切换到深色主题' })).toBeVisible();
  await page.getByRole('button', { name: '切换到深色主题' }).click();
  await expect(page.getByRole('button', { name: '切换到浅色主题' })).toBeVisible();
  await page.getByRole('button', { name: '打开快捷新建' }).click();
  await expect(page.getByRole('dialog', { name: '快捷新建' })).toBeVisible();
  await expect(page.getByPlaceholder('输入将要共享的文字')).toBeVisible();
});

// 移动端覆盖便签复制后的顶部提示。
test('移动端文字资产复制后仍显示顶部提示', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile');
  await installClipboardMock(page);
  await page.goto('/');
  await page.getByRole('button', { name: '复制内容' }).click();
  await expect(page.getByRole('status')).toContainText('文字已复制到剪贴板。');
});

// 移动端覆盖内容优先布局下的管理员便签编辑链路。
test('移动端内容优先布局下仍可保存便签编辑', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile');
  await page.goto('/');
  await unlockAdmin(page);
  await page.getByPlaceholder('输入共享标题').fill('手机便签');
  await page.getByPlaceholder('输入便签正文').fill('移动端也能保存');
  await page.getByRole('button', { name: '保存更改' }).click();
  await expect(page.getByRole('button', { name: /手机便签/ })).toBeVisible();
  await expect(page.getByPlaceholder('输入便签正文')).toHaveValue('移动端也能保存');
});

// unlockAdmin 输入管理员口令并解锁编辑能力。
async function unlockAdmin(page: Parameters<typeof test.beforeEach>[0]['page']) {
  await page.getByRole('button', { name: '打开管理面板' }).click();
  const dialog = page.getByRole('dialog', { name: '管理模式' });
  await dialog.getByPlaceholder('输入管理口令').fill('lan-share-admin');
  await dialog.getByRole('button', { name: '解锁管理能力' }).click();
  await expect(dialog).toBeHidden();
}

// installClipboardMock 为页面注入成功返回的剪贴板写入接口。
async function installClipboardMock(page: Parameters<typeof test.beforeEach>[0]['page']) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async () => undefined },
    });
  });
}

// installRoutes 为页面注入带状态的模拟 API 服务。
async function installRoutes(page: Parameters<typeof test.beforeEach>[0]['page']) {
  const assets: Asset[] = seedAssets();
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname === '/api/v1/assets') {
      return route.fulfill(json({ items: filterAssets(assets, url.searchParams.get('kind')) }));
    }
    if (request.method() === 'POST' && url.pathname === '/api/v1/assets/snippets') {
      assets.unshift(createSnippetAsset(await request.postDataJSON()));
      return route.fulfill(json(assets[0], 201));
    }
    if (request.method() === 'POST' && url.pathname === '/api/v1/assets/files') {
      assets.unshift(createImageAsset(extractFileName(request.postData() ?? '')));
      return route.fulfill(json(assets[0], 201));
    }
    if (request.method() === 'POST' && url.pathname === '/api/v1/admin/unlock') {
      return route.fulfill(json({ ok: true }));
    }
    if (request.method() === 'PATCH' && url.pathname.startsWith('/api/v1/assets/')) {
      return route.fulfill(json(updateAsset(assets, url.pathname.split('/').pop() ?? '', await request.postDataJSON())));
    }
    if (request.method() === 'DELETE' && url.pathname.startsWith('/api/v1/assets/')) {
      removeAsset(assets, url.pathname.split('/').pop() ?? '');
      return route.fulfill(json({ ok: true }));
    }
    // 仅测试服务上的固定文本样本走真实 HTTP，供浏览器处理字符集和附件头。
    if (request.method() === 'GET' && url.hostname === '127.0.0.1' && /^\/api\/v1\/assets\/seed-text\/(content|preview)$/.test(url.pathname)) {
      return route.continue();
    }
    if (request.method() === 'GET' && url.pathname.endsWith('/preview')) {
      return route.fulfill(previewResponse(findAsset(assets, url)));
    }
    if (request.method() === 'GET' && url.pathname.endsWith('/content')) {
      const asset = findAsset(assets, url);
      return route.fulfill({ ...previewResponse(asset), headers: { 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(asset.originalName) } });
    }
    return route.fulfill(json({}, 404));
  });
}

// seedAssets 提供页面初始展示所需的模拟资产集合。
function seedAssets(): Asset[] {
  return [
    { id: 'seed-snippet', kind: 'snippet', title: '欢迎便签', textContent: '拖一张图片，或写下一段文字。', originalName: 'snippet.txt', mimeType: 'text/plain', sizeBytes: 32, sha256: 'hash-snippet', previewKind: 'text', charCount: 14, storageDriver: 'local', uploaderIp: '192.168.1.21', createdAt: '2026-04-17T10:10:00.000Z' },
    { id: 'seed-text', kind: 'file', title: '交接说明.txt', originalName: '交接说明.txt', mimeType: 'text/plain; charset=utf-8', sizeBytes: 27, sha256: 'hash-text', previewKind: 'text', storageDriver: 'local', uploaderIp: '192.168.1.20', createdAt: '2026-04-17T10:05:00Z' },
    { id: 'seed-image', kind: 'image', title: '窗边照片', originalName: 'window.png', mimeType: 'image/png', sizeBytes: 2048, sha256: 'hash-image', previewKind: 'image', width: 1440, height: 900, storageDriver: 'minio', uploaderIp: '192.168.1.20', createdAt: '2026-04-17T10:00:00.000Z' },
  ];
}

// filterAssets 根据查询参数过滤返回的资产列表。
function filterAssets(items: Asset[], kind: string | null): Asset[] {
  return kind ? items.filter((item) => item.kind === kind) : items;
}

// updateAsset 把 PATCH 请求体映射到模拟资产状态中。
function updateAsset(items: Asset[], id: string, payload: unknown): Asset {
  const input = payload as { title?: string; content?: string };
  const index = items.findIndex((item) => item.id === id);
  const current = items[index];
  const next = current.kind === 'snippet' ? updateSnippetAsset(current, input) : { ...current, title: input.title ?? current.title };
  items.splice(index, 1, next);
  return next;
}

// updateSnippetAsset 构造便签编辑后的模拟返回值。
function updateSnippetAsset(asset: Asset, input: { title?: string; content?: string }): Asset {
  const content = input.content ?? asset.textContent ?? '';
  return { ...asset, title: input.title ?? asset.title, textContent: content, sizeBytes: content.length, charCount: content.length };
}

// createSnippetAsset 构造新建文字便签的模拟返回值。
function createSnippetAsset(payload: unknown): Asset {
  const input = payload as { title?: string; content?: string };
  return { id: `snippet-${Date.now()}`, kind: 'snippet', title: input.title || '新便签', textContent: input.content ?? '', originalName: 'snippet.txt', mimeType: 'text/plain', sizeBytes: (input.content ?? '').length, sha256: 'hash-new-snippet', previewKind: 'text', charCount: (input.content ?? '').length, storageDriver: 'local', uploaderIp: '192.168.1.30', createdAt: new Date().toISOString() };
}

// createImageAsset 构造新上传图片的模拟返回值。
function createImageAsset(name: string): Asset {
  return { id: `image-${Date.now()}`, kind: 'image', title: name, originalName: name, mimeType: 'image/png', sizeBytes: tinyPng.length, sha256: 'hash-upload', previewKind: 'image', width: 1, height: 1, storageDriver: 'minio', uploaderIp: '192.168.1.31', createdAt: new Date().toISOString() };
}

// removeAsset 从模拟状态中移除指定资产。
function removeAsset(items: Asset[], id: string) {
  const index = items.findIndex((item) => item.id === id);
  if (index >= 0) {
    items.splice(index, 1);
  }
}

// findAsset 根据预览或下载请求路径定位资产。
function findAsset(items: Asset[], url: URL): Asset {
  const parts = url.pathname.split('/');
  return items.find((item) => item.id === parts[4]) ?? items[0];
}

// extractFileName 从 multipart 请求体中提取上传文件名并在缺失时回退默认值。
function extractFileName(payload: string): string {
  const match = payload.match(/filename="([^"]+)"/);
  return match?.[1] ?? '新图片.png';
}

// previewResponse 根据资产类型返回预览或下载内容。
function previewResponse(asset: Asset) {
  if (asset.kind === 'image') {
    return { status: 200, body: tinyPng, contentType: 'image/png' };
  }
  return { status: 200, body: asset.textContent ?? 'file', contentType: asset.mimeType };
}

// json 构造 JSON 响应定义。
function json(payload: unknown, status = 200) {
  return { status, body: JSON.stringify(payload), headers: { 'Content-Type': 'application/json' } };
}
