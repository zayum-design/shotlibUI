/**
 * workflowStore.irEntry.ts — H3 Context-IR 任务条目生命周期（模块级共享，无 store 依赖）
 *
 * fixes-20261024-1：从 workflowStore.batchVideoQueue.ts 闭包内提取为独立模块。
 * 背景：此前 IR 任务条目只在「批量预热/手动重试」两条路径创建，单片段点「生成视频」时
 * IR 在服务端视频提交内静默执行，历史任务面板完全不可见。提取后单片段路径
 * （workflowStore.episode.video.ts generateEpisodeVideo）与批量路径共用同一出口：
 * - irPrewarmRegistry：本会话已发起过 IR 的 episodeId → 入参签名+状态,防批量/单片段/手动重优化多头发
 * - 后端 minimaxh3-ir.service.ts resolveForSubmit 与 preprocessEpisode 共享同一
 *   inflight 单飞（按 episode 键），并发只会调一次 MiniMax，不会双跑计费
 * - 共享结算轮询查后端 status 端点（inflight.has + 缓存表 + 错误），对两条触发路径
 *   （preprocess 预热 / 视频提交内 resolveForSubmit）同样有效——同一 service 单例写同一张表
 */
import {
  useTaskQueueStore,
  REFRESH_INTERRUPTED_ERRORS,
  type TaskEntry,
} from '@/shared/stores/taskQueueStore';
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
 * 本会话已发起过 IR 的 episodeId → 登记记录。
 * 批量预热/单片段生成/续跑预热/手动「重新 IR 优化」共用,防同一片段被多条路径各提交一次 MiniMax IR。
 *
 * 2026-11-06 升级为签名登记(原为 Set<episodeId>,只记「发过没有」):
 * 起因——手动「重新 IR 优化」(retryIrTask)从不登记,于是「手动优化完 → 批量生成视频」
 * 必然又发一次:面板多出一条同名「IR优化」条目;若这期间换了模型变体/改了入参,
 * 后端缓存签名(isRowUsable:model_variant/prompt/duration/ratio/images_sig)失配,
 * 真实重跑一遍 MiniMax(实测 17 片段各跑 2 次,缓存命中 0 次,双倍计费)。
 * 现在登记带上「入参签名」,预热按签名比对决定跳过:
 * - 签名一致且非 failed → 跳过(不建条目、不重复计费;在途则由后端 inflight 单飞共享同一 Promise)
 * - 签名不同(换模型/改提示词/改时长画幅/换参考图)→ 必须重跑,继续走预热
 *
 * 2026-11-07 模型维度口径调整:签名的模型项由「精确变体 id」改为「IR 输入族」(r2v/fl2v/t2v)——
 * 同族变体(r2v / r2v-accel / r2v-turbo / r2v-hd …)IR 输入逐字节相同、后端产物可复用,
 * 换同族变体不该再重跑一遍付费 IR(此前每次换模型都白跑:stable 11 月 986 次 IR 请求里
 * 24 次由变体切换触发,22 次为 r2v→r2v-accel)。
 *
 * 注意:deps 构造失败(片段未加载)时不登记——留下次路径补预热的机会,
 * 绝不在没真正提交的情况下占坑(否则该片段将永远退回「提交时同步跑 5 分钟 IR」)。
 */
export const irPrewarmRegistry = new Map<string, IrPrewarmRecord>();

/** 片段 IR 登记记录 */
export interface IrPrewarmRecord {
  /** IR 入参签名(同签名 = 同一份输入,后端缓存必然命中) */
  sig: string;
  /**
   * 本会话该片段 IR 的最新状态:
   * - submitted:已提交(在途或已受理未结算)
   * - done:已完成,产物可用(后端缓存 ir_processed=true)
   * - failed:失败,下次预热应重新发起(不因失败而永久跳过)
   */
  state: 'submitted' | 'done' | 'failed';
}

