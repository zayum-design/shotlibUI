// 后台 tab 防节流定时器:Chrome 对隐藏≥5分钟的页面把嵌套 setTimeout 链降为 1 次/分钟
// (intensive throttling),批量生成推进/视频轮询在前台外被拖到分钟级——表现为
// 「切 tab 后一个任务结束,下一个任务卡住才提交」。
// Web Worker 的 timer 不受页面可见性节流,把 sleep 计时放进 Worker 即可。
// Worker 创建失败(CSP / 环境不支持)自动降级回主线程 setTimeout,行为同旧实现,零回归。

let worker: Worker | null | undefined;
/** id → { resolve, deadline }：deadline 用于 Worker 崩溃时按剩余时长重新排期 */
const pending = new Map<number, { resolve: () => void; deadline: number }>();
let seq = 0;
/**
 * Worker 崩溃后的「重建冷却期」截止时间戳。
 * 不能永久降级：主线程 setTimeout 在后台 tab 会被节流成 1 次/分钟，
 * 批量队列推进/视频轮询会退化到分钟级 —— 正是本模块存在的理由。
 * 冷却期内不重建；冷却期过后允许重新建 Worker（可能已恢复正常）。
 */
let workerRetryAfter = 0;
/** Worker 崩溃后的重建冷却时长（30s） */
const WORKER_RETRY_COOLDOWN_MS = 30 * 1000;

function getWorker(): Worker | null {
  // worker 三态：
  //   undefined = 尚未初始化 → 走下面的创建流程
  //   Worker    = 可用       → 直接返回
  //   null      = 已知不可用（创建失败或运行时崩溃）→ 冷却期内不重建，冷却期过后允许重建
  if (worker !== undefined) {
    if (worker !== null) return worker;
    if (Date.now() < workerRetryAfter) return null;
  }
  try {
    // Blob 内联 Worker:收到 {id, ms} 后 setTimeout,到点回传 id(一次性 sleep,无需 clear)
    const src = `const timers=new Map();self.onmessage=(e)=>{const{id,ms}=e.data;
const t=setTimeout(()=>{timers.delete(id);self.postMessage(id);},ms);timers.set(id,t);};`;
    const blobUrl = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    const w = new Worker(blobUrl);
    // Blob URL 用完即释放(Worker 已持有引用)
    setTimeout(() => URL.revokeObjectURL(blobUrl), 0);
    w.onmessage = (e: MessageEvent<number>) => {
      const entry = pending.get(e.data);
      if (entry) {
        pending.delete(e.data);
        entry.resolve();
      }
    };
    // Worker 构造成功但脚本执行失败(blob: 被 CSP 拦截 / 环境异常)时只会触发 error 事件,
    // 不会走下面的 catch —— 此时 postMessage 静默丢弃,workerSleep 的 Promise 永不 resolve:
    // 批量队列的 waitEpisodeVideoDone 卡在 await workerSleep(2s) 永久自旋(一条日志都没有),
    // 视频轮询链也不再重新调度 → 表现为「批量只生成一个就停住」且毫无线索。
    // 降级:Worker 报错即切回主线程 setTimeout;已挂起的 sleep 按**剩余时长**重新排期
    // (不能就地 resolve —— 提前唤醒会让调用方的节流假设失效)。
    w.onerror = () => {
      // 只处理「当前 worker」的错误：已被替换/已重建的旧 worker 迟到再抛错时，
      // 若不校验会把健康的当前 worker 置空（变孤儿永不 terminate + 在途 sleep 被提前唤醒）
      if (worker !== w) return;
      console.error('[workerTimer] Worker 运行时错误,降级到主线程 setTimeout(30s 后尝试重建)');
      worker = null;
      workerRetryAfter = Date.now() + WORKER_RETRY_COOLDOWN_MS;
      try { w.terminate(); } catch { /* ignore */ }
      const stuck = [...pending.entries()];
      pending.clear();
      stuck.forEach(([, entry]) => {
        const remain = Math.max(0, entry.deadline - Date.now());
        setTimeout(() => entry.resolve(), remain);
      });
    };
    worker = w;
  } catch {
    worker = null; // 降级:后续 workerSleep 全部走主线程 setTimeout
    workerRetryAfter = Date.now() + WORKER_RETRY_COOLDOWN_MS;
  }
  return worker;
}

/** 后台 tab 不被节流的 sleep;Worker 不可用时降级主线程 setTimeout */
export function workerSleep(ms: number): Promise<void> {
  const w = getWorker();
  if (!w) return new Promise((r) => setTimeout(r, ms));
  const id = ++seq;
  return new Promise<void>((resolve) => {
    pending.set(id, { resolve, deadline: Date.now() + ms });
    w.postMessage({ id, ms });
  });
}
