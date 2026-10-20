/**
 * IR 控制台镜像(dev 专属)——把后端 MinimaxH3IrService 的 IR 全链路日志
 * (判定/组装/表查询/完整请求体/逐次轮询响应原文/优化结果/复用/重置)实时镜像到
 * 浏览器 Console,前缀 [IR后端]。用户要求「在 console 中看到一切」:
 * IR 提交与轮询都发生在服务端,浏览器原生只能看到 HTTP 请求,故经
 * GET /api/creator/episode/minimaxh3-ir/logs 每 3s 增量拉取镜像。
 *
 * 仅开发构建启用(import.meta.env.DEV);生产构建本模块自启动为空操作。
 * 后端重启后 seq 回退,自动重置游标重拉近期日志。
 */
import { API_ENDPOINTS, apiRequest } from '@/shared/config/api';

let started = false;
let timer: ReturnType<typeof setInterval> | null = null;
let lastSeq = 0;

async function pollOnce(): Promise<void> {
  try {
    const resp = (await apiRequest<any>(
      `${API_ENDPOINTS.MINIMAXH3_IR_LOGS}?afterSeq=${lastSeq}`,
      { method: 'GET', timeout: 8000 },
    )) as any;
    const data = resp?.data;
    if (!data) return;
    // 后端重启检测:缓冲 head 小于本地游标 → seq 已重置,归零重拉
    if (typeof data.head === 'number' && data.head > 0 && data.head < lastSeq) {
      lastSeq = 0;
      console.warn('[IR镜像] 检测到后端重启,游标已重置,重新拉取近期日志');
      return;
    }
    const entries: Array<{ seq: number; ts: string; level: string; msg: string }> =
      data.entries || [];
    for (const e of entries) {
      const time = new Date(e.ts).toLocaleTimeString('zh-CN', { hour12: false });
      const line = `[IR后端] #${e.seq} ${time} ${e.msg}`;
      if (e.level === 'warn') console.warn(line);
      else console.log(line);
      lastSeq = Math.max(lastSeq, e.seq);
    }
  } catch {
    // 后端重启窗口/网络瞬断:静默,下轮重试
  }
}

export function startIrConsoleMirror(): void {
  if (started) return;
  started = true;
  if (!(import.meta as any).env?.DEV) return; // 生产构建不镜像
  console.info('[IR镜像] 已启动(dev): 后端 IR 链路日志将以 [IR后端] 前缀实时镜像到本 Console(3s 增量拉取)');
  timer = setInterval(() => { void pollOnce(); }, 3000);
}

// 模块加载即自启动(WorkflowPage 侧效果导入):无需组件挂载钩子
startIrConsoleMirror();

export {};
