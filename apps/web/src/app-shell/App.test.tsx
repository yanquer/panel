// 主页面测试文件用于验证备忘录式工作区、管理员编辑和列表详情同步，避免首页关键交互回归。
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from './App';
import { ThemeProvider } from '../theme/ThemeProvider';
import type { Asset } from '../api/types';

const baseAssets: Asset[] = [
  {
    id: 'snippet-1',
    kind: 'snippet',
    title: '会议纪要',
    textContent: '把今天讨论的三件事同步到手机。',
    originalName: 'snippet.txt',
    mimeType: 'text/plain',
    sizeBytes: 24,
    sha256: 'hash-snippet',
    previewKind: 'text',
    charCount: 14,
    storageDriver: 'local',
    uploaderIp: '192.168.1.10',
    createdAt: '2026-04-17T10:00:00.000Z',
  },
  {
    id: 'image-1',
    kind: 'image',
    title: '客厅照片',
    originalName: 'living-room.png',
    mimeType: 'image/png',
    sizeBytes: 2048,
    sha256: 'hash-image',
    previewKind: 'image',
    width: 1440,
    height: 900,
    storageDriver: 'minio',
    uploaderIp: '192.168.1.11',
    createdAt: '2026-04-17T11:00:00.000Z',
  },
  {
    id: 'file-1',
    kind: 'file',
    title: '设计说明.pdf',
    originalName: 'design.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 4096,
    sha256: 'hash-file',
    previewKind: 'pdf',
    storageDriver: 'local',
    uploaderIp: '192.168.1.12',
    createdAt: '2026-04-17T12:00:00.000Z',
  },
];

interface FetchStubOptions {
  uploadMessage?: string;
  uploadStatus?: number;
  maxBytes?: number;
}

// TestAppThemeToggle 验证主题切换仍然可用。
async function TestAppThemeToggle() {
  const user = userEvent.setup();
  stubFetch(baseAssets);
  renderApp();
  await screen.findByRole('region', { name: '共享列表' });
  expect(document.documentElement.dataset.theme).toBe('light');
  await user.click(screen.getByRole('button', { name: '切换到深色主题' }));
  expect(document.documentElement.dataset.theme).toBe('dark');
  expect(screen.getByRole('button', { name: '切换到浅色主题' })).toBeInTheDocument();
}

test('主题切换可用', TestAppThemeToggle);

// 浏览器拒绝读取或写入主题偏好时，共享首页与本页主题切换仍可用。
test('主题存储被禁用时可继续共享和切换主题', async () => {
  const denied = new DOMException('storage disabled', 'SecurityError');
  const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw denied; });
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw denied; });
  try {
    const user = userEvent.setup();
    stubFetch(baseAssets);
    renderApp();
    await screen.findByRole('button', { name: /会议纪要/ });
    await user.click(screen.getByRole('button', { name: '切换到深色主题' }));
    expect(document.documentElement.dataset.theme).toBe('dark');
    await openQuickCreate(user);
    expect(screen.getByRole('dialog', { name: '快捷新建' })).toBeVisible();
  } finally {
    read.mockRestore();
    write.mockRestore();
  }
});

// TestWorkspaceLayout 验证顶部操作、共享列表过滤和内容画布语义都存在。
async function TestWorkspaceLayout() {
  const user = userEvent.setup();
  stubFetch(baseAssets);
  renderApp();
  const list = await screen.findByRole('region', { name: '共享列表' });
  expect(screen.getByRole('toolbar', { name: '顶部操作' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '打开管理面板' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '打开快捷新建' })).toBeInTheDocument();
  expect(screen.getByRole('region', { name: '内容画布' })).toBeInTheDocument();
  expect(within(list).getByText('会议纪要')).toBeInTheDocument();
  await user.click(screen.getByRole('tab', { name: '图片', selected: false }));
  await waitFor(() => expect(within(list).queryByText('会议纪要')).not.toBeInTheDocument());
  expect(within(list).getByText('客厅照片')).toBeInTheDocument();
}

