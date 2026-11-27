import { create } from 'zustand';
import { removeRefTagByAssetId } from '../utils/refTagUtils';
import { userStorage } from '@/shared/utils/userScopedStorage';
import { useGenerateProjectStore } from './generateProjectStore';
import type {
  GenerateMode,
  GenerateRecord,
  GenerateResult,
  GenerateSize,
  ReferenceAsset,
  ReferenceType,
  SessionContent,
  VideoReferenceMode,
} from '../types';

/** 模型 supports 未配置时各类型参考的缺省上限（保持旧行为：图9/视频3/音频3） */
const REFERENCE_FALLBACK_MAX: Record<ReferenceType, number> = {
  image: 9,
  video: 3,
  audio: 3,
};

/**
 * 从当前草稿所选模型的 supports 读取某类型参考的最大数量（配置驱动）。
 * 如 Seedance 2.5：图 30 / 视频 10 / 音频 10；Seedance 2.0：图 9 / 视频 3 / 音频 3。
 */
export function getReferenceMaxCount(
  mode: GenerateMode,
  modelId: string,
  type: ReferenceType,
): number {
  const { imageModels, videoModels } = useGenerateProjectStore.getState();
  const models = mode === 'video' ? videoModels : imageModels;
  const supports = models.find((m) => m.id === modelId)?.supports as
    | Record<string, unknown>
    | undefined;
  const key =
    type === 'image'
      ? 'reference_image_max_count'
      : type === 'video'
        ? 'reference_video_max_count'
        : 'reference_audio_max_count';
  return (supports?.[key] as number) ?? REFERENCE_FALLBACK_MAX[type];
}

/** 提示词编辑器草稿（跨会话保留） */
export interface GenerateDraft {
  prompt: string;
  mode: GenerateMode;
  aspectRatio: string;
  model: string;
  count: number;
  references: ReferenceAsset[];
  /** 分辨率：图片 1k/2k/4k，视频 720p */
  resolution: string;
  /** 视频：时长（秒） */
  duration: number;
  /** 视频：参考模式 */
  referenceMode: VideoReferenceMode;
  /** 图片：自定义尺寸 */
  size: GenerateSize;
  /** 视频：首帧资产 ID（首尾帧模式） */
  firstFrameAssetId?: string;
  /** 视频：尾帧资产 ID（首尾帧模式） */
  lastFrameAssetId?: string;
}

/** 单个会话的草稿（图片/视频各一个 slot + 最后使用的模式） */
interface SessionDrafts {
  image: GenerateDraft;
  video: GenerateDraft;
  lastMode: GenerateMode;
}

interface SessionState {
  sessionId: string | null;
  /** 记录流（正序：旧的在上，新的在下） */
  records: GenerateRecord[];
  isGenerating: boolean;
  /** 当前激活草稿（指向 imageDraft 或 videoDraft 之一） */
  draft: GenerateDraft;
  /** 图片模式独立草稿（切换到视频时保留，切回不丢失） */
  imageDraft: GenerateDraft;
  /** 视频模式独立草稿 */
  videoDraft: GenerateDraft;
  /** 按 sessionId 隔离的草稿（每个会话独立输入框内容） */
  draftsBySession: Record<string, SessionDrafts>;
  /** assetId -> { url, data } 解析缓存（record 加载后填充，组件显示用） */
  assetUrlMap: Record<string, { url: string; data?: Record<string, any> }>;
  /** assetId -> 合规检查状态（seedance：checking/success/failed） */
  complianceStatus: Record<string, 'checking' | 'success' | 'failed'>;

