/**
 * workflowStore.ownership.ts —— 项目归属判定与串台防护（公共函数）
 *
 * 背景（串台事故链）：
 * 切/新建项目时，内存里可能还残留着上一个项目的 musicPrompts / audioAssets /
 * characters / scenes / episodes。若把残留当成新项目的数据继续用，或在写入时把
 * 残留「重新盖章」成当前项目，就会出现「新建项目里看到/保存了上一个项目的音乐
 * 提示词」这类串台事故。
 *
 * 这里提供两份公共能力：
 * - isProjectSwitched()：判定「载入的载荷是否来自另一个项目」（载入点用）
 * - stripForeignMusicPrompts()：写入前剔除「属于别的项目」的音乐提示词（写路径用）
 *
 * 三条写路径（本地缓存 persist / 服务端保存 sync.save / beforeunload 备份）
 * 与两个载入点（缓存载入 / 服务端载入）统一用这里的实现，避免各处各写各的
 * 而漏掉某条路径 —— 上一次修复就栽在「校验只做了一半」上。
 */
import type { MusicPromptItemRecord, MusicPromptProjectState } from '@/shared/types/index';

/** 空的音乐提示词状态（项目切换时的默认值） */
export const EMPTY_MUSIC_PROMPTS: MusicPromptProjectState = { styleAxis: '', items: [] };

/**
 * 判定「载入的载荷是否来自另一个项目」（= 项目切换）
 *
 * 规则（与前端串台修复口径一致）：
 * - 载荷自带的项目 id 与 store 当前项目 id 不一致 → 视为切换
 * - 载荷没带归属但 store 有项目 → 视为切换（保守：宁可不用残留，也不误用）
 * - store 还没有项目（或只有占位 default）→ 内存里没有别项目的残留 → 不算切换
 *
 * 载入点怎么拿「载荷归属」：缓存按缓存键取、服务端按 project_id 取，
 * **载荷的归属就是本次请求的项目 id**；万一载荷自己带了 projectId /
 * projectAssets.projectId 且与当前项目不符，resolveLoadedMusicPrompts 会把它丢掉。
 *
 * @param payloadProjectId 载荷自带的归属项目 id（载荷没带时传 undefined）
 * @param storeProjectId 载入前 store 里的当前项目 id
 */
export function isProjectSwitched(
  payloadProjectId?: string | null,
  storeProjectId?: string | null,
): boolean {
  const payload = (payloadProjectId ?? '').trim();
  const store = (storeProjectId ?? '').trim();
  // store 里还没有项目（或只有占位 default）→ 内存里没有别项目的残留
  if (!store || store === 'default') return false;
  // 载荷没带归属但 store 有 → 无法确认同源 → 保守判定为切换
  if (!payload) return true;
  return payload !== store;
}

/**
 * 判定「内存里的音乐提示词是否属于别的项目」（= 残留归属）
 *
 * @param owner 音乐提示词自带的归属项目 id
 * @param currentProjectId 当前所在项目 id
 */
export function isForeignMusicPrompts(
  owner?: string | null,
  currentProjectId?: string | null,
): boolean {
  const o = (owner ?? '').trim();
  const cur = (currentProjectId ?? '').trim();
  if (!o || !cur || cur === 'default') return false;
  return o !== cur;
}

/**
 * 写入前剔除「属于别的项目」的音乐提示词（归属校验）
 *
 * 用法：把 extractProjectData(state) 的结果传进来 + 目标项目 id，
 *      命中外来归属时**就地删除** musicPrompts 字段（不写入别项目的数据）。
 *
 * @param payload 待写入的项目数据载荷（**会被就地修改**）
 * @param currentProjectId 本次写入的目标项目 id
 * @returns true = 已剔除（载荷被修改）
 */
export function stripForeignMusicPrompts(
  payload: Record<string, any> | null | undefined,
  currentProjectId?: string | null,
): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const owner = (payload.musicPrompts as any)?.projectId;
  if (!isForeignMusicPrompts(owner, currentProjectId)) return false;
  console.warn(
    `[归属校验] 音乐提示词属于项目 ${owner}，当前项目 ${currentProjectId}，本次写入剔除`,
  );
  delete payload.musicPrompts;
  return true;
}

/**
 * 载入时取值：**载荷优先**；载荷没有时按归属决定
 *
 * @param loaded 载荷里的值（undefined/null 表示载荷没带）
 * @param projectChanged 是否项目切换
 * @param prev 内存里（切换前）的值
 * @param emptyValue 切换时应使用的默认值
 */
export function resolveLoadedValue<T>(
  loaded: T | undefined | null,
  projectChanged: boolean,
  prev: T | undefined,
  emptyValue: T,
): T {
  if (loaded !== undefined && loaded !== null) return loaded;
  // 项目切换 → 不沿用上一个项目的残留，用默认值
  if (projectChanged) return emptyValue;
  return prev === undefined || prev === null ? emptyValue : prev;
}

