import {
  Controller,
  Get,
  Post,
  Query,
  Body,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiQuery,
  ApiBody,
} from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsOptional, IsArray } from 'class-validator';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import { TextProcessingService } from '@/shared/processing/text/text-processing.service';
import { TextProcessingType } from '@/shared/processing/dto/text-processing.dto';

// 场景预制项：名称 + 提示词
interface ScenePresetItem {
  name: string;
  prompt: string;
}

// 属性向导单步选项
interface SceneStepOption {
  title: string;
  options: string[];
}

// 冲突规则：[触发步骤索引, 触发值, 被影响步骤索引, 被排除值]
type SceneConflictRule = [number, string, number, string];

// 完整的场景预制库（与 scene-presets.json 结构一致）
interface ScenePresetLibrary {
  stepOptions: SceneStepOption[];
  optionsByType: Record<string, Record<string, string[]>>;
  conflictRules: SceneConflictRule[];
  presets: Record<string, ScenePresetItem[]>;
}

/**
 * AI 生成场景提示词的请求体
 */
class GenerateScenePromptDto {
  @IsString()
  @IsNotEmpty({ message: '文本模型不能为空' })
  model!: string;

  @IsString()
  @IsNotEmpty({ message: '场景名称不能为空' })
  sceneName!: string;
}

/**
 * AI 生成形象提示词的请求体
 */
class GeneratePortraitPromptDto {
  @IsString()
  @IsNotEmpty({ message: '文本模型不能为空' })
  model!: string;

  @IsString()
  @IsNotEmpty({ message: '形象标题不能为空' })
  portraitTitle!: string;
}

/**
 * AI 创意生成片段提示词的请求体
 */
class GenerateSegmentPromptDto {
  @IsString()
  @IsNotEmpty({ message: '文本模型不能为空' })
  model!: string;

  @IsString()
  @IsNotEmpty({ message: '创意描述不能为空' })
  prompt!: string;

  @IsString()
  @IsOptional()
  sceneName?: string;

  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  characterNames?: string[];
}

// AI 生成场景提示词的系统提示
// 产出的是「场景参考图」绘图提示词：先生成场景图，再作为视频模型的场景参考，
// 因此强调空镜环境、空间布局、光影氛围等可视化细节，便于视频模型对齐场景
const SCENE_PROMPT_SYSTEM_PROMPT =
  '你是一名资深影视美术指导，正在为 AI 视频生成制作「场景参考图」的绘图提示词。根据用户给出的「场景名称」，生成一段可直接用于绘图模型的场景画面描述。要求：1) 不超过 100 个汉字；2) 依次覆盖：场景的时代与类型、空间布局与标志性陈设/道具、时间（白天/黄昏/夜晚）与光线（光源方向、明暗、光影质感）、色调与整体氛围；3) 以空镜环境为主体，不出现清晰的人物主体，避免人物干扰视频模型对场景的参考；4) 多写具体可视化的细节（材质、陈设位置、天气、环境状态），避免堆砌抽象形容词；5) 只输出提示词正文，不要解释、不要标题、不要引号、不要换行、不要序号。';

// AI 生成形象提示词的系统提示
const PORTRAIT_PROMPT_SYSTEM_PROMPT =
  '你是一名专业的人物形象造型师。请根据用户给出的「形象标题」，生成一段用于 AI 绘图的角色形象描述提示词。要求：1) 不超过 80 个汉字；2) 描述角色的服装、配饰、发型、姿态、表情与气质；3) 只输出提示词正文，不要解释、不要标题、不要引号、不要换行、不要序号。';

