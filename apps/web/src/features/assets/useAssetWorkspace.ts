// 资产工作区状态文件用于管理列表加载、上传、筛选、选中与管理态交互，解决页面状态分散的问题。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Asset, AssetKind, UpdateAssetInput } from '../../api/types';
import { ApiError, createSnippet, deleteAsset, fetchAssets, unlockAdmin, updateAsset, uploadFile } from '../../api/client';
import { copyText } from '../../shared/lib/clipboard';
import type { FeedbackNotice, FeedbackTone } from '../../shared/lib/feedback';

export type AssetFilter = AssetKind | 'all';

interface WorkspaceState {
  items: Asset[];
  loading: boolean;
  listError: string | null;
  busy: boolean;
  filter: AssetFilter;
  selectedId: string | null;
  message: string;
  adminUnlocked: boolean;
  notice: FeedbackNotice | null;
}

// useAssetWorkspace 集中管理页面所需的资产状态和交互动作。
export function useAssetWorkspace() {
  const [state, setState] = useState<WorkspaceState>(createInitialState);

  const activeFilter = useRef<AssetFilter>('all');
  const latestRequest = useRef(0);

  // refresh 只采用当前请求的结果，并在可见列表中解析选中项。
  const refresh = useCallback(async (): Promise<void> => {
    const requestId = ++latestRequest.current;
    setState(current => ({ ...current, loading: true, listError: null }));
    try {
      const items = await fetchAssets(activeFilter.current);
      if (requestId !== latestRequest.current) return;
      setState(current => ({
        ...current, items, loading: false,
        selectedId: keepSelection(current.selectedId, items),
      }));
    } catch (error) {
      if (requestId !== latestRequest.current) return;
      setState(current => ({ ...current, loading: false, listError: getErrorMessage(error) }));
    }
  }, []);

  useEffect(() => {
    void refresh();
    return () => { latestRequest.current++; };
  }, [refresh]);

  const selectedAsset = useMemo(() => state.items.find((item) => item.id === state.selectedId) ?? null, [state.items, state.selectedId]);

  // setFilter 切换当前资产过滤维度。
  const setFilter = useCallback((filter: AssetFilter) => {
    if (filter === activeFilter.current) return;
    activeFilter.current = filter;
    setState(current => ({ ...current, filter, items: [], selectedId: null }));
    void refresh();
  }, [refresh]);

  // selectAsset 记录当前详情面板选中的资产。
  const selectAsset = useCallback((assetId: string | null) => {
    setState((current) => ({ ...current, selectedId: assetId }));
  }, []);

  // dismissNotice 清除当前顶部提示。
  const dismissNotice = useCallback(() => {
    setState((current) => (current.notice ? { ...current, notice: null } : current));
  }, []);

  // submitSnippet 提交新的文字便签并刷新列表。
  const submitSnippet = useCallback(async (title: string, content: string) => {
    await runBusyAction('文字已共享到局域网。', async () => {
      const asset = await createSnippet({ title, content });
      setState(current => addCreatedAsset(current, asset, true));
      await refresh();
    });
  }, [refresh]);

  // submitFiles 上传文件集合并刷新当前列表。
  const submitFiles = useCallback(async (files: FileList | File[]) => {
    const entries = Array.from(files);
    await runBusyAction(`已加入 ${entries.length} 个共享项。`, async () => {
      for (const [index, file] of entries.entries()) {
        let asset: Asset;
        try {
          asset = await uploadFile(file);
        } catch (error) {
          if (entries.length === 1) throw error;
          const remaining = entries.length - index - 1;
          const message = `已确认上传 ${index}/${entries.length} 项。“${file.name}”未收到成功响应：${getErrorMessage(error)}（${remaining} 项尚未尝试）`;
          throw Object.assign(new Error(message), { cause: error });
        }
        setState(current => addCreatedAsset(current, asset, false));
      }
      await refresh();
    });
  }, [refresh]);

  // unlock 进入管理态以允许删除资产。
  const unlock = useCallback(async (password: string) => {
    await runBusyAction('管理模式已解锁。', async () => {
      await unlockAdmin(password);
      setState((current) => ({ ...current, adminUnlocked: true }));
    });
  }, []);

  // remove 删除当前选中资产并重载列表。
  const remove = useCallback(async (assetId: string) => {
    await runBusyAction('共享项已移除。', async () => {
      await deleteAsset(assetId);
      setState(current => {
        const items = current.items.filter(item => item.id !== assetId);
        return { ...current, items, selectedId: keepSelection(current.selectedId, items) };
      });
      await refresh();
    }, true);
  }, [refresh]);

  // saveAsset 更新当前共享项的标题或便签正文，并同步回列表与详情区。
  const saveAsset = useCallback(async (assetId: string, input: UpdateAssetInput) => {
    return runBusyAction('共享项已更新。', async () => {
      const asset = await updateAsset(assetId, input);
      setState((current) => ({ ...current, items: replaceAsset(current.items, asset) }));
      return asset;
    }, true);
  }, []);

  // copyAsset 复制文字资产内容并写入提示反馈。
  const copyAsset = useCallback(async (asset: Asset) => {
    const text = getAssetCopyText(asset);
    try {
      await copyText(text);
      publishNotice('success', '文字已复制到剪贴板。');
    } catch {
      publishNotice('error', '复制失败，请手动选中文本。');
    }
  }, []);

  return { ...state, selectedAsset, refresh, copyAsset, dismissNotice, saveAsset, setFilter, selectAsset, submitSnippet, submitFiles, unlock, remove };

  // runBusyAction 统一处理忙碌状态、成功提示与失败提示。
  async function runBusyAction<T>(successMessage: string, action: () => Promise<T>, requiresAdmin = false): Promise<T> {
    setState((current) => ({ ...current, busy: true, message: '正在处理，请稍候…' }));
    try {
      const result = await action();
      setState((current) => ({ ...current, busy: false, message: successMessage }));
      return result;
    } catch (error) {
      const needsUnlock = requiresAdmin && error instanceof ApiError && error.status === 401;
      const message = needsUnlock ? '管理授权无效，请重新解锁后再试。' : getErrorMessage(error);
      setState(current => ({ ...current, adminUnlocked: current.adminUnlocked && !needsUnlock, busy: false, message, notice: { tone: 'error', message } }));
      throw error;
    }
  }

  // publishNotice 同步更新顶部提示和页面状态文案。
  function publishNotice(tone: FeedbackTone, message: string): void {
    setState((current) => ({ ...current, message, notice: { tone, message } }));
  }
}