/**
 * 音乐提示词写入的四种结果
 * - normal：正常写入（非外来归属）
 * - drop-items：纯搬运残留 → 丢弃 items，归属保持原值
 * - takeover：整份替换 → 本项目新数据接管归属
 * - keep-ownership：只改基调/参数 → items 与归属都保持原样
 */
export type MusicPromptsWriteAction = 'normal' | 'drop-items' | 'takeover' | 'keep-ownership';

/**
 * 计算「音乐提示词写入后的结果」（归属安全版）
 *
 * 背景（串台根因）：setMusicPrompts / updateMusicPrompt 以前**无条件**把
 * `projectId` 盖成当前项目 —— 内存里残留着别的项目的 items 时，
 * 一次 `setMusicPrompts({styleAxis, items: prev.items})`（persistStyleAxis 就这么做）
 * 就把别的项目的提示词「盖章」成当前项目，归属校验反而通过 ⇒ 真的写进本项目。
 *
 * 这里的规则：**外来归属时绝不重新盖章**，外来数据也进不了本项目。
 */
export function resolveMusicPromptsWrite(
  prev: MusicPromptProjectState | undefined,
  data: Partial<MusicPromptProjectState>,
  currentProjectId: string | undefined,
): { next: MusicPromptProjectState; action: MusicPromptsWriteAction } {
  const base: MusicPromptProjectState = { ...(prev || { styleAxis: '', items: [] }) };
  const prevOwner = (base as any).projectId;
  const cur = (currentProjectId || '').trim();
  const fields = {
    ...(data.styleAxis !== undefined ? { styleAxis: data.styleAxis } : {}),
    ...(data.music !== undefined ? { music: data.music } : {}),
    ...(data.customPrompt !== undefined ? { customPrompt: data.customPrompt } : {}),
  };

  // 非外来归属：正常写入（局部覆盖语义：只覆盖传入的字段）
  if (!isForeignMusicPrompts(prevOwner, currentProjectId)) {
    return {
      action: 'normal',
      next: {
        ...base,
        ...fields,
        ...(data.items !== undefined ? { items: data.items } : {}),
        projectId: cur || undefined,
      } as MusicPromptProjectState,
    };
  }

  // ① 只改基调/参数（没传 items）→ items 与归属都保持原样，**不重新盖章**
  if (data.items === undefined) {
    return {
      action: 'keep-ownership',
      next: { ...base, ...fields, projectId: prevOwner } as MusicPromptProjectState,
    };
  }

  // ② 传入的 items 与内存里的是**同一份**（同一引用）= 纯搬运残留 → 丢弃 items
  if (data.items === base.items) {
    return {
      action: 'drop-items',
      next: { ...base, ...fields, items: [], projectId: prevOwner } as MusicPromptProjectState,
    };
  }

  // ③ 整份替换（新的 items 数组）= 本项目新生成的数据 → 接管归属；
  //    外来条目上的音频指针（音频文件属于别的项目）一并剔除。
  return {
    action: 'takeover',
    next: {
      ...base,
      ...fields,
      items: (data.items || []).map((it: MusicPromptItemRecord) => ({
        ...it,
        audioUrl: undefined,
        coverUrl: undefined,
        duration: undefined,
      })),
      projectId: cur || undefined,
    } as MusicPromptProjectState,
  };
}

/**
 * 载入音乐提示词：载荷优先 + **重新盖章**为当前项目
 *
 * 为什么可以盖章：载荷是**按项目 id 取出来**的，天然属于该项目；
 * 盖章还能让「归属为空的老数据」重新获得归属（否则写不进去）。
 *
 * 但**归属是别的项目**的载荷不采用：老缓存/老行可能被污染过
 * （上个项目的提示词被写进了本项目的缓存键），盖章等于给污染数据背书。
 *
 * 反过来，**内存里的旧值绝不盖章** —— 那正是「残留被重新盖章」的串台根因。
 */
export function resolveLoadedMusicPrompts(
  loaded: any,
  projectId: string,
  projectChanged: boolean,
  prev: any,
): MusicPromptProjectState {
  if (loaded && typeof loaded === 'object') {
    const owner = (loaded as any).projectId;
    if (isForeignMusicPrompts(owner, projectId)) {
      console.warn(
        `[归属校验] 载入的音乐提示词归属项目 ${owner}，当前项目 ${projectId}，已丢弃`,
      );
      return { ...EMPTY_MUSIC_PROMPTS };
    }
    return { ...loaded, projectId } as MusicPromptProjectState;
  }
  const prevOwner = prev?.projectId;
  // 载荷没有：项目切换 → 空值（不沿用上一个项目的残留）
  // 同项目 → 沿用内存里的值；但若它的归属是别的项目（残留），同样不沿用
  if (projectChanged || isForeignMusicPrompts(prevOwner, projectId)) {
    return { ...EMPTY_MUSIC_PROMPTS };
  }
  return (prev ?? { ...EMPTY_MUSIC_PROMPTS }) as MusicPromptProjectState;
}
