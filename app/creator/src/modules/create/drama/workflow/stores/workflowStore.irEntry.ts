/**
 * workflowStore.irEntry.ts — H3 Context-IR 任务条目生命周期（模块级共享，无 store 依赖）
 *
 * fixes-20261024-1：从 workflowStore.batchVideoQueue.ts 闭包内提取为独立模块。
 * 背景：此前 IR 任务条目只在「批量预热/手动重试」两条路径创建，单片段点「生成视频」时
 * IR 在服务端视频提交内静默执行，历史任务面板完全不可见。提取后单片段路径
 * （workflowStore.episode.video.ts generateEpisodeVideo）与批量路径共用同一出口：
 * - irPrewarmedThisSession：本会话已发起过 IR 预热的 episodeId，防批量/单片段双发
 * - 后端 minimaxh3-ir.service.ts resolveForSubmit 与 preprocessEpisode 共享同一
 *   inflight 单飞（按 episode 键），并发只会调一次 MiniMax，不会双跑计费
 * - 共享结算轮询查后端 status 端点（inflight.has + 缓存表 + 错误），对两条触发路径
 *   （preprocess 预热 / 视频提交内 resolveForSubmit）同样有效——同一 service 单例写同一张表
 */
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { preprocessMinimaxH3IrApi, fetchMinimaxH3IrStatusApi } from '../api/episodeApi';

// ===== fixes-20261024-1 dev 诊断开关 =====
// 定位「Maximum update depth exceeded」(IR 在途轮询期间页面崩溃):把 settleIrEntries 的
// 三类写入做成可在 localStorage 逐项关闭——irPrewarmMeta 停在途 metadata 写入,
// irNoPollCount 停 incrementPollCount,irNoIrSettle 停全部终态/在途结算。
// 复现流程:默认全开跑一轮(崩)→ 逐项加开关再跑,崩停在哪一档即触发写入是哪类。
// 三档全加仍崩 → 环路与 IR 轮询写入无关,转查其它(如已知「load/恢复循环×logStore」缝隙)。
// 定位收敛后本段连同下方 if 分支整段移除。
const irDiag = (() => {
  try {
    const flags = JSON.parse(localStorage.getItem('irDiag') || '{}');
    return {
      meta: flags.irPrewarmMeta !== true,
      poll: flags.irNoPollCount !== true,
      settle: flags.irNoIrSettle !== true,
    };
  } catch {
    return { meta: true, poll: true, settle: true };
  }
})();

/** episodeId → IR 任务条目id；模块级共享，全部条目终态后共享轮询自动停止 */
const irEntryByEpisode = new Map<string, string>();
/** 共享的 IR 条目结算轮询（懒启动，3s 一拍；无在途条目时自我清理） */
let irPoller: ReturnType<typeof setInterval> | null = null;
/**
 * 本会话已发起过 IR 预热的 episodeId。
 * 批量预热/单片段生成/续跑预热共用，防同一片段被多条路径各提交一次 MiniMax IR。
 * 注意:deps 构造失败(片段未加载)时不登记——留下次路径补预热的机会,
 * 绝不在没真正提交的情况下占坑(否则该片段将永远退回「提交时同步跑 5 分钟 IR」)。
 */
export const irPrewarmedThisSession = new Set<string>();

/**
 * 片段提示词/参考被修改时由 updateEpisode/applyEpisodePromptChanges 调用:
 * 后端缓存已被 reset(ir_processed=false),若不清除本会话预热登记,下次生成
 * prewarmH3IrItems 会因登记位命中而跳过——面板不再出现「IR优化」条目,IR 退回
 * 「adapter submit 内静默同步执行」(2026-10-26 实测:改提示词重新生成,
 * 视频任务显示生成中但历史面板无 IR 条目)。清除后下轮生成重新预热建条目,
 * 且后端 preprocessEpisode/resolveForSubmit 单飞 + 缓存判定保证不双跑。
 */
export const invalidateIrPrewarm = (episodeId: string): void => {
  if (irPrewarmedThisSession.delete(episodeId)) {
    console.log(`[irEntry] 片段提示词已修改,清除预热登记 episode=${episodeId.slice(0, 8)}(下轮生成将重建 IR 条目并重新预热)`);
  }
};

