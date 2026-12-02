/**
 * characterImageHistory.ts — 角色图片生成历史（头像/多视图/形象照）工具
 *
 * 核心语义：
 * - 历史条目 = 被替换前的旧图快照（CharacterImage + snapshotAt），随 characters 持久化；
 * - 覆盖式重生成（后端 proxyUrlOverwriteAsAsset 同名覆盖写回旧资产原地址）会导致
 *   旧 assetId 指向的文件内容被新图覆盖 → 直接引用旧 assetId 的历史条目会「显示成新图」；
 *   故覆盖场景在入历史后**异步复制旧图为独立新资产**，完成后回写条目的 assetId/imageUrl；
 * - 非覆盖替换（上传/拖拽/素材库替换、多视图新建资产生成）旧文件完好，直接引用旧 assetId 即可。
 */
import type { CharacterImage } from '@/shared/types';
import { uploadFile } from './upload';

export type CharacterHistoryKind = 'avatar' | 'views' | 'portrait';

export type CharacterHistoryStore = {
  getState: () => { characters: any[]; currentProjectId?: string | null; currentEpisodeNumber?: number } & Record<string, any>;
  setState: (partial: any) => void;
};

/** 每类历史上限（防止无限膨胀；新的在前，超出截断尾部） */
const MAX_HISTORY_PER_KIND = 20;

const HISTORY_FIELD: Record<CharacterHistoryKind, 'avatarHistory' | 'viewsHistory' | 'portraitHistory'> = {
  avatar: 'avatarHistory',
  views: 'viewsHistory',
  portrait: 'portraitHistory',
};

/** 历史快照上传的子分类（与既有上传目录口径一致） */
const UPLOAD_CATEGORY: Record<CharacterHistoryKind, string> = {
  avatar: 'avatar',
  views: 'fullbody',
  portrait: 'portrait',
};

/** 头像/多视图为项目级资产（episode 0），形象照按当前分集隔离 */
function historyEpisodeNumber(kind: CharacterHistoryKind, currentEpisodeNumber?: number): number {
  return kind === 'portrait' ? currentEpisodeNumber ?? 1 : 0;
}

/**
 * 把旧图快照推入指定角色的历史数组（同步、立即生效，UI 即刻可见）。
 *
 * @param opts.copyWhenOverwritten 旧文件将被本次操作覆盖写（覆盖式重生成/软删除清空）时传 true，
 *        入历史后会异步复制旧图为独立新资产并回写条目；旧文件完好的替换场景不传（直接引用旧 assetId）。
 * @param opts.slotIndex 形象照条目记录来源槽位下标（恢复时优先原位替换）。
 */
export function pushCharacterImageHistory(
  store: CharacterHistoryStore,
  characterId: string,
  kind: CharacterHistoryKind,
  img: CharacterImage | undefined | null,
  opts?: { copyWhenOverwritten?: boolean; slotIndex?: number },
): void {
  if (!img || (!img.imageUrl && !img.assetId)) return;

  const snapshotAt = new Date().toISOString();
  const entry: CharacterImage = {
    ...img,
    isGenerating: false,
    snapshotAt,
    ...(kind === 'portrait' && typeof opts?.slotIndex === 'number' ? { historySlotIndex: opts.slotIndex } : {}),
  };
  const field = HISTORY_FIELD[kind];

  // 同步入历史（同 assetId 已存在则跳过，避免重复快照；超出上限截断尾部）
  store.setState((state: any) => ({
    characters: state.characters.map((c: any) => {
      if (c.id !== characterId) return c;
      const history: CharacterImage[] = c[field] || [];
      if (img.assetId && history.some((h) => h.assetId === img.assetId)) return c;
      return { ...c, [field]: [entry, ...history].slice(0, MAX_HISTORY_PER_KIND) };
    }),
  }));

  // 覆盖场景：异步复制旧图为独立新资产，完成后回写历史条目（fire-and-forget，不阻塞主流程）
  if (opts?.copyWhenOverwritten && img.imageUrl) {
    const projectId = store.getState().currentProjectId;
    if (!projectId || projectId === 'default') return;
    const episodeNumber = historyEpisodeNumber(kind, store.getState().currentEpisodeNumber);
    void copyHistoryImage(img.imageUrl, projectId, episodeNumber, UPLOAD_CATEGORY[kind])
      .then((copied) => {
        if (!copied) return;
        // 回写：按 characterId + 原 assetId 精确匹配本条目（并发快照互不干扰）
        store.setState((state: any) => ({
          characters: state.characters.map((c: any) => {
            if (c.id !== characterId) return c;
            const history: CharacterImage[] = c[field] || [];
            return {
              ...c,
              [field]: history.map((h) =>
                h.snapshotAt === snapshotAt && h.assetId === img.assetId
                  ? { ...h, assetId: copied.assetId || h.assetId, imageUrl: copied.imageUrl }
                  : h,
              ),
            };
          }),
        }));
      })
      .catch((e) => {
        console.warn(`[characterImageHistory] 历史快照复制失败（历史条目保留原 assetId 引用）: ${img.assetId}`, e);
      });
  }
}

/** 拉取旧图并上传为独立新资产（产生全新文件副本，不受后续覆盖写影响） */
async function copyHistoryImage(
  url: string,
  projectId: string,
  episodeNumber: number,
  category: string,
): Promise<{ assetId?: string; imageUrl: string } | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    const ext = (blob.type.split('/')[1] || 'png').split(';')[0];
    const file = new File([blob], `history-${Date.now()}.${ext}`, { type: blob.type || 'image/png' });
    const result = await uploadFile(file, 'drama', category, {
      projectId,
      assetType: 'character_image',
      episodeNumber,
    });
    return { assetId: result.assetId, imageUrl: result.url };
  } catch (e) {
    console.warn('[characterImageHistory] 复制历史快照失败:', e);
    return null;
  }
}
