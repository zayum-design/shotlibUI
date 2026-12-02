import { Injectable } from '@nestjs/common';
import type { Request } from 'express';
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
  CHARACTER_SHEET_LAYOUT_AVATAR_EXPRESSIONS,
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

/* ============================ 角色设定图版式（2026-11-27） ============================ */
/**
 * 新版式（avatar_expressions）＝「头像 + 四格表情 + 三视图」单图人物设定图：
 * - 左栏约占画面宽度三分之一，上下等分：上格为参考头像的正面头肩特写（占左栏高度二分之一），
 *   下格为 2×2 四宫格的四种表情头像（各带中文表情名标注）；
 * - 右栏约占三分之二：正面/侧面/背面三个全身视图，脸部**透明挖空透出背景**
 *   （区别于经典版式的肤色人台无脸）。
 *
 * 由后端 env `CHARACTER_SHEET_REF` 总闸控制（isCharacterSheetRefEnabled + 前端经
 * sheet-ref-enabled 接口拿到开关后才携带 sheetLayout 字段）；
 * 无参考头像（纯文生图模型）时后端自动回退经典版式，提示词逐字节不变。
 * 前端以响应回传的 sheetLayout 为准给图片打 `sheetAssetId` 标记（参考侧按标记决定是否免交头像）。
 */

/** 四格表情固定组合（顺序：左上/右上/左下/右下）。改动须同步 subjectManifest 的表情语义与 update 文档 */
const SHEET_EXPRESSIONS = ['微笑', '愤怒', '悲伤', '惊讶'] as const;

/** 表情四宫格格位（与 SHEET_EXPRESSIONS 顺序一致） */
const SHEET_GRID_POSITIONS = ['左上', '右上', '左下', '右下'] as const;

function sheetExpressionGridText(): string {
  return SHEET_EXPRESSIONS.map((e, i) => `${SHEET_GRID_POSITIONS[i]}「${e}」`).join('、');
}

function sheetExpressionGridTextEn(): string {
  const en = ['smile', 'anger', 'sadness', 'surprise'];
  return SHEET_EXPRESSIONS.map((e, i) => `「${e}」(${en[i]})`).join(', ');
}

/**
 * 设定图版式尾注（拼在 prompt 最末，指令权重最高，与经典版式 buildFacelessViewsNote 同位）。
 *
 * hasAvatar 时按供应商 referenceNoteStyle 生成参考图说明：
 * - indexed(方舟 seedream / 通义 qwen-image):「图1」序号引用
 * - natural(Gemini/GPT/Grok 系):自然语言描述
 */
function buildCharacterSheetNote(
  hasAvatar: boolean,
  style: 'indexed' | 'natural',
): string {
  const useIndexed = hasAvatar && style === 'indexed';
  const avatarNote = hasAvatar
    ? useIndexed
      ? '参考图说明：图1为该角色的头像。'
      : '参考图说明：参考图为该角色的头像。'
    : '';
  const headSource = useIndexed ? '图1头像' : '参考头像';
  const sameFace = useIndexed
    ? '（与图1同一张脸、同一发型）'
    : '（与参考头像同一张脸、同一发型）';
  return (
    `。${avatarNote}(以上服装与外观描述如有冲突，以用户描述为准)` +
    '构图硬性要求（优先级最高，覆盖前文一切冲突）：单张图为左右两栏的人物设定图。' +
    '左栏约占画面宽度三分之一，上下等分为两格：' +
    `上格为${headSource}的正面头肩特写，五官、发型、妆容与${headSource}完全一致，表情平静，占左栏高度的二分之一；` +
    `下格为 2×2 四宫格，四格均为同一人物的正面头部特写${sameFace}，表情依次为 ${sheetExpressionGridText()}，` +
    '每格正下方用清晰准确的中文标注对应表情名。' +
    '右栏约占画面宽度三分之二：同一人物从左至右并排的 正面、侧面、背面 三个全身视图，等高、通栏、间距均匀；' +
    '这三个全身视图的脸部做挖空处理——面部区域不绘制任何五官与肤色，直接透明透出背景（与背景同色），' +
    '仅保留发型与头部外轮廓，挖空只作用于右栏三个全身视图。' +
    '左栏头像、四格表情与右栏三视图必须是同一人物（同一脸型、发型、体型与服装）；' +
    '若前文出现多套服装，三个视图统一采用第一套；' +
    '除四格表情名称外，画面内不得出现任何其他文字；' +
    '严禁出现与参考头像不同的其他人物'
  );
}

