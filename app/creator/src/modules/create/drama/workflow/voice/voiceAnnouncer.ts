/**
 * voiceAnnouncer.ts — 批量生成语音播报引擎
 *
 * 用途：批量生成视频时，把「片段N已经生成完毕」「全部片段已经生成完毕」等文本
 * 用 TTS 合成语音并播放出来（用户在跑批时不用一直盯屏幕）。
 *
 * 设计要点：
 * - 音色不硬编码厂商音色 ID：优先用户指定 → 否则按「解说/播报」类名字、
 *   「视频配音」分类、「通用场景」分类依次挑选（见 VOICE_PREFERENCES）。
 *   厂商音色表变了也不会失效。
 * - 已有语音不重复生成：按「音色 + 文本」把生成结果缓存在 IndexedDB
 *   （仓库既有 idbStorage 存储层，用户隔离），命中缓存直接播放；
 *   未命中才调 TTS 接口生成（生成成功后再落缓存）。
 * - 串行播放：所有播报排队依次播放，避免两段语音叠在一起互相盖住。
 * - 播报失败只提示不打断：语音是辅助功能，绝不能因为播报失败让批量队列中断。
 */
import { get, set, del } from 'idb-keyval';
import { message } from '../../../../../shared/utils/message';
import { useVoiceAnnounceStore } from './voiceAnnounceStore';

/**
 * 播报音色的挑选顺序（依次命中即用）：
 * 1. 「谄媚女声」—— 用户指定的播报音色（2026-11-08）
 * 2. 名称含「解说」/「播报」/「旁白」的音色 —— 旁白播报最自然（如「解说小明」）
 * 3. 分类为「视频配音」的音色
 * 4. 分类为「通用场景」的音色
 * 5. 列表第一个
 *
 * ⚠️ 只挑「视频配音」分类是不够的：该分类按厂商音色表顺序排在前面的是
 * 「佩奇猪」「猴哥」这类角色音，做状态播报会很跳。
 * 这里挑的是「音色名称/类别关键词」，不是厂商的具体音色 ID（不硬编码单厂商标识）；
 * 厂商改名/下架时自动落到下一档，不会失效。
 */
const VOICE_PREFERENCES: Array<{ category?: string; nameKeywords?: string[] }> = [
  { nameKeywords: ['谄媚女声'] },
  { nameKeywords: ['解说', '播报', '旁白'] },
  { category: '视频配音' },
  { category: '通用场景' },
];

/**
 * 缓存 key 前缀。
 *
 * ⚠️ 这里**不用**仓库的 `idbStorage`：它的 `setItem` 在配额异常/隐私模式下会把数据
 * 降级写进 localStorage，而 `getItem` 只读 IndexedDB —— 降级写进去的数据永远读不回来，
 * 导致「已有语音直接用文件播放」失效（每次都重新调 TTS、重复计费）。
 * 这里自管两级缓存（IndexedDB 主 + localStorage 兜底），读写对称：
 * IndexedDB 写成功就只写它；写失败才落 localStorage，读时两级都查。
 *
 * 键空间不带用户前缀：缓存内容是「音色 + 固定文案」合成出的通用播报语音，
 * 与用户身份无关（同一浏览器不同账号可共用），也不含任何用户数据。
 */
const CACHE_KEY_PREFIX = 'shotlib:voice-announce:';

/** 单次播报的最长播放时长（毫秒）——看门狗：媒体被浏览器挂起导致 onended 不触发时兜底收尾 */
const PLAYBACK_TIMEOUT_MS = 30000;

/** 是否已提示过「浏览器拦截自动播放」（只提示一次，避免刷屏） */
let autoplayWarned = false;

/** 是否已提示过「语音生成失败」（只提示一次：批量里每个片段都失败时会刷屏） */
let ttsFailWarned = false;

/** 音色解析结果缓存（避免每次播报都重新拉音色列表） */
let speakerPromise: Promise<string | null> | null = null;

/** 播报串行队列：保证两段语音依次播放，不叠音 */
let announceChain: Promise<void> = Promise.resolve();

/** base64 → blob URL（与剧本对白侧同一套换算，mp3） */
function base64ToBlobUrl(base64: string): string {
  const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type: 'audio/mpeg' }));
}

/**
 * 解析播报音色：
 * 用户指定 > 「谄媚女声」> 「解说/播报」类音色 > 「视频配音」分类 > 「通用场景」分类 > 列表第一个；
 * 都没有则返回 null（不播报）。
 */
