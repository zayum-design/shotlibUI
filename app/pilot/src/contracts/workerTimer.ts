// 后台 tab 防节流定时器（pilot 版）
// 来源：app/creator/src/shared/utils/workerTimer.ts 逐行复制。
// 原理：Chrome 对隐藏≥5分钟的页面把嵌套 setTimeout 链降为 1 次/分钟
// (intensive throttling)，批量生成推进/视频轮询在前台外被拖到分钟级。
// Web Worker 的 timer 不受页面可见性节流，把 sleep 计时放进 Worker 即可。
// Worker 创建失败(CSP / 环境不支持)自动降级回主线程 setTimeout，行为同旧实现，零回归。

let worker: Worker | null | undefined;
const pending = new Map<number, () => void>();
let seq = 0;

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    // Blob 内联 Worker:收到 {id, ms} 后 setTimeout,到点回传 id(一次性 sleep,无需 clear)
    const src = `const timers=new Map();self.onmessage=(e)=>{const{id,ms}=e.data;
const t=setTimeout(()=>{timers.delete(id);self.postMessage(id);},ms);timers.set(id,t);};`;
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    w.onmessage = (e: MessageEvent<number>) => {
      const resolve = pending.get(e.data);
      if (resolve) {
        pending.delete(e.data);
        resolve();
      }
    };
    worker = w;
  } catch {
    worker = null; // 降级:后续 workerSleep 全部走主线程 setTimeout
  }
  return worker;
}

/** 后台 tab 不被节流的 sleep;Worker 不可用时降级主线程 setTimeout */
export function workerSleep(ms: number): Promise<void> {
  const w = getWorker();
  if (!w) return new Promise((r) => setTimeout(r, ms));
  const id = ++seq;
  return new Promise<void>((resolve) => {
    pending.set(id, resolve);
    w.postMessage({ id, ms });
  });
}