/**
 * 中文模板（FULLBODY / CHARACTER_PORTRAIT 家族）的设定图版式行改写。
 *
 * 设计（二次核查定案）：**不改 15 段既有模板**——经典版式必须逐字节不变（开关关闭的
 * 老调用方/instant 依赖它们）。新版式由本函数按行首锚点改写派生：
 * - 锚点=行首前缀（生成目标/三视图组成/面部要求/一致性要求/画面规范），
 *   对 5 种渲染风格（photo/anime2d/anime3d/anime3d_cel/painting）× 3 个家族通用；
 * - 任一锚点缺失 ⇒ 返回 null（调用方回退经典版式），
 *   `characters.service.sheet-layout.spec.ts` 的基线断言保证锚点漂移立即暴露。
 */
function rewriteChineseSheetLayout(template: string): string | null {
  const out: string[] = [];
  const hit = { goal: false, views: false, faceless: false, consistency: false, canvas: false };
  for (const rawLine of template.split('\n')) {
    const t = rawLine.trim();
    if (t.startsWith('生成目标：')) {
      hit.goal = true;
      out.push(
        t.replace(/(人物|角色形象)三视图设定图/, '人物设定图（左侧头像与四格表情＋右侧三视图）'),
      );
      out.push(
        '版式要求：左栏为参考头像与 2×2 四格表情（均带五官），右栏为正面、侧面、背面三个全身视图（脸部透明挖空）。',
      );
      continue;
    }
    if (t.startsWith('三视图组成：')) {
      hit.views = true;
      out.push(
        '版式组成：单张图分左右两栏。左栏约占画面宽度三分之一，上下等分为两格——' +
          '上格为该角色头像的正面头肩特写（五官、发型、妆容与参考头像完全一致，表情平静），占左栏高度的二分之一；' +
          `下格为 2×2 四宫格，四格均为同一人物的正面头部特写（同一张脸、同一发型），表情依次为 ${sheetExpressionGridText()}，` +
          '每格正下方用清晰准确的中文标注对应表情名。' +
          '右栏约占画面宽度三分之二：同一人物从左至右并排的 正面、侧面、背面 三个全身视图，等高、通栏、间距均匀。' +
          '必须全身照，脚部/鞋履按角色设定自然呈现（允许赤脚）。',
      );
      continue;
    }
    if (t.startsWith('面部要求')) {
      hit.faceless = true;
      out.push(
        '面部要求（右栏三视图脸部挖空）：右栏三个全身视图的脸部一律做挖空处理——' +
          '面部区域不绘制任何五官与肤色，直接透明透出背景（与背景同色），仅保留发型与头部外轮廓，' +
          '严禁在三视图上绘制具体五官；左栏头像与四格表情为正常面部，五官清晰、与参考头像保持一致。',
      );
      continue;
    }
    if (t.startsWith('一致性要求：')) {
      hit.consistency = true;
      out.push(
        '一致性要求：左栏头像、四格表情与右栏三个全身视图必须是同一人物，' +
          '体型、肤色、发型轮廓、身材比例、服装配饰必须 100% 统一，无透视畸变。',
      );
      continue;
    }
    if (t.startsWith('画面规范：')) {
      hit.canvas = true;
      out.push(
        '画面规范：统一光影、比例，左栏头像表情与右栏三视图纵向对齐，纯浅灰或纯白无缝背景，' +
          '无场景、无环境元素、除四格表情名称外无其他文字、无水印、无 UI 元素。',
      );
      continue;
    }
    out.push(rawLine);
  }
  if (Object.values(hit).some((v) => !v)) return null;
  return out.join('\n');
}

/**
 * 英文模板（REGENERATE 家族）的设定图版式段落改写。
 * 第一段整段是版式描述（各风格仅段尾 fidelity 句不同）⇒ 抽出 fidelity 句拼到新段尾；
 * `{{variation}}` 占位符保持原样返回，由调用方随后替换（与既有顺序一致）。
 */