test('顶部操作区与工作区布局可用', TestWorkspaceLayout);

// 验证迟到的图片响应不会覆盖文件筛选及其详情。
test('快速切换筛选时仅采用当前列表响应', async () => {
  const mock = stubFetch(baseAssets);
  renderApp();
  await screen.findByRole('button', { name: /会议纪要/ });
  let resolveImage!: (response: Response) => void;
  const slowImage = new Promise<Response>(resolve => { resolveImage = resolve; });
  mock.mockImplementationOnce(() => slowImage);
  fireEvent.click(screen.getByRole('tab', { name: '图片' }));
  fireEvent.click(screen.getByRole('tab', { name: '文件' }));
  await screen.findByRole('button', { name: /设计说明.pdf/ });
  await act(async () => { resolveImage(jsonResponse({ items: [baseAssets[1]] })); });
  expect(screen.getByRole('tab', { name: '文件' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.queryByRole('button', { name: /客厅照片/ })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: /设计说明.pdf/ })).toBeVisible();
});

// 读取失败和无效列表均可重试，只有有效空结果才显示空状态。
test('列表读取失败可重试，成功后显示真实空列表', async () => {
  const mock = stubFetch([]);
  mock.mockResolvedValueOnce(jsonResponse({ message: '存储离线' }, 503));
  mock.mockResolvedValueOnce(jsonResponse({}));
  renderApp();
  await screen.findByText(/共享流刷新失败.*存储离线/);
  expect(screen.queryByText('还没有共享内容')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '重新加载共享流' }));
  await screen.findByText(/共享流刷新失败.*响应格式/);
  fireEvent.click(screen.getByRole('button', { name: '重新加载共享流' }));
  expect(await screen.findByText('还没有共享内容')).toBeVisible();
});

// 删除成功后刷新失败时，不恢复已删除项，也不重新提交删除。
test('删除已确认而刷新失败时只重试读取', async () => {
  const user = userEvent.setup();
  const mock = stubFetch(baseAssets);
  renderApp();
  await screen.findByRole('button', { name: /会议纪要/ });
  await unlockAdmin(user);
  mock.mockResolvedValueOnce(jsonResponse({ ok: true }));
  mock.mockResolvedValueOnce(jsonResponse({ message: '列表离线' }, 503));
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  await screen.findByText(/共享流刷新失败.*列表离线/);
  expect(screen.queryByRole('button', { name: /会议纪要/ })).not.toBeInTheDocument();
  mock.mockResolvedValueOnce(jsonResponse({ items: baseAssets.slice(1) }));
  fireEvent.click(screen.getByRole('button', { name: '重新加载共享流' }));
  await waitFor(() => expect(screen.queryByText(/列表离线/)).not.toBeInTheDocument());
  expect(mock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
});

// 删除请求只有收到鉴权拒绝才退出管理态，两种失败都保留共享项。
test.each([401, 500])('删除请求返回 %i 时按服务端结果保留记录和管理入口', async (status: number) => {
  const user = userEvent.setup();
  const mock = stubFetch(baseAssets);
  renderApp();
  await screen.findByRole('button', { name: /会议纪要/ });
  await unlockAdmin(user);
  mock.mockResolvedValueOnce(jsonResponse({ message: '删除未完成' }, status));
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(status === 401 ? '重新解锁' : '删除未完成');
  expect(screen.getByRole('button', { name: /会议纪要/ })).toBeVisible();
  expect(screen.getByRole('button', { name: status === 401 ? '打开管理面板' : '查看管理状态' })).toBeVisible();
});

// 同一资产刷新时保留标题草稿；只更改标题的保存不会重写正文。
test('上传刷新后仍可保存便签标题草稿', async () => {
  const user = userEvent.setup();
  const mock = stubFetch(baseAssets);
  renderApp();
  await screen.findByRole('button', { name: /会议纪要/ });
  await unlockAdmin(user);
  const input = screen.getByPlaceholderText('输入共享标题');
  fireEvent.change(input, { target: { value: '未提交标题' } });
  await openQuickCreate(user);
  await user.upload(screen.getByTestId('quick-create-file-input'), new File(['test'], '草稿附件.txt'));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(input).toHaveValue('未提交标题');
  fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
  await waitFor(() => expect(mock).toHaveBeenCalledWith('/api/v1/assets/snippet-1', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ title: '未提交标题' }),
  })));
});

