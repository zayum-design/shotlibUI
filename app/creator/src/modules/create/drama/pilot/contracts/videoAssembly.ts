/**
 * videoAssembly.ts — pilot 版「片段视频参考装配 + prompt 加工链」
 *
 * 复刻自 app/creator:
 *   - workflowStore.episode.utils.ts buildUniversalReferenceRequest (L759-1340)
 *   - workflowStore.episode.utils.ts convertPromptToHtml 及其辅助 (L214-645)
 *   - workflowStore.episode.utils.ts withVideoPromptSuffix/withVisualStyleSuffix/withDerivativeGuidance (L9-203)
 *   - workflowStore.episode.utils.ts buildActingPrefix (L778-797)
 *   - workflowStore.episode.video.ts isDerivativeVideoRefMode (L129-131)
 *   - workflowUtils.ts filterCharacterPortraitsByEpisode (L893-926)
 *
 * 裁剪原则:
 *   - 合规链路(Seedance 厂商 asset:// 替换)整体裁剪:pilot 只用公网 URL,
 *     replaceUrlWithAssetId 恒为恒等函数(原样返回)。
 *   - 依赖 workflowStore get() 的全局状态(currentEpisodeNumber / props /
 *     episodeMaxDuration / styleHints)全部改为显式参数传入。
 *   - 厂商 formatter(仅 volcengine 注册)改为可选注入参数,缺省走 creator 同款
 *     「参考锁定块 + 内联 [图N]」兜底路径。
 *
 * 纯函数、无副作用(仅 console 日志),可单测。
 */
import type { Character, Scene, Episode, Prop } from '@/modules/create/drama/pilot/contracts/types';
import { checkShotDialogueTiming, formatDialogueTimingWarning, checkEpisodeDialogueCapacity, formatEpisodeCapacityWarning, getEpisodeDialogueMaxChars } from '@/modules/create/drama/workflow/utils/dialogueTiming';
import {
  convertCharacterTokens,
  normalizeSubjectMarkerColons,
  protectDialogueSegments,
  restoreDialogueSegments,
  stripMarkersInDialogue,
} from '@/shared/utils/characterTokenUtils';

// ========== 模型描述(pilot 侧最小口径) ==========
/** 视频模型最小描述:与 creator ModelConfig 的已用字段保持结构兼容 */
export interface PilotVideoModel {
  id: string;
  /** 模型类型,referenceModel 兜底查找 'video' 型模型用(creator L1279) */
  type?: string;
  provider?: string;
  supports?: Record<string, boolean>;
  disabled?: boolean;
  duration?: { max?: number };
}

// ========== 参数与结果 ==========
export interface UniversalReferenceParams {
  episode: Episode;
  characters: Character[];
  scenes: Scene[];
  props?: Prop[];
  /** 未按分集过滤的原始角色列表:显式 @<portrait> 标签解析形象照图片时兜底
   * (characters 经 filterCharacterPortraitsByEpisode 过滤后,非当前分集的形象照
   * imageUrl 被清空,但用户在提示词中显式引用的形象照是 deliberate 的,应始终解析提交) */
  unfilteredCharacters?: Character[];
  /** 当前分集号:形象照名解析只收录本集与未标记分集的形象照(防串装束) */
  currentEpisodeNumber?: number;
  /** 片段总时长上限(秒),默认 15;长片段模型(如 seedance2.5)为 30 */
  maxTotalDuration?: number;
  /** 衍生片段「参考视频=视频延长」方式:上一片段视频(公网 URL),排在参考视频数组首位 */
  derivativePrevVideoUrl?: string;
  /** step1 视觉风格提示词(子风格 hint + 画风 hint):追加到 processedPrompt 尾部 */
  styleHints?: Array<string | undefined>;
  /** 画幅(creator 从项目配置取,这里显式传入) */
  aspectRatio?: string;
  /** 可选:厂商视频提示词 formatter(仅 volcengine 在 creator 注册;pilot 默认不注入) */
  getFormatter?: (provider: string) => VideoPromptFormatter | undefined;
  /**
   * 创作模式(项目级):决定 episode 级对白容量上限(付费短剧 60 / 故事短片 50)。
   * 缺省按基座默认(60)判定。
   */
  creationMode?: string;
  /**
   * 静默模式(2026-11-06):抑制本函数的诊断日志。
   * UI 侧「参考图数量预览」会复用本函数取真实装配结果(避免复刻计数逻辑漂移),
   * 但预览不该刷 11 条装配日志——提交路径不传此参数,日志行为不变。
   */
  silent?: boolean;
}

export interface DerivativeFirstFrame {
  shotIndex: number;
  imageUrl: string;
}

export interface UniversalReferenceResult {
  /** 去重后参考图(公网 URL,无 asset://) */
  referenceImageUrls: string[];
  /** episode.model 支持 reference_image 用之,否则回退首个 supports 模型 */
  referenceModel: string;
  /** min(Σshot.duration, maxTotalDuration) */
  totalDuration: number;
  referenceVideos?: string[];
  referenceAudios?: string[];
  referenceAudioMap?: Record<string, string>;
  /** 衍生尾帧后置拼接(H3 context_ir 新契约,仅 supports.context_ir 模型非空) */
  derivativeFirstFrames?: DerivativeFirstFrame[];
  /** 加工后的 videoPrompt(约束后缀 + 风格后缀；表演指令前缀已于 2026-11-13 停用) */
  processedPrompt: string;
  /** false → 调用方回退纯文生 /episode/:id/video */
  hasReferences: boolean;
  /** 原始模型(episode.model) */
  originalModel: string;
  /** 首尾分镜参考图诊断字段(creator 同款出口字段) */
  firstShotReferenceImageUrl?: string;
  lastShotReferenceImageUrl?: string;
}

/** 厂商 formatter 签名(与 creator VideoPromptFormatter 同源) */
export type VideoPromptFormatter = (
  shots: any[],
  characters: Character[],
  scenes: Scene[],
  charIdToFaceImageNum: Map<string, number>,
  charIdToCostumeImageNum: Map<string, number>,
  charIdToAudioNum: Map<string, number>,
  sceneIdToImageNum: Map<string, number>,
  shotFirstFrameMap: Map<number, number>,
  charIdToPortraitImageNum: Map<string, number>,
) => string;

// ========== 视频提示词统一约束后缀 ==========
// 来源:workflowStore.episode.utils.ts:9-46
export const VIDEO_PROMPT_SUFFIX =
  '无字幕、无文字、无 Logo、无水印，禁止分身与双胞胎效果，同一画面每个角色仅一人，人眼正常不发光，除提示词明确要求方言外一律普通话，禁止生成背景音乐，但环境音必须要有';

// 存量数据中历史后缀的构成短语(任意组合、任意顺序出现在句尾)
// 新旧短语并列:strip 时新旧后缀都能幂等剥离
const LEGACY_SUFFIX_PHRASES = [
  '保持无字幕',
  '不生成任何文字/字幕/水印/Logo',
  '不生成任何文字/字幕/水印/LOGO',
  '不要生成水印',
  '禁止双胞胎效果',
  '不要生成任何文字、Logo 或水印',
  '视频全程禁止出现外形、着装、配饰完全一致的人物',
  '禁止同款分身与双胞胎效果',
  '同一画面中每个角色仅保留单个对应人物',
  '人物为正常人眼、不发光',
  '除非提示词中明确要求方言，全部使用普通话，严禁出现方言',
  '无字幕、无文字、无 Logo、无水印',
  '禁止分身与双胞胎效果',
  '同一画面每个角色仅一人',
  '人眼正常不发光',
  '除提示词明确要求方言外一律普通话',
  '禁止生成背景音乐',
  '但环境音必须要有',
];

/**
 * 剥离提示词中的历史约束后缀(连同前置标点)
 * 来源:workflowStore.episode.utils.ts:48-71
 */
export function stripVideoPromptSuffix(prompt: string): string {
  if (!prompt) return prompt;
  let text = prompt;
  for (const phrase of LEGACY_SUFFIX_PHRASES) {
    text = text.replace(
      new RegExp(`[，,。、\\s]*${phrase.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`, 'g'),
      () => '',
    );
  }
  return text
    .replace(/[，,、]\s*[。．.]/g, '。')
    .replace(/[，,、]{2,}/g, '，')
    .replace(/[，,、\s]+$/g, '')
    .trim();
}

/**
 * 提交视频生成前的提示词规范化:剥离旧后缀 + 追加统一约束后缀
 * 来源:workflowStore.episode.utils.ts:73-79
 */
export function withVideoPromptSuffix(prompt: string): string {
  const clean = stripVideoPromptSuffix(prompt);
  return clean ? `${clean}，${VIDEO_PROMPT_SUFFIX}` : VIDEO_PROMPT_SUFFIX;
}

// ========== 画风信号词与锚定句(与后端 detectRenderKind 同源) ==========
// 来源:workflowStore.episode.utils.ts:81-150
const ANIME_3D_CEL_STYLE_SIGNALS = [
  '三渲二', 'cel-shading', 'cel-shaded', 'Cel-Shading', 'cel shading', 'Cel Shading',
];

const ANIME_3D_STYLE_SIGNALS = [
  '3d动漫', '3D动漫', '3d动画', '3D动画', '3d动', '3D动',
  '皮克斯', 'pixar', 'Pixar', '梦工厂', 'dreamworks', 'Dreamworks', 'DreamWorks',
  '迪士尼3d', '迪士尼3D', '照明娱乐', 'illumination', 'Illumination',
  '原神', '星穹铁道', '二次元3d', '二次元3D', '国漫3d', '国漫3D',
  '三渲二', '卡通渲染', 'cel-shading', 'cel shading', 'Cel-Shading',
  '3dcg', '3dCG', '3D CG', '3d cg',
];