function rewriteEnglishSheetLayout(template: string): string | null {
  const paragraphs = template.split('\n');
  const idx = paragraphs.findIndex((p) =>
    p.trim().startsWith('Character reference sheet in one image'),
  );
  if (idx < 0) return null;
  const fidelityMatch = paragraphs[idx].match(
    // photo 变体为 "Autorealistic body texture and outfit fidelity preserved."，
    // 其余为 "… body and outfit fidelity preserved." ⇒ 统一锚到 " fidelity preserved."
    /([A-Za-z0-9][A-Za-z0-9\s-]*? fidelity preserved\.)/,
  );
  if (!fidelityMatch) return null;
  paragraphs[idx] =
    'Character reference sheet in one image, split into two columns. ' +
    'Left column (about one third of the width, split vertically into two halves): ' +
    'the top half is a frontal head-and-shoulders portrait reproduced from the reference headshot — ' +
    'identical face, hairstyle and makeup, calm expression — occupying half of the left column height; ' +
    `the bottom half is a 2x2 grid of four frontal headshots of the same character showing four expressions — ${sheetExpressionGridTextEn()} — ` +
    'each captioned with its expression label in clear Chinese text directly beneath it. ' +
    'Right column (about two thirds of the width): the same character arranged left-to-right as ' +
    'front full-body view, side full-body view, back full-body view, equally spaced, aligned and spanning the full height; ' +
    'full body views must include feet/footwear. ' +
    'The faces of the three full-body views are CUT OUT: no facial features and no skin tone are drawn in the face area — ' +
    'the face region is transparent, showing the background through, with only the hairstyle and head silhouette kept; ' +
    'this cut-out applies only to the three full-body views, never to the left-column headshots. ' +
    'Pure light-gray seamless background, no scene environment. ' +
    'No text anywhere except the four expression labels. ' +
    `Variation {{variation}}. ${fidelityMatch[1]}`;
  return paragraphs.join('\n');
}

/** 与设定图左栏头像特写正面冲突的负面词（经典版式防特写用，新版式必须剔除） */
const SHEET_NEGATIVE_DENYLIST = new Set(['close-up', 'portrait', '特写', '大头照']);