/** 结算所有在途 IR 条目：查后端 status 端点，终态落任务条目，在途计 pollCount + 重试进度 */
const settleIrEntries = async () => {
  const running = [...irEntryByEpisode.entries()].filter(([, entryId]) => {
    const t = useTaskQueueStore.getState().tasks.find((x) => x.id === entryId);
    return t && (t.status === 'running' || t.status === 'polling');
  });
  if (running.length === 0) return;
  const ids = running.map(([epId]) => epId);
  try {
    const resp = await fetchMinimaxH3IrStatusApi(ids);
    const statuses = (resp as any)?.data || {};
    for (const [epId, entryId] of running) {
      const st = statuses[epId];
      if (!st) continue;
      const t0 = useTaskQueueStore.getState().tasks.find((x) => x.id === entryId);
      const startedAt = t0?.createdAt || Date.now();
      if (st.irProcessed && !st.processing) {
        if (!irDiag.settle) continue;
        useTaskQueueStore.getState().completeTask(entryId, { ir: 'completed' }, Date.now() - startedAt);
        console.log(`[irEntry] IR任务完成 ${t0?.name} episode=${epId.slice(0, 8)}`);
        irEntryByEpisode.delete(epId);
      } else if (!st.processing && st.error) {
        if (!irDiag.settle) continue;
        useTaskQueueStore.getState().failTask(entryId, st.error, Date.now() - startedAt);
        console.warn(`[irEntry] IR任务失败 ${t0?.name}: ${st.error}`);
        irEntryByEpisode.delete(epId);
      } else {
        if (!irDiag.settle) continue;
        // 在途（含后端自动重试中）：把重试进度写进条目 metadata，面板轮询区可展示
        if (irDiag.meta) {
          useTaskQueueStore.getState().updateTask(entryId, {
            metadata: {
              ...useTaskQueueStore.getState().tasks.find((x) => x.id === entryId)?.metadata,
              irAttempts: st.attempts,
            },
          });
        }
        if (irDiag.poll) useTaskQueueStore.getState().incrementPollCount(entryId);
      }
    }
  } catch {
    // 状态查询瞬断:下一轮重试
  }
};

/** 懒启动共享结算轮询（幂等） */
const ensureIrPoller = () => {
  if (irPoller) return;
  irPoller = setInterval(() => {
    if (irEntryByEpisode.size === 0) {
      if (irPoller) {
        clearInterval(irPoller);
        irPoller = null;
      }
      return;
    }
    void settleIrEntries();
  }, 3000);
};

/**
 * fixes-20261024-2: MiniMax IR 任务并发上限的进程内退避互斥 + 重试。
 * 用户实测批量预热 8+ 个片段时全部 HTTP 429 rate_limit_error(task concurrency)——
 * MiniMax 云端对「在途任务数」有硬上限,瞬时并行提交超过即全批被拒,此前实现直接
 * Promise.allSettled 全发无一幸存。现改为:
 * - 同一时刻最多 IR_INFLIGHT_LIMIT 个 IR 请求在途(小于实测被拒阈值),超出的排队等待;
 * - 每个请求遇 429/5xx/网络瞬断按 IR_RETRY_DELAYS 退避重试(至多 4 次,覆盖偶发抖动);
 * - 条目在排队期间保持 running,共享轮询照常——面板体验不变,提交成功率从「全灭」到「全过」。
 */
const IR_INFLIGHT_LIMIT = 2;
const IR_RETRY_DELAYS = [5000, 15000, 30000, 60000];
let irInflightCount = 0;
/** 等待槽位的解析器队列(先进先出) */
const irSlotWaiters: Array<() => void> = [];

/** 申请一个在途槽位(阻塞直到有空位) */
const acquireIrSlot = () =>
  new Promise<void>((resolve) => {
    if (irInflightCount < IR_INFLIGHT_LIMIT) {
      irInflightCount++;
      resolve();
      return;
    }
    irSlotWaiters.push(() => {
      irInflightCount++;
      resolve();
    });
  });

/** 释放槽位并唤醒下一个等待者 */
const releaseIrSlot = () => {
  irInflightCount--;
  const next = irSlotWaiters.shift();
  if (next) next();
};

/**
 * 带并发槽位 + 退避重试的 IR 优化提交(阻塞直到拿到响应或重试耗尽)。
 * MiniMax 云端单任务耗 20~95s,并发上限低;退避重试覆盖 429/5xx/网络瞬断。
 */