  setSession: (sid: string) => void;
  reset: () => void;
  /** 用户确定后从用户隔离存储重载草稿（模块加载时 userId 可能未就绪，需在页面挂载时补读） */
  hydrateDrafts: () => void;
  loadContent: (data: { content: SessionContent }) => void;
  appendRecord: (r: GenerateRecord) => void;
  replaceRecord: (tempId: string, real: GenerateRecord) => void;
  removeRecord: (recordId: string) => void;
  updateResult: (
    recordId: string,
    resultId: string,
    patch: Partial<GenerateResult>,
  ) => void;
  setGenerating: (b: boolean) => void;
  setDraft: (patch: Partial<GenerateDraft>) => void;
  /** 切换图片/视频模式：加载对应独立草稿，互不覆盖 */
  switchMode: (mode: GenerateMode) => void;
  setSize: (patch: Partial<GenerateSize>) => void;
  addReference: (asset: ReferenceAsset) => void;
  removeReference: (index: number) => void;
  replaceReference: (index: number, asset: ReferenceAsset) => void;
  setFirstFrame: (url: string) => void;
  removeFirstFrame: () => void;
  setLastFrame: (url: string) => void;
  removeLastFrame: () => void;
  /** 合并 assetId -> { url, data } 解析结果到缓存 */
  setAssetUrls: (
    map: Record<string, { url: string; data?: Record<string, any> }>,
  ) => void;
  /** 设置某 assetId 的合规检查状态 */
  setComplianceStatus: (
    assetId: string,
    status: 'checking' | 'success' | 'failed',
  ) => void;
}

const LS_IMAGE = 'generate_draft_image';
const LS_VIDEO = 'generate_draft_video';
const LS_LAST_MODE = 'generate_draft_mode'; // 最后使用的生成模式（刷新后据此恢复 image/video 草稿）

/** 图片模式默认草稿 */
const IMAGE_DEFAULT: GenerateDraft = {
  prompt: '',
  mode: 'image',
  aspectRatio: '1:1',
  model: '',
  count: 1,
  references: [],
  resolution: '1k',
  duration: 5,
  referenceMode: 'references',
  size: { w: 1328, h: 1328, lock: true },
};

/** 视频模式默认草稿 */
const VIDEO_DEFAULT: GenerateDraft = {
  prompt: '',
  mode: 'video',
  aspectRatio: '16:9',
  model: '',
  count: 1,
  references: [],
  resolution: '720p',
  duration: 5,
  referenceMode: 'references',
  size: { w: 1328, h: 1328, lock: true },
};

function loadSlot(key: string, def: GenerateDraft): GenerateDraft {
  try {
    const raw = userStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<GenerateDraft>;
      return {
        ...def,
        ...parsed,
        size: { ...def.size, ...(parsed.size ?? {}) },
      };
    }
  } catch {
    // 解析失败回退默认
  }
  return def;
}

function saveSlot(key: string, d: GenerateDraft): void {
  try {
    userStorage.setItem(key, JSON.stringify(d));
  } catch {
    // 忽略配额异常
  }
}

/** 读取最后使用的生成模式（刷新后据此恢复 image/video 草稿） */
function loadLastMode(): GenerateMode {
  try {
    const m = userStorage.getItem(LS_LAST_MODE);
    if (m === 'image' || m === 'video') return m;
  } catch {
    // 解析失败回退默认
  }
  return 'image';
}

function saveLastMode(mode: GenerateMode): void {
  try {
    userStorage.setItem(LS_LAST_MODE, mode);
  } catch {
    // 忽略配额异常
  }
}

/** 按 sessionId 加载该会话的草稿（无存储则返回空默认，用于新建会话重置） */
function loadSessionDrafts(sid: string): SessionDrafts {
  try {
    const raw = userStorage.getItem(`generate_draft_${sid}`);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SessionDrafts>;
      return {
        image: { ...IMAGE_DEFAULT, ...parsed.image, size: { ...IMAGE_DEFAULT.size, ...(parsed.image?.size ?? {}) } },
        video: { ...VIDEO_DEFAULT, ...parsed.video, size: { ...VIDEO_DEFAULT.size, ...(parsed.video?.size ?? {}) } },
        lastMode: parsed.lastMode === 'video' ? 'video' : 'image',
      };
    }
  } catch {
    // 解析失败回退默认
  }
  return { image: { ...IMAGE_DEFAULT }, video: { ...VIDEO_DEFAULT }, lastMode: 'image' };
}