// createInitialState 创建包含本地视图偏好的初始工作区状态。
function createInitialState(): WorkspaceState {
  return {
    items: [],
    loading: true,
    listError: null,
    busy: false,
    filter: 'all',
    selectedId: null,
    message: '可通过“快捷新建”发布共享内容。',
    adminUnlocked: false,
    notice: null,
  };
}

// addCreatedAsset 先展示写入接口已确认的结果，后续刷新失败时仍可查看。
function addCreatedAsset(current: WorkspaceState, asset: Asset, select: boolean): WorkspaceState {
  if (current.filter !== 'all' && current.filter !== asset.kind) return current;
  const items = [asset, ...current.items.filter(item => item.id !== asset.id)];
  return { ...current, items, selectedId: select ? asset.id : keepSelection(current.selectedId, items) };
}

// keepSelection 在刷新列表后尽量保留原有选中状态。
function keepSelection(selectedId: string | null, items: Asset[]): string | null {
  if (selectedId && items.some((item) => item.id === selectedId)) {
    return selectedId;
  }
  return items[0]?.id ?? null;
}

// getErrorMessage 把未知异常统一转换为可读提示语。
function getErrorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim() ? error.message : '操作失败，请稍后再试';
}

// getAssetCopyText 读取文字资产的复制内容并在空文本时回退标题。
function getAssetCopyText(asset: Asset): string {
  return asset.textContent?.trim() ? asset.textContent : asset.title;
}

// replaceAsset 用最新的资产内容覆盖列表中的旧项并保持顺序不变。
function replaceAsset(items: Asset[], asset: Asset): Asset[] {
  return items.map((item) => (item.id === asset.id ? asset : item));
}
