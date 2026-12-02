/**
 * workflowStore.episode.utils.ts — 片段相关纯工具函数
 */
import type {
  Character,
  Scene,
  Episode,
  ModelConfig,
  EpisodeSubjectSpec,
} from '@/shared/types/index';
import {
  buildSubjectManifest,
  collectUnreferencedBindings,
  renderSubjectPrefix,
  prefixTemplateToText,
  stripSubjectDetails,
  subjectKey,
  type RawRefBinding,
  type SubjectEntry,
} from '../utils/subjectManifest';
import {
  resolvePortraitOverride,
  type PortraitOverrides,
} from '../utils/portraitOverride';
import { buildPortraitIndexMaps, resolvePortraitIndexByName } from '../utils/portraitSlots';
import { isCharacterSheet } from '../utils/characterSheet';

import { getComplianceHelpers, readAnyCompliance } from '../providers/compliance-factory';
import { checkEpisodeDialogueCapacity, checkShotDialogueTiming, formatDialogueTimingWarning, formatEpisodeCapacityWarning } from '../utils/dialogueTiming';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { buildUrl } from '@/shared/config/api';
import {
  convertCharacterTokens,
  normalizeSubjectMarkerColons,
  parseCharacterTokenBody,
  protectDialogueSegments,
  restoreDialogueSegments,
  stripAgeStageSuffix,
  stripMarkersInDialogue,
} from '@/shared/utils/characterTokenUtils';

// ========== 视频提示词统一约束后缀 ==========
// 提交视频生成时统一追加到提示词末尾，不再要求 LLM 写在 prompt 里、
// 也不在提示词输入框中显示（存量数据中的旧后缀在显示层剥离）
// 措辞对齐火山《Seedance 2.0/2.5 提示词指南》约束词模板（精简版）:
// - 无字幕/文字/Logo/水印（2.0 指南第 5 节约束词）
// - 双胞胎完整约束（2.0 指南常见问题-双胞胎问题：禁止外形着装配饰完全一致的人物、单个对应人物）
// - 人物正常人眼不发光（2.5 指南常见问题-情绪过度响应：瞳孔发光）
// - 方言/普通话（短剧业务约束）
// - 禁止背景音乐、必须保留环境音（短剧业务约束：BGM 由后期统一配音轨，模型生成的配乐与整集混音冲突）
export const VIDEO_PROMPT_SUFFIX =
  '无字幕、无文字、无 Logo、无水印，禁止分身与双胞胎效果，同一画面每个角色仅一人，人眼正常不发光，除提示词明确要求方言外一律普通话，禁止生成背景音乐，但环境音必须要有';

// 存量数据中历史后缀的构成短语（任意组合、任意顺序出现在句尾）
// 新旧短语并列：strip 时新旧后缀都能幂等剥离，避免换版本后旧数据/手贴文本剥不干净
const LEGACY_SUFFIX_PHRASES = [
  // 旧版短语
  '保持无字幕',
  '不生成任何文字/字幕/水印/Logo',
  '不生成任何文字/字幕/水印/LOGO',
  '不要生成水印',
  '禁止双胞胎效果',
  // 现版短语（含旧版共有的「保持无字幕」之外的增量部分）
  '不要生成任何文字、Logo 或水印',
  '视频全程禁止出现外形、着装、配饰完全一致的人物',
  '禁止同款分身与双胞胎效果',
  '同一画面中每个角色仅保留单个对应人物',
  '人物为正常人眼、不发光',
  '除非提示词中明确要求方言，全部使用普通话，严禁出现方言',
  // 精简版短语（2026-10 提示词瘦身后为现行后缀，旧短语继续保留以剥离存量数据）
  '无字幕、无文字、无 Logo、无水印',
  '禁止分身与双胞胎效果',
  '同一画面每个角色仅一人',
  '人眼正常不发光',
  '除提示词明确要求方言外一律普通话',
  // 音频约束（2026-10-21 新增：禁 BGM、必须有环境音）
  '禁止生成背景音乐',
  '但环境音必须要有',
];

/**
 * 剥离提示词中的历史约束后缀（连同前置标点），供显示层与提交规范化使用
 */
export function stripVideoPromptSuffix(prompt: string): string {
  if (!prompt) return prompt;
  let text = prompt;
  for (const phrase of LEGACY_SUFFIX_PHRASES) {
    // 全局剥离该短语及其前面的连接标点（，、 ， 。 空格）
    text = text.replace(
      new RegExp(`[，,。、\\s]*${phrase.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`, 'g'),
      (match, offset) => {
        // 句首命中（前面无内容）时整段删除；句中/句尾命中删除短语与前导标点
        void offset;
        return '';
      },
    );
  }
  // 清理剥离后残留的尾部标点与连续逗号
  return text
    .replace(/[，,、]\s*[。．.]/g, '。')
    .replace(/[，,、]{2,}/g, '，')
    .replace(/[，,、\s]+$/g, '')
    .trim();
}

/**
 * 提交视频生成前的提示词规范化：剥离旧后缀 + 追加统一约束后缀
 */
export function withVideoPromptSuffix(prompt: string): string {
  const clean = stripVideoPromptSuffix(prompt);
  return clean ? `${clean}，${VIDEO_PROMPT_SUFFIX}` : VIDEO_PROMPT_SUFFIX;
}

/**
 * 三渲二（cel-shading）风格信号词（与后端 characters.service detectRenderKind 同源，2026-11-14）：
 * 条漫韩漫/Q版萌系/现代番剧类画风升级为 3D 后走三渲二锚定句——通用 3D 锚定句的
 * 「3D渲染动画电影质感」偏皮克斯级全 3D CG，会把块面明暗的三渲二质感稀释掉。
 * 检测顺序必须先于通用 3D 词表——「三渲二/cel-shading」同时含两类信号词。
 */

/**
 * 3D 动漫风格信号词（与后端 characters.service detectRenderKind 同源，2026-10-25）：
 * 检测画风 hint 是否为 3D 动画电影/二次元3D类（皮克斯/梦工厂/迪士尼/照明娱乐/国漫3D/原神式）。
 * 检测顺序必须先于 2D 词表——「3D动漫/二次元3D」同时含两类信号词，3D 优先才不被 2D 吞掉。
 */

/**
 * 动漫风格信号词：检测画风 hint 是否为动漫/插画类画风
 * （覆盖内置预设 anime_* 系列：新海诚/吉卜力/京阿尼/扳机社/MAPPA/飞碟社/Q版/复古赛璐璐等）
 */

/**
 * 绘画系信号词（与后端 PAINTING_SIGNALS 同源，2026-10-25 painting 第四态）：
 * 水彩/油画/水墨/浮世绘/插画等手绘绘画质感。全中文词无大小写问题。
 * 刻意不含裸'绘画'（子风格"音乐绘画"误命中陷阱，后端同样排除）。
 * 检测顺序在 2D 之后——动漫分类的 sketch/ink_wash（蜡笔/水墨）被 2D 先命中。
 */

/**
 * 动漫项目视频提示词的画风锚定句（H3/Seedance 通用）：
 * MiniMax H3 r2v 的画风保持机制 = 参考图定角色 + 提示词定风格（社区实证：提示词无显式
 * 2D 风格锚时模型回退写实真人先验）；且 H3 无独立负面词通道，排除词必须写进正文。
 * 关键词选自社区 anime prompt guide 验证词：2D anime / flat cel shading / clean line art。
 */

/**
 * 3D 动漫项目视频提示词的画风锚定句：
 * 与 2D 锚定互斥——2D 句的「非3D渲染」会把 3D 动漫项目压回平面。3D 句锚定
 * 三维渲染动画电影质感（角色定风格、提示词锚质感），同时排除真人实拍与写实仿真CG。
 */

/**
 * 三渲二动漫项目视频提示词的画风锚定句（2026-11-14）：
 * 与 3D 锚定句互斥——3D 句锚「3D渲染动画电影质感」（皮克斯级全 3D CG 渲染），
 * 会把块面明暗的三渲二稀释成全 3D；本句锚「3D模型基底 + 块面明暗 + 干净轮廓线」。
 */

/**
 * 绘画系项目视频提示词的画风锚定句（2026-10-25 painting 第四态）：
 * 与动漫锚定同理——H3 写实先验对绘画系同样存在（提示词无显式绘画锚时回退写实真人），
 * 锚定手绘绘画质感并排除照片写实；画种（水彩/油画/水墨）由画风 hint 主导，锚句不写死。
 */

/**
 * 为视频/首末帧提示词追加 step1 选择的视觉风格提示词（子风格 hint + 画风 hint）。
 *
 * - 与场景图 buildSceneFullPrompt 的画风拼接同一思路：风格词落在画面描述尾部，
 *   作用于光影/色调/质感，不改变画面内容结构。
 * - 非写实画风追加画风锚定句（H3 写实先验 + turbo LoRA 风格漂移的最小代价修正：
 *   参考图定角色、提示词锚画风）。四态检测顺序与后端 detectRenderKind 同源：
 *   3D 动漫 → 2D 动漫 → 手绘绘画 → 写实（无锚，仅拼 hint）。
 *   三类锚定句互斥：2D 句含"非3D渲染"会把 3D 项目压回平面；绘画句锚手绘质感、
 *   画种由画风 hint 主导（锚句不写死水彩/油画）。
 * - 幂等：hint 已包含在 prompt 中即跳过（preview/重试每次从原始 prompt 重新组装，不会累积）。
 * - 全部 hint 为空时原样返回（instant 页面/旧项目无风格选择，零影响）。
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
  // 2026-11-27 架构：hints 即「视频画风描述」（video.md 正向/项目级可编辑），
  // 渲染态锚词已内置于各画风 video.md（生成脚本 lint 保证），运行时四态判定与
    // 锚定句选择退役——hints 原样追加即可。
  const styleText = joined;
  return `${prompt}，${styleText}`;
}


/**
 * 把衍生片段首帧引导语（如「首帧为图片1，」）插入到【分镜时间线】之前。
 * 引导语必须紧贴镜头内容——拼在表演指令大段规则之前会与镜头相隔数百字，
 * 削弱 Seedance 对首帧参照的引导响应。
 */
export function withDerivativeGuidance(prompt: string, guidance: string): string {
  if (!guidance) return prompt;
  return prompt.includes('【分镜时间线】')
    ? prompt.replace('【分镜时间线】', `${guidance}\n【分镜时间线】`)
    : `${guidance}${prompt}`;
}


/**
 * 将提示词中的 role/scene/portrait 标签、<img>、[图N] 等标记去除，
 * 还原为纯文本（仅保留角色/场景名称等文字）。
 *
 * 用于首尾帧视频生成提示词等「仅需文字指导、不需要标签关联参考图」的场景：
 * 首尾帧视频以首/尾帧图片作为参考图提交给视频模型，提示词只作文字说明，
 * 因此其编辑框/预览框始终显示纯文本，不做角色/场景标签化。
 */
