/**
 * videoDurationUtils.ts — 视频时长探测与格式化
 *
 * 口径统一（Step5「片段合计时长」与「生成统计弹窗」共用同一份实现）：
 * - 合计时长按**实际出片**统计（读视频元数据 duration），不是「分镜时长之和」
 *   （分镜时长是计划值，视频模型实际出片时长常与之不同）
 * - 探测结果按 URL 缓存（同一 URL 内容不变），重复打开弹窗不再发请求
 */

/**
 * 视频时长缓存：URL → 秒数（探测成功才写入）
 * 模块级（而非组件 state）：弹窗关闭再打开时直接命中，秒出结果
 */
const durationCache = new Map<string, number>();

/** 缓存上限（防止长时间会话无限增长；超出后按插入顺序淘汰最旧的） */
const CACHE_MAX_SIZE = 500;

/**
 * 探测失败冷却：URL → 冷却截止时间戳（ms）
 * 冷却期太长的副作用：一次网络抖动会让同一 URL 在冷却期内一直被当成"失效"，
 * Step5 那边也会跟着少算（它没有重试入口）——故取较短冷却。
 */
const failureCooldown = new Map<string, number>();
/** 硬失败（地址失效/格式不支持）冷却时长 */
const ERROR_COOLDOWN_MS = 60 * 1000;
/** 超时冷却时长：网络慢 ≠ 地址失效，短冷却即可重试 */
const TIMEOUT_COOLDOWN_MS = 30 * 1000;
/** 单个视频探测超时（ms）：连接卡死/网关不回包时必须兜底，否则整条探测链会被拖死 */
const PROBE_TIMEOUT_MS = 15_000;

/** 在途探测去重：同一 URL 的并发请求共享同一个 Promise */
const inFlight = new Map<string, Promise<number | null>>();

/** 秒数格式化为「1小时20分钟15秒 / 40分钟6秒 / 6秒」 */
export const formatDuration = (totalSeconds: number): string => {
  let s = Math.round(totalSeconds);
  const h = Math.floor(s / 3600);
  s %= 3600;
  const m = Math.floor(s / 60);
  const sec = s % 60;
  if (h > 0) return `${h}小时${m}分钟${sec}秒`;
  if (m > 0) return `${m}分钟${sec}秒`;
  return `${sec}秒`;
};

/** 读取缓存的视频时长（秒）；未探测过返回 undefined */
export const getCachedVideoDuration = (url: string): number | undefined =>
  durationCache.get(url);

/**
 * 隐藏挂载点
 *
 * 多数浏览器（Chrome）对游离的 <video> 也会发起请求，但 Safari 要求媒体元素
 * 在文档中才会真正加载。挂到一个 1px 透明容器里，两种浏览器行为一致。
 */
let probeHost: HTMLDivElement | null = null;
const getProbeHost = (): HTMLDivElement | null => {
  if (typeof document === 'undefined' || !document.body) return null;
  if (!probeHost) {
    probeHost = document.createElement('div');
    probeHost.style.cssText =
      'position:absolute;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none;';
    document.body.appendChild(probeHost);
  }
  return probeHost;
};

/** 真正发起一次探测（不含缓存/去重逻辑）；timedOut 区分「超时」与「硬失败」 */
const probeOnce = (url: string): Promise<{ seconds: number | null; timedOut: boolean }> =>
  new Promise((resolve) => {
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.src = url;
    const host = getProbeHost();
    if (host) host.appendChild(video);

    let settled = false;
    const finish = (seconds: number | null, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute('src');
      video.load();
      if (video.parentNode) video.parentNode.removeChild(video);
      resolve({ seconds, timedOut });
    };

    // 超时兜底：连接卡死时事件永不触发，Promise 会永久挂起 → 探测池被拖死
    const timer = setTimeout(() => finish(null, true), PROBE_TIMEOUT_MS);

    video.onloadedmetadata = () => {
      const d = video.duration;
      if (Number.isFinite(d) && d > 0) finish(d);
      else finish(null);
    };
    video.onerror = () => finish(null);
  });

/**
 * 探测单个视频时长（秒）
 * - 命中缓存直接返回
 * - 失败冷却期内直接返回 null（失效链接不反复打；超时只短冷却，很快可重试）
 * - 同一 URL 的并发调用共享一次请求
 * - 失败（网络错误 / 格式不支持 / URL 失效 / 超时）返回 null，不抛异常
 */
export const probeVideoDuration = (url: string): Promise<number | null> => {
  const cached = durationCache.get(url);
  if (cached !== undefined) return Promise.resolve(cached);
  if (!url || typeof document === 'undefined') return Promise.resolve(null);

  const cooldownUntil = failureCooldown.get(url);
  if (cooldownUntil !== undefined) {
    if (cooldownUntil > Date.now()) return Promise.resolve(null);
    failureCooldown.delete(url);
  }

  const existing = inFlight.get(url);
  if (existing) return existing;

  const promise = probeOnce(url)
    .then(({ seconds, timedOut }) => {
      if (seconds !== null) {
        durationCache.set(url, seconds);
        // 缓存上限：超出后淘汰最早写入的（Map 保持插入顺序）
        if (durationCache.size > CACHE_MAX_SIZE) {
          const oldest = durationCache.keys().next().value;
          if (oldest) durationCache.delete(oldest);
        }
        failureCooldown.delete(url);
      } else {
        // 硬失败（地址失效）锁 60 秒；超时只锁 30 秒 —— 慢响应不等于链接失效
        failureCooldown.set(
          url,
          Date.now() + (timedOut ? TIMEOUT_COOLDOWN_MS : ERROR_COOLDOWN_MS),
        );
      }
      return seconds;
    })
    .finally(() => {
      inFlight.delete(url);
    });

  inFlight.set(url, promise);
  return promise;
};

/** 格式化「最近生成时间」：今天显示时分，其余显示月-日 时分 */
export const formatGeneratedAt = (timestamp?: number): string => {
  if (!timestamp || !Number.isFinite(timestamp)) return '—';
  const d = new Date(timestamp);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const today = new Date();
  const isToday =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  return isToday ? hm : `${d.getMonth() + 1}-${pad(d.getDate())} ${hm}`;
};
