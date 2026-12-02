/**
 * 图片任务断点续传/重试（任务面板「重试」按钮的回调实现）
 *
 * 背景:图片生成已全面异步化(道具/场景走 image-processing async 入队,角色本就走 Bull)。
 * 前端超时/刷新不等于任务停止——服务器端仍在跑。本模块实现三级降级(对齐视频任务语义):
 *   1. metadata.jobId 存在 → 查 Bull 任务:completed 取产物写回 workflowStore(不重复计费);
 *      active/waiting → 续轮询到完成再写回;
 *      failed/记录被清理 → 降二级;
 *   2. 按 metadata.kind 调原 store 生成方法重新提交(重新计费,用户显式点击)。
 *
 * 写回 store 是本模块相对既有 canRetryComfyImage 的关键增量:后者只结算任务卡,
 * 道具/场景卡片会永远转圈。写回上下文(kind/targetId/index)由 store 提交时写入
 * addTask metadata(localStorage + llm_tasks 双持久化,刷新后仍可用)。
 */
import { useWorkflowStore } from './workflowStore';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import type { TaskEntry } from '@/shared/stores/taskQueueStore';
import { pollJobStatus } from '../api/aiJobApi';
import { loggedFetch } from '@/shared/config/api';
import { saveWorkflowStateToLocal } from '../utils/workflowUtils';
import { sheetAssetIdFromResponse } from '../utils/characterSheet';
import { message } from '../../../../../shared/utils/message';

/** 从 Bull job result 提取图片 URL 列表(Bull result = 处理器 return 值) */
function extractImages(data: any): string[] {
  if (!data) return [];
  const inner = data.data ?? data; // generate-image 处理器包了一层 {success,data,duration}
  const raw = inner.images || inner.avatarUrls || inner.fullBodyUrls;
  const urls = (Array.isArray(raw) ? raw : []).filter((u: any) => typeof u === 'string' && !!u);
  if (urls.length > 0) return urls;
  // 单图形态(fullbody/portrait/regenerate-view)
  if (typeof inner.imageUrl === 'string' && inner.imageUrl) return [inner.imageUrl];
  return [];
}

/** 从 Bull job result 提取资产 ID 列表 */
function extractAssetIds(data: any): string[] {
  if (!data) return [];
  const inner = data.data ?? data;
  const raw = inner.assetIds || inner.avatarAssetIds || inner.fullBodyAssetIds;
  if (Array.isArray(raw)) return raw;
  if (inner.imageAssetId) return [inner.imageAssetId];
  if (inner.assetId) return [inner.assetId];
  return [];
}

/** 持久化(对齐各 store 的 saveWorkflowStateToLocal 调用形态) */
function persist() {
  const state = useWorkflowStore.getState();
  const projectId = state.currentProjectId || 'default';
  const episodeNumber = state.currentEpisodeNumber ?? 1;
  try {
    saveWorkflowStateToLocal(projectId, episodeNumber, { ...state });
  } catch (e) {
    console.warn('[imageResume] 本地持久化失败(非阻塞):', e);
  }
}

/** 从 Bull job result 提取实际产出的设定图版式（views/portrait/regenerate-view 三种形态） */
function extractSheetLayout(data: any): string | undefined {
  if (!data) return undefined;
  const inner = data.data ?? data;
  return inner?.sheetLayout ?? inner?.portraitSheetLayouts?.[0] ?? undefined;
}