/**
 * 前端预热签名的口径版本号。
 * 与后端 IR 输入口径(backend minimaxh3-ir.service.ts 的 IR_INPUT_SCHEMA_VERSION)对齐:
 * 后端改了 IR 输入口径(新增影响缓存的字段 / 改标签转换 / 改 duration 夹取 / 改 schema 版本)时,
 * 前端须同步 bump 本号 → 签名变化 → 强制重跑一次,
 * 避免「前端判签名一致而跳过预热,但后端实际判缓存 miss」导致 IR 没跑(退化成提交内同步跑)。
 *
 * v2(2026-11-07):模型维度由「精确变体 id」改为「IR 输入族」(r2v/fl2v/t2v)——
 * 同族变体(r2v / r2v-accel / r2v-turbo / r2v-hd …)IR 输入逐字节相同,产物可复用,
 * 换同族变体不该重跑 IR(此前每次换模型都白跑一遍付费 IR)。
 */
const IR_PREAM_SIGNATURE_VERSION = 'v2';

/**
 * IR 输入族(前端口径,2026-11-07):与后端 minimaxh3-ir.service.ts 的 irModelClassFromSupports 同规则。
 *
 * 后端按 workflow 模板判定族(r2v/fl2v/t2v),前端拿不到模板,只能按模型列表的 supports 能力位判定:
 * - supports.reference_image === true  → r2v(参考图生视频)
 * - supports.first_last_frame === true → fl2v(首尾帧)
 * - 其余                              → t2v(纯文本)
 *
 * 两侧口径一致性由后端 minimaxh3-ir.model-class.spec.ts 逐变体断言,后端启动时也会自检并告警。
 * 前端判「同族」只用于「跳过预热」这一个保守优化,判错的后果分两种:
 * - 判成不同(实际同族)→ 多发一次预热请求,后端命中 cached 零成本(仅多一条「IR复用」条目);
 * - 判成同族(实际不同族)→ 前端跳过后端预热,后端判失效 → IR 退化成「视频提交内同步跑」(阻塞 20~95s)。
 * 因此口径不明时必须偏保守:找不到模型 / 能力位缺失 → 返回空串,签名退回按精确 model id 比较
 * (同模型才判相同,换模型一律不跳过)。
 */
export const irModelClassOf = (
  modelId: string | undefined,
  models: Array<{ id: string; supports?: Record<string, any> }> | undefined | null,
): string => {
  if (!modelId || !models || models.length === 0) return '';
  const supports = models.find((m) => m.id === modelId)?.supports;
  if (!supports) return '';
  if (supports.reference_image === true) return 'r2v';
  if (supports.first_last_frame === true) return 'fl2v';
  return 't2v';
};

/**
 * IR 入参签名(前端口径,仅用于「本会话是否已用同一份入参跑过 IR」的判定)。
 * 字段与后端缓存签名 isRowUsable 一一对应(族/prompt/duration/ratio/参考媒体),
 * 前端不做任何加工(参考图保序、不 trim 提示词以外的内容)——保守方向:
 * 宁可判为「不同」多跑一次(后端命中 cached 时零成本),也不可判为「相同」而漏跑,
 * 否则视频提交会退化成「adapter submit 内同步跑 5 分钟 IR」。
 * 注意:reprocess 不参与签名(手动强制重跑与批量预热的入参内容一致,仅执行方式不同)。
 *
 * @param irClass IR 输入族(irModelClassOf 推导);为空表示口径不明 → 退回按精确 model id 比较
 */
export const irPrewarmSignature = (
  body: {
    videoPrompt?: string;
    model?: string;
    duration?: number;
    ratio?: string;
    firstFrameUrl?: string;
    lastFrameUrl?: string;
    referenceImageUrls?: string[];
    referenceAudioUrls?: string[];
  },
  irClass?: string,
): string => {
  const dur = Number(body.duration);
  return JSON.stringify([
    IR_PREAM_SIGNATURE_VERSION,
    // 模型维度:优先用「IR 输入族」(2026-11-07)——同族换变体 IR 输入相同,不该重跑;
    // 族未知时退回精确 model id(保守:换模型一律判不同,多跑一次由后端 cached 兜住,零成本)
    irClass || body.model || '',
    (body.videoPrompt || '').trim(),
    Number.isFinite(dur) && dur > 0 ? dur : '',
    body.ratio || '',
    body.firstFrameUrl || '',
    body.lastFrameUrl || '',
    (body.referenceImageUrls || []).map((u) => u || ''),
    // 参考音频与参考图独立编号,变更多少都会影响 IR 产物(<Audio N> 定义/引用)
    (body.referenceAudioUrls || []).map((u) => u || ''),
  ]);
};

