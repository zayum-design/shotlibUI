/**
 * 任务抽屉三个短剧 handler 的注册 hook —— fixes-20261020-11
 *
 * 注册内容：
 *  1. retryVideoTaskHandler：失败视频任务「重试」→ 分层恢复：有 taskId 续轮询取结果
 *     （不重新提交/不新计费）→ 仅 jobId 恢复 Bull 轮询 → 皆无才重新提交（fixes-20261020-13）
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
import { retryImageTask } from '@/modules/create/drama/workflow/stores/workflowStore.imageResume';
import { isEpisodeInRunningBatchQueue } from '@/modules/create/drama/workflow/stores/workflowStore.batchVideoQueue';

export function useRegisterDramaTaskHandlers() {
  useEffect(() => {
    const tq = useTaskQueueStore.getState();

    // 1) 失败视频任务「重试」：分层恢复——优先按既有 taskId 续轮询取结果（不重新提交、
    // 不新计费）；纯排队阶段（仅 jobId）恢复 Bull 轮询；两者皆无才真正重新提交。
    // 背景（fixes-20261020-13）：此前一律 generateEpisodeVideo 重新提交，轮询超时/瞬断
    // 的条目远端任务其实还在跑，重试又开一个新任务 = 重复计费且旧任务结果无人收集。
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

      const videoTaskId = task.metadata?.videoTaskId as string | undefined;
      const videoJobId = (task.metadata?.videoJobId || task.metadata?.jobId) as string | undefined;

      // 第一层：已有远端 taskId（提交成功过的条目）→ 续轮询取结果
      if (videoTaskId) {
        const ok = await useWorkflowStore.getState().resumeVideoTaskByTaskId(episodeId, videoTaskId, task.id);
        // 恢复被拒（已有视频/正在生成）时不再回退提交，避免覆盖在途任务
        if (ok) message.info('已按原任务恢复轮询，将继续获取生成结果');
        return;
      }

      // 第二层：仅 Bull 排队阶段标识（从未拿到远端 taskId）→ 恢复 Bull 轮询。
      // resumeBullVideoPolling 的完成写回守卫要求「条目 polling + 片段生成中」，先置好。
      // 例外：job 记录已被清理（上次恢复已报「任务已过期」）时续轮询无意义，直接重提。
      const JOB_EXPIRED_ERROR = '任务已过期（后端任务记录不存在），请重新生成';
      if (videoJobId && task.error !== JOB_EXPIRED_ERROR) {
        useTaskQueueStore.getState().updateTask(task.id, { status: 'polling', error: undefined });
        useWorkflowStore.setState((state) => ({
          episodes: state.episodes.map((e) =>
            e.id === episodeId ? { ...e, isGenerating: true } : e
          ),
        }));
        await useWorkflowStore.getState().resumeBullVideoPolling(task.id, videoJobId, episodeId);
        return;
      }

      // 第三层：从未拿到任何任务标识（提交响应丢失等）→ 重新提交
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
      // 「首帧进 IR」开关（片段级，2026-11-23）：重试必须与视频提交同口径，
      // 否则用基础态入参重跑 → 与随后的提交入参失配 → 提交时再跑一遍 IR（重复计费）
      const ep = useWorkflowStore.getState().episodes.find((e) => e.id === episodeId);
      await useWorkflowStore
        .getState()
        .retryIrTask(episodeId, { includeFirstFrameInIr: ep?.irIncludeFirstFrame === true });
    });

    // 2.5) 失败图片任务「重试」：优先凭 Bull jobId 取回/续等并写回 workflowStore
    // (不重复计费);记录缺失才按 kind 重新提交(见 workflowStore.imageResume)。
    // opts.auto = 刷新自动恢复路径委托——静默且不重新提交（避免重复计费），见 taskQueueStore
    tq.setRetryImageTaskHandler(async (task, opts) => {
      await retryImageTask(task, opts);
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
      tq2.setRetryImageTaskHandler(undefined);
      tq2.setSkipVideoTaskHandler(undefined);
    };
  }, []);
}