const ANIME_STYLE_SIGNALS = [
  '动漫', '动画', '漫画', 'anime', 'Anime', 'ANIME',
  '新海诚', '吉卜力', '宫崎骏', '京阿尼', '京都动画', '扳机社', 'TRIGGER',
  'MAPPA', '飞碟社', 'Ufotable', '赛璐', 'Q版', '卡通', '二次元', '韩漫',
  'webtoon', 'Webtoon', 'WEBTOON', '2d动', '2D动',
  '骨头社', 'BONES', 'bones', 'MADHOUSE', 'madhouse',
  'SHAFT', 'shaft', '今敏', '汤浅政明', '汤浅',
  '大友克洋', '阿基拉', 'AKIRA', 'akira', '庵野秀明', '福音战士',
];

const PAINTING_STYLE_SIGNALS = [
  '水彩', '油画', '水墨', '浮世绘', '插画', '绘本', '印象派', '蜡笔',
  '马赛克', '拜占庭', '文艺复兴', '达芬奇', '米开朗基罗',
  '达利', '马格利特', '丙烯', '版画',
  '手绘',
];

const ANIME_VIDEO_ANCHOR =
  '画面为2D动漫赛璐璐平涂上色，清晰线条描边，人物与场景严格保持参考图的动漫画风，非3D渲染，非真人实拍质感';

const ANIME_3D_VIDEO_ANCHOR =
  '画面为3D渲染动画电影质感，三维角色造型圆润饱满，卡通渲染材质细腻，人物与场景严格保持参考图的3D动漫画风，非真人实拍，非写实仿真人';

// 三渲二锚定句(2026-11-14):通用 3D 句锚「3D渲染动画电影质感」(皮克斯级全 3D CG),
// 会把块面明暗的三渲二稀释成全 3D;本句锚「3D模型基底 + 块面明暗 + 干净轮廓线」。
const ANIME_3D_CEL_VIDEO_ANCHOR =
  '画面为3D卡通渲染（三渲二）质感，3D模型基底加块面明暗，干净轮廓线，柔和体积阴影，人物与场景严格保持参考图的3D动漫画风，非真人实拍，非写实仿真人，非2D平面插画';

const PAINTING_VIDEO_ANCHOR =
  '画面为手绘绘画艺术质感，保留笔触与颜料肌理的手绘质感，人物与场景严格保持参考图的绘画画风，非真人实拍，非照片写实质感';

/**
 * 为视频/首末帧提示词追加 step1 选择的视觉风格提示词(子风格 hint + 画风 hint)。
 * 四态互斥检测顺序:3D 动漫 → 2D 动漫 → 手绘绘画 → 写实(无锚,仅拼 hint)。
 * 幂等:hint 已包含在 prompt 中即跳过;全部 hint 为空时原样返回。
 * 来源:workflowStore.episode.utils.ts:152-190
 */
export function withVisualStyleSuffix(
  prompt: string,
  hints?: Array<string | undefined>,
): string {
  if (!prompt) return prompt;
  const parts = (hints || [])
    .map((h) => (h || '').trim())
    .filter((h, idx, arr) => h && arr.indexOf(h) === idx);
  if (parts.length === 0) return prompt;
  const missing = parts.filter((p) => !prompt.includes(p));
  if (missing.length === 0) return prompt;
  const joined = missing.join('，');
  const anchor = ANIME_3D_CEL_STYLE_SIGNALS.some((s) => joined.includes(s))
    ? ANIME_3D_CEL_VIDEO_ANCHOR
    : ANIME_3D_STYLE_SIGNALS.some((s) => joined.includes(s))
      ? ANIME_3D_VIDEO_ANCHOR
      : ANIME_STYLE_SIGNALS.some((s) => joined.includes(s))
        ? ANIME_VIDEO_ANCHOR
        : PAINTING_STYLE_SIGNALS.some((s) => joined.includes(s))
          ? PAINTING_VIDEO_ANCHOR
          : '';
  const styleText =
    anchor && !prompt.includes(anchor)
      ? `${joined}，${anchor}`
      : joined;
  return `${prompt}，${styleText}`;
}

/**
 * 把衍生片段首帧引导语(如「向后延续<Video 1>,」)插入到【分镜时间线】之前。
 * 引导语必须紧贴镜头内容。
 * 来源:workflowStore.episode.utils.ts:192-203
 */
export function withDerivativeGuidance(prompt: string, guidance: string): string {
  if (!guidance) return prompt;
  return prompt.includes('【分镜时间线】')
    ? prompt.replace('【分镜时间线】', `${guidance}\n【分镜时间线】`)
    : `${guidance}${prompt}`;
}

/**
 * 形象照标记名规范化:剥离全/半角括号注释段,用于精确匹配失败后的二次匹配。
 * 来源:workflowStore.episode.utils.ts:229-239
 */
export function normalizePortraitLookupName(name: string): string {
  return (name || '').replace(/[（(][^（）()]*[)）]/g, '').trim();
}

/**
 * 按分集过滤角色形象照,多视图跨集共享。
 * 回退语义:本集没有任何可用形象照时保留历史分集(episodeNumber < 当前集)形象照;
 * 未来分集形象照一律清空(防跨集串装束)。
 * 来源:workflowUtils.ts:893-926
 */
export function filterCharacterPortraitsByEpisode(
  characters: Character[],
  episodeNumber: number,
): Character[] {
  return characters.map((c) => {
    const fullBodyImages = c.fullBodyImages || [];
    const hasCurrentPortrait = fullBodyImages.some(
      (img) =>
        (img.episodeNumber === undefined || img.episodeNumber === episodeNumber) &&
        !!img.imageUrl,
    );
    return {
      ...c,
      fullBodyImages: fullBodyImages.map((img) => {
        if (img.episodeNumber === undefined || img.episodeNumber === episodeNumber) return img;
        if (img.episodeNumber > episodeNumber) return { ...img, imageUrl: '', assetId: '' };
        return hasCurrentPortrait ? { ...img, imageUrl: '', assetId: '' } : img;
      }),
    };
  });
}

/**
 * 衍生片段是否走「参考视频」(视频延长)方式:isDerivative 开启且参考方式显式为 'video'。
 * 缺省视为 'first_frame'(首帧参考,尾帧参考)。
 * 来源:workflowStore.episode.video.ts:129-131
 */
export function isDerivativeVideoRefMode(episode: {
  isDerivative?: boolean;
  derivativeRefMode?: string;
}): boolean {
  return !!episode.isDerivative && (episode.derivativeRefMode ?? 'first_frame') === 'video';
}

/**
 * pilot 合规恒等函数:pilot 只用公网 URL,原样返回。
 * (creator 版为 Seedance 合规链路的 asset:// 替换,见
 *  workflowStore.episode.video.ts:255-258 replaceUrlWithAssetId,
 *  本文件整体裁剪,pilot 恒为公网 URL)
 */
export function replaceUrlWithAssetId(url: string): string {
  return url;
}

// ========== convertPromptToHtml 及其辅助 ==========

/**
 * 扫描文本,将显式标记 `【角色:姓名】` / `【场景:名称】` / `【形象照:名称】` / `【道具:名称】`
 * 转换为结构化标签,保留其它标记不变。
 * 返回替换后的文本,以及占位符 -> 标签的映射(用于后续还原)。
 * 来源:workflowStore.episode.utils.ts:421-581
 */
