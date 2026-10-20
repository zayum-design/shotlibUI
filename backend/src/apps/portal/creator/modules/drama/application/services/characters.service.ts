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
} from '../dto/character.dto';
import {
  ImageProcessingType,
  ImageProcessingRequest,
  ImageGenerationRequest,
} from '@/shared/processing/dto/image-processing.dto';
import { IMAGE_USER_PRIORITY_NOTE } from '@/shared/ai/application/model-sdk.service';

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

  /** 三视图生成规格 */
  buildViewsGenerationSpec(body: GenerateViewsRequest): {
    prompt: string;
    negativePrompt: string;
    referenceImages?: string[];
    aspectRatio?: string;
  } {
    const modelId = body.model || this.getDefaultImageModelId();
    // 按厂商标准化:无负面词通道的厂商(ComfyUI/阿里云部分变体)先剔除模板内嵌负面词行
    const basePrompt = this.stripInlineNegativeFromTemplate(
      this.prompts['FULLBODY'].replace('{{variation}}', '1'),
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
    const userImagePrompt = sanitizeUserPrompt(body.imagePrompt, '全身照提示词');
    const prompt = userImagePrompt
      ? `${basePrompt}，${userImagePrompt}${note}`
      : `${basePrompt}${note}`;
    return {
      prompt,
      negativePrompt:
        loadNegativePrompts().views ||
        'blurry, low quality, deformed, ugly, extra limbs, dislocated, cropped, partial body, close-up, portrait, different outfit, inconsistent character, airbrushed skin, plastic skin, over-beautified, over-sharpened',
      referenceImages,
      aspectRatio: body.aspectRatio,
    };
  }

  /** 重生成单张全身照/形象照规格 */
  buildRegenerateGenerationSpec(body: RegenerateViewRequest, index: number): {
    prompt: string;
    negativePrompt: string;
    aspectRatio?: string;
  } {
    const modelId = body.model || this.getDefaultImageModelId();
    // 按厂商标准化:无负面词通道的厂商(ComfyUI/阿里云部分变体)先剔除模板内嵌负面词行
    const basePrompt = this.stripInlineNegativeFromTemplate(
      this.prompts['REGENERATE'].replace('{{variation}}', String(index + 1)),
      modelId,
    );
    // 重生成场景无头像可参:纯无脸+构图硬约束
    const note = buildFacelessViewsNote(
      false,
      this.modelMetadataService.getReferenceNoteStyle(modelId),
    );
    const userImagePrompt = sanitizeUserPrompt(body.imagePrompt, '重新生成提示词');
    return {
      prompt: userImagePrompt
        ? `${basePrompt}，${userImagePrompt}${note}`
        : `${basePrompt}${note}`,
      negativePrompt:
        loadNegativePrompts().regenerateView ||
        'blurry, low quality, deformed, ugly, extra limbs, dislocated, cropped, partial body, close-up, portrait, airbrushed skin, plastic skin, over-beautified, over-sharpened',
      aspectRatio: body.aspectRatio,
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
  } {
    const aspectRatio = body.aspectRatio || '3:4';

    // 计算图片尺寸（最长边 2048）
    const MAX_SIDE = 2048;
    const parts = aspectRatio.split(':').map(Number);
    let width = MAX_SIDE;
    let height = MAX_SIDE;
    if (parts.length === 2 && !parts.some(isNaN) && parts.every((v) => v > 0)) {
      const [w, h] = parts;
      if (w >= h) {
        width = MAX_SIDE;
        height = Math.round(MAX_SIDE * (h / w));
      } else {
        height = MAX_SIDE;
        width = Math.round(MAX_SIDE * (w / h));
      }
    }

    // 加载短剧角色形象图系统提示词
    // 按厂商标准化:无负面词通道的厂商(ComfyUI/阿里云部分变体)先剔除模板内嵌负面词行
    const portraitModelId = body.model || this.getDefaultImageModelId();
    const systemPrompt = this.stripInlineNegativeFromTemplate(
      this.loadPortraitPrompt('CHARACTER_PORTRAIT'),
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
    const userPortraitPrompt = sanitizeUserPrompt(
      body.portraitPrompt,
      '形象图提示词',
    );
    const prompt = `${systemPrompt}，${userPortraitPrompt}${note}`;

    return {
      prompt,
      negativePrompt: this.loadPortraitPrompt('CHARACTER_PORTRAIT_NEGATIVE'),
      referenceImages,
      aspectRatio,
      width,
      height,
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
      const systemPrompt = this.prompts['AVATAR'];
      // 用户输入优先：模板描述与用户的角色描述冲突时，以用户描述为准
      const finalPrompt = `${systemPrompt}，${avatarPrompt}${IMAGE_USER_PRIORITY_NOTE}`;
      console.log(`[CharactersService] 头像生成提示词: ${finalPrompt}`);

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
            width: 2048,
            height: 2048,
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
      console.log(`[CharactersService] 三视图生成提示词: ${prompt}`);

      const request: ImageProcessingRequest = {
        modelId,
        type: ImageProcessingType.GENERATION,
        data: {
          modelId,
          prompt,
          negativePrompt: spec.negativePrompt,
          aspectRatio: spec.aspectRatio,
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
    // 不再拼接 globalPrompt：形象照要求纯色背景、人物清晰，
    // 不应混入剧本解析出的"全局画面风格"（含场景/情绪/氛围词汇）。
    const avatarUrl = body.avatarUrl;
    const count = body.count || 1;

    // 规格（prompt/参考图/尺寸）单点：真实生成与请求预览共用
    const spec = this.buildPortraitGenerationSpec(body);
    const finalPrompt = spec.prompt;

    const portraitUrls: string[] = [];

    try {
      console.log(`[CharactersService] 形象图生成提示词: ${finalPrompt}`);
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