// TestSnippetEditFlow 验证管理员可编辑便签标题和正文并同步更新列表与详情。
async function TestSnippetEditFlow() {
  const user = userEvent.setup();
  const fetchMock = stubFetch(baseAssets);
  renderApp();
  await screen.findByRole('region', { name: '共享列表' });
  await unlockAdmin(user);
  const editRegion = screen.getByRole('region', { name: '内容画布' });
  const titleInput = screen.getByPlaceholderText('输入共享标题');
  const contentInput = screen.getByPlaceholderText('输入便签正文');
  await user.clear(titleInput);
  await user.type(titleInput, '修订后的会议纪要');
  await user.clear(contentInput);
  await user.type(contentInput, '新的同步说明');
  await user.click(screen.getByRole('button', { name: '保存更改' }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/v1/assets/snippet-1', expect.objectContaining({ method: 'PATCH', credentials: 'include' })));
  expect(within(screen.getByRole('region', { name: '共享列表' })).getByText('修订后的会议纪要')).toBeInTheDocument();
  expect(within(editRegion).getByDisplayValue('新的同步说明')).toBeInTheDocument();
}

test('管理员可编辑便签并同步更新列表与详情', TestSnippetEditFlow);

// TestQuickCreateSnippetFlow 验证快捷新建弹窗可以发布便签并自动关闭。
async function TestQuickCreateSnippetFlow() {
  const user = userEvent.setup();
  const fetchMock = stubFetch(baseAssets);
  renderApp();
  await screen.findByRole('region', { name: '共享列表' });
  await openQuickCreate(user);
  const dialog = screen.getByRole('dialog', { name: '快捷新建' });
  await user.type(within(dialog).getByPlaceholderText('标题，可留空'), '新的共享便签');
  await user.type(within(dialog).getByPlaceholderText('输入将要共享的文字'), '刚刚复制的一段内容');
  await user.click(within(dialog).getByRole('button', { name: '发布文字' }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/v1/assets/snippets', expect.objectContaining({ method: 'POST', credentials: 'include' })));
  expect(screen.queryByRole('dialog', { name: '快捷新建' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: /新的共享便签/ })).toBeInTheDocument();
}

test('快捷新建弹窗可创建便签并自动关闭', TestQuickCreateSnippetFlow);

// TestQuickCreateUploadFlow 验证快捷新建弹窗中的上传入口仍可添加文件。
async function TestQuickCreateUploadFlow() {
  const user = userEvent.setup();
  const fetchMock = stubFetch(baseAssets);
  renderApp();
  await screen.findByRole('region', { name: '共享列表' });
  await openQuickCreate(user);
  const input = screen.getByTestId('quick-create-file-input');
  const file = new File(['hello'], 'meeting-note.txt', { type: 'text/plain' });
  await user.upload(input, file);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/v1/assets/files', expect.objectContaining({ method: 'POST', credentials: 'include' })));
  expect(screen.queryByRole('dialog', { name: '快捷新建' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: /meeting-note.txt/ })).toBeInTheDocument();
}

test('快捷新建弹窗可上传文件并进入共享流', TestQuickCreateUploadFlow);

// TestQuickCreateDropUploadFlow 验证快捷新建弹窗中的拖拽入口仍可添加文件。
async function TestQuickCreateDropUploadFlow() {
  const user = userEvent.setup();
  const fetchMock = stubFetch(baseAssets);
  renderApp();
  await screen.findByRole('region', { name: '共享列表' });
  await openQuickCreate(user);
  const dialog = screen.getByRole('dialog', { name: '快捷新建' });
  const dropzone = within(dialog).getByText('轻点选择，或直接拖进来').closest('label');
  const file = new File(['hello'], 'drag-note.txt', { type: 'text/plain' });
  expect(dropzone).not.toBeNull();
  fireEvent.drop(dropzone as HTMLLabelElement, { dataTransfer: { files: [file] } });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/v1/assets/files', expect.objectContaining({ method: 'POST', credentials: 'include' })));
  expect(screen.queryByRole('dialog', { name: '快捷新建' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: /drag-note.txt/ })).toBeInTheDocument();
}

test('快捷新建弹窗可拖拽上传文件并进入共享流', TestQuickCreateDropUploadFlow);

// TestQuickCreateUploadTooLargeFlow 验证上传超限时会显示错误提示并保留弹窗。
async function TestQuickCreateUploadTooLargeFlow() {
  const user = userEvent.setup();
  stubFetch(baseAssets, { uploadStatus: 413, maxBytes: 8 * 1024 * 1024 });
  renderApp();
  await screen.findByRole('region', { name: '共享列表' });
  await openQuickCreate(user);
  const input = screen.getByTestId('quick-create-file-input');
  const file = new File(['oversize'], 'huge.zip', { type: 'application/zip' });
  await user.upload(input, file);
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('文件过大，单个文件不能超过 8 MiB。'));
  expect(screen.getByRole('dialog', { name: '快捷新建' })).toBeInTheDocument();
}

test('快捷新建上传超限时显示错误提示并保留弹窗', TestQuickCreateUploadTooLargeFlow);

// 便签发布被代理以 413 拒绝时应提示文本过大，并保留输入。
test('便签超限时保留草稿并显示请求内容限制', async () => {
  const user = userEvent.setup();
  const mock = stubFetch(baseAssets);
  renderApp();
  await screen.findByRole('button', { name: /会议纪要/ });
  await openQuickCreate(user);
  const editor = screen.getByPlaceholderText('输入将要共享的文字');
  fireEvent.change(editor, { target: { value: '待发布内容' } });
  mock.mockResolvedValueOnce(new Response('too large', { status: 413 }));
  fireEvent.click(screen.getByRole('button', { name: '发布文字' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('请求内容过大');
  expect(editor).toHaveValue('待发布内容');
});

// TestQuickCreateUploadServerFailureFlow 验证普通上传失败时会显示服务端错误提示并保留弹窗。
async function TestQuickCreateUploadServerFailureFlow() {
  const user = userEvent.setup();
  stubFetch(baseAssets, { uploadMessage: '存储服务暂时不可用', uploadStatus: 500 });
  renderApp();
  await screen.findByRole('region', { name: '共享列表' });
  await openQuickCreate(user);
  const input = screen.getByTestId('quick-create-file-input');
  const file = new File(['broken'], 'broken.txt', { type: 'text/plain' });
  await user.upload(input, file);
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('存储服务暂时不可用'));
  expect(screen.getByRole('dialog', { name: '快捷新建' })).toBeInTheDocument();
}

test('快捷新建上传失败时显示错误提示并保留弹窗', TestQuickCreateUploadServerFailureFlow);

// TestSnippetCopyFlow 验证文字资产在详情区和列表区都使用复制动作并显示成功提示。
async function TestSnippetCopyFlow() {
  const user = userEvent.setup();
  const clipboard = installClipboardMock();
  stubFetch(baseAssets);
  renderApp();
  await screen.findByRole('region', { name: '共享列表' });
  expect(screen.getByRole('button', { name: '复制内容' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '复制' })).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '复制内容' }));
  await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith('把今天讨论的三件事同步到手机。'));
  expect(screen.getByRole('status')).toHaveTextContent('文字已复制到剪贴板。');
}

test('文字资产复制成功时会显示顶部提示', TestSnippetCopyFlow);

// TestSnippetCopyFailureFlow 验证复制失败时会显示错误提示。
async function TestSnippetCopyFailureFlow() {
  const user = userEvent.setup();
  installClipboardMock().writeText.mockRejectedValueOnce(new Error('copy failed'));
  installExecCommandMock(false);
  stubFetch(baseAssets);
  renderApp();
  await screen.findByRole('region', { name: '共享列表' });
  await user.click(screen.getByRole('button', { name: '复制' }));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('复制失败，请手动选中文本。'));
}