function replaceExplicitTags(
  prompt: string,
  charMap: Map<string, string>,
  sceneMap: Map<string, string>,
  portraitMap: Map<string, { charId: string; portraitIndex: number }>,
  portraitByChar?: Map<string, Map<string, number>>,
  propMap?: Map<string, string>,
  multiViewCharIds?: Set<string>,
  /** 第 1 步 protect 的占位符 → 原标签映射:混合形态【角色:@<role …>名</role>】的归属反查用 */
  protectedTags?: Map<string, string>,
): { text: string; placeholders: Map<string, string> } {
  const result: string[] = [];
  const placeholders = new Map<string, string>();
  let placeholderIndex = 0;
  let i = 0;
  // 最近解析到的角色ID:形象照标记优先归属到该角色,避免跨角色同名形象照错配
  let lastCharId: string | null = null;

  while (i < prompt.length) {
    if (prompt.startsWith('【角色:', i)) {
      const end = prompt.indexOf('】', i);
      if (end !== -1) {
        const name = prompt.slice(i + 4, end).trim();
        const charId = charMap.get(name);
        if (charId) {
          lastCharId = charId;
          const placeholder = `__TAG_${placeholderIndex++}__`;
          const tag = `@<role character-id="${charId}">${name}</role>`;
          placeholders.set(placeholder, tag);
          result.push(placeholder);
        } else {
          // 混合形态【角色:@<role …>名</role>】:内嵌标签已被 protect 换成占位符,
          // 从占位符反查原标签提取 character-id,仅更新 lastCharId 归属语境
          const prot = (name.match(/__PROT_\d+__/) || [])[0];
          const embedded = name.match(/character-id="([^"]+)"/)
            || (prot ? protectedTags?.get(prot)?.match(/character-id="([^"]+)"/) : null);
          if (embedded) lastCharId = embedded[1];
          result.push(prompt.slice(i, end + 1));
        }
        i = end + 1;
        continue;
      }
    }

    if (prompt.startsWith('【场景:', i)) {
      const end = prompt.indexOf('】', i);
      if (end !== -1) {
        const name = prompt.slice(i + 4, end).trim();
        const sceneId = sceneMap.get(name);
        if (sceneId) {
          const placeholder = `__TAG_${placeholderIndex++}__`;
          const tag = `#<scene scene-id="${sceneId}">${name}</scene>`;
          placeholders.set(placeholder, tag);
          result.push(placeholder);
        } else {
          result.push(prompt.slice(i, end + 1));
        }
        i = end + 1;
        continue;
      }
    }

    if (prompt.startsWith('【道具:', i)) {
      const end = prompt.indexOf('】', i);
      if (end !== -1) {
        const name = prompt.slice(i + 4, end).trim();
        const imageUrl = propMap?.get(name);
        if (imageUrl) {
          // 道具转为 !<ref> 参考附件标签:replaceRefAssetTags 自动收集为参考图
          const placeholder = `__TAG_${placeholderIndex++}__`;
          const tag = `!<ref url="${imageUrl}" type="image">${name}</ref>`;
          placeholders.set(placeholder, tag);
          result.push(placeholder);
        } else {
          // 无图道具:剔除标记保留纯文本名,避免产生无效引用
          result.push(name);
        }
        i = end + 1;
        continue;
      }
    }

    if (prompt.startsWith('【形象照:', i)) {
      const end = prompt.indexOf('】', i);
      if (end !== -1) {
        const name = prompt.slice(i + 5, end).trim();
        // 优先归属到前文最近的【角色:X】;同名形象照全局兜底取第一个
        const scopedIndex = lastCharId ? portraitByChar?.get(lastCharId)?.get(name) : undefined;
        let portrait = scopedIndex !== undefined && lastCharId
          ? { charId: lastCharId, portraitIndex: scopedIndex }
          : portraitMap.get(name);
        // 规范化二次匹配:LLM 把音色括注融合进标记名时,剥离括号注释后按规范名再查一次
        let resolvedName = name;
        if (!portrait) {
          const normalized = normalizePortraitLookupName(name);
          if (normalized && normalized !== name) {
            const nScoped = lastCharId ? portraitByChar?.get(lastCharId)?.get(normalized) : undefined;
            if (nScoped !== undefined && lastCharId) {
              portrait = { charId: lastCharId, portraitIndex: nScoped };
              resolvedName = normalized;
            } else {
              const nGlobal = portraitMap.get(normalized);
              if (nGlobal) {
                portrait = nGlobal;
                resolvedName = normalized;
              }
            }
          }
        }
        if (portrait) {
          const placeholder = `__TAG_${placeholderIndex++}__`;
          const tag = `@<portrait character-id="${portrait.charId}" portrait-index="${portrait.portraitIndex}">${resolvedName}</portrait>`;
          placeholders.set(placeholder, tag);
          result.push(placeholder);
        } else if (multiViewCharIds && (name === '多视图' || name.startsWith('多视图(') || name.startsWith('多视图（'))) {
          // 多视图托底照回退:清单「可用形象照: 多视图(多视图托底)」的契约名,
          // 按前缀容错;归属优先取上文最近的【角色:】,无语境且候选唯一时才全局兜底
          const mvCharId = lastCharId && multiViewCharIds.has(lastCharId)
            ? lastCharId
            : multiViewCharIds.size === 1 ? [...multiViewCharIds][0] : null;
          if (mvCharId) {
            const placeholder = `__TAG_${placeholderIndex++}__`;
            const tag = `@<portrait character-id="${mvCharId}" portrait-index="0" multi-view="1">多视图</portrait>`;
            placeholders.set(placeholder, tag);
            result.push(placeholder);
          } else {
            result.push(prompt.slice(i, end + 1));
          }
        } else {
          result.push(prompt.slice(i, end + 1));
        }
        i = end + 1;
        continue;
      }
    }

    result.push(prompt[i]);
    i++;
  }

  return { text: result.join(''), placeholders };
}

/**
 * 在 HTML 标签外部替换普通文本中的目标字符串。
 * 成对标签(scene/role/portrait)连同其文本内容整体跳过,避免短名命中长名标签内部文本。
 * 来源:workflowStore.episode.utils.ts:583-645
 */
function replaceOutsideTags(html: string, search: string, replacement: string): string {
  if (!search) return html;

  const PAIRED_TAGS = new Set(['scene', 'role', 'portrait']);

  const result: string[] = [];
  let i = 0;

  while (i < html.length) {
    const char = html[i];

    if (char === '<') {
      const tagClose = html.indexOf('>', i);
      if (tagClose === -1) {
        result.push(char);
        i++;
        continue;
      }

      const tagHead = html.slice(i, tagClose + 1);
      const isClosing = html[i + 1] === '/';
      const openMatch = tagHead.match(/^<(\w+)/);
      const tagName = openMatch ? openMatch[1] : '';
      const isSelfClosing = tagHead.endsWith('/>');

      if (isClosing || isSelfClosing || !PAIRED_TAGS.has(tagName)) {
        result.push(tagHead);
        i = tagClose + 1;
      } else {
        const closeTag = `</${tagName}>`;
        const closeIdx = html.indexOf(closeTag, tagClose + 1);
        if (closeIdx !== -1) {
          result.push(html.slice(i, closeIdx + closeTag.length));
          i = closeIdx + closeTag.length;
        } else {
          result.push(tagHead);
          i = tagClose + 1;
        }
      }
    } else if (html.startsWith(search, i)) {
      result.push(replacement);
      i += search.length;
    } else {
      result.push(char);
      i++;
    }
  }

  return result.join('');
}

/**
 * 将角色名、场景名、形象照名、道具名替换为 HTML 格式的标记。
 * 设计原则:显式标记优先 → 标签保护 → 场景/角色/形象照名从长到短替换(只在标签外部)。
 * currentEpisodeNumber:形象照映射只收录本集与未标记分集的形象照(未来分集照不收)。
 * 来源:workflowStore.episode.utils.ts:241-419
 */