async function resolveSpeakerId(): Promise<string | null> {
  const override = useVoiceAnnounceStore.getState().speakerId;
  if (override) return override;

  if (!speakerPromise) {
    speakerPromise = (async () => {
      try {
        const { getTTSVoicesApi } = await import('../api/characterApi');
        const res = await getTTSVoicesApi();
        const voices = res?.data?.voices || [];
        if (voices.length === 0) return null;
        for (const pref of VOICE_PREFERENCES) {
          const hit = voices.find((v) => {
            if (pref.category && v.category !== pref.category) return false;
            if (pref.nameKeywords && !pref.nameKeywords.some((kw) => v.name?.includes(kw))) return false;
            return true;
          });
          if (hit) {
            console.log(`[voiceAnnouncer] 播报音色: ${hit.name}(${hit.speaker_id})`);
            return hit.speaker_id;
          }
        }
        return voices[0].speaker_id;
      } catch (e) {
        console.warn('[voiceAnnouncer] 音色列表加载失败:', e);
        return null;
      }
    })();
  }

  const speakerId = await speakerPromise;
  // 解析失败（音色表还没加载/接口异常）不缓存失败结果，允许下次重试
  if (!speakerId) speakerPromise = null;
  return speakerId;
}

/** 缓存 key：音色 + 文本（前缀由读写函数统一加，这里只拼业务部分） */
function buildCacheKey(speakerId: string, text: string): string {
  return `${speakerId}:${text}`;
}

/** 读缓存（base64 mp3）：IndexedDB 主 + localStorage 兜底；未命中返回 null */
async function readCachedAudio(key: string): Promise<string | null> {
  const fullKey = CACHE_KEY_PREFIX + key;
  try {
    const cached = await get<string>(fullKey);
    if (cached) return cached;
  } catch (e) {
    console.warn('[voiceAnnouncer] 读取 IndexedDB 语音缓存失败，改查 localStorage:', e);
  }
  // 兜底读：IndexedDB 写失败时降级写在 localStorage 的那份（读写对称，必须能读回来）
  try {
    const raw = localStorage.getItem(fullKey);
    if (raw) return raw;
  } catch {
    // 隐私模式等场景 localStorage 不可用，忽略
  }
  return null;
}

/** 写缓存：IndexedDB 主；写失败（配额满/隐私模式）落 localStorage 兜底 */
async function writeCachedAudio(key: string, base64: string): Promise<void> {
  const fullKey = CACHE_KEY_PREFIX + key;
  try {
    await set(fullKey, base64);
    return;
  } catch (e) {
    console.warn('[voiceAnnouncer] 写入 IndexedDB 语音缓存失败，降级到 localStorage:', e);
  }
  try {
    localStorage.setItem(fullKey, base64);
  } catch (e) {
    // 两级都写不进去：本次仍能播放，只是下次要重新生成
    console.warn('[voiceAnnouncer] 语音缓存写入失败（两级均不可用）:', e);
  }
}

/** 删除一条缓存（缓存数据损坏时用，保证下次能重新生成而不是一直播坏数据） */
async function removeCachedAudio(key: string): Promise<void> {
  const fullKey = CACHE_KEY_PREFIX + key;
  try {
    await del(fullKey);
  } catch {
    // 忽略
  }
  try {
    localStorage.removeItem(fullKey);
  } catch {
    // 忽略
  }
}

/**
 * 播放一段 base64 mp3，播放结束（或失败）后 resolve。
 *
 * ⚠️ 必须有超时兜底：若媒体被浏览器挂起导致 onended 永不触发，
 * 模块级 announceChain 会永久 pending —— 后续所有播报（片段N、全部完成）全部哑火，
 * 而用户正是「不看屏幕」才需要这个功能，静默失效等于功能不存在。
 *
 * @returns false = 音频数据本身不可用（缓存损坏），true = 数据可用（已播完或播放失败）
 */