/** 按 kind 把产物写回 workflowStore;返回是否成功识别 */
function writebackByKind(kind: string, meta: any, urls: string[], assetIds: string[], data?: any): boolean {
  const store = useWorkflowStore;
  switch (kind) {
    case 'prop-image': {
      const { propId, index } = meta;
      store.setState((state: any) => ({
        props: (state.props || []).map((p: any) => {
          if (p.id !== propId) return p;
          const imageUrls = [...(p.imageUrls || [])];
          const imageAssetIds = [...(p.imageAssetIds || [])];
          if (index != null) {
            imageUrls[index] = urls[0];
            imageAssetIds[index] = assetIds[0] || '';
          } else {
            urls.forEach((u, i) => {
              imageUrls[i] = u;
              imageAssetIds[i] = assetIds[i] || '';
            });
          }
          return { ...p, imageUrls, imageAssetIds, isGenerating: false };
        }),
      }));
      persist();
      return true;
    }
    case 'scene-image': {
      const { sceneId } = meta;
      store.setState((state: any) => ({
        scenes: (state.scenes || []).map((s: any) => {
          if (s.id !== sceneId) return s;
          // 按**槽位下标增量写回**（补齐空位），不能整体替换数组——
          // 恢复的任务只产出本次的 1~N 张（如正面），整体替换会把
          // 其它视角槽位（左侧/右侧/背面）已有的图吞掉
          const imageUrls = [...(s.imageUrls || [])];
          const imageAssetIds = [...(s.imageAssetIds || [])];
          urls.forEach((u, i) => {
            while (imageUrls.length <= i) imageUrls.push('');
            while (imageAssetIds.length <= i) imageAssetIds.push('');
            imageUrls[i] = u;
            imageAssetIds[i] = assetIds[i] || '';
          });
          return { ...s, imageUrls, imageAssetIds, isGenerating: false };
        }),
      }));
      persist();
      return true;
    }
    case 'scene-view': {
      const { sceneId, index } = meta;
      store.setState((state: any) => ({
        scenes: (state.scenes || []).map((s: any) => {
          if (s.id !== sceneId) return s;
          const imageUrls = [...(s.imageUrls || [])];
          const imageAssetIds = [...(s.imageAssetIds || [])];
          // 槽位下标可能高于当前数组长度（如直接恢复"背面"=3）⇒ 空串补齐，
          // 避免稀疏数组空洞落库成 null（与 regenerateSceneImage 的 '' 占位同口径）
          while (imageUrls.length <= index) imageUrls.push('');
          while (imageAssetIds.length <= index) imageAssetIds.push('');
          imageUrls[index] = urls[0];
          imageAssetIds[index] = assetIds[0] || '';
          return { ...s, imageUrls, imageAssetIds, isGenerating: false };
        }),
      }));
      persist();
      return true;
    }
    case 'character-avatar': {
      const { characterId } = meta;
      store.setState((state: any) => ({
        characters: (state.characters || []).map((c: any) =>
          c.id === characterId
            ? {
                ...c,
                isGeneratingAvatar: false,
                avatarImages: urls.map((url, i) => ({
                  assetId: assetIds[i] || '',
                  imageUrl: url,
                  name: '头像',
                  isPortrait: true,
                })),
                currentAvatarIndex: 0,
                avatarSource: 'generated',
              }
            : c,
        ),
      }));
      persist();
      return true;
    }
    case 'character-views': {
      const { characterId } = meta;
      store.setState((state: any) => ({
        characters: (state.characters || []).map((c: any) =>
          c.id === characterId
            ? {
                ...c,
                multiViewImages: urls.map((url, i) => {
                  // 设定图标记以任务回传的实际版式为准（刷新恢复与在线生成同口径）
                  const sheetAssetId = sheetAssetIdFromResponse(extractSheetLayout(data), assetIds[i]);
                  return {
                    assetId: assetIds[i] || '',
                    imageUrl: url,
                    name: c.multiViewImages?.[i]?.name || `多视图${i + 1}`,
                    ...(sheetAssetId ? { sheetAssetId } : {}),
                  };
                }),
              }
            : c,
        ),
      }));
      persist();
      return true;
    }
    case 'character-fullbody': {
      const { characterId, index } = meta;
      store.setState((state: any) => ({
        characters: (state.characters || []).map((c: any) => {
          if (c.id !== characterId) return c;
          const fullBodyImages = [...(c.fullBodyImages || [])];
          const sheetAssetId = sheetAssetIdFromResponse(extractSheetLayout(data), assetIds[0]);
          fullBodyImages[index] = {
            ...(fullBodyImages[index] || {}),
            imageUrl: urls[0],
            assetId: assetIds[0] || '',
            name: fullBodyImages[index]?.name || `形象照${(index ?? 0) + 1}`,
            // 经典版式显式置 undefined，清除残留标记
            sheetAssetId,
          };
          return { ...c, fullBodyImages };
        }),
      }));
      persist();
      return true;
    }
    default:
      return false;
  }
}

/** 二级降级:按 kind 重新提交(复用原 store 方法,自带积分预检与写回) */
async function resubmitByKind(task: TaskEntry, meta: any): Promise<boolean> {
  const store = useWorkflowStore.getState() as any;
  switch (meta.kind) {
    case 'prop-image':
      if (meta.index != null) await store.regeneratePropImage?.(meta.propId, meta.index);
      else await store.generatePropImages?.(meta.propId);
      return true;
    case 'scene-image':
      await store.generateSceneImages?.(meta.sceneId);
      return true;
    case 'scene-view':
      await store.regenerateSceneImage?.(meta.sceneId, meta.index);
      return true;
    case 'character-avatar':
      await store.generateAvatar?.(meta.characterId);
      return true;
    case 'character-avatar-variant':
      await store.generateAgeVariantAvatar?.(meta.characterId);
      return true;
    case 'character-views':
      await store.generateCharacterViews?.(meta.characterId);
      return true;
    case 'character-fullbody':
      await store.regenerateFullBody?.(meta.characterId, meta.index ?? 0, false);
      return true;
    default:
      return false;
  }
}