/** 按 sessionId 持久化该会话的草稿 */
function saveSessionDrafts(sid: string, d: SessionDrafts): void {
  try {
    userStorage.setItem(`generate_draft_${sid}`, JSON.stringify(d));
  } catch {
    // 忽略配额异常
  }
}

export const useGenerateSessionStore = create<SessionState>((set, get) => ({
  sessionId: null,
  records: [],
  isGenerating: false,
  imageDraft: loadSlot(LS_IMAGE, IMAGE_DEFAULT),
  videoDraft: loadSlot(LS_VIDEO, VIDEO_DEFAULT),
  draft: loadLastMode() === 'video'
    ? loadSlot(LS_VIDEO, VIDEO_DEFAULT)
    : loadSlot(LS_IMAGE, IMAGE_DEFAULT),
  draftsBySession: {},
  assetUrlMap: {},
  complianceStatus: {},

  setSession: (sid) => {
    // 加载该会话的独立草稿（无存储则空默认 -> 新建会话重置；有存储则载入 -> 切回原会话恢复）
    const drafts = loadSessionDrafts(sid);
    const cur = drafts.lastMode === 'video' ? drafts.video : drafts.image;
    set({
      sessionId: sid,
      draft: { ...cur },
      draftsBySession: { ...get().draftsBySession, [sid]: drafts },
    });
  },

  reset: () => set({ sessionId: null, records: [], isGenerating: false }),

  /**
   * 用户确定后从用户隔离存储重载草稿。
   * store 在模块加载时初始化，此时 authStore.init 可能尚未完成、userId 为 null，
   * userStorage 会用 guest 前缀读取而拿不到已登录用户的草稿。由 GeneratePage
   * 在挂载时（AuthLoadingGuard 已确保 member 就绪）调用一次，用真实用户前缀补读。
   */
  hydrateDrafts: () => {
    const sid = get().sessionId;
    if (sid) {
      // 已进入会话：加载该会话独立草稿
      const drafts = loadSessionDrafts(sid);
      set({
        draft: drafts.lastMode === 'video' ? { ...drafts.video } : { ...drafts.image },
        draftsBySession: { ...get().draftsBySession, [sid]: drafts },
      });
      return;
    }
    // 无会话：加载全局默认草稿（向后兼容）
    const imageDraft = loadSlot(LS_IMAGE, IMAGE_DEFAULT);
    // 视频模式不支持选择数量，固定 1 个（覆盖旧草稿可能保存的 count）
    const videoDraft = { ...loadSlot(LS_VIDEO, VIDEO_DEFAULT), count: 1 };
    const mode = loadLastMode();
    set({
      imageDraft,
      videoDraft,
      draft: mode === 'video' ? videoDraft : imageDraft,
    });
  },

  loadContent: ({ content }) => set({ records: content?.records ?? [] }),

  appendRecord: (r) => set({ records: [...get().records, r] }),

  /** 用真实记录替换临时（pending）记录，保留原顺序 */
  replaceRecord: (tempId, real) =>
    set({
      records: get().records.map((rec) =>
        rec.id === tempId ? real : rec,
      ),
    }),

  /** 删除单条记录（前端本地移除，调用方需自行调 API） */
  removeRecord: (recordId: string) =>
    set({
      records: get().records.filter((r) => r.id !== recordId),
    }),

  updateResult: (recordId, resultId, patch) =>
    set({
      records: get().records.map((rec) =>
        rec.id !== recordId
          ? rec
          : {
              ...rec,
              results: rec.results.map((rr) =>
                rr.id !== resultId ? rr : { ...rr, ...patch },
              ),
            },
      ),
    }),

  setGenerating: (b) => set({ isGenerating: b }),

  setDraft: (patch) => {
    const cur = get().draft;
    const sid = get().sessionId;
    if (!sid) {
      // 无会话 fallback：写入全局 slot（向后兼容）
      const base =
        patch.mode && patch.mode !== cur.mode
          ? patch.mode === 'image'
            ? get().imageDraft
            : get().videoDraft
          : cur;
      const next = { ...base, ...patch };
      if (next.mode === 'image') {
        saveSlot(LS_IMAGE, next);
        set({ draft: next, imageDraft: next });
      } else {
        next.count = 1;
        saveSlot(LS_VIDEO, next);
        set({ draft: next, videoDraft: next });
      }
      saveLastMode(next.mode);
      return;
    }
    // 有会话：写入该会话独立草稿
    const drafts = get().draftsBySession[sid] ?? loadSessionDrafts(sid);
    const base =
      patch.mode && patch.mode !== cur.mode
        ? patch.mode === 'image'
          ? drafts.image
          : drafts.video
        : cur;
    const next = { ...base, ...patch };
    if (next.mode === 'image') {
      drafts.image = next;
    } else {
      // 视频模式不支持选择数量，固定生成 1 个
      next.count = 1;
      drafts.video = next;
    }
    drafts.lastMode = next.mode;
    saveSessionDrafts(sid, drafts);
    set({ draft: next, draftsBySession: { ...get().draftsBySession, [sid]: drafts } });
  },

  switchMode: (mode) => {
    const sid = get().sessionId;
    if (!sid) {
      // 无会话 fallback：全局 slot
      saveLastMode(mode);
      const target = mode === 'image' ? get().imageDraft : get().videoDraft;
      set({ draft: { ...target, mode } });
      return;
    }
    // 有会话：切换该会话的独立草稿 slot（当前模式草稿已由 setDraft 同步保存）
    const drafts = get().draftsBySession[sid] ?? loadSessionDrafts(sid);
    drafts.lastMode = mode;
    saveSessionDrafts(sid, drafts);
    const target = mode === 'image' ? drafts.image : drafts.video;
    set({ draft: { ...target, mode }, draftsBySession: { ...get().draftsBySession, [sid]: drafts } });
  },

  setSize: (patch) => {
    const d = get().draft;
    get().setDraft({ size: { ...d.size, ...patch } });
  },

  addReference: (asset) => {
    const d = get().draft;
    // 按类型上限：与当前模型 supports 配置联动（视频首尾帧不走 references）
    const sameTypeCount = d.references.filter((r) => r.type === asset.type).length;
    if (sameTypeCount >= getReferenceMaxCount(d.mode, d.model, asset.type)) return;
    get().setDraft({ references: [...d.references, asset] });
  },

  removeReference: (index) => {
    const d = get().draft;
    const ref = d.references[index];
    if (!ref) return;
    get().setDraft({
      references: d.references.filter((_, i) => i !== index),
      prompt: removeRefTagByAssetId(d.prompt, ref.assetId),
    });
  },

  replaceReference: (index, asset) => {
    const d = get().draft;
    const next = [...d.references];
    next[index] = asset;
    get().setDraft({ references: next });
  },

  setFirstFrame: (assetId) => get().setDraft({ firstFrameAssetId: assetId }),
  removeFirstFrame: () => get().setDraft({ firstFrameAssetId: undefined }),
  setLastFrame: (assetId) => get().setDraft({ lastFrameAssetId: assetId }),
  removeLastFrame: () => get().setDraft({ lastFrameAssetId: undefined }),
  setAssetUrls: (map) =>
    set({ assetUrlMap: { ...get().assetUrlMap, ...map } }),
  setComplianceStatus: (assetId, status) =>
    set({
      complianceStatus: { ...get().complianceStatus, [assetId]: status },
    }),
}));
