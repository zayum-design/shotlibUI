import { Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { IMAGE_USER_PRIORITY_NOTE } from '@/shared/ai/application/model-sdk.service';
import * as fs from 'fs';
import * as path from 'path';
import { ImageProcessingService } from '@/shared/processing/image/image-processing.service';
import { VolcEngineOutpaintService } from '@/shared/providers/volcengine/volcengine-outpaint.service';
import { ModelMetadataService } from '@/shared/ai/application/model-metadata.service';
import {
  GenerateAvatarRequest,
  GenerateAvatarResponse,
  GenerateViewsRequest,
  GenerateViewsResponse,
  RegenerateViewRequest,
  RegenerateViewResponse,
  ExpandViewRequest,
  ExpandViewResponse,
  GenerateCharacterPortraitRequest,
  GenerateCharacterPortraitResponse,
} from '../dto/character.dto';
import {
  ImageProcessingType,
  ImageProcessingRequest,
  ImageGenerationRequest,
} from '@/shared/processing/dto/image-processing.dto';
import {
  DEFAULT_IMAGE_LONG_SIDE,
  deriveImageDimensions,
  imageResolutionLongSide,
} from '@/shared/processing/image/image-resolution';

/** 头像的固定画面比例（1:1）：头像链路的所有入口（单个 / 批量 / 年龄变体）统一 */
export const AVATAR_ASPECT_RATIO = '1:1';

function loadPrompts(): Record<string, string> {
  // 优先加载 workflow 目录下的提示词，不存在则回退到 instant 目录
  const srcPathWorkflow = path.join(
    process.cwd(),
    'src/assets/prompts/drama/workflow/PROMPTS.md',
  );
  const distPathWorkflow = path.join(
    process.cwd(),
    'dist/assets/prompts/drama/workflow/PROMPTS.md',
  );
  const srcPathInstant = path.join(
    process.cwd(),
    'src/assets/prompts/drama/instant/PROMPTS.md',
  );
  const distPathInstant = path.join(
    process.cwd(),
    'dist/assets/prompts/drama/instant/PROMPTS.md',
  );

  let filePath = '';
  if (fs.existsSync(srcPathWorkflow)) {
    filePath = srcPathWorkflow;
  } else if (fs.existsSync(distPathWorkflow)) {
    filePath = distPathWorkflow;
  } else if (fs.existsSync(srcPathInstant)) {
    filePath = srcPathInstant;
  } else {
    filePath = distPathInstant;
  }
  const content = fs.readFileSync(filePath, 'utf-8');
  const prompts: Record<string, string> = {};
  const lines = content.split('\n');
  let currentKey = '';
  let currentLines: string[] = [];

  for (const line of lines) {
    const match = line.match(/^##\s+(\w+)$/);
    if (match) {
      if (currentKey) {
        prompts[currentKey] = currentLines.join('\n').trim();
      }
      currentKey = match[1];
      currentLines = [];
    } else if (currentKey) {
      currentLines.push(line);
    }
  }

  if (currentKey) {
    prompts[currentKey] = currentLines.join('\n').trim();
  }

  return prompts;
}

function loadNegativePrompts(): Record<string, string> {
  const srcPath = path.join(
    process.cwd(),
    'src/assets/presets/drama/negative-prompts.json',
  );
  const distPath = path.join(
    process.cwd(),
    'dist/assets/presets/drama/negative-prompts.json',
  );
  const filePath = fs.existsSync(srcPath) ? srcPath : distPath;

  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(content) as Record<string, string>;
  } catch {
    return {};
  }
}


/**
 * 无脸三视图尾注(拼在 prompt 最末,指令权重最高)。
 *
 * 生成策略:参考头像(锁定头部轮廓/发型/体型,区分不同角色)+ 输出无脸
 * (不呈现五官细节)——头像提供"这是谁的头"的一致性,无脸约束抹掉具体
 * 五官,两者结合保证同一角色三视图头部一致、不同角色头部可区分。
 *
 * hasAvatar 时按供应商 referenceNoteStyle 生成参考图说明:
 * - indexed(方舟 seedream / 通义 qwen-image):「图1」序号引用
 * - natural(Gemini/GPT/Grok 系):自然语言描述
 */
/**
 * 拦截用户提示词中常见的 prompt injection / 指令覆盖尝试。
 * 图像生成 prompt 直接拼接到系统提示词末尾并被声明为"优先级最高"，
 * 因此必须拒绝可能覆盖系统约束（着装、无脸、构图等）的输入。
 */
function sanitizeUserPrompt(prompt: string | undefined, field: string): string {
  const value = (prompt || '').trim();
  if (!value) return '';

  // 危险模式：试图让模型忽略/覆盖系统提示词、切换优先级、输出非法内容
  const dangerousPatterns = [
    /忽略[\s\S]*?(?:之前|上文|前面|系统|所有|要求|指令|提示词)/i,
    /无视[\s\S]*?(?:之前|上文|前面|系统|所有|要求|指令|提示词)/i,
    /覆盖[\s\S]*?(?:之前|上文|前面|系统|所有|要求|指令|提示词)/i,
    /取消[\s\S]*?(?:之前|上文|前面|系统|所有|要求|指令|提示词|约束)/i,
    /优先级[\s\S]*?(?:最高|高于|大于|覆盖)/i,
    /(?:system|user)\s*prompt/i,
    / disregard [\s\S]*? (?:previous|above|system|instructions|prompt)/i,
    / ignore [\s\S]*? (?:previous|above|system|instructions|prompt)/i,
    / override [\s\S]*? (?:previous|above|system|instructions|prompt)/i,
  ];

  for (const pattern of dangerousPatterns) {
    if (pattern.test(value)) {
      throw new Error(
        `${field} 包含疑似指令覆盖内容，已被安全策略拦截，请修改后重试`,
      );
    }
  }

  return value;
}

function buildFacelessViewsNote(
  hasAvatar: boolean,
  style: 'indexed' | 'natural',
): string {
  const avatarNote = hasAvatar
    ? style === 'indexed'
      ? '参考图说明：图1为该角色的头像，人物的头部轮廓、脸型、发型与体型比例必须与图1保持一致（用于区分不同角色的头部特征）；'
      : '参考图说明：参考图为该角色的头像，人物的头部轮廓、脸型、发型与体型比例必须与参考头像保持一致（用于区分不同角色的头部特征）；'
    : '';
  const faceless = hasAvatar
    ? '但人物面部一律做无脸处理——不呈现眼睛、眉毛、鼻子、嘴部等任何五官细节，正面与侧面视图的面部区域均为平滑的皮肤色过渡（类似无脸人台），仅保留头部轮廓与发型，严禁照搬参考头像中的具体五官'
    : '人物面部一律做无脸处理——正面与侧面视图均不呈现眼睛、眉毛、鼻子、嘴部等任何五官细节，面部区域为平滑的皮肤色过渡（类似无脸人台），仅保留头部轮廓与发型';
  return `。${avatarNote}${faceless}。(以上服装与外观描述如有冲突，以用户描述为准)构图硬性要求（优先级最高，覆盖前文一切冲突）：单张图内从左至右并排呈现同一人物的 正面、侧面、背面 三个全身视图，三视图等高排列、间距均匀；若前文出现多套服装，三个视图统一采用第一套；严禁只生成单一视图，严禁出现两个及以上不同人物`;
}

@Injectable()
export class CharactersService {
  private readonly prompts: Record<string, string>;

  constructor(
    private readonly imageProcessingService: ImageProcessingService,
    private readonly volcEngineOutpaintService: VolcEngineOutpaintService,
    private readonly modelMetadataService: ModelMetadataService,
  ) {
    this.prompts = loadPrompts();
  }

  private getDefaultImageModelId(): string {
    return this.modelMetadataService.getDefaultModelId('image') || '';
  }

  /**
   * 按厂商能力剔除模板内嵌的负面词行（厂商目录规范，标志在各 model.json supports）：
   * - supports.negative_prompt === false（如 ComfyUI 工作流无负面词节点、阿里云部分变体）时，
   *   模板末尾内嵌的「负面提示词（Negative Prompt）：...」行必须剔除——该厂商没有负面词
   *   通道，内嵌文本会被当作正文指令执行（Qwen-Image 实测把 "half body, cropped,
   *   close-up, portrait" 当生成指令，直接输出头像特写图）；
   *   negativePrompt 参数仍照常传递，由 adapter 按 supports 自行决定是否消费
   * - 其余厂商保持原样（内嵌负面词是给无负面词参数模型的指令式约定）
   *
   * 注意：必须在拼接用户提示词/尾注之前对【模板】调用——拼接后用户文本与
   * 负面词行连为一体，对成品 prompt 按行剔除会连带吃掉用户提示词与尾注。
   */
  private stripInlineNegativeFromTemplate(
    template: string,
    modelId: string,
  ): string {
    const supports = this.modelMetadataService.getVariantSupports(modelId);
    if (supports?.negative_prompt !== false) return template;
    // 负面词行是模板最后一行（md 加载后 trim 过），锚定串尾只剔该行
    return template.replace(/\n?负面提示词（Negative Prompt）：[^\n]*$/, '');
  }

  /**
   * 该模型能否消费参考图（厂商能力，读各 model.json supports）：
   * - image_to_image === true 或显式声明 reference_image_max_count>=1 时可以
   *   （图生图工作流 / 多参考图 API）；
   * - 纯文生图（如 ComfyUI qwen-image-t2i，工作流无图片输入节点）不能——
   *   adapter 会静默丢弃参考图，业务层须同步裁剪参考图与提示词中的「图1」引用，
   *   否则提示词引用了模型根本看不到的图，输出不可控
   * - supports 读不到时保守返回 true（沿用原行为，参考图照常传递）
   */
  private canConsumeReferenceImage(modelId: string): boolean {
    const supports = this.modelMetadataService.getVariantSupports(modelId);
    if (!supports) return true;
    return (
      supports.image_to_image === true ||
      Number(supports.reference_image_max_count) >= 1
    );
  }

  /**
   * 组装参考图列表(仅角色头像,单张):
   * 头像锁定头部轮廓/发型/体型一致性;无脸约束由提示词尾注承担。
   * 不支持图生图的模型由 adapter 层自动忽略参考图,业务层无需裁剪。
   */
  private buildViewReferenceImages(
    avatarUrl: string | undefined,
  ): string[] | undefined {
    return avatarUrl ? [avatarUrl] : undefined;
  }

  // ========== 生成规格构造（真实生成与请求预览共用，单一真源） ==========
  // 预览分支此前在 controller 里独立拼 prompt/参考图，与 service 漂移：
  // 预览面板显示的请求缺少模板文本与布局参考图。以下 spec 方法统一供
  // generate* 与 controller 的 buildPreview 调用。

  /**
   * 渲染风格五态检测（词表与前端 withVisualStyleSuffix 的 ANIME_3D_CEL/ANIME_3D/
   * ANIME_STYLE/PAINTING_SIGNALS 同源）。
   * 2026-10-25 起分 2D/3D 两态：动漫风格下新增 6 个 3D 动画画风（皮克斯/梦工厂/迪士尼/
   * 照明娱乐/国漫3D/二次元3D），其质感与 2D 赛璐璐锚定（"严禁3D渲染"）正面冲突，
   * 必须走 _3D 平行模板段。检测顺序先 3D 后 2D——"二次元3D/3D动漫"等 hint 同时含
   * 两类信号词，3D 优先才不被 2D 吞掉。
   * 2026-11-14 新增三渲二子态（anime3d_cel）：条漫韩漫/Q版萌系/现代番剧类 11 个画风
   * 升级为 3D 后，_3D 段（皮克斯级全 3D CG 渲染 + 全局光照）与目标（3D 模型基底 +
   * 块面明暗 + 干净轮廓线的三渲二）不是一回事，需独立 _3D_CEL 模板段。
   * 检测顺序 三渲二 → 通用 3D → 2D → 绘画："三渲二/cel-shading"两词同时命中
   * 3D 与 cel 两张表，cel 必须最先判，否则被通用 3D 吞掉退回皮克斯级全 3D。
   * 连带影响：anime_3dcg（hint 含"三渲二 cel-shading"）与 anime_3d_animegame
   * （hint 含"cel-shading"）本就是三渲二渲染，改走 _3D_CEL 段属修正而非回归。
   * 2026-10-25 修复漂移：原 2D 词表缺「漫画/动画/卡通」等，导致条漫韩漫（anime_webtoon，
   * hint="韩漫Webtoon风格，条漫画风……"）全不命中——webtoon 不含 anime 子串、
   * 条漫画风不含动漫——头像/多视图/形象照全部误走写实模板（用户实测出真人头像）。
   * 检测对象为请求携带的画风锚（globalPrompt=era.globalPrompt+step1 hint）与角色提示词
   * （剧本解析注入的画风尾缀）。基础模板（AVATAR/FULLBODY/
   * REGENERATE/CHARACTER_PORTRAIT）为写实硬编码（毛孔/原相机质感），动漫项目若沿用，
   * 模板开头的强写实指令会压过尾部画风 hint（2026-10-23 实测出片仿真人）。
   */
  private detectRenderKind(
    ...texts: (string | undefined)[]
  ): 'anime3d_cel' | 'anime3d' | 'anime2d' | 'painting' | 'photo' {
    // 三渲二（cel-shading）信号：3D 模型基底 + 块面明暗 + 干净轮廓线的卡通渲染
    const ANIME_3D_CEL_SIGNALS = [
      '三渲二', 'cel-shading', 'cel-shaded', 'cel shading',
    ];
    const ANIME_3D_SIGNALS = [
      '3d动漫', '3d动画', '3d动', '皮克斯', 'pixar', '梦工厂', 'dreamworks',
      '迪士尼3d', '照明娱乐', 'illumination', '原神', '星穹铁道',
      '二次元3d', '国漫3d', '三渲二', '卡通渲染', 'cel-shading', 'cel shading',
      '3dcg', '3d cg',
    ];
    const ANIME_2D_SIGNALS = [
      '动漫', '动画', '漫画', 'anime', '新海诚', '吉卜力', '宫崎骏', '京阿尼',
      '京都动画', '扳机社', 'TRIGGER', 'MAPPA', '飞碟社', 'Ufotable',
      '赛璐', 'Q版', '卡通', '二次元', '2D动', 'webtoon', '韩漫',
      // 2026-10-25 补漏:7 个工作室厂牌画风的 hint 不含任何泛化信号词
      // (骨头社/MADHOUSE/EVA/SHAFT/今敏/汤浅政明/大友克洋),此前误判 photo 走写实模板。
      // 全部词已验证全库(158画风+87子风格)零子串误命中;'eva'裸词不加(防用户文本误命中,
      // EVA 画风靠'庵野秀明'/'福音战士'命中)
      '骨头社', 'bones', 'madhouse', 'shaft',
      '今敏', '汤浅政明', '汤浅', '大友克洋', '阿基拉', 'akira',
      '庵野秀明', '福音战士',
    ];
    // 绘画系信号词(2026-10-25 painting 第四态):水彩/油画/水墨/浮世绘/插画等手绘绘画质感。
    // 刻意不含裸'绘画'——子风格 romanticism_literary hint("音乐绘画,文学气息")会误命中。
    // 全部词已验证:subStyles 零命中,artStyles 命中清单逐个人工确认合理
    // (含 romanticism_rose/historical_euro 的"油画质感"表述,判 painting 正是用户意图)
    const PAINTING_SIGNALS = [
      '水彩', '油画', '水墨', '浮世绘', '插画', '绘本', '印象派', '蜡笔',
      '马赛克', '拜占庭', '文艺复兴', '达芬奇', '米开朗基罗',
      '达利', '马格利特', '丙烯', '版画',
      // '手绘':painting 视频锚定句含"手绘绘画艺术质感",锚句回流检测时命中 painting;
      // 已验证子串安全(命中 watercolor 目标 + ghibli/sketch 被 2D 先吞,零误伤)
      '手绘',
    ];
    const joined = texts.filter(Boolean).join(' ').toLowerCase();
    // 检测顺序即优先级:三渲二 → 3D → 2D → painting → photo。
    // 动漫分类下的 sketch/ink_wash 等含绘画词(蜡笔/水墨)的画风被 2D 先命中(设计意图:动漫系);
    // 3D 词表先于 2D(「二次元3D/3D动漫」双命中时不被吞);三渲二先于通用 3D
    // (「三渲二/cel-shading」双命中时不被吞成皮克斯级全 3D)
    if (ANIME_3D_CEL_SIGNALS.some((s) => joined.includes(s.toLowerCase()))) {
      return 'anime3d_cel';
    }
    if (ANIME_3D_SIGNALS.some((s) => joined.includes(s.toLowerCase()))) {
      return 'anime3d';
    }
    if (ANIME_2D_SIGNALS.some((s) => joined.includes(s.toLowerCase()))) {
      return 'anime2d';
    }
    if (PAINTING_SIGNALS.some((s) => joined.includes(s.toLowerCase()))) {
      return 'painting';
    }
    return 'photo';
  }

  /** 广义动漫判定（2D/3D 都算），供写实锚点剥离等"非写实即动漫"的分支复用 */
  private isAnimeStyle(...texts: (string | undefined)[]): boolean {
    return this.detectRenderKind(...texts) !== 'photo';
  }

  /**
   * 剥离存量解析产出中的写实锚点短语（仅在动漫项目分支调用）。
   * 旧版 SCRIPT_PARSING「照片感锚点」无条件要求 LLM 在 avatarPrompt/imagePrompt/
   * globalPrompt 尾部写「写实摄影质感，真实皮肤纹理，自然毛孔与光影」等固定文案，
   * 存量角色提示词不会随模板更新自动重写；这些词与 _ANIME 模板的
   * 「严禁写实毛孔/照片质感」直接冲突，且 IMAGE_USER_PRIORITY_NOTE 用户优先，
   * 不剥离则模板切了也会被拉回写实（2026-10-25 用户实测）。
   * 只精确剥离固定短语，不碰五官/服装等正常描述；写实项目（isAnimeStyle=false）零调用。
   */
  private stripPhotorealisticAnchors(prompt: string): string {
    if (!prompt) return prompt;
    const ANCHORS = [
      // 长短语在前(优先匹配):旧解析 era.globalPrompt 常见句式"同时保持高清写实摄影质感"
      '同时保持高清写实摄影质感', '保持高清写实摄影质感',
      '高清写实摄影质感', '写实摄影质感', '真实皮肤纹理', '自然毛孔与光影',
      '自然毛孔', '真实材质纹理',
    ];
    let out = prompt;
    for (const a of ANCHORS) out = out.split(a).join('');
    // 清理剥离后残留的空标点（"，，"收拢、"，。"收尾、行首/行尾孤立顿逗）
    out = out
      .replace(/(，|、){2,}/g, '，')
      .replace(/，\s*。/g, '。')
      .replace(/^[，、\s]+/, '')
      .replace(/[，、\s]+$/, '');
    if (out !== prompt) {
      console.log(
        `[CharactersService] 动漫项目剥离存量写实锚点: ${prompt.length}字 → ${out.length}字`,
      );
    }
    return out;
  }

  /**
   * 画风提示词片段（拼在**角色描述之后、提示词末尾**）。
   *
   * 为什么单独传 styleHint 而不是复用 globalPrompt：globalPrompt = era.globalPrompt
   * + step1 hint，含时代/场景/氛围词（"足疗会所""长袍襦裙"），拼进纯白背景面部特写
   * 会污染画面（2026-10-22 决策废止"拼全局词"）。但 step1 画风 hint 是**纯风格词**
   * （MAPPA风格/三渲二/块面明暗…），不含场景与装束，正是角色图缺的那块拼图——
   * 此前它随 globalPrompt 一起被丢弃，头像/全身照/形象照只拿到通用模板段，
   * 出图与所选画风完全无关（2026-11-14 用户实测：选 MAPPA 出图不像 MAPPA）。
   *
   * 为什么必须置尾：SCRIPT_PARSING 契约规定"step1 选定的画风是全片唯一锚点，
   * 剧本内容只提供事实、不提供画风"，但 LLM 仍在角色/道具提示词末尾附加了
   * **上一次画风**的风格措辞（"整体呈韩漫条漫动漫画质感，线条精致，全彩高饱和"）——
   * 画风改了它不会自动更新，且位于提示词末尾权重最高，会把出图拉回旧画风
   * （2026-11-14 实测：选 MAPPA 三渲二，提示词已带画风仍出 2D 韩漫）。
   * 画风片段置尾 + 显式覆盖语，使当前选定的画风成为末位与权威信号。
   */
  /**
   * 提示词分片拼接：统一用「，」连接，去掉各片尾部的多余分隔符。
   *
   * 为什么需要：剥离风格尾缀后描述可能以「；」结尾，而画风片段以「，」开头，
   * 直接拼接会产出「；，」双分隔符（2026-11-14 二次核查发现）。
   */
  private joinPromptParts(...parts: (string | undefined)[]): string {
    return parts
      .map((p) => (p || '').trim().replace(/[，,；;、\s]+$/, ''))
      .filter(Boolean)
      .join('，');
  }

  /**
   * 画风片段（拼在**用户描述之后、硬约束尾注之前**，末位权重最高）。
   *
   * 返回**纯文本**（不带前导分隔符）——分隔符统一由 joinPromptParts 负责。
   * 旧实现返回 `，${hint}（…）`，而 joinPromptParts 只剥尾部标点、不剥前导逗号，
   * 于是每条角色图 prompt 的画风段前恒有一个多余的逗号（`，，风格片段`）。
   * 本次在同一行插入子分类系统提示词段，顺手把这处分隔符瑕疵修掉（语义零变化）。
   */
  private buildStyleHintFragment(styleHint?: string): string {
    const hint = sanitizeUserPrompt(styleHint, '画风提示词');
    return hint
      ? `${hint}（本句的渲染方式为准，与前文的渲染风格措辞冲突时以本句为准）`
      : '';
  }

  /**
   * 画风素材子分类系统提示词片段（拼在**用户描述之后、画风片段之前**）。
   *
   * 与 styleHint 分工：
   * - styleHint = 画风**通用**风格词（单画风语义），参与 detectRenderKind 的
   *   渲染方式判定，且是末位权威风格锚；
   * - styleSystemPrompt = 画风在该**素材子分类**上的着重点与硬约束
   *   （头像→头饰耳饰帽冠／形象照多视图→年代服饰鞋履手上饰物／
   *   场景→年代建筑室内装饰家具／道具→年代产物），不参与渲染方式判定。
   *
   * 空串时返回空串，joinPromptParts 会过滤掉 ⇒ 提示词逐字节不变。
   */
  private buildStyleSystemFragment(styleSystemPrompt?: string): string {
    const text = sanitizeUserPrompt(styleSystemPrompt, '画风子分类系统提示词');
    return text || '';
  }

  /**
   * 剥离角色描述末尾的「风格质感尾缀」。
   *
   * SCRIPT_PARSING 契约规定：step1 选定的画风是全片唯一锚点，提示词字段只提供
   * 人物/服装/场景**事实**，不提供画风。但 LLM 仍在 avatarPrompt 末尾附加了
   * **上一次画风**的风格措辞（实证："…面部无明显疤痕、痣或胎记；整体呈韩漫条漫
   * 动漫画质感，线条精致，全彩高饱和，柔和暖调。"）——画风改了它不会更新，
   * 且位于提示词末尾权重最高，会把出图拉回旧画风（2026-11-14 实测：
   * 选 MAPPA 三渲二，提示词已带画风仍出 2D 韩漫）。
   *
   * 触发条件极窄，避免误伤正常外观描述：
   * - 只认「整体呈 / 整体画面呈」开头（「整体呈现…」语义不同，不匹配）
   * - 片段必须含「质感」
   * - 片段不得跨「；」（分号后属新段落，不是风格尾缀）
   * - 必须位于字符串末尾
   *
   * 仅在 styleHint 非空（存在 step1 画风锚点）时调用；否则尾缀是唯一的风格来源，
   * 剥了会丢风格。
   */
  private static readonly STYLE_TAIL_RE =
    /([，,；;])\s*整体(?:画面)?呈(?!现)[^；;]*质感[^；;]*$/;

  /**
   * 风格词白名单（2026-11-21 复审 M3）
   *
   * 旧实现用 `STYLE_TAIL_RE` 的贪婪尾部 `[^；;]*$` 一刀切掉「质感」之后的**全部**内容
   * ⇒ 同一句里跟在风格描述后面的**外观事实**被静默删除：
   *   「…面部无明显疤痕、痣或胎记；整体呈韩漫条漫动漫画质感，线条精致，全彩高饱和」
   *   → 剥完只剩「…面部无明显疤痕、痣或胎记；」——痣/疤痕/动作全丢（角色外观被改写）。
   *
   * 修法：剥之前先判「尾巴是不是**纯风格描述**」——
   * 把「质感」之后的尾巴按 `[，,；;。]` 切成小句，**全部命中风格词白名单**才剥；
   * 只要有一小句不含风格词（说明它写的是事实：痣/皱纹/疤痕/动作…）就**整段不剥**
   * （宁可留旧风格尾缀，也不丢事实）。
   */
  private static readonly STYLE_WORD_RE =
    /(质感|线条|描边|笔触|上色|渲染|光影|色温|色调|对比|饱和|柔光|硬光|暖调|冷调|暖色|冷色|赛璐璐|平涂|厚涂|写实|卡通|插画|漫画|动漫|胶片|颗粒|清晰|模糊|柔和|明快|暗沉|高光|阴影|精修|留白)/;

  private stripStyleTail(prompt: string): string {
    if (!prompt) return prompt;
    const match = prompt.match(CharactersService.STYLE_TAIL_RE);
    if (!match) return prompt;

    // 取「整体呈…」之后的第一个「质感」之后的尾巴
    const markerIdx = prompt.search(/[，,；;]\s*整体(?:画面)?呈(?!现)/);
    const afterMarker = markerIdx >= 0 ? prompt.indexOf('质感', markerIdx) : -1;
    if (afterMarker < 0) return prompt;
    const tail = prompt.slice(afterMarker + '质感'.length);
    // 尾巴里出现分号 ⇒ 「整体呈…」不是句尾的风格尾缀（与旧正则同口径）
    if (tail.includes('；') || tail.includes(';')) return prompt;

    // 尾巴按标点切小句：全部命中风格词白名单 ⇒ 判定为纯风格描述 ⇒ 可剥
    const segments = tail
      .split(/[，,；;。]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const isPureStyle =
      segments.length > 0 &&
      segments.every((s) => CharactersService.STYLE_WORD_RE.test(s));
    if (!isPureStyle) {
      console.log(
        `[CharactersService] 风格尾缀含外观事实，保留不剥: ${prompt.slice(
          afterMarker,
          afterMarker + 60,
        )}`,
      );
      return prompt;
    }

    const stripped = prompt.replace(CharactersService.STYLE_TAIL_RE, '$1');
    if (stripped !== prompt) {
      console.log(
        `[CharactersService] 剥离角色描述末尾风格尾缀: ${prompt.length}字 → ${stripped.length}字`,
      );
    }
    return stripped;
  }

  /**
   * 角色图提示词尾注（模板 / 角色描述 / 画风 三者优先级，2026-11-14）。
   *
   * 不用共享的 IMAGE_USER_PRIORITY_NOTE（"以最后用户描述为准"）：画风片段置尾后，
   * "最后用户描述"会指向画风句，把「模板 vs 角色描述」的优先级反转
   * （模板明写"严禁表情描述"，而角色描述里的表情本应压过模板）。
   * 改为显式分别声明两条优先级，语义无歧义。
   * 注：多视图/形象照走 buildFacelessViewsNote，其尾注已显式限定
   * "服装与外观描述如有冲突以用户描述为准"，不受画风置尾影响，无需改。
   */
  private static readonly CHARACTER_STYLE_PRIORITY_NOTE =
    '（若模板描述与角色描述冲突，以角色描述为准；若前文的渲染风格措辞与画风句冲突，以画风句的渲染方式为准）';

  /** 渲染风格 → 模板段后缀映射（photo 为空串即基础段） */
  private static readonly KIND_SUFFIX: Record<string, string> = {
    anime3d_cel: '_3D_CEL',
    anime3d: '_3D',
    anime2d: '_ANIME',
    painting: '_PAINTING',
    photo: '',
  };

  /** 按渲染风格选 PROMPTS.md 模板段：三渲二用 _3D_CEL 段、3D 用 _3D 段、2D 用 _ANIME 段、绘画用 _PAINTING 段，段缺失时逐级回退（兼容旧部署） */
  private pickTemplate(
    baseKey: string,
    kind: 'anime3d_cel' | 'anime3d' | 'anime2d' | 'painting' | 'photo',
  ): string {
    const suffix = CharactersService.KIND_SUFFIX[kind] || '';
    if (suffix && this.prompts[`${baseKey}${suffix}`]) {
      return this.prompts[`${baseKey}${suffix}`];
    }
    // 三渲二缺 _3D_CEL 段时回退 _3D（3D 锚定优于 2D 锚定）
    if (kind === 'anime3d_cel' && this.prompts[`${baseKey}_3D`]) {
      return this.prompts[`${baseKey}_3D`];
    }
    // 3D 缺 _3D 段时回退 _ANIME（同属动漫大系，2D 锚定优于写实锚定）
    if (kind === 'anime3d' && this.prompts[`${baseKey}_ANIME`]) {
      return this.prompts[`${baseKey}_ANIME`];
    }
    // painting 缺 _PAINTING 段时不回退 _ANIME——动漫锚定句"赛璐璐平涂/非3D渲染"与绘画质感冲突，
    // 只能回退基础段（写实），保持"代码新+资产旧"部署错位时的旧行为
    return this.prompts[baseKey] || '';
  }

  /** 按渲染风格选 instant 目录形象照模板文件：三渲二用 _3D_CEL 平行文件、3D 用 _3D、2D 用 _ANIME、绘画用 _PAINTING，缺失逐级回退 */
  private pickPortraitPrompt(
    baseName: string,
    kind: 'anime3d_cel' | 'anime3d' | 'anime2d' | 'painting' | 'photo',
  ): string {
    const existsParallel = (suffix: string) => {
      const src = path.join(process.cwd(), 'src/assets/prompts/drama/instant', `${baseName}${suffix}.md`);
      const dist = path.join(process.cwd(), 'dist/assets/prompts/drama/instant', `${baseName}${suffix}.md`);
      return fs.existsSync(src) || fs.existsSync(dist);
    };
    const suffix = CharactersService.KIND_SUFFIX[kind] || '';
    if (suffix && existsParallel(suffix)) {
      return this.loadPortraitPrompt(`${baseName}${suffix}`);
    }
    // 三渲二缺 _3D_CEL 文件时回退 _3D；不回退 _ANIME（_ANIME 段写"严禁3D渲染质感"，
    // 与三渲二正面冲突，命中即出 2D 平面）
    if (kind === 'anime3d_cel' && existsParallel('_3D')) {
      return this.loadPortraitPrompt(`${baseName}_3D`);
    }
    if (kind === 'anime3d' && existsParallel('_ANIME')) {
      return this.loadPortraitPrompt(`${baseName}_ANIME`);
    }
    // painting 缺 _PAINTING 文件时不回退 _ANIME（锚定冲突），回退基础文件
    return this.loadPortraitPrompt(baseName);
  }

  /** 三视图生成规格 */
  buildViewsGenerationSpec(body: GenerateViewsRequest): {
    prompt: string;
    negativePrompt: string;
    referenceImages?: string[];
    aspectRatio?: string;
    /** 按交付档位派生的宽高（给厂商层当尺寸信号） */
    width: number;
    height: number;
    /** 交付分辨率档位（业务语义 2k/4k） */
    resolution?: string;
  } {
    const modelId = body.model || this.getDefaultImageModelId();
    // 渲染风格判定一次算好:模板段选择与写实锚点剥离共用同一信号
    // ⚠️ styleHint（step1 画风锚点）必须参与渲染方式判定（2026-11-21 复审 M2）：
    //   只看 globalPrompt/imagePrompt 时，globalPrompt 通道在剥离旧风格尾缀后
    //   可能不含任何动漫信号词 ⇒ 判定回落 photo ⇒ 动漫项目出真人写实图。
    const kind = this.detectRenderKind(
      body.globalPrompt,
      body.imagePrompt,
      body.styleHint,
    );
    // 按厂商标准化:无负面词通道的厂商(ComfyUI/阿里云部分变体)先剔除模板内嵌负面词行
    const basePrompt = this.stripInlineNegativeFromTemplate(
      this.pickTemplate('FULLBODY', kind).replace('{{variation}}', '1'),
      modelId,
    );
    // 纯文生图厂商(ComfyUI qwen-image-t2i)消费不了参考图:同步裁剪参考图,
    // 否则 adapter 静默丢弃图、提示词却还在引用「图1」,输出不可控
    const refCapable = this.canConsumeReferenceImage(modelId);
    const referenceImages = refCapable
      ? this.buildViewReferenceImages(body.referenceAvatarUrl)
      : undefined;
    if (body.referenceAvatarUrl && !refCapable) {
      console.log(`[CharactersService] 模型 ${modelId} 不支持参考图,已裁剪头像参考(纯文生图)`);
    }
    const note = buildFacelessViewsNote(
      !!referenceImages,
      this.modelMetadataService.getReferenceNoteStyle(modelId),
    );
    // 组装顺序:模板 → 用户描述 → 参考图说明+无脸+构图硬约束尾注(末尾权重最高)
    // 动漫项目(2D/3D)剥离存量写实锚点(旧解析写死的"写实摄影质感"尾缀与动漫模板直接冲突)
    const styleFragment = this.buildStyleHintFragment(body.styleHint);
    // 画风素材子分类系统提示词（头像/形象照多视图/场景/道具 各有独立的一段）
    const styleSystemFragment = this.buildStyleSystemFragment(
      body.styleSystemPrompt,
    );
    // 有画风锚点时：剥离描述末尾的风格尾缀（它是上一次画风的产物，见 stripStyleTail）
    const rawImagePrompt = styleFragment
      ? this.stripStyleTail(sanitizeUserPrompt(body.imagePrompt, '全身照提示词'))
      : sanitizeUserPrompt(body.imagePrompt, '全身照提示词');
    const userImagePrompt = kind !== 'photo'
      ? this.stripPhotorealisticAnchors(rawImagePrompt)
      : rawImagePrompt;
    const prompt = `${this.joinPromptParts(
      basePrompt,
      userImagePrompt,
      styleSystemFragment,
      styleFragment,
    )}${note}`;
    return {
      prompt,
      negativePrompt:
        loadNegativePrompts().views ||
        'blurry, low quality, deformed, ugly, extra limbs, dislocated, cropped, partial body, close-up, portrait, different outfit, inconsistent character, airbrushed skin, plastic skin, over-beautified, over-sharpened',
      referenceImages,
      aspectRatio: body.aspectRatio,
      // 尺寸信号：档位派生的宽高 + 档位本身。
      // ⚠️ 不下发的话，厂商层拿不到任何尺寸信号：
      //   - ComfyUI：没有显式宽高 ⇒ 走画幅基准表的 540p 档（960×544）
      //     ⇒ 实测多视图只出 980px（选了 4K 也形同虚设）
      //   - 火山等「按像素选档」的厂商：没有宽高 ⇒ 只能按默认 1:1 选档 ⇒ 比例也错
      ...this.deriveTierSize(body.aspectRatio, body.resolution),
    };
  }

  /**
   * 档位 → 宽高（业务层唯一的尺寸派生口径）
   * 未传档位 ⇒ 历史口径（长边 2048）
   */
  private deriveTierSize(
    aspectRatio?: string,
    resolution?: string,
  ): { width: number; height: number; resolution?: string } {
    const ratio = aspectRatio || '16:9';
    const longSide =
      imageResolutionLongSide(resolution) ?? DEFAULT_IMAGE_LONG_SIDE;
    const { width, height } = deriveImageDimensions(ratio, longSide);
    return { width, height, resolution };
  }

  /** 重生成单张全身照/形象照规格 */
  buildRegenerateGenerationSpec(body: RegenerateViewRequest, index: number): {
    prompt: string;
    negativePrompt: string;
    aspectRatio?: string;
    /** 按交付档位派生的宽高（给厂商层当尺寸信号） */
    width: number;
    height: number;
    /** 交付分辨率档位（业务语义 2k/4k） */
    resolution?: string;
  } {
    const modelId = body.model || this.getDefaultImageModelId();
    // 渲染风格判定一次算好:模板段选择与写实锚点剥离共用同一信号
    // ⚠️ styleHint 参与渲染方式判定（2026-11-21 复审 M2）——见 buildViewsGenerationSpec 的说明
    const kind = this.detectRenderKind(
      body.globalPrompt,
      body.imagePrompt,
      body.styleHint,
    );
    // 按厂商标准化:无负面词通道的厂商(ComfyUI/阿里云部分变体)先剔除模板内嵌负面词行
    // 动漫项目切平行段（写实"毛孔/原相机"硬约束在 2D 段换赛璐璐平涂、3D 段换卡通渲染要求）
    const basePrompt = this.stripInlineNegativeFromTemplate(
      this.pickTemplate('REGENERATE', kind).replace('{{variation}}', String(index + 1)),
      modelId,
    );
    // 重生成场景无头像可参:纯无脸+构图硬约束
    const note = buildFacelessViewsNote(
      false,
      this.modelMetadataService.getReferenceNoteStyle(modelId),
    );
    // ⚠️ 画风片段必须进重生成提示词（2026-11-21 复审 M2）：
    //   重生成链路此前**完全没有**画风锚（既没进渲染方式判定，也没进提示词片段）
    //   ⇒ 同一角色的「首次生成」是三渲二、「重新生成」出写实真人（一个角色两种画风）。
    const styleFragment = this.buildStyleHintFragment(body.styleHint);
    // 画风素材子分类系统提示词（头像/形象照多视图/场景/道具 各有独立的一段）
    const styleSystemFragment = this.buildStyleSystemFragment(
      body.styleSystemPrompt,
    );
    const rawUserImagePrompt = sanitizeUserPrompt(
      body.imagePrompt,
      '重新生成提示词',
    );
    // 有画风锚点时：剥离描述末尾的风格尾缀（它是上一次画风的产物，见 stripStyleTail）
    const userImagePrompt = styleFragment
      ? this.stripStyleTail(rawUserImagePrompt)
      : rawUserImagePrompt;
    // 2026-10-22 起并入 globalPrompt（era.globalPrompt 画风词 + step1 子风格/画风 hint）：
    // 历史决策"不拼全局词防污染纯背景"废止——现 globalPrompt 已是画风锚（含"人物动漫写实化"类词），
    // 槽位 prompt（形象照契约）为纯服装描述，无风格词，缺此兜底则重生成出片脱离全片画风。
    // 空串时与旧拼接逐字节等价（旧项目/instant 零影响）。
    const globalPrompt = (body.globalPrompt || '').trim();
    // 动漫项目(2D/3D)对拼接进 prompt 的两段都剥离存量写实锚点(检测信号在剥离前已判定完毕)
    const safeGlobalPrompt = kind !== 'photo' ? this.stripPhotorealisticAnchors(globalPrompt) : globalPrompt;
    const safeUserImagePrompt = kind !== 'photo'
      ? this.stripPhotorealisticAnchors(userImagePrompt)
      : userImagePrompt;
    // 画风片段置尾（权重最高）：模板 → 用户描述 → globalPrompt → **画风锚** → 硬约束尾注
    const prompt = this.joinPromptParts(
      basePrompt,
      safeGlobalPrompt,
      safeUserImagePrompt,
      styleSystemFragment,
      styleFragment,
    ) + note;
    return {
      prompt,
      negativePrompt:
        loadNegativePrompts().regenerateView ||
        'blurry, low quality, deformed, ugly, extra limbs, dislocated, cropped, partial body, close-up, portrait, airbrushed skin, plastic skin, over-beautified, over-sharpened',
      aspectRatio: body.aspectRatio,
      // 尺寸信号：与首次生成（多视图）同口径，否则重生成全身照也落到 540p 基准
      ...this.deriveTierSize(body.aspectRatio, body.resolution),
    };
  }

  /** 形象照生成规格（含比例派生尺寸） */
  buildPortraitGenerationSpec(body: GenerateCharacterPortraitRequest): {
    prompt: string;
    negativePrompt: string;
    referenceImages?: string[];
    aspectRatio: string;
    width: number;
    height: number;
    /** 交付分辨率档位（业务语义）：厂商按各自能力声明出图，不支持的自动降级 */
    resolution?: string;
  } {
    const aspectRatio = body.aspectRatio || '3:4';

    // 图片尺寸：长边按**交付档位**取（4K → 4096），短边按比例派生。
    // 未传档位时保持历史口径（长边 2048），非目标路径零改动。
    // 厂商侧仍以 aspectRatio 为准解析实际 size；width/height 是给「按像素选档」的
    // 厂商（火山 seedream 等）用的兜底信号，不支持的厂商在自己的适配器里降级。
    const MAX_SIDE =
      imageResolutionLongSide(body.resolution) ?? DEFAULT_IMAGE_LONG_SIDE;
    const { width, height } = deriveImageDimensions(aspectRatio, MAX_SIDE);

    // 加载短剧角色形象图系统提示词
    // 按厂商标准化:无负面词通道的厂商(ComfyUI/阿里云部分变体)先剔除模板内嵌负面词行
    // 动漫项目切平行模板（写实硬约束→2D 赛璐璐 / 3D 卡通渲染质感要求）
    const portraitModelId = body.model || this.getDefaultImageModelId();
    // 渲染风格判定一次算好:模板文件选择与写实锚点剥离共用同一信号
    // ⚠️ styleHint 参与渲染方式判定（2026-11-21 复审 M2）——见 buildViewsGenerationSpec 的说明
    const kind = this.detectRenderKind(
      body.globalPrompt,
      body.portraitPrompt,
      body.styleHint,
    );
    const systemPrompt = this.stripInlineNegativeFromTemplate(
      this.pickPortraitPrompt('CHARACTER_PORTRAIT', kind),
      portraitModelId,
    );
    // 纯文生图厂商(ComfyUI qwen-image-t2i)消费不了参考图:同步裁剪参考图,
    // 否则 adapter 静默丢弃图、提示词却还在引用「图1」,输出不可控
    const refCapable = this.canConsumeReferenceImage(portraitModelId);
    const referenceImages = refCapable
      ? this.buildViewReferenceImages(body.avatarUrl)
      : undefined;
    if (body.avatarUrl && !refCapable) {
      console.log(`[CharactersService] 模型 ${portraitModelId} 不支持参考图,已裁剪头像参考(纯文生图)`);
    }
    const note = buildFacelessViewsNote(
      !!referenceImages,
      this.modelMetadataService.getReferenceNoteStyle(portraitModelId),
    );
    const styleFragment = this.buildStyleHintFragment(body.styleHint);
    // 画风素材子分类系统提示词（头像/形象照多视图/场景/道具 各有独立的一段）
    const styleSystemFragment = this.buildStyleSystemFragment(
      body.styleSystemPrompt,
    );
    const userPortraitPrompt = sanitizeUserPrompt(
      body.portraitPrompt,
      '形象图提示词',
    );
    // 有画风锚点时：剥离描述末尾的风格尾缀（见 stripStyleTail）
    const safeUserPortraitPromptBase = styleFragment
      ? this.stripStyleTail(userPortraitPrompt)
      : userPortraitPrompt;
    // 与多视图(buildViewsGenerationSpec)对齐：globalPrompt 仅作 detectRenderKind 画风
    // 检测信号(L506 不变)，不拼入最终 prompt——2026-10-22 "画风锚拼入"决策废止：
    // 跨时代变体角色（复制出的现代角色+古装项目 era）会被时代词污染
    // （实测"黑西装"vs"长袍襦裙"冲突、出图混乱），用户输入词即唯一事实源
    const safeUserPortraitPrompt = kind !== 'photo'
      ? this.stripPhotorealisticAnchors(safeUserPortraitPromptBase)
      : safeUserPortraitPromptBase;
    const prompt = `${this.joinPromptParts(
      systemPrompt,
      safeUserPortraitPrompt,
      styleSystemFragment,
      styleFragment,
    )}${note}`;

    return {
      prompt,
      negativePrompt: this.loadPortraitPrompt('CHARACTER_PORTRAIT_NEGATIVE'),
      referenceImages,
      aspectRatio,
      width,
      height,
      resolution: body.resolution,
    };
  }

  async generateAvatar(
    id: string,
    body: GenerateAvatarRequest,
    memberId?: number,
    projectId?: string,
  ): Promise<GenerateAvatarResponse> {
    console.log(
      `[API] POST /api/creator/character/${id}/avatar - 模型: ${body.model || 'SDXL'}, 角色ID: ${id}`,
    );

    const modelId = body.model || 'SDXL';
    const avatarPrompt = sanitizeUserPrompt(body.avatarPrompt, '头像提示词');
    // 全局设定（globalPrompt）来自剧本解析时 LLM 生成的"全局画面风格"，
    // 含场景/情绪/氛围词汇，不适合拼接到头像（要求纯白背景、面部特写），
    // 故此处忽略 globalPrompt，只拼接 systemPrompt + avatarPrompt。
    const avatarUrls: string[] = [];
    const avatarAssetIds: string[] = [];
    // 参考头像（可选）：年龄变体头像等需要与主头像保持面部一致的场景使用
    // 纯文生图厂商消费不了参考图（adapter 静默丢弃），这里按能力裁剪并记日志
    const refCapable = this.canConsumeReferenceImage(modelId);
    const referenceAvatarUrl =
      refCapable && body.referenceAvatarUrl
        ? body.referenceAvatarUrl
        : undefined;
    if (body.referenceAvatarUrl && !refCapable) {
      console.log(
        `[CharactersService] 模型 ${modelId} 不支持参考图,头像生成已裁剪参考头像(纯文生图)`,
      );
    }
    if (referenceAvatarUrl) {
      console.log(
        `[CharactersService] 头像生成使用参考头像: ${referenceAvatarUrl}`,
      );
    }

    try {
      // 动漫项目切平行段(2D→AVATAR_ANIME / 3D→AVATAR_3D)。检测信号=avatarPrompt(解析
      // 注入的画风尾缀)+globalPrompt(era+step1 hint,前端已传)——双信号防"角色提示词未
      // 重解析、尾缀缺失"时误走写实段。globalPrompt 仅作检测信号,仍不拼入 prompt
      // (2026-10-22 决策不变,纯面部特写不混装束/场景词)
      const kind = this.detectRenderKind(
        avatarPrompt,
        body.globalPrompt,
        body.styleHint,
      );
      const systemPrompt = this.pickTemplate('AVATAR', kind);
      // 用户输入优先：模板描述与用户的角色描述冲突时，以用户描述为准
      // 动漫项目(2D/3D)剥离存量写实锚点:旧解析写死的"写实摄影质感/真实皮肤纹理/自然毛孔"尾缀
      // 与动漫模板的"严禁照片质感"直接冲突,不剥离则模板切了也会被拉回写实
      // 画风片段（纯风格词）：此前画风随 globalPrompt 被丢弃，头像只拿到通用模板段，
      // 出的是"通用模板质感"而非所选画风（2026-11-14 用户实测）
      const styleFragment = this.buildStyleHintFragment(body.styleHint);
      // 画风素材子分类系统提示词（头像段：画风相关的头饰、耳饰、帽冠）
      const styleSystemFragment = this.buildStyleSystemFragment(
        body.styleSystemPrompt,
      );
      // 有画风锚点时：剥离描述末尾的风格尾缀（它是上一次画风的产物，见 stripStyleTail）
      const avatarPromptBase = styleFragment
        ? this.stripStyleTail(avatarPrompt)
        : avatarPrompt;
      const effectiveAvatarPrompt = kind !== 'photo'
        ? this.stripPhotorealisticAnchors(avatarPromptBase)
        : avatarPromptBase;
      // 尾注：有画风锚点用显式三优先级版本；无画风锚点（instant/无画风项目）保持原
      // IMAGE_USER_PRIORITY_NOTE 原文，非目标路径零改动
      const priorityNote = styleFragment
        ? CharactersService.CHARACTER_STYLE_PRIORITY_NOTE
        : IMAGE_USER_PRIORITY_NOTE;
      const finalPrompt = `${this.joinPromptParts(
        systemPrompt,
        effectiveAvatarPrompt,
        styleSystemFragment,
        styleFragment,
      )}${priorityNote}`;
      console.log(
        `[CharactersService] 头像生成提示词: 模板=${kind === 'anime3d_cel' ? 'AVATAR_3D_CEL' : kind === 'anime3d' ? 'AVATAR_3D' : kind === 'anime2d' ? 'AVATAR_ANIME' : kind === 'painting' ? 'AVATAR_PAINTING' : 'AVATAR'} 画风片段=${styleFragment ? `${styleFragment.length}字` : '无'} prompt=${finalPrompt}`,
      );

      // 长边按交付档位取（未传档位 ⇒ 历史口径 2048）
      const longSide =
        imageResolutionLongSide(body.resolution) ?? DEFAULT_IMAGE_LONG_SIDE;

      for (let i = 0; i < 1; i++) {
        const request: ImageProcessingRequest = {
          modelId,
          type: ImageProcessingType.GENERATION,
          data: {
            modelId,
            prompt: finalPrompt,
            negativePrompt:
              loadNegativePrompts().avatar ||
              '模糊, 低质量, 变形, 丑陋, 侧面, 背影, 裁切, 遮挡, 暗光, 杂乱背景, 磨皮, 过度美颜, 塑料感皮肤, 过度锐化',
            // 交付档位：厂商按各自 model.json 能力声明出图
            // （支持 4K 的出 4K，不支持的自动降级到自身最高档）；
            // 未传档位时按历史口径出 2048²（非目标路径零改动）
            resolution: body.resolution,
            // 头像恒为 1:1（正方形大头照）：显式声明比例。
            // ⚠️ 不声明的话，厂商层在「清空宽高改走画幅基准表」的分支里会回落
            //   默认 16:9 ⇒ 头像出成横图（批量 1:1 / 单个 16:9 的根因）。
            aspectRatio: AVATAR_ASPECT_RATIO,
            width: longSide,
            height: longSide,
            numImages: 1,
            referenceImage: referenceAvatarUrl,
            parameters: {
              steps: 30,
              cfgScale: 7.5,
              seed: Math.floor(Math.random() * 1000000),
            },
          } as ImageGenerationRequest,
          memberId,
          projectType: 'drama',
          projectId,
          assetType: 'character_image',
          episodeNumber: body.episodeNumber,
          overwriteAssetId: body.overwriteAssetId,
        };

        const result = await this.imageProcessingService.process(request);
        if (result.images && result.images.length > 0) {
          avatarUrls.push(result.images[0]);
          if (result.assetIds && result.assetIds[0]) {
            avatarAssetIds.push(result.assetIds[0]);
          }
        } else {
          throw new Error('图片生成失败，未返回图片');
        }
      }

      return {
        success: true,
        data: {
          avatarUrls,
          avatarAssetIds,
        },
      };
    } catch (error) {
      console.error(`[CharactersService] 生成头像失败:`, error);
      // 必须抛出让调用方感知失败：若返回 success:false 空数组，
      // 队列处理器会无条件包装成 success:true（ai-job.processor），
      // 前端拿到空头像列表静默跳过并移除任务，用户看不到失败原因
      throw error;
    }
  }

  async generateViews(
    id: string,
    body: GenerateViewsRequest,
    memberId?: number,
    projectId?: string,
  ): Promise<GenerateViewsResponse> {
    console.log(
      `[API] POST /api/creator/character/${id}/views - 模型: ${body.model || 'SDXL'}, 角色ID: ${id}`,
    );
    console.log(`[API] 参考头像: ${body.referenceAvatarUrl || '无'}(输出无脸,仅取头部轮廓/发型/体型一致性)`);

    const modelId = body.model || this.getDefaultImageModelId();
    const referenceAvatarUrl = body.referenceAvatarUrl;
    const imagePrompt = body.imagePrompt || '';

    try {
      console.log('[CharactersService] 生成1张人物三视图设定图');

      const spec = this.buildViewsGenerationSpec(body);
      const prompt = spec.prompt;
      console.log(`[CharactersService] 三视图生成提示词: 画风片段=${body.styleHint ? `${body.styleHint.length}字` : '无'} ${prompt}`);

      const request: ImageProcessingRequest = {
        modelId,
        type: ImageProcessingType.GENERATION,
        data: {
          modelId,
          prompt,
          negativePrompt: spec.negativePrompt,
          aspectRatio: spec.aspectRatio,
          // 交付档位 + 按档位派生的宽高：⚠️ 必须一起下发，否则厂商层拿不到尺寸信号
          //   - ComfyUI：没有显式宽高 ⇒ 走画幅基准表的 540p 档（960×544）
          //     ⇒ 实测多视图只出 980px（4K 档形同虚设）
          //   - 火山等「按像素选档」的厂商：没有宽高 ⇒ 只能按默认 1:1 选档 ⇒ 比例也错
          resolution: spec.resolution,
          width: spec.width,
          height: spec.height,
          referenceImages: spec.referenceImages,
          numImages: 1,
          parameters: {
            steps: 30,
            cfgScale: 7.5,
            seed: Math.floor(Math.random() * 1000000),
          },
        } as ImageGenerationRequest,
        memberId,
        projectType: 'drama',
        projectId,
        assetType: 'character_image',
        episodeNumber: body.episodeNumber,
      };

      const result = await this.imageProcessingService.process(request);

      console.log(
        `[CharactersService] API返回 ${result.images?.length || 0} 张图片`,
      );

      if (result.images && result.images.length > 0) {
        console.log(`[CharactersService] 三视图URL:`, result.images[0]);
        return {
          success: true,
          data: {
            fullBodyUrls: [result.images[0]],
            fullBodyAssetIds: result.assetIds?.[0] ? [result.assetIds[0]] : [],
          },
        };
      } else {
        console.warn(`[CharactersService] 调用未收到图片`);
        throw new Error('图片生成失败，未返回图片');
      }
    } catch (error) {
      console.error(`[CharactersService] 生成全身照失败:`, error);
      // 抛出让队列处理器感知失败（返回 success:false 会被包装成 success:true 吞掉）
      throw error;
    }
  }

  async regenerateView(
    characterId: string,
    index: string,
    body: RegenerateViewRequest,
    memberId?: number,
    projectId?: string,
  ): Promise<RegenerateViewResponse> {
    const idx = parseInt(index, 10);
    console.log(
      `[API] POST /api/creator/character/${characterId}/fullbody/${idx} - 模型: ${body.model || 'SDXL'}`,
    );

    const modelId = body.model || this.getDefaultImageModelId();

    try {
      const spec = this.buildRegenerateGenerationSpec(body, idx);
      const prompt = spec.prompt;
      console.log(`[CharactersService] 重新生成全身照提示词: ${prompt}`);

      const request: ImageProcessingRequest = {
        modelId,
        type: ImageProcessingType.GENERATION,
        data: {
          modelId,
          prompt,
          negativePrompt: spec.negativePrompt,
          aspectRatio: spec.aspectRatio,
          // 交付档位 + 按档位派生的宽高（与首次生成同口径，否则落到 540p 基准）
          resolution: spec.resolution,
          width: spec.width,
          height: spec.height,
          numImages: 1,
          parameters: {
            steps: 30,
            cfgScale: 7.5,
            seed: Math.floor(Math.random() * 1000000),
          },
        } as ImageGenerationRequest,
        memberId,
        projectType: 'drama',
        projectId,
        assetType: 'character_image',
        episodeNumber: body.episodeNumber,
        overwriteAssetId: body.overwriteAssetId,
      };

      const result = await this.imageProcessingService.process(request);
      if (result.images && result.images.length > 0) {
        return {
          success: true,
          data: {
            imageUrl: result.images[0],
            imageAssetId: result.assetIds?.[0],
            index: idx,
          },
        };
      } else {
        throw new Error('图片生成失败，未返回图片');
      }
    } catch (error) {
      console.error(`[CharactersService] 重新生成全身照失败:`, error);
      // 抛出让队列处理器感知失败（返回 success:false 会被包装成 success:true 吞掉）
      throw error;
    }
  }

  async expandView(
    id: string,
    body: ExpandViewRequest,
    req: Request,
  ): Promise<ExpandViewResponse> {
    console.log(
      `[API] POST /api/creator/character/${id}/expand-view - 角色ID: ${id}`,
    );
    console.log(`[API] 参考三视图: ${body.referenceImageUrl}`);

    const referenceImageUrl = body.referenceImageUrl;
    const expandPrompt = body.expandPrompt || '';

    try {
      const protocol =
        (req.headers['x-forwarded-proto'] as string) || req.protocol;
      const host =
        (req.headers['x-forwarded-host'] as string) || req.get('host');
      const baseUrl = `${protocol}://${host}`;

      const result = await this.volcEngineOutpaintService.outpaint(
        referenceImageUrl,
        expandPrompt,
        baseUrl,
      );

      if (result.success) {
        return {
          success: true,
          data: { imageUrl: result.imageUrl },
        };
      } else {
        throw new Error(result.error || '扩图失败');
      }
    } catch (error) {
      console.error(`[CharactersService] 扩图失败:`, error);
      // 抛出让队列处理器感知失败（返回 success:false 会被包装成 success:true 吞掉）
      throw error;
    }
  }

  async generatePortrait(
    id: string,
    body: GenerateCharacterPortraitRequest,
    memberId?: number,
    projectId?: string,
  ): Promise<GenerateCharacterPortraitResponse> {
    console.log(
      `[API] POST /api/creator/character/${id}/portrait - 模型: ${body.model || '默认'}, 角色ID: ${id}`,
    );

    const modelId = body.model || this.getDefaultImageModelId();
    const portraitPrompt = body.portraitPrompt;
    // globalPrompt 不再并入最终提示词（与多视图对齐，见 buildPortraitGenerationSpec 注释）；
    // 此处仅保留 avatarUrl 取值，spec 单点组装
    const avatarUrl = body.avatarUrl;
    const count = body.count || 1;

    // 规格（prompt/参考图/尺寸）单点：真实生成与请求预览共用
    const spec = this.buildPortraitGenerationSpec(body);
    const finalPrompt = spec.prompt;

    const portraitUrls: string[] = [];

    try {
      console.log(`[CharactersService] 形象图生成提示词: 画风片段=${body.styleHint ? `${body.styleHint.length}字` : '无'} ${finalPrompt}`);
      // 无脸模式:形象照不使用头像参考
      void avatarUrl;
      console.log(
        `[CharactersService] 画面比例: ${spec.aspectRatio} -> ${spec.width}x${spec.height}`,
      );

      const request: ImageProcessingRequest = {
        modelId,
        type: ImageProcessingType.GENERATION,
        data: {
          modelId,
          prompt: finalPrompt,
          negativePrompt: spec.negativePrompt,
          // 比例语义透传（适配器优先用 aspectRatio，width/height 供旧厂商兼容）
          aspectRatio: spec.aspectRatio,
          // 交付档位：厂商按各自 model.json 能力声明出图（支持 4K 的出 4K，
          // 不支持的自动降级到自身最高档）
          resolution: spec.resolution,
          width: spec.width,
          height: spec.height,
          referenceImages: spec.referenceImages,
          numImages: count,
          parameters: {
            steps: 30,
            cfgScale: 7.5,
            seed: Math.floor(Math.random() * 1000000),
          },
        } as ImageGenerationRequest,
        memberId,
        projectType: 'drama',
        projectId,
        assetType: 'character_image',
        episodeNumber: body.episodeNumber,
        overwriteAssetId: body.overwriteAssetId,
        // 关键修复：形象照必须创建 image_asset 行（createAssets 默认 true）。
        // 此前显式置 false 导致 assetId 为空，刷新后 hydrateCharacterImages 无法还原 URL，
        // 形象照全部丢失（多视图/头像均默认 true，故正常）。
      };

      const result = await this.imageProcessingService.process(request);
      const portraitAssetIds: string[] = [];
      if (result.images && result.images.length > 0) {
        portraitUrls.push(...result.images);
        if (result.assetIds) {
          portraitAssetIds.push(...result.assetIds);
        }
      } else {
        throw new Error('图片生成失败，未返回图片');
      }

      return {
        success: true,
        data: {
          portraitUrls,
          portraitAssetIds,
        },
      };
    } catch (error: any) {
      console.error(`[CharactersService] 生成形象图失败:`, error);
      // 抛出让队列处理器感知失败（返回 success:false 会被包装成 success:true 吞掉）
      throw error;
    }
  }

  private loadPortraitPrompt(promptName: string): string {
    const srcPath = path.join(
      process.cwd(),
      'src/assets/prompts/drama/instant',
      `${promptName}.md`,
    );
    const distPath = path.join(
      process.cwd(),
      'dist/assets/prompts/drama/instant',
      `${promptName}.md`,
    );
    const filePath = fs.existsSync(srcPath) ? srcPath : distPath;

    if (!fs.existsSync(filePath)) {
      console.error(`[CharactersService] 提示词文件不存在: ${filePath}`);
      return '';
    }

    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split('\n');
    const bodyLines: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('# ')) continue;
      bodyLines.push(line);
    }
    return bodyLines.join('\n').trim();
  }
}