// AI 创意生成片段提示词的系统提示
// 产出的是「视频片段」画面提示词：基于给定的角色 + 场景 + 用户创意，
// 要求原样保留角色名与场景名，便于前端将名称替换为 @<role> / #<scene> 引用标签
const SEGMENT_PROMPT_SYSTEM_PROMPT =
  '你是一名资深短剧编剧兼分镜导演，正在为 AI 视频生成撰写「片段提示词」。根据用户给出的「角色」「场景」和「创意描述」，生成一段可直接用于视频生成的片段画面描述。要求：1) 不超过 150 个汉字；2) 必须自然地提及给定的角色名与场景名（保持原名不变，不要改写），交代谁在哪里、做什么、情绪与关系变化；3) 包含具体的动作、表情、氛围与镜头感描写，画面可拍性强；4) 多写可视化细节，避免堆砌抽象形容词；5) 只输出提示词正文，不要解释、不要标题、不要引号、不要序号。';

/**
 * 场景预制数据接口
 *
 * 数据源：backend/src/assets/presets/drama/instant/scene-presets.json
 * - GET config：返回属性向导配置（stepOptions/optionsByType/conflictRules）
 * - GET random：随机返回一条预制场景（名称 + 提示词）
 * - POST generate-prompt：根据场景名称生成画面提示词
 * - POST generate-portrait-prompt：根据形象标题生成形象提示词
 * - POST generate-segment-prompt：根据角色 + 场景 + 创意描述生成片段提示词
 */
@ApiTags('scene-presets')
@Controller('api/creator/scene-preset')
export class ScenePresetsController {
  constructor(private readonly textProcessingService: TextProcessingService) {}

  // 读取预制库文件（dist 优先，src 回退）
  private async loadLibrary(): Promise<ScenePresetLibrary> {
    const distPath = path.join(
      process.cwd(),
      'dist',
      'assets',
      'presets',
      'drama',
      'instant',
      'scene-presets.json',
    );
    const srcPath = path.join(
      process.cwd(),
      'src',
      'assets',
      'presets',
      'drama',
      'instant',
      'scene-presets.json',
    );
    const filePath = fsSync.existsSync(distPath) ? distPath : srcPath;
    const content = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(content) as ScenePresetLibrary;
  }