export function stripPromptToText(prompt: string): string {
  if (!prompt) return prompt;
  // 角色令牌（2026-11-06 契约升级）先剥成纯文本：首尾帧视频提示词里不应出现角色标记，
  // 万一 LLM 写了令牌也不能原样送到视频模型（与 @<role> 的处理口径一致 → 只留角色名）
  const tokenStripped = prompt.includes('@角色')
    ? prompt.replace(/@角色[:：]([^@]{1,200}?)@/g, (_m, body: string) => {
        const parsed = parseCharacterTokenBody(body);
        return parsed ? parsed.name : '';
      })
    : prompt;
  return tokenStripped
    .replace(/@<role\s+[^>]*>([^<]*)(?:<img[^>]*>)?<\/role>/g, '$1')
    .replace(/[@#]<scene\s+[^>]*>([^<]*)(?:<img[^>]*>)?<\/scene>/g, '$1')
    .replace(/@<portrait\s+[^>]*>([^<]*)(?:<img[^>]*>)?<\/portrait>/g, '$1')
    .replace(/!<ref\s+[^>]*>([^<]*)<\/ref>/g, '$1')
    .replace(/【角色:([^】]+)】/g, '$1')
    .replace(/【场景:([^】]+)】/g, '$1')
    .replace(/【形象照:([^】]+)】/g, '$1')
    .replace(/<img[^>]*>/g, '')
    .replace(/\[图\d+\]/g, '')
    .trim();
}

/**
 * 形象照标记名规范化:剥离全/半角括号注释段,用于精确匹配失败后的二次匹配。
 * LLM 常把角色设定行里的括注(音色/说明)融合进形象照标记名,产出
 * 「林宸(低沉稳重的青年男声…)-旧袍照」这类混杂名——对 fullBodyImages 规范名
 * 「林宸-旧袍照」精确匹配必然落空,解析层/渲染层双双解析不出(character-id 空)。
 * 剥离括号后与规范名对齐。调用方必须先做精确匹配再做规范化匹配,真实带括号的
 * 形象照名(精确命中)不受影响(2026-10-30 黑石赌场片段实测)。
 */
export function normalizePortraitLookupName(name: string): string {
  return (name || '').replace(/[（(][^（）()]*[)）]/g, '').trim();
}

/**
 * 将角色名、场景名、形象照名、道具名替换为 HTML 格式的标记
 *
 * 设计原则：
 * 1. 先处理显式标记 `【角色:姓名】` / `【场景:名称】` / `【形象照:名称】` / `【道具:名称】`，直接转换为结构化标签
 * 2. 再处理普通文本中的角色名/场景名（只在 HTML 标签外部替换）
 * 3. 用字符串扫描替代复杂正则，避免 lookbehind 等难调试语法
 *
 * currentEpisodeNumber：短剧分集场景传入当前分集号，形象照映射只收录本集与未标记分集的
 * 形象照（未来分集照一律不收，防第 N 集解析出第 N+k 集装束照的标签）；缺省不过滤
 */
export function convertPromptToHtml(prompt: string, characters: Character[], scenes: Scene[], props?: { id: string; name: string; imageUrls?: string[]; resolvedImageUrls?: string[] }[], currentEpisodeNumber?: number): string {
  if (!prompt) return prompt;

  // ⓪ 主体标记冒号归一（2026-11-13）：LLM 常把【道具:】【角色:】【形象照:】写成全角「：」，
  //    而第 4 步 replaceExplicitTags 只认半角 ⇒ 全角标记转不成标签：
  //    【道具：请柬】不转 !<ref> ⇒ 道具图不提交、道具主体从「主体清单」消失。
  const promptNormalized = normalizeSubjectMarkerColons(prompt);

  // 0. 对白区域处理（自愈 + 保护）——必须最先：
  //    0.1 自愈：把 {…} 里已被注入的标签剥回纯文本
  //         （存量脏数据：修复前生成的片段，台词里被塞进了 @<role>/【角色:】；
  //           台词是配音/字幕原文，混入标签就是脏数据）
  //    0.2 保护：{…} 整段占位，后续第 4/5/5a/6/6b 步的替换链一律不进入
  //    ——后端已 protect 过一次，但前端是最后一公里，必须再 protect 一次，
  //      否则后端的保护会被前端第 6 步（裸角色名替换）抵消。
  const dialogueHealed = stripMarkersInDialogue(promptNormalized);
  const { text: dialogueProtected, segments: dialogueSegments } =
    protectDialogueSegments(dialogueHealed);

  // 1. 已有的 role/scene/portrait/ref 标签用占位符保护（归一化、剔除内部 <img>），
  //    而不是剥离成纯文本再走名称重匹配。原因：
  //    - 衍生场景标签不再使用；尾帧图已不作为参考图提交，衍生关系由 episode.isDerivative 标记
  //    - 形象照名（如"直播间甜美照"）被场景别名（"直播间"）模糊误命中，插入本不存在的场景引用
  //    第 7 步统一还原。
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

  // 2b. 角色令牌还原（2026-11-06 契约升级）：
  //     新契约下 LLM 在角色首次出现时输出 `@角色:名(年龄,形象照名)@`，
  //     这里**先转成老格式** `【角色:@<role character-id>名</role>】（年龄，【形象照:照名】）`，
  //     再交给第 4 步的既有解析链处理 —— 单一解析链，老数据行为完全不变。
  //     （老格式 `【角色:名】（…）` 无令牌时本步是 no-op）
  if (htmlPrompt.includes('@角色')) {
    const converted = convertCharacterTokens(htmlPrompt, characters);
    if (converted.unresolved.length > 0) {
      console.warn(
        `[convertPromptToHtml] 角色令牌未匹配到清单角色，已降级为纯文本: ${converted.unresolved.join(' | ')}`,
      );
    }
    htmlPrompt = converted.text;
  }

  // 道具名 -> 图片URL 映射（【道具:名】→ !<ref> 标签，下游管线自动收集为参考图）
  // 仅收录有图片的道具；无图道具保留原文，不产生无效引用
  const propMap = new Map<string, string>();
  for (const prop of props || []) {
    const url = prop.resolvedImageUrls?.[0] || prop.imageUrls?.[0];
    if (prop.name && url) propMap.set(prop.name, url);
  }

  // 3. 建立形象照映射
  //    - portraitByChar：角色ID -> (形象照名 -> 下标)，用于 `【角色:X】（...【形象照:名】）` 语境下的精确归属
  //      关键修复：不同角色的形象照名可能重名（如自动命名的"形象照 1"），只按名全局索引会导致
  //      所有角色的同名形象照都被解析成同一个角色的 character-id（生产事故：全部指向沙僧）
  //    - portraitMap：形象照名 -> { charId, portraitIndex }，全局兜底（同名取第一个）
  //    分集过滤：传入 currentEpisodeNumber 时只收录本集与未标记分集的形象照，
  //    未来分集（episodeNumber > 当前集）一律不收——防第 N 集分镜解析出第 N+k 集装束照标签
  //    关键修复（2026-11-19）：同一个角色的同名形象照会**跨集共存**（如"苏杰-晚间男装照"
  //    在第 10~18 集各一条），按数组先后取"最后一个命中"会解析到别的分集的槽位 ⇒ 串装束。
  //    改为按 (名字 + 分集) 精确定位：优先本集自己的同名槽位，其次未标记分集的旧数据，
  //    最后回退到分集号 ≤ 当前集的最近一条（历史集兜底）。
  const { portraitByChar, portraitMap } = buildPortraitIndexMaps(characters, currentEpisodeNumber);

  // 3b. 多视图托底照可解析的角色集合（有可用多视图图集）：清单「可用形象照: 多视图(多视图托底)」
  //     的契约名「多视图」不在 portraitMap（其只收 fullBodyImages 名），需单独回退解析
  const multiViewCharIds = new Set<string>();
  for (const char of characters) {
    if ((char.multiViewImages || []).some((img: any) => !!img?.imageUrl)) {
      multiViewCharIds.add(char.id);
    }
  }

  // 4. 先替换显式标记 `【角色:姓名】` / `【场景:名称】` / `【形象照:名称】` / `【道具:名称】`，
  //    并用占位符保护已生成的标签，防止后续普通文本替换时再次命中标签内部的名字
  const { text: afterExplicitTags, placeholders } = replaceExplicitTags(htmlPrompt, charMap, sceneMap, portraitMap, portraitByChar, propMap, multiViewCharIds, protectedTags);
  htmlPrompt = afterExplicitTags;

  // 5. 替换普通文本中的场景名（从长到短，避免子串误替换；只在标签外部替换）
  const sortedScenes = [...scenes].sort((a, b) => (b.name?.length || 0) - (a.name?.length || 0));
  for (const scene of sortedScenes) {
    if (!scene.name) continue;
    htmlPrompt = replaceOutsideTags(
      htmlPrompt,
      scene.name,
      `#<scene scene-id="${scene.id}">${scene.name}</scene>`,
    );
  }

  // 5a. 场景名别名匹配：
  //   - 全角括号剥离（如"废墟（上午）"→"废墟"）
  //   - 含"·"分隔符的场景名取主体部分（如"沈清鸾偏殿·夜"→"沈清鸾偏殿"），兼容 LLM 漏写时段后缀，
  //     避免提示词里场景名被截断显示为"沈清鸾偏殿"
  //   - 最后3字别名（如"写字楼旁咖啡厅"→"咖啡厅"），跳过含"·"的别名，避免截到分隔符产生"·夜"/"殿·夜"误匹配
  const sceneAliases: { scene: typeof sortedScenes[0]; alias: string }[] = [];
  for (const scene of sortedScenes) {
    if (!scene.name) continue;
    // 全角括号剥离
    const strippedName = scene.name.replace(/（[^）]*）/g, '').trim();
    if (strippedName !== scene.name && strippedName.length > 0) {
      sceneAliases.push({ scene, alias: strippedName });
    }
    // 含"·"分隔符的场景名：取主体部分作为别名（兼容 LLM 漏写后缀，如"·夜"/"·正午"）
    const dotIdx = scene.name.indexOf('·');
    if (dotIdx >= 2) {
      const mainPart = scene.name.slice(0, dotIdx).trim();
      if (mainPart && !sceneAliases.some(a => a.alias === mainPart)) {
        sceneAliases.push({ scene, alias: mainPart });
      }
    }
    // 最后3字别名（仅用于长度 >= 5 的场景名；跳过含"·"的别名）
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

  // 6. 替换普通文本中的角色名（从长到短）
  const sortedChars = [...characters].sort((a, b) => (b.name?.length || 0) - (a.name?.length || 0));
  for (const char of sortedChars) {
    if (!char.name) continue;
    htmlPrompt = replaceOutsideTags(
      htmlPrompt,
      char.name,
      `@<role character-id="${char.id}">${char.name}</role>`,
    );
  }

  // 6b. 替换纯文本中的形象照名称（不在【】标记内的，如"元宵灯会盛装照"直接出现）
  //     从长到短排序，避免短名命中长名的子串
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

  // 7b. 还原对白区域（最后一步：台词原文必须逐字回到原位，一个标记都不许有）
  htmlPrompt = restoreDialogueSegments(htmlPrompt, dialogueSegments);

  // 8. 清理多余空白
  return htmlPrompt.replace(/\s+/g, ' ').trim();
}

/**
 * 扫描文本，将显式标记 `【角色:姓名】` / `【场景:名称】` / `【形象照:名称】` / `【道具:名称】` 转换为结构化标签
 * 保留其它标记不变
 *
 * 返回替换后的文本，以及占位符 -> 标签的映射（用于后续还原）
 */
function replaceExplicitTags(
  prompt: string,
  charMap: Map<string, string>,
  sceneMap: Map<string, string>,
  portraitMap: Map<string, { charId: string; portraitIndex: number }>,
  portraitByChar?: Map<string, Map<string, number>>,
  propMap?: Map<string, string>,
  multiViewCharIds?: Set<string>,
  /** 第 1 步 protect 的占位符 → 原标签映射：混合形态【角色:@<role …>名</role>】的归属反查用 */
  protectedTags?: Map<string, string>,
): { text: string; placeholders: Map<string, string> } {
  const result: string[] = [];
  const placeholders = new Map<string, string>();
  let placeholderIndex = 0;
  let i = 0;
  // 最近解析到的角色ID：形象照标记优先归属到该角色，避免跨角色同名形象照错配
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
          // 混合形态【角色:@<role …>名</role>】（后端 enrich 注入 character-id 的产物）：
          // 内嵌标签在第 1 步已被 protect 换成占位符，按整体名查 charMap 必然失败。
          // 从占位符反查原标签提取 character-id，仅更新 lastCharId 归属语境——原文照旧
          // 保留（第 7 步还原的内嵌 @<role> 才是生效主体）。不反查则紧随其后的
          // 【形象照:多视图】托底照会因归属语境缺失而解析失败（多角色项目实测）。
          // 占位符按前缀提取：name 可能是纯占位符，也可能是「占位符（28岁）」等带尾缀形态。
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
          // 道具转为 !<ref> 参考附件标签：视频生成（replaceRefAssetTags）与
          // 首尾帧生成（parseFramePrompt）会自动收集为参考图
          const placeholder = `__TAG_${placeholderIndex++}__`;
          const tag = `!<ref url="${imageUrl}" type="image">${name}</ref>`;
          placeholders.set(placeholder, tag);
          result.push(placeholder);
        } else {
          // 无图道具：剔除标记保留纯文本名，避免产生无效引用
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
        // 优先归属到前文最近的【角色:X】：该角色拥有此名的形象照时直接使用，
        // 避免不同角色同名形象照（如"形象照 1"）被全局解析成同一个角色
        const scopedIndex = lastCharId ? portraitByChar?.get(lastCharId)?.get(name) : undefined;
        let portrait = scopedIndex !== undefined && lastCharId
          ? { charId: lastCharId, portraitIndex: scopedIndex }
          : portraitMap.get(name);
        // 规范化二次匹配：LLM 把音色括注融合进标记名（「林宸(音色…)-旧袍照」）时
        // 精确匹配落空，剥离括号注释后按规范名再查一次；命中后以规范名产出标签，
        // 下游展示/装配不再携带混杂名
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
          // 多视图托底照回退：清单「可用形象照: 多视图(多视图托底)」的契约名。规范名是「多视图」，
          // 但 LLM 常把括号后缀逐字复制进标记（日志实证【形象照:多视图(多视图托底)】），此处统一
          // 按前缀容错；归属优先取上文最近的【角色:】，无语境且候选唯一时才全局兜底，否则保留原文。
          // 产物带 multi-view="1"：视频提交端（buildUniversalReferenceRequest）据此从 multiViewImages
          // 取装束参考图并输出「装束严格遵守 [图N]」绑定语；portrait-index 恒 0（提交端 multi-view
          // 分支按 multiViewImages[portraitIdx] || multiViewImages[0] 取图）。真实形象照名精确匹配
          // 优先（上方 portrait 分支），名为「多视图…」的普通形象照不受影响。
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
 * 在 HTML 标签外部替换普通文本中的目标字符串
 *
 * 成对标签（scene/role/portrait）连同其文本内容（`>...</tag>` 之间）整体跳过，
 * 避免"短名命中长名标签内部文本"导致标签嵌套。
 * 例如长场景"凤鸾殿外·正午"已生成 `#<scene ...>凤鸾殿外·正午</scene>`，
 * 后续替换短场景"凤鸾殿外"时不能命中标签内的子串。
 * img/br 等 void 标签只需跳过 `<...>`。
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
        // 无闭合 >，按普通字符处理
        result.push(char);
        i++;
        continue;
      }

      const tagHead = html.slice(i, tagClose + 1); // 含 <...>
      const isClosing = html[i + 1] === '/';
      const openMatch = tagHead.match(/^<(\w+)/);
      const tagName = openMatch ? openMatch[1] : '';
      const isSelfClosing = tagHead.endsWith('/>');

      if (isClosing || isSelfClosing || !PAIRED_TAGS.has(tagName)) {
        // 闭合/自闭合/void 标签：跳过 <...>
        result.push(tagHead);
        i = tagClose + 1;
      } else {
        // 成对开标签：跳过整个 <tag ...>内容</tag>
        const closeTag = `</${tagName}>`;
        const closeIdx = html.indexOf(closeTag, tagClose + 1);
        if (closeIdx !== -1) {
          result.push(html.slice(i, closeIdx + closeTag.length));
          i = closeIdx + closeTag.length;
        } else {
          // 找不到闭合标签，保守跳过 <...>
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
 * 机械注入形象照标记（兜底 LLM 漏标）
 *
 * EPISODE_GENERATION 要求每个片段角色首次出现都带【形象照:名】标记，但模型经常只在
 * 片段1 标注。本函数在生成结果落库前扫描文本：角色标记（含后端已注入 @<role> 的形式）
 * 首次出现时若括号内无形象照，则注入该角色当前分集的第一张形象照名。
 * 已有形象照标注的不动（尊重模型的场景化选择）；无形象照的角色不动。
 *
 * 仅用于 prompt / referencePrompt / firstFramePrompt / lastFramePrompt / videoPrompt；
 * firstLastFrameVideoPrompt 禁止角色名与标记，不得注入。
 *
 * 两种角色标记形态都要处理（2026-10-19 校验修改双形象照/漏标事故）：
 * - 形态1 纯文本：`【角色:名】` 或 `【角色:@<role ...>名</role>】`，后可跟括号注释
 * - 形态2 裸 HTML：`@<role character-id="...">名</role>`——校验修改后的分镜提示词
 *   即此形态（无【角色:】包装），只匹配形态1会导致漏标角色永远补不上形象照
 *
 * 重复注入守卫：LLM 已按修改模板补了 `@<portrait character-id="...">` 时跳过——
 * 旧实现只查【角色:】括号内的"形象照"字样，识别不到 HTML 标签形态，会再加一份文本
 * 标注，convertPromptToHtml 转换后同一角色出现两个 @<portrait> 标签（双形象照）
 *
 * @param charactersWithPortrait 片段内**已出现过形象照标记**的角色 id 集合
 *   （2026-11-06 新增，跨 shot 共享）。本函数是逐 shot 调用的，
 *   之前每个 shot 都独立注入 → 同一角色在后续分镜里被反复挂上形象照标记
 *   （且注入的可能是**另一张**形象照，与首次出现处不一致）。
 *   调用方（processGeneratedEpisode）扫描已处理分镜的标签维护该集合，
 *   本函数对集合内角色直接跳过兜底注入。
 */
export function injectPortraitMarkers(
  text: string,
  characters: Character[],
  currentEpisodeNumber: number,
  charactersWithPortrait?: Set<string>,
): string {
  if (!text) return text;
  let result = text;

  // 角色令牌先规范化（2026-11-06 契约升级）：
  // 新契约下 LLM 输出 `@角色:名(年龄,形象照名)@`，本函数的兜底注入只认
  // `【角色:名】` 与裸 `@<role>` 两种形态 —— 不先规范化就识别不到令牌，
  // 「LLM 漏标形象照」的兜底会整个失效。
  // 规范化后是 `【角色:@<role character-id>名</role>】（年龄，【形象照:照名】）`，
  // 与老格式同构 → 下面的注入/去重逻辑一行不改。
  if (result.includes('@角色')) {
    const converted = convertCharacterTokens(result, characters);
    if (converted.unresolved.length > 0) {
      console.warn(
        `[injectPortraitMarkers] 角色令牌未匹配到清单角色，已降级为纯文本: ${converted.unresolved.join(' | ')}`,
      );
    }
    result = converted.text;
  }

  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const char of characters) {
    if (!char.name) continue;
    let portraits = (char.fullBodyImages || []).filter(
      (img) =>
        img?.name &&
        (img.episodeNumber === undefined ||
          img.episodeNumber === currentEpisodeNumber),
    );
    // 本集没有可用形象照时回退历史分集形象照（与 filterCharacterPortraitsByEpisode
    // 的回退语义一致），避免跨集项目的分镜提示词全部缺失形象照标注；
    // 只回退 episodeNumber < 当前集的历史照，未来分集照不回退（防跨集串装束）
    if (portraits.length === 0) {
      portraits = (char.fullBodyImages || []).filter(
        (img) => !!img?.name && img.episodeNumber !== undefined && img.episodeNumber < currentEpisodeNumber,
      );
    }
    // 形象照全缺时回退「多视图」托底照：凡出镜角色必须有照可标，解析层按名字
    // 「多视图」回退 multiViewImages，视频提交端按 multi-view 标记取多视图参考图
    if (portraits.length === 0 && (char.multiViewImages || []).some((img) => !!img?.imageUrl)) {
      portraits = [{ name: '多视图' } as NonNullable<Character['fullBodyImages']>[number]];
    }
    if (portraits.length === 0) continue;
    const portraitName = portraits[0].name!;
    // 守卫1：全文已有该角色的 @<portrait> HTML 标注（按 character-id 判定）→ 跳过。
    // 不能用形象照名做全局判定：多个角色的自动命名形象照常重名（都叫"形象照 1"），
    // 甲已标注会误拦乙的补标
    if (new RegExp(`@<portrait\\s[^>]*character-id="${escapeRe(char.id)}"`).test(result)) {
      continue;
    }
    // 守卫2（2026-11-06 新增）：该角色在**本片段前面的分镜里**已经带过形象照标记 →
    // 跳过兜底注入。本函数逐 shot 调用，不带这个集合的话每个分镜都会再挂一次
    // （且注入的可能是另一张形象照，与首次出现处不一致）。
    // 显式写出的形象照标记不受影响（由去重层按「角色id+下标」判重）。
    if (charactersWithPortrait?.has(char.id)) {
      continue;
    }
    // 形象照在 fullBodyImages 中的下标（视频提交端按 portrait-index 取图）；
    // 「多视图」托底照不在 fullBodyImages 中 → 下标 0 + multi-view 标记
    // 关键修复（2026-11-19）：同名形象照跨集共存时，按名字 findIndex 会取到数组里
    // 位置最靠后的那条（可能是别的分集的槽位）⇒ 串装束。改为按 (名字 + 分集) 精确定位。
    const allPortraits = char.fullBodyImages || [];
    let portraitIndex = resolvePortraitIndexByName(allPortraits, portraitName, currentEpisodeNumber);
    const isMultiView = portraitIndex === -1;
    if (portraitIndex === -1) portraitIndex = 0;
    const portraitTag =
      `@<portrait character-id="${char.id}" portrait-index="${portraitIndex}"` +
      `${isMultiView ? ' multi-view="1"' : ''}>${portraitName}</portrait>`;

    const escapedName = escapeRe(char.name);
    // 形态1：【角色:名】（可带括号注释）；括号内容允许嵌套【形象照:…】但不允许跨闭合
    // 括号（[^】）]），防止贪婪匹配吞掉后续角色的括号
    const reText = new RegExp(
      `(【角色:(?:@<role[^>]*>)?${escapedName}(?:</role>)?】)(（((?:[^】）]|【[^】]*】)*)）)?`,
    );
    // 形态2：裸 HTML 角色标签（校验修改后的分镜提示词即此形态）
    const reHtml = new RegExp(`@<role\\s[^>]*>${escapedName}(?:<img[^>]*>)?<\\/role>`);

    // 守卫2：角色标记之后、下一角色标记之前已有该形象照名的文本标注 → 不重复注入
    // （LLM 把【形象照:名】写在括号外时，括号内检查识别不到）
    const annotatedAfter = (fromIndex: number): boolean => {
      const region = result
        .slice(fromIndex)
        .split('【角色:')[0]
        .split('@<role')[0];
      return region.includes(`【形象照:${portraitName}】`);
    };

    const textMatch = reText.exec(result);
    if (textMatch) {
      if (!annotatedAfter(textMatch.index + textMatch[0].length)) {
        result = result.replace(
          reText,
          (m, marker: string, _paren?: string, inner?: string) => {
            if (inner !== undefined) {
              if (inner.includes('形象照')) return m; // 已有形象照标注，尊重原选择
              return `${marker}（${inner}，【形象照:${portraitName}】）`;
            }
            return `${marker}（【形象照:${portraitName}】）`;
          },
        );
      }
    } else {
      const htmlMatch = reHtml.exec(result);
      if (htmlMatch && !annotatedAfter(htmlMatch.index + htmlMatch[0].length)) {
        // 裸 HTML 形态直接在标签后追加 @<portrait> 标签（convertPromptToHtml 第1步
        // 会保护已有 portrait 标签，不会产生双份）
        result = result.replace(reHtml, (m: string) => `${m}${portraitTag}`);
      }
    }
  }
  return result;
}

/**
 * 形象照去重 key（2026-11-06 修复「同一片段后续分镜重复挂形象照」）。
 *
 * 键 = **所属角色 id + 形象照名**，不是下标：
 * - 用下标不可靠——同一角色的形象照列表里可能有**多张同名照**（如「张茜茜-富家女出行照」
 *   存了两张），名字→下标的映射在不同分镜里会落到不同下标（实测 shot1 解析成 index=1、
 *   shot2 是 index=0），按 (id,index) 判重仍然对不上；
 * - 用「角色 id + 照名」既能跨形态对齐（文本形态【形象照:名】与标签形态），
 *   又能区分不同角色（避免「形象照 1」这种自动命名照跨角色互杀），
 *   同一角色换装（照名不同）也不会被误剥。
 *
 * @param attrs 标签属性串（如 `character-id="x" portrait-index="0" multi-view="1"`）
 * @param name 形象照名（标签内文字 / 文本形态的照名）
 */
function portraitDedupeKey(attrs: string, name: string): string {
  const charId = (attrs.match(/character-id="([^"]+)"/) || [])[1] || '';
  const pname = (name || '').trim();
  if (charId && pname) return `p:${charId}:${pname}`;
  if (charId) return `p:${charId}`;
  return pname ? `pt:${pname}` : '';
}

/**
 * 创建「片段内标记去重」函数（convert 产物层硬保证）。
 *
 * 同一个片段内，场景/角色/形象照的替换标记只在该片段**首次出现处**保留完整形式：
 * - 角色：首次 = 头像标记 + 括号注释（年龄+形象照）；**后续 = 保留头像标记、剥掉括号注释**
 *   （2026-11-06 契约升级：用户预期「角色名字依然替换成角色头像」，此前是降级为纯文本）
 * - 形象照：只保留首次（后续整个剥除）
 * - 场景：首次保留，后续降级为纯名（场景图是全局前缀/全局收集，后续重复纯属冗余）
 *
 * 形态说明（convertPromptToHtml 输出两种形态）：
 * ① 方括号包裹【角色:@<role…>名</role>】（注释，含【形象照:名】/【场景:#<scene…>】）
 * ② 裸标签 @<role …>名</role> / #<scene …>名</scene> / @<portrait …>名</portrait>
 *
 * 包裹形态先占位保护再处理裸标签（防内嵌标签被二次命中把首镜拆坏）；
 * 判重优先 character-id / scene-id。
 *
 * @returns 去重函数（同一个实例共享判重集合 → 跨 shot 生效）
 */
export function createDedupeHtmlMarkers(): (text: string) => string {
  const htmlSeen = new Set<string>();
  return (text: string): string => {
    if (!text) return text;
    let r = text;
    const protectedSpans: { placeholder: string; content: string }[] = [];
    let protectCounter = 0;
    const protect = (content: string): string => {
      const placeholder = `__EPDEDUP_${protectCounter++}__`;
      protectedSpans.push({ placeholder, content });
      return placeholder;
    };

    // ① 角色（方括号包裹形态）：重复 → 保留头像标记、剥掉括号注释（形象照只留首次）；首次 → 占位保护
    r = r.replace(
      /【角色:(?:@<role\s[^>]*character-id="([^"]+)"[^>]*>)?([^】（]*?)(?:<\/role>)?】(（[^）]*）)?/g,
      (m, charId: string | undefined, name: string, paren?: string) => {
        const trimmed = name.replace(/^>/, '').trim();
        const key = charId ? `c:${charId}` : `ct:${trimmed}`;
        if (htmlSeen.has(key)) {
          if (!charId) return trimmed; // 无 character-id（名字未匹配到清单）→ 维持降级纯名
          return paren ? m.replace(paren, () => '') : m;
        }
        htmlSeen.add(key);
        if (!paren) return protect(m);
        // 括号内形象照判重 + 残尾逗号清理
        //
        // ⚠ 关键（2026-11-06 修复「同一片段后续分镜重复挂形象照」）：
        // 括号里的形象照此刻**已经是标签形态**（convertPromptToHtml 第 4 步把
        // 【形象照:名】 解析成了 @<portrait …>），旧实现只匹配文本形态
        // 【形象照:…】 → 永远匹配不到 → 形象照**从未登记进 htmlSeen**；
        // 而后续分镜里的裸 @<portrait> 标签由规则⑤比对，key 查不到记录 →
        // 重复的形象照剥不掉（表现为「角色头像标记后面又跟一个形象照标记」）。
        // 现在两种形态都用**同一把 key**：标签形态用「角色id + 形象照下标」
        // （图片的真实身份，渲染层按 (character-id, portrait-index) 取图），
        // 文本形态用「照名」（未解析成功时的残留形态）。
        const newParen = paren
          .replace(/@<portrait\s([^>]*)>([^<]*)<\/portrait>/g, (pm, attrs: string, pname: string) => {
            const pkey = portraitDedupeKey(attrs, pname);
            if (!pkey) return pm;
            if (htmlSeen.has(pkey)) return '';
            htmlSeen.add(pkey);
            return pm;
          })
          .replace(/【形象照:([^】]+)】/g, (pm, pname: string) => {
            // 文本形态：用**所属角色 id**（① 分支的 charId）+ 照名，与标签形态同一把 key
            const pkey = charId ? `p:${charId}:${pname.trim()}` : `pt:${pname.trim()}`;
            if (htmlSeen.has(pkey)) return '';
            htmlSeen.add(pkey);
            return pm;
          })
          .replace(/([,，、])\s*）$/, '）');
        return protect(m.replace(paren, newParen));
      },
    );
    // ② 场景（方括号包裹形态）：重复 → 纯名；首次 → 占位保护
    r = r.replace(
      /【场景:(?:#<scene\s[^>]*scene-id="([^"]+)"[^>]*>)?([^】]*?)(?:<\/scene>)?】/g,
      (m, sceneId: string | undefined, name: string) => {
        const trimmed = name.replace(/^>/, '').trim();
        const key = sceneId ? `s:${sceneId}` : `st:${trimmed}`;
        if (htmlSeen.has(key)) return trimmed;
        htmlSeen.add(key);
        return protect(m);
      },
    );
    // ③ 角色（裸标签形态）：重复 → 保留头像标记（2026-11-06 契约升级）
    r = r.replace(
      /@<role\s[^>]*character-id="([^"]+)"[^>]*>([^<]*)(?:<img[^>]*>)?<\/role>/g,
      (m, charId: string, name: string) => {
        const key = `c:${charId}`;
        if (htmlSeen.has(key)) return m;
        htmlSeen.add(key);
        return m;
      },
    );
    // ④ 场景（裸标签形态）：重复 → 纯名
    r = r.replace(
      /#<scene\s[^>]*scene-id="([^"]+)"[^>]*>([^<]*)<\/scene>/g,
      (m, sceneId: string, name: string) => {
        const key = `s:${sceneId}`;
        if (htmlSeen.has(key)) return name;
        htmlSeen.add(key);
        return m;
      },
    );
    // ⑤ 形象照（裸标签形态，injectPortraitMarkers 产物）：重复 → 整个剥除
    //    key 与规则① 的标签形态保持一致（角色id + 形象照下标）→ 跨形态也能剥掉
    r = r.replace(
      /@<portrait\s([^>]*)>([^<]*)<\/portrait>/g,
      (m, attrs: string, pname: string) => {
        const key = portraitDedupeKey(attrs, pname);
        if (!key) return m;
        if (htmlSeen.has(key)) return '';
        htmlSeen.add(key);
        return m;
      },
    );
    // ⑥ 形象照（文本标记形态）：按名判重，重复剥除
    r = r.replace(/【形象照:([^】]+)】/g, (m, pname: string) => {
      const key = `pt:${pname.trim()}`;
      if (htmlSeen.has(key)) return '';
      htmlSeen.add(key);
      return m;
    });
    // 恢复占位（函数回调防 $ 替换符误解析）
    for (const { placeholder, content } of protectedSpans) {
      r = r.replace(placeholder, () => content);
    }
    // ⑦ 形象照剥除后的空括号/残尾逗号清理："（28岁，）"→""，"（28岁，"→"（28岁）"
    r = r.replace(/（(\d+岁)?[,，、]）/g, '').replace(/([,，、])）/g, '）');
    return r;
  };
}

/**
 * 构建全能参考视频生成请求数据
 */
export interface UniversalReferenceData {
  processedPrompt: string;
  referenceImages: string[];
  referenceVideos: string[];
  referenceAudios: string[];
  referenceAudioMap: Record<string, string>;
  referenceModel: string;
  originalModel: string;
  totalDuration: number;
  /**
   * 解析出参考图的场景数量(2026-11-07:场景参考图缺失告警用)
   *
   * 取值 = `sceneIdToImageNum.size`,即「本片段解析到参考图的场景数」。
   * 场景列表非空却是 0 → 该片段提示词既无【场景:】标记也没提到场景名(LLM 整集漏标),
   * 提交的视频将没有场景参考图 → 调用方据此强告警(不拦截)。
   */
  sceneReferenceCount?: number;
  firstShotReferenceImageUrl?: string;
  lastShotReferenceImageUrl?: string;
  /** 衍生尾帧后置拼接(H3 Context-IR 新契约,仅 supports.context_ir 模型非空):
   * 尾帧不进 referenceImages、提示词不含首帧引导语;由 ComfyUI 适配器在 IR 返回后拼接 */
  derivativeFirstFrames?: Array<{ shotIndex: number; imageUrl: string }>;
  /** 本片段的主体清单(角色/场景/道具)+ 各自的参考图绑定(2026-11-11) */
  subjects?: SubjectEntry[];
  /** 本片段登记的全部参考媒体绑定(图/音频),编号与 referenceImages 下标一致 */
  refBindings?: RawRefBinding[];
  /** 渲染后的前置提示词(含 [图N]/[音频N]),已按当前绑定重编号 */
  subjectPrefix?: string;
  /**
   * 正文（主体名形态，不含前置提示词）
   *
   * 图片链路（首帧/尾帧）取这一段 + `subjectPrefix` 拼成图片提示词：
   * 前置提示词承载主体锁定（面部/装束/场景/道具 + [图N] 绑定），正文只留主体名。
   */
  body?: string;
}

/**
 * 图片链路复用选项（2026-11-20：首帧/尾帧复用全能参考视频路径的装配）
 *
 * 背景：首尾帧图片生成此前自己写了一套参考图收集（`parseFramePrompt`），
 * 与全能参考视频路径（`buildUniversalReferenceRequest`）**各搞一套**：
 *   - 参考图集合不同（图片侧只挂形象照/多视图，视频侧还挂头像/道具/附件）；
 *   - 提示词形态不同（图片侧把 [图片N] 内联在正文里，视频侧放在前置提示词并带
 *     「面部必须严格参考 [图N]」「服装与配饰严格遵守 [图N]」等锁定语义）。
 * ⇒ 首帧与视频第 1 镜的画面天然对不上（同一角色两套装束/两套脸）。
 *
 * 复用方式：**同一个函数、同一套装配结果**——参考图数组与前置提示词完全共用，
 * 编号自然一致（图片侧提示词里的 [图N] 与提交的参考图下标一一对应）。
 */
export interface UniversalReferenceOptions {
  /**
   * 正文来源（首帧/尾帧正文）
   *
   * 传入时：正文由这段文本产出（与视频正文**同一条处理链**：标记→主体名、
   * 剥离身份信息、附件标签占位），且**不套用**视频分镜时间线 formatter。
   * 参考图收集与主体清单**完全不变** ⇒ 参考图数组与视频路径同一套。
   */
  bodyText?: string;
  /**
   * 禁用合规 asset:// 替换（图片链路用）
   *
   * 视频路径在合规厂商（Seedance）下会把参考图换成 `asset://xxx` ——
   * 图片厂商不认识该协议，必须原样提交公网 URL。
   */
  disableCompliance?: boolean;
  /**
   * 不收集角色音色音频（图片链路用）
   *
   * 音频不随图片提交 ⇒ 前置提示词里不能出现 [音频N]（否则是悬空引用）。
   */
  disableVoiceRefs?: boolean;
}

/**
 * 为视频生成提示词构建"表演指令"前缀。
 *
 * ── 2026-11-13 起**停用**（用户要求） ──
 * 这个前缀原本会**自动加在提示词最前面**（组装顺序：`[actingPrefix, subjectPrefix, body]`），
 * 于是**每次 IR 优化之前**，视频提示词前面都挂着一大段系统式的表演约束
 * （目标/阻碍、脸在思考、动作弧线、听者反应、情绪余韵、地位距离…）。
 * 用户判断这段约束会干扰画面表现（也是串台词/听不懂台词的怀疑对象之一），要求注释掉。
 *
 * ⇒ 保留函数与原文（便于回滚/再评估），但**返回空串**：组装处的 `.filter(Boolean)` 会自动跳过它，
 * 视频提示词与 IR 输入里都不再出现这段前缀。
 *
 * 停用前的原文（保留备查）：
 * ```
 * 【表演指令——角色必须活着，不能只是张嘴，情绪基调必须与剧情一致】
 * 每个角色此刻都要有"想要"的目标与阻碍，用行为和微表情去追逐，不直接展示情绪。
 * 情绪基调与剧情一致：剧本是喜悦就写笑容、眼里的光、眉梢舒展；是温情就写眼神柔和、嘴角微翘；
 * 是轻松就写轻快与笑意——禁止把所有镜头都演成眉头紧锁、嘴角下撇的紧绷压抑。
 * 负向情绪（愤怒/悲伤/紧张）与正向/中性情绪（喜悦/温暖/放松/平静/温柔）都要会演，按剧情取用。
 * 脸部微表情随台词与事件持续变化：真实眨眼、眼皮跳动、嘴角微颤、眉峰变化、瞳孔变化；
 * 同一角色表情有从起点到终点的变化过程，禁止面瘫、僵直凝视、玻璃状眼神
 * （平静不等于面瘫，平静也要落到眉峰舒展、呼吸放缓等具体部位）。
 * 动作必须有变化弧线：每个镜头内肢体动作要写出起始状态到结束状态的渐变
 * （攥紧的拳头从指节发白到一根根松开、前倾质问的身体缓缓靠回椅背、紧绷的肩膀一点点放松下沉），
 * 禁止全程同一姿势定格摆拍。
 * 听者与旁观者不是背景板：从对手台词中段就给出微表情与微动作反应，且反应要随台词推进升级变化。
 * 身体始终有事做：重心变化、手势、后撤/逼近、手里有动作任务；禁止站桩、双手自然下垂。
 * 情绪有余韵：强事件后的颤抖、失焦、紧绷——或喜悦后的笑意久久不散——延续到下一动作。
 * 地位写在身体上：谁压谁一头由姿态可见，两人距离改变就是节拍改变；强者安静静止，弱者忙乱喊叫；
 * 威胁与暴力不预告。
 * 受伤有身体反应：倒抽冷气、咬紧牙关、伤处肌肉抽搐、渗出冷汗、本能护住伤口。
 * 表情表演丰富自然，情绪通过眼神、嘴角、呼吸清晰可读。
 * ```
 */
export function buildActingPrefix(characters?: any[], _episode?: any): string {
  // 未来可扩展：按角色个性追加差异化表演提示
  // ⚠️ 2026-11-13 停用：见上方说明（IR 优化前自动前置的表演约束块，用户要求注释掉）。
  return '';
}

export function buildUniversalReferenceRequest(
  episode: Episode,
  characters: Character[],
  scenes: Scene[],
  videoModels: ModelConfig[],
  getVideoPromptFormatter: (provider: string) => ((...args: any[]) => string) | undefined,
  passThroughAssetIdMap?: Map<string, string>,
  /** 未按分集过滤的原始角色列表：显式 @<portrait> 标签解析形象照图片时兜底
   * （characters 经 filterCharacterPortraitsByEpisode 过滤后，非当前分集的形象照 imageUrl 被清空，
   * 但用户在提示词中显式引用的形象照是 deliberate 的，应始终解析提交） */
  unfilteredCharacters?: Character[],
  /** 片段总时长上限（秒），默认 15；长片段模型（如 seedance2.5）为 30 */
  maxTotalDuration = 15,
  /** 道具列表：【道具:名】标记转换为 !<ref> 参考图标签（可选，不传则不转换） */
  props?: { id: string; name: string; imageUrls?: string[]; resolvedImageUrls?: string[] }[],
  /** 衍生片段：上一片段视频（优先传 `asset://{assetId}`——上一片段视频已入火山资产库，
   * 含人脸参考视频火山只信任入库素材；未入库时传公网 URL 回退）。
   * 作为视频延长任务的 reference_video（视频1）提交，须排在参考视频数组首位，
   * 保证提示词[视频N]编号对应；参考图/音频与视频组合参考（官方支持） */
  derivativePrevVideoUrl?: string,
  /** 当前分集号：形象照名解析只收录本集与未标记分集的形象照（未来分集照不解析，防串装束） */
  currentEpisodeNumber?: number,
  /** step1 视觉风格提示词（子风格 hint + 画风 hint）：追加到 processedPrompt 尾部，统一画面基调；
   *  缺省/全空不追加（instant 页面与旧项目零影响） */
  styleHints?: Array<string | undefined>,
  /** 静默模式（2026-11-06）：抑制本函数的诊断日志。
   *  UI 侧「参考图数量预览」复用本函数取真实装配结果（避免复刻计数逻辑漂移），
   *  但预览不该刷 10 条装配日志——提交路径不传此参数，日志行为不变。 */
  silent = false,
  /** 图片链路复用选项（首帧/尾帧）：正文来源 + 关闭合规 asset:// / 关闭音色音频 */
  options?: UniversalReferenceOptions,
  /**
   * IR 输入开关（2026-11-23）：`includeFirstFrameInIr` = 「首帧进 IR」。
   *
   * 背景：H3 Context-IR 的「基础态契约」把衍生片段的首帧图（上一片段视频尾帧）排除在
   * IR 输入之外 —— IR 转写时**根本没见过这张图**，首帧语义靠 ComfyUI 适配器在 IR 返回后
   * 机械拼接「首帧严格参考 <Picture N>」补上（实测 IR 产物里「首帧」字样命中数为 0）。
   *
   * 打开本开关 → 衍生首帧图改为**并入参考图数组（置顶图1）**，提示词同步注入
   * 「首帧严格参考 [图1]」，IR 转写时即可看见首帧并据此写衔接描述。
   * 关闭（本开关缺省）→ 维持既有「后置拼接」契约，批量 IR 预热 / 批量生成视频不受影响。
   */
  irOptions?: { includeFirstFrameInIr?: boolean },
): UniversalReferenceData {
  // 静默模式(UI 预览复用本函数时):抑制诊断日志,提交路径行为不变
  const log = (...args: unknown[]) => { if (!silent) console.log(...args); };
  const warn = (...args: unknown[]) => { if (!silent) console.warn(...args); };
  // 统一把每个 shot.prompt 中的 `【角色:xxx】` / `【场景:xxx】` / `【道具:xxx】` 转换为结构化标签，
  // 确保 buildUniversalReferenceRequest 扫描时一定能识别参考图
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
  // 角色→本片使用形象照的年龄变体（如 70）。用于把面部参考图从主头像切换到对应年龄的头像变体，
  // 避免老年镜头被主头像（青年面部参考图）拉回年轻
  const charIdToAgeVariant = new Map<string, number>();
  // ── 设定图参考模式（2026-11-27）──────────────────────────────────────
  // 已按设定图绑定的角色（「头像+四格表情+三视图」新版式）：不单独提交头像，
  // 面部/表情/装束由前置提示词指向设定图的对应区域（subjectManifest sheet 渲染）。
  // 每角色参考图 2→1；未标记的图（旧图/上传图/素材库图）不受影响，仍走头像+形象照。
  const charIdToSheet = new Set<string>();
  // addCharImages 已处理完的角色（设定图角色没有 face 绑定，靠它防重复处理）
  const addCharDone = new Set<string>();
  const sceneIdToImageNum = new Map<string, number>();
  // ── 主体清单采集(2026-11-11)────────────────────────────────────────────
  // 参考图收集顺序与数组内容**保持不变**；这里只在既有扫描循环里顺带记录「谁被用到了」
  // 与「每张图的稳定身份」，供 buildSubjectManifest 组装主体清单。
  // 稳定键是主体级语义键(char:{id}:face / char:{id}:portrait / scene:{id}:img / prop:{id}:img)，
  // 不含资产实例 —— 形象照换了、图被删 key 都不变，渲染时按当前绑定解析出新的编号。
  const refBindings: RawRefBinding[] = [];
  // IR 主体清单(2026-11-11):片段分解产出时确定,随片段数据下发 —— 权威来源
  const irSubjects: EpisodeSubjectSpec[] = episode.subjects || [];
  const hasIrSubjects = irSubjects.length > 0;
  // IR 清单是**快照**:用户改分镜 / 校验修改之后清单会过期 ——
  // 过期主体的形象照仍会被提交,模型可能把它当成额外人物塞进画面
  // (《Seedance 2.5 指南》「角色对应错误」)。故按「当前分镜文本里这个主体还在不在」过滤。
  //
  // ⚠️ 判据必须是**精确标识**,不能按全名匹配:
  //    分镜正文里常写短名(主体名「东施-青年」,正文写「东施」),
  //    按全名匹配会把这个主体误杀 → 角色丢失头像/形象照参考 → 串脸/形象漂移
  //    (2026-11-11 实测:片段2 的「东施-青年」被误杀,面板只剩 1 个角色)。
  //    角色/场景按 id 精确判断(标记里带 character-id / scene-id);
  //    清单外临时角色(无 id)与道具按名字判断。
  // 文本集必须与后端 collectEpisodeSubjects 的 texts **完全对齐**
  // (分镜正文 + 分镜参考图提示词 + 首尾帧提示词 + 片段简介 + videoPrompt):
  // 角色的 character-id 可能只出现在首尾帧提示词里(如片段2 的「东施-青年」),
  // 少扫一处就会把这个主体误判成「已不在本片段」→ 角色丢失头像/形象照参考 → 串脸。
  const currentSubjectTexts = [
    episode.videoPrompt || '',
    episode.firstFramePrompt || '',
    episode.lastFramePrompt || '',
    episode.description || '',
    ...(episode.shots || []).flatMap((sh) => [sh.prompt || '', sh.referencePrompt || '']),
  ].join('\n');
  const subjectStillUsed = (spec: EpisodeSubjectSpec): boolean => {
    if (spec.kind === 'char' && spec.id) return currentSubjectTexts.includes(`character-id="${spec.id}"`);
    if (spec.kind === 'scene' && spec.id) return currentSubjectTexts.includes(`scene-id="${spec.id}"`);
    return !spec.name || currentSubjectTexts.includes(spec.name);
  };
  const irSubjectSpecs: EpisodeSubjectSpec[] = hasIrSubjects
    ? irSubjects.filter(subjectStillUsed)
    : [];
  const usedCharacterIds: string[] = [];
  /** 清单外的临时角色(LLM 自造,没有 character-id)—— 也要进主体清单 */
  const usedTempCharacterNames: string[] = [];
  const usedSceneIds: string[] = [];
  const usedPropIds: string[] = [];
  /**
   * 道具 URL → 道具(道具图与分镜附件图都走 !<ref> 通道,靠这个区分)
   *
   * **索引道具的全部图片**(不是只有第一张):一个道具可以有多张图(重新生成/多变体),
   * 分镜里引用的可能是第二张 —— 只索引 [0] 会把这类引用误判成「分镜附件」。
   */
  const propUrlToProp = new Map<string, { id: string; name: string }>();
  /**
   * 道具名 → 道具(**道具的稳定身份**)。
   *
   * 道具与分镜的绑定**不能只靠图片 URL**:道具图重新生成后 URL 就变了
   * (assetId 变 → 路径变),而分镜正文里存的是生成那一刻的旧 URL ⇒ 匹配不上 ⇒
   * 该 `!<ref>` 被降级成「分镜附件图」⇒ **道具主体从「主体清单」消失**
   * (线上验收项目实测:请柬/产检记录/手机/结婚证等道具的 shot URL ≠ 当前道具 URL)。
   * 名字才是道具的稳定身份 ⇒ URL 失配时按名字兜底。
   */
  const propNameToProp = new Map<string, { id: string; name: string }>();
  for (const prop of props || []) {
    const urls = [prop.resolvedImageUrls?.[0], ...(prop.imageUrls || [])].filter(
      (u): u is string => !!u,
    );
    if (!prop.id || !prop.name) continue;
    const entry = { id: prop.id, name: prop.name };
    for (const url of urls) {
      if (!propUrlToProp.has(url)) propUrlToProp.set(url, entry);
    }
    // 只登记「有可用图」的道具:没图的道具不该把分镜附件图抢过来
    if (urls.length > 0 && !propNameToProp.has(prop.name)) propNameToProp.set(prop.name, entry);
  }
  /** 登记一条参考媒体绑定(同一 key+编号 只登记一次) */
  const addRefBinding = (b: Omit<RawRefBinding, 'subjectKey'>) => {
    if (refBindings.some((x) => x.key === b.key && x.num === b.num)) return;
    refBindings.push({
      ...b,
      subjectKey: b.ownerId && b.ownerKind ? subjectKey(b.ownerKind, b.ownerId) : '',
    });
  };
  const markUsed = (list: string[], id: string) => {
    if (id && !list.includes(id)) list.push(id);
  };
  /** 记录一个场景的参考图绑定(场景图在多处收集,统一走这里避免漏记) */
  const recordSceneRef = (scene: Scene, finalUrl: string, imgNum: number) => {
    markUsed(usedSceneIds, scene.id);
    addRefBinding({
      key: `scene:${scene.id}:img`,
      displayUrl: scene.imageUrls?.[0] || '',
      submitUrl: finalUrl,
      kind: 'image',
      role: 'scene',
      ownerId: scene.id,
      ownerKind: 'scene',
      num: imgNum,
    });
  };
  const referenceAudios: string[] = [];
  const referenceAudioMap: Record<string, string> = {};
  // 衍生片段（视频延长）：上一片段视频固定为视频1，附件视频其后编号
  const referenceVideos: string[] = derivativePrevVideoUrl ? [derivativePrevVideoUrl] : [];
  // 判断当前模型是否需要资产合规检查（由厂商 helper 读取自有 model.json 标志判定）
  const currentModelConfig = videoModels.find((m) => m.id === episode.model);
  const complianceHelpers = getComplianceHelpers(currentModelConfig?.provider);
  const needsCompliance =
    !options?.disableCompliance &&
    (complianceHelpers?.isComplianceRequired(currentModelConfig) ?? false);

  // 视频/音频参考附件的模型能力判断（与下方 referenceModel 回退逻辑保持一致的目标模型选择）：
  // 不支持时 !<ref> 标签降级为纯名称文本，避免提示词出现「参照视频1[视频1]」但请求中无对应媒体
  const supportsReferenceImage = !!currentModelConfig?.supports?.reference_image;
  const refTargetModelConfig = supportsReferenceImage
    ? currentModelConfig
    : videoModels.find((m) => m.supports?.reference_image) ?? currentModelConfig;
  const supportsRefVideo = !!refTargetModelConfig?.supports?.reference_video;
  if (derivativePrevVideoUrl && !supportsRefVideo) {
    warn(`[buildUniversalReferenceRequest] 衍生片段需要视频延长能力，但模型 ${refTargetModelConfig?.id} 不支持 reference_video，接续将失效`);
  }
  const supportsRefAudio = !!(
    refTargetModelConfig?.supports?.reference_audio ||
    refTargetModelConfig?.supports?.reference_voice
  );

  // !<ref> 参考附件标签（分镜编辑弹窗上传的附件）：image 入参考图数组、video 入参考视频、
  // audio 入参考音频；标签替换为「名称[图片N]/[视频N]/[音频N]」占位文本（与角色/场景编号体系统一）。
  // 模型不支持视频/音频参考时对应附件不收集，标签降级为纯名称
  const REF_ASSET_TAG_RE = /!<ref\s+url="([^"]*)"\s+type="([^"]*)">([\s\S]*?)<\/ref>/g;
  const replaceRefAssetTags = (text: string): string =>
    text.replace(REF_ASSET_TAG_RE, (_m, url: string, type: string, name: string) => {
      const trimmed = name.trim();
      if (!url) return trimmed;
      if (type === 'image') {
        /**
         * 道具判定：**名字是稳定身份，URL 不是**。
         *
         * ① URL 命中道具清单(分镜引用的是该道具现有的某张图)—— 老口径;
         * ② URL 没命中(道具图重新生成过 / 分镜引用的是历史图)→ **按名字兜底**:
         *    名字逐字命中道具清单 ⇒ 仍判为该道具,并改用**道具当前的第一张图**提交
         *    (提交旧图 = 把过时的道具造型锁进画面)。
         *
         * 命中不了两条 ⇒ 是用户在分镜里上传的参考附件(图号引用留在正文)。
         */
        const urlProp = propUrlToProp.get(url);
        const nameProp = propUrlToProp.has(url) ? undefined : propNameToProp.get(trimmed);
        const rawProp = urlProp || nameProp;
        // 存量片段一律按道具处理;IR 路径下**只有清单内的道具**才是主体,
        // 清单外的道具按分镜附件处理(图号留在正文)—— 否则会提交一张清单没声明的图(孤儿图)
        const prop = !rawProp
          ? undefined
          : !hasIrSubjects
            ? rawProp
            : irSubjectSpecs.some(
                (sp) => sp.kind === 'prop' && (sp.id === rawProp.id || sp.name === rawProp.name),
              )
              ? rawProp
              : undefined;
        if (prop) {
          // 道具图:主体是「道具」→ 图号引用搬到前置提示词的道具行,正文只留道具名。
          // (道具图与分镜附件图都走 !<ref> 通道,靠 URL/名字是否命中道具清单区分)
          markUsed(usedPropIds, prop.id);
          // URL 失配(按名字兜底命中)⇒ 用道具当前的图,不用分镜里的旧图
          const propUrl = urlProp
            ? url
            : (props || []).find((p) => p.id === prop.id)?.resolvedImageUrls?.[0] ||
              (props || []).find((p) => p.id === prop.id)?.imageUrls?.[0] ||
              url;
          // 合规模型：道具图替换为厂商 asset://（无映射时 resolveReferenceUrl 原样返回）
          const refUrl = needsCompliance && complianceHelpers
            ? complianceHelpers.resolveReferenceUrl(propUrl, undefined, passThroughAssetIdMap)
            : propUrl;
          const num = addImageUrl(refUrl);
          if (!urlProp) {
            log(
              `[buildUniversalReferenceRequest] 道具按名字兜底命中(分镜里的图 URL 已失效,道具图重新生成过): ` +
                `道具=${prop.name} 分镜旧图=${url} 改用当前图=${propUrl}`,
            );
          }
          addRefBinding({
            key: `prop:${prop.id}:img`,
            displayUrl: propUrl,
            submitUrl: refUrl,
            kind: 'image',
            role: 'prop',
            ownerId: prop.id,
            ownerKind: 'prop',
            num,
          });
          return trimmed;
        }
        // 分镜附件图:不是主体(用户上传的参考附件),图号引用留在正文
        // 合规模型：附件图替换为厂商 asset://（无映射时 resolveReferenceUrl 原样返回）
        const refUrl = needsCompliance && complianceHelpers
          ? complianceHelpers.resolveReferenceUrl(url, undefined, passThroughAssetIdMap)
          : url;
        const num = addImageUrl(refUrl);
        addRefBinding({
          key: `attach:${url}:img`,
          displayUrl: url,
          submitUrl: refUrl,
          kind: 'image',
          role: 'attachment',
          num,
        });
        return `${trimmed}[图片${num}]`;
      }
      if (type === 'video') {
        if (!supportsRefVideo) {
          warn(`[buildUniversalReferenceRequest] 模型 ${refTargetModelConfig?.id} 不支持视频参考，已忽略视频附件: ${trimmed}`);
          return trimmed;
        }
        if (!referenceVideos.includes(url)) referenceVideos.push(url);
        return `${trimmed}[视频${referenceVideos.indexOf(url) + 1}]`;
      }
      if (type === 'audio') {
        if (!supportsRefAudio) {
          warn(`[buildUniversalReferenceRequest] 模型 ${refTargetModelConfig?.id} 不支持音频参考，已忽略音频附件: ${trimmed}`);
          return trimmed;
        }
        if (!referenceAudios.includes(url)) referenceAudios.push(url);
        referenceAudioMap[url] = url;
        const num = referenceAudios.indexOf(url) + 1;
        addRefBinding({
          key: `attach:${url}:audio`,
          displayUrl: url,
          submitUrl: url,
          kind: 'audio',
          role: 'attachment',
          num,
        });
        return `${trimmed}[音频${num}]`;
      }
      return trimmed;
    });


  const resolveCharImageUrl = (char: any, url: string): string => {
    if (!needsCompliance || !url || !complianceHelpers) return url;
    // 2026-11-27 合规口径升级：每角色只审 1 张形象照（取消头像送审），
    // 三类图中已有合规结果的都换 asset://——形象照/多视图是新送审主体必须替换
    //（否则白审），头像保留存量利用（历史已入库的照常替换）
    const found = [
      ...(char.fullBodyImages || []),
      ...(char.multiViewImages || []),
      ...(char.avatarImages || []),
    ].find((img: any) => img.imageUrl === url);
    // 从 image_asset.data 缓存读取厂商合规 assetId
    const imgData = found?.assetId ? projectSyncApi.getCachedImageData(found.assetId) : undefined;
    const compliance = imgData ? readAnyCompliance(imgData) : undefined;
    return complianceHelpers.resolveReferenceUrl(url, compliance?.assetId, passThroughAssetIdMap);
  };

  // 场景图：合规 dialog 会入库场景图（VideoComplianceDialog「场景图同样需要入库」），
  // 优先用 image_asset.data 缓存的合规 assetId 换 asset:// 提交；
  // 未入库（旧数据/绕过 dialog）回退原始 URL——避免把可能已不可访问的旧域名 URL
  // 直传火山导致整单拉取失败
  const resolveSceneImageUrl = (scene: Scene, url: string): string => {
    if (!needsCompliance || !url || !complianceHelpers) return url;
    const idx = scene.imageUrls ? scene.imageUrls.indexOf(url) : -1;
    const aid = idx >= 0 ? scene.imageAssetIds?.[idx] : undefined;
    const imgData = aid ? projectSyncApi.getCachedImageData(aid) : undefined;
    const compliance = imgData ? readAnyCompliance(imgData) : undefined;
    return complianceHelpers.resolveReferenceUrl(url, compliance?.assetId, passThroughAssetIdMap);
  };

  // 从形象照名称提取年龄变体标记（如「张远-70岁病中照」→ 70）
  const extractAgeVariant = (name?: string): number | undefined => {
    const m = name?.match(/(\d+)\s*岁/);
    return m ? parseInt(m[1], 10) : undefined;
  };

  // ── 用户手动指定的形象照覆盖(2026-11-13)────────────────────────────────
  // episode.portraitOverrides:characterId → { name, episodeNumber }。
  // 用户在「主体清单 → 角色 → 形象照 → 修改」里选的照,**优先于**:
  //   ① IR 主体清单里的 portraitName
  //   ② 分镜提示词里的 @<portrait portrait-index="N"> 标记
  //   ③「本集第一张形象照」默认值
  // 三条优先级在下面三个落点统一生效(addCharImages 默认值 / IR 清单预绑定 / 提示词标记扫描)。
  //
  // 解析口径统一走 utils/portraitOverride.ts(纯函数,首尾帧通道共用同一份)——
  // 这里不另写一套查找逻辑,避免两条通道解析出不同的图。
  const portraitOverrides: PortraitOverrides =
    episode.portraitOverrides && typeof episode.portraitOverrides === 'object'
      ? (episode.portraitOverrides as PortraitOverrides)
      : {};
  /**
   * 取某角色的形象照覆盖(名字+分集 → 槽位)。
   * - 走**未过滤的原始角色**:分集过滤会把其它分集的形象照 URL 清空,
   *   但用户是 deliberate 选的 ⇒ 与「显式 @<portrait> 引用可跨集」同款语义;
   * - 未来分集的形象照一律不选(本集提交端用不了);
   * - 名字对不上 / 照被删 / 没有可用图 → 返回 null,调用方回退系统自动选择。
   */
  const findPortraitOverride = (charId: string) =>
    resolvePortraitOverride(
      charId,
      portraitOverrides,
      unfilteredCharacters || characters,
      currentEpisodeNumber,
    );

  /**
   * 按展示 URL 反查角色图片条目并判定是否为「头像+四格表情+三视图」设定图。
   * 走**未过滤的原始角色**（分集过滤会清空其它分集形象照的 URL，但覆盖/显式引用是 deliberate 的）。
   */
  const sheetFlagForUrl = (charId: string, displayUrl: string): boolean => {
    if (!displayUrl) return false;
    const raw = (unfilteredCharacters || characters).find((c) => c.id === charId);
    if (!raw) return false;
    const img = [...(raw.fullBodyImages || []), ...(raw.multiViewImages || [])].find(
      (i: any) => i && i.imageUrl === displayUrl,
    );
    return isCharacterSheet(img);
  };

  /**
   * 默认装束候选（无显式形象照标记时）是否为设定图 —— 与 addCharImages 下方
   * 「装束参照（形象照优先，多视图兜底）」块同源的三段选择：覆盖 → 本集第一张形象照 → 多视图托底。
   * 仅用于决定「是否跳过头像收集」，不改变收集顺序与绑定行为。
   */
  const defaultCostumeIsSheet = (charId: string, char: Character): boolean => {
    const override = findPortraitOverride(charId);
    if (override) return sheetFlagForUrl(charId, override.imageUrl);
    const portraits = (char.fullBodyImages || []).filter((img) => !!img.imageUrl);
    if (portraits[0]?.imageUrl) return sheetFlagForUrl(charId, portraits[0].imageUrl);
    const mvImages = char.multiViewImages || [];
    const costumeMv =
      mvImages.find((i: any) => !!i?.imageUrl && (i.viewType === 'right' || i.viewType === 'back')) ||
      mvImages.find((i: any) => !!i?.imageUrl && !i?.viewType);
    return costumeMv?.imageUrl ? sheetFlagForUrl(charId, costumeMv.imageUrl) : false;
  };

  const addCharImages = (charId: string) => {
    if (charIdToFaceImageNum.has(charId) || addCharDone.has(charId)) return;
    const char = characters.find((c) => c.id === charId);
    if (!char) return;
    // 年龄匹配：本片若使用年龄变体形象照（名称含"N岁"），面部参考图必须切换到
    // 同年龄的头像变体（avatarImages 中 ageVariant 匹配的项）；否则用主头像（avatarImages[0]）。
    // 不变体会导致老年镜头的面部被主头像的青年参考图拉回年轻。
    // charIdToAgeVariant 在形象照被选中的位置（@<portrait> 标签解析 / 默认首张形象照）填充
    const allAvatars = char.avatarImages || [];
    let faceImage = allAvatars[0]?.imageUrl || '';
    const ageVariant = charIdToAgeVariant.get(charId);
    if (ageVariant !== undefined) {
      const variantAvatar = allAvatars.find((a) => a.ageVariant === ageVariant && a.imageUrl);
      if (variantAvatar?.imageUrl) faceImage = variantAvatar.imageUrl;
    }
    // ── 设定图参考模式（2026-11-27）：装束参照是新版式设定图 ⇒ 不再单独提交头像，
    // 面部/表情/装束由前置提示词指向设定图的对应区域（subjectManifest sheet 渲染）。
    // 开关关闭或图未标记 ⇒ explicitSheet/defaultCostumeSheet 均为 false ⇒ 与改造前逐字节一致。
    const explicitSheet = charIdToSheet.has(charId);
    const defaultCostumeSheet =
      !explicitSheet && !charIdToPortraitCostumeUrl.has(charId) && defaultCostumeIsSheet(charId, char);
    if (!explicitSheet && !defaultCostumeSheet) {
      const faceImageUrl = resolveCharImageUrl(char, faceImage);
      if (faceImageUrl) {
        const imgNum = addImageUrl(faceImageUrl);
        charIdToFaceImageNum.set(charId, imgNum);
        addRefBinding({
          key: `char:${charId}:face`,
          displayUrl: faceImage,
          submitUrl: faceImageUrl,
          kind: 'image',
          role: 'face',
          ownerId: charId,
          ownerKind: 'char',
          num: imgNum,
        });
      }
    } else {
      log(
        `[buildUniversalReferenceRequest] 设定图参考: ${char.name} 不单独提交头像` +
          `（面部=设定图左侧大头像，表情=左侧四宫格，穿着=右侧三视图）`,
      );
    }

    // 装束参照（形象照优先，多视图兜底）——与 prompt 是否标注 @<portrait> 无关，
    // 每个片段的出场角色都必须带装束参照，否则只有首片段有形象照、后续片段服装漂移：
    // 1. prompt 显式 @<portrait> 标记的形象照已在前面优先收集（charIdToPortraitCostumeUrl 已有值），不重复
    // 2. 有形象照但未显式标记：默认提交当前分集第一张形象照作为装束参照
    //    （2026-11-13：用户在主体清单里手动指定的形象照覆盖优先于「第一张」）
    // 3. 完全没有形象照：回退多视图（right/back 视图）作为基础装束参照
    const portraits = (char.fullBodyImages || []).filter((img) => !!img.imageUrl);
    const hasExplicitPortrait = charIdToPortraitCostumeUrl.has(charId);
    // 用户手动指定的形象照（episode.portraitOverrides）优先于「本集第一张」默认值
    const override = findPortraitOverride(charId);
    const pickedPortrait: { imageUrl: string; name?: string } | null = override
      ? { imageUrl: override.imageUrl, name: override.name }
      : portraits[0]
        ? { imageUrl: portraits[0].imageUrl!, name: portraits[0].name }
        : null;
    if (pickedPortrait && !hasExplicitPortrait) {
      // 设定图判定（与上方 defaultCostumeIsSheet 同一候选：覆盖 → 本集第一张形象照）
      const isSheet = sheetFlagForUrl(charId, pickedPortrait.imageUrl);
      if (isSheet) charIdToSheet.add(charId);
      const defaultPortraitUrl = resolveCharImageUrl(char, pickedPortrait.imageUrl);
      const imgNum = addImageUrl(defaultPortraitUrl);
      charIdToPortraitCostumeUrl.set(charId, defaultPortraitUrl);
      charIdToPortraitImageNum.set(charId, imgNum);
      addRefBinding({
        key: `char:${charId}:portrait`,
        displayUrl: pickedPortrait.imageUrl,
        submitUrl: defaultPortraitUrl,
        kind: 'image',
        role: 'portrait',
        ownerId: charId,
        ownerKind: 'char',
        num: imgNum,
        // 设定图：一图承载面部/表情/装束（前置提示词按区域指引渲染）
        ...(isSheet ? { sheet: true } : {}),
      });
      if (override) {
        log(`[buildUniversalReferenceRequest] 形象照覆盖生效 character=${charId} 形象照=${override.name}`);
      }
      // 默认形象照同样可能是年龄变体（名称含"N岁"），记录供头像匹配
      const ageVariant = extractAgeVariant(pickedPortrait.name);
      if (ageVariant !== undefined) charIdToAgeVariant.set(charId, ageVariant);
    } else if (!pickedPortrait && !hasExplicitPortrait) {
      // 多视图托底作装束参照。优先 right/back 单视图;无 viewType 的复合三视图 sheet
      // (正/侧/背整图,DB 记录形态:{"name":"人物多视图", assetId} 无 viewType 字段)同样是
      // 合法装束参照——旧判断只认 right/back,复合 sheet 永远落空,多视图托底角色
      // (如仅有 multiViewImages 的角色)装束参照静默缺失(2026-10-30 黑石赌场荷官实测)
      const mvImages = char.multiViewImages || [];
      const costumeMv =
        mvImages.find((i: any) => !!i?.imageUrl && (i.viewType === 'right' || i.viewType === 'back')) ||
        mvImages.find((i: any) => !!i?.imageUrl && !i?.viewType);
      if (costumeMv?.imageUrl) {
        const isSheet = sheetFlagForUrl(charId, costumeMv.imageUrl);
        if (isSheet) charIdToSheet.add(charId);
        const costumeImageUrl = resolveCharImageUrl(char, costumeMv.imageUrl);
        const imgNum = addImageUrl(costumeImageUrl);
        charIdToCostumeImageNum.set(charId, imgNum);
        addRefBinding({
          key: `char:${charId}:costume`,
          displayUrl: costumeMv.imageUrl,
          submitUrl: costumeImageUrl,
          kind: 'image',
          role: 'costume',
          ownerId: charId,
          ownerKind: 'char',
          num: imgNum,
          ...(isSheet ? { sheet: true } : {}),
        });
      }
    }
    // 角色音色音频：优先取角色音频引用中的 vocal 音频（含用户上传/音色库点选的自定义音色）；
    // characterAudios 无数据时回退到 TTS 预览音频（/api/creator/tts/preview 为公开端点，
    // 返回该音色的缓存 MP3，厂商可直接抓取作为 reference_audio / reference_voice 提交）。
    // 模型不支持音频参考时不收集（避免提示词引用不存在的 [音频N]）
    const vocalAudio = char.characterAudios?.find((a: any) => a.audioType === 'vocal');
    if ((char.ttsSpeakerId || vocalAudio?.cosUrl) && supportsRefAudio && !options?.disableVoiceRefs) {
      const audioUrl =
        vocalAudio?.cosUrl ||
        buildUrl(`/api/creator/tts/preview/${encodeURIComponent(char.ttsSpeakerId!)}`);
      if (audioUrl) {
        if (!referenceAudios.includes(audioUrl)) { referenceAudios.push(audioUrl); }
        const audioNum = referenceAudios.indexOf(audioUrl) + 1;
        charIdToAudioNum.set(charId, audioNum);
        referenceAudioMap[audioUrl] = audioUrl;
        addRefBinding({
          key: `char:${charId}:voice`,
          displayUrl: audioUrl,
          submitUrl: audioUrl,
          kind: 'audio',
          role: 'voice',
          ownerId: charId,
          ownerKind: 'char',
          num: audioNum,
        });
      }
    }
    // 设定图角色没有 face 绑定 ⇒ 靠此标记防重复处理（与 charIdToFaceImageNum 早退同语义）
    addCharDone.add(charId);
  };

  // 首帧参考图收集（成为图1，排在所有参考图最前）：
  // 1.（已移除）衍生场景标签不再收集尾帧图——视频延长任务的视频1（上一片段视频）末帧
  //    即本片段首帧，尾帧截图再作图1 属重复引导。衍生关系由 episode.isDerivative 标记。
  // 2. 普通分镜的 shot.referenceImageUrl（useReferenceAsFirstFrame）：收集并记录 shotFirstFrameMap（formatter 加「文字首帧为图片N」）。
  const shotFirstFrameMap = new Map<number, number>();
  // 衍生片段「首帧参考」方式（isDerivative 且 derivativeRefMode='first_frame'）：不提交上一视频
  // （视频延长），改将已截取的上一视频尾帧（episode.firstFrameImageUrl，prepareDerivativeFirstFrame
  // 生成前置准备）作图1 静态软锚点。
  // H3 Context-IR 模型(supports.context_ir)走后置拼接新契约:尾帧不进 referenceImageUrls、
  // 提示词不注入引导语(IR 只吃片段基础态,IR 缓存签名不含运行时尾帧 → 批量预热有效);
  // 由 ComfyUI 适配器在 IR 返回后追加为参考数组最后一张并按分镜注入「首帧严格参考 <Picture N>」。
  // 其他厂商(volcengine/aliyun)维持旧契约:尾帧置顶图1 + 复用 shotFirstFrameMap 注入引导语。
  // 2026-11-23「首帧进 IR」开关打开时,H3 也走旧契约的「置顶图1」路线:
  //   尾帧进 referenceImageUrls → 进 IR 输入(IR 转写时看得见首帧)+ 同时进视频提交参考图数组
  //   (IR 输入图集必须与视频提交参考图数组一致,否则 IR 产物的 <Picture N> 引用会悬空)。
  // 需在普通分镜首帧收集之前执行，保证旧契约下尾帧图始终为图1。
  // 注意：必须 shots.length > 0 才收集——无分镜走 fallback 提示词路径，不消费 shotFirstFrameMap，
  // 收集了会产生「请求带图1但提示词无[图1]引用」的孤儿参考图（Seedance 可能拒收）
  const isDerivativeFirstFrameMode =
    episode.isDerivative && (episode.derivativeRefMode ?? 'first_frame') === 'first_frame';
  // 「首帧进 IR」开关(IR 详情弹窗 checkbox,默认关):仅影响本片段的手动/单片段 IR 与视频提交,
  // 批量 IR 预热与批量生成视频一律走基础态(不传本开关)
  const includeFirstFrameInIr = !!irOptions?.includeFirstFrameInIr;
  // 门控与提交模型严格同源:复用 L720 的目标模型解析(currentModelConfig 不支持 reference_image
  // 时回退到首个 reference_image 模型),与最终 referenceModel 一致
  const useDerivativeDeferredSplice =
    !!refTargetModelConfig?.supports?.context_ir && !includeFirstFrameInIr;
  const derivativeFirstFrames: Array<{ shotIndex: number; imageUrl: string }> = [];
  if (isDerivativeFirstFrameMode && shots.length > 0 && episode.firstFrameImageUrl) {
    let tailFrameUrl = episode.firstFrameImageUrl;
    if (needsCompliance && complianceHelpers && episode.firstFrameImageAssetId) {
      const imgData = projectSyncApi.getCachedImageData(episode.firstFrameImageAssetId);
      const compliance = imgData ? readAnyCompliance(imgData) : undefined;
      tailFrameUrl = complianceHelpers.resolveReferenceUrl(tailFrameUrl, compliance?.assetId, passThroughAssetIdMap);
    }
    if (useDerivativeDeferredSplice) {
      derivativeFirstFrames.push({ shotIndex: 0, imageUrl: tailFrameUrl });
      log(`[buildUniversalReferenceRequest] 衍生首帧参考(H3后置拼接): 尾帧不进IR输入, 交给adapter拼接: ${tailFrameUrl}`);
    } else {
      const imgNum = addImageUrl(tailFrameUrl);
      shotFirstFrameMap.set(0, imgNum);
      log(
        `[buildUniversalReferenceRequest] 衍生首帧参考: 上一视频尾帧作图${imgNum}（图1 首帧软锚点）` +
          `${includeFirstFrameInIr ? '；「首帧进IR」已开:该图并入IR输入,IR转写可见首帧' : ''}`,
      );
    }
  }
  // 视频延长任务（衍生片段）：derivativePrevVideoUrl 为上一片段视频（公网 URL，官方延长示例同款；
  // asset:// 仅真人人像素材强制，AIGC 视频资产用作 reference_video 会被火山判 500），
  // 作为 reference_video（视频1）提交，与参考图/音频组合（Seedance 官方支持组合参考）。
  // 场景/人物/音色连续性由 reference_video + 参考图/音频共同锚定
  // 诊断：首帧参考图收集字段状态（排查尾帧图未传入请求体的问题）
  log('[buildUniversalReferenceRequest] 首帧参考图诊断:', {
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
      // 普通分镜（shot.referenceImageUrl 勾选"作为分镜首帧图"）：收集并记录 shotFirstFrameMap。
      // 衍生场景尾帧图已不在此收集（视频1 末帧即首帧，见上方注释 1）
      if (shot.useReferenceAsFirstFrame && shot.referenceImageUrl) {
        // 衍生「首帧参考」方式(旧契约):分镜1首帧以衍生尾帧为准（已作图1），跳过其自有首帧参照，
        // 否则 shotFirstFrameMap.set(0, ...) 会覆盖尾帧条目，尾帧沦为提示词未引用的孤儿图1。
        // H3 后置拼接新契约下 shotFirstFrameMap 无衍生条目,不跳过(shot[0] 自有首帧属基础态,照常收集);
        // 「首帧进 IR」打开时 H3 回到旧契约路线(尾帧置顶图1) → 同样跳过 shot[0] 自有首帧参照:
        //   分镜1 的首帧位只能有一个锚点(承接尾帧),两个「首帧」互相打架会让 IR 写出自相矛盾的提示词。
        if (idx === 0 && isDerivativeFirstFrameMode && !useDerivativeDeferredSplice) {
          log(`[buildUniversalReferenceRequest] 衍生首帧参考模式: 跳过 shot[0] 自有首帧参照（尾帧已作图1）: ${shot.referenceImageUrl}`);
          return;
        }
        let refUrl = shot.referenceImageUrl;
        if (needsCompliance && complianceHelpers) {
          const aid = shot.referenceImageAssetId;
          const imgData = aid ? projectSyncApi.getCachedImageData(aid) : undefined;
          const compliance = imgData ? readAnyCompliance(imgData) : undefined;
          refUrl = complianceHelpers.resolveReferenceUrl(shot.referenceImageUrl, compliance?.assetId, passThroughAssetIdMap);
        }
        const imgNum = addImageUrl(refUrl);
        shotFirstFrameMap.set(idx, imgNum);
        log(`[buildUniversalReferenceRequest] 普通分镜首帧参考图 shot[${idx}] -> 图${imgNum}: ${refUrl}`);
      }
    });

    // !<ref> 参考附件收集（在首帧收集之后，保证首帧图始终为图1）
    shots.forEach((shot) => {
      shot.prompt = replaceRefAssetTags(shot.prompt);
    });

    if (hasIrSubjects) {
      // ── 主体图片按 IR 主体清单收集(权威)────────────────────────────
      // 清单外的角色/场景一律不收集 → 不会出现「图提交了、清单里没有」的孤儿图
      // (H3 IR 对产物里零引用 ≥2 张的稿子判劣稿拒收并重试,每次 ¥5-7)
      // ── IR 主体清单优先:角色形象照按清单解析 ────────────────────────────
      // IR 按剧情状态选定了形象照(清单里的 portraitName),这里直接按名字解析并预绑定;
      // 下面的文本扫描分支检测到已有绑定会自行跳过 → 编号只分配一次,不会双份。
      // 意义:分镜提示词里**不必再携带**「(年龄,形象照名)」括注(编辑器可以只显示主体名),
      //       装束参考依然指向 IR 选的那张形象照。
      for (const spec of irSubjects) {
        if (spec.kind !== 'char') continue;
        // 基名兜底:IR 可能给清单里没有年龄阶段的角色擅自加「-青年」等后缀,
        // 精确匹配失败 → 该角色的头像/形象照绑定丢失 → 参考图不提交
        const char =
          characters.find((c) => c.id === spec.id) ||
          characters.find((c) => c.name === spec.name) ||
          characters.find((c) => stripAgeStageSuffix(c.name) === stripAgeStageSuffix(spec.name));
        if (!char) continue;
        // 2026-11-13:用户手动指定的形象照覆盖优先于 IR 清单里的 portraitName
        const override = findPortraitOverride(char.id);
        if (!override && !spec.portraitName) continue;
        const portraits = (char.fullBodyImages || []).filter((p: any) => !!p.imageUrl);
        let url: string | undefined = '';
        let portraitName: string = override?.name || spec.portraitName || '';
        if (override) {
          url = override.imageUrl;
        } else {
          const idx = portraits.findIndex((p: any) => p.name === spec.portraitName);
          if (idx >= 0) {
            url = portraits[idx].imageUrl;
            portraitName = portraits[idx].name || spec.portraitName || '';
          } else {
            // 多视图托底:IR 令牌里的照名固定写「多视图」三个字
            const mv = (char.multiViewImages || []).find((m: any) => !!m.imageUrl);
            if (mv && (spec.portraitName === '多视图' || portraits.length === 0)) {
              url = mv.imageUrl;
            }
          }
        }
        if (!url) continue;
        // 设定图判定（IR 清单指定的形象照/多视图托底，或用户覆盖）——设定图角色不再提交头像
        const isSheet = sheetFlagForUrl(char.id, url!);
        if (isSheet) charIdToSheet.add(char.id);
        const finalUrl = resolveCharImageUrl(char, url);
        const num = addImageUrl(finalUrl);
        charIdToPortraitCostumeUrl.set(char.id, finalUrl);
        charIdToPortraitImageNum.set(char.id, num);
        addRefBinding({
          key: `char:${char.id}:portrait`,
          displayUrl: url!,
          submitUrl: finalUrl,
          kind: 'image',
          role: 'portrait',
          ownerId: char.id,
          ownerKind: 'char',
          num,
          // 设定图：一图承载面部/表情/装束（前置提示词按区域指引渲染）
          ...(isSheet ? { sheet: true } : {}),
        });
        // 年龄变体:形象照名里的「N岁」→ 面部参考图切到同年龄头像变体
        const ageVariant = extractAgeVariant(portraitName);
        if (ageVariant !== undefined) charIdToAgeVariant.set(char.id, ageVariant);
      }

      // 角色面部图 + 音色(形象照已在上面预绑定 → addCharImages 不会重复分配)
      for (const spec of irSubjectSpecs.filter((s) => s.kind === 'char')) {
        const char =
          characters.find((c) => c.id === spec.id) ||
          characters.find((c) => c.name === spec.name) ||
          characters.find((c) => stripAgeStageSuffix(c.name) === stripAgeStageSuffix(spec.name));
        if (char) addCharImages(char.id);
      }
      // 场景图
      for (const spec of irSubjectSpecs.filter((s) => s.kind === 'scene')) {
        const scene = scenes.find((s) => s.id === spec.id) || scenes.find((s) => s.name === spec.name);
        if (!scene || scene.isDerived || !scene.imageUrls?.[0]) continue;
        if (sceneIdToImageNum.has(scene.id)) continue;
        const finalUrl = resolveSceneImageUrl(scene, scene.imageUrls[0]);
        const imgNum = addImageUrl(finalUrl);
        sceneIdToImageNum.set(scene.id, imgNum);
        recordSceneRef(scene, finalUrl, imgNum);
      }
    } else {
      // 存量兜底:没有 IR 主体清单的片段,按分镜文本反解主体(旧口径)
      shots.forEach((shot) => {
        for (const m of shot.prompt.matchAll(/@<portrait\s+[^>]*?character-id="([^"]+)"[^>]*?portrait-index="(\d+)"([^>]*)>([^<]*)/g)) {
          const charId = m[1];
          if (charIdToPortraitCostumeUrl.has(charId)) continue;
          // 2026-11-13:用户手动指定的形象照覆盖优先于提示词里的 @<portrait portrait-index>
          // （用户是 deliberate 选的;覆盖命中时多视图托底标记也不再生效 —— 覆盖一定指向真实形象照）
          const override = findPortraitOverride(charId);
          const tagPortraitName = (m[4] || '').trim();
          // multi-view="1"：多视图托底标注，portrait-index 指向 multiViewImages 而非 fullBodyImages
          const isMultiViewTag = !override && /multi-view="1"/.test(m[3] || '');
          const char = characters.find((c) => c.id === charId);
          // 关键修复（2026-11-19）：portrait-index 是**数组下标**，形象照槽位增删后会漂移
          // （实测历史数据 34% 的已存提示词已指向错位槽位）。名字才是稳定身份
          // （见 utils/portraitOverride.ts 的同名多槽说明）⇒ 优先按 (名字 + 分集) 定位，
          // 定位不到才回退到标签里的下标。
          const nameIdx = isMultiViewTag
            ? -1
            : resolvePortraitIndexByName(char?.fullBodyImages, tagPortraitName, currentEpisodeNumber);
          const portraitIdx = nameIdx >= 0 ? nameIdx : parseInt(m[2], 10);
          let portraitUrl = override
            ? override.imageUrl
            : isMultiViewTag
              ? (char?.multiViewImages?.[portraitIdx] || char?.multiViewImages?.[0])?.imageUrl || ''
              : char?.fullBodyImages?.[portraitIdx]?.imageUrl || '';
          // 覆盖命中时用**原始角色**做合规解析(形象照可能被分集过滤清空过 URL,
          // 原始角色里才是真实值);未命中时沿用原有逻辑
          let resolvedChar = override
            ? (unfilteredCharacters || characters).find((c) => c.id === charId) || char
            : char;
          // 显式引用的形象照被分集过滤清空时，从原始角色列表兜底解析
          if (!portraitUrl && unfilteredCharacters) {
            const rawChar = unfilteredCharacters.find((c) => c.id === charId);
            portraitUrl = isMultiViewTag
              ? (rawChar?.multiViewImages?.[portraitIdx] || rawChar?.multiViewImages?.[0])?.imageUrl || ''
              : rawChar?.fullBodyImages?.[portraitIdx]?.imageUrl || '';
            if (portraitUrl) resolvedChar = rawChar;
          }
          // 标签声称形象照但形象照无图、名字又是多视图托底时，同样回退多视图
          if (!portraitUrl && !isMultiViewTag) {
            const mv = char?.multiViewImages?.[portraitIdx] || char?.multiViewImages?.[0];
            if (mv?.imageUrl) portraitUrl = mv.imageUrl;
          }
          if (portraitUrl) {
            // 设定图判定（@<portrait> 标签/多视图托底解析出的那张）——设定图角色不再提交头像
            const isSheet = sheetFlagForUrl(charId, portraitUrl);
            if (isSheet) charIdToSheet.add(charId);
            const finalPortraitUrl = resolveCharImageUrl(resolvedChar, portraitUrl);
            charIdToPortraitCostumeUrl.set(charId, finalPortraitUrl);
            const imgNum = addImageUrl(finalPortraitUrl);
            charIdToPortraitImageNum.set(charId, imgNum);
            // 角色出现在这里 → 计入主体清单(否则只有形象照、没有角色标记时该角色的装束图会成孤儿)
            markUsed(usedCharacterIds, charId);
            addRefBinding({
              key: `char:${charId}:portrait`,
              displayUrl: portraitUrl,
              submitUrl: finalPortraitUrl,
              kind: 'image',
              role: 'portrait',
              ownerId: charId,
              ownerKind: 'char',
              num: imgNum,
              // 设定图：一图承载面部/表情/装束（前置提示词按区域指引渲染）
              ...(isSheet ? { sheet: true } : {}),
            });
            if (override) {
              log(`[buildUniversalReferenceRequest] 形象照覆盖生效 character=${charId} 形象照=${override.name}(覆盖提示词里的 portrait-index=${portraitIdx})`);
            }
            // 记录本片使用的形象照年龄变体（供 addCharImages 切换同年龄头像参考）；
            // 多视图托底无年龄语义，跳过
            if (!isMultiViewTag) {
              const portraitName = override?.name
                || char?.fullBodyImages?.[portraitIdx]?.name
                || unfilteredCharacters?.find((c) => c.id === charId)?.fullBodyImages?.[portraitIdx]?.name;
              const ageVariant = extractAgeVariant(portraitName);
              if (ageVariant !== undefined) charIdToAgeVariant.set(charId, ageVariant);
            }
          }
        }
      });
      shots.forEach((shot) => {
        for (const match of shot.prompt.matchAll(/@<role\s+character-id="([^"]+)">/g)) {
          markUsed(usedCharacterIds, match[1]);
          addCharImages(match[1]);
        }
        for (const match of shot.prompt.matchAll(/@<role>([^<]*?)<img[^>]*><\/role>/g)) {
          const name = match[1].trim(); if (!name) continue;
          const char = characters.find((c) => c.name === name);
          if (char) { markUsed(usedCharacterIds, char.id); addCharImages(char.id); }
          else markUsed(usedTempCharacterNames, name);   // 清单外临时角色:无 id,按名字进清单
        }
        for (const match of shot.prompt.matchAll(/@<role>([^<]*?)<\/role>/g)) {
          const name = match[1].trim(); if (!name) continue;
          const char = characters.find((c) => c.name === name);
          if (char) { markUsed(usedCharacterIds, char.id); addCharImages(char.id); }
          else markUsed(usedTempCharacterNames, name);   // 清单外临时角色:无 id,按名字进清单
        }
        const sortedChars = [...characters].sort((a, b) => b.name.length - a.name.length);
        for (const char of sortedChars) {
          if (charIdToFaceImageNum.has(char.id) || charIdToCostumeImageNum.has(char.id)) continue;
          const escapedName = char.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          if (new RegExp(`@${escapedName}(?![^<]*>)`, 'g').test(shot.prompt)) {
            markUsed(usedCharacterIds, char.id);
            addCharImages(char.id);
          }
        }
        for (const match of shot.prompt.matchAll(/#<scene\s+scene-id="([^"]+)">/g)) {
          const sId = match[1]; if (sceneIdToImageNum.has(sId)) continue;
          const scene = scenes.find((s) => s.id === sId);
          // 衍生场景图不作为参考图（衍生片段参考图来自 shot.referenceImageUrl），避免同名衍生场景重复提交
          if (scene && !scene.isDerived && scene.imageUrls?.[0]) {
            const finalUrl = resolveSceneImageUrl(scene, scene.imageUrls[0]);
            const imgNum = addImageUrl(finalUrl);
            sceneIdToImageNum.set(sId, imgNum);
            recordSceneRef(scene, finalUrl, imgNum);
          }
        }
        for (const match of shot.prompt.matchAll(/#<scene>([^<]*?)<img[^>]*><\/scene>/g)) {
          const name = match[1].trim(); if (!name) continue;
          const scene = scenes.find((s) => s.name === name && !s.isDerived);
          if (scene && !sceneIdToImageNum.has(scene.id) && scene.imageUrls?.[0]) {
            const finalUrl = resolveSceneImageUrl(scene, scene.imageUrls[0]);
            const imgNum = addImageUrl(finalUrl);
            sceneIdToImageNum.set(scene.id, imgNum);
            recordSceneRef(scene, finalUrl, imgNum);
          }
        }
        for (const match of shot.prompt.matchAll(/[@#]<scene>([^<]*?)<\/scene>/g)) {
          const name = match[1].trim(); if (!name) continue;
          const scene = scenes.find((s) => s.name === name && !s.isDerived);
          if (scene && !sceneIdToImageNum.has(scene.id) && scene.imageUrls?.[0]) {
            const finalUrl = resolveSceneImageUrl(scene, scene.imageUrls[0]);
            const imgNum = addImageUrl(finalUrl);
            sceneIdToImageNum.set(scene.id, imgNum);
            recordSceneRef(scene, finalUrl, imgNum);
          }
        }
        const sortedScenes = [...scenes].filter((s) => !s.isDerived).sort((a, b) => b.name.length - a.name.length);
        for (const scene of sortedScenes) {
          if (sceneIdToImageNum.has(scene.id)) continue;
          const escapedName = scene.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          if (new RegExp(`[@#]${escapedName}(?![^<]*>)`, 'g').test(shot.prompt) && scene.imageUrls?.[0]) {
            const finalUrl = resolveSceneImageUrl(scene, scene.imageUrls[0]);
            const imgNum = addImageUrl(finalUrl);
            sceneIdToImageNum.set(scene.id, imgNum);
            recordSceneRef(scene, finalUrl, imgNum);
          }
        }
      });
    }
  }

  // 兜底：shots 为空或 shots prompt 中未命中场景时，从 episode 的各文本字段再次扫描场景图
  // 确保合并后的 videoPrompt 中提到的场景也能作为参考图提交
  //
  // ⚠ 2026-11-07 扩展（修「参考场景图没了」）：此前这里**只扫 videoPrompt**，
  // 而实测存在整集都没写【场景:】标记的片段（片段3/4/5/6）：场景名只出现在
  // firstFramePrompt / lastFramePrompt 里 → 兜底扫不到 → 该片段提交视频时
  // **一张场景参考图都没有**（画面与场景图彻底脱节）。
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

  if (!hasIrSubjects && episodeLevelTexts.length > 0) {
    // ⚠ IR 路径(有 episode.subjects)下**不走**本兜底扫描:场景由主体清单驱动,
    //   兜底扫描会收集清单外的场景图 → 提交了却没被清单声明的孤儿图。
    // ① 标记形态（含 scene-id）：【场景:#<scene scene-id="...">】→ 按 id 取图
    for (const text of episodeLevelTexts) {
      for (const match of text.matchAll(/#<scene\s+scene-id="([^"]+)">/g)) {
        const sId = match[1]; if (sceneIdToImageNum.has(sId)) continue;
        const scene = scenes.find((s) => s.id === sId);
        // 衍生场景图不作为参考图（同上分镜场景收集）
        if (scene && !scene.isDerived && scene.imageUrls?.[0]) { const finalUrl = resolveSceneImageUrl(scene, scene.imageUrls[0]); const imgNum = addImageUrl(finalUrl); sceneIdToImageNum.set(sId, imgNum); recordSceneRef(scene, finalUrl, imgNum); }
      }
    }
    // ② 标记形态（无 id 的 <scene>名称</scene>）→ 按名取图
    for (const text of episodeLevelTexts) {
      for (const match of text.matchAll(/[@#]<scene>([^<]*?)<\/scene>/g)) {
        const name = match[1].trim(); if (!name) continue;
        const scene = scenes.find((s) => s.name === name && !s.isDerived);
        if (scene && !sceneIdToImageNum.has(scene.id) && scene.imageUrls?.[0]) {
          const finalUrl = resolveSceneImageUrl(scene, scene.imageUrls[0]); const imgNum = addImageUrl(finalUrl); sceneIdToImageNum.set(scene.id, imgNum); recordSceneRef(scene, finalUrl, imgNum);
        }
      }
    }
    // ③ **纯场景名**（整段文字里直接出现场景名，无任何标记）→ 按名取图。
    //    模板明确允许「该 episode 后续 shot 直接写场景名」，且实测有整集漏标【场景：】的片段，
    //    这类片段只能靠纯名兜底，否则该片段**一张场景图都没有**。
    //    长名优先 + 命中后把该名字从检索文本里挖空，避免「李艾艾家客厅」命中后
    //    「客厅」又对同一处文字重复命中（多挂一张错场景图）。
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
      const finalUrl = resolveSceneImageUrl(scene, scene.imageUrls[0]); const imgNum = addImageUrl(finalUrl); sceneIdToImageNum.set(scene.id, imgNum); recordSceneRef(scene, finalUrl, imgNum);
    }
  }

  // 分镜正文里只保留**主体名**：面部锁定/装束/发型/音色的描述统一搬到前置提示词
  // （见 renderSubjectPrefix）。参考图绑定也由前置提示词承载，正文不再内联 [图N]。
  const buildCharRef = (charId: string, name: string, _parenContent?: string): string => {
    const char = characters.find((c) => c.id === charId);
    // 提交链与渲染层同口径:旧标签名字为空/零宽/漂移时按 ID 回源 canonical name
    const canonicalName = (char?.name || name).replace(/[\u200B\u200C\u200D\uFEFF]/g, '').trim();
    if (char && canonicalName !== name) {
      warn(`[buildUniversalReferenceRequest] 角色名按ID回源 id=${charId} 原=${JSON.stringify(name)} 新=${canonicalName}`);
    }
    return canonicalName;
  };

  let processedPrompt = options?.bodyText ?? (episode.videoPrompt || '');
  if (processedPrompt) {
    // 先统一转换 videoPrompt 中的显式标记（【角色:】/【场景:】/【形象照:】/【道具:】）为结构化标签，
    // 确保后续正则链能正确识别角色、场景、形象照、道具引用
    processedPrompt = convertPromptToHtml(processedPrompt, characters, scenes, props, currentEpisodeNumber);
    // 剥离分镜正文里的「身份信息」（年龄 / 形象照标记）——只删身份信息，括号里的表演提示保留。
    // 主体描述与参考图绑定由前置提示词承载，正文只留主体名。
    // ⚠️ 不影响参考图收集：收集扫的是 shots 的本地副本与原始 episode.videoPrompt，不是 processedPrompt。
    processedPrompt = stripSubjectDetails(processedPrompt);
    // !<ref> 参考附件标签替换为「名称[类型N]」占位文本（与 shots 处理一致，同 url 编号复用）
    processedPrompt = replaceRefAssetTags(processedPrompt);

    processedPrompt = processedPrompt
      .replace(/@<role\s+character-id="([^"]+)">([^<]*)<img[^>]*><\/role>(?:（([^）]*)）)?/g, (_match: any, charId: string, name: string, parenContent: string) => buildCharRef(charId, name, parenContent))
      .replace(/#<scene\s+scene-id="([^"]+)">([^<]*)<img[^>]*><\/scene>/g, (_match: any, _sId: string, name: string) => name)
      .replace(/@<role\s+character-id="([^"]+)">([^<]*)<\/role>(?:（([^）]*)）)?/g, (_match: any, charId: string, name: string, parenContent: string) => buildCharRef(charId, name, parenContent))
      .replace(/#<scene\s+scene-id="([^"]+)">([^<]*)<\/scene>/g, (_match: any, _sId: string, name: string) => name)
      .replace(/@<role>([^<]*)<img[^>]*><\/role>(?:（([^）]*)）)?/g, (_match: any, name: string) => { const char = characters.find((c) => c.name === name.trim()); if (!char) return name.trim(); return buildCharRef(char.id, name.trim()); })
      .replace(/@<role>([^<]*)<\/role>(?:（([^）]*)）)?/g, (_match: any, name: string) => { const char = characters.find((c) => c.name === name.trim()); if (!char) return name.trim(); return buildCharRef(char.id, name.trim()); })
      .replace(/[@#]<scene>([^<]*)<img[^>]*><\/scene>/g, (_match: any, name: string) => name.trim())
      .replace(/[@#]<scene>([^<]*)<\/scene>/g, (_match: any, name: string) => name.trim());

    // 设定图角色没有 face/costume 绑定（只有 portrait），也要参与「@角色名（…）」令牌回源
    const charEntries = characters.filter((c) => charIdToFaceImageNum.has(c.id) || charIdToCostumeImageNum.has(c.id) || charIdToSheet.has(c.id)).map((c) => ({ charId: c.id, name: c.name })).sort((a, b) => b.name.length - a.name.length);
    for (const entry of charEntries) { processedPrompt = processedPrompt.replace(new RegExp(`@${entry.name}(?:（([^）]*)）)?`, 'g'), (_match: any, parenContent: string) => buildCharRef(entry.charId, entry.name, parenContent)); }
    const sceneEntries = scenes.filter((s) => sceneIdToImageNum.has(s.id)).map((s) => ({ name: s.name })).sort((a, b) => b.name.length - a.name.length);
    for (const entry of sceneEntries) { processedPrompt = processedPrompt.replace(new RegExp(`[@#]${entry.name}`, 'g'), entry.name); }
    processedPrompt = processedPrompt
      // 形象照标签整段删除(含照名):主体描述与装束绑定已由前置提示词承载,
      // 分镜正文只保留主体名(照名留在正文会被模型当成画面元素)
      .replace(/@<portrait\s+[^>]*character-id="[^"]*"[^>]*portrait-index="\d+"[^>]*>[^<]*(?:<img[^>]*>)?<\/portrait>/g, '')
      .replace(/<img[^>]*>/gi, '').replace(/<\/?[a-z][^>]*>/gi, '').trim()
      // 中文方括号包装残留:混合形态标记(【角色:@<role …>名</role>】)替换掉内层标签后
      // 只剩包装文字,必须解包,否则正文里会出现「【角色:李艾艾】」这种噪声
      .replace(/【(?:角色|场景|道具):([^】]*)】/g, '$1')
      .replace(/#([一-龥])/g, '$1').replace(/@([一-龥])/g, '$1');
    // 分镜标题实际格式为「【分镜1 | 9s】」（序号与竖线之间有空格），正则必须容忍 \\s*，
    // 否则注入静默失败：请求带图1但提示词无 [图1] 引用，首帧软锚点失效（E2E 实测抓包证实）
    // 注:旧契约(非 context_ir 模型)的衍生尾帧引导语也在本循环注入;H3 新契约下衍生条目在
    // derivativeFirstFrames 中,提示词不含任何首帧引导语,由后端 ComfyUI 适配器在 IR 返回后注入。
    // 后端 deriveIrView/DERIVATIVE_GUIDANCE_MARKER 剥离机制已随新契约移除,不再有格式同步约束。
    for (const [shotIndex, imgNum] of shotFirstFrameMap) { processedPrompt = processedPrompt.replace(new RegExp(`【分镜${shotIndex + 1}\\s*\\|`, 'i'), `首帧严格参考 [图${imgNum}]，【分镜${shotIndex + 1} |`); }
  }

  const actingPrefix = buildActingPrefix(characters, episode);

  // ── 主体清单 + 前置提示词(2026-11-11)────────────────────────────────
  // 主体清单由采集期登记的绑定组装（不重复扫描）→ 渲染成「前置提示词」：
  // 角色锁定行 / 场景行 / 道具行，逐主体写明参考图编号（编号与参考图数组下标一致）。
  // 用户编辑过的前置提示词存在 episode.subjectPrefix（占位符模板形态），
  // 按**当前**绑定重新编号渲染 —— 资产增删导致的编号漂移由渲染期吸收。
  // 主体成员与顺序 = **IR 产出的主体清单**(episode.subjects,2026-11-11 起随片段数据下发);
  // 存量片段(没有该字段)才按分镜文本兜底反解 —— 主体是谁、用哪张形象照由 IR 说了算。
  const fallbackSpecs: EpisodeSubjectSpec[] = [
    ...usedCharacterIds.map((id) => ({
      kind: 'char' as const,
      id,
      name: characters.find((c) => c.id === id)?.name || '',
    })),
    ...usedSceneIds.map((id) => ({
      kind: 'scene' as const,
      id,
      name: scenes.find((s) => s.id === id)?.name || '',
    })),
    ...usedPropIds.map((id) => ({
      kind: 'prop' as const,
      id,
      name: (props || []).find((p) => p.id === id)?.name || '',
    })),
    // 清单外临时角色:没有 id,按名字进清单(无资产 → 面板显示「无图」)
    ...usedTempCharacterNames.map((name) => ({
      kind: 'char' as const,
      id: '',
      name,
    })),
  ];
  // 主体清单 = IR 主体清单(已按「当前文本是否还提到」过滤过);存量片段才用文本反解兜底
  const subjectSpecs: EpisodeSubjectSpec[] =
    hasIrSubjects ? irSubjectSpecs : fallbackSpecs;
  const subjectEntries: SubjectEntry[] = buildSubjectManifest({
    characters,
    scenes,
    props: props || [],
    specs: subjectSpecs,
    bindings: refBindings,
  });
  let subjectPrefix = renderSubjectPrefix(subjectEntries, characters, props || []);
  if (episode.subjectPrefix) {
    const rendered = prefixTemplateToText(episode.subjectPrefix, refBindings);
    if (rendered.missingKeys.length > 0) {
      warn(`[buildUniversalReferenceRequest] 前置提示词有 ${rendered.missingKeys.length} 个引用已失效（资产被删/主体消失），已移除: ${rendered.missingKeys.join(', ')}`);
    }
    subjectPrefix = rendered.text;
  }

  // 分镜时长之和（参考模式口径）。对白时长体检(2026-11-15)：分镜 duration 是 LLM 给的，
  // 可能装不下台词（实测 104 字塞 8 秒 = 13 字/秒 = 成片念经）——
  // 按《导演核心协议》「对白容量口径」(5 字/秒 + 1 秒)逐镜复算并告警。
  // ⚠️ **只体检，不改时长**：分镜提示词内嵌了单镜秒数（【分镜N | Xs】），真正约束台词
  // 时长的是提示词里的单镜秒数；顶总时长治不了念经，反而造成五处口径分叉。
  const totalDuration = Math.min(
    shots.reduce((sum, s) => sum + (Number(s.duration) || 0), 0),
    maxTotalDuration,
  );
  const timingChecks = checkShotDialogueTiming(
    shots,
    (characters || []).map((c) => c?.name).filter(Boolean),
  );
  const timingWarning = formatDialogueTimingWarning(timingChecks, '本片段');
  if (timingWarning) {
    warn(timingWarning);
  }
  const capacityWarning = formatEpisodeCapacityWarning(
    checkEpisodeDialogueCapacity(
      shots,
      (characters || []).map((c) => c?.name).filter(Boolean),
    ),
    '本片段',
  );
  if (capacityWarning) {
    warn(capacityWarning);
  }
  let referenceModel = episode.model || videoModels.find((m) => m.type === 'video')?.id || '';
  if (!supportsReferenceImage) { const fallbackR2v = videoModels.find((m) => m.supports?.reference_image); referenceModel = fallbackR2v?.id || referenceModel; }
  const effectiveModel = referenceModel || episode.model || '';
  const effectiveModelConfig = videoModels.find((m) => m.id === effectiveModel);
  const formatter = getVideoPromptFormatter(effectiveModelConfig?.provider || '');

  // 分镜正文：厂商 formatter 路径用「【分镜时间线】镜头N:」形态，
  // 兜底路径用 episode.videoPrompt 的「【分镜N | Xs】」形态。
  // 两条路径的前置提示词统一由上面渲染 —— 主体描述只有一份事实源。
  // 图片链路（options.bodyText）：正文由首帧/尾帧正文产出，**不套用**视频分镜时间线 formatter。
  let body: string;
  if (!options?.bodyText && formatter) {
    body = formatter({
      shots,
      characters,
      scenes,
      charIdToFaceImageNum,
      charIdToCostumeImageNum,
      charIdToAudioNum,
      sceneIdToImageNum,
      shotFirstFrameMap,
      charIdToPortraitImageNum,
    });
  } else {
    // 清理 LLM 原文遗留的空括号（如「【角色:凌父（）】」剥标后的「凌父（）」）
    body = processedPrompt.replace(/（\s*）/g, '').replace(/\(\s*\)/g, '');
  }

  // ── 护栏 A：孤儿图兜底 ────────────────────────────────────────────────
  // H3 IR 的 findUnreferencedPictures 会对「产物里零引用 ≥2 张图」的稿子判劣稿拒收进重试。
  // 用户在编辑框里删掉某个 [图N] 就会制造孤儿图 → 提交前把缺失主体的锁定行补回前缀。
  const orphanBindings = collectUnreferencedBindings(`${subjectPrefix}\n${body}`, refBindings);
  if (orphanBindings.length > 0) {
    const orphanSubjectKeys = new Set(orphanBindings.map((b) => b.subjectKey).filter(Boolean));
    const missingSubjects = subjectEntries.filter((s) => orphanSubjectKeys.has(s.key));
    if (missingSubjects.length > 0) {
      const missingLines = renderSubjectPrefix(missingSubjects, characters, props || []);
      if (missingLines) {
        subjectPrefix = subjectPrefix ? `${subjectPrefix}\n${missingLines}` : missingLines;
        warn(`[buildUniversalReferenceRequest] ${orphanBindings.length} 张参考图未被提示词引用，已自动补齐主体锁定行: ${missingSubjects.map((s) => s.name).join('、')}`);
      }
    }
    // 分镜附件图不在主体清单里(没有锁定行可补)——单独告警便于排查
    const orphanAttachments = orphanBindings.filter((b) => b.role === 'attachment');
    if (orphanAttachments.length > 0) {
      warn(`[buildUniversalReferenceRequest] ${orphanAttachments.length} 张分镜附件图未被提示词引用（附件标签应留在正文，若出现请检查该片段的 videoPrompt 与 shots 是否同步）`);
    }
  }

  log('[buildUniversalReferenceRequest] 最终结果:', {
    referenceImages: imageUrls,
    shotFirstFrameMap: Array.from(shotFirstFrameMap.entries()),
    referenceModel,
    totalDuration,
    subjects: subjectEntries.map((s) => `${s.kind}:${s.name}`),
    subjectPrefixLen: subjectPrefix.length,
  });

  const assembled = [actingPrefix, subjectPrefix, body].filter(Boolean).join('\n\n');
  return {
    processedPrompt: withVisualStyleSuffix(withVideoPromptSuffix(assembled), styleHints),
    referenceImages: imageUrls,
    referenceVideos,
    referenceAudios,
    referenceAudioMap,
    referenceModel,
    originalModel: episode.model || '',
    totalDuration,
    sceneReferenceCount: sceneIdToImageNum.size,
    firstShotReferenceImageUrl: shots[0]?.referenceImageUrl,
    lastShotReferenceImageUrl: shots[shots.length - 1]?.referenceImageUrl,
    derivativeFirstFrames,
    subjects: subjectEntries,
    refBindings,
    subjectPrefix,
    // 正文单独返回：图片链路（首帧/尾帧）用它 + subjectPrefix 拼图片提示词
    body,
  };
}

