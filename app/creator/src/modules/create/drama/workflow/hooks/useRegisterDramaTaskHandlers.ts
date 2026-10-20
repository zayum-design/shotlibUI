/**
 * 任务抽屉三个短剧 handler 的注册 hook —— fixes-20261020-11
 *
 * 注册内容：
 *  1. retryVideoTaskHandler：失败视频任务「重试」→ 按片段重新提交生成
 *  2. retryIrTaskHandler：失败 IR 优化条目「重试」→ 重新发起 H3 Context-IR 优化
 *  3. skipVideoTaskHandler：批量运行中条目「跳过」→ 取消远程生成并继续下一任务
 *
 * 挂载点：WorkflowPage（桌面工作流）与 MobileDramaPage（移动端独立路由 /m/drama/:projectId）。
 * 只注册在 WorkflowPage 会让移动端任务抽屉丢失按钮，故抽公共 hook 两端各自调用。
 * 卸载时统一置空，与 InstantCreatePage 的注册/卸载互斥模式一致（不同路由同时只挂一端）。
 */
import { useEffect } from 'react';
import { message } from 'antd';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { isEpisodeInRunningBatchQueue } from '@/modules/create/drama/workflow/stores/workflowStore.batchVideoQueue';

export function useRegisterDramaTaskHandlers() {
  useEffect(() => {
    const tq = useTaskQueueStore.getState();

    // 1) 失败视频任务「重试」：按片段重新提交生成
    tq.setRetryVideoTaskHandler(async (task) => {
      const episodeId = task.metadata?.episodeId as string | undefined;
      if (!episodeId) {
        message.warning('该任务缺少片段信息，无法重试');
        return;
      }
      const ep = useWorkflowStore.getState().episodes.find((e) => e.id === episodeId);
      if (!ep) {
        message.warning('该片段不在当前分集中，请切换到对应分集后重试');
        return;
      }
      await useWorkflowStore.getState().generateEpisodeVideo(episodeId);
    });

    // 2) IR 优化失败条目「重试」：重新发起 H3 Context-IR 提示词优化
    // （在途单飞校验在 retryIrTask 内部做：已有活跃 IR 条目时提示并忽略）
    tq.setRetryIrTaskHandler(async (task) => {
      const episodeId = task.metadata?.episodeId as string | undefined;
      if (!episodeId) {
        message.warning('该任务缺少片段信息，无法重试');
        return;
      }
      await useWorkflowStore.getState().retryIrTask(episodeId);
    });

    // 3) 批量运行中条目「跳过」：取消该片段远程生成并继续下一任务
    tq.setSkipVideoTaskHandler(async (task) => {
      const episodeId = task.metadata?.episodeId as string | undefined;
      if (!episodeId) {
        message.warning('该任务缺少片段信息，无法跳过');
        return;
      }
      if (!isEpisodeInRunningBatchQueue(episodeId)) {
        message.info('该任务不属于正在运行的批量生成队列，无法跳过');
        return;
      }
      useWorkflowStore.getState().cancelEpisodeVideo(episodeId);
      // 瞬态重试等待期补偿：cancelEpisodeVideo 仅在 wasGenerating 时置
      // videoTaskError='已手动取消'，若此刻片段已非生成中且无产物，
      // runQueue 会把该条目归类「生成失败」而非「跳过」——这里补置兜底
      const ep = useWorkflowStore.getState().episodes.find((e) => e.id === episodeId);
      if (ep && !ep.isGenerating && !ep.generatedVideoUrl) {
        console.log(`[skipVideoTask] 瞬态重试等待期补偿: 补置 videoTaskError=已手动取消 episode=${ep.title || episodeId}`);
        useWorkflowStore.setState((state) => ({
          episodes: state.episodes.map((e) =>
            e.id === episodeId ? { ...e, videoTaskError: '已手动取消' } : e,
          ),
        }));
      }
    });

    return () => {
      const tq2 = useTaskQueueStore.getState();
      tq2.setRetryVideoTaskHandler(undefined);
      tq2.setRetryIrTaskHandler(undefined);
      tq2.setSkipVideoTaskHandler(undefined);
    };
  }, []);
}