export function convertPromptToHtml(
  prompt: string,
  characters: Character[],
  scenes: Scene[],
  props?: Prop[],
  currentEpisodeNumber?: number,
): string {
  if (!prompt) return prompt;

  // ⓪ 主体标记冒号归一(2026-11-13):LLM 常把【道具:】【角色:】【形象照:】写成全角「：」,
  //    而第 4 步 replaceExplicitTags 只认半角 ⇒ 全角标记转不成标签:
  //    【道具:请柬】不转 !<ref> ⇒ 道具图不提交、道具主体从主体清单消失。
  const promptNormalized = normalizeSubjectMarkerColons(prompt);

  // 0. 对白区域处理(自愈 + 保护)——必须最先:
  //    0.1 自愈:把 {…} 里已被注入的标签剥回纯文本(存量脏数据)
  //    0.2 保护:{…} 整段占位,后续替换链一律不进入
  //    ——后端已 protect 过一次,但前端是最后一公里,必须再 protect 一次,
  //      否则后端的保护会被本函数第 6 步(裸角色名替换)抵消。
  const dialogueHealed = stripMarkersInDialogue(promptNormalized);
  const { text: dialogueProtected, segments: dialogueSegments } =
    protectDialogueSegments(dialogueHealed);

  // 1. 已有的 role/scene/portrait/ref 标签用占位符保护(归一化、剔除内部 <img>)
  const protectedTags = new Map<string, string>();
  let protectIdx = 0;
  const protect = (tag: string): string => {
    const placeholder = `__PROT_${protectIdx++}__`;
    protectedTags.set(placeholder, tag);
    return placeholder;
  };
  let htmlPrompt = dialogueProtected
    .replace(/@<role(\s+[^>]*)?>([^<]*)(?:<img[^>]*>)?<\/role>/g, (_m, attrs: string, name: string) =>
      protect(`@<role${attrs || ''}>${name}</role>`))
    .replace(/[@#]<scene(\s+[^>]*)?>([^<]*)(?:<img[^>]*>)?<\/scene>/g, (_m, attrs: string, name: string) =>
      protect(`#<scene${attrs || ''}>${name}</scene>`))
    .replace(/@<portrait(\s+[^>]*)?>([^<]*)(?:<img[^>]*>)?<\/portrait>/g, (_m, attrs: string, name: string) =>
      protect(`@<portrait${attrs || ''}>${name}</portrait>`))
    .replace(/!<ref(\s+[^>]*)?>([^<]*)<\/ref>/g, (_m, attrs: string, name: string) =>
      protect(`!<ref${attrs || ''}>${name}</ref>`))
    .replace(/<img[^>]*>/g, '')
    .replace(/\[图\d+\]/g, '')
    .trim();

  // 2. 建立名称 -> ID 映射
  const charMap = new Map<string, string>();
  for (const char of characters) {
    if (char.name) charMap.set(char.name, char.id);
  }
  const sceneMap = new Map<string, string>();
  for (const scene of scenes) {
    if (scene.name) sceneMap.set(scene.name, scene.id);
  }

  // 2b. 角色令牌还原(2026-11-06 契约升级):
  //     新契约下 LLM 在角色首次出现时输出 `@角色:名(年龄,形象照名)@`,
  //     这里**先转成老格式** `【角色:@<role character-id>名</role>】（年龄，【形象照:照名】）`,
  //     再交给第 4 步的既有解析链处理 —— 单一解析链,老数据行为完全不变。
  //     (正常生成路径由后端 enrich 先还原过,本步是兜底)
  if (htmlPrompt.includes('@角色')) {
    const converted = convertCharacterTokens(htmlPrompt, characters);
    if (converted.unresolved.length > 0) {
      console.warn(
        `[pilot-videoAssembly] 角色令牌未匹配到清单角色,已降级为纯文本: ${converted.unresolved.join(' | ')}`,
      );
    }
    htmlPrompt = converted.text;
  }

  // 道具名 -> 图片URL 映射(【道具:名】→ !<ref> 标签);仅收录有图片的道具
  const propMap = new Map<string, string>();
  for (const prop of props || []) {
    const url = prop.resolvedImageUrls?.[0] || prop.imageUrls?.[0];
    if (prop.name && url) propMap.set(prop.name, url);
  }

  // 3. 建立形象照映射(分集过滤:未来分集照一律不收,防串装束)
  const portraitByChar = new Map<string, Map<string, number>>();
  const portraitMap = new Map<string, { charId: string; portraitIndex: number }>();
  for (const char of characters) {
    const portraits = char.fullBodyImages || [];
    for (let i = 0; i < portraits.length; i++) {
      const p = portraits[i];
      if (!p?.name) continue;
      if (currentEpisodeNumber !== undefined && p.episodeNumber !== undefined && p.episodeNumber > currentEpisodeNumber) {
        continue;
      }
      if (!portraitByChar.has(char.id)) portraitByChar.set(char.id, new Map());
      portraitByChar.get(char.id)!.set(p.name, i);
      if (!portraitMap.has(p.name)) {
        portraitMap.set(p.name, { charId: char.id, portraitIndex: i });
      }
    }
  }

  // 3b. 多视图托底照可解析的角色集合(有可用多视图图集)
  const multiViewCharIds = new Set<string>();
  for (const char of characters) {
    if ((char.multiViewImages || []).some((img: any) => !!img?.imageUrl)) {
      multiViewCharIds.add(char.id);
    }
  }

  // 4. 先替换显式标记,并用占位符保护已生成的标签
  const { text: afterExplicitTags, placeholders } = replaceExplicitTags(htmlPrompt, charMap, sceneMap, portraitMap, portraitByChar, propMap, multiViewCharIds, protectedTags);
  htmlPrompt = afterExplicitTags;

  // 5. 替换普通文本中的场景名(从长到短,只在标签外部替换)
  const sortedScenes = [...scenes].sort((a, b) => (b.name?.length || 0) - (a.name?.length || 0));
  for (const scene of sortedScenes) {
    if (!scene.name) continue;
    htmlPrompt = replaceOutsideTags(
      htmlPrompt,
      scene.name,
      `#<scene scene-id="${scene.id}">${scene.name}</scene>`,
    );
  }

  // 5a. 场景名别名匹配:全角括号剥离 / 含"·"分隔符取主体 / 最后3字别名
  const sceneAliases: { scene: typeof sortedScenes[0]; alias: string }[] = [];
  for (const scene of sortedScenes) {
    if (!scene.name) continue;
    const strippedName = scene.name.replace(/（[^）]*）/g, '').trim();
    if (strippedName !== scene.name && strippedName.length > 0) {
      sceneAliases.push({ scene, alias: strippedName });
    }
    const dotIdx = scene.name.indexOf('·');
    if (dotIdx >= 2) {
      const mainPart = scene.name.slice(0, dotIdx).trim();
      if (mainPart && !sceneAliases.some(a => a.alias === mainPart)) {
        sceneAliases.push({ scene, alias: mainPart });
      }
    }
    if (scene.name.length >= 5) {
      const alias3 = scene.name.slice(-3);
      if (alias3 && !alias3.includes('·') && !sceneAliases.some(a => a.alias === alias3)) {
        sceneAliases.push({ scene, alias: alias3 });
      }
    }
  }
  sceneAliases.sort((a, b) => b.alias.length - a.alias.length || b.scene.name.length - a.scene.name.length);
  for (const { scene, alias } of sceneAliases) {
    htmlPrompt = replaceOutsideTags(
      htmlPrompt,
      alias,
      `#<scene scene-id="${scene.id}">${scene.name}</scene>`,
    );
  }

  // 6. 替换普通文本中的角色名(从长到短)
  const sortedChars = [...characters].sort((a, b) => (b.name?.length || 0) - (a.name?.length || 0));
  for (const char of sortedChars) {
    if (!char.name) continue;
    htmlPrompt = replaceOutsideTags(
      htmlPrompt,
      char.name,
      `@<role character-id="${char.id}">${char.name}</role>`,
    );
  }

  // 6b. 替换纯文本中的形象照名称(不在【】标记内的;从长到短)
  const sortedPortraitEntries = [...portraitMap.entries()]
    .sort((a, b) => b[0].length - a[0].length);
  for (const [name, { charId, portraitIndex }] of sortedPortraitEntries) {
    htmlPrompt = replaceOutsideTags(
      htmlPrompt,
      name,
      `@<portrait character-id="${charId}" portrait-index="${portraitIndex}">${name}</portrait>`,
    );
  }

  // 7. 还原显式标记占位符 + 第 1 步保护的已有标签
  for (const [placeholder, tag] of placeholders) {
    htmlPrompt = htmlPrompt.replace(placeholder, tag);
  }
  for (const [placeholder, tag] of protectedTags) {
    htmlPrompt = htmlPrompt.replace(placeholder, tag);
  }

  // 7b. 还原对白区域(最后一步:台词原文必须逐字回到原位,一个标记都不许有)
  htmlPrompt = restoreDialogueSegments(htmlPrompt, dialogueSegments);

  // 8. 清理多余空白
  return htmlPrompt.replace(/\s+/g, ' ').trim();
}

/**
 * 为视频生成提示词构建"表演指令"前缀。
 * 来源:workflowStore.episode.utils.ts:778-797
 *
 * ⚠️ 2026-11-13 起**停用**（与 creator 主链路同步）：该前缀会**自动加在提示词最前面**
 * （组装顺序 `[actingPrefix, subjectPrefix, body]`），也就是**每次 IR 优化之前**都挂着一段
 * 系统式表演约束。用户判断它会干扰画面表现，要求注释掉 ⇒ 保留函数与原文备查，返回空串。
 */
export function buildActingPrefix(characters?: any[], _episode?: any): string {
  // 未来可扩展:按角色个性追加差异化表演提示
  // ⚠️ 2026-11-13 停用（见上方说明）：IR 优化前自动前置的表演约束块。
  return '';
}

/**
 * 构建全能参考视频生成请求数据(pilot 纯函数版)。
 *
 * 7 类参考来源优先级(逐行照抄 creator):
 *   1. 衍生尾帧(isDerivative + derivativeRefMode='first_frame' → episode.firstFrameImageUrl;
 *      H3 context_ir 模型走 derivativeFirstFrames 后置字段,其他厂商旧契约尾帧置顶图1)
 *   2. 分镜首帧(shot.useReferenceAsFirstFrame && shot.referenceImageUrl)
 *   3. 分镜附件图(!<ref>)
 *   4. 角色(头像 avatarImages[0] + 形象照 fullBodyImages[0] 回退多视图 + @<portrait> 标签)
 *   5. 场景 imageUrls[0](非衍生) + videoPrompt 兜底扫描
 *   6. 衍生上一视频 referenceVideos[0]
 *   7. 参考音频(referenceAudios + url→url Map)
 *
 * 来源:workflowStore.episode.utils.ts:759-1340
 */
export function buildUniversalReference(
  params: UniversalReferenceParams,
  models: PilotVideoModel[],
): UniversalReferenceResult {
  const {
    episode,
    scenes,
    props,
    unfilteredCharacters,
    currentEpisodeNumber,
    derivativePrevVideoUrl,
    styleHints,
    getFormatter,
    creationMode,
  } = params;
  const maxTotalDuration = params.maxTotalDuration ?? 15;
  // 静默模式(UI 预览复用本函数时):抑制诊断日志,提交路径行为不变
  const silent = params.silent === true;
  const log = (...args: unknown[]) => { if (!silent) console.log(...args); };
  const warn = (...args: unknown[]) => { if (!silent) console.warn(...args); };
  // 与 creator prepareVideoSubmitDeps 同口径:先按当前分集过滤角色形象照再装配
  const characters = currentEpisodeNumber !== undefined
    ? filterCharacterPortraitsByEpisode(params.characters, currentEpisodeNumber)
    : params.characters;

  // 统一把每个 shot.prompt 中的 `【角色:xxx】` / `【场景:xxx】` / 【道具:xxx】` 转换为结构化标签
  const shots = (episode.shots || []).map((shot) => ({
    ...shot,
    prompt: convertPromptToHtml(shot.prompt || '', characters, scenes, props, currentEpisodeNumber),
  }));
  const imageUrls: string[] = [];
  const urlToIndex = new Map<string, number>();
  const addImageUrl = (url: string): number => {
    if (!urlToIndex.has(url)) { urlToIndex.set(url, imageUrls.length); imageUrls.push(url); }
    return urlToIndex.get(url)! + 1;
  };
  const charIdToFaceImageNum = new Map<string, number>();
  const charIdToCostumeImageNum = new Map<string, number>();
  const charIdToAudioNum = new Map<string, number>();
  const charIdToPortraitCostumeUrl = new Map<string, string>();
  const charIdToPortraitImageNum = new Map<string, number>();
  // 角色→本片使用形象照的年龄变体(如 70):把面部参考图切换到同年龄头像变体
  const charIdToAgeVariant = new Map<string, number>();
  const sceneIdToImageNum = new Map<string, number>();
  const referenceAudios: string[] = [];
  const referenceAudioMap: Record<string, string> = {};
  // 衍生片段(视频延长):上一片段视频固定为视频1,附件视频其后编号
  const referenceVideos: string[] = derivativePrevVideoUrl ? [derivativePrevVideoUrl] : [];
  // pilot 裁剪:合规模型判定恒为 false(pilot 只用公网 URL,无 asset:// 替换)
  const needsCompliance = false;

  // 视频/音频参考附件的模型能力判断(与 referenceModel 回退逻辑保持同一目标模型):
  // 不支持时 !<ref> 标签降级为纯名称文本
  const currentModelConfig = models.find((m) => m.id === episode.model);
  const supportsReferenceImage = !!currentModelConfig?.supports?.reference_image;
  const refTargetModelConfig = supportsReferenceImage
    ? currentModelConfig
    : models.find((m) => m.supports?.reference_image) ?? currentModelConfig;
  const supportsRefVideo = !!refTargetModelConfig?.supports?.reference_video;
  if (derivativePrevVideoUrl && !supportsRefVideo) {
    warn(`[buildUniversalReference] 衍生片段需要视频延长能力,但模型 ${refTargetModelConfig?.id} 不支持 reference_video,接续将失效`);
  }
  const supportsRefAudio = !!(
    refTargetModelConfig?.supports?.reference_audio ||
    refTargetModelConfig?.supports?.reference_voice
  );

  // !<ref> 参考附件标签(分镜编辑弹窗上传的附件):image 入参考图数组、video 入参考视频、
  // audio 入参考音频;标签替换为「名称[图片N]/[视频N]/[音频N]」占位文本
  const REF_ASSET_TAG_RE = /!<ref\s+url="([^"]*)"\s+type="([^"]*)">([\s\S]*?)<\/ref>/g;
  const replaceRefAssetTags = (text: string): string =>
    text.replace(REF_ASSET_TAG_RE, (_m, url: string, type: string, name: string) => {
      const trimmed = name.trim();
      if (!url) return trimmed;
      if (type === 'image') {
        // pilot:恒为公网 URL,原样返回(creator 合规链 asset:// 替换已裁剪)
        return `${trimmed}[图片${addImageUrl(url)}]`;
      }
      if (type === 'video') {
        if (!supportsRefVideo) {
          warn(`[buildUniversalReference] 模型 ${refTargetModelConfig?.id} 不支持视频参考,已忽略视频附件: ${trimmed}`);
          return trimmed;
        }
        if (!referenceVideos.includes(url)) referenceVideos.push(url);
        return `${trimmed}[视频${referenceVideos.indexOf(url) + 1}]`;
      }
      if (type === 'audio') {
        if (!supportsRefAudio) {
          warn(`[buildUniversalReference] 模型 ${refTargetModelConfig?.id} 不支持音频参考,已忽略音频附件: ${trimmed}`);
          return trimmed;
        }
        if (!referenceAudios.includes(url)) referenceAudios.push(url);
        referenceAudioMap[url] = url;
        return `${trimmed}[音频${referenceAudios.indexOf(url) + 1}]`;
      }
      return trimmed;
    });

  // pilot 裁剪:角色/场景/尾帧图的合规 asset:// 解析恒为恒等(creator 依赖
  // projectSyncApi.getCachedImageData + readAnyCompliance,见 utils L906-928)
  const resolveCharImageUrl = (_char: any, url: string): string => url;
  const resolveSceneImageUrl = (_scene: Scene, url: string): string => url;

  // 从形象照名称提取年龄变体标记(如「张远-70岁病中照」→ 70)
  const extractAgeVariant = (name?: string): number | undefined => {
    const m = name?.match(/(\d+)\s*岁/);
    return m ? parseInt(m[1], 10) : undefined;
  };

  const addCharImages = (charId: string) => {
    if (charIdToFaceImageNum.has(charId)) return;
    const char = characters.find((c) => c.id === charId);
    if (!char) return;
    // 年龄匹配:本片若使用年龄变体形象照(名称含"N岁"),面部参考图必须切换到
    // 同年龄的头像变体;否则用主头像(avatarImages[0])
    const allAvatars = char.avatarImages || [];
    let faceImage = allAvatars[0]?.imageUrl || '';
    const ageVariant = charIdToAgeVariant.get(charId);
    if (ageVariant !== undefined) {
      const variantAvatar = allAvatars.find((a) => a.ageVariant === ageVariant && a.imageUrl);
      if (variantAvatar?.imageUrl) faceImage = variantAvatar.imageUrl;
    }
    const faceImageUrl = resolveCharImageUrl(char, faceImage);
    if (faceImageUrl) { const imgNum = addImageUrl(faceImageUrl); charIdToFaceImageNum.set(charId, imgNum); }

    // 装束参照(形象照优先,多视图兜底)——与 prompt 是否标注 @<portrait> 无关,
    // 每个片段的出场角色都必须带装束参照,否则只有首片段有形象照、后续片段服装漂移
    const portraits = (char.fullBodyImages || []).filter((img) => !!img.imageUrl);
    const hasExplicitPortrait = charIdToPortraitCostumeUrl.has(charId);
    if (portraits.length > 0 && !hasExplicitPortrait) {
      const defaultPortraitUrl = resolveCharImageUrl(char, portraits[0].imageUrl!);
      const imgNum = addImageUrl(defaultPortraitUrl);
      charIdToPortraitCostumeUrl.set(charId, defaultPortraitUrl);
      charIdToPortraitImageNum.set(charId, imgNum);
      // 默认形象照同样可能是年龄变体,记录供头像匹配
      const ageVariant = extractAgeVariant(portraits[0].name);
      if (ageVariant !== undefined) charIdToAgeVariant.set(charId, ageVariant);
    } else if (portraits.length === 0 && !hasExplicitPortrait) {
      // 多视图托底作装束参照:优先 right/back 单视图;无 viewType 的复合三视图 sheet
      // 同样是合法装束参照(旧判断只认 right/back,复合 sheet 永远落空,装束参照静默缺失)
      const mvImages = char.multiViewImages || [];
      const costumeMv =
        mvImages.find((i: any) => !!i?.imageUrl && (i.viewType === 'right' || i.viewType === 'back')) ||
        mvImages.find((i: any) => !!i?.imageUrl && !i?.viewType);
      if (costumeMv?.imageUrl) {
        const costumeImageUrl = resolveCharImageUrl(char, costumeMv.imageUrl);
        const imgNum = addImageUrl(costumeImageUrl); charIdToCostumeImageNum.set(charId, imgNum);
      }
    }
    // 角色音色音频:优先取角色音频引用中的 vocal 音频;无数据时回退 TTS 预览音频
    // (厂商可直接抓取作为 reference_audio / reference_voice 提交)。
    // 模型不支持音频参考时不收集(避免提示词引用不存在的 [音频N])
    const vocalAudio = char.characterAudios?.find((a: any) => a.audioType === 'vocal');
    if ((char.ttsSpeakerId || vocalAudio?.cosUrl) && supportsRefAudio) {
      const audioUrl =
        vocalAudio?.cosUrl ||
        `/api/creator/tts/preview/${encodeURIComponent(char.ttsSpeakerId!)}`;
      if (audioUrl) {
        if (!referenceAudios.includes(audioUrl)) { referenceAudios.push(audioUrl); }
        const audioNum = referenceAudios.indexOf(audioUrl) + 1;
        charIdToAudioNum.set(charId, audioNum);
        referenceAudioMap[audioUrl] = audioUrl;
      }
    }
  };

  // 首帧参考图收集(成为图1,排在所有参考图最前):
  // 衍生片段「首帧参考」方式(isDerivative 且 derivativeRefMode='first_frame'):不提交上一视频,
  // 改将已截取的上一视频尾帧(episode.firstFrameImageUrl)作图1 静态软锚点。
  // H3 Context-IR 模型(supports.context_ir)走后置拼接新契约:尾帧不进 referenceImageUrls、
  // 提示词不含首帧引导语;由后端 ComfyUI 适配器在 IR 返回后追加为参考数组最后一张。
  // 其他厂商维持旧契约:尾帧置顶图1 + 复用 shotFirstFrameMap 注入引导语。
  // 需在普通分镜首帧收集之前执行,保证旧契约下尾帧图始终为图1。
  // 必须 shots.length > 0 才收集——无分镜走 fallback 提示词路径,不消费 shotFirstFrameMap
  const shotFirstFrameMap = new Map<number, number>();
  const isDerivativeFirstFrameMode =
    !!episode.isDerivative && (episode.derivativeRefMode ?? 'first_frame') === 'first_frame';
  // 门控与提交模型严格同源:复用目标模型解析(与最终 referenceModel 一致)
  const useDerivativeDeferredSplice = !!refTargetModelConfig?.supports?.context_ir;
  const derivativeFirstFrames: DerivativeFirstFrame[] = [];
  if (isDerivativeFirstFrameMode && shots.length > 0 && episode.firstFrameImageUrl) {
    // pilot:恒为公网 URL(creator 此处有合规 asset:// 替换,已裁剪)
    const tailFrameUrl = episode.firstFrameImageUrl;
    if (useDerivativeDeferredSplice) {
      derivativeFirstFrames.push({ shotIndex: 0, imageUrl: tailFrameUrl });
      log(`[buildUniversalReference] 衍生首帧参考(H3后置拼接): 尾帧不进IR输入, 交给adapter拼接: ${tailFrameUrl}`);
    } else {
      const imgNum = addImageUrl(tailFrameUrl);
      shotFirstFrameMap.set(0, imgNum);
      log(`[buildUniversalReference] 衍生首帧参考: 上一视频尾帧作图${imgNum}（图1 首帧软锚点）`);
    }
  }
  // 首帧参考图收集字段状态诊断
  log('[buildUniversalReference] 首帧参考图诊断:', {
    episodeId: episode.id, title: episode.title, model: episode.model,
    videoGenerationMode: episode.videoGenerationMode, needsCompliance,
    shots: (episode.shots || []).map((s, i) => ({
      idx: i,
      useReferenceAsFirstFrame: s.useReferenceAsFirstFrame,
      referenceImageUrl: s.referenceImageUrl,
      referenceImageAssetId: s.referenceImageAssetId,
      promptHead: (s.prompt || '').substring(0, 80),
    })),
  });
  if (shots.length > 0) {
    shots.forEach((shot, idx) => {
      // 普通分镜(shot.referenceImageUrl 勾选"作为分镜首帧图"):收集并记录 shotFirstFrameMap
      if (shot.useReferenceAsFirstFrame && shot.referenceImageUrl) {
        // 衍生「首帧参考」方式(旧契约):分镜1首帧以衍生尾帧为准(已作图1),跳过其自有首帧参照,
        // 否则 shotFirstFrameMap.set(0, ...) 会覆盖尾帧条目
        if (idx === 0 && isDerivativeFirstFrameMode && !useDerivativeDeferredSplice) {
          log(`[buildUniversalReference] 衍生首帧参考模式: 跳过 shot[0] 自有首帧参照（尾帧已作图1）: ${shot.referenceImageUrl}`);
          return;
        }
        // pilot:恒为公网 URL(creator 此处有合规 asset:// 替换,已裁剪)
        const refUrl = shot.referenceImageUrl;
        const imgNum = addImageUrl(refUrl);
        shotFirstFrameMap.set(idx, imgNum);
        log(`[buildUniversalReference] 普通分镜首帧参考图 shot[${idx}] -> 图${imgNum}: ${refUrl}`);
      }
    });

    // !<ref> 参考附件收集(在首帧收集之后,保证首帧图始终为图1)
    shots.forEach((shot) => {
      shot.prompt = replaceRefAssetTags(shot.prompt);
    });

    // @<portrait> 显式形象照标签解析(装束参照优先收集)
    shots.forEach((shot) => {
      for (const m of shot.prompt.matchAll(/@<portrait\s+[^>]*?character-id="([^"]+)"[^>]*?portrait-index="(\d+)"([^>]*)>/g)) {
        const charId = m[1];
        if (charIdToPortraitCostumeUrl.has(charId)) continue;
        const portraitIdx = parseInt(m[2], 10);
        // multi-view="1":多视图托底标注,portrait-index 指向 multiViewImages 而非 fullBodyImages
        const isMultiViewTag = /multi-view="1"/.test(m[3] || '');
        const char = characters.find((c) => c.id === charId);
        let portraitUrl = isMultiViewTag
          ? (char?.multiViewImages?.[portraitIdx] || char?.multiViewImages?.[0])?.imageUrl || ''
          : char?.fullBodyImages?.[portraitIdx]?.imageUrl || '';
        let resolvedChar = char;
        // 显式引用的形象照被分集过滤清空时,从原始角色列表兜底解析
        if (!portraitUrl && unfilteredCharacters) {
          const rawChar = unfilteredCharacters.find((c) => c.id === charId);
          portraitUrl = isMultiViewTag
            ? (rawChar?.multiViewImages?.[portraitIdx] || rawChar?.multiViewImages?.[0])?.imageUrl || ''
            : rawChar?.fullBodyImages?.[portraitIdx]?.imageUrl || '';
          if (portraitUrl) resolvedChar = rawChar;
        }
        // 标签声称形象照但形象照无图、名字又是多视图托底时,同样回退多视图
        if (!portraitUrl && !isMultiViewTag) {
          const mv = char?.multiViewImages?.[portraitIdx] || char?.multiViewImages?.[0];
          if (mv?.imageUrl) portraitUrl = mv.imageUrl;
        }
        if (portraitUrl) {
          const finalPortraitUrl = resolveCharImageUrl(resolvedChar, portraitUrl);
          charIdToPortraitCostumeUrl.set(charId, finalPortraitUrl);
          const imgNum = addImageUrl(finalPortraitUrl);
          charIdToPortraitImageNum.set(charId, imgNum);
          // 记录本片使用的形象照年龄变体(供 addCharImages 切换同年龄头像参考);
          // 多视图托底无年龄语义,跳过
          if (!isMultiViewTag) {
            const portraitName = char?.fullBodyImages?.[portraitIdx]?.name
              || unfilteredCharacters?.find((c) => c.id === charId)?.fullBodyImages?.[portraitIdx]?.name;
            const ageVariant = extractAgeVariant(portraitName);
            if (ageVariant !== undefined) charIdToAgeVariant.set(charId, ageVariant);
          }
        }
      }
    });
    shots.forEach((shot) => {
      for (const match of shot.prompt.matchAll(/@<role\s+character-id="([^"]+)">/g)) { addCharImages(match[1]); }
      for (const match of shot.prompt.matchAll(/@<role>([^<]*?)<img[^>]*><\/role>/g)) {
        const name = match[1].trim(); if (!name) continue;
        const char = characters.find((c) => c.name === name); if (char) addCharImages(char.id);
      }
      for (const match of shot.prompt.matchAll(/@<role>([^<]*?)<\/role>/g)) {
        const name = match[1].trim(); if (!name) continue;
        const char = characters.find((c) => c.name === name); if (char) addCharImages(char.id);
      }
      const sortedChars = [...characters].sort((a, b) => b.name.length - a.name.length);
      for (const char of sortedChars) {
        if (charIdToFaceImageNum.has(char.id) || charIdToCostumeImageNum.has(char.id)) continue;
        const escapedName = char.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`@${escapedName}(?![^<]*>)`, 'g').test(shot.prompt)) { addCharImages(char.id); }
      }
      for (const match of shot.prompt.matchAll(/#<scene\s+scene-id="([^"]+)">/g)) {
        const sId = match[1]; if (sceneIdToImageNum.has(sId)) continue;
        const scene = scenes.find((s) => s.id === sId);
        // 衍生场景图不作为参考图(衍生片段参考图来自 shot.referenceImageUrl)
        if (scene && !scene.isDerived && scene.imageUrls?.[0]) { const finalUrl = resolveSceneImageUrl(scene, scene.imageUrls[0]); const imgNum = addImageUrl(finalUrl); sceneIdToImageNum.set(sId, imgNum); }
      }
      for (const match of shot.prompt.matchAll(/#<scene>([^<]*?)<img[^>]*><\/scene>/g)) {
        const name = match[1].trim(); if (!name) continue;
        const scene = scenes.find((s) => s.name === name && !s.isDerived);
        if (scene && !sceneIdToImageNum.has(scene.id) && scene.imageUrls?.[0]) {
          const finalUrl = resolveSceneImageUrl(scene, scene.imageUrls[0]); const imgNum = addImageUrl(finalUrl); sceneIdToImageNum.set(scene.id, imgNum);
        }
      }
      for (const match of shot.prompt.matchAll(/[@#]<scene>([^<]*?)<\/scene>/g)) {
        const name = match[1].trim(); if (!name) continue;
        const scene = scenes.find((s) => s.name === name && !s.isDerived);
        if (scene && !sceneIdToImageNum.has(scene.id) && scene.imageUrls?.[0]) {
          const finalUrl = resolveSceneImageUrl(scene, scene.imageUrls[0]); const imgNum = addImageUrl(finalUrl); sceneIdToImageNum.set(scene.id, imgNum);
        }
      }
      const sortedScenes = [...scenes].filter((s) => !s.isDerived).sort((a, b) => b.name.length - a.name.length);
      for (const scene of sortedScenes) {
        if (sceneIdToImageNum.has(scene.id)) continue;
        const escapedName = scene.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`[@#]${escapedName}(?![^<]*>)`, 'g').test(shot.prompt) && scene.imageUrls?.[0]) {
          const finalUrl = resolveSceneImageUrl(scene, scene.imageUrls[0]); const imgNum = addImageUrl(finalUrl); sceneIdToImageNum.set(scene.id, imgNum);
        }
      }
    });
  }

  // 兜底:shots 为空或 shots prompt 中未命中场景时,从 episode 的各文本字段再次扫描场景图
  //
  // ⚠ 2026-11-07 扩展(修「参考场景图没了」):此前这里**只扫 videoPrompt**,
  // 而实测存在整集都没写【场景:】标记的片段:场景名只出现在 firstFramePrompt /
  // lastFramePrompt 里 → 兜底扫不到 → 该片段提交视频时**一张场景参考图都没有**。
  // 现在把 firstFramePrompt / lastFramePrompt / description / shots[].referencePrompt 一并纳入扫描。
  const episodeLevelTexts: string[] = [];
  const pushEpisodeText = (raw?: string) => {
    if (!raw) return;
    episodeLevelTexts.push(
      convertPromptToHtml(raw, characters, scenes, props, currentEpisodeNumber),
    );
  };
  pushEpisodeText(episode.videoPrompt);
  pushEpisodeText(episode.firstFramePrompt);
  pushEpisodeText(episode.lastFramePrompt);
  pushEpisodeText(episode.description);
  for (const shot of episode.shots || []) pushEpisodeText(shot.referencePrompt);

  if (episodeLevelTexts.length > 0) {
    // ① 标记形态(含 scene-id):【场景:#<scene scene-id="...">】→ 按 id 取图
    for (const text of episodeLevelTexts) {
      for (const match of text.matchAll(/#<scene\s+scene-id="([^"]+)">/g)) {
        const sId = match[1]; if (sceneIdToImageNum.has(sId)) continue;
        const scene = scenes.find((s) => s.id === sId);
        if (scene && !scene.isDerived && scene.imageUrls?.[0]) { const finalUrl = resolveSceneImageUrl(scene, scene.imageUrls[0]); const imgNum = addImageUrl(finalUrl); sceneIdToImageNum.set(sId, imgNum); }
      }
    }
    // ② 标记形态(无 id 的 <scene>名称</scene>)→ 按名取图
    for (const text of episodeLevelTexts) {
      for (const match of text.matchAll(/[@#]<scene>([^<]*?)<\/scene>/g)) {
        const name = match[1].trim(); if (!name) continue;
        const scene = scenes.find((s) => s.name === name && !s.isDerived);
        if (scene && !sceneIdToImageNum.has(scene.id) && scene.imageUrls?.[0]) {
          const finalUrl = resolveSceneImageUrl(scene, scene.imageUrls[0]); const imgNum = addImageUrl(finalUrl); sceneIdToImageNum.set(scene.id, imgNum);
        }
      }
    }
    // ③ **纯场景名**(整段文字里直接出现场景名,无任何标记)→ 按名取图。
    //    模板明确允许「该 episode 后续 shot 直接写场景名」,且实测有整集漏标【场景:】的片段,
    //    这类片段只能靠纯名兜底,否则该片段**一张场景图都没有**。
    //    长名优先 + 命中后把该名字从检索文本里挖空,避免「李艾艾家客厅」命中后
    //    「客厅」又对同一处文字重复命中(多挂一张错场景图)。
    const sortedScenesForEpisodeText = [...scenes].filter((s) => !s.isDerived).sort((a, b) => b.name.length - a.name.length);
    const workingTexts = episodeLevelTexts.map((t) => t);
    for (const scene of sortedScenesForEpisodeText) {
      if (sceneIdToImageNum.has(scene.id) || !scene.name || !scene.imageUrls?.[0]) continue;
      const escapedName = scene.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(escapedName, 'g');
      let hit = false;
      for (let ti = 0; ti < workingTexts.length; ti++) {
        const text = workingTexts[ti];
        re.lastIndex = 0;
        if (!re.test(text)) continue;
        hit = true;
        workingTexts[ti] = text.replace(re, (m) => ' '.repeat(m.length));
      }
      if (!hit) continue;
      const finalUrl = resolveSceneImageUrl(scene, scene.imageUrls[0]); const imgNum = addImageUrl(finalUrl); sceneIdToImageNum.set(scene.id, imgNum);
    }
  }

  const buildCharRef = (charId: string, name: string, parenContent?: string): string => {
    const faceNum = charIdToFaceImageNum.get(charId);
    const costumeNum = charIdToCostumeImageNum.get(charId);
    const portraitNum = charIdToPortraitImageNum.get(charId);
    const parts: string[] = [];
    if (parenContent) {
      const processedParenContent = parenContent.replace(
        /@<portrait\s+[^>]*character-id="([^"]+)"[^>]*portrait-index="(\d+)"[^>]*>([^<]*)(?:<img[^>]*>)?<\/portrait>/g,
        (_match, pCharId, _pIdx, pName) => {
          const pNum = charIdToPortraitImageNum.get(pCharId);
          if (pNum) {
            // 形象照参考:装束之外明确要求发型完全参照形象图(发型是角色辨识度高频漂移点)
            return `穿衣穿搭造型、装束样式严格遵守 [图${pNum}]，角色发型完全参考 [图${pNum}]，全程保持一致不得改动`;
          }
          return pName;
        }
      );
      parts.push(processedParenContent);
    }
    if (faceNum) parts.push(`[图${faceNum}]`);
    if (portraitNum && portraitNum !== faceNum) {
      parts.push(`[图${portraitNum}]`);
    } else if (costumeNum && costumeNum !== faceNum) {
      parts.push(`[图${costumeNum}]`);
    }
    const char = characters.find((c) => c.id === charId);
    // 提交链与渲染层同口径:旧标签名字为空/零宽/漂移时按 ID 回源 canonical name
    const canonicalName = (char?.name || name).replace(/[​‌‍﻿]/g, '').trim();
    if (char && canonicalName !== name) {
      warn(`[buildUniversalReference] 角色名按ID回源 id=${charId} 原=${JSON.stringify(name)} 新=${canonicalName}`);
    }
    // 音色提示词只要存在就输出(纯文本描述,不依赖是否选择音色);
    // [音频N] 引用仍要求已选择音色且模型支持音频参考
    if (char?.voicePrompt) {
      let voiceDesc = char.voicePrompt;
      const audioNum = charIdToAudioNum.get(charId);
      if (audioNum) { voiceDesc += `，发音音色必须严格参考 [音频${audioNum}]`; }
      parts.push(voiceDesc);
    }
    if (parts.length === 0) return canonicalName;
    return `${canonicalName}（${parts.join('，')}）`;
  };

  let processedPrompt = episode.videoPrompt || '';
  if (processedPrompt) {
    // 先统一转换 videoPrompt 中的显式标记为结构化标签
    processedPrompt = convertPromptToHtml(processedPrompt, characters, scenes, props, currentEpisodeNumber);
    // !<ref> 参考附件标签替换为「名称[类型N]」占位文本(与 shots 处理一致,同 url 编号复用)
    processedPrompt = replaceRefAssetTags(processedPrompt);

    processedPrompt = processedPrompt
      .replace(/@<role\s+character-id="([^"]+)">([^<]*)<img[^>]*><\/role>(?:（([^）]*)）)?/g, (_match: any, charId: string, name: string, parenContent: string) => buildCharRef(charId, name, parenContent))
      .replace(/#<scene\s+scene-id="([^"]+)">([^<]*)<img[^>]*><\/scene>/g, (_match: any, sId: string, name: string) => { const imgNum = sceneIdToImageNum.get(sId); return imgNum ? `[图${imgNum}]${name}` : name; })
      .replace(/@<role\s+character-id="([^"]+)">([^<]*)<\/role>(?:（([^）]*)）)?/g, (_match: any, charId: string, name: string, parenContent: string) => buildCharRef(charId, name, parenContent))
      .replace(/#<scene\s+scene-id="([^"]+)">([^<]*)<\/scene>/g, (_match: any, sId: string, name: string) => { const imgNum = sceneIdToImageNum.get(sId); return imgNum ? `[图${imgNum}]${name}` : name; })
      .replace(/@<role>([^<]*)<img[^>]*><\/role>(?:（([^）]*)）)?/g, (_match: any, name: string, parenContent: string) => { const char = characters.find((c) => c.name === name.trim()); if (!char) return parenContent ? `${name.trim()}（${parenContent}）` : name.trim(); return buildCharRef(char.id, name.trim(), parenContent); })
      .replace(/@<role>([^<]*)<\/role>(?:（([^）]*)）)?/g, (_match: any, name: string, parenContent: string) => { const char = characters.find((c) => c.name === name.trim()); if (!char) return parenContent ? `${name.trim()}（${parenContent}）` : name.trim(); return buildCharRef(char.id, name.trim(), parenContent); })
      .replace(/[@#]<scene>([^<]*)<img[^>]*><\/scene>/g, (_match: any, name: string) => { const scene = scenes.find((s) => s.name === name.trim()); const imgNum = scene ? sceneIdToImageNum.get(scene.id) : undefined; return imgNum ? `[图${imgNum}]${name.trim()}` : name.trim(); })
      .replace(/[@#]<scene>([^<]*)<\/scene>/g, (_match: any, name: string) => { const scene = scenes.find((s) => s.name === name.trim()); const imgNum = scene ? sceneIdToImageNum.get(scene.id) : undefined; return imgNum ? `[图${imgNum}]${name.trim()}` : name.trim(); });

    const charEntries = characters.filter((c) => charIdToFaceImageNum.has(c.id) || charIdToCostumeImageNum.has(c.id)).map((c) => ({ charId: c.id, name: c.name })).sort((a, b) => b.name.length - a.name.length);
    for (const entry of charEntries) { processedPrompt = processedPrompt.replace(new RegExp(`@${entry.name}(?:（([^）]*)）)?`, 'g'), (_match: any, parenContent: string) => buildCharRef(entry.charId, entry.name, parenContent)); }
    const sceneEntries = scenes.filter((s) => sceneIdToImageNum.has(s.id)).map((s) => ({ name: s.name, imgNum: sceneIdToImageNum.get(s.id)! })).sort((a, b) => b.name.length - a.name.length);
    for (const entry of sceneEntries) { processedPrompt = processedPrompt.replace(new RegExp(`[@#]${entry.name}`, 'g'), `[图${entry.imgNum}]${entry.name}`); }
    processedPrompt = processedPrompt
      .replace(/@<portrait\s+[^>]*character-id="([^"]+)"[^>]*portrait-index="(\d+)"[^>]*>([^<]*)(?:<img[^>]*>)?<\/portrait>/g, (_match, pCharId, _pIdx, pName) => {
        const pNum = charIdToPortraitImageNum.get(pCharId);
        if (pNum) {
          // 形象照参考:装束之外明确要求发型完全参照形象图
          return `穿衣穿搭造型、装束样式严格遵守 [图${pNum}]，角色发型完全参考 [图${pNum}]，全程保持一致不得改动`;
        }
        return pName;
      })
      .replace(/<img[^>]*>/gi, '').replace(/<\/?[a-z][^>]*>/gi, '').trim().replace(/#([一-龥])/g, '$1').replace(/@([一-龥])/g, '$1');
    // 分镜标题实际格式为「【分镜1 | 9s】」(序号与竖线之间有空格),正则必须容忍 \s*。
    // 旧契约衍生尾帧引导语也在本循环注入;H3 新契约下衍生条目在 derivativeFirstFrames 中
    for (const [shotIndex, imgNum] of shotFirstFrameMap) { processedPrompt = processedPrompt.replace(new RegExp(`【分镜${shotIndex + 1}\\s*\\|`, 'i'), `首帧严格参考 [图${imgNum}]，【分镜${shotIndex + 1} |`); }
  }

  const actingPrefix = buildActingPrefix(characters, episode);

  const totalDuration = Math.min(shots.reduce((sum, s) => sum + s.duration, 0), maxTotalDuration);
  // 对白时长体检(2026-11-15)：pilot 与 creator 同源，分镜 duration 也是 LLM 给的，
  // 可能装不下台词 ⇒ 成片念经。只告警不改时长（分镜提示词内嵌单镜秒数，顶总时长治不了）。
  const timingWarning = formatDialogueTimingWarning(
    checkShotDialogueTiming(shots, (characters || []).map((c: any) => c?.name).filter(Boolean)),
    '本片段',
  );
  if (timingWarning) {
    console.warn(`[pilot][buildUniversalReference] ${timingWarning}`);
  }
  // 片段级体检(2026-11-15 补齐):整个片段的对白装不装得进一个 15 秒片段。
  // 超上限 ⇒ 这一拍应该被拆成几个 episode;pilot 此前只有逐镜体检,看不出「整拍过载」。
  const capacityWarning = formatEpisodeCapacityWarning(
    checkEpisodeDialogueCapacity(
      shots,
      (characters || []).map((c: any) => c?.name).filter(Boolean),
      getEpisodeDialogueMaxChars(creationMode),
    ),
    '本片段',
  );
  if (capacityWarning) {
    console.warn(`[pilot][buildUniversalReference] ${capacityWarning}`);
  }
  let referenceModel = episode.model || models.find((m) => m.type === 'video')?.id || '';
  if (!supportsReferenceImage) { const fallbackR2v = models.find((m) => m.supports?.reference_image); referenceModel = fallbackR2v?.id || referenceModel; }
  const effectiveModel = referenceModel || episode.model || '';
  const effectiveModelConfig = models.find((m) => m.id === effectiveModel);
  const formatter = getFormatter?.(effectiveModelConfig?.provider || '');
  log('[buildUniversalReference] 最终结果:', {
    referenceImages: imageUrls,
    shotFirstFrameMap: Array.from(shotFirstFrameMap.entries()),
    referenceModel,
    totalDuration,
  });

  /** 出口校验(creator workflowStore.episode.video.ts:448-470 同款硬校验):
   *  角色/场景列表为空但提示词残留标记 = 数据未加载的坏状态,拒绝提交 */
  const residualRoleMarkers = (processedPrompt.match(/【角色:[^】]*】/g) || []);
  const residualSceneMarkers = (processedPrompt.match(/【场景:[^】]*】/g) || []);
  log(
    `[buildUniversalReference] 装配校验 chars=${characters.length} scenes=${scenes.length} ` +
    `refImages=${imageUrls.length} 残留角色标记=${residualRoleMarkers.length} 残留场景标记=${residualSceneMarkers.length}`,
  );
  if (characters.length === 0 && residualRoleMarkers.length > 0) {
    throw new Error(
      `角色数据未加载(提示词含 ${residualRoleMarkers.length} 个角色引用但角色列表为空),已拦截本次提交——请刷新页面后重试`,
    );
  }
  if (scenes.length === 0 && residualSceneMarkers.length > 0) {
    throw new Error(
      `场景数据未加载(提示词含 ${residualSceneMarkers.length} 个场景引用但场景列表为空),已拦截本次提交——请刷新页面后重试`,
    );
  }
  // 场景参考图缺失告警(2026-11-07 增强校验,不拦截):
  // 场景列表非空却一个场景参考图都没解析出来 = 该片段提示词里既没有【场景:】标记、
  // 也没提到任何场景名(LLM 整集漏标)。此时提交的视频**没有场景参考图**,
  // 画面与项目场景设定脱节。这里强告警让它可见(此前完全静默),但不拦截:
  // 拦截会中断批量生成,且个别纯空镜/字幕片段本就不需要场景图。
  // 正常路径由两道兜底保证:后端 enrich 按场景名回捞补标记 + 前端扫描范围扩展。
  if (scenes.length > 0 && sceneIdToImageNum.size === 0) {
    console.error(
      `[buildUniversalReference] ⚠️ 片段无场景参考图 场景数=${scenes.length} ` +
        `残留场景标记=${residualSceneMarkers.length} —— 该片段提交的视频将没有场景参考图` +
        `(LLM 整集漏标【场景:】且未提场景名)。建议重新生成分镜。`,
    );
  }

  const baseResult = {
    referenceImageUrls: imageUrls,
    referenceModel,
    totalDuration,
    referenceVideos,
    referenceAudios,
    referenceAudioMap,
    derivativeFirstFrames,
    originalModel: episode.model || '',
    firstShotReferenceImageUrl: shots[0]?.referenceImageUrl,
    lastShotReferenceImageUrl: shots[shots.length - 1]?.referenceImageUrl,
  };

  if (formatter) {
    // formatter 输出的最终视频提示词同样统一追加约束后缀(剥离旧后缀防重复)
    return {
      ...baseResult,
      processedPrompt: withVisualStyleSuffix(withVideoPromptSuffix(`${actingPrefix}\n\n${formatter(shots, characters, scenes, charIdToFaceImageNum, charIdToCostumeImageNum, charIdToAudioNum, sceneIdToImageNum, shotFirstFrameMap, charIdToPortraitImageNum)}`), styleHints),
      hasReferences: imageUrls.length > 0 || referenceAudios.length > 0 || referenceVideos.length > 0,
    };
  }
  // 无 formatter 的兜底路径(minimaxi/aliyun/comfyui 等):正文仍是内联 [图N] 引用风格,
  // 提交前仿 seedance formatter 前置「参考锁定」块——先声明角色/场景参考,再进入分镜正文,
  // 与 formatter 路径的提示词结构对齐(角色锁定行 + 场景行,编号与参考图数组一致)
  const refBlockLines: string[] = [];
  const refBlockCharIds = new Set<string>([
    ...charIdToFaceImageNum.keys(),
    ...charIdToCostumeImageNum.keys(),
    ...charIdToPortraitImageNum.keys(),
    ...charIdToAudioNum.keys(),
  ]);
  for (const charId of refBlockCharIds) {
    const char = characters.find((c) => c.id === charId);
    if (!char) continue;
    const faceNum = charIdToFaceImageNum.get(charId);
    const costumeNum = charIdToCostumeImageNum.get(charId);
    const portraitNum = charIdToPortraitImageNum.get(charId);
    const audioNum = charIdToAudioNum.get(charId);
    const gender = char.gender || '';
    const genderLabel = gender.includes('女') ? '女' : gender.includes('男') ? '男' : '';
    let line = `- ${char.name}`;
    if (genderLabel) line += `（${genderLabel}）`;
    line += '：';
    const parts: string[] = [];
    if (faceNum) parts.push(`专属面部五官长相全程锁定完美复刻 [图${faceNum}]，绝对不能改动`);
    if (portraitNum) {
      parts.push(`穿衣穿搭造型、装束样式严格遵守 [图${portraitNum}]`);
      parts.push(`角色发型完全参考 [图${portraitNum}]，全程保持一致不得改动`);
    }
    else if (costumeNum) parts.push(`穿衣穿搭造型、装束样式严格遵守 [图${costumeNum}]`);
    if (audioNum) parts.push(`发音音色必须严格参考 [音频${audioNum}]`);
    if (char.voicePrompt) parts.push(char.voicePrompt.replace(/。+\s*$/, ''));
    if (parts.length === 0) continue;
    refBlockLines.push(line + parts.join('；') + '。');
  }
  for (const [sceneId, imgNum] of sceneIdToImageNum) {
    const scene = scenes.find((s) => s.id === sceneId);
    if (!scene) continue;
    refBlockLines.push(`- 场景：参考 [图${imgNum}]（${scene.name}），图片仅做风格参考，实际场景要按剧情描述和需要进行调整`);
  }
  // 清理 LLM 原文遗留的空括号(如「【角色:凌父（）】」剥标后的「凌父（）」)
  const cleanedPrompt = processedPrompt.replace(/（\s*）/g, '').replace(/\(\s*\)/g, '');
  const fallbackPrompt = refBlockLines.length > 0
    ? `${refBlockLines.join('\n')}\n\n${cleanedPrompt}`
    : cleanedPrompt;
  return {
    ...baseResult,
    processedPrompt: withVisualStyleSuffix(withVideoPromptSuffix(`${actingPrefix}\n\n${fallbackPrompt}`), styleHints),
    hasReferences: imageUrls.length > 0 || referenceAudios.length > 0 || referenceVideos.length > 0,
  };
}