/** 登记:IR 已提交(受理成功,尚未结算) */
export const markIrSubmitted = (episodeId: string, sig: string): void => {
  irPrewarmRegistry.set(episodeId, { sig, state: 'submitted' });
};

/**
 * 登记:IR 已结算(仅更新状态,不改动入参签名)。
 * 仅在已有登记时更新,不凭空创建(未登记的片段不该被预热误判为「本会话已跑过」)。
 */
export const markIrSettled = (episodeId: string, state: 'done' | 'failed'): void => {
  const rec = irPrewarmRegistry.get(episodeId);
  if (!rec) return;
  irPrewarmRegistry.set(episodeId, { ...rec, state });
};

/**
 * 片段提示词/参考被修改时由 updateEpisode/applyEpisodePromptChanges 调用:
 * 后端缓存已被 reset(ir_processed=false),若不清除本会话预热登记,下次生成
 * prewarmH3IrItems 会因登记位命中而跳过——面板不再出现「IR优化」条目,IR 退回
 * 「adapter submit 内静默同步执行」(2026-10-26 实测:改提示词重新生成,
 * 视频任务显示生成中但历史面板无 IR 条目)。清除后下轮生成重新预热建条目,
 * 且后端 preprocessEpisode/resolveForSubmit 单飞 + 缓存判定保证不双跑。
 */
export const invalidateIrPrewarm = (episodeId: string): void => {
  if (irPrewarmRegistry.delete(episodeId)) {
    console.log(`[irEntry] 片段提示词已修改,清除预热登记 episode=${episodeId.slice(0, 8)}(下轮生成将重建 IR 条目并重新预热)`);
  }
};

/** 手动重优化才弹终态通知;批量预热保持静默,避免整批 toast 刷屏 */
const shouldNotifyIrEntry = (entryId: string): boolean =>
  useTaskQueueStore.getState().tasks.find((t) => t.id === entryId)?.metadata
    ?.notifyOnSettle === true;

/** 后端 status 端点单次可接收的 episodeId 上限(超出后端会 slice 截断) */
const IR_STATUS_BATCH_LIMIT = 50;

/** 手动重优化区分「前端排队/提交中」与「后端已受理」,只有后者才可直接附着等待 */
export const isIrEntryAccepted = (episodeId: string): boolean =>
  irPollingReady.has(episodeId);

/**
 * IR 服务并发数(2026-11-23 用户指令:「ENV 中增加 ir 服务的并发数,默认 5 个,其他的进入队列」)
 *
 * 背景:批量生成视频会先「批量 IR 预热」,此前是 `Promise.allSettled` 把几十个片段的
 * IR **一次性全部提交**(preprocess 秒回 → 上面的请求级槽位形同虚设):
 * - 请求风暴:几十个 POST 同时打到后端;
 * - 面板噪音:几十条 IR 条目同时「运行中」;
 * - 后端虽有闸门,但此前**只约束 official 后端**,skill(本地文本大模型)/openh3(本地 GPU
 *   sidecar)两条路径完全无限流 → 本地模型/GPU 被一次性打爆(排队/OOM/超时全灭)。
 *
 * 现在双层限流:
 * - **前端(本层)**:批量预热按「在途 IR 任务数」排队,超出的在浏览器端等待,
 *   前面的任务结算后再提交 → 不再一次性全提交;
 * - **后端(硬上限)**:MINIMAXH3_IR_CONCURRENCY(默认 5,全部后端生效),超出的在服务端 FIFO 队列。
 *
 * ⚠️ 后端是硬上限,前端这层只是提前排队;两者应保持一致(不一致时以服务端为准)。
 * 手动「重新 IR 优化」**不占**本槽位(用户手动优先,后端硬闸门兜底并发)。
 */
const IR_SERVICE_CONCURRENCY = (() => {
  const raw = (import.meta.env.VITE_IR_CONCURRENCY ?? '').toString().trim();
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 20) : 5;
})();
/** 在途 IR 任务数(已提交且未结算的批量预热任务) */
let irTaskInflight = 0;
/** 等待「在途任务槽位」的队列(先进先出) */
const irTaskWaiters: Array<() => void> = [];
/** 占用了「在途任务槽位」的条目 id(释放按 entryId 幂等) */
const irTaskSlotEntries = new Set<string>();