function playBase64(base64: string): Promise<boolean> {
  return new Promise((resolve) => {
    let url = '';
    try {
      url = base64ToBlobUrl(base64);
    } catch (e) {
      console.warn('[voiceAnnouncer] 音频换算失败（缓存数据可能已损坏）:', e);
      resolve(false);
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (dataUsable: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      URL.revokeObjectURL(url);
      resolve(dataUsable);
    };
    // 看门狗：无论 onended 是否来，最多等 PLAYBACK_TIMEOUT_MS 就收尾，绝不卡死播报链
    timer = setTimeout(() => {
      console.warn('[voiceAnnouncer] 播放超时（onended 未触发），强制收尾以免阻塞后续播报');
      finish(true);
    }, PLAYBACK_TIMEOUT_MS);
    try {
      const audio = new Audio(url);
      audio.onended = () => finish(true);
      audio.onerror = () => {
        console.warn('[voiceAnnouncer] 音频播放出错');
        finish(true);
      };
      audio.play().catch((err: any) => {
        if (err?.name === 'NotAllowedError') {
          // 浏览器自动播放策略：页面本次会话没有用户交互时拦截
          console.warn('[voiceAnnouncer] 浏览器拦截自动播放（需要一次用户交互）');
          if (!autoplayWarned) {
            autoplayWarned = true;
            message.warning('浏览器拦截了语音播报，请先在页面上点击任意位置，播报才会出声');
          }
        } else {
          console.warn('[voiceAnnouncer] 播放失败:', err);
        }
        finish(true);
      });
    } catch (e) {
      // 极端情况：new Audio / play 同步抛错（此时不会有 onended，兜底收尾）
      console.warn('[voiceAnnouncer] 播放初始化失败:', e);
      finish(false);
    }
  });
}

/**
 * 语音生成失败提示（每次会话只提示一次）：
 * 批量里每个片段都会播报，若每次失败都弹 toast 会把提示区刷爆。
 */
function notifyTtsFailed(reason?: string): void {
  if (ttsFailWarned) return;
  ttsFailWarned = true;
  message.warning(`语音播报生成失败：${reason || '未知错误'}`);
}

/**
 * 生成（或取缓存）并播放一段语音。内部串行排队，调用方无需等待。
 */
async function doAnnounce(text: string): Promise<void> {
  const trimmed = text.trim();
  if (!trimmed) return;

  const speakerId = await resolveSpeakerId();
  if (!speakerId) {
    console.warn('[voiceAnnouncer] 无可用音色，跳过播报:', trimmed);
    notifyTtsFailed('未获取到 TTS 音色（检查后端语音合成配置）');
    return;
  }

  const key = buildCacheKey(speakerId, trimmed);
  let base64 = await readCachedAudio(key);
  if (base64) {
    console.log(`[voiceAnnouncer] 命中语音缓存，直接播放: ${trimmed}`);
  } else {
    console.log(`[voiceAnnouncer] 语音缓存未命中，调用 TTS 生成: ${trimmed}`);
    try {
      const { generateTTSApi } = await import('../api/characterApi');
      const res = await generateTTSApi({ speakerId, text: trimmed });
      if (!res?.success || !res.data?.audioBase64) {
        console.warn('[voiceAnnouncer] 语音生成失败:', res?.error);
        notifyTtsFailed(res?.error);
        return;
      }
      base64 = res.data.audioBase64;
      // 先落缓存再播放：下次同一句直接用文件，不再调 TTS
      await writeCachedAudio(key, base64);
    } catch (e: any) {
      console.warn('[voiceAnnouncer] 语音生成异常:', e);
      notifyTtsFailed(e?.message || '网络异常');
      return;
    }
  }

  const usable = await playBase64(base64);
  if (!usable) {
    // 缓存数据损坏：删掉它，下次重新生成（否则每次都播一段坏数据）
    console.warn('[voiceAnnouncer] 语音数据不可用，已清除缓存条目:', trimmed);
    await removeCachedAudio(key);
  }
}

/**
 * 播报一段文本（自动排队，串行播放）。
 * @param force true 时忽略「语音播报」开关强制播报（用于「试听」按钮）
 */
export function announce(text: string, options?: { force?: boolean }): Promise<void> {
  const enabled = options?.force || useVoiceAnnounceStore.getState().enabled;
  if (!enabled) return Promise.resolve();
  announceChain = announceChain
    .then(() => doAnnounce(text))
    .catch((e) => {
      console.warn('[voiceAnnouncer] 播报失败:', e);
    });
  return announceChain;
}

/**
 * 播报「片段N已经生成完毕」。
 *
 * N 取「可见片段列表」下标 + 1 —— 与片段 tab 上的「片段1/片段2…」标签同源
 * （getVisibleEpisodes 与 UI 的 tab 渲染用的是同一份定义），不会出现
 * 「播报片段3但界面是片段5」的下标漂移。
 *
 * @param episodeId 刚生成完毕的片段 id
 */
export async function announceEpisodeDone(episodeId: string): Promise<void> {
  if (!useVoiceAnnounceStore.getState().enabled) return;
  try {
    // 动态 import：避开 voice → workflowStore → batchVideoQueue → voice 的静态循环依赖
    const { useWorkflowStore } = await import('../stores/workflowStore');
    const { getVisibleEpisodes } = await import('../stores/workflowStore.episode');
    const visible = getVisibleEpisodes(useWorkflowStore.getState().episodes);
    const index = visible.findIndex((ep) => ep.id === episodeId);
    if (index < 0) {
      console.warn('[voiceAnnouncer] 片段不在可见列表中，跳过播报:', episodeId);
      return;
    }
    await announce(`片段${index + 1}已经生成完毕`);
  } catch (e) {
    console.warn('[voiceAnnouncer] 播报片段完成失败:', e);
  }
}

/**
 * 播报批量结束汇总。
 * @param succeeded 成功片段数
 * @param failedCount 失败片段数
 * @param skippedCount 被跳过（衍生链断）的片段数
 */
export async function announceBatchFinished(
  succeeded: number,
  failedCount: number,
  skippedCount: number,
): Promise<void> {
  if (!useVoiceAnnounceStore.getState().enabled) return;
  try {
    if (failedCount === 0 && skippedCount === 0) {
      await announce('全部片段已经生成完毕');
      return;
    }
    const parts = [`成功${succeeded}个`];
    if (failedCount > 0) parts.push(`失败${failedCount}个`);
    if (skippedCount > 0) parts.push(`跳过${skippedCount}个`);
    await announce(`批量生成结束，${parts.join('，')}`);
  } catch (e) {
    console.warn('[voiceAnnouncer] 播报批量结束失败:', e);
  }
}