test('文字资产复制失败时会显示顶部错误提示', TestSnippetCopyFailureFlow);

// 系统剪贴板与兼容命令同时被拒绝时，两个入口都应清理临时正文并保留键盘焦点。
test.each(['复制', '复制内容'])('%s 回退抛错后清理隐藏文本框', async (name: string) => {
  const user = userEvent.setup();
  installClipboardMock().writeText.mockRejectedValueOnce(new Error('denied'));
  installExecCommandMock(false).mockImplementationOnce(() => { throw new Error('unavailable'); });
  stubFetch(baseAssets);
  renderApp();
  const button = await screen.findByRole('button', { name });
  await user.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('复制失败');
  expect(document.querySelector('textarea[readonly]')).toBeNull();
  expect(button).toHaveFocus();
});

// TestImageRenameFlow 验证图片标题编辑后会同步影响列表与详情区。
async function TestImageRenameFlow() {
  const user = userEvent.setup();
  stubFetch(baseAssets);
  renderApp();
  await unlockAdmin(user);
  await user.click(screen.getByRole('button', { name: /客厅照片/ }));
  const titleInput = await screen.findByPlaceholderText('输入共享标题');
  await user.clear(titleInput);
  await user.type(titleInput, '客厅封面');
  await user.click(screen.getByRole('button', { name: '保存更改' }));
  await waitFor(() => expect(screen.getAllByDisplayValue('客厅封面').length).toBeGreaterThan(0));
  expect(screen.getByRole('button', { name: /客厅封面/ })).toBeInTheDocument();
}