/** 等待一个「在途 IR 任务」槽位(在途数 < 上限才放行) */
const acquireIrTaskSlot = () =>
  new Promise<void>((resolve) => {
    if (irTaskInflight < IR_SERVICE_CONCURRENCY) {
      irTaskInflight++;
      resolve();
      return;
    }
    irTaskWaiters.push(() => {
      irTaskInflight++;
      resolve();
    });
  });

/** 释放一个「在途 IR 任务」槽位并唤醒下一个等待者 */
const releaseIrTaskSlot = () => {
  irTaskInflight = Math.max(0, irTaskInflight - 1);
  const next = irTaskWaiters.shift();
  if (next) next();
};

/** 释放指定条目的任务槽位(幂等:未占位则无操作) */
const releaseIrTaskSlotForEntry = (entryId: string | undefined | null) => {
  if (!entryId || !irTaskSlotEntries.has(entryId)) return;
  irTaskSlotEntries.delete(entryId);
  releaseIrTaskSlot();
};

/** 结算所有在途 IR 条目：查后端 status 端点，终态落任务条目，在途计 pollCount + 重试进度 */
const settleIrEntries = async () => {
  // 2026-11-23 任务槽位兜底回收:条目被删除/已被别的出口结算 → 槽位无人归还,
  // 不回收会永久占位 → 批量 IR 预热排队卡死(该片段再也预热不到)。
  for (const entryId of [...irTaskSlotEntries]) {
    const t = useTaskQueueStore.getState().tasks.find((x) => x.id === entryId);
    if (!t || !['pending', 'running', 'polling'].includes(t.status)) {
      releaseIrTaskSlotForEntry(entryId);
    }
  }
  // 条目被清空/删除或已由别的出口结算时同步清映射,否则 worker 会永久空轮询
  for (const [epId, entryId] of irEntryByEpisode) {
    const t = useTaskQueueStore.getState().tasks.find((x) => x.id === entryId);
    if (!t || !['pending', 'running', 'polling'].includes(t.status)) {
      irEntryByEpisode.delete(epId);
      irPollingReady.delete(epId);
      irIdleStatusCount.delete(epId);
      // 2026-11-07(独立复核发现):条目消失(被删/被清空)或失败/取消时,登记若停在 'submitted',
      // 后续同签名预热会被误跳过 —— 但后端既无产物也无在途 → 该片段 IR 没跑 →
      // 退化成「视频提交内同步跑 20~95s」。此处把登记置 failed,下轮预热重新发起。
      // ('completed' 不在此处理:成功终态由结算路径写 'done',产物确实可用)
      if (!t || t.status === 'failed' || t.status === 'cancelled') {
        markIrSettled(epId, 'failed');
      }
    }
  }
  const running = [...irEntryByEpisode.entries()].filter(([epId, entryId]) => {
    if (!irPollingReady.has(epId)) return false;
    const t = useTaskQueueStore.getState().tasks.find((x) => x.id === entryId);
    return t && (t.status === 'running' || t.status === 'polling');
  });
  if (running.length === 0) return;
  const ids = running.map(([epId]) => epId);
  const statuses: Record<string, { processing: boolean; irProcessed: boolean; error?: string; attempts?: number }> = {};
  try {
    // 后端 status 端点单次最多接收 50 个 episodeId(超出被 slice 截断 → 尾部条目永远拿不到状态,
    // 变成僵尸「生成中」)。这里按上限分批请求并合并结果(批量预热 17~60 片段时必现)。
    for (let i = 0; i < ids.length; i += IR_STATUS_BATCH_LIMIT) {
      const resp = await fetchMinimaxH3IrStatusApi(ids.slice(i, i + IR_STATUS_BATCH_LIMIT));
      Object.assign(statuses, (resp as any)?.data || {});
    }
  } catch (e) {
    // 状态查询瞬断:下一轮重试;不终结任务,也不把网络抖动误报成 IR 失败
    console.warn(`[irEntry] IR状态查询失败,3s后重试: ${(e as Error)?.message || e}`);
    return;
  }
  try {
    for (const [epId, entryId] of running) {
      const st = statuses[epId];
      if (!st) continue;
      // 查询期间旧条目可能被删除并由新一轮替换:旧响应不得结算/删除新条目
      if (irEntryByEpisode.get(epId) !== entryId) continue;
      const t0 = useTaskQueueStore.getState().tasks.find((x) => x.id === entryId);
      const startedAt = t0?.createdAt || Date.now();
      if (!st.processing && st.error) {
        if (!irDiag.settle) continue;
        markIrSettled(epId, 'failed');
        useTaskQueueStore.getState().failTask(entryId, st.error, Date.now() - startedAt);
        console.warn(`[irEntry] IR任务失败 ${t0?.name}: ${st.error}`);
        if (shouldNotifyIrEntry(entryId)) message.error(`IR 优化失败：${st.error}`);
        releaseIrTaskSlotForEntry(entryId);
        irEntryByEpisode.delete(epId);
        irPollingReady.delete(epId);
        irIdleStatusCount.delete(epId);
      } else if (st.irProcessed && !st.processing) {
        if (!irDiag.settle) continue;
        markIrSettled(epId, 'done');
        useTaskQueueStore.getState().completeTask(entryId, { ir: 'completed' }, Date.now() - startedAt);
        console.log(`[irEntry] IR任务完成 ${t0?.name} episode=${epId.slice(0, 8)}`);
        if (shouldNotifyIrEntry(entryId)) message.success('IR 优化完成，结果已落库');
        releaseIrTaskSlotForEntry(entryId);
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
          releaseIrTaskSlotForEntry(entryId);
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
 * 刷新恢复:把「刷新前在途」的 IR 条目重新接回状态轮询(2026-11-07)
 *
 * 背景(用户实报):刷新页面后,IR 条目变成「已取消 / 页面刷新前中断（无任务ID，不可恢复）」——
 * 但那批 IR 其实**跑在后端**(MinimaxH3IrService:inflight 在途 + 缓存表 ir_processed + 失败原因),
 * 前端只是丢了「谁来轮询」这件事。后端 status 端点(/minimaxh3-ir/status)能给出真值:
 * processing(还在跑) / irProcessed(已完成,产物已落库) / error(失败原因)。
 *
 * ⚠️ 厂商隔离:共享任务队列层(taskQueueStore)对所有任务类型一视同仁 —— 刷新前在途的行
 * 一律判「失败/已取消」(它不知道 IR 的真实状态在后端)。**共享层不得出现厂商类型硬编码**,
 * 故「IR 可恢复」这件事由本模块(IR 专属)自己识别与接管:
 * - 识别:共享层产出的刷新中断标记(通用文案 + refreshInterrupted 标记),与任务类型无关;
 * - 接管:复活条目 → 挂回共享结算循环 → 查 status 端点按真值结算(完成/失败/可重试)。
 *
 * 同一片段可能有两条记录(本地持久化副本 + 后端历史合并副本):
 * 优先接管带 backendId 的那条(终态可回写后端行),另一条合并为已取消,避免面板上留两条僵尸条目。
 */

/**
 * 条目是否处于「刷新前在途、被共享层判死」的中间态(IR 专属识别;标记来自共享层通用契约)
 *
 * ⚠️ 一次性语义(2026-11-07 独立复核发现的高危,已修):
 * 共享层的 `metadata.refreshInterrupted` 是**永不复位**的标记(只写不清),若把它当
 * 「可复活」的充分条件,复活后结算为 failed 的条目仍满足判定 → 被反复复活 →
 * 形成「复活↔失败」自持死循环(每 3s 一轮,面板条目在生成中/失败间反复跳,
 * 且每轮一次 status 请求 + 一次后端行回写)。
 * 故:复活判定要求条目**从未被复活/合并过**(一次性标记 irRevived / irMerged),
 * 复活与合并时都把 refreshInterrupted 清掉。
 */
const isRefreshInterruptedIrEntry = (t: TaskEntry): boolean =>
  t.type === 'minimaxh3-ir' &&
  (t.status === 'failed' || t.status === 'cancelled') &&
  !t.metadata?.irRevived &&
  !t.metadata?.irMerged &&
  (REFRESH_INTERRUPTED_ERRORS.has(t.error || '') || t.metadata?.refreshInterrupted === true);

const reattachRestoredIrEntries = () => {
  // 只接管「刷新前在途、被共享层判死」的条目:
  // 本会话在途的条目(creator 预热/手动重优化、pilot trackIrTask)各有自己的轮询,
  // 不在这里接管 —— 避免两条轮询链互相干扰(尤其 idle 计数路径可能误伤在途条目)。
  const candidates = useTaskQueueStore.getState().tasks.filter(isRefreshInterruptedIrEntry);
  if (candidates.length === 0) return;
  const byEpisode = new Map<string, typeof candidates>();
  for (const t of candidates) {
    const ep = t.metadata?.episodeId as string | undefined;
    if (!ep) continue;
    const list = byEpisode.get(ep) || [];
    list.push(t);
    byEpisode.set(ep, list);
  }
  let attached = 0;
  let merged = 0;
  for (const [episodeId, list] of byEpisode) {
    // 本会话已有在途条目(刷新后新发起的)→ 恢复条目不再接管,避免抢走映射
    if (irEntryByEpisode.has(episodeId)) continue;
    // 优先接管带 backendId 的条目(终态回写后端行需要它);同条件下取较新的一条
    list.sort(
      (a, b) =>
        (b.metadata?.backendId ? 1 : 0) - (a.metadata?.backendId ? 1 : 0) || b.createdAt - a.createdAt,
    );
    const [primary, ...rest] = list;
    irEntryByEpisode.set(episodeId, primary.id);
    irPollingReady.add(episodeId);
    irIdleStatusCount.delete(episodeId);
    // 复活条目:共享层判死的「失败/已取消」改回在途,由 status 端点按真值结算。
    // ⚠️ 共享 updateTask 只对 episode-video 做 metadata 浅合并,IR 条目必须**显式展开**,
    // 否则 episodeId/backendId 被清空 → 终态无法回写后端行(行永远停在 running)。
    // 同时打一次性标记 irRevived + 清 refreshInterrupted:防止复活后失败又被再次复活(死循环)。
    useTaskQueueStore.getState().updateTask(primary.id, {
      status: 'polling',
      error: undefined,
      pollCount: 0,
      metadata: {
        ...(primary.metadata || {}),
        refreshInterrupted: false,
        irRevived: true,
      },
    });
    attached += 1;
    for (const dup of rest) {
      // 重复记录:置已取消并打一次性标记 irMerged(否则它仍满足复活判定 → 合并可被撤销)
      useTaskQueueStore.getState().updateTask(dup.id, {
        status: 'cancelled',
        error: '同一片段的重复 IR 记录(已合并,真实状态见另一条)',
        metadata: {
          ...(dup.metadata || {}),
          refreshInterrupted: false,
          irMerged: true,
        },
      });
      merged += 1;
    }
    console.log(
      `[irEntry] 刷新恢复:重新接管 IR 条目「${primary.name}」episode=${episodeId.slice(0, 8)}` +
        `(真实状态在后端 IR 服务,经 status 端点结算)`,
    );
  }
  if (attached > 0) ensureIrPoller();
  if (attached > 0 || merged > 0) {
    console.log(`[irEntry] 刷新恢复汇总 接管=${attached} 合并重复记录=${merged}`);
  }
};

// 任务队列条目变化时(本地持久化恢复 / 后端历史合并 / 新条目)重新接管刷新前的在途 IR 条目。
// 用「id+status+error 签名」去重,避免每次 pollCount 递增都重扫。
let lastIrEntrySig = '';
useTaskQueueStore.subscribe((state) => {
  const sig = state.tasks
    .filter((t) => t.type === 'minimaxh3-ir')
    .map((t) => `${t.id}:${t.status}:${t.error || ''}`)
    .join('|');
  if (sig === lastIrEntrySig) return;
  lastIrEntrySig = sig;
  reattachRestoredIrEntries();
});
// 模块加载时先扫一次(后端历史合并发生在 store 初始化之后 800ms,订阅会再触发一次)
reattachRestoredIrEntries();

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
  options?: {
    notifyOnSettle?: boolean;
    source?: 'manual' | 'prewarm';
    /**
     * IR 输入族(2026-11-07):由调用方从模型列表推导后传入(本模块不依赖 workflow store,
     * 避免与 workflowStore 形成循环引用)。为空 = 口径不明 → 签名退回按精确 model id 比较。
     */
    irClass?: string;
  },
): Promise<string | null> => {
  // 入参签名(不含 reprocess):手动强制重跑与批量预热的入参内容一致,仅执行方式不同
  // 模型维度用「IR 输入族」:同族变体(r2v/r2v-accel/…)IR 输入相同 → 换模型不再触发重跑
  const sig = irPrewarmSignature(body, options?.irClass);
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
  // 批量预热的「在途 IR 任务」限流(2026-11-23):批量生成视频会一次预热几十个片段,
  // 此前是 Promise.allSettled 一次性全部提交 → 请求风暴 + 面板几十条同时「运行中」。
  // 现在超出的在浏览器端排队,前面的任务结算后再提交。
  // 手动「重新 IR 优化」不占本槽位(用户手动优先;后端硬闸门兜底并发)。
  const isPrewarm = options?.source === 'prewarm';
  if (isPrewarm) {
    await acquireIrTaskSlot();
    console.log(
      `[irEntry] IR任务槽位就绪(并发上限=${IR_SERVICE_CONCURRENCY},在途=${irTaskInflight}) ${title}`,
    );
  }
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
        // 2026-11-06:来源与入参标记落 metadata → 随 request_data 进 creator_llm_tasks,
        // 事后可对账「哪条是手动强制重跑(reprocess=true)、哪条是批量预热、哪条命中了缓存」
        irSource: options?.source ?? 'unknown',
        irReprocess: (body as { reprocess?: boolean }).reprocess === true,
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
        irSource: options?.source ?? 'unknown',
        irReprocess: (body as { reprocess?: boolean }).reprocess === true,
      },
    });
  }
  irPollingReady.delete(episodeId);
  irIdleStatusCount.delete(episodeId);
  irEntryByEpisode.set(episodeId, entryId);
  // 记账:本条目占用了「在途 IR 任务」槽位 → 结算(成功/失败/条目消失)时归还(幂等)
  if (isPrewarm) irTaskSlotEntries.add(entryId);
  ensureIrPoller();
  // 登记时机(2026-11-06 独立复核后收敛):**条目建好之后、真正发请求之前**,
  // 单一出口登记(调用方不再各自预登记)。理由:
  // ① 消除「手动提交往返的几秒内点批量生成视频」的竞态——那时若无登记,批量会再发一次
  //    (后端 inflight 能兜住不重复计费,但面板会多出一条「批量预热」条目,正是用户投诉的现象);
  // ② 上面的「复用同片段在途条目」提前返回分支在本行之前 return → **不会改写登记表**,
  //    在途条目自己的签名得以保留(否则会把在途的 sigA 改写成新请求的 sigB,
  //    结算时把 sigB 误标 done,而后端缓存里其实是 sigA 的产物 → 后续误跳过);
  // ③ 受理后按返回状态修正(processing/cached/skipped/失败),不留悬空状态。
  markIrSubmitted(episodeId, sig);
  console.log(`[irEntry] IR优化提交 ${title} promptLen=${body.videoPrompt.length} model=${body.model} duration=${body.duration} ratio=${body.ratio || '(默认)'} refImages=${body.referenceImageUrls?.length ?? 0} 复用条目=${!!reuseEntryId}`);
  await acquireIrSlot();
  try {
    const result = await submitWithRetry(episodeId, title, body);
    // 排队/退避期间条目可能被删除并由同片段新任务替换:旧提交晚返回只记录,不得碰新映射
    if (irEntryByEpisode.get(episodeId) !== entryId) {
      console.log(`[irEntry] 忽略旧一轮 IR 提交晚返回 episode=${episodeId.slice(0, 8)} entry=${entryId} status=${result.status || '(无)'}`);
      // 旧条目已被替换 → 不会再有结算路径归还槽位 → 当场归还(否则槽位泄漏,批量预热排队卡死)
      releaseIrTaskSlotForEntry(entryId);
      return null;
    }
    if (!result.ok) {
      // 重试耗尽或不可重试:条目直接结算失败(出现重试按钮)
      const reason = result.error || 'IR 优化提交失败';
      // 登记置 failed(仅在已登记时):下轮预热不跳过,允许重新发起。
      // 与「IR 执行失败」语义一致——失败不该让该片段永久失去预热机会。
      markIrSettled(episodeId, 'failed');
      useTaskQueueStore.getState().failTask(entryId, reason, 0);
      irEntryByEpisode.delete(episodeId);
      irPollingReady.delete(episodeId);
      console.warn(`[irEntry] IR优化提交失败 ${title}: ${reason}`);
      if (shouldNotifyIrEntry(entryId)) message.error(`IR 优化提交失败：${reason}`);
      releaseIrTaskSlotForEntry(entryId);
      return null;
    }
    if (result.status === 'processing') {
      // 只有明确受理后才允许共享轮询结算,否则旧 irProcessed 可能误报本轮成功
      irPollingReady.add(episodeId);
      // 2026-11-06:受理即登记(手动「重新 IR 优化」也登记)——后续批量预热按签名比对可跳过,
      // 避免面板再出一条同名「IR优化」条目、参数不同时还真实重跑一遍 MiniMax
      markIrSubmitted(episodeId, sig);
    } else if (result.status === 'cached') {
      // 后端缓存命中:本次没有真正调用 MiniMax(零计费)。条目改名标注「复用」,
      // 避免面板上又出现一条同名「IR优化」让人误以为又优化了一遍。
      // ⚠️ metadata 必须**显式展开**既有值:共享 updateTask 的浅合并守卫只对
      // episode-video 生效(共享层 taskQueueStore.ts:449),IR 条目直接传 { irCached }
      // 会把 episodeId/backendId/projectId/notifyOnSettle 全部清空 →
      // ① completeTask 取不到 backendId → 后端行永远停在 running(刷新后又被判
      // 「不可恢复」并成为复活候选);② 面板重试按钮依赖 metadata.episodeId;
      // ③ 手动 IR 丢失终态 toast。
      const cachedEntry = useTaskQueueStore.getState().tasks.find((x) => x.id === entryId);
      useTaskQueueStore.getState().updateTask(entryId, {
        name: `IR复用: ${title}`,
        metadata: { ...(cachedEntry?.metadata || {}), irCached: true },
      });
      useTaskQueueStore.getState().completeTask(entryId, { ir: 'cached' }, Date.now() - (useTaskQueueStore.getState().tasks.find((x) => x.id === entryId)?.createdAt || Date.now()));
      irEntryByEpisode.delete(episodeId);
      irPollingReady.delete(episodeId);
      // 缓存命中 = 该入参已有可用产物,登记为 done(下次预热同签名直接跳过)
      markIrSettled(episodeId, 'done');
      releaseIrTaskSlotForEntry(entryId);
      if (shouldNotifyIrEntry(entryId)) message.success('已有可用 IR 优化结果，无需重复优化');
    } else if (result.status === 'skipped') {
      // skipped=未执行,不是用户取消也不是执行失败;保留 cancelled 历史与原因,不再无声删记录
      const reason = '当前模型或 IR 后端配置不可用，未执行优化';
      useTaskQueueStore.getState().updateTask(entryId, { status: 'cancelled', error: reason });
      irEntryByEpisode.delete(episodeId);
      irPollingReady.delete(episodeId);
      // 登记置 failed:本次根本没跑成 IR,不能让登记停在 'submitted'——
      // 否则下一轮预热会按"签名一致"跳过,该片段既无预热也无 IR 痕迹(IR 静默失效)
      markIrSettled(episodeId, 'failed');
      releaseIrTaskSlotForEntry(entryId);
      console.warn(`[irEntry] IR优化跳过 ${title}: ${reason}`);
      if (shouldNotifyIrEntry(entryId)) message.warning(reason);
    } else {
      // 枚举显式收口:未知响应不能留在途静默空转
      const reason = `IR 优化受理响应异常(status=${result.status || '缺失'})`;
      markIrSettled(episodeId, 'failed');
      useTaskQueueStore.getState().failTask(entryId, reason, 0);
      irEntryByEpisode.delete(episodeId);
      irPollingReady.delete(episodeId);
      releaseIrTaskSlotForEntry(entryId);
      if (shouldNotifyIrEntry(entryId)) message.error(reason);
      return null;
    }
    return entryId;
  } finally {
    releaseIrSlot();
  }
};