  // 通用：调用文本模型生成提示词，并清理输出（去引号/换行/压缩空白）
  private async generatePromptText(
    model: string,
    input: string,
    systemPrompt: string,
  ): Promise<string> {
    const result = await this.textProcessingService.process({
      modelId: model,
      type: TextProcessingType.GENERATION,
      input,
      systemPrompt,
      // maxTokens 需覆盖思考模型的 reasoning 开销（kimi/豆包思考可达数百 token），
      // 200 会导致思考占满预算、正文为空；正文长度由系统提示词限制在 100 字内
      parameters: { temperature: 0.7, maxTokens: 2000 },
    });
    return (result.text || '')
      .replace(/["“”‘’「」『』]/g, '')
      .replace(/\r?\n+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * 获取场景属性向导配置
   */
  @Get('config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: '场景属性向导配置',
    description: '返回场景创建向导的步骤选项、按类型选项与冲突规则',
  })
  @ApiResponse({ status: 200, description: '获取成功', type: Object })
  async getSceneConfig(): Promise<{
    success: boolean;
    data: {
      stepOptions: SceneStepOption[];
      optionsByType: Record<string, Record<string, string[]>>;
      conflictRules: SceneConflictRule[];
    };
    message?: string;
  }> {
    try {
      const library = await this.loadLibrary();
      return {
        success: true,
        data: {
          stepOptions: library.stepOptions,
          optionsByType: library.optionsByType,
          conflictRules: library.conflictRules,
        },
      };
    } catch {
      return {
        success: false,
        data: { stepOptions: [], optionsByType: {}, conflictRules: [] },
        message: '场景配置加载失败',
      };
    }
  }

  /**
   * 随机获取一条场景预制（名称 + 提示词）
   * @param type 场景类型（可选）；传入时仅从该类型随机，未传入则从全部类型随机
   */
  @Get('random')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: '随机场景灵感',
    description: '从场景灵感库中随机返回一条场景名称与提示词',
  })
  @ApiQuery({
    name: 'type',
    required: false,
    description: '场景类型，如「现代都市」；不传则从全部类型随机',
  })
  @ApiResponse({ status: 200, description: '获取成功', type: Object })
  async getRandomScenePreset(@Query('type') type?: string): Promise<{
    success: boolean;
    data: ScenePresetItem;
    message?: string;
  }> {
    try {
      const library = await this.loadLibrary();
      const presets = library.presets || {};
      const pool: ScenePresetItem[] =
        type && presets[type] ? presets[type] : Object.values(presets).flat();

      const item = pool[Math.floor(Math.random() * pool.length)];
      return {
        success: true,
        data: { name: item.name, prompt: item.prompt },
      };
    } catch {
      return {
        success: false,
        data: { name: '', prompt: '' },
        message: '场景灵感库加载失败',
      };
    }
  }

  /**
   * 根据场景名称，使用文本模型生成画面提示词
   */
  @Post('generate-prompt')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'AI 生成场景提示词',
    description: '根据场景名称，使用选定的文本模型生成画面提示词',
  })
  @ApiBody({ type: GenerateScenePromptDto })
  @ApiResponse({ status: 200, description: '生成成功', type: Object })
  async generateScenePrompt(@Body() body: GenerateScenePromptDto): Promise<{
    success: boolean;
    data: { prompt: string };
    message?: string;
  }> {
    try {
      const prompt = await this.generatePromptText(
        body.model,
        body.sceneName.trim(),
        SCENE_PROMPT_SYSTEM_PROMPT,
      );
      return { success: true, data: { prompt } };
    } catch (err) {
      return {
        success: false,
        data: { prompt: '' },
        message: err instanceof Error ? err.message : '生成提示词失败',
      };
    }
  }

  /**
   * 根据形象标题，使用文本模型生成角色形象提示词
   */
  @Post('generate-portrait-prompt')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'AI 生成形象提示词',
    description: '根据形象标题，使用选定的文本模型生成角色形象提示词',
  })
  @ApiBody({ type: GeneratePortraitPromptDto })
  @ApiResponse({ status: 200, description: '生成成功', type: Object })
  async generatePortraitPrompt(
    @Body() body: GeneratePortraitPromptDto,
  ): Promise<{
    success: boolean;
    data: { prompt: string };
    message?: string;
  }> {
    try {
      const prompt = await this.generatePromptText(
        body.model,
        body.portraitTitle.trim(),
        PORTRAIT_PROMPT_SYSTEM_PROMPT,
      );
      return { success: true, data: { prompt } };
    } catch (err) {
      return {
        success: false,
        data: { prompt: '' },
        message: err instanceof Error ? err.message : '生成提示词失败',
      };
    }
  }

  /**
   * AI 创意：根据角色 + 场景 + 用户创意描述，使用文本模型生成片段提示词
   */
  @Post('generate-segment-prompt')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'AI 创意生成片段提示词',
    description:
      '根据角色、场景与创意描述，使用选定的文本模型生成视频片段提示词',
  })
  @ApiBody({ type: GenerateSegmentPromptDto })
  @ApiResponse({ status: 200, description: '生成成功', type: Object })
  async generateSegmentPrompt(@Body() body: GenerateSegmentPromptDto): Promise<{
    success: boolean;
    data: { prompt: string };
    message?: string;
  }> {
    try {
      const characterNames = (body.characterNames || []).filter(Boolean);
      const input = [
        characterNames.length > 0 ? `角色：${characterNames.join('、')}` : '',
        body.sceneName ? `场景：${body.sceneName}` : '',
        `创意描述：${body.prompt.trim()}`,
      ]
        .filter(Boolean)
        .join('\n');
      const prompt = await this.generatePromptText(
        body.model,
        input,
        SEGMENT_PROMPT_SYSTEM_PROMPT,
      );
      return { success: true, data: { prompt } };
    } catch (err) {
      return {
        success: false,
        data: { prompt: '' },
        message: err instanceof Error ? err.message : '生成片段提示词失败',
      };
    }
  }
}