test('管理员重命名图片后列表与详情会同步更新', TestImageRenameFlow);

// renderApp 挂载完整应用。
function renderApp(): ReturnType<typeof render> {
  return render(
    <ThemeProvider>
      <App />
    </ThemeProvider>,
  );
}

// installClipboardMock 安装可控的剪贴板写入桩函数。
function installClipboardMock() {
  const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
  return clipboard;
}

// installExecCommandMock 安装可控的 execCommand 回退桩函数。
function installExecCommandMock(result: boolean) {
  const execCommand = vi.fn(() => result);
  Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand });
  return execCommand;
}

// openQuickCreate 打开顶部快捷新建弹窗。
async function openQuickCreate(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole('button', { name: '打开快捷新建' }));
  await screen.findByRole('dialog', { name: '快捷新建' });
}

// unlockAdmin 通过输入口令进入管理态。
async function unlockAdmin(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole('button', { name: '打开管理面板' }));
  const dialog = await screen.findByRole('dialog', { name: '管理模式' });
  await user.type(within(dialog).getByPlaceholderText('输入管理口令'), 'lan-share-admin');
  await user.click(within(dialog).getByRole('button', { name: '解锁管理能力' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '管理模式' })).not.toBeInTheDocument());
}

// stubFetch 按当前请求路径返回测试所需的资产数据并支持创建、编辑与删除。
function stubFetch(seedAssets: Asset[], options: FetchStubOptions = {}) {
  const items = [...seedAssets];
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.startsWith('/api/v1/assets') && (!init?.method || init.method === 'GET')) {
      return jsonResponse({ items: filterAssets(items, url) });
    }
    if (url === '/api/v1/admin/unlock') {
      return jsonResponse({ ok: true });
    }
    if (url === '/api/v1/assets/snippets' && init?.method === 'POST') {
      const asset = createSnippetAsset(init.body);
      items.unshift(asset);
      return jsonResponse(asset, 201);
    }
    if (url === '/api/v1/assets/files' && init?.method === 'POST') {
      if (options.uploadStatus) {
        return jsonResponse({ message: options.uploadMessage ?? 'payload too large', maxBytes: options.maxBytes }, options.uploadStatus);
      }
      const asset = createFileAsset(init.body);
      items.unshift(asset);
      return jsonResponse(asset, 201);
    }
    if (init?.method === 'PATCH') {
      return jsonResponse(updateExistingAsset(items, url.split('/').pop() ?? '', init.body));
    }
    if (init?.method === 'DELETE') {
      removeAsset(items, url.split('/').pop() ?? '');
      return jsonResponse({ ok: true });
    }
    return jsonResponse({});
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