/**
 * 图片任务重试入口(注册为 retryImageTaskHandler)。
 * 返回 true 表示已接管(取回/续等/重投);false 表示无法处理。
 *
 * opts.auto = 刷新自动恢复路径（recoverOrphanQueueTasks / recoverInterruptedTasks 委托）：
 *   - 静默（不打 message 弹窗，页面加载时批量恢复会弹爆）;
 *   - 任务失败/记录缺失时**不重新提交**——二级重投会重复计费，自动路径不经用户确认不允许。
 */
export async function retryImageTask(
  task: TaskEntry,
  opts?: { auto?: boolean },
): Promise<boolean> {
  const auto = opts?.auto === true;
  const notify = {
    success: (msg: string) => (auto ? console.log(`[imageResume:auto] ${msg}`) : message.success(msg)),
    info: (msg: string) => (auto ? console.log(`[imageResume:auto] ${msg}`) : message.info(msg)),
    warning: (msg: string) => (auto ? console.warn(`[imageResume:auto] ${msg}`) : message.warning(msg)),
    error: (msg: string) => (auto ? console.error(`[imageResume:auto] ${msg}`) : message.error(msg)),
  };
  const meta: any = task.metadata || {};
  const { updateTask, completeTask, incrementPollCount } = useTaskQueueStore.getState();
  const jobId = meta.jobId;

  // 一级:凭 Bull jobId 取回/续等(不重复计费)
  if (jobId) {
    try {
      const resp = await loggedFetch(`/api/creator/queue/job/${jobId}`, { source: 'api-request' });
      const body = await resp.json().catch(() => ({}));
      const json = body?.data ?? {};
      if (resp.ok && json?.success) {
        const job = json.data;
        if (job.state === 'completed') {
          const urls = extractImages(job.result);
          if (urls.length === 0) {
            notify.warning('任务已完成但未解析出图片,请重新生成');
            return true;
          }
          const assetIds = extractAssetIds(job.result);
          if (!writebackByKind(meta.kind, meta, urls, assetIds, job.result)) {
            notify.warning('该任务类型的写回暂不支持,请重新生成');
            return true;
          }
          completeTask(task.id, { imageUrls: urls });
          notify.success('已取回图片并写回');
          return true;
        }
        if (job.state === 'active' || job.state === 'waiting' || job.state === 'delayed') {
          // 服务器仍在生成:续轮询到完成再写回
          updateTask(task.id, { status: 'polling', error: undefined });
          const pollResult = await pollJobStatus<any>(jobId, {
            taskEntryId: task.id,
            interval: 3000,
            maxWaitTime: 60 * 60 * 1000,
            onPoll: () => incrementPollCount(task.id),
          });
          if (!pollResult.success) {
            useTaskQueueStore.getState().failTask(task.id, pollResult.error || '执行失败');
            notify.error(pollResult.error || '图片生成失败');
            return true;
          }
          const urls = extractImages(pollResult.data);
          const assetIds = extractAssetIds(pollResult.data);
          if (urls.length > 0 && writebackByKind(meta.kind, meta, urls, assetIds, pollResult.data)) {
            completeTask(task.id, { imageUrls: urls });
            notify.success('图片生成成功');
          } else {
            completeTask(task.id, pollResult.data ?? {});
          }
          return true;
        }
        // failed 落到二级重投（auto 模式不允重投，判死收尾）
      }
    } catch (e: any) {
      console.warn('[imageResume] 查询 Bull 任务失败,转重新提交:', e?.message || e);
    }
  }

  // auto 模式终点：任务失败/记录缺失只允许判死，禁止自动重投（避免重复计费）
  if (auto) {
    const latest = useTaskQueueStore.getState().tasks.find((t) => t.id === task.id);
    if (latest && (latest.status === 'failed' || latest.status === 'polling' || latest.status === 'running')) {
      useTaskQueueStore.getState().failTask(task.id, '任务已失败（自动恢复不重投，可手动点重试重新生成）');
    }
    return true;
  }

  // 二级:重新提交(重新计费)
  if (meta.kind) {
    const ok = await resubmitByKind(task, meta);
    if (ok) {
      message.info('已重新提交生成任务');
      return true;
    }
  }
  message.warning('该任务缺少重试所需信息,请手动重新生成');
  return false;
}