function adaptNegativeForSheet(negativePrompt: string): string {
  if (!negativePrompt) return negativePrompt;
  return negativePrompt
    .split(',')
    .map((t) => t.trim())
    .filter((t) => !!t && !SHEET_NEGATIVE_DENYLIST.has(t.toLowerCase()))
    .join(', ');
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

  /**
   * 取构图规则骨架（PROMPTS.md 中性段，零画风词）。
   * 2026-11-27 架构改造：渲染态质感段退役，画风全部由剧本分解阶段写入提示词字段；
   * 本层只剩构图规则（纯白背景/三视图/无脸/姿态），前端可传 compositionPrompt 项目级覆盖。
   */
  private pickTemplate(baseKey: string): string {
    return this.prompts[baseKey] || '';
  }

  /** 取 instant 目录构图规则骨架文件（已中性化，仅 CHARACTER_PORTRAIT.md 单一真源） */
  private pickPortraitPrompt(baseName: string): string {
    return this.loadPortraitPrompt(baseName);
  }

  /* ============================ 设定图版式（2026-11-27） ============================ */

  /**
   * 角色设定图参考模式开关（后端 env：`CHARACTER_SHEET_REF`，默认关闭）。
   *
   * 开启后：① 出图侧接受前端请求的 `sheetLayout=avatar_expressions`（头像+四格表情+三视图新版式）；
   * ② 前端经 `GET /api/creator/character/sheet-ref-enabled` 拿到该开关，
   * 对新版式生成的设定图在全能参考/首尾帧只提交 1 张（面部/表情/装束取设定图不同区域，免交头像）。
   * 关闭（默认）⇒ 经典三视图版式 + 「头像+形象照」双参考，行为与开关上线前逐字节一致。
   * 读取 process.env 而非启动缓存：改 .env 重启后端即生效，无需重新构建前端。
   */
  isCharacterSheetRefEnabled(): boolean {
    const raw = (process.env.CHARACTER_SHEET_REF ?? '').trim().toLowerCase();
    return raw === 'true' || raw === '1' || raw === 'on';
  }

  /** 版式改写结果缓存（模板文本 → 改写产物；null=锚点缺失回退经典。模板启动时载入后不变） */
  private sheetTemplateCache = new Map<string, string | null>();

  /**
   * 判定本次生成是否走设定图版式。
   *
   * 条件（全部满足）：后端 env 总闸开启（CHARACTER_SHEET_REF）、请求携带
   * sheetLayout=avatar_expressions、确有参考头像（模型能消费参考图且传入了头像 URL）。
   * 任一不满足 ⇒ 回退经典三视图版式（提示词与改动前逐字节一致），响应不回传版式字段。
   */
  private resolveSheetLayout(
    requested: string | undefined,
    hasReferenceImage: boolean,
    logTag: string,
  ): boolean {
    if (!this.isCharacterSheetRefEnabled()) return false;
    if (requested !== CHARACTER_SHEET_LAYOUT_AVATAR_EXPRESSIONS) return false;
    if (!hasReferenceImage) {
      console.log(
        `[CharactersService] ${logTag}: 设定图版式缺参考头像（模型不支持参考图或未传头像），回退经典三视图版式`,
      );
      return false;
    }
    return true;
  }

  /**
   * 模板 → 设定图版式改写（chinese=FULLBODY/CHARACTER_PORTRAIT 家族，english=REGENERATE 家族）。
   * 锚点缺失时返回 null 并记错误日志——调用方必须回退经典版式且**不回传 sheetLayout**
   * （否则前端会把一张经典三视图误标成设定图 ⇒ 参考侧免交头像 ⇒ 丢面部参考）。
   */
  private applySheetLayoutTemplate(
    template: string,
    family: 'chinese' | 'english',
  ): string | null {
    const cached = this.sheetTemplateCache.get(template);
    if (cached !== undefined) return cached;
    const rewritten =
      family === 'chinese'
        ? rewriteChineseSheetLayout(template)
        : rewriteEnglishSheetLayout(template);
    this.sheetTemplateCache.set(template, rewritten);
    if (!rewritten) {
      console.error(
        `[CharactersService] 设定图版式改写失败：${family} 模板版式锚点缺失（模板可能被改动），回退经典版式`,
      );
    }
    return rewritten;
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
    /** 实际生效的设定图版式：仅新版式真正生效时返回（前端据此打 sheetAssetId 标记） */
    sheetLayout?: string;
  } {
    const modelId = body.model || this.getDefaultImageModelId();
    // 纯文生图厂商(ComfyUI qwen-image-t2i)消费不了参考图:同步裁剪参考图,
    // 否则 adapter 静默丢弃图、提示词却还在引用「图1」,输出不可控
    const refCapable = this.canConsumeReferenceImage(modelId);
    const referenceImages = refCapable
      ? this.buildViewReferenceImages(body.referenceAvatarUrl)
      : undefined;
    if (body.referenceAvatarUrl && !refCapable) {
      console.log(`[CharactersService] 模型 ${modelId} 不支持参考图,已裁剪头像参考(纯文生图)`);
    }
    const referenceNoteStyle = this.modelMetadataService.getReferenceNoteStyle(modelId);
    // 设定图版式判定（缺参考头像 ⇒ 回退经典版式，提示词逐字节不变）
    const sheetRequested = this.resolveSheetLayout(
      body.sheetLayout,
      !!referenceImages,
      '多视图',
    );
    // 两层拼装（2026-11-27 架构改造）：构图规则骨架（零画风词，可被前端 compositionPrompt
    // 项目级覆盖）+ 多视图提示词（分解时已由大模型写入多视图画风要求）。
    // 旧架构的渲染态检测/选段与画风注入逻辑退役（见 generateAvatar 注释）。
    // 按厂商标准化:无负面词通道的厂商(ComfyUI/阿里云部分变体)先剔除模板内嵌负面词行
    const classicTemplate = this.stripInlineNegativeFromTemplate(
      ((body.compositionPrompt || '').trim() || this.pickTemplate('FULLBODY')).replace(
        '{{variation}}',
        '1',
      ),
      modelId,
    );
    // 版式改写失败（锚点缺失）⇒ 回退经典且不回传版式（防前端把经典图误标成设定图）
    const sheetTemplate = sheetRequested
      ? this.applySheetLayoutTemplate(classicTemplate, 'chinese')
      : null;
    const sheetActive = sheetRequested && !!sheetTemplate;
    const basePrompt = sheetActive ? sheetTemplate! : classicTemplate;
    // 尾注：设定图构图硬约束 / 经典无脸三视图构图硬约束（末尾权重最高）
    const note = sheetActive
      ? buildCharacterSheetNote(!!referenceImages, referenceNoteStyle)
      : buildFacelessViewsNote(!!referenceImages, referenceNoteStyle);
    // 组装顺序:构图规则骨架 → 用户描述（含分解写入的画风） → 参考图说明+无脸+构图硬约束尾注
    const userImagePrompt = sanitizeUserPrompt(body.imagePrompt, '全身照提示词');
    const prompt = `${this.joinPromptParts(
      basePrompt,
      userImagePrompt,
    )}${note}`;
    const viewsNegative =
      loadNegativePrompts().views ||
      'blurry, low quality, deformed, ugly, extra limbs, dislocated, cropped, partial body, close-up, portrait, different outfit, inconsistent character, airbrushed skin, plastic skin, over-beautified, over-sharpened';
    return {
      prompt,
      // 设定图左栏为头像特写：负面词中的 close-up/portrait 会与左栏打架，必须剔除
      negativePrompt: sheetActive
        ? adaptNegativeForSheet(viewsNegative)
        : viewsNegative,
      referenceImages,
      aspectRatio: body.aspectRatio,
      // 尺寸信号：档位派生的宽高 + 档位本身。
      // ⚠️ 不下发的话，厂商层拿不到任何尺寸信号：
      //   - ComfyUI：没有显式宽高 ⇒ 走画幅基准表的 540p 档（960×544）
      //     ⇒ 实测多视图只出 980px（选了 4K 也形同虚设）
      //   - 火山等「按像素选档」的厂商：没有宽高 ⇒ 只能按默认 1:1 选档 ⇒ 比例也错
      ...this.deriveTierSize(body.aspectRatio, body.resolution),
      ...(sheetActive ? { sheetLayout: CHARACTER_SHEET_LAYOUT_AVATAR_EXPRESSIONS } : {}),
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
    /** 参考头像（可选）：设定图版式重新生成时左栏头像的复现来源 */
    referenceImages?: string[];
    aspectRatio?: string;
    /** 按交付档位派生的宽高（给厂商层当尺寸信号） */
    width: number;
    height: number;
    /** 交付分辨率档位（业务语义 2k/4k） */
    resolution?: string;
    /** 实际生效的设定图版式：仅新版式真正生效时返回（前端据此打 sheetAssetId 标记） */
    sheetLayout?: string;
  } {
    const modelId = body.model || this.getDefaultImageModelId();
    // 参考头像（2026-11-27）：设定图版式重新生成时左栏头像需要复现参考头像；
    // 不传或模型不支持参考图 ⇒ 无参考 ⇒ 设定图自动回退经典版式（经典路径 referenceImages 恒为 undefined，逐字节不变）
    const refCapable = this.canConsumeReferenceImage(modelId);
    const referenceImages =
      refCapable && body.referenceAvatarUrl ? [body.referenceAvatarUrl] : undefined;
    const referenceNoteStyle = this.modelMetadataService.getReferenceNoteStyle(modelId);
    const sheetRequested = this.resolveSheetLayout(
      body.sheetLayout,
      !!referenceImages,
      '重生成全身照',
    );
    // 两层拼装（2026-11-27 架构改造）：构图规则骨架 + 变体提示词（分解时已含画风）。
    // 旧架构按渲染态切平行段与画风注入逻辑退役（见 generateAvatar 注释）；
    // globalPrompt 不再拼入（新架构下它是时代/地域事实，时代词由分解写在提示词里，
    // 防跨时代变体的装束污染——回归 2026-10-22「不拼全局词」决策）。
    // 按厂商标准化:无负面词通道的厂商(ComfyUI/阿里云部分变体)先剔除模板内嵌负面词行
    const classicTemplate = this.stripInlineNegativeFromTemplate(
      (body.compositionPrompt || '').trim() || this.pickTemplate('REGENERATE'),
      modelId,
    );
    // 英文模板改写保留 {{variation}} 占位符，替换放在改写之后（与既有顺序一致）
    const sheetTemplate = sheetRequested
      ? this.applySheetLayoutTemplate(classicTemplate, 'english')
      : null;
    const sheetActive = sheetRequested && !!sheetTemplate;
    const basePrompt = (sheetActive ? sheetTemplate! : classicTemplate).replace(
      '{{variation}}',
      String(index + 1),
    );
    // 尾注：设定图构图硬约束 / 经典"重生成场景无头像可参:纯无脸+构图硬约束"
    const note = sheetActive
      ? buildCharacterSheetNote(!!referenceImages, referenceNoteStyle)
      : buildFacelessViewsNote(false, referenceNoteStyle);
    const userImagePrompt = sanitizeUserPrompt(
      body.imagePrompt,
      '重新生成提示词',
    );
    // 组装顺序:构图规则骨架 → 用户描述（含分解写入的画风） → 硬约束尾注
    const prompt = this.joinPromptParts(
      basePrompt,
      userImagePrompt,
    ) + note;
    const regenNegative =
      loadNegativePrompts().regenerateView ||
      'blurry, low quality, deformed, ugly, extra limbs, dislocated, cropped, partial body, close-up, portrait, airbrushed skin, plastic skin, over-beautified, over-sharpened';
    return {
      prompt,
      // 设定图左栏为头像特写：负面词中的 close-up/portrait 会与左栏打架，必须剔除
      negativePrompt: sheetActive
        ? adaptNegativeForSheet(regenNegative)
        : regenNegative,
      referenceImages,
      aspectRatio: body.aspectRatio,
      // 尺寸信号：与首次生成（多视图）同口径，否则重生成全身照也落到 540p 基准
      ...this.deriveTierSize(body.aspectRatio, body.resolution),
      ...(sheetActive ? { sheetLayout: CHARACTER_SHEET_LAYOUT_AVATAR_EXPRESSIONS } : {}),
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
    /** 实际生效的设定图版式：仅新版式真正生效时返回（前端据此打 sheetAssetId 标记） */
    sheetLayout?: string;
  } {
    const aspectRatio = body.aspectRatio || '3:4';

    // 图片尺寸：长边按**交付档位**取（4K → 4096），短边按比例派生。
    // 未传档位时保持历史口径（长边 2048），非目标路径零改动。
    // 厂商侧仍以 aspectRatio 为准解析实际 size；width/height 是给「按像素选档」的
    // 厂商（火山 seedream 等）用的兜底信号，不支持的厂商在自己的适配器里降级。
    const MAX_SIDE =
      imageResolutionLongSide(body.resolution) ?? DEFAULT_IMAGE_LONG_SIDE;
    const { width, height } = deriveImageDimensions(aspectRatio, MAX_SIDE);

    // 加载短剧角色形象图构图规则骨架（已中性化，零画风词）
    // 按厂商标准化:无负面词通道的厂商(ComfyUI/阿里云部分变体)先剔除模板内嵌负面词行
    // 两层拼装（2026-11-27 架构改造）：构图规则骨架（可被 compositionPrompt 覆盖）+ 形象照提示词
    const portraitModelId = body.model || this.getDefaultImageModelId();
    // 纯文生图厂商(ComfyUI qwen-image-t2i)消费不了参考图:同步裁剪参考图,
    // 否则 adapter 静默丢弃图、提示词却还在引用「图1」,输出不可控
    const refCapable = this.canConsumeReferenceImage(portraitModelId);
    const referenceImages = refCapable
      ? this.buildViewReferenceImages(body.avatarUrl)
      : undefined;
    if (body.avatarUrl && !refCapable) {
      console.log(`[CharactersService] 模型 ${portraitModelId} 不支持参考图,已裁剪头像参考(纯文生图)`);
    }
    const referenceNoteStyle = this.modelMetadataService.getReferenceNoteStyle(portraitModelId);
    const sheetRequested = this.resolveSheetLayout(
      body.sheetLayout,
      !!referenceImages,
      '形象照',
    );
    const classicSystemPrompt = this.stripInlineNegativeFromTemplate(
      (body.compositionPrompt || '').trim() ||
        this.pickPortraitPrompt('CHARACTER_PORTRAIT'),
      portraitModelId,
    );
    const sheetTemplate = sheetRequested
      ? this.applySheetLayoutTemplate(classicSystemPrompt, 'chinese')
      : null;
    const sheetActive = sheetRequested && !!sheetTemplate;
    const systemPrompt = sheetActive ? sheetTemplate! : classicSystemPrompt;
    const note = sheetActive
      ? buildCharacterSheetNote(!!referenceImages, referenceNoteStyle)
      : buildFacelessViewsNote(!!referenceImages, referenceNoteStyle);
    const userPortraitPrompt = sanitizeUserPrompt(
      body.portraitPrompt,
      '形象图提示词',
    );
    // 组装顺序:构图规则骨架 → 用户描述（含分解写入的画风） → 硬约束尾注；
    // globalPrompt 不拼入（防跨时代变体的时代词污染，与重生成同口径）
    const prompt = `${this.joinPromptParts(
      systemPrompt,
      userPortraitPrompt,
    )}${note}`;

    return {
      prompt,
      // 设定图左栏为头像特写：负面词中的「特写/大头照」会与左栏打架，必须剔除
      negativePrompt: sheetActive
        ? adaptNegativeForSheet(this.loadPortraitPrompt('CHARACTER_PORTRAIT_NEGATIVE'))
        : this.loadPortraitPrompt('CHARACTER_PORTRAIT_NEGATIVE'),
      referenceImages,
      aspectRatio,
      width,
      height,
      resolution: body.resolution,
      ...(sheetActive ? { sheetLayout: CHARACTER_SHEET_LAYOUT_AVATAR_EXPRESSIONS } : {}),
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
      // 两层拼装（2026-11-27 架构改造）：构图规则骨架（零画风词，可被前端 compositionPrompt
      // 项目级覆盖）+ 头像提示词（剧本分解时已由大模型写入头像画风要求，创作者可编辑）。
      // 旧架构的渲染态检测/选段、画风句置尾、子分类系统提示词、剥离逻辑全部退役——
      // 画风在提示词里是合法内容，不再剥离；系统提示词不再携带任何画风。
      const systemPrompt =
        (body.compositionPrompt || '').trim() || this.pickTemplate('AVATAR');
      const finalPrompt = this.joinPromptParts(systemPrompt, avatarPrompt);
      console.log(
        `[CharactersService] 头像生成提示词(两层): 构图规则=${systemPrompt.length}字${body.compositionPrompt ? '(项目覆盖)' : '(系统默认)'} prompt=${finalPrompt}`,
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
              '模糊, 低质量, 变形, 丑陋, 侧面, 背影, 裁切, 遮挡, 暗光, 杂乱背景, 磨皮, 过度美颜, 塑料感皮肤, 过度锐化, 衣服, 服装, 衣领, 领口, 肩膀, 露肩, 半身像',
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
            // 实际产出的设定图版式：前端据此给图片打 sheetAssetId 标记（参考侧免交头像的依据）
            ...(spec.sheetLayout ? { sheetLayout: spec.sheetLayout } : {}),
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
          // 设定图版式重新生成的参考头像（经典路径恒为 undefined，请求体逐字节不变）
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
            // 实际产出的设定图版式：前端据此给图片打 sheetAssetId 标记
            ...(spec.sheetLayout ? { sheetLayout: spec.sheetLayout } : {}),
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
          // 与 portraitUrls 下标对齐的实际产出版式：前端据此打 sheetAssetId 标记
          ...(spec.sheetLayout
            ? { portraitSheetLayouts: portraitUrls.map(() => spec.sheetLayout as string) }
            : {}),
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
