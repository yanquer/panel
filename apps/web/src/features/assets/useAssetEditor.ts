// 资产编辑状态文件用于管理详情区草稿、脏状态和保存参数，解决列表状态与编辑状态耦合过深的问题。
import { useCallback, useState } from 'react';
import type { Asset, UpdateAssetInput } from '../../api/types';

interface AssetDraft {
  title: string;
  content: string;
}

interface UseAssetEditorResult {
  draft: AssetDraft;
  dirty: boolean;
  isSnippet: boolean;
  reset: () => void;
  save: () => Promise<Asset | null>;
  setContent: (content: string) => void;
  setTitle: (title: string) => void;
}

// useAssetEditor 管理当前选中资产的编辑草稿与保存载荷。
export function useAssetEditor(asset: Asset | null, onSave: (assetId: string, input: UpdateAssetInput) => Promise<Asset>): UseAssetEditorResult {
  const baseDraft = createDraft(asset);
  const [changes, setChanges] = useState<Partial<AssetDraft>>({});
  const draft = { title: changes.title ?? baseDraft.title, content: changes.content ?? baseDraft.content };
  const dirty = hasDraftChanges(baseDraft, draft);
  const isSnippet = asset?.kind === 'snippet';

  const setTitle = useCallback((title: string) => {
    setChanges(current => ({ ...current, title: title === baseDraft.title ? undefined : title }));
  }, [baseDraft.title]);

  const setContent = useCallback((content: string) => {
    setChanges(current => ({ ...current, content: content === baseDraft.content ? undefined : content }));
  }, [baseDraft.content]);

  const reset = useCallback(() => {
    setChanges({});
  }, []);

  const save = useCallback(async () => {
    if (!asset) {
      return null;
    }
    const saved = await onSave(asset.id, createSaveInput(asset, draft));
    setChanges({});
    return saved;
  }, [asset, draft, onSave]);

  return { draft, dirty, isSnippet, reset, save, setContent, setTitle };
}

// createDraft 根据当前资产生成详情区默认草稿值。
function createDraft(asset: Asset | null): AssetDraft {
  return { title: asset?.title ?? '', content: asset?.textContent ?? '' };
}

// hasDraftChanges 判断当前草稿是否相对初始值发生了修改。
function hasDraftChanges(baseDraft: AssetDraft, draft: AssetDraft): boolean {
  return baseDraft.title !== draft.title || baseDraft.content !== draft.content;
}

// createSaveInput 把详情区草稿转换为编辑接口所需的请求体。
function createSaveInput(asset: Asset, draft: AssetDraft): UpdateAssetInput {
  return asset.kind === 'snippet' && draft.content !== (asset.textContent ?? '') ? { title: draft.title, content: draft.content } : { title: draft.title };
}