const submitWithRetry = async (
  episodeId: string,
  title: string,
  body: Parameters<typeof preprocessMinimaxH3IrApi>[1],
): Promise<{ ok: boolean; status?: string; error?: string; attempts?: number }> => {
  let attempts = 0;
  for (let r = 0; r <= IR_RETRY_DELAYS.length; r++) {
    attempts = r + 1;
    try {
      const resp = await preprocessMinimaxH3IrApi(episodeId, body);
      const status = resp?.data?.status;
      console.log(`[irEntry] IR优化响应 ${title}: status=${status ?? JSON.stringify(resp)}`);
      return { ok: true, status };
    } catch (e: any) {
      const msg = e?.message || 'IR 优化提交失败';
      const retryable = /429|5\d\d|rate.limit|网络|timeout|ECONNRESET|ETIMEDOUT|failed to fetch/i.test(msg);
      if (r < IR_RETRY_DELAYS.length && retryable) {
        console.warn(`[irEntry] IR优化 ${title} 第 ${attempts} 次遇可重试错误(${String(msg).slice(0, 80)}),${IR_RETRY_DELAYS[r] / 1000}s 后重试`);
        await new Promise((res) => setTimeout(res, IR_RETRY_DELAYS[r]));
        continue;
      }
      return { ok: false, error: msg, attempts };
    }
  }
  return { ok: false, error: 'IR 优化重试耗尽', attempts };
};

/**
 * 发起一个 IR 优化任务条目（批量预热/单片段生成/面板「重试」共用出口）：
 * 建/复用条目 → 提交 preprocess → 注册共享轮询至终态结算。
 * 提交遇可重试错误不再直接 failTask——由 submitWithRetry 槽位+退避重试兜住,
 * 重试耗尽才结算失败（面板出现重试按钮）;
 * 返回条目 id，无法发起返回 null。
 */
export const launchIrEntry = async (
  episodeId: string,
  title: string,
  body: Parameters<typeof preprocessMinimaxH3IrApi>[1],
  projectId: string,
  reuseEntryId?: string,
): Promise<string | null> => {
  const tq = useTaskQueueStore.getState();
  let entryId = reuseEntryId;
  if (!entryId) {
    entryId = tq.addTask({
      type: 'minimaxh3-ir',
      name: `IR优化: ${title}`,
      status: 'running',
      modelVariant: body.model,
      metadata: { episodeId, projectId, projectType: 'drama' },
    });
  } else {
    // 复用旧失败条目：重置为在途，backendId 延续（updateTask 仅 cancelled 同步后端，
    // running 态短暂不一致属已知 cosmetic 限制，终态 complete/fail 会纠正落库记录）
    tq.updateTask(entryId, { status: 'running', error: undefined, pollCount: 0 });
  }
  irEntryByEpisode.set(episodeId, entryId);
  ensureIrPoller();
  console.log(`[irEntry] IR优化提交 ${title} promptLen=${body.videoPrompt.length} model=${body.model} duration=${body.duration} ratio=${body.ratio || '(默认)'} refImages=${body.referenceImageUrls?.length ?? 0} 复用条目=${!!reuseEntryId}`);
  await acquireIrSlot();
  try {
    const result = await submitWithRetry(episodeId, title, body);
    if (!result.ok) {
      // 重试耗尽或不可重试:条目直接结算失败(出现重试按钮)
      useTaskQueueStore.getState().failTask(entryId, result.error || 'IR 优化提交失败', 0);
      irEntryByEpisode.delete(episodeId);
      console.warn(`[irEntry] IR优化提交失败 ${title}: ${result.error}`);
      return null;
    }
    if (result.status === 'cached') {
      useTaskQueueStore.getState().completeTask(entryId, { ir: 'cached' }, Date.now() - (useTaskQueueStore.getState().tasks.find((x) => x.id === entryId)?.createdAt || Date.now()));
      irEntryByEpisode.delete(episodeId);
    } else if (result.status === 'skipped') {
      useTaskQueueStore.getState().removeTask(entryId);
      irEntryByEpisode.delete(episodeId);
    }
    return entryId;
  } finally {
    releaseIrSlot();
  }
};
