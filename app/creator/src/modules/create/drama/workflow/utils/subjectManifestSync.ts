/**
 * subjectManifestSync.ts —— 分集「主体清单」与提示词引用的同步
 *
 * 规则(2026-11-21):提示词里用 `@`(角色) / `#`(场景) / `!`(道具) 引用到的主体,
 * **必须**在本片段的主体清单(episode.subjects)里存在。
 *
 * 为什么(清单是参考图收集的权威名单):
 * - 清单外的角色 → 装配层不给它提交头像/形象照 → 画面里没有锁脸参考(串脸/形象漂移)
 * - 清单外的道具 → `!<ref>` 标签被当成普通分镜附件 → 前置提示词里没有「道具:参考 [图N]」行,
 *   模型不知道那个道具长什么样
 *
 * 口径说明:
 * - 扫描**整个分集**的提示词(所有分镜 + 参考图提示词 + 首尾帧提示词),不只扫当前分镜 ——
 *   清单是分集级的,只扫当前分镜会让别的分镜里的引用漏补;
 * - 扫描文本集与装配层 `subjectStillUsed` 的判定文本集对齐(同一批字段);
 * - **没有主体清单的存量片段不补**:清单一存在,装配层就从「分镜文本兜底反解」切到 IR 路径,
 *   存量片段的收集口径会整体改变(不补才是安全的)。
 */
import type { EpisodeSubjectSpec, Shot } from '@/shared/types/index';
import { useWorkflowStore } from '../stores/workflowStore';
import { collectPromptSubjectRefs, mergeSubjectSpecs } from './promptSubjectRefs';

/** 补全结果 */
export interface SubjectSyncResult {
  /** 补全后的清单 */
  specs: EpisodeSubjectSpec[];
  /** 本次新增的条目(给用户看的提示文案) */
  added: { kind: string; name: string }[];
}

/**
 * 按提示词引用补全本分集的主体清单。
 *
 * @param episodeId 分集 id
 * @param overrides 本次保存**即将写入**的提示词(分镜列表 / 首帧 / 尾帧)——
 *                  必须传,否则清单会按旧文本算(引用刚写进去的主体补不进来)
 * @returns 补全结果;无需补全(或没有主体清单)时返回 null
 */
export function completeEpisodeSubjects(
  episodeId: string,
  overrides?: { shots?: Shot[]; firstFramePrompt?: string; lastFramePrompt?: string },
): SubjectSyncResult | null {
  const state = useWorkflowStore.getState();
  const episode = state.episodes.find((e) => e.id === episodeId);
  const specs = episode?.subjects;
  // 没有主体清单的存量片段:主体由「分镜文本兜底反解」自动得出,不需要补全
  if (!specs || specs.length === 0) return null;

  const shots = overrides?.shots ?? episode?.shots ?? [];
  const text = [
    ...shots.flatMap((s) => [
      s.prompt || '',
      s.referencePrompt || '',
      s.rawReferencePrompt || '',
    ]),
    overrides?.firstFramePrompt ?? episode?.firstFramePrompt ?? '',
    overrides?.lastFramePrompt ?? episode?.lastFramePrompt ?? '',
  ].join('\n');

  const refs = collectPromptSubjectRefs(text, {
    characters: state.characters || [],
    scenes: state.scenes || [],
    props: state.props || [],
  });
  const merged = mergeSubjectSpecs(specs, refs);
  if (merged.added.length === 0) return null;
  return {
    specs: merged.specs,
    added: merged.added.map((r) => ({ kind: r.kind, name: r.name })),
  };
}

/** 补全结果的提示文案(统一口径,避免各处拼法不一) */
export function describeSubjectSync(result: SubjectSyncResult): string {
  return `已自动把 ${result.added.length} 个引用加入主体清单：${result.added
    .map((r) => r.name)
    .join('、')}`;
}