// filterAssets 根据请求中的 kind 参数过滤测试资产。
function filterAssets(items: Asset[], url: string): Asset[] {
  const requestUrl = new URL(url, 'http://localhost');
  const kind = requestUrl.searchParams.get('kind');
  return kind ? items.filter((item) => item.kind === kind) : items;
}

// updateExistingAsset 根据 PATCH 请求体更新测试资产并返回最新内容。
function updateExistingAsset(items: Asset[], id: string, body: BodyInit | null | undefined): Asset {
  const payload = JSON.parse(String(body ?? '{}')) as { title?: string; content?: string };
  const index = items.findIndex((item) => item.id === id);
  const current = items[index];
  const next = current.kind === 'snippet' ? applySnippetUpdate(current, payload) : { ...current, title: payload.title ?? current.title };
  items.splice(index, 1, next);
  return next;
}

// createSnippetAsset 构造快捷新建便签后的测试资产对象。
function createSnippetAsset(body: BodyInit | null | undefined): Asset {
  const payload = JSON.parse(String(body ?? '{}')) as { title?: string; content?: string };
  const content = payload.content ?? '';
  return { id: `snippet-${Date.now()}`, kind: 'snippet', title: payload.title || '新便签', textContent: content, originalName: 'snippet.txt', mimeType: 'text/plain', sizeBytes: content.length, sha256: 'hash-created-snippet', previewKind: 'text', charCount: content.length, storageDriver: 'local', uploaderIp: '192.168.1.30', createdAt: '2026-04-20T08:00:00.000Z' };
}

// createFileAsset 构造快捷新建上传文件后的测试资产对象。
function createFileAsset(body: BodyInit | null | undefined): Asset {
  const file = body instanceof FormData ? body.get('file') : null;
  const name = file instanceof File ? file.name : '新文件.txt';
  return { id: `file-${Date.now()}`, kind: 'file', title: name, originalName: name, mimeType: file instanceof File ? file.type || 'application/octet-stream' : 'application/octet-stream', sizeBytes: file instanceof File ? file.size : 0, sha256: 'hash-created-file', previewKind: 'unsupported', storageDriver: 'local', uploaderIp: '192.168.1.31', createdAt: '2026-04-20T08:10:00.000Z' };
}

// applySnippetUpdate 把便签编辑请求映射为新的测试资产对象。
function applySnippetUpdate(asset: Asset, payload: { title?: string; content?: string }): Asset {
  const content = payload.content ?? asset.textContent ?? '';
  return { ...asset, title: payload.title ?? asset.title, textContent: content, sizeBytes: content.length, charCount: content.length };
}

// removeAsset 从测试资产数组中删除指定资产。
function removeAsset(items: Asset[], id: string) {
  const index = items.findIndex((item) => item.id === id);
  if (index >= 0) {
    items.splice(index, 1);
  }
}

// jsonResponse 构造测试中使用的 JSON 响应对象。
function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}
