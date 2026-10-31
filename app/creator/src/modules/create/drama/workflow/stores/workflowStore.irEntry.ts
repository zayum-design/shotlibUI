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
import { workerSleep } from '@/shared/utils/workerTimer';
import { message } from 'antd';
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
/** 仅 preprocess 明确返回 processing 后才允许结算,防止排队/提交期拿旧缓存误报成功 */
const irPollingReady = new Set<string>();
/** 受理后连续 false/false 次数:后端重启丢在途时明确失败,不永久假轮询 */
const irIdleStatusCount = new Map<string, number>();
/** 共享结算循环是否运行中(workerSleep 防后台标签页强节流,串行避免慢请求重叠) */
let irPolling = false;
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

/** 手动重优化才弹终态通知;批量预热保持静默,避免整批 toast 刷屏 */
const shouldNotifyIrEntry = (entryId: string): boolean =>
  useTaskQueueStore.getState().tasks.find((t) => t.id === entryId)?.metadata
    ?.notifyOnSettle === true;

/** 手动重优化区分「前端排队/提交中」与「后端已受理」,只有后者才可直接附着等待 */
export const isIrEntryAccepted = (episodeId: string): boolean =>
  irPollingReady.has(episodeId);

/** 结算所有在途 IR 条目：查后端 status 端点，终态落任务条目，在途计 pollCount + 重试进度 */
const settleIrEntries = async () => {
  // 条目被清空/删除或已由别的出口结算时同步清映射,否则 worker 会永久空轮询
  for (const [epId, entryId] of irEntryByEpisode) {
    const t = useTaskQueueStore.getState().tasks.find((x) => x.id === entryId);
    if (!t || !['pending', 'running', 'polling'].includes(t.status)) {
      irEntryByEpisode.delete(epId);
      irPollingReady.delete(epId);
      irIdleStatusCount.delete(epId);
    }
  }
  const running = [...irEntryByEpisode.entries()].filter(([epId, entryId]) => {
    if (!irPollingReady.has(epId)) return false;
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
      // 查询期间旧条目可能被删除并由新一轮替换:旧响应不得结算/删除新条目
      if (irEntryByEpisode.get(epId) !== entryId) continue;
      const t0 = useTaskQueueStore.getState().tasks.find((x) => x.id === entryId);
      const startedAt = t0?.createdAt || Date.now();
      if (!st.processing && st.error) {
        if (!irDiag.settle) continue;
        useTaskQueueStore.getState().failTask(entryId, st.error, Date.now() - startedAt);
        console.warn(`[irEntry] IR任务失败 ${t0?.name}: ${st.error}`);
        if (shouldNotifyIrEntry(entryId)) message.error(`IR 优化失败：${st.error}`);
        irEntryByEpisode.delete(epId);
        irPollingReady.delete(epId);
        irIdleStatusCount.delete(epId);
      } else if (st.irProcessed && !st.processing) {
        if (!irDiag.settle) continue;
        useTaskQueueStore.getState().completeTask(entryId, { ir: 'completed' }, Date.now() - startedAt);
        console.log(`[irEntry] IR任务完成 ${t0?.name} episode=${epId.slice(0, 8)}`);
        if (shouldNotifyIrEntry(entryId)) message.success('IR 优化完成，结果已落库');
        irEntryByEpisode.delete(epId);
        irPollingReady.delete(epId);
        irIdleStatusCount.delete(epId);
      } else if (!st.processing && !st.irProcessed) {
        if (!irDiag.settle) continue;
        // 已受理却持续无执行/无结果/无错误:通常是后端重启丢 inflight,明确失败而非永久等待
        const idleCount = (irIdleStatusCount.get(epId) || 0) + 1;
        irIdleStatusCount.set(epId, idleCount);
        if (idleCount >= 3) {
          const reason = '后端未保留本轮 IR 执行状态（可能已重启），请重新优化';
          useTaskQueueStore.getState().failTask(entryId, reason, Date.now() - startedAt);
          console.warn(`[irEntry] IR执行状态丢失 ${t0?.name} episode=${epId.slice(0, 8)}`);
          if (shouldNotifyIrEntry(entryId)) message.error(reason);
          irEntryByEpisode.delete(epId);
          irPollingReady.delete(epId);
          irIdleStatusCount.delete(epId);
        } else if (irDiag.poll) {
          useTaskQueueStore.getState().incrementPollCount(entryId);
        }
      } else {
        if (!irDiag.settle) continue;
        irIdleStatusCount.delete(epId);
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
  } catch (e) {
    // 状态查询瞬断:下一轮重试;不终结任务,也不把网络抖动误报成 IR 失败
    console.warn(`[irEntry] IR状态查询失败,3s后重试: ${(e as Error)?.message || e}`);
  }
};

/** 懒启动共享结算循环（幂等；3s 一拍，无在途条目时自我清理） */
const ensureIrPoller = () => {
  if (irPolling) return;
  irPolling = true;
  void (async () => {
    try {
      while (irEntryByEpisode.size > 0) {
        // 首拍也需等待:给 preprocess 受理留窗口,避免提交前查询旧状态
        await workerSleep(3000);
        if (irEntryByEpisode.size === 0) break;
        await settleIrEntries();
      }
    } catch (e) {
      console.error(`[irEntry] IR共享轮询异常退出,3s后自愈: ${(e as Error)?.message || e}`);
      await workerSleep(3000);
    } finally {
      irPolling = false;
      if (irEntryByEpisode.size > 0) ensureIrPoller();
    }
  })();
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
  options?: { notifyOnSettle?: boolean },
): Promise<string | null> => {
  // 所有入口共用同一片段条目:自动预热不得覆盖手动重优化的映射,否则旧条目永久失联
  const existingEntryId = irEntryByEpisode.get(episodeId);
  if (existingEntryId && existingEntryId !== reuseEntryId) {
    const existing = useTaskQueueStore.getState().tasks.find((t) => t.id === existingEntryId);
    if (existing && ['pending', 'running', 'polling'].includes(existing.status)) {
      if (options?.notifyOnSettle) {
        useTaskQueueStore.getState().updateTask(existingEntryId, {
          metadata: { ...existing.metadata, notifyOnSettle: true },
        });
      }
      console.log(`[irEntry] 复用同片段在途条目 episode=${episodeId.slice(0, 8)} entry=${existingEntryId},不重复提交`);
      return existingEntryId;
    }
    irEntryByEpisode.delete(episodeId);
    irPollingReady.delete(episodeId);
    irIdleStatusCount.delete(episodeId);
  }
  const tq = useTaskQueueStore.getState();
  let entryId = reuseEntryId;
  if (!entryId) {
    entryId = tq.addTask({
      type: 'minimaxh3-ir',
      name: `IR优化: ${title}`,
      status: 'running',
      modelVariant: body.model,
      metadata: {
        episodeId,
        projectId,
        projectType: 'drama',
        notifyOnSettle: options?.notifyOnSettle === true,
      },
    });
  } else {
    // 复用旧失败条目：重置为在途，backendId 延续（updateTask 仅 cancelled 同步后端，
    // running 态短暂不一致属已知 cosmetic 限制，终态 complete/fail 会纠正落库记录）
    tq.updateTask(entryId, {
      status: 'running',
      error: undefined,
      pollCount: 0,
      metadata: {
        ...useTaskQueueStore.getState().tasks.find((t) => t.id === entryId)?.metadata,
        notifyOnSettle: options?.notifyOnSettle === true,
      },
    });
  }
  irPollingReady.delete(episodeId);
  irIdleStatusCount.delete(episodeId);
  irEntryByEpisode.set(episodeId, entryId);
  ensureIrPoller();
  console.log(`[irEntry] IR优化提交 ${title} promptLen=${body.videoPrompt.length} model=${body.model} duration=${body.duration} ratio=${body.ratio || '(默认)'} refImages=${body.referenceImageUrls?.length ?? 0} 复用条目=${!!reuseEntryId}`);
  await acquireIrSlot();
  try {
    const result = await submitWithRetry(episodeId, title, body);
    // 排队/退避期间条目可能被删除并由同片段新任务替换:旧提交晚返回只记录,不得碰新映射
    if (irEntryByEpisode.get(episodeId) !== entryId) {
      console.log(`[irEntry] 忽略旧一轮 IR 提交晚返回 episode=${episodeId.slice(0, 8)} entry=${entryId} status=${result.status || '(无)'}`);
      return null;
    }
    if (!result.ok) {
      // 重试耗尽或不可重试:条目直接结算失败(出现重试按钮)
      const reason = result.error || 'IR 优化提交失败';
      useTaskQueueStore.getState().failTask(entryId, reason, 0);
      irEntryByEpisode.delete(episodeId);
      irPollingReady.delete(episodeId);
      console.warn(`[irEntry] IR优化提交失败 ${title}: ${reason}`);
      if (shouldNotifyIrEntry(entryId)) message.error(`IR 优化提交失败：${reason}`);
      return null;
    }
    if (result.status === 'processing') {
      // 只有明确受理后才允许共享轮询结算,否则旧 irProcessed 可能误报本轮成功
      irPollingReady.add(episodeId);
    } else if (result.status === 'cached') {
      useTaskQueueStore.getState().completeTask(entryId, { ir: 'cached' }, Date.now() - (useTaskQueueStore.getState().tasks.find((x) => x.id === entryId)?.createdAt || Date.now()));
      irEntryByEpisode.delete(episodeId);
      irPollingReady.delete(episodeId);
      if (shouldNotifyIrEntry(entryId)) message.success('已有可用 IR 优化结果，无需重复优化');
    } else if (result.status === 'skipped') {
      // skipped=未执行,不是用户取消也不是执行失败;保留 cancelled 历史与原因,不再无声删记录
      const reason = '当前模型或 IR 后端配置不可用，未执行优化';
      useTaskQueueStore.getState().updateTask(entryId, { status: 'cancelled', error: reason });
      irEntryByEpisode.delete(episodeId);
      irPollingReady.delete(episodeId);
      console.warn(`[irEntry] IR优化跳过 ${title}: ${reason}`);
      if (shouldNotifyIrEntry(entryId)) message.warning(reason);
    } else {
      // 枚举显式收口:未知响应不能留在途静默空转
      const reason = `IR 优化受理响应异常(status=${result.status || '缺失'})`;
      useTaskQueueStore.getState().failTask(entryId, reason, 0);
      irEntryByEpisode.delete(episodeId);
      irPollingReady.delete(episodeId);
      if (shouldNotifyIrEntry(entryId)) message.error(reason);
      return null;
    }
    return entryId;
  } finally {
    releaseIrSlot();
  }
};
