import { Injectable } from '@nestjs/common';
import { ModelSDKService } from '@/shared/ai/application/model-sdk.service';
import { TextProcessingType } from '@/shared/processing/dto/text-processing.dto';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import {
  extractJsonString,
  tryRepairIncompleteJson,
  fixMissingKeys,
  JsonRepairStats,
} from '../../core/utils/json-repair.utils';
import type {
  ScriptGenerationOptions,
  ScriptParsingOptions,
  EpisodeGenerationOptions,
  EpisodeShotsRegenerationOptions,
  EpisodeSynopsisOptions,
  LyricsGenerationOptions,
  CreativeIdeaOptions,
  CharacterInfo,
  SceneInfo,
  Shot,
  Episode,
  CharacterRevisionSuggestions,
} from './dto/ai-model.dto';
import {
  translateShotType,
  translateCameraMovements,
  translateCameraAngle,
  translateLighting,
  translateMood,
} from '../../core/utils/shot-translation.utils';
import { PromptLoaderService } from './services/prompt-loader.service';
import { dedupRepeatedEpisodes } from '../utils/episode-dedup.util';
import { LyricsGenerationService } from './services/lyrics-generation.service';
import {
  convertCharacterTokens,
  normalizeSubjectMarkerColons,
  protectDialogueSegments,
  restoreDialogueSegments,
  stripMarkersInDialogue,
} from '../utils/character-token.util';
import {
  collectEpisodeSubjects,
  type EpisodeSubjectSpec,
  type SubjectNameEntry,
} from '../utils/episode-subject.util';
import {
  composePromptFromBeats,
  normalizeBeats,
  normalizeLayers,
  isNamedShot,
} from '../utils/beat-prompt.util';
import {
  fixDialogueSpeakers,
  parseScriptDialogueSpeakers,
} from '../utils/script-dialogue.util';
// 三模式提示词路由（2026-11-29）：story/mood → cinema/atmosphere 独立提示词集
import {
  resolvePromptType,
  REVIEW_THINKING_SECTIONS,
  isModeRewriteKind,
} from '../prompt-type.registry';

/**
 * 剧本解析的输出预算（2026-11-21 复审 S7：收敛为单一常量）
 *
 * 此前 `20000` 散落三处（真实链路 / 预览 body / 流式端点）⇒ 任一处改动就会造成
 * 「预览显示的预算 ≠ 真实请求的预算」；而适配器实际还会按 model.json 的
 * `variant.maxOutputTokens` 封顶、为推理模型追加 `config.reasoningTokenBuffer`
 * ⇒ 三处硬编码天然会漂移。
 *
 * 数值来源：2026-11-07 由 12000 上调到 20000（解析提示词新增「创作模式叠加层」
 * +「剧本类型指引」两块指令，推理模型「思考+正文合计」口径下 12000 容易被吃穿 ⇒ JSON 截断）。
 */
export const SCRIPT_PARSE_MAX_TOKENS = 20000;

/**
 * 片段生成的正文输出预算（token）契约上限（2026-11-25）。
 *
 * = 前端分批的最大批规模（MAX_BEATS_PER_BATCH=6 拍 × TOKENS_PER_BEAT=12000），
 * 与 `app/creator/.../episodeBatching.ts` 同源。此前这里是 32000：3 拍正文
 * 期望就要 36000，正文本体就已超预算，思考再叠加 ⇒ finish_reason=length 高发。
 *
 * 本值只是「正文期望」的请求上限；各适配器仍按 model.json 的
 * `variant.maxOutputTokens` 二次封顶、为推理变体追加 `config.reasoningTokenBuffer`，
 * 因此 32k/65k 的小上限模型会自动退化为其真实上限，不会越界。
 */
export const EPISODE_GENERATION_MAX_TOKENS = 72000;


/**
 * 从片段文本(description + 分镜提示词)提取首个【场景:名称】标记的场景名,
 * 用于衍生判定的同场景兜底(相邻片段场景一致 → 视为延续)
 */
function extractSceneMarker(text: string): string {
  const m = /【\s*场景\s*[:：]\s*([^】\n]+)】/.exec(text || '');
  return m ? m[1].trim() : '';
}

@Injectable()
export class AIModelService {
  constructor(
    private readonly modelSDK: ModelSDKService,
    private readonly promptLoader: PromptLoaderService,
    private readonly lyricsGenerator: LyricsGenerationService,
  ) {}

  async generateScript(
    modelId: string,
    options: ScriptGenerationOptions,
  ): Promise<{ script: string; summary: string }> {
    const startTime = Date.now();
    console.log(
      `[AIModelService] 使用模型 ${modelId} 生成剧本，话题: ${options.topic}`,
    );

    try {
      // 从模型目录加载并渲染提示词
      const promptStartTime = Date.now();
      const systemPrompt = this.buildScriptGenerationPrompt(modelId, options);
      const promptTime = Date.now() - promptStartTime;

      // 使用统一SDK
      // timeout 600s：与 generateEpisodes 一致，非流式长文生成（kimi-k3 实测 >180s）远超 adapter 默认 180s
      // maxTokens 36000：推理模型的 reasoning 与 content 共享该额度（deepseek-v4-pro 实测
      // 思考链 9000+ token、正文 3000-6000 token），12000 会被推理链耗尽导致正文为空
      const sdkStartTime = Date.now();
      const response = await this.modelSDK.process({
        modelId,
        taskType: 'text',
        operation: 'generate',
        input: { text: options.topic },
        systemPrompt,
        parameters: {
          temperature: 0.8,
          maxTokens: 36000,
        },
        options: { timeout: 600000 },
      });
      const sdkTime = Date.now() - sdkStartTime;
      const totalTime = Date.now() - startTime;

      console.log(
        `[AIModelService] 剧本生成完成 model=${modelId}, prompt构建=${promptTime}ms, SDK调用=${sdkTime}ms, 总耗时=${totalTime}ms, success=${response.success}, content长度=${response.data?.content?.length || 0}`,
      );

      if (!response.success) {
        throw new Error(response.error?.message || '生成剧本失败');
      }

      // 防御：推理链耗尽 max_tokens 等情况下上游会返回 success 但 content 为空，
      // 此处必须显式失败，避免向用户返回空剧本
      const content = response.data?.content || '';
      if (!content.trim()) {
        throw new Error('模型返回内容为空，请重试或切换其他模型');
      }

      return this.extractScriptAndSummary(content);
    } catch (error) {
      console.error(
        `[AIModelService] 生成剧本失败 model=${modelId}, elapsed=${Date.now() - startTime}ms:`,
        error,
      );
      throw new Error(
        `生成剧本失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 从 LLM 输出中拆分故事梗概与剧本正文
   */
  extractScriptAndSummary(content: string): {
    script: string;
    summary: string;
  } {
    const marker = '# 故事梗概';
    const idx = content.indexOf(marker);
    if (idx === -1) {
      return { script: content, summary: '' };
    }

    const after = content.slice(idx + marker.length);
    const next = after.search(/\n# /);
    if (next === -1) {
      return {
        script: content.slice(0, idx).trim(),
        summary: after.trim(),
      };
    }

    return {
      script: (content.slice(0, idx) + after.slice(next)).trim(),
      summary: after.slice(0, next).trim(),
    };
  }

  /**
   * 深度思考自检指令（流式生成端点附加到 user 消息末尾）：
   * 让推理模型在思考阶段按铁律/梗概/背景/人物关系逐项自检并修正后再输出终稿
   *
   * ⚠️ 这里**不再硬写对白密度的数字**：系统提示词里已经有「创作模式叠加层」，
   * 三种模式的密度要求不同（付费短剧更密、氛围情绪短片对白非必须），
   * 自检指令再写一套数字 = 同一条提示词里两份互相打架的口径（2026-11-13 深度核查修正）。
   */
  buildThinkingSelfCheckInstruction(creationMode?: string): string {
    // 三模式隔离（2026-11-29）：story/mood 的自检指令外置于 cinema|atmosphere/directives/THINKING_GUIDES.md
    // 的「script-self-check」节；未登记模式（含缺省）走下方硬编码原文，付费短剧路径逐字不变
    const external = this.promptLoader.getModeThinkingGuide(creationMode, 'script-self-check');
    if (external) return external;
    return [
      '',
      '【深度思考与自检要求】',
      '你是一次性产出终稿的编剧。在正式输出剧本之前，先在思考过程中逐项自检，发现任何一项不达标必须先修正再输出：',
      '1. 铁律合规：逐条核对**系统提示词里的剧本铁律**——对白密度与回合数按**本片创作模式**的密度要求（每句字数上限以系统提示词为准、无电报式干瘪应答、写不满就精简无信息回合但不注水）、结构规范（三幕/场景/片段节拍格式）、单集约束（角色数/冲突数/地点跳转/时间跨度）',
      '2. 梗概一致性：逐幕比对剧本正文与故事梗概——事件顺序、核心台词含义、情绪落点必须一一对应，不得出现梗概中没有的情节',
      '3. 时代与文化背景：服饰、器物、称谓、礼俗、语言习惯是否符合故事设定的年代与地域，禁止出现穿越感物件或现代词汇',
      '4. 人物关系与动机：每个角色的言行与其身份设定、性格、关系立场一致；无人在没有动机的情况下做出关键行为',
      '5. 场次发动机与反应后果：逐场确认四问——人物此刻想达成什么**可执行**的动作、谁在反对（且不是单纯说"不"；对手只是沉默转身离场=没有转向）、局面变了以后还能不能按原计划继续走、结束时局面是否与开场具体地不一样；并检查每一处"抛出重大信息/挑明交锋"之后，对方有没有一个**带后果的行动反应**（只停在表情=这一拍没发生）。**按本片创作模式取舍**：氛围情绪短片不要求有对手、抉择不启用',
      '6. 退出状态交接：本集结尾是否写齐六项交接事实（谁在哪里正要做什么/谁知道什么谁不知道什么/关键持物归属与状态/关系与权力的变化/伤势服装光线天气时间的延续/哪项动作已不可撤回），能否被下一集直接接住（禁止"关系更紧张、危机升级"这类气氛词）',
      '7. 对白装得下：逐拍按《导演核心协议》「对白容量口径」换算「本拍台词正文字数 ÷ 35 = 需要拆成几个 15 秒片段」——**拆成多个片段是正常结果，不是缺陷**（70-110 字 ⇒ 2-3 个片段）；只有拆完仍超本集总时长时才删无信息回合。**绝不许靠压语速把长台词塞进短镜头**（成片会变成加速念白，机械念经 = 一眼 AI），也不许为了"少拆"把对白删到 40 字以下',
      '自检完成后，输出按标准格式整理的最终剧本（含 # 故事梗概 与 # 剧本正文）。',
      '',
      '【输出格式铁律（自检后输出时必须严格遵守）】',
      '- 对白行格式必须是：角色名：「台词内容」——一律使用直角引号「」，禁止使用弯引号“”、英文引号 ""、书名号或其他符号包裹台词',
      '- 剧本正文直接输出，禁止用 markdown 代码块（```）包裹任何章节，禁止添加额外的小标题编号或表格',
      '- 台词内括号注释统一用中文全角括号（如（冷笑）），保持与其他对白行完全同构',
    ].join('\n');
  }

  buildScriptGenerationPrompt(
    modelId: string,
    options: ScriptGenerationOptions,
  ): string {
    const {
      topic,
      agentType,
      subStyleHint,
      skills,
      isEnding,
      genreGuide,
      genreHooks,
      creationMode,
      styleGuide,
    } = options;

    // 加载模板
    // 三模式路由（2026-11-29）：story→cinema / mood→atmosphere / 其余（含缺省）原样
    const template = this.promptLoader.loadPromptTemplate(
      modelId,
      resolvePromptType('drama/script-generation', creationMode),
    );

    // 优先使用子风格的 promptHint，如果没有则使用主风格的 agentType
    const styleHint = subStyleHint || agentType || '';

    // 渲染模板（modeGuide 为创作模式叠加层：付费短剧/故事短片/氛围情绪短片）
    return this.promptLoader.renderTemplate(template, {
      topic,
      agentType: styleHint,
      skills: skills ? skills.join('、') : '',
      isEnding: isEnding ? 'true' : '',
      genreGuide: genreGuide || '',
      genreHooks: genreHooks || '',
      // 未传 creationMode ⇒ **不注入**叠加层（2026-11-21 复审 M4）：
      // loadScriptModeOverlay 缺省会回落到 drama 叠加层 ⇒ 未传模式的请求（老客户端）
      // 会被套上付费短剧口径；叠加层本轮又改过 ⇒ 这些请求的提示词整体变化
      // （违反「存量逐字节不变」不变式）。网页端 store 默认 'drama' 恒会传 ⇒ 本端零影响。
      modeGuide: creationMode
        ? this.promptLoader.loadScriptModeOverlay(creationMode)
        : '',
      // 视觉风格契约（电影风格/子风格/画风）：模板 {{#if styleGuide}} 注入，空串整块移除
      styleGuide: styleGuide || '',
    });
  }

  /**
   * 构建短视频创意生成提示词（创意模块专属，独立于 drama 剧本生成）。
   * 主框架 creative/workflow/IDEA_GENERATION.md + 类型叠加层(types/{TYPE}.md 注入 typeGuide)
   * + 时长契约/平台口吻/子类型指引三个业务变量（由 controller 从预设 JSON 解析后传入）。
   */
  buildCreativeIdeaPrompt(
    modelId: string,
    options: CreativeIdeaOptions,
  ): string {
    const template = this.promptLoader.loadPromptTemplate(
      modelId,
      'creative/idea-generation',
    );

    return this.promptLoader.renderTemplate(template, {
      topic: options.topic,
      typeGuide: this.promptLoader.loadCreativeTypeOverlay(options.videoType),
      durationGuide: options.durationGuide || '',
      subTypeHint: options.subTypeHint || '',
      platformGuide: options.platformGuide || '',
    });
  }

  /**
   * 短视频创意生成（输出契约与 drama 剧本同构：# 故事梗概 + # 脚本正文 + 【片段节拍N】，
   * 因此复用 extractScriptAndSummary 拆分，下游可直接走 parse/分镜/成片链路）。
   */
  async generateCreativeIdea(
    modelId: string,
    options: CreativeIdeaOptions,
  ): Promise<{ script: string; summary: string }> {
    const startTime = Date.now();
    console.log(
      `[AIModelService] 使用模型 ${modelId} 生成短视频创意，类型: ${options.videoType || 'koubo'}, 话题: ${options.topic}`,
    );

    try {
      const systemPrompt = this.buildCreativeIdeaPrompt(modelId, options);

      // 短视频脚本远短于剧集剧本，16000 token 足够；超时可参考剧本生成放宽到 600s
      const response = await this.modelSDK.process({
        modelId,
        taskType: 'text',
        operation: 'generate',
        input: { text: options.topic },
        systemPrompt,
        parameters: {
          temperature: 0.8,
          maxTokens: 16000,
        },
        options: { timeout: 600000 },
      });

      console.log(
        `[AIModelService] 创意生成完成 model=${modelId}, 总耗时=${Date.now() - startTime}ms, success=${response.success}, content长度=${response.data?.content?.length || 0}`,
      );

      if (!response.success) {
        throw new Error(response.error?.message || '生成创意失败');
      }

      const content = response.data?.content || '';
      if (!content.trim()) {
        throw new Error('模型返回内容为空，请重试或切换其他模型');
      }

      return this.extractScriptAndSummary(content);
    } catch (error) {
      console.error(
        `[AIModelService] 生成创意失败 model=${modelId}, elapsed=${Date.now() - startTime}ms:`,
        error,
      );
      throw new Error(
        `生成创意失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 委托到 LyricsGenerationService
   */
  async generateLyrics(
    modelId: string,
    options: LyricsGenerationOptions,
  ): Promise<string> {
    return this.lyricsGenerator.generateLyrics(modelId, options);
  }

  /**
   * 融合画风要求到提示词（2026-11-27 三层架构「融入画风」按钮）：
   * 事实描述原样保留 + 画风要点完整落在描述对象上。
   * 轻量文本生成，走 drama/fuse-style 模板（registry 登记，无共享内联）。
   */
  async fuseStylePrompt(
    modelId: string,
    options: { prompt: string; stylePrompt: string },
  ): Promise<string> {
    const template = this.promptLoader.loadPromptTemplate(
      modelId,
      'drama/fuse-style',
    );
    // 注入文本防模板语法污染：值里的 {{ }} 会参与 renderTemplate 的条件块配对 → 中和为全角括号
    const safe = (v: unknown): string =>
      String(v ?? '').replace(/\{\{/g, '｛｛').replace(/\}\}/g, '｝｝');
    const systemPrompt = this.promptLoader.renderTemplate(template, {
      stylePrompt: safe(options.stylePrompt),
      prompt: safe(options.prompt),
    });
    const response = await this.modelSDK.process({
      modelId,
      taskType: 'text',
      operation: 'generate',
      input: { text: options.prompt || '' },
      systemPrompt,
      parameters: { temperature: 0.3 },
      options: { timeout: 300000 },
    });
    if (!response.success) {
      throw new Error(response.error?.message || '融合画风失败');
    }
    // 剥 markdown 代码围栏/成对包裹引号（与改写链 stripPromptRewriteWrapper 同口径）
    let fused = this.stripPromptRewriteWrapper((response.data.content || '').trim());
    if (!fused) throw new Error('融合画风失败：模型返回为空');
    // 原提示词已包含画风要求（分解时已写入）⇒ 融合是幂等操作：LLM 复述原文属正确行为，
    // 机械追加会把画风段重复一遍（用户实测：原文+画风原样再追加一次）——直接返回原文
    const original = (options.prompt || '').trim();
    const style = (options.stylePrompt || '').trim();
    const stylePhrases = style.split(/[，,]/).map((p) => p.trim()).filter(Boolean);
    const covered = stylePhrases.filter((p) => original.includes(p)).length;
    const alreadyHasStyle = stylePhrases.length > 0 && covered / stylePhrases.length >= 0.6;
    if (fused === original && style && !alreadyHasStyle) {
      // 原文本无画风而 LLM 仍复述原文 ⇒ 才机械追加（真正的手写新条目场景）
      console.warn('[AIModelService] 融合画风结果与原文相同（原文本无画风），已机械追加画风');
      fused = `${original}，${style}`;
    }
    return fused;
  }

  async parseScript(
    modelId: string,
    options: ScriptParsingOptions,
  ): Promise<{
    characters: any[];
    scenes: any[];
    /** 剧本中的关键道具（信物/武器等有视觉意义的物品），旧模板缺失时为空数组 */
    props: any[];
    era: any;
    relationshipNetwork: any;
    /** 分集叙事纲要（戏剧功能/情绪弧线/事件分桶/结尾状态），旧剧本缺失时为空数组 */
    episodeOutlines: any[];
  }> {
    const startTime = Date.now();
    console.log(`[AIModelService] 使用模型 ${modelId} 解析剧本`);

    try {
      // 从模型目录加载提示词
      const promptStartTime = Date.now();
      const systemPrompt = this.buildScriptParsingPrompt(modelId, options);
      const promptTime = Date.now() - promptStartTime;

      // 使用统一SDK
      const sdkStartTime = Date.now();
      const isVolcEngineModel =
        modelId.includes('volcengine') || modelId.includes('doubao');
      const requestParameters: Record<string, any> = {
        temperature: 0.3,
        // maxTokens 取单一常量 SCRIPT_PARSE_MAX_TOKENS（2026-11-21 复审 S7）：
        // 解析提示词新增「创作模式叠加层」
        // （剧集结构/幕标题/节拍功能）+「剧本类型指引」（题材爽点/禁忌）两块指令，
        // 推理模型是「思考+正文合计」口径，提示词变长 → 推理链变长 → 12000 更容易被吃穿，
        // 表现为 JSON 被截断、解析结果缺字段。
        maxTokens: 20000,
      };
      // 非火山引擎模型需要设置 responseFormat 以确保返回 JSON
      if (!isVolcEngineModel) {
        requestParameters.responseFormat = { type: 'json_object' };
      }
      const response = await this.modelSDK.process({
        modelId,
        taskType: 'text',
        operation: 'generate',
        input: { text: options.script },
        systemPrompt,
        parameters: requestParameters,
        options: { timeout: 600000 },
      });
      const sdkTime = Date.now() - sdkStartTime;
      const totalTime = Date.now() - startTime;

      console.log(
        `[AIModelService] 剧本解析完成 model=${modelId}, prompt构建=${promptTime}ms, SDK调用=${sdkTime}ms, 总耗时=${totalTime}ms, success=${response.success}`,
      );

      if (!response.success) {
        throw new Error(response.error?.message || '解析剧本失败');
      }

      // 生成时间戳
      const timestamp = Date.now();

      // 解析返回的 JSON 数据
      const parsedData = this.parseScriptAnalysisResponse(
        response.data.content || '',
      );
      const characters = this.enrichCharacters(
        parsedData.characters || [],
        parsedData.portraits || [],
        timestamp,
      );
      const scenes = this.enrichScenes(parsedData.scenes || [], timestamp);
      const props = this.enrichProps(
        Array.isArray(parsedData.props) ? parsedData.props : [],
        timestamp,
      );
      const era = this.enrichEra(parsedData.era || {}, timestamp);
      const relationshipNetwork = this.enrichRelationshipNetwork(
        parsedData.relationshipNetwork || {},
        timestamp,
        characters,
      );

      // 画风确定性兜底在调用方执行（scripts.controller / ai-job.processor 持有
      // StylePresetService；此处无该依赖，避免跨模块循环依赖）
      return {
        characters,
        scenes,
        props,
        era,
        relationshipNetwork,
        // 分集叙事纲要：新模板输出，旧数据/模型漏出时降级为空数组（向后兼容）
        episodeOutlines: Array.isArray(parsedData.episodeOutlines)
          ? parsedData.episodeOutlines
          : [],
      };
    } catch (error) {
      console.error(`[AIModelService] 解析剧本失败:`, error);
      throw new Error(
        `解析剧本失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  buildScriptParsingPrompt(modelId: string, options?: ScriptParsingOptions): string {
    // 加载模板
    const template = this.promptLoader.loadPromptTemplate(
      modelId,
      resolvePromptType('drama/script-parsing', options?.creationMode),
    );
    // 续集年龄基线注入：前面分集的角色清单（name+age）作为跨集年龄桶判定依据，
    // 同名角色跨桶时模型按「姓名-年龄段」拆分命名（如 6岁→19岁 = 李丝丝-青年）。
    // 首集或未提供清单时 previousCharacters 为空串，{{#if}} 条件块自动移除
    const previousCharacters =
      Array.isArray(options?.previousCharacters) &&
      options.previousCharacters.length > 0
        ? options.previousCharacters
            .map((c) => {
              const parts = [c.name, c.age].filter(
                (v) => v !== undefined && v !== null && String(v).trim() !== '',
              );
              return `- ${parts.join('，')}`;
            })
            .join('\n')
        : '';
    return this.promptLoader.renderTemplate(template, {
      previousCharacters,
      // 视觉风格契约（step1 电影风格/子风格/画风）：空串时 {{#if}} 条件块自动移除
      styleGuide: options?.styleGuide || '',
      // 画风素材要求（avatar/views/portrait/scene/prop 五份 md 正向文本）：
      // 分别注入五个 {{#if styleXxx}} 块，指令大模型把对应画风要求完整写入对应提示词字段
      styleAvatar: options?.styleAssets?.avatar || '',
      styleViews: options?.styleAssets?.views || '',
      stylePortrait: options?.styleAssets?.portrait || '',
      styleScene: options?.styleAssets?.scene || '',
      styleProp: options?.styleAssets?.prop || '',
      // 创作模式叠加层（剧本生成侧 drama/story/mood）：其剧集结构/幕标题/节拍功能
      // 口径决定分集纲要 episodeOutlines 的 dramaticFunction/emotionalArc/cliffhanger 形态
      modeGuide: options?.creationMode
        ? this.promptLoader.loadScriptModeOverlay(options.creationMode)
        : '',
      // 剧本类型指引（题材）：影响角色/场景/道具提取口径与分集纲要的题材贴合度
      // （2026-11-29 三模式隔离：story/mood 读 cinema|atmosphere 预设库）
      genreGuide: this.promptLoader.loadGenreGuide(options?.genre, options?.creationMode),
    });
  }

  /**
   * 将 LLM 返回的剧本分解 JSON 文本解析并 enrich 为标准资产结构，
   * 供同步 parse 与流式 parse-stream 端点共用。
   */
  parseScriptContent(responseText: string): {
    characters: any[];
    scenes: any[];
    props: any[];
    era: any;
    relationshipNetwork: any;
    episodeOutlines: any[];
  } {
    const timestamp = Date.now();
    const parsedData = this.parseScriptAnalysisResponse(responseText);
    const characters = this.enrichCharacters(
      parsedData.characters || [],
      parsedData.portraits || [],
      timestamp,
    );
    const scenes = this.enrichScenes(parsedData.scenes || [], timestamp);
    const props = this.enrichProps(
      Array.isArray(parsedData.props) ? parsedData.props : [],
      timestamp,
    );
    const era = this.enrichEra(parsedData.era || {}, timestamp);
    const relationshipNetwork = this.enrichRelationshipNetwork(
      parsedData.relationshipNetwork || {},
      timestamp,
      characters,
    );

    return {
      characters,
      scenes,
      props,
      era,
      relationshipNetwork,
      episodeOutlines: Array.isArray(parsedData.episodeOutlines)
        ? parsedData.episodeOutlines
        : [],
    };
  }

  /**
   * 剧本分解深度思考引导（仅流式 parse-stream 端点对推理模型附加）：
   * 让模型在思考阶段先逐项自检角色/场景/道具/故事背景/人物关系的完整性与一致性，
   * 再输出合法的 JSON 分解结果。
   */
  buildParseThinkingInstruction(creationMode?: string): string {
    // 三模式隔离（2026-11-29）：story/mood 读外置指令「script-parse」节
    const external = this.promptLoader.getModeThinkingGuide(creationMode, 'script-parse');
    if (external) return external;
    return [
      '',
      '【深度思考与自检要求】',
      '你是一次性产出终稿的剧本分析助手。在正式输出 JSON 分解结果之前，先在思考过程中逐项自检，发现任何一项不达标必须先修正再输出：',
      '1. 角色完整性：主角、关键配角、功能性角色是否全部提取；每个角色是否有清晰的身份、性格、外貌/穿着描述；同名角色是否合并；音色与方言约定——剧本明确约定方言的角色方言须与剧本一致，未约定方言的角色 voicePrompt 必须含「标准普通话」。',
      '2. 场景完整性：所有有视觉意义的场景是否提取；场景名称是否简洁、不重复；时间/地点/氛围描述是否充分。',
      '3. 道具频次与完整性：仅提取同一道具在剧本中出现 2 次及以上且具有视觉意义的道具，跨场景/动作/对白的出现均计入，同义称呼合并统计并去重；仅出现 1 次的道具严禁输出，无符合条件的道具时 props 为空数组；保留道具的描述是否足够生成图片。',
      '4. 故事背景一致性：时代、地点、社会环境、文化特征是否与剧本整体一致，无穿越或矛盾细节。',
      '5. 人物关系合理性：关系网是否覆盖主要角色之间的核心关系；关系描述是否与剧本情节一致。',
      '自检完成后，输出且仅输出一段合法 JSON（不要 markdown 代码块），结构与上述要求一致。',
    ].join('\n');
  }

  /**
   * 校验审阅/修改剧本的提示词构建（同步调用与流式端点共用）：
   * 返回 { systemPrompt, userText }——userText 为剧本正文；
   * 深度思考引导（buildReviewThinkingInstruction）仅由流式端点对推理模型附加，
   * 普通模型的同步调用保持原样（避免把自检过程写进正文）
   */
  buildScriptReviewPrompt(
    modelId: string,
    mode: 'review' | 'modify' | 'audience-review',
    options: {
      script: string;
      summary?: string;
      requirement?: string;
      creationMode?: string;
      audiences?: string[];
      characters?: Array<{
        name: string;
        age?: string | number;
        gender?: string;
        description?: string;
      }>;
    },
  ): { systemPrompt: string; userText: string } {
    // 观众审阅：构建目标受众观众 agent，以观众视角审阅并汇总修改建议
    if (mode === 'audience-review') {
      const template = this.promptLoader.loadPromptTemplate(
        modelId,
        resolvePromptType('drama/script-audience-review', options.creationMode),
      );
      const audienceList = (options.audiences || [])
        .filter((a) => a && String(a).trim())
        .map((a, i) => `${i + 1}. ${String(a).trim()}`)
        .join('\n');
      const systemPrompt = this.promptLoader.renderTemplate(template, {
        summary:
          options.summary || '（未提供故事梗概，请仅基于剧本自身进行审阅）',
        audienceList:
          audienceList || '（未指定目标群体，请按泛大众短剧受众审阅）',
        // 创作模式叠加层：观众 agent 必须按**本模式**的观看契约打分
        // （故事短片/氛围情绪短片不强制黄金三秒与强悬念，别按付费短剧的标准判）
        modeGuide: options?.creationMode
        ? this.promptLoader.loadScriptModeOverlay(options.creationMode)
        : '',
      });
      return { systemPrompt, userText: options.script };
    }
    if (mode === 'modify') {
      const template = this.promptLoader.loadPromptTemplate(
        modelId,
        resolvePromptType('drama/script-modify', options.creationMode),
      );
      const systemPrompt = this.promptLoader.renderTemplate(template, {
        summary: options.summary || '（未提供故事梗概）',
        requirement: options.requirement || '',
        // 创作模式叠加层：修改链按本模式口径改，不破坏本模式的结构要求
        modeGuide: options?.creationMode
        ? this.promptLoader.loadScriptModeOverlay(options.creationMode)
        : '',
      });
      return { systemPrompt, userText: options.script };
    }
    const template = this.promptLoader.loadPromptTemplate(
      modelId,
      resolvePromptType('drama/script-review', options.creationMode),
    );
    // 「节奏」维度的检查标准随创作模式分流：付费短剧查钩子，故事片查叙事弧线，氛围片查情绪曲线
    const reviewRhythmHint =
      options.creationMode === 'story'
        ? '叙事完整性与情感弧线：开端-发展-高潮-结局是否完整，高潮是否由人物行动或选择达成，结尾情感落点是否真实（本模式不强制开场钩子与结尾悬念）'
        : options.creationMode === 'mood'
          ? '情绪曲线与氛围统一性：核心情绪是否唯一且全片统一，建立→沉浸→峰值→余韵是否完整，核心意象是否复现呼应，有无空洞唯美空镜堆砌（本模式不强制剧情冲突与悬念）'
          : '节奏与钩子：开场是否有钩子，冲突推进是否紧凑，结尾是否留有悬念（付费短剧节奏）';
    // 角色清单注入：供第 15 项「角色清单覆盖检测」（缺失角色 + 年龄段跨桶改名建议）
    const characterList = Array.isArray(options.characters)
      ? options.characters
          .map((c) => {
            const parts = [c.name, c.age, c.gender].filter(
              (p) => p !== undefined && p !== null && String(p).trim() !== '',
            );
            return `- ${parts.join('，')}`;
          })
          .join('\n')
      : '';
    const systemPrompt = this.promptLoader.renderTemplate(template, {
      summary:
        options.summary || '（未提供故事梗概，请仅基于剧本自身进行审阅）',
      reviewRhythmHint,
      // 创作模式叠加层（剧本生成侧 drama/story/mood）：审阅与修改链必须按**本模式**的
      // 结构/幕标题/节拍功能口径核对，否则会用付费短剧的冲突标准去判氛围情绪短片，
      // 刷出一批并不存在的假问题（2026-11-13 修）。
      modeGuide: options?.creationMode
        ? this.promptLoader.loadScriptModeOverlay(options.creationMode)
        : '',
      characterList:
        characterList || '（未提供角色清单，角色清单覆盖检测项标记为不适用）',
    });
    return { systemPrompt, userText: options.script };
  }

  /**
   * 审阅/修改的深度思考引导（仅流式深度思考端点附加到 user 消息末尾）：
   * 推理模型在思考阶段先逐项核对再产出结论
   */
  buildReviewThinkingInstruction(
    mode:
      | 'review'
      | 'modify'
      | 'audience-review'
      | 'episode-review'
      | 'episode-modify',
    creationMode?: string,
  ): string {
    // 三模式隔离（2026-11-29）：story/mood 读外置指令；节名经 REVIEW_THINKING_SECTIONS 显式映射
    // （mode='review'/'modify' 是剧本审阅/修改，节名是 'script-review'/'script-modify'——
    //   直接拿 mode 当节名会查找落空 ⇒ 回落付费短剧硬编码）；其余模式走下方硬编码原文
    const external = this.promptLoader.getModeThinkingGuide(
      creationMode,
      REVIEW_THINKING_SECTIONS[mode],
    );
    if (external) return external;
    if (mode === 'episode-modify') {
      return [
        '',
        '【深度思考与自检要求】',
        '修改片段提示词前先在思考中自检：1. 修改要求逐条理解到位，无遗漏；2. 每处改动与剧本正文、片段剧情不矛盾；3. 改动保持原提示词字段含义（videoPrompt/firstFramePrompt/lastFramePrompt/分镜prompt），未要求修改的片段/字段不复读原文；4. 输出仍为规定的 JSON 结构（仅含需要修改的片段/分镜和字段）。确认后再输出 JSON。',
      ].join('\n');
    }
    if (mode === 'episode-review') {
      return [
        '',
        '【深度思考与自检要求】',
        '输出审阅报告前先在思考中逐项核对：1. 每个片段/分镜提示词与剧本正文逐条比对（剧情/角色/形象照归属）；2. @<portrait>/<role> 标签与角色清单的一致性；3. 各片段之间人物、场景、时间线的连续性；4. 提示词与视觉风格/时代背景的一致性。思考中形成的问题清单与报告结论一致后再输出报告。',
      ].join('\n');
    }
    if (mode === 'modify') {
      return [
        '',
        '【深度思考与自检要求】',
        '修改剧本前先在思考中自检：1. 修改要求逐条理解到位，无遗漏；2. 每处改动与故事梗概、时代背景、人物关系不矛盾；3. 改动不破坏剧本铁律（结构格式；对白密度按本片创作模式要求）；4. 改动不破坏场次发动机（目标/反对/转向/退出）与本集退出状态六项；5. 不顺手"加强"——不加特写、不把台词写狠、不为凑字数注水；6. **加长或新增对白不许超出片段容量**（按《导演核心协议》「对白容量口径」复算，超了就减字或拆拍，不许压语速）；7. 输出的修改稿仍是完整剧本（含梗概与正文结构）。确认后再输出终稿。',
      ].join('\n');
    }
    if (mode === 'audience-review') {
      return [
        '',
        '【深度思考与自检要求】',
        '输出观众审阅报告前先在思考中核对：1. 目标受众画像理解到位，构建的观众 agent 覆盖群体不同侧面且不千人一面；2. 每位观众的反馈均为第一人称口语化表达（无专业术语），爽点/弃剧点均引用了剧本原文；3. 共性问题以 ≥2 位观众提及为优先级依据；4. 每条修改建议具体可执行并标注受益受众。确认后再输出报告。',
      ].join('\n');
    }
    return [
      '',
      '【深度思考与自检要求】',
      '输出审阅报告前先在思考中逐项核对：1. 剧本与故事梗概逐幕比对（事件顺序/核心台词/情绪落点）；2. 剧本铁律合规（对白密度按本片创作模式的要求/结构/单集约束）；3. 时代与文化背景细节；4. 人物关系与动机一致性；5. 场次发动机与反应承担后果（对照剧作手艺合同：对手只是沉默转身离场=没有转向；只停在表情=这一拍没发生）；6. 退出状态六项交接事实是否齐全、能否被下一集接住；7. **对白装得下**：逐拍按《导演核心协议》「对白容量口径」换算「台词正文字数 ÷ 35 = 需要拆成几个 15 秒片段」——**拆成多个片段是正常结果，不判缺陷**；只有拆完仍超本集总时长时才列为缺陷（成片会变成加速念白），改法按「删无信息回合 → 压缩动作行」，不许建议让角色说得更快、也不许建议把对白删到装进一个片段；8. **模式分流**：氛围情绪短片不要求有对手、抉择不启用、退出状态落在最后一帧画面——不要拿付费短剧的冲突标准去判它；维度 16-22 对本轮标准之前写成的剧本标 ⚠️「新标准升级项」而非 ❌ 硬缺陷。思考中形成的问题清单与报告结论一致后再输出报告。',
    ].join('\n');
  }

  /**
   * 校验审阅剧本：根据故事梗概对剧本进行合理性二次校验，输出审阅报告。
   * 附带从报告中提取的角色清单修订建议（缺失角色/跨桶改名），供前端一键处理。
   * mode=audience-review 时为观众审阅：构建目标受众观众 agent 审阅（不提取角色建议）
   */
  async reviewScript(
    modelId: string,
    options: {
      mode?: 'review' | 'audience-review';
      script: string;
      summary?: string;
      creationMode?: string;
      audiences?: string[];
      characters?: Array<{
        name: string;
        age?: string | number;
        gender?: string;
        description?: string;
      }>;
    },
  ): Promise<{
    report: string;
    characterSuggestions?: CharacterRevisionSuggestions;
  }> {
    const { systemPrompt, userText } = this.buildScriptReviewPrompt(
      modelId,
      options.mode === 'audience-review' ? 'audience-review' : 'review',
      options,
    );
    const report = await this.callTextModel(
      modelId,
      systemPrompt,
      userText,
      '校验审阅剧本',
    );
    return { report, characterSuggestions: this.extractCharacterSuggestions(report) };
  }

  /**
   * 从审阅报告中提取「角色清单修订建议」JSON 块（report 中的 ```json 代码块）。
   * 提取失败/结构缺失时降级为 undefined，不影响报告展示
   */
  extractCharacterSuggestions(
    report: string,
  ): CharacterRevisionSuggestions | undefined {
    try {
      const blockMatch = report.match(/```json\s*([\s\S]*?)```/);
      if (!blockMatch) return undefined;
      const jsonText = extractJsonString(blockMatch[1]);
      if (!jsonText) return undefined;
      const parsed = JSON.parse(jsonText);
      if (!parsed || typeof parsed !== 'object') return undefined;
      const missingCharacters = Array.isArray(parsed.missingCharacters)
        ? parsed.missingCharacters.filter(
            (c: any) => c && typeof c.name === 'string' && c.name.trim(),
          )
        : [];
      const renames = Array.isArray(parsed.renames)
        ? parsed.renames.filter(
            (r: any) =>
              r &&
              typeof r.from === 'string' &&
              r.from.trim() &&
              typeof r.to === 'string' &&
              r.to.trim(),
          )
        : [];
      if (missingCharacters.length === 0 && renames.length === 0) {
        return undefined;
      }
      return { missingCharacters, renames };
    } catch (error) {
      console.warn(
        '[AIModelService] 提取角色清单修订建议失败，忽略:',
        error instanceof Error ? error.message : error,
      );
      return undefined;
    }
  }

  /**
   * 补充缺失角色：按校验审阅产出的缺失清单，基于剧本为每个角色生成完整设定
   * （name/gender/age/description/avatarPrompt/imagePrompt），字段规范与剧本解析一致
   */
  async completeMissingCharacters(
    modelId: string,
    options: {
      script: string;
      /** 视觉风格契约（step1 电影风格/子风格/画风解析文本）：补全角色的提示词与全片风格一致 */
      styleGuide?: string;
      missing: Array<{
        name: string;
        age?: string;
        gender?: string;
        stage?: string;
        description?: string;
        firstAppearance?: string;
      }>;
    },
  ): Promise<{ characters: any[] }> {
    const startTime = Date.now();
    console.log(
      `[AIModelService] 使用模型 ${modelId} 补充缺失角色，数量: ${options.missing.length}`,
    );

    const template = this.promptLoader.loadPromptTemplate(
      modelId,
      'drama/complete-characters',
    );
    const missingList = options.missing
      .map((m, i) => {
        const parts = [
          `${i + 1}. 姓名：${m.name}`,
          m.age ? `年龄：${m.age}` : '',
          m.gender ? `性别：${m.gender}` : '',
          m.stage ? `年龄阶段：${m.stage}` : '',
          m.description ? `设定：${m.description}` : '',
          m.firstAppearance ? `首次出场：${m.firstAppearance}` : '',
        ].filter(Boolean);
        return parts.join('，');
      })
      .join('\n');
    const systemPrompt = this.promptLoader.renderTemplate(template, {
      missingList,
      // 视觉风格契约（step1 电影风格/子风格/画风）：空串时 {{#if}} 条件块自动移除
      styleGuide: options.styleGuide || '',
    });

    const response = await this.modelSDK.process({
      modelId,
      taskType: 'text',
      operation: 'generate',
      input: { text: options.script },
      systemPrompt,
      parameters: {
        temperature: 0.3,
        maxTokens: 12000,
        responseFormat: { type: 'json_object' },
      },
      options: { timeout: 600000 },
    });

    if (!response.success) {
      throw new Error(response.error?.message || '补充缺失角色失败');
    }

    const parsedData = this.parseScriptAnalysisResponse(
      response.data.content || '',
    );
    const timestamp = Date.now();
    const characters = this.enrichCharacters(
      Array.isArray(parsedData.characters) ? parsedData.characters : [],
      [],
      timestamp,
    );
    console.log(
      `[AIModelService] 补充缺失角色完成 model=${modelId}, 产出=${characters.length}, 总耗时=${Date.now() - startTime}ms`,
    );
    return { characters };
  }

  /**
   * 修改剧本：按用户修改要求对当前剧本进行修改，返回修改后的完整剧本
   *
   * ⚠️ creationMode 必须透传：修改链会注入创作模式叠加层（幕标题/节拍功能/对白密度），
   * 缺省时**不注入**叠加层（2026-11-21 复审 M4）⇒ 老客户端不会拿到 drama 口径
   * （2026-11-13 深度核查发现：同步修改链路曾漏传）。
   */
  async modifyScript(
    modelId: string,
    options: {
      script: string;
      summary?: string;
      requirement: string;
      creationMode?: string;
    },
  ): Promise<{ script: string; summary: string }> {
    const { systemPrompt, userText } = this.buildScriptReviewPrompt(
      modelId,
      'modify',
      options,
    );
    const content = await this.callTextModel(
      modelId,
      systemPrompt,
      userText,
      '修改剧本',
    );
    // 与 generateScript 同构：从输出中剥离 `# 故事梗概` 章节为独立 summary，
    // script 保持"不含梗概章节"的正常形态；提取不到时沿用原梗概
    const extracted = this.extractScriptAndSummary(content);
    return {
      script: extracted.script || content,
      summary: extracted.summary || options.summary || '',
    };
  }

  /**
   * 校验审阅资产提示词：根据剧本对分解产出的角色/场景提示词进行合理性二次校验，输出审阅报告
   */
  async reviewAssetPrompts(
    modelId: string,
    options: { script: string; characters: any[]; scenes: any[] },
  ): Promise<string> {
    const template = this.promptLoader.loadPromptTemplate(
      modelId,
      'drama/asset-prompt-review',
    );
    const systemPrompt = this.promptLoader.renderTemplate(template, {
      characters: this.buildAssetPromptListText(
        options.characters,
        'character',
      ),
      scenes: this.buildAssetPromptListText(options.scenes, 'scene'),
    });
    return this.callTextModel(
      modelId,
      systemPrompt,
      `剧本正文：\n${options.script}`,
      '校验审阅资产提示词',
    );
  }

  /**
   * 修改资产提示词：按用户修改要求对角色/场景提示词进行修改，
   * 返回 JSON（仅包含需要修改的资产和字段）
   */
  async modifyAssetPrompts(
    modelId: string,
    options: {
      script: string;
      characters: any[];
      scenes: any[];
      requirement: string;
    },
  ): Promise<{
    characters: {
      name: string;
      imagePrompt?: string;
      avatarPrompt?: string;
      voicePrompt?: string;
    }[];
    scenes: { name: string; imagePrompt?: string }[];
  }> {
    const template = this.promptLoader.loadPromptTemplate(
      modelId,
      'drama/asset-prompt-modify',
    );
    const systemPrompt = this.promptLoader.renderTemplate(template, {
      characters: this.buildAssetPromptListText(
        options.characters,
        'character',
      ),
      scenes: this.buildAssetPromptListText(options.scenes, 'scene'),
      requirement: options.requirement,
    });

    const startTime = Date.now();
    const taskLabel = '修改资产提示词';
    console.log(`[AIModelService] 使用模型 ${modelId} ${taskLabel}`);
    try {
      const isVolcEngineModel =
        modelId.includes('volcengine') || modelId.includes('doubao');
      const parameters: Record<string, any> = {
        temperature: 0.5,
        maxTokens: 12000,
      };
      // 非火山引擎模型需要设置 responseFormat 以确保返回 JSON
      if (!isVolcEngineModel) {
        parameters.responseFormat = { type: 'json_object' };
      }
      const response = await this.modelSDK.process({
        modelId,
        taskType: 'text',
        operation: 'generate',
        input: { text: `剧本正文：\n${options.script}` },
        systemPrompt,
        parameters,
        options: { timeout: 600000 },
      });
      console.log(
        `[AIModelService] ${taskLabel}完成 model=${modelId}, 总耗时=${Date.now() - startTime}ms, success=${response.success}`,
      );
      if (!response.success) {
        throw new Error(response.error?.message || `${taskLabel}失败`);
      }
      const content = response.data?.content || '';
      const jsonString = extractJsonString(content);
      if (!jsonString) {
        throw new Error(`${taskLabel}失败: 模型未返回有效 JSON`);
      }
      const parsed = JSON.parse(jsonString);
      return {
        characters: Array.isArray(parsed.characters) ? parsed.characters : [],
        scenes: Array.isArray(parsed.scenes) ? parsed.scenes : [],
      };
    } catch (error) {
      console.error(`[AIModelService] ${taskLabel}失败:`, error);
      throw new Error(
        `${taskLabel}失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * AI 改写单条提示词（Step3 剧本分解卡片的「AI改写」按钮）：
   * 按用户改写要求 + 分解同源上下文（剧本/故事背景/角色关系/资产设定/同资产其他提示词）
   * 改写一条提示词，返回改写后的提示词正文（纯文本，非 JSON）
   */
  async rewritePrompt(
    modelId: string,
    options: {
      kind: 'avatar' | 'fullbody' | 'voice' | 'scene' | 'prop' | 'global' | 'portrait' | 'firstFrame' | 'lastFrame' | 'firstLastFrameVideo' | 'shot';
      prompt?: string;
      requirement: string;
      context?: {
        assetName?: string;
        assetDescription?: string;
        assetGender?: string;
        assetAge?: string;
        assetMeta?: string;
        script?: string;
        era?: Record<string, any>;
        relationships?: Array<Record<string, any>>;
        siblingPrompts?: Record<string, string>;
      };
      styleGuide?: string;
      /** 画风素材要求（对应素材 md 正向，按 kind 映射）：注入改写系统提示词，改写结果须保留画风要点 */
      styleAsset?: string;
      /** 创作模式（drama/story/mood，缺省 drama）：分镜与首尾帧四类字段的改写契约随模式分化，
       *  story/mood 读各自 directives/REWRITE_RULES.md；资产类字段三模式相同，不看这个值 */
      creationMode?: string;
    },
  ): Promise<string> {
    const template = this.promptLoader.loadPromptTemplate(
      modelId,
      'drama/asset-prompt-rewrite',
    );

    const kindLabels: Record<string, string> = {
      avatar: '头像提示词（avatarPrompt）',
      fullbody: '全身提示词（imagePrompt）',
      voice: '音色提示词（voicePrompt）',
      scene: '场景图提示词（imagePrompt）',
      prop: '道具图提示词（imagePrompt）',
      global: '故事全局提示词（globalPrompt）',
      portrait: '形象照提示词（portraits prompt）',
      firstFrame: '首帧提示词（firstFramePrompt）',
      lastFrame: '尾帧提示词（lastFramePrompt）',
      firstLastFrameVideo: '首尾帧视频提示词（firstLastFrameVideoPrompt）',
      shot: '分镜提示词（shot prompt）',
    };
    // 各字段类型的提示词契约（与剧本分解 SCRIPT_PARSING / 资产提示词修改 ASSET_PROMPT_MODIFY 同源口径）
    const kindRules: Record<string, string> = {
      avatar:
        '- 人类角色：以「年代+年龄+国别+性别」开头（如"上世纪90年代28岁中国女性，…"），第一眼能明确识别男女；只写稳定的面部特征：脸型轮廓、眼睛（形状/大小/眼距/眼尾）、鼻子（鼻梁/鼻翼/鼻头）、嘴唇（薄厚/唇形/嘴角）、眉毛、发型发色、肤色、特殊标记（疤痕/痣/酒窝/雀斑）\n' +
        '- 非人类角色：以「种族/物种+头部特写」开头（如"上古赤红巨龙头部特写"），写头部形态、眼睛（位置/数量/形状/颜色）、口鼻/喙/獠牙/触须、角/耳/鳍等附属结构、表皮质感（鳞片/皮毛/金属等）\n' +
        '- 严禁：表情、情绪、神态（微笑/冷峻/忧郁等）；临时状态（头发凌乱/汗湿/沾血等）；场景背景；服装衣领（头像只有脖颈以上）\n' +
        '- 该角色的面部特征组合必须独一无二，与其他角色明显可区分',
      fullbody:
        '- 人类角色：以「年代+年龄+国别+性别」开头；只写身材体型、身高体态、穿着服装、鞋履状态（允许赤脚）\n' +
        '- 非人类角色：以「种族/物种+体型量级」开头（如"三米高独眼魔兽，…"），写完整种族形态+身体结构+外观细节，并写明头部的存在形式（如"头部生有独角"——只写结构，不写五官细节）\n' +
        '- 人类角色严禁任何头部描述（发型/发色/面部特征——头部以头像为准）；严禁场景背景环境描述；严禁表情情绪神态；严禁剧情临时状态与动作（袖口挽起/衣角沾血/汗湿等）\n' +
        '- 人物为标准站立姿势、纯白背景、中性无情绪',
      voice:
        '- 人类角色：官方音色描述格式——「年龄段+性别（含具体年龄，如28岁的中青年女声），嗓音特质词1，特质词2，特质词3」（如"28岁的中青年女声，嗓音硬朗有力，带着疲惫沙哑感"）；只描述静态声线（音色/质感/年龄感/气场）\n' +
        '- 口音以剧本明文约定为准：剧本明确约定方言/口音的必须包含该方言；未约定的固定为「标准普通话」，只写这一种\n' +
        '- 严禁出现「语气」「XX时」「贴合台词」等条件性或演绎性描述\n' +
        '- 非人类角色：严禁硬套人类性别声线词（男声/女声/中青年男性），必须按其发声方式与物种特质描述独特音色（如龙吟/虫鸣/电子合成音/缥缈气音）；从不发声的写「无声存在，依靠动作与表情传达情绪」',
      scene:
        '- 开头必须包含「国别+年代+地理位置/地域特征」（如"中国上世纪80年代西北农村，…"），并按故事背景的年代与地理推断建筑风格与环境特征\n' +
        '- 紧接着写镜头视角锚点（如"高角度三分之四俯拍，镜头斜向下45度俯视整个房间"、"平视中景"），禁止抽象构图术语\n' +
        '- 只写肉眼可见的静态画面元素：空间、陈设、道具物件、光照、色调、材质纹理；空间布局必须明确（主体陈设的位置关系+前景/中景/背景纵深层次）\n' +
        '- 灯光写「光源+方向+性质」（如"单一顶光柔光2:1光比"），材质写真实材料与表面处理（清水混凝土/做旧木纹/磨砂玻璃）\n' +
        '- 严禁：听觉/嗅觉/触觉描写；抽象氛围/情感词（紧张感/温馨/苍凉等）；任何人物/人影/剪影；动态过程词（渐渐/缓缓/开始）；比喻拟人；画外不可见元素（窗外xx/远处传来/仿佛）\n' +
        '- 正向表述：写期望状态而非否定堆叠（"空无一人的街道"而非"没有人的街道"）',
      prop:
        '- 只描述道具本身：材质、颜色、形状、磨损/新旧程度、标志性细节；年代相关的道具须在开头标明年代与地域特征\n' +
        '- 产品图公式：「俯拍或三分之四斜侧视角 + 中性灰或纯色台面 + 柔和定向光 + 孤立主体」（如"俯拍产品图，一枚黄铜怀表置于中性灰水泥台面，柔和定向光从左上方45度照射，孤立主体"）\n' +
        '- 严禁：人物、手部、场景背景、环境描述；简洁纯色背景、产品级打光\n' +
        '- 材质与磨损状态必须具体（"黄铜表壳氧化发暗，表盖缠枝纹磨损"优于"旧怀表"）',
      global:
        '- 故事全局风格定义：贯穿全片所有图像生成的系统级风格基调，写「人物装束基调 + 建筑环境基调 + 整体视觉风格」\n' +
        '- 示例：现代办公室故事 → "现代写实人物，现代都市装束，现代建筑，精英面孔，写实风格"；古代武侠故事 → "古装人物，传统汉服，古代建筑，水墨风格"\n' +
        '- 只写全局视觉基调，不写具体角色的长相细节，不写具体某个场景的陈设细节',
      portrait:
        '- 开头以「年代+年龄+国别+性别」标明人物身份（如"2026年，22岁中国女性，…"）；年龄跨度变体必须写明目标年龄与该年龄段的外貌变化（如"70岁中国男性，两鬓花白，眼角皱纹明显，背微驼"——形象照以头像为参考图生成，面部老化/年轻化必须靠提示词里的年龄描述驱动）\n' +
        '- 只写纯着装：服装颜色/材质/款式、鞋履、配饰、发型状态；不得添加剧本与原提示词中没有的着装信息\n' +
        '- 严禁：剧情动作（摘下帽子/挽起袖口/取下耳环放在桌上）；展示性动作（露出耳后小痣/撩起头发露出额头）；身体标记（痣/疤痕/纹身/胎记——由头像提示词承载，形象照不重复）；情绪/表情/神态（神情憔悴/眼神躲闪）；场景/道具/摆放描述（坐在床边/手里拿着缴费单）\n' +
        '- 形象照以头像为参考图生成（图生图），面部特征以头像为准，不在提示词中重复五官描述',
      firstFrame:
        '- 首帧提示词是纯静态定格画面：严禁动态过程词（渐渐/缓缓/开始）、对白、运镜描述\n' +
        '- 写镜头能拍到的可见内容：场景环境、人物位置与姿势、表情情绪落点、关键道具状态、光线\n' +
        '- 结构化标签必须完整保留：`@<role character-id="...">角色名</role>`、`#<scene scene-id="...">场景名</scene>`、`@<portrait character-id="..." portrait-index="N">形象照名</portrait>`、`【道具:名】`——标签文本与属性值（character-id/scene-id/portrait-index）原样保留，不得删除或改动；已有的形象照标注不得丢失\n' +
        '- 该首帧是该片段的起始画面，与片段简介/分镜内容的起始状态保持一致',
      lastFrame:
        '- 尾帧提示词是纯静态定格画面：严禁动态过程词、对白、运镜描述\n' +
        '- 写镜头能拍到的可见内容：场景环境、人物位置与姿势、表情情绪落点、关键道具状态、光线\n' +
        '- 结构化标签必须完整保留（同首帧规则），已有的形象照标注不得丢失\n' +
        '- 尾帧是该片段的结束画面，必须与片段内容的结尾状态一致；下一片段首帧将承接该画面，修改时不得破坏可承接性',
      firstLastFrameVideo:
        '- 首尾帧视频提示词描述首帧到尾帧之间的视频过程：动作与运镜，从首帧状态自然演变到尾帧状态\n' +
        '- **`{}` 之外严禁出现角色姓名与人称代词**——人物一律用视觉特征指代（如「黑发女子」「穿青色长袍的男子」「白发老人」），与首尾帧画面中的人物外观对应\n' +
        '- 对白以 `{台词}` 格式嵌入且必须是台词原文，禁止新增或改写台词；`{}` 内一个字都不许加标记，发现混入标签必须剥回纯文本\n' +
        '- 末尾画面约束（无字幕/无水印等）不得丢失；不写秒数分配（时长由系统控制）',
      shot:
        '- 结构化标签红线：`@<role character-id="...">角色名</role>`、`#<scene scene-id="...">场景名</scene>`、`@<portrait character-id="..." portrait-index="N">形象照名</portrait>` 标签文本与属性值必须原样保留，不得删除标签、不得改动标签内文字或属性值；已有的 @<portrait> 形象照标注不得丢失，也不得给没有形象照清单的角色编造标注\n' +
        '- `{台词}` 对白是配音与字幕原文的红线保护区：一个字都不许改、不许增删；`{}` 内禁止出现任何标记（发现混入必须剥回纯文本）；说话者全名必须紧贴 `{对白}`（固定句式「说话者全名 + 短动作 + 说话动词 + {对白}」），`{对白}` 之前不得出现其他角色名，其余表演描写写在 `{对白}` 之后\n' +
        '- 单镜只承载一个主体动作 + 一个主要运镜，写清结束帧画面状态；已有的子镜头结构（「镜头N：」「过肩镜头：」「特写：」「主观镜头：」等具名景别标识与「前景：」「后景：」层次）必须原样保留，严禁把子镜头压回一个没有标识的长句，也不要反向补切原本一镜到底的内容\n' +
        '- 画面描述部分（`{对白}` 之外）严禁人称代词（她/他/它/你/对方/那人/自己等），一律改为角色全名；每个动作都要有明确的人名主语\n' +
        '- 微表情写到「部位 + 变化方向」（起点→渐变→终点，如「攥紧的拳头从指节发白到一根根松开」），禁止「眼神复杂/神色凝重/表情到位」式套话；含对白的分镜必须写说话者的视线锚点且锚点是台词接收者\n' +
        '- 末尾画面约束（无字幕/无水印等）不得丢失；时长由分镜元数据管理，禁止在正文中改动秒数',
    };
    const kindLabel = kindLabels[options.kind] || options.kind;
    // 三模式隔离（2026-11-29）：分镜 / 首帧 / 尾帧 / 首尾帧视频四类字段的改写契约含创作口径
    // （视线落点、表演密度、首尾帧是否必须有人物与表情），随模式分化——story/mood 读各自
    // directives/REWRITE_RULES.md 的同名节；缺省 / 未知模式、以及资产类字段（头像、全身、
    // 音色、场景、道具、故事全局、形象照——三模式相同的生图与音色契约）走上方硬编码原文，
    // 付费短剧路径逐字不变。
    const modeRewriteRule = this.promptLoader.getModeRewriteRule(
      options.creationMode,
      options.kind,
    );
    const kindRule =
      (isModeRewriteKind(options.kind) ? modeRewriteRule : null) ??
      kindRules[options.kind] ??
      '';
    const ctx = options.context || {};

    // 注入文本防模板语法污染：值里的 {{ }} 会参与 renderTemplate 的条件块配对，
    // 导致大段模板被静默吞掉 → 一律中和为全角括号
    const safe = (v: unknown): string =>
      String(v ?? '')
        .replace(/\{\{/g, '｛｛')
        .replace(/\}\}/g, '｝｝');

    const originalPrompt = safe((options.prompt || '').trim()) || '（空——请按改写要求直接撰写这条提示词）';

    // 资产设定文本
    const assetLines: string[] = [];
    if (ctx.assetName) assetLines.push(`名称：${safe(ctx.assetName)}`);
    if (ctx.assetGender) assetLines.push(`性别：${safe(ctx.assetGender)}`);
    if (ctx.assetAge) assetLines.push(`年龄：${safe(ctx.assetAge)}`);
    if (ctx.assetDescription) assetLines.push(`描述：${safe(ctx.assetDescription)}`);
    if (ctx.assetMeta) assetLines.push(safe(ctx.assetMeta));
    const assetText = assetLines.join('\n');

    // 故事背景文本（改写 globalPrompt 本身时不再重复注入 era.globalPrompt）
    const era = ctx.era || {};
    const eraLines: string[] = [];
    for (const key of ['name', 'description', 'year', 'location', 'socialBackground', 'culturalFeatures', 'visualStyle']) {
      if (era[key]) eraLines.push(`${key}: ${safe(era[key])}`);
    }
    if (era.globalPrompt && options.kind !== 'global') {
      eraLines.push(`globalPrompt: ${safe(era.globalPrompt)}`);
    }
    const eraText = eraLines.join('\n');

    // 角色关系文本（只保留与当前角色相关的关系）
    const assetName = (ctx.assetName || '').trim();
    const relLines: string[] = [];
    for (const rel of ctx.relationships || []) {
      const from = safe(rel?.fromCharacterName || '');
      const to = safe(rel?.toCharacterName || '');
      if (assetName && from !== assetName && to !== assetName) continue;
      const desc = rel?.description ? `：${safe(rel.description)}` : '';
      relLines.push(`${from} → ${to}（${safe(rel?.relationship || '')}，强度 ${safe(rel?.intensity ?? '')}）${desc}`);
    }
    const relationshipsText = relLines.join('\n');

    // 同资产其他提示词（如改全身时参照头像提示词，保证同角色外貌一致）
    const siblingLines: string[] = [];
    for (const [key, value] of Object.entries(ctx.siblingPrompts || {})) {
      if (!value) continue;
      siblingLines.push(`${kindLabels[key] || key}：${safe(value)}`);
    }
    const siblingPromptsText = siblingLines.join('\n');

    const systemPrompt = this.promptLoader.renderTemplate(template, {
      kindLabel,
      kindRule,
      originalPrompt,
      requirement: safe(options.requirement.trim()),
      styleGuide: options.styleGuide ? safe(options.styleGuide) : '',
      styleAsset: options.styleAsset ? safe(options.styleAsset) : '',
      assetText,
      eraText,
      relationshipsText,
      siblingPromptsText,
    });

    // 剧本正文放 user 消息（与 review-assets 同构）；超长截头，防止撑爆上下文
    const scriptText = safe((ctx.script || '').trim()).slice(0, 30000);
    const userText = scriptText
      ? `剧本正文：\n${scriptText}`
      : '（未提供剧本正文，请以上下文信息与原提示词为准）';

    const startTime = Date.now();
    const taskLabel = `AI改写${kindLabel}`;
    console.log(`[AIModelService] 使用模型 ${modelId} ${taskLabel}`);
    try {
      const content = await this.callTextModel(modelId, systemPrompt, userText, taskLabel);
      console.log(`[AIModelService] ${taskLabel}完成 model=${modelId}, 总耗时=${Date.now() - startTime}ms`);
      return this.stripPromptRewriteWrapper(content);
    } catch (error) {
      console.error(`[AIModelService] ${taskLabel}失败:`, error);
      throw error;
    }
  }

  /**
   * 剥离改写结果外层包装（markdown 代码块围栏 / 成对包裹引号），返回纯提示词正文
   */
  private stripPromptRewriteWrapper(content: string): string {
    let text = (content || '').trim();
    const fence = text.match(/^```[\w-]*\s*\n([\s\S]*?)\n?```$/);
    if (fence) text = fence[1].trim();
    // 整体被成对引号包裹且内部无换行时剥离（提示词正文可能合法含引号，仅在整体包裹时剥）
    if (/^["「『“‘](?![\s\S]*\n)["」』”’]$/.test(text)) {
      text = text.slice(1, -1).trim();
    }
    return text;
  }

  /**
   * 将角色/场景数组渲染为提示词清单文本（供校验/修改模板使用）
   */
  /**
   * 为剧本角色生成 TTS 音色提示词与示例台词（参考音频生成用）：
   * 角色设定 + 剧情梗概交给文本模型，返回每个角色的官方格式声音描述与 ≥6 字台词
   */
  async generateVoicePrompts(
    modelId: string,
    options: {
      summary?: string;
      characters: Array<{
        name: string;
        gender?: string;
        description?: string;
        sampleLines?: string[];
      }>;
    },
  ): Promise<
    Array<{ name: string; voicePrompt: string; sampleLine: string }>
  > {
    const template = this.promptLoader.loadPromptTemplate(
      modelId,
      'drama/voice-prompts',
    );
    const charactersText = options.characters
      .map((c) => {
        const lines = [`角色名：${c.name}`];
        // 非人类角色（characterType=creature）：性别概念不适用，不向音色模型暴露 gender，
        // 避免模型给龙/魔兽硬套「男声/女声」（契约：creature 角色的 voicePrompt 由剧本分解直接产出）
        if (c.gender && c.gender !== '不适用') lines.push(`性别：${c.gender}`);
        if (c.description) lines.push(`设定：${c.description}`);
        if (c.sampleLines?.length) {
          lines.push(`台词摘录：${c.sampleLines.map((l) => `「${l}」`).join('')}`);
        }
        return lines.join('\n');
      })
      .join('\n\n');
    const systemPrompt = this.promptLoader.renderTemplate(template, {
      summary: options.summary?.trim() || '（未提供剧情梗概，请基于角色设定与台词判断）',
      characters: charactersText,
    });

    const startTime = Date.now();
    const taskLabel = '角色音色提示词生成';
    console.log(
      `[AIModelService] 使用模型 ${modelId} ${taskLabel}，角色数: ${options.characters.length}`,
    );
    try {
      const response = await this.modelSDK.process({
        modelId,
        taskType: 'text',
        operation: 'generate',
        input: { text: `请为以下 ${options.characters.length} 个角色生成音色提示词与示例台词。` },
        systemPrompt,
        parameters: {
          temperature: 0.4,
          maxTokens: 4000,
        },
        options: { timeout: 300000 },
      });
      console.log(
        `[AIModelService] ${taskLabel}完成 model=${modelId}, 总耗时=${Date.now() - startTime}ms, success=${response.success}`,
      );
      if (!response.success) {
        throw new Error(response.error?.message || `${taskLabel}失败`);
      }
      const content = response.data?.content || '';
      const jsonString = extractJsonString(content);
      if (!jsonString) {
        throw new Error(`${taskLabel}失败: 模型未返回有效 JSON`);
      }
      const parsed = JSON.parse(jsonString);
      if (!Array.isArray(parsed)) {
        throw new Error(`${taskLabel}失败: 模型返回的不是 JSON 数组`);
      }
      // 防御：只保留字段齐全的角色项
      const validNames = new Set(options.characters.map((c) => c.name));
      return parsed.filter(
        (m: any) =>
          m?.name && m?.voicePrompt && m?.sampleLine && validNames.has(m.name),
      );
    } catch (error) {
      console.error(`[AIModelService] ${taskLabel}失败:`, error);
      throw new Error(
        `${taskLabel}失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private buildAssetPromptListText(
    assets: any[],
    kind: 'character' | 'scene',
  ): string {
    if (!assets?.length) return '（无）';
    if (kind === 'character') {
      return assets
        .map((c) => {
          const lines = [`角色：${c.name}`];
          if (c.gender) lines.push(`  性别：${c.gender}`);
          if (c.age !== undefined && c.age !== '')
            lines.push(`  年龄：${c.age}`);
          if (c.description) lines.push(`  角色描述：${c.description}`);
          lines.push(`  形象提示词(imagePrompt)：${c.imagePrompt || '（空）'}`);
          lines.push(
            `  头像提示词(avatarPrompt)：${c.avatarPrompt || '（空）'}`,
          );
          if (c.voicePrompt)
            lines.push(`  音色提示词(voicePrompt)：${c.voicePrompt}`);
          return lines.join('\n');
        })
        .join('\n\n');
    }
    return assets
      .map((s) => {
        const lines = [`场景：${s.name}`];
        if (s.description) lines.push(`  场景描述：${s.description}`);
        if (s.location) lines.push(`  地点：${s.location}`);
        if (s.timeOfDay) lines.push(`  时间：${s.timeOfDay}`);
        if (s.season) lines.push(`  季节：${s.season}`);
        if (s.weather) lines.push(`  天气：${s.weather}`);
        lines.push(`  场景图提示词(imagePrompt)：${s.imagePrompt || '（空）'}`);
        return lines.join('\n');
      })
      .join('\n\n');
  }

  /**
   * 校验/修改片段提示词的提示词构建（同步调用与流式端点共用）：
   * 返回 { systemPrompt, userText }——userText 为剧本正文；
   * 深度思考引导（buildReviewThinkingInstruction）仅由流式端点对推理模型附加
   */
  buildEpisodeReviewPrompt(
    modelId: string,
    mode: 'review' | 'modify',
    options: {
      script: string;
      episodes: any[];
      characters?: any[];
      requirement?: string;
      /**
       * 创作模式（drama/story/mood）：把对应模式的片段分解结构规则注入校验/修改提示词，
       * 让审阅能按本项目节奏核对分镜秒数分配；缺省不注入（行为与改动前一致）。
       */
      creationMode?: string;
    },
  ): { systemPrompt: string; userText: string } {
    const template = this.promptLoader.loadPromptTemplate(
      modelId,
      resolvePromptType(
        mode === 'modify' ? 'drama/episode-prompt-modify' : 'drama/episode-prompt-review',
        options.creationMode,
      ),
    );
    const systemPrompt = this.promptLoader.renderTemplate(template, {
      episodes: this.buildEpisodePromptListText(options.episodes),
      characters: this.buildCharacterPortraitListText(options.characters),
      requirement: options.requirement || '',
      // 创作模式叠加层（片段分解结构规则）：注入后审阅可按本项目节奏核对秒数分配；
      // 未传 creationMode 时为空串 → 模板里的 {{#if episodeModeGuide}} 块整体移除
      episodeModeGuide: options.creationMode
        ? this.promptLoader.loadEpisodeModeOverlay(options.creationMode)
        : '',
    });
    return { systemPrompt, userText: `剧本正文：\n${options.script}` };
  }

  /**
   * 校验审阅片段提示词：根据剧本对片段生成产出的片段/分镜提示词进行合理性二次校验，输出审阅报告
   */
  async reviewEpisodePrompts(
    modelId: string,
    options: {
      script: string;
      episodes: any[];
      characters?: any[];
      /** 创作模式（可选）：注入模式叠加层，供审阅核对秒数分配与节奏 */
      creationMode?: string;
    },
  ): Promise<string> {
    const { systemPrompt, userText } = this.buildEpisodeReviewPrompt(
      modelId,
      'review',
      options,
    );
    return this.callTextModel(
      modelId,
      systemPrompt,
      userText,
      '校验审阅片段提示词',
    );
  }

  /**
   * 修改片段提示词：按用户修改要求对片段/分镜提示词进行修改，
   * 返回 JSON（仅包含需要修改的片段/分镜和字段）
   */
  async modifyEpisodePrompts(
    modelId: string,
    options: {
      script: string;
      episodes: any[];
      characters?: any[];
      requirement: string;
      /** 创作模式（可选）：注入模式叠加层，供修改时守住本项目节奏规则 */
      creationMode?: string;
    },
  ): Promise<{
    episodes: {
      id: string;
      videoPrompt?: string;
      firstFramePrompt?: string;
      lastFramePrompt?: string;
      firstLastFrameVideoPrompt?: string;
      shots?: {
        id: string;
        prompt?: string;
        referencePrompt?: string;
        [key: string]: any;
      }[];
      /** 新增片段时输出 */
      title?: string;
      description?: string;
      /** 删除片段标记 */
      deleted?: boolean;
      [key: string]: any;
    }[];
  }> {
    const { systemPrompt, userText } = this.buildEpisodeReviewPrompt(
      modelId,
      'modify',
      options,
    );

    const startTime = Date.now();
    const taskLabel = '修改片段提示词';
    console.log(`[AIModelService] 使用模型 ${modelId} ${taskLabel}`);
    try {
      const isVolcEngineModel =
        modelId.includes('volcengine') || modelId.includes('doubao');
      // maxTokens 32000：本路径只做「片段提示词修改」（不重生成整集），与整集生成的
      // EPISODE_GENERATION_MAX_TOKENS(72k) 预算相互独立。推理模型的 reasoning 与 content
      // 共享该额度，「增加片段」类要求需输出完整新片段 JSON（含分镜/首尾帧），
      // 16000 会被 reasoning 耗尽导致 content 为空
      const parameters: Record<string, any> = {
        temperature: 0.5,
        maxTokens: 32000,
      };
      // 非火山引擎模型需要设置 responseFormat 以确保返回 JSON
      if (!isVolcEngineModel) {
        parameters.responseFormat = { type: 'json_object' };
      }
      // timeout 600s：32000 maxTokens 非流式生成远超 adapter 默认 180s
      const response = await this.modelSDK.process({
        modelId,
        taskType: 'text',
        operation: 'generate',
        input: { text: userText },
        systemPrompt,
        parameters,
        options: { timeout: 600000 },
      });
      console.log(
        `[AIModelService] ${taskLabel}完成 model=${modelId}, 总耗时=${Date.now() - startTime}ms, success=${response.success}`,
      );
      if (!response.success) {
        throw new Error(response.error?.message || `${taskLabel}失败`);
      }
      const content = response.data?.content || '';
      const jsonString = extractJsonString(content);
      if (!jsonString) {
        // content 为空但 reasoning 有内容 = maxTokens 被推理耗尽（推理模型 reasoning 与 content 共享额度）
        const hasReasoning = !!response.data?.extra?.reasoningContent;
        throw new Error(
          hasReasoning && !content.trim()
            ? `${taskLabel}失败: 模型输出超出长度限制（推理占用过多），请缩小修改范围或分多次修改后重试`
            : `${taskLabel}失败: 模型未返回有效 JSON`,
        );
      }
      const parsed = JSON.parse(jsonString);
      return {
        episodes: Array.isArray(parsed.episodes) ? parsed.episodes : [],
      };
    } catch (error) {
      console.error(`[AIModelService] ${taskLabel}失败:`, error);
      throw new Error(
        `${taskLabel}失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 将片段数组渲染为提示词清单文本（供校验/修改模板使用）。
   * 发送前剥离 <img> 标签与 [图N] 标记：shot.prompt 中的图片标签带超长 OSS 地址，
   * 会淹没模型注意力导致审阅质量差、修改时复读原文；结构标签 @<role>/@<portrait> 保留。
   */
  private buildEpisodePromptListText(episodes: any[]): string {
    const stripNoise = (text: string): string =>
      (text || '')
        .replace(/<img[^>]*>/g, '')
        .replace(/\[图\d+\]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!episodes?.length) return '（无）';
    return episodes
      .map((ep, epIndex) => {
        const lines = [
          `片段 ${epIndex + 1}：${ep.title || ''}（id: ${ep.id}）`,
        ];
        // 衍生（延续）标记：供校验审阅核验相邻片段的衍生状态是否与场景切换事实一致
        lines.push(`  衍生标记(isDerivative)：${ep.isDerivative === true}`);
        if (ep.description) lines.push(`  片段描述：${ep.description}`);
        lines.push(
          `  视频提示词(videoPrompt)：${stripNoise(ep.videoPrompt) || '（空）'}`,
        );
        if (ep.firstFramePrompt !== undefined) {
          lines.push(
            `  首帧提示词(firstFramePrompt)：${stripNoise(ep.firstFramePrompt) || '（空）'}`,
          );
        }
        if (ep.lastFramePrompt !== undefined) {
          lines.push(
            `  尾帧提示词(lastFramePrompt)：${stripNoise(ep.lastFramePrompt) || '（空）'}`,
          );
        }
        if (ep.firstLastFrameVideoPrompt) {
          lines.push(
            `  首尾帧视频提示词(firstLastFrameVideoPrompt)：${stripNoise(ep.firstLastFrameVideoPrompt)}`,
          );
        }
        (ep.shots || []).forEach((shot: any, shotIndex: number) => {
          lines.push(`  分镜 ${shotIndex + 1}（id: ${shot.id}）：`);
          // 时长一并带上：核查链的「秒数差异化 / 总时长加总 / 台词占比」需要逐镜秒数，
          // 缺了它只能靠猜 ⇒ 时长类结论全是幻觉（2026-11-12 复核补上）
          if (shot.duration !== undefined && shot.duration !== null) {
            lines.push(`    分镜时长(duration)：${shot.duration}s`);
          }
          lines.push(
            `    分镜提示词(prompt)：${stripNoise(shot.prompt) || '（空）'}`,
          );
          if (shot.referencePrompt !== undefined) {
            lines.push(
              `    参考图提示词(referencePrompt)：${stripNoise(shot.referencePrompt) || '（空）'}`,
            );
          }
        });
        return lines.join('\n');
      })
      .join('\n\n');
  }

  /**
   * 将角色数组渲染为"角色名 + id + 形象照名列表"清单文本
   * 供片段提示词校验/修改时核对 @<portrait> 标签的 character-id 归属
   */
  private buildCharacterPortraitListText(characters?: any[]): string {
    if (!characters?.length)
      return '（未提供角色清单，跳过形象照引用一致性检查）';
    return characters
      .map((c) => {
        const ageInfo = c.age ? ` [年龄: ${c.age}]` : '';
        const portraitNames = (c.fullBodyImages || [])
          .map((img: any, idx: number) =>
            img?.name ? `${img.name}(index=${idx})` : null,
          )
          .filter(Boolean);
        const portraits =
          portraitNames.length > 0 ? portraitNames.join('、') : '无形象照';
        return `角色：${c.name}${ageInfo}（id: ${c.id}）\n  形象照：${portraits}`;
      })
      .join('\n');
  }

  /**
   * 统一的文本模型调用（校验/修改等单轮文本任务共用）
   */
  private async callTextModel(
    modelId: string,
    systemPrompt: string,
    userText: string,
    taskLabel: string,
  ): Promise<string> {
    const startTime = Date.now();
    console.log(`[AIModelService] 使用模型 ${modelId} ${taskLabel}`);
    try {
      const response = await this.modelSDK.process({
        modelId,
        taskType: 'text',
        operation: 'generate',
        input: { text: userText },
        systemPrompt,
        parameters: {
          temperature: 0.5,
          maxTokens: 12000,
        },
        options: { timeout: 600000 },
      });
      console.log(
        `[AIModelService] ${taskLabel}完成 model=${modelId}, 总耗时=${Date.now() - startTime}ms, success=${response.success}, content长度=${response.data?.content?.length || 0}`,
      );
      if (!response.success) {
        throw new Error(response.error?.message || `${taskLabel}失败`);
      }
      const content = response.data?.content?.trim();
      if (!content) {
        throw new Error(`${taskLabel}失败: 模型未返回内容`);
      }
      return content;
    } catch (error) {
      console.error(`[AIModelService] ${taskLabel}失败:`, error);
      throw new Error(
        `${taskLabel}失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // ============ 片段生成 ============

  async generateEpisodes(
    modelId: string,
    options: EpisodeGenerationOptions,
  ): Promise<{
    episodes: Episode[];
    truncated?: boolean;
    repairStrategy?: string;
  }> {
    console.log(`[AIModelService] 使用模型 ${modelId} 生成片段`);

    try {
      // 从模型目录加载提示词
      const systemPrompt = this.buildEpisodeGenerationPrompt(modelId, options);

      // 构建请求参数
      // 正文预算 = EPISODE_GENERATION_MAX_TOKENS（72k，= 6 拍 × 12k）。
      // 旧值 32000 低于「3 拍 ≈ 36k 正文」的期望值，正文本体就会撞上限；
      // 各 adapter 仍会按模型 maxOutputTokens 封顶并追加推理缓冲，小上限模型自动退化。
      const parameters: Record<string, any> = {
        temperature: 0.7,
        maxTokens: EPISODE_GENERATION_MAX_TOKENS,
      };

      const isVolcEngineModel =
        modelId.includes('volcengine') || modelId.includes('doubao');
      if (!isVolcEngineModel) {
        parameters.responseFormat = { type: 'json_object' };
      } else {
        console.log(
          `[AIModelService] 火山引擎模型 ${modelId} 不支持 response_format 参数，依赖提示词要求 JSON 格式`,
        );
      }

      // 使用统一SDK
      // timeout 2400s（40min，单次）：32k 输出 @ 实测 17 t/s ≈ 33 分钟，30min 会误杀；
      // Bull 全局 attempts=3 ⇒ 最坏 120min，前端队列轮询放宽到 130min 兜住；
      // 真停滞仍由适配器空闲/总超时兜底。
      console.log(
        `[AIModelService] 片段生成: model=${modelId} maxTokens=${parameters.maxTokens} timeout=2400000ms`,
      );
      const response = await this.modelSDK.process({
        modelId,
        taskType: 'text',
        operation: 'generate',
        // 深度思考自检清单（2026-11-12）：**队列路径此前只有剧本、没有清单**，
        // 而流式路径一直带（episodes.controller generate-stream）——两条路径不一致。
        // 实测（dev 2026-11-12 13:51）：模型 32k 字推理链几乎逐条对应这份清单，
        // ⇒ 清单就是它的推理骨架。清单缺项 = 该维度不会被想起
        // （镜内子镜头规则因此在 27 个分镜里 0 命中）。
        // 这里补齐队列路径，让两条路径同源。
        input: {
          text: `剧本：\n${options.script}\n${this.buildEpisodeThinkingInstruction(options.creationMode)}`,
        },
        systemPrompt,
        parameters,
        options: { timeout: 2400000 },
      });

      if (!response.success) {
        throw new Error(response.error?.message || '生成片段失败');
      }

      // 解析 + 补全（Detailed 版：携带截断标记，同步/异步队列路径透传给前端告警，
      // 与流式端点同源——修复管线丢弃性截断时 truncated=true，「静默不全」变可见）
      const { episodes, truncated, repairStrategy } =
        this.finalizeGeneratedEpisodesDetailed(
          response.data.content || '',
          options,
        );
      return { episodes, truncated, repairStrategy };
    } catch (error) {
      console.error(`[AIModelService] 生成片段失败:`, error);
      throw new Error(
        `生成片段失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 片段生成的深度思考引导（仅流式深度思考端点附加）：
   * 推理模型在思考阶段先逐项自检分镜方案，再输出最终 JSON
   */
  buildEpisodeThinkingInstruction(creationMode?: string): string {
    // 三模式隔离（2026-11-29）：story/mood 读外置指令「episode-generate」节
    const external = this.promptLoader.getModeThinkingGuide(creationMode, 'episode-generate');
    if (external) return external;
    return [
      '',
      '【深度思考与自检要求】',
      '输出分镜 JSON 前先在思考中逐项自检：',
      '1. 节拍覆盖：剧本的每个片段节拍都有对应分镜，无遗漏无重复，顺序与剧本一致',
      '2. 提示词一致性：每个 shot 的 prompt/台词与剧本内容一致，不得虚构剧本中不存在的情节',
      '3. 资产引用：角色用已有的形象照名称引用、场景用已有场景名，名称与提供的清单逐字一致',
      '4. 结构合规：每集时长、shot 时长、台词字数符合时长约束（语速口径见《导演核心协议》「对白容量口径」，正常 6 字/秒）',
      '5. JSON 完整：所有字段齐全、无多余逗号、无markdown代码块包裹',
      '6. 剧本逐句覆盖 → 机位落点：逐个 shot 回到**剧本原文**核对——这个 shot 对应的那几段话里，'
        + '每一条独立事件句（出现新主体或新动作就是一条）都找到落点了吗？'
        + '把每条事件句逐个翻译成一段机位，**全部写进该 shot 的 `beats` 数组**'
        + '（每项 {"scriptLine": "对应哪句原文", "camera": "景别+运镜", "text": "这一段负责的一件事"}），'
        + '第 1 段的 camera 写「景别+运镜」，第 2 段起写具名景别、不写秒数，text 不重复已写过的内容；'
        + '关键动作（受伤流血/攥拳/凶器出鞘/信物掉落/阻挡堵路/道具被操作）单独成一个 `camera:"特写"` 的段。'
        + '**这是覆盖题不是判断题：剧本写了、画面没拍 = 那一段在成片里直接消失。**'
        + '**注意：不要把机位段写进 `prompt` 字段（输出格式里 prompt 不写），正文由 beats 合成。**',
      '自检完成后输出最终 JSON（episodes 数组）。',
    ].join('\n');
  }

  /**
   * 片段生成结果解析与补全（同步 generateEpisodes 与流式端点共用）：
   * JSON 修复解析 → 注入时间戳/角色/场景信息 → enrich
   */
  finalizeGeneratedEpisodes(
    content: string,
    options: EpisodeGenerationOptions,
  ): Episode[] {
    return this.finalizeGeneratedEpisodesDetailed(content, options).episodes;
  }

  /**
   * Detailed 版：额外携带截断标记——修复管线丢弃性截断（JSON 半截被截到
   * 最后一个完整片段）时 truncated=true，流式端点透传给前端告警，
   * 「静默不全」变可见。episodes 内容与 finalizeGeneratedEpisodes 恒等。
   */
  finalizeGeneratedEpisodesDetailed(
    content: string,
    options: EpisodeGenerationOptions,
  ): {
    episodes: Episode[];
    truncated?: boolean;
    repairStrategy?: string;
  } {
    // 生成时间戳
    const timestamp = Date.now();

    // 解析返回的 JSON 数据
    const parsedResult = this.parseEpisodeGenerationResponse(content);
    const parsedData = parsedResult.data;
    console.log(
      `[AIModelService] 解析后 episodes 数量: ${parsedData.episodes?.length ?? 0}`,
    );
    if (parsedData.episodes?.length > 0) {
      console.log(
        `[AIModelService] 第一个 episode 字段:`,
        Object.keys(parsedData.episodes[0]),
      );
      console.log(
        `[AIModelService] 第一个 episode shots 数量:`,
        parsedData.episodes[0].shots?.length ?? 0,
      );
    }

    // ===== 复读去重（2026-11-16 自愈兜底）=====
    // 模型在长输出里可能复读剧本的后半段 ⇒ 一集产出 74 个 episode（正常 12-24 个），
    // 整集 JSON 近 100 万字符 ⇒ 撞模型输出预算被截断 ⇒ 成片一半是重复画面。
    // 用剧本节拍做锚点：同一拍内台词被前面的 episode 全部覆盖 ⇒ 判定复读 ⇒ 丢弃。
    if (parsedData.episodes?.length > 0 && options.script) {
      const dedup = dedupRepeatedEpisodes(
        parsedData.episodes as any,
        options.script,
      );
      if (dedup.removed > 0) {
        console.warn(
          `[AIModelService] 检测到模型复读剧本，丢弃 ${dedup.removed} 个重复 episode：` +
          dedup.details
            .map((d) => `第${d.index + 1}个(拍${d.beat}《${d.title}》)`)
            .join('、'),
        );
        parsedData.episodes = dedup.episodes as any;
      }
    }

    // 转换字符和场景信息
    const characterInfos: CharacterInfo[] = (options.characters || []).map(
      (c) => ({
        id: c.id || '',
        name: c.name || '',
        description: c.description,
        avatarUrl: c.avatarUrl || (c.avatarUrls && c.avatarUrls[0]),
        fullBodyUrl:
          c.fullBodyUrl ||
          (c.fullBodyUrls && c.fullBodyUrls[0]) ||
          (c.fullBodyImages && c.fullBodyImages[0]?.imageUrl),
      }),
    );

    const sceneInfos: SceneInfo[] = (options.scenes || []).map((s) => ({
      id: s.id || '',
      name: s.name || '',
      description: s.description,
      imageUrl: s.imageUrl || (s.imageUrls && s.imageUrls[0]),
    }));

    const episodes = this.enrichEpisodes(
      parsedData.episodes || [],
      timestamp,
      characterInfos,
      sceneInfos,
      options.maxEpisodeDuration === 30 ? 30 : 15,
      (options.props || []) as SubjectNameEntry[],
      parseScriptDialogueSpeakers(options.script || ''),
    );
    console.log(`[AIModelService] enrichEpisodes 后数量: ${episodes.length}`);
    return {
      episodes,
      truncated: parsedResult.repair?.truncated,
      repairStrategy: parsedResult.repair?.strategy,
    };
  }

  buildEpisodeGenerationPrompt(
    modelId: string,
    options: EpisodeGenerationOptions,
  ): string {
    const { script, characters, scenes, props } = options;

    // 格式化角色列表（含年龄信息，帮助 LLM 区分同一人物的不同年龄阶段拆分角色）
    const charactersText =
      characters && characters.length > 0
        ? characters
            .map((c) => {
              const ageInfo = c.age ? ` [年龄: ${c.age}]` : '';
              return `- ${c.name}${ageInfo}: ${c.description || '暂无描述'}`;
            })
            .join('\n')
        : '暂无角色信息';

    // 格式化场景列表
    const scenesText =
      scenes && scenes.length > 0
        ? scenes
            .map((s) => `- ${s.name}: ${s.description || '暂无描述'}`)
            .join('\n')
        : '暂无场景信息';

    // 格式化道具列表
    const propsText =
      props && props.length > 0
        ? props
            .map((p) => `- ${p.name}: ${p.description || '暂无描述'}`)
            .join('\n')
        : '暂无线索道具信息';

    // 加载模板
    const template = this.promptLoader.loadPromptTemplate(
      modelId,
      resolvePromptType('drama/episode-generation', options.creationMode),
    );

    // 创作模式叠加层（drama 付费短剧 / story 故事短片 / mood 氛围情绪短片）：
    // 片段分解的结构规则随 step1 选择的创作模式分化，缺省/未知回退 drama（存量行为不变）
    const episodeModeGuide = this.promptLoader.loadEpisodeModeOverlay(
      options.creationMode,
    );
    console.log(
      `[buildEpisodeGenerationPrompt] creationMode=${options.creationMode || '(缺省→drama)'} 叠加层=${episodeModeGuide.length}字`,
    );

    // 剧本类型指引（题材）：不同题材 → 不同分镜（2026-11-29 三模式隔离：按模式读预设库）
    const genreGuide = this.promptLoader.loadGenreGuide(options.genre, options.creationMode);

    // 渲染模板
    const rendered = this.promptLoader.renderTemplate(template, {
      script: script, // 完整剧本
      characters: charactersText,
      scenes: scenesText,
      props: propsText,
      // 上集结尾状态与事件分桶：首集/未提供时传空串，模板的 {{#if}} 条件块自动移除
      previousEndingState: options.previousEndingState || '',
      eventBuckets: options.eventBuckets || '',
      episodeModeGuide,
      genreGuide,
      // 视觉风格契约（step1 电影风格/子风格/画风）：空串时 {{#if}} 条件块自动移除
      styleGuide: options.styleGuide || '',
      // 画幅镜头合同（2026-11-06）：按项目画幅抽对应那一节注入；
      // 缺省画幅 → 空串 → 条件块整体移除（行为退化为改动前）
      aspectRatioGuide: this.promptLoader.loadAspectRatioGuide(options.aspectRatio, options.creationMode),
    });

    // 片段时长规则叠加层：以请求注入的上限为准（15s 或 30s,30s 仅长片段模型如 seedance2.5 支持），
    // 覆盖模板中的默认时长约束
    const durationRule = this.buildEpisodeDurationRule(
      options.maxEpisodeDuration,
      options.creationMode,
    );

    return rendered + durationRule;
  }

  /**
   * 片段时长规则后缀（整集生成与单片段按简介重新生成共用）。
   * 以请求注入的上限为准（15s 或 30s），覆盖模板中的默认时长约束。
   */
  private buildEpisodeDurationRule(maxEpisodeDuration?: number, creationMode?: string): string {
    const maxTotal = maxEpisodeDuration === 30 ? 30 : 15;
    // 三模式隔离（2026-11-29）：story/mood 的时长规则外置于 directives/EPISODE_DURATION_RULE.md；
    // 未登记模式走下方硬编码原文（付费短剧路径逐字不变）
    const external = this.promptLoader.getModeDurationRule(creationMode, maxTotal);
    if (external) return external;
    const rhythm =
      maxTotal >= 30
        ? '0-6s 建立 / 6-12s 引入 / 12-18s 发展 / 18-24s 高潮 / 24-30s 落点留钩'
        : '0-3s 建立 / 3-6s 引入 / 6-9s 发展 / 9-12s 高潮 / 12-15s 落点留钩';
    return `

【本次生成的片段时长规则（优先级高于模板中任何默认时长约束）】
- 每个 episode 内所有 shots 的 duration 之和严禁超过 ${maxTotal} 秒；
- 单个 shot duration ≥ 3 秒且 ≤ 8 秒（长片段模型可到 10 秒）；每个 episode 2-5 个 shot；
- 每个 episode 的 shots 节奏结构按「${rhythm}」推进；
- 对白字数与时长适配：**正常语速 6 字/秒**（口径见《导演核心协议》「对白容量口径」），
  单镜时长下限 = 该镜对白字数 ÷ 6 + 1 秒；**单个 episode 的对白总量上限 35 字**（故事短片 40 字）——
  超了就把这一拍拆成多个 episode，**不要压语速**；
- 输出前逐集验算 duration 之和 ≤ ${maxTotal}。`;
  }

  /**
   * 单片段按新简介重新生成分镜的 prompt 构建：
   * 渲染 drama/episode-shots-regeneration 模板（命名契约/镜头合同/风格契约与整集生成同源），
   * 时长规则后缀与整集生成共用同一函数。
   */
  buildEpisodeShotsRegenerationPrompt(
    modelId: string,
    options: EpisodeShotsRegenerationOptions,
  ): string {
    const { characters, scenes, props } = options;

    const charactersText =
      characters && characters.length > 0
        ? characters
            .map((c) => {
              const ageInfo = c.age ? ` [年龄: ${c.age}]` : '';
              return `- ${c.name}${ageInfo}: ${c.description || '暂无描述'}`;
            })
            .join('\n')
        : '暂无角色信息';

    const scenesText =
      scenes && scenes.length > 0
        ? scenes
            .map((s) => `- ${s.name}: ${s.description || '暂无描述'}`)
            .join('\n')
        : '暂无场景信息';

    const propsText =
      props && props.length > 0
        ? props
            .map((p) => `- ${p.name}: ${p.description || '暂无描述'}`)
            .join('\n')
        : '暂无线索道具信息';

    const template = this.promptLoader.loadPromptTemplate(
      modelId,
      resolvePromptType('drama/episode-shots-regeneration', options.creationMode),
    );

    const episodeModeGuide = this.promptLoader.loadEpisodeModeOverlay(
      options.creationMode,
    );

    // 剧本类型指引（题材）：与整集生成同源（2026-11-29 三模式隔离：按模式读预设库）
    const genreGuide = this.promptLoader.loadGenreGuide(options.genre, options.creationMode);

    const rendered = this.promptLoader.renderTemplate(template, {
      title: options.title || '',
      description: options.description,
      characters: charactersText,
      scenes: scenesText,
      props: propsText,
      episodeModeGuide,
      genreGuide,
      // 可选段：空串时 {{#if}} 条件块自动移除（与整集生成同机制）
      styleGuide: options.styleGuide || '',
      // 画幅镜头合同（2026-11-06）：与整集生成同机制——按画幅抽一节注入，缺省则不注入
      // （2026-11-29 三模式隔离：story/mood 读各自 shared/ASPECT_RATIO_GUIDE）
      aspectRatioGuide: this.promptLoader.loadAspectRatioGuide(options.aspectRatio, options.creationMode),
      eventBuckets: options.eventBuckets || '',
      anchorPrevious: options.anchorPrevious || '',
      anchorNext: options.anchorNext || '',
    });

    console.log(
      `[buildEpisodeShotsRegenerationPrompt] title=「${options.title || ''}」 清单: 角色${characters?.length ?? 0}/场景${scenes?.length ?? 0}/道具${props?.length ?? 0} 叠加层=${episodeModeGuide.length}字`,
    );

    return rendered + this.buildEpisodeDurationRule(options.maxEpisodeDuration, options.creationMode);
  }

  /**
   * 单片段按新简介重新生成分镜：
   * 单次 LLM 调用（输出为单元素 episodes 数组，与整集生成同构）→ JSON 修复解析 →
   * enrichSingleEpisode（index=真实下标，prevEp=undefined——衍生归属由前端保留原值，
   * 此处判定的 isDerivative/continuity 仅为占位，不被采用）。
   * 返回的新 episode id/model 均为占位，前端更新时必须保留原值。
   */
  async regenerateEpisodeShots(
    modelId: string,
    options: EpisodeShotsRegenerationOptions,
  ): Promise<{ episode: Episode; truncated?: boolean; repairStrategy?: string }> {
    const systemPrompt = this.buildEpisodeShotsRegenerationPrompt(
      modelId,
      options,
    );
    const timestamp = Date.now();

    const parameters: Record<string, any> = {
      temperature: 0.7,
      maxTokens: 16000,
    };
    const isVolcEngineModel =
      modelId.includes('volcengine') || modelId.includes('doubao');
    if (!isVolcEngineModel) {
      parameters.responseFormat = { type: 'json_object' };
    }

    const response = await this.modelSDK.process({
      modelId,
      taskType: 'text',
      operation: 'generate',
      // 与流式路径同源（2026-11-12）：队列路径此前只有简介、没有自检清单，
      // 两条路径不一致 ⇒ 清单缺项的维度（镜内子镜头）模型根本不会想起。
      input: {
        text: `片段简介：\n${options.description}\n${this.buildEpisodeThinkingInstruction(options.creationMode)}`,
      },
      systemPrompt,
      parameters,
      options: { timeout: 600000 },
    });

    if (!response.success) {
      throw new Error(response.error?.message || '重新生成分镜失败');
    }

    const parsedResult = this.parseEpisodeGenerationResponse(
      response.data.content || '',
    );
    const rawEpisodes = parsedResult.data?.episodes || [];
    if (rawEpisodes.length === 0) {
      throw new Error('AI 未返回片段数据，请重试');
    }
    const rawEpisode = rawEpisodes[0];

    const characterInfos: CharacterInfo[] = (options.characters || []).map(
      (c) => ({
        id: c.id || '',
        name: c.name || '',
        description: c.description,
        avatarUrl: c.avatarUrl || (c.avatarUrls && c.avatarUrls[0]),
        fullBodyUrl:
          c.fullBodyUrl ||
          (c.fullBodyUrls && c.fullBodyUrls[0]) ||
          (c.fullBodyImages && c.fullBodyImages[0]?.imageUrl),
      }),
    );
    const sceneInfos: SceneInfo[] = (options.scenes || []).map((s) => ({
      id: s.id || '',
      name: s.name || '',
      description: s.description,
      imageUrl: s.imageUrl || (s.imageUrls && s.imageUrls[0]),
    }));

    const subShotStat = {
      shots: 0,
      shotsWithSubShots: 0,
      shotsMultiSegment: 0,
      items: 0,
      namedShotSegments: 0,
      withScriptLine: 0,
      shotsWithForeground: 0,
      shotsWithBackground: 0,
      shotsWithEmotionWord: 0,
      emotionWordInText: 0,
      emotionWordMissingInText: 0,
      emotionWordDuplicated: 0,
      emotionWordInjected: 0,
      dialogueSpeakersChecked: 0,
      dialogueSpeakersOk: 0,
      dialogueSpeakersFixed: 0,
      dialogueSpeakersMissing: 0,
      closeUpWithForeground: 0,
      singleSegmentShots: 0,
      dialogueTwoPartyShots: 0,
      dialogueTwoPartyWithOTS: 0,
      dialogueSingleSegmentShots: 0,
      backgroundBlurred: 0,
      shotsPlaceholder: 0,
      composeApplied: 0,
    };
    const episode = this.enrichSingleEpisode(
      rawEpisode,
      options.episodeIndex,
      {
        ...this.buildEnrichCtx(
          timestamp,
          characterInfos,
          sceneInfos,
          options.maxEpisodeDuration === 30 ? 30 : 15,
          (options.props || []) as SubjectNameEntry[],
        ),
        // 单片段重生成无"上一片段原始输出"上下文；衍生归属由前端保留原值
        prevEp: undefined,
        subShotStat,
      },
    );
    this.logSubShotStat(subShotStat);

    console.log(
      `[AIModelService] 按简介重新生成分镜完成: shots=${episode.shots?.length ?? 0} truncated=${parsedResult.repair?.truncated ?? false}`,
    );
    return {
      episode,
      truncated: parsedResult.repair?.truncated,
      repairStrategy: parsedResult.repair?.strategy,
    };
  }

  /**
   * 一句话故事描述 → 片段简介（Step4 片段卡片「生成简介」按钮）。
   * 轻量纯文本任务：渲染 drama/episode-synopsis-generation 模板（场景/角色清单），
   * 用户消息携带一句话描述；输出为纯文本简介（非 JSON），此处做保守清洗——
   * 剥代码块围栏/包裹引号/「简介：」类前缀，模型偶尔违反输出契约时不污染回填。
   */
  async generateEpisodeSynopsis(
    modelId: string,
    options: EpisodeSynopsisOptions,
  ): Promise<{ synopsis: string }> {
    const scenesText =
      options.scenes && options.scenes.length > 0
        ? options.scenes
            .map((s) => `- ${s.name}: ${s.description || '暂无描述'}`)
            .join('\n')
        : '暂无场景信息（按用户描述中的地点写环境，不新造场景名）';
    const charactersText =
      options.characters && options.characters.length > 0
        ? options.characters
            .map((c) => {
              const ageInfo = c.age ? ` [年龄: ${c.age}]` : '';
              return `- ${c.name}${ageInfo}: ${c.description || '暂无描述'}`;
            })
            .join('\n')
        : '暂无角色信息（按用户描述中出现的人名保留，不编造身份）';

    const template = this.promptLoader.loadPromptTemplate(
      modelId,
      resolvePromptType('drama/episode-synopsis-generation', options.creationMode),
    );
    const systemPrompt = this.promptLoader.renderTemplate(template, {
      scenes: scenesText,
      characters: charactersText,
    });

    console.log(
      `[generateEpisodeSynopsis] model=${modelId} 清单: 场景${options.scenes?.length ?? 0}/角色${options.characters?.length ?? 0} 描述=${(options.idea || '').slice(0, 60)}…`,
    );

    const response = await this.modelSDK.process({
      modelId,
      taskType: 'text',
      operation: 'generate',
      input: { text: `一句话故事描述：\n${options.idea}` },
      // maxTokens 与 regenerateEpisodeShots 同值：推理模型（如 kimi-k3）的思考过程
      // 计入输出预算，2000 会被思考吃光导致正文为空；简介正文仅 80-150 字，
      // 多余预算不消耗计费（按实际 token 计）
      parameters: { temperature: 0.7, maxTokens: 16000 },
      options: { timeout: 600000 },
    });

    if (!response.success) {
      throw new Error(response.error?.message || '生成片段简介失败');
    }

    const synopsis = this.cleanSynopsisText(response.data.content || '');
    if (!synopsis) {
      throw new Error('AI 返回内容为空，请重试或切换其他模型');
    }
    console.log(
      `[generateEpisodeSynopsis] 完成: ${synopsis.length}字 ${synopsis.slice(0, 50)}…`,
    );
    return { synopsis };
  }

  /** 简介输出清洗：剥代码块围栏/包裹引号/「简介：」类前缀与首尾空白 */
  private cleanSynopsisText(raw: string): string {
    let text = (raw || '').trim();
    // 代码块围栏（模型偶发把纯文本任务包成 ```…```）
    const fenceMatch = text.match(/^```[a-zA-Z]*\n([\s\S]*?)\n?```$/);
    if (fenceMatch) text = fenceMatch[1].trim();
    // 「简介：」类前缀
    text = text.replace(/^(片段)?简介[：:]\s*/, '').trim();
    // 成对包裹引号（整体被引号包裹时才剥，避免误剥台词引号）
    const quoteMatch = text.match(/^["“”'『「《]+([\s\S]*)["“”'』」》]$/);
    if (quoteMatch && quoteMatch[1].trim().length > 0) text = quoteMatch[1].trim();
    return text;
  }

  /**
   * 单片段按简介重新生成分镜的解析+富化（SSE 流式端点用；同步/队列路径在
   * regenerateEpisodeShots 内联同款逻辑）：parse → enrichSingleEpisode（真实下标，
   * prevEp=undefined）。返回 episode 的 id/model/isDerivative 为占位，前端保留原值。
   */
  finalizeShotsRegeneration(
    content: string,
    options: EpisodeShotsRegenerationOptions,
  ): { episode: any; truncated?: boolean; repairStrategy?: string } {
    const parsedResult = this.parseEpisodeGenerationResponse(content);
    const rawEpisodes = parsedResult.data?.episodes || [];
    if (rawEpisodes.length === 0) {
      throw new Error('AI 未返回片段数据，请重试');
    }
    const timestamp = Date.now();
    const characterInfos: CharacterInfo[] = (options.characters || []).map(
      (c) => ({
        id: c.id || '',
        name: c.name || '',
        description: c.description,
        avatarUrl: c.avatarUrl || (c.avatarUrls && c.avatarUrls[0]),
        fullBodyUrl:
          c.fullBodyUrl ||
          (c.fullBodyUrls && c.fullBodyUrls[0]) ||
          (c.fullBodyImages && c.fullBodyImages[0]?.imageUrl),
      }),
    );
    const sceneInfos: SceneInfo[] = (options.scenes || []).map((s) => ({
      id: s.id || '',
      name: s.name || '',
      description: s.description,
      imageUrl: s.imageUrl || (s.imageUrls && s.imageUrls[0]),
    }));
    // 2026-11-12 复核修正：SSE 版「按简介重新生成」这条路径原本**不传** subShotStat、
    // 也不调 logSubShotStat ⇒ 该路径**完全没有探针输出**（用户会误以为"这条路径没有分层"）。
    const subShotStat = {
      shots: 0,
      shotsWithSubShots: 0,
      shotsMultiSegment: 0,
      items: 0,
      namedShotSegments: 0,
      withScriptLine: 0,
      shotsWithForeground: 0,
      shotsWithBackground: 0,
      shotsWithEmotionWord: 0,
      emotionWordInText: 0,
      emotionWordMissingInText: 0,
      emotionWordDuplicated: 0,
      emotionWordInjected: 0,
      dialogueSpeakersChecked: 0,
      dialogueSpeakersOk: 0,
      dialogueSpeakersFixed: 0,
      dialogueSpeakersMissing: 0,
      closeUpWithForeground: 0,
      singleSegmentShots: 0,
      dialogueTwoPartyShots: 0,
      dialogueTwoPartyWithOTS: 0,
      dialogueSingleSegmentShots: 0,
      backgroundBlurred: 0,
      shotsPlaceholder: 0,
      composeApplied: 0,
    };
    const episode = this.enrichSingleEpisode(rawEpisodes[0], options.episodeIndex, {
      ...this.buildEnrichCtx(
        timestamp,
        characterInfos,
        sceneInfos,
        options.maxEpisodeDuration === 30 ? 30 : 15,
        (options.props || []) as SubjectNameEntry[],
      ),
      prevEp: undefined,
      subShotStat,
    });
    this.logSubShotStat(subShotStat);
    return {
      episode,
      truncated: parsedResult.repair?.truncated,
      repairStrategy: parsedResult.repair?.strategy,
    };
  }

  /**
   * 从 AI 响应文本中提取 JSON 字符串。
   * 返回 { data, repair? }：repair 仅在「修复管线实际丢弃了尾部内容」（截断修复）
   * 且解析成功时携带——上游据此对部分结构打 truncated 标记，静默残缺不再无声。
   */
  private parseEpisodeGenerationResponse(responseText: string): {
    data: any;
    repair?: { truncated: boolean; strategy: string };
  } {
    try {
      // 使用 extractJsonString 更精确地提取 JSON（处理代码块、包裹等）
      const jsonString = extractJsonString(responseText);
      console.log(
        `[AIModelService] extractJsonString 结果长度: ${jsonString?.length ?? 0}`,
      );
      if (!jsonString) {
        throw new Error('无法从响应中提取 JSON');
      }

      const parsed = JSON.parse(jsonString);
      console.log(
        `[AIModelService] JSON.parse 成功, episodes 类型: ${typeof parsed.episodes}, 是否为数组: ${Array.isArray(parsed.episodes)}`,
      );
      return { data: parsed };
    } catch (error) {
      console.error('[AIModelService] 解析片段生成 JSON 失败:', error);
      console.error('原始响应长度:', responseText.length);
      console.error(
        '原始响应末尾200字符:',
        responseText.substring(Math.max(0, responseText.length - 200)),
      );
      // 错误位置上下文(前120后60字符):定位值内未转义引号等具体坏点,
      // 只看末尾会漏判中前部错误(生产事故:1193 处 Expected ',' or '}' 排障全靠猜)
      const posMatch = /position (\d+)/.exec(
        error instanceof Error ? error.message : String(error),
      );
      if (posMatch) {
        const pos = Math.min(Number(posMatch[1]), responseText.length);
        console.error(
          `原始响应错误位置[${pos}]上下文:`,
          JSON.stringify(
            responseText.substring(Math.max(0, pos - 120), pos + 60),
          ),
        );
      }

      // 尝试修复不完整的 JSON（stats 出参捕获丢弃性截断）
      const repairStats: JsonRepairStats = { truncated: false, strategy: '' };
      const repairedJson = tryRepairIncompleteJson(responseText, repairStats);
      console.log(
        `[AIModelService] tryRepairIncompleteJson 结果长度: ${repairedJson?.length ?? 0} 截断修复: ${repairStats.truncated}(${repairStats.strategy})`,
      );
      if (repairedJson) {
        try {
          console.log('[AIModelService] 尝试使用修复后的 JSON 解析片段数据');
          const parsed = JSON.parse(repairedJson);
          console.log(
            `[AIModelService] 修复后 JSON.parse 成功, episodes 类型: ${typeof parsed.episodes}, 是否为数组: ${Array.isArray(parsed.episodes)}`,
          );
          return {
            data: parsed,
            repair: repairStats.truncated
              ? { truncated: true, strategy: repairStats.strategy }
              : undefined,
          };
        } catch (repairError) {
          console.error(
            '[AIModelService] 修复后的 JSON 仍然解析失败:',
            repairError,
          );
        }
      }

      throw new Error(
        `AI 返回的片段数据格式不正确: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 片段分镜总时长归一化：总时长超过 maxTotal 时按比例压缩各分镜时长。
   * 单分镜最低 2 秒；地板导致仍超限时从最长分镜逐个削减（极端情况兜底）。
   */
  private normalizeShotDurations(
    shots: any[],
    maxTotal: number,
    episodeLabel: string,
  ): any[] {
    const total = shots.reduce((sum, s) => sum + (s.duration || 0), 0);
    if (total <= maxTotal) return shots;

    const scale = maxTotal / total;
    const normalized = shots.map((s) => ({
      ...s,
      duration: Math.max(2, Math.round((s.duration || 0) * scale)),
    }));

    let sum = normalized.reduce((acc, s) => acc + s.duration, 0);
    while (sum > maxTotal) {
      const longest = normalized.reduce((a, b) =>
        b.duration > a.duration ? b : a,
      );
      if (longest.duration <= 2) break; // 全部触底，无法再压（极端情况）
      longest.duration -= 1;
      sum -= 1;
    }

    console.warn(
      `[AIModelService]「${episodeLabel}」分镜总时长 ${total}s 超过 ${maxTotal}s 上限，已按比例压缩为 ${sum}s`,
    );
    return normalized;
  }

  /**
   * 从分镜 prompt 中提取 {对白} 内容（dialogue 字段缺失时的兜底）。
   * 拼接所有 {...} 段，按出现顺序以换行连接；无对白时返回空字符串。
   */
  /**
   * 取一个分镜的**正文文本**（兼容两种契约）：
   * - 新契约：正文在 `beats[].text` 里（模型不写 prompt）
   * - 旧契约：`prompt` 是正文
   * 用于衍生判定等**读原始 episode** 的地方（enrich 之前，拿不到合成后的 shot）。
   */
  private shotTextOf(shot: any): string {
    if (!shot) return '';
    if (Array.isArray(shot.beats)) {
      const text = shot.beats
        .map((b: any) => (typeof b?.text === 'string' ? b.text : ''))
        .filter(Boolean)
        .join('\n');
      if (text) return text;
    }
    return typeof shot.prompt === 'string' ? shot.prompt : '';
  }

  private extractDialogueFromPrompt(prompt: string): string {
    if (!prompt) return '';
    const matches = prompt.match(/\{([^{}]+)\}/g);
    if (!matches || matches.length === 0) return '';
    return matches.map((m) => m.slice(1, -1).trim()).filter(Boolean).join('\n');
  }

  private enrichEpisodes(
    episodes: any[],
    timestamp: number,
    characters?: CharacterInfo[],
    scenes?: SceneInfo[],
    maxTotalDuration = 15,
    props?: SubjectNameEntry[],
    /** 剧本里的「台词 → 说话人」映射（**对白归属的权威来源**，2026-11-12） */
    scriptSpeakers?: Map<string, string>,
  ): Episode[] {
    const ctx = this.buildEnrichCtx(
      timestamp,
      characters,
      scenes,
      maxTotalDuration,
      props,
      scriptSpeakers,
    );
    const subShotStat = {
      shots: 0,
      shotsWithSubShots: 0,
      shotsMultiSegment: 0,
      items: 0,
      namedShotSegments: 0,
      withScriptLine: 0,
      shotsWithForeground: 0,
      shotsWithBackground: 0,
      shotsWithEmotionWord: 0,
      emotionWordInText: 0,
      emotionWordMissingInText: 0,
      emotionWordDuplicated: 0,
      emotionWordInjected: 0,
      dialogueSpeakersChecked: 0,
      dialogueSpeakersOk: 0,
      dialogueSpeakersFixed: 0,
      dialogueSpeakersMissing: 0,
      closeUpWithForeground: 0,
      singleSegmentShots: 0,
      dialogueTwoPartyShots: 0,
      dialogueTwoPartyWithOTS: 0,
      dialogueSingleSegmentShots: 0,
      backgroundBlurred: 0,
      shotsPlaceholder: 0,
      composeApplied: 0,
    };
    const enriched = episodes.map((ep, index) =>
      this.enrichSingleEpisode(ep, index, {
        ...ctx,
        // 衍生机械兜底需要上一片段的原始输出（description/shots 文本）
        prevEp: episodes[index - 1],
        subShotStat,
      }),
    );
    this.logSubShotStat(subShotStat);
    return enriched;
  }

  /** enrich 上下文（map 构建一次，整批/单片段复用） */
  private buildEnrichCtx(
    timestamp: number,
    characters?: CharacterInfo[],
    scenes?: SceneInfo[],
    maxTotalDuration = 15,
    props?: SubjectNameEntry[],
    /** 剧本「台词 → 说话人」映射（对白归属的权威来源，2026-11-12） */
    scriptSpeakers?: Map<string, string>,
  ) {
    // 构建角色和场景名称映射（用于替换）
    const characterMap = new Map<string, CharacterInfo>();
    const sceneMap = new Map<string, SceneInfo>();
    // 道具名称映射（主体清单里解析道具 id 用）
    const propMap = new Map<string, SubjectNameEntry>();

    if (characters) {
      characters.forEach((char) => {
        characterMap.set(char.name, char);
        // 同时添加不带空格的版本用于模糊匹配
        characterMap.set(char.name.trim(), char);
      });
    }

    if (scenes) {
      scenes.forEach((scene) => {
        sceneMap.set(scene.name, scene);
        sceneMap.set(scene.name.trim(), scene);
      });
    }

    if (props) {
      props.forEach((prop) => {
        if (!prop?.name) return;
        propMap.set(prop.name, prop);
        propMap.set(prop.name.trim(), prop);
      });
    }

    return {
      timestamp,
      characterMap,
      sceneMap,
      propMap,
      maxTotalDuration,
      scriptSpeakers,
      videoModels: ['SVD', 'DynamiCamera', 'MorphStudio'],
    };
  }

  /**
   * 单 episode 富化：shots 标记替换/id 兜底/默认分镜/时长钳制/videoPrompt 拼接/
   * 首尾帧提示词替换/衍生三级判定。整批 enrichEpisodes 与单片段按简介重新生成
   * （regenerateEpisodeShots）共用，index 必须为片段在整集中的真实下标
   * （衍生判定"第 1 个片段恒 false"与 model 轮转取值都依赖它）。
   * prevEp=上一片段原始输出（机械兜底用），单片段重生成场景传 undefined。
   */
  private enrichSingleEpisode(
    ep: any,
    index: number,
    ctx: {
      timestamp: number;
      characterMap: Map<string, CharacterInfo>;
      sceneMap: Map<string, SceneInfo>;
      propMap: Map<string, SubjectNameEntry>;
      maxTotalDuration: number;
      videoModels: string[];
      prevEp?: any;
      /** 剧本「台词 → 说话人」映射（对白归属的权威来源，2026-11-12） */
      scriptSpeakers?: Map<string, string>;
      /** 子镜头统计累加器（出口探针，见 logSubShotStat） */
      subShotStat?: {
        shots: number;
        shotsWithSubShots: number;
        shotsMultiSegment: number;
        items: number;
        namedShotSegments: number;
        withScriptLine: number;
        shotsWithForeground: number;
        shotsWithBackground: number;
        shotsWithEmotionWord: number;
        emotionWordInText: number;
        emotionWordMissingInText: number;
        emotionWordDuplicated: number;
        emotionWordInjected: number;
        dialogueSpeakersChecked: number;
        dialogueSpeakersOk: number;
        dialogueSpeakersFixed: number;
        dialogueSpeakersMissing: number;
        closeUpWithForeground: number;
        singleSegmentShots: number;
        dialogueTwoPartyShots: number;
        dialogueTwoPartyWithOTS: number;
        dialogueSingleSegmentShots: number;
        backgroundBlurred: number;
        shotsPlaceholder: number;
        composeApplied: number;
      };
    },
  ): Episode & {
    /** 未替换标记的原始拼接（整集生成产物既有扩展字段） */
    rawVideoPrompt?: string;
    rawFirstFramePrompt?: string;
    rawLastFramePrompt?: string;
    rawFirstLastFrameVideoPrompt?: string;
  } {
    const {
      timestamp,
      characterMap,
      sceneMap,
      propMap,
      maxTotalDuration,
      videoModels,
      scriptSpeakers,
    } = ctx;
    const prevEp = ctx.prevEp;
    const episodeId = randomUUID();

      // 子镜头统计（2026-11-12 出口探针，见下方 shots map 内注释）
      const subShotStat = ctx.subShotStat ?? {
        shots: 0,
        shotsWithSubShots: 0,
        shotsMultiSegment: 0,
        items: 0,
        namedShotSegments: 0,
        withScriptLine: 0,
        shotsWithForeground: 0,
        shotsWithBackground: 0,
        shotsWithEmotionWord: 0,
        emotionWordInText: 0,
        emotionWordMissingInText: 0,
        emotionWordDuplicated: 0,
        emotionWordInjected: 0,
        dialogueSpeakersChecked: 0,
        dialogueSpeakersOk: 0,
        dialogueSpeakersFixed: 0,
        dialogueSpeakersMissing: 0,
        closeUpWithForeground: 0,
        singleSegmentShots: 0,
        dialogueTwoPartyShots: 0,
        dialogueTwoPartyWithOTS: 0,
        dialogueSingleSegmentShots: 0,
        backgroundBlurred: 0,
        shotsPlaceholder: 0,
        composeApplied: 0,
      };

      // 本片段上一个 shot 的情绪词（用于「相邻 shot 情绪词不重复」探针）
      let lastEmotionWord = '';

      // 处理分镜数据
      let shots: any[] = (ep.shots || []).map(
        (shot: any, shotIndex: number) => {
          // 模型原 prompt：新契约下**不写**（正文由 beats 合成）⇒ 这里只是兜底底稿
          const modelPrompt = typeof shot.prompt === 'string' ? shot.prompt.trim() : '';

          // 镜内子镜头拼装（2026-11-12）：LLM 不会在散文 prompt 里自己写「过肩镜头：」
          // 「特写：」这类镜内分段标识（实测 27 个分镜 0 命中，而同批的「镜头N：」前缀
          // 与「保持面部特征稳定一致」后缀 27/27 命中）⇒ 子镜头改走**结构化字段**
          // `subShots`，由后端确定性拼进正文；字段缺省时逐字不变（向后兼容）。
          // 顺序：先拼子镜头、再统一做标记替换（子镜头文本里也可能带角色令牌）。
          // 机位段合成（2026-11-12）：模型不再写散文正文，改写「机位段数组」——
          // 段数由剧本句数决定（转录题），正文由后端合成（模型没有散文槽位可塞长句）。
          // beats 缺省/脏 ⇒ 逐字沿用模型原 prompt（向后兼容，存量行为零变化）。
          const beats = normalizeBeats(shot.beats);
          // 画面分层（2026-11-12）：前景/后景改走**结构化字段** `layers`——
          // 实测「要分层」写在共享合同里对模型是无效祈使句（29 个分镜 0 命中），
          // 而给了槽位（beats 字段 29/29 被填）就必然有值。缺省/脏 ⇒ 不注入（逐字不变）。
          const layers = normalizeLayers(shot.layers);
          // 情绪词（2026-11-12）：`emotionWord` 声明本 shot 选用的情绪类型，
          // 后端核对它是否真的落在正文里（声明了却没写进正文 = 没落地，只告警）。
          const emotionWord =
            typeof shot.emotionWord === 'string' ? shot.emotionWord.trim() : '';
          // 「模型自己写的情绪词」判定：**注入前**的正文里有没有它
          // （注入后必然有 ⇒ 那样判就永远看不出模型有多不听话）
          const modelTextHasEmotion = emotionWord
            ? beats.some((b) => (b.text || '').includes(emotionWord))
            : false;
          const composedRawPrompt0 = composePromptFromBeats(
            shot.beats,
            shotIndex,
            modelPrompt,
            layers,
            emotionWord,
          );
          // 对白归属修正（2026-11-12）：**剧本是权威**。
          // 实测 105 句对白里 59 句存在「另一个角色名离 {对白} 更近」的歧义
          // （「@李艾艾偏过脸看了一眼@李莉莉，眉梢舒展开来，说{…}」→ 台词被判给李莉莉 ⇒ 出片串台词）。
          // 这里按剧本口径把说话人标记补到说话动词前，让正文无歧义（只补标记，不改模型写的内容）。
          const speakerFix = fixDialogueSpeakers(composedRawPrompt0, scriptSpeakers);
          const composedRawPrompt = speakerFix.text;
          subShotStat.dialogueSpeakersChecked += speakerFix.checked;
          subShotStat.dialogueSpeakersOk += speakerFix.ok;
          subShotStat.dialogueSpeakersFixed += speakerFix.fixed;
          subShotStat.dialogueSpeakersMissing += speakerFix.missing;

          // 机位段统计（2026-11-12 出口探针）：段数是**导演决策**，
          // 两个极端都是错的 —— 0% 多段 = 从不切（该切的对话戏也不切），
          // 100% 多段 = 每镜都切（把"必须拆"做成配额 = 外行做法）。
          // 所以这里同时报单段/多段占比与平均段数，让人一眼看出分布偏到哪边。
          subShotStat.shots += 1;
          if (beats.length > 0) {
            subShotStat.shotsWithSubShots += 1;
            if (composedRawPrompt && composedRawPrompt !== modelPrompt) {
              subShotStat.composeApplied += 1;
            }
            subShotStat.items += beats.length;
            if (beats.length > 1) subShotStat.shotsMultiSegment += 1;
            else subShotStat.singleSegmentShots += 1;
            for (const b of beats) {
              if (b.camera && isNamedShot(b.camera)) subShotStat.namedShotSegments += 1;
              if (b.scriptLine) subShotStat.withScriptLine += 1;
            }
          }

          // 对话戏的机位覆盖（2026-11-12）：
          // 候选 = 本镜有对白、且全镜出现 ≥2 个角色（两人同框戏；分母含"只提到不登场"的假阳性，只作参考）
          // **单段对话镜** = 候选里**只有 1 段**的 ⇒ 面对面对话却一镜到底 = 该切没切
          //   （最精确的信号：不需要判断"是不是同框"——一镜到底的对话戏本来就该考虑正反打；
          //     隔门对白若只有 1 段会计进来，所以这是**相对指标**，不做绝对判定）
          // **已正反打** = 候选里带 `过肩镜头` 段的
          // 判定口径：**单段对话镜减少 + 已正反打增加** = 模型开始切了。
          const roleNames = new Set<string>();
          for (const m of composedRawPrompt.matchAll(/@角色[:：]([^(@\n]+)/g)) {
            roleNames.add(m[1].trim());
          }
          const hasDialogue =
            typeof shot.dialogue === 'string' && shot.dialogue.trim().length > 0;
          if (hasDialogue && roleNames.size >= 2) {
            subShotStat.dialogueTwoPartyShots += 1;
            // 一镜到底的对话戏 = 该切没切的最强信号（不需要判断"是不是同框"）
            if (beats.length <= 1) subShotStat.dialogueSingleSegmentShots += 1;
            if (beats.some((b) => (b.camera || '').includes('过肩'))) {
              subShotStat.dialogueTwoPartyWithOTS += 1;
            }
          }

          // 合成之后再算参考图与对白的兜底（2026-11-12 复核修正）：
          // 原先它们兜底的是 `shot.prompt`（新契约下恒为空 ⇒ 兜底成了字面量「场景描述」，
          // 参考图会拿这四个字去生成、对白会整条丢失）。现在一律以**合成后的正文**为底稿。
          const rawPrompt = composedRawPrompt || modelPrompt || '场景描述';
          if (rawPrompt === '场景描述') subShotStat.shotsPlaceholder += 1;
          const rawReferencePrompt =
            (typeof shot.referencePrompt === 'string' && shot.referencePrompt.trim()) ||
            rawPrompt;

          // 前景占比**不是越高越好**（特写脸部不该有前景遮挡）；背景则看处理方式：
          // 提到"虚/光斑/轮廓"的 = 走虚化处理，其余 = 可读/半藏（都是合法选择）。
          subShotStat.shotsWithForeground += layers?.foreground ? 1 : 0;
          subShotStat.shotsWithBackground += layers?.background ? 1 : 0;
          // 特写/大特写带前景 = 前景会**挡脸**（摄影常识：主体占满画面时前景只会挡戏）⇒ 单列风险计数
          if (
            layers?.foreground &&
            (shot.shotType === 'close_up' || shot.shotType === 'extreme_close_up')
          ) {
            subShotStat.closeUpWithForeground += 1;
          }
          // 白名单而非黑名单：「轮廓」在共享合同里是**可读**背景的写法（「远处人群的轮廓」），
          // 用 /虚|光斑|轮廓|化成/ 会把可读背景误判成虚化 ⇒ 虚化率虚高、误导判读
          if (
            layers?.background &&
            /半虚|虚化|化成|光斑|只剩[^，。]*轮廓/.test(layers.background) &&
            !/清晰/.test(layers.background)
          ) {
            subShotStat.backgroundBlurred += 1;
          }
          // 情绪词统计：声明率 + 真正写进正文的比例 + 片段内重复次数
          if (emotionWord) {
            subShotStat.shotsWithEmotionWord += 1;
            // 「已写进正文」按**注入前**的正文判定 = 模型自己写的；
            // 后端兜底注入的另计 —— 两个数分开才知道模型有多不听话
            if (modelTextHasEmotion) {
              subShotStat.emotionWordInText += 1;
            } else {
              subShotStat.emotionWordMissingInText += 1;
              subShotStat.emotionWordInjected += 1;
            }
            if (emotionWord === lastEmotionWord) {
              subShotStat.emotionWordDuplicated += 1;
            }
            lastEmotionWord = emotionWord;
          } else {
            // 口径：比的是**严格相邻**的两个 shot —— 没有声明的 shot 也要把"上一个"清空，
            // 否则 shot2 无声明、shot3 与 shot1 同词会被误报成"相邻重复"
            lastEmotionWord = '';
          }

          // 替换角色和场景标记
          const processedPrompt = this.replaceCharacterAndSceneMarkers(
            composedRawPrompt,
            characterMap,
            sceneMap,
          );
          const processedReferencePrompt = this.replaceCharacterAndSceneMarkers(
            rawReferencePrompt,
            characterMap,
            sceneMap,
          );

          return {
            id: shot.id || `shot-${timestamp}-${index}-${shotIndex}`,
            duration: Math.min(
              Math.max(shot.duration || 5, 1),
              maxTotalDuration,
            ), // 限制在 1-maxTotalDuration 秒
            cameraMovements: Array.isArray(shot.cameraMovements)
              ? shot.cameraMovements
              : ['static'],
            shotType: shot.shotType || 'medium',
            cameraAngle: shot.cameraAngle || 'eye_level',
            lighting: shot.lighting || 'natural',
            mood: shot.mood || 'bright',
            prompt: processedPrompt, // 替换标记后的提示词（已包含对白内容）
            rawPrompt: composedRawPrompt, // 原始提示词（含拼装进来的子镜头）
            referencePrompt: processedReferencePrompt, // 替换标记后的参考图提示词
            rawReferencePrompt: rawReferencePrompt, // 原始参考图提示词
            // 保留 LLM 输出的对白字段（供下游配音/字幕/时长校验）；
            // LLM 漏输出时从 prompt 的 {} 中提取兜底
            dialogue:
              typeof shot.dialogue === 'string' && shot.dialogue.trim()
                ? shot.dialogue
                : this.extractDialogueFromPrompt(composedRawPrompt),
          };
        },
      );

      // 如果没有分镜，创建默认分镜
      if (shots.length === 0) {
        const defaultShots = [
          {
            id: `shot-${timestamp}-${index}-0`,
            duration: 5,
            cameraMovements: ['static'],
            shotType: 'long',
            cameraAngle: 'eye_level',
            lighting: 'natural',
            mood: 'bright',
            rawPrompt: `${ep.title || '场景'} - 开场镜头，建立场景`,
          },
          {
            id: `shot-${timestamp}-${index}-1`,
            duration: 5,
            cameraMovements: ['push_in'],
            shotType: 'medium_close_up',
            cameraAngle: 'eye_level',
            lighting: 'soft',
            mood: 'warm',
            rawPrompt: `${ep.title || '场景'} - 主体动作，角色互动`,
          },
          {
            id: `shot-${timestamp}-${index}-2`,
            duration: 5,
            cameraMovements: ['pull_out'],
            shotType: 'medium',
            cameraAngle: 'eye_level',
            lighting: 'cinematic',
            mood: 'moody',
            rawPrompt: `${ep.title || '场景'} - 结尾镜头，完成叙事`,
          },
        ];

        shots = defaultShots.map((shot) => ({
          ...shot,
          prompt: this.replaceCharacterAndSceneMarkers(
            shot.rawPrompt,
            characterMap,
            sceneMap,
          ),
        }));
      }

      // 硬性约束：单片段分镜总时长 ≤ maxTotalDuration 秒（视频模型上限，默认 15,长片段模型 30）。
      // LLM 可能输出超限时长，生成出口统一钳制：按比例压缩（单分镜最低 2 秒）
      shots = this.normalizeShotDurations(
        shots,
        maxTotalDuration,
        ep.title || `片段${index + 1}`,
      );

      // 角色指代与对白归属兜底校验（2026-11-08 V12）：LLM 不守「禁代词 + 说话者紧贴对白」红线时，
      // 只打 warn 不自动改（自动改名可能破坏对白归属），把问题点显式暴露给调用方/人工，
      // 与 ensureEpisodeSceneReference 同一策略——LLM 在生成环节被提示词约束，这里是出口探针。
      this.ensureSpeakerAttribution({
        episodeTitle: ep.title || `片段${index + 1}`,
        shots,
        characterMap,
      });

      // 生成视频提示词（使用替换后的提示词）
      // 注意：prompt 中已包含 {对白内容}，无需再追加 dialogue
      const videoPromptLines = shots.map((s, idx) => {
        return `【分镜${idx + 1} | ${s.duration}s】${translateShotType(s.shotType)}，${translateCameraMovements(s.cameraMovements)}，${translateCameraAngle(s.cameraAngle)}，${translateLighting(s.lighting)}，${translateMood(s.mood)}氛围，${s.prompt}`;
      });

      // 生成原始视频提示词（未替换标记）
      // 注意：rawPrompt 中已包含 {对白内容}，无需再追加 dialogue
      const rawVideoPromptLines = shots.map((s, idx) => {
        return `【分镜${idx + 1} | ${s.duration}s】${translateShotType(s.shotType)}，${translateCameraMovements(s.cameraMovements)}，${translateCameraAngle(s.cameraAngle)}，${translateLighting(s.lighting)}，${translateMood(s.mood)}氛围，${s.rawPrompt || s.prompt}`;
      });

      // 处理首尾帧提示词
      const firstFramePrompt = ep.firstFramePrompt
        ? this.replaceCharacterAndSceneMarkers(
            ep.firstFramePrompt,
            characterMap,
            sceneMap,
          )
        : '';
      const lastFramePrompt = ep.lastFramePrompt
        ? this.replaceCharacterAndSceneMarkers(
            ep.lastFramePrompt,
            characterMap,
            sceneMap,
          )
        : '';
      const firstLastFrameVideoPrompt = ep.firstLastFrameVideoPrompt
        ? this.replaceCharacterAndSceneMarkers(
            ep.firstLastFrameVideoPrompt,
            characterMap,
            sceneMap,
          )
        : '';

      // 衍生片段标记（三级判定，宁 false 勿 true——错接=画面穿帮，漏接=仅放弃锚定）：
      // ① LLM 输出 continuity 四项自检（sameScene/sameCast/timeContinuous/anchorEnding）
      //    → 全 true 才衍生。同场景只是必要条件：同场景换人物组会串脸、时间跳跃硬接旧光线、
      //    上段结尾收束定格无动作可承接——旧"仅同场景"判定均会误选。
      // ② continuity 缺失 → 回退 continuesFromPrevious 旧字段（宽松解析布尔/字符串，
      //    严格 === 曾导致全量 false 回归；LLM 明确 false 时尊重、不兜底）。
      // ③ 旧字段也缺失 → 机械兜底：同场景 + 末镜/首镜出镜角色有交集
      //    （【角色:X】标记提取；双方都无角色标记时退回纯同场景）。
      // 第 1 个片段恒为 false（无上一片段可承接）。
      const rawContinues = ep.continuesFromPrevious;
      const rawContinuity = ep.continuity;
      let isDerivative = false;
      let continuityOut: Episode['continuity'] | undefined;
      const looseBool = (v: any): boolean =>
        v === true ||
        (typeof v === 'string' && v.trim().toLowerCase() === 'true');
      if (index > 0) {
        if (
          rawContinuity &&
          typeof rawContinuity === 'object' &&
          Object.keys(rawContinuity).length > 0
        ) {
          // ① 四项自检：全 true 才衍生；任一项缺失/非 true 视为 false
          const items = {
            sameScene: looseBool(rawContinuity.sameScene),
            sameCast: looseBool(rawContinuity.sameCast),
            timeContinuous: looseBool(rawContinuity.timeContinuous),
            anchorEnding: looseBool(rawContinuity.anchorEnding),
          };
          isDerivative = Object.values(items).every(Boolean);
          continuityOut = items;
          const llmFlag = looseBool(rawContinues);
          if (isDerivative !== llmFlag) {
            console.warn(
              `[AIModelService] 片段${index + 1}「${ep.title || ''}」continuity 与 continuesFromPrevious 矛盾` +
                `（continuity 四项=${JSON.stringify(items)}, continuesFromPrevious=${JSON.stringify(rawContinues)}）→ 以 continuity 为准`,
            );
          }
          console.log(
            `[AIModelService] 片段${index + 1}「${ep.title || ''}」continuity 自检: ` +
              `sameScene=${items.sameScene} sameCast=${items.sameCast} timeContinuous=${items.timeContinuous} anchorEnding=${items.anchorEnding} → isDerivative=${isDerivative}`,
          );
        } else if (rawContinues === undefined || rawContinues === null) {
          // ③ 机械兜底：同场景 + 末镜/首镜出镜角色有交集（双方都无角色标记时退回纯同场景）
          const shotPrompts = (e: any, which: 'first' | 'last') => {
            // 新契约下模型不写 prompt（正文在 beats 里）⇒ 必须从 beats 的 text 取，
            // 否则场景标记/角色令牌都取不到 ⇒ 续集衍生判定恒为 false（2026-11-12 复核修正）
            const list = (e?.shots || []).map((s: any) => this.shotTextOf(s));
            return which === 'first' ? (list[0] || '') : (list[list.length - 1] || '');
          };
          const castOf = (text: string): string[] => {
            // 出镜角色提取：兼容两种标记形态
            // ① 老格式 `【角色:名】` ② 新契约令牌 `@角色:名(年龄,形象照名)@`
            // 缺 continuity 时的机械兜底靠它判断首末镜角色交集——新契约下 LLM 不再输出【角色:】，
            // 不补令牌识别会让交集恒空、兜底退化成「只看同场景」（2026-11-06 契约升级）
            const names = Array.from(
              text.matchAll(/【\s*角色\s*[:：]\s*([^】（]+)/g),
            ).map((m) => m[1].trim());
            names.push(
              ...Array.from(text.matchAll(/@角色[:：]([^@（()）]+)/g)).map((m) =>
                m[1].trim(),
              ),
            );
            return Array.from(new Set(names.filter(Boolean)));
          };
          const prevScene = extractSceneMarker(
            `${prevEp?.description || ''}\n` +
              (prevEp?.shots || [])
                .map((s: any) => this.shotTextOf(s))
                .join('\n'),
          );
          const curScene = extractSceneMarker(
            `${ep.description || ''}\n` +
              (ep.shots || []).map((s: any) => this.shotTextOf(s)).join('\n'),
          );
          const sameScene = !!prevScene && prevScene === curScene;
          let castOverlap: boolean | null = null;
          if (sameScene) {
            const prevCast = castOf(shotPrompts(prevEp, 'last'));
            const curCast = castOf(shotPrompts(ep, 'first'));
            if (prevCast.length > 0 && curCast.length > 0) {
              castOverlap = prevCast.some((c) => curCast.includes(c));
            }
          }
          isDerivative = sameScene && castOverlap !== false;
          continuityOut = {
            sameScene,
            sameCast: castOverlap !== false,
            timeContinuous: sameScene,
            anchorEnding: sameScene,
          };
          console.log(
            `[AIModelService] 片段${index + 1}「${ep.title || ''}」缺失 continuity/continuesFromPrevious,` +
              `机械兜底: 同场景=${sameScene}(上=${prevScene || '(无)'} 本=${curScene || '(无)'}) ` +
              `末镜/首镜角色交集=${castOverlap === null ? '(无标记,退回同场景)' : castOverlap} → isDerivative=${isDerivative}`,
          );
        } else {
          // ② 回退旧字段
          isDerivative = looseBool(rawContinues);
          console.log(
            `[AIModelService] 片段${index + 1}「${ep.title || ''}」continuesFromPrevious=` +
              `${JSON.stringify(rawContinues)}(类型${typeof rawContinues}) → isDerivative=${isDerivative}`,
          );
        }
      }

      // 场景引用兜底校验 + 确定性修复（2026-11-07）：shot 级一个场景引用都没有时，
      // 从该片段的首尾帧/简介按场景名回捞并补进第一个分镜 —— 不依赖 LLM 自觉
      this.ensureEpisodeSceneReference({
        episodeTitle: ep.title || `片段${index + 1}`,
        shots,
        videoPromptLines,
        firstFramePrompt,
        lastFramePrompt,
        description: ep.description || '',
        sceneMap,
      });

      // ── 主体清单(2026-11-11)──────────────────────────────────────────
      // 在 IR 产出时一次性确定「本片段用到哪些角色/场景/道具、角色用了哪张形象照」，
      // 随片段数据一起下发并落库 —— 前端据此生成前置提示词(主体描述 + 参考图绑定)，
      // 不再从分镜文本里反向解析(反向解析有一堆隐式约定,极易与解析链漂移)。
      const subjectTexts: string[] = [];
      for (const s of shots as any[]) {
        if (s?.rawPrompt) subjectTexts.push(s.rawPrompt);
        if (s?.rawReferencePrompt) subjectTexts.push(s.rawReferencePrompt);
      }
      if (ep.firstFramePrompt) subjectTexts.push(ep.firstFramePrompt);
      if (ep.lastFramePrompt) subjectTexts.push(ep.lastFramePrompt);
      const subjects: EpisodeSubjectSpec[] = collectEpisodeSubjects({
        texts: subjectTexts,
        characterMap: characterMap as any,
        sceneMap: sceneMap as any,
        propMap,
      });

      return {
        id: episodeId,
        title: ep.title || `片段${index + 1}：剧情发展`,
        description: ep.description || '暂无描述',
        videoPrompt: videoPromptLines.join('\n\n'),
        rawVideoPrompt: rawVideoPromptLines.join('\n\n'),
        model: videoModels[index % videoModels.length],
        shots: shots,
        firstFramePrompt,
        rawFirstFramePrompt: ep.firstFramePrompt || '',
        lastFramePrompt,
        rawLastFramePrompt: ep.lastFramePrompt || '',
        firstLastFrameVideoPrompt,
        rawFirstLastFrameVideoPrompt: ep.firstLastFrameVideoPrompt || '',
        firstFrameDialogue: ep.firstFrameDialogue || '',
        lastFrameDialogue: ep.lastFrameDialogue || '',
        isDerivative,
        continuity: continuityOut,
        subjects,
      };
  }

  /**
   * 子镜头填充率统计日志（2026-11-12 出口探针）
   *
   * 为什么要它：模型对 `subShots` 的态度是「照抄 schema 但填空数组」
   * （实测 39/39 个分镜都是 `"subShots": []`）——只看最终提示词分不清
   * 「模型没填」与「后端没拼」。这个指标让下一次实测**一眼看数字**，
   * 不必再靠肉眼逐条翻提示词。
   */
  private logSubShotStat(stat: {
    shots: number;
    shotsWithSubShots: number;
    shotsMultiSegment: number;
    items: number;
    namedShotSegments: number;
    withScriptLine: number;
    shotsWithForeground: number;
    shotsWithBackground: number;
    shotsWithEmotionWord: number;
    emotionWordInText: number;
    emotionWordMissingInText: number;
    emotionWordDuplicated: number;
    emotionWordInjected: number;
    dialogueSpeakersChecked: number;
    dialogueSpeakersOk: number;
    dialogueSpeakersFixed: number;
    dialogueSpeakersMissing: number;
    closeUpWithForeground: number;
    singleSegmentShots: number;
    dialogueTwoPartyShots: number;
    dialogueTwoPartyWithOTS: number;
    dialogueSingleSegmentShots: number;
    backgroundBlurred: number;
    shotsPlaceholder: number;
    composeApplied: number;
  }): void {
    const shots = stat.shots;
    const withSub = stat.shotsWithSubShots;
    const multi = stat.shotsMultiSegment;
    const items = stat.items;
    const pct = (n: number) => (shots ? Math.round((n / shots) * 100) : 0);
    const single = stat.singleSegmentShots;
    const avgSeg = shots ? (items / shots).toFixed(2) : '0';
    console.log(
      `[AIModelService] 机位段统计: 分镜=${shots} 有段=${withSub}(${pct(withSub)}%) ` +
        `单段分镜=${single}(${pct(single)}%) 多段分镜=${multi}(${pct(multi)}%) 平均段数=${avgSeg} ` +
        `机位段总数=${items} 具名景别段=${stat.namedShotSegments} 带剧本原句段=${stat.withScriptLine} ` +
        `已合成=${stat.composeApplied} 占位符兜底=${stat.shotsPlaceholder}`,
    );
    console.log(
      `[AIModelService] 对话机位覆盖观测: 对话戏镜=${stat.dialogueTwoPartyShots} ` +
        `其中单段(该切没切)=${stat.dialogueSingleSegmentShots} ` +
        `已正反打=${stat.dialogueTwoPartyWithOTS} ` +
        `(判定口径：单段对话镜减少 + 已正反打增加 = 模型开始切了)`,
    );
    console.log(
      `[AIModelService] 画面分层统计: 分镜=${shots} ` +
        `用前景=${stat.shotsWithForeground}(${pct(stat.shotsWithForeground)}%) ` +
        `有后景=${stat.shotsWithBackground}(${pct(stat.shotsWithBackground)}%) ` +
        `背景虚化=${stat.backgroundBlurred}(${pct(stat.backgroundBlurred)}%) ` +
        `特写带前景(挡脸风险)=${stat.closeUpWithForeground} ` +
        `(前景是"要不要用"的决策、后景是"怎么处理"的决策——两个占比都不是越高越好)`,
    );
    console.log(
      `[AIModelService] 对白归属统计: 对白=${stat.dialogueSpeakersChecked} ` +
        `本来就对=${stat.dialogueSpeakersOk} ` +
        `后端补正=${stat.dialogueSpeakersFixed} ` +
        `剧本无此台词=${stat.dialogueSpeakersMissing} ` +
        `(判定口径：后端补正=0 ⇒ 模型自己就把说话人写在紧邻位置)`,
    );
    console.log(
      `[AIModelService] 情绪词统计: 分镜=${shots} ` +
        `声明情绪词=${stat.shotsWithEmotionWord}(${pct(stat.shotsWithEmotionWord)}%) ` +
        `已写进正文=${stat.emotionWordInText}(${pct(stat.emotionWordInText)}%) ` +
        `声明未落地=${stat.emotionWordMissingInText} 后端补写=${stat.emotionWordInjected} ` +
        `相邻重复=${stat.emotionWordDuplicated}`,
    );
  }

  /**
   * 场景引用兜底校验 + 确定性修复（2026-11-07）
   *
   * 背景：实测存在**整集没有【场景:】标记**的片段（且 shot 里连场景名都没提），
   * 而该片段的 firstFramePrompt / lastFramePrompt 里其实提到了场景 →
   * 提交视频时它**一张场景参考图都没有**（画面与项目场景设定脱节）。
   *
   * 这里做程序化兜底，不再依赖 LLM 自觉：
   * ① 检测 shot 级是否已有场景引用（【场景:…】/ #<scene …>）；
  /**
   * 角色指代与对白归属兜底校验（2026-11-08 V12，出口探针·只告警不自动改）
   *
   * 背景：V12 提示词红线要求——① 画面描述部分（{对白} 之外）严禁人称代词，一律用角色全名；
   * ② 说话者全名必须紧贴 {对白}（固定句式「说话者 + 短动作 + 说 + {对白}」），{对白} 前不得
   * 出现他人代词/他人名字。实测 LLM 仍可能写「@李艾艾探身向前，一把拉住**她的**手腕，
   * 手指从急切到慢慢收紧{电话关机…}」——名字离对白 30 多字，中间还有他人代词，
   * 下游视频模型无法判断「这句话是谁说的」。
   *
   * 这里做出口探针（与 ensureEpisodeSceneReference 同一策略——不依赖 LLM 自觉、不静默放过）：
   * ① 去掉 {对白} 后的画面描述里若含「她/他/它/我/你/咱/他们/此人/对方/那人/这人/人家/自己」
   *    → 打 warn（片段 + shot + 角色清单名）；
   * ② 每个 {对白} 之前的文本若出现角色清单里**其他角色**的名字（说话者只能是一个人，
   *    出现两人名字 = 归属歧义）→ 打 warn；
   * ③ {对白} 前 50 字内没有任何角色清单名（说话者名字离对白太远）→ 打 warn。
   * 自动改正不做——改名可能破坏对白归属语义，交提示词约束 + 人工。
   */
  private ensureSpeakerAttribution(params: {
    episodeTitle: string;
    shots: any[];
    characterMap: Map<string, CharacterInfo>;
  }): void {
    const { episodeTitle, shots, characterMap } = params;
    if (!characterMap.size || !shots?.length) return;

    const charNames = Array.from(
      new Map(
        Array.from(characterMap.values())
          .filter((c) => c && c.name)
          .map((c) => [c.id, (c.name || '').trim()]),
      ).values(),
    ).filter(Boolean);
    if (!charNames.length) return;

    const PRONOUN_RE = /她|他|它|我|你|咱|他们|她们|咱们|此人|对方|那人|这人|人家|自己/;
    // 匹配单字代词时，需确保不是双字代词的一部分（如「他们」含「他」）
    const DIALOGUE_RE = /\{([^{}]*)\}/g;

    shots.forEach((shot: any, shotIndex: number) => {
      const prompt = shot?.prompt || '';
      if (!prompt.includes('{')) return;

      // ① 画面描述部分（{对白} 之外）的代词扫描
      const outside = prompt.replace(DIALOGUE_RE, '');
      if (PRONOUN_RE.test(outside)) {
        const m = outside.match(PRONOUN_RE);
        console.warn(
          `[AIModelService] 片段「${episodeTitle}」分镜${shotIndex + 1} 画面描述含人称代词「${m?.[0]}」` +
            `（V12 红线：画面描述须用角色全名，{对白} 内部豁免）——建议重新生成分镜或人工修正`,
        );
      }

      // ②③ 每个 {对白} 的说话者归属检查
      let dm: RegExpExecArray | null;
      const re = new RegExp(DIALOGUE_RE.source, 'g');
      while ((dm = re.exec(prompt)) !== null) {
        const before = prompt.slice(0, dm.index);
        // 取 {对白} 前 50 字（紧贴说话者）
        const nearWindow = before.slice(-50);
        const namedInNear = charNames.filter((n) => nearWindow.includes(n));
        if (namedInNear.length === 0) {
          console.warn(
            `[AIModelService] 片段「${episodeTitle}」分镜${shotIndex + 1} 的 {对白}「${dm[1].slice(0, 18)}…」` +
              `前 50 字内没有任何角色名（V12 红线：说话者名必须紧贴 {对白}）——归属不明，建议重新生成`,
          );
        } else if (namedInNear.length >= 2) {
          console.warn(
            `[AIModelService] 片段「${episodeTitle}」分镜${shotIndex + 1} 的 {对白}「${dm[1].slice(0, 18)}…」` +
              `前 50 字内出现多个角色名（${namedInNear.join('/')}）——说话者归属歧义，建议重新生成`,
          );
        }
      }
    });
  }

  /**
   * 场景引用兜底校验 + 确定性修复（2026-11-07）
   *
   * 背景：实测存在**整集没有【场景:】标记**的片段（且 shot 里连场景名都没提），
   * 而该片段的 firstFramePrompt / lastFramePrompt 里其实提到了场景 →
   * 提交视频时它**一张场景参考图都没有**（画面与项目场景设定脱节）。
   *
   * 这里做程序化兜底，不再依赖 LLM 自觉：
   * ② 缺失则从该片段的首尾帧/简介里按**场景名**回捞一个（长名优先，
   *    避免「客厅」先于「李艾艾家客厅」命中）；
   * ③ 命中 → 注入到第一个 shot 的 prompt 开头，并同步 videoPrompt 的第一条分镜行
   *    → 落库数据自带场景标记，前端按标记关联场景图；
   * ④ 连场景名都回捞不到 → 打 warn 记录（片段标题 + 候选场景名），
   *    交给前端兜底或人工重新生成，**不静默放过**。
   */
  private ensureEpisodeSceneReference(params: {
    episodeTitle: string;
    shots: any[];
    videoPromptLines: string[];
    firstFramePrompt?: string;
    lastFramePrompt?: string;
    description?: string;
    sceneMap: Map<string, SceneInfo>;
  }): void {
    const {
      episodeTitle,
      shots,
      videoPromptLines,
      firstFramePrompt,
      lastFramePrompt,
      description,
      sceneMap,
    } = params;
    if (!sceneMap.size || shots.length === 0) return;

    // ① shot 级已有场景引用 → 不动
    const hasSceneRef = shots.some((s) => {
      const p: string = s?.prompt || '';
      return /【场景[:：]/.test(p) || /#<scene\b/.test(p);
    });
    if (hasSceneRef) return;

    // ② 从片段级文本按场景名回捞（长名优先）
    const scenes = Array.from(sceneMap.values())
      .filter((s) => s && s.id && s.name)
      .sort((a, b) => b.name.length - a.name.length);
    if (scenes.length === 0) return;
    const candidates = [
      firstFramePrompt || '',
      lastFramePrompt || '',
      description || '',
    ];
    let hit: SceneInfo | null = null;
    for (const scene of scenes) {
      if (candidates.some((t) => t.includes(scene.name))) {
        hit = scene;
        break;
      }
    }

    // ④ 回捞不到 → 记录，不静默放过
    if (!hit) {
      console.warn(
        `[AIModelService] 片段「${episodeTitle}」无任何场景引用，且从首尾帧/简介回捞不到场景名` +
          `（候选场景：${scenes.map((s) => s.name).join('、')}）→ 需前端兜底或人工重新生成`,
      );
      return;
    }

    // ③ 注入第一个 shot + 同步 videoPrompt 首行
    const marker = `【场景:#<scene scene-id="${hit.id}">${hit.name}</scene>】`;
    const first = shots[0];
    const before: string = first?.prompt || '';
    if (first && !before.includes(marker)) {
      first.prompt = `${marker}${before}`;
    }
    if (videoPromptLines[0] && !videoPromptLines[0].includes(marker)) {
      videoPromptLines[0] = `${marker}${videoPromptLines[0]}`;
    }
    console.warn(
      `[AIModelService] 片段「${episodeTitle}」缺场景标记 → 已自动补「${hit.name}」到第 1 个分镜` +
        `（${before.length} 字 → ${(first?.prompt || '').length} 字）`,
    );
  }

  /**
   * 替换角色和场景标记
   * 将角色名替换为 @<role character-id="xxx">角色名<img src="..." width="15"></role>
   * 将场景名替换为 #<scene scene-id="xxx">场景名<img src="..."></scene>
   * 嵌入 ID 让前端按 ID 关联最新的头像/场景图,避免后续重命名或重新生成时图片丢失
   *
   * 使用占位符保护机制防止已替换的标记被二次匹配（避免嵌套标签）
   */
  private replaceCharacterAndSceneMarkers(
    text: string,
    characterMap: Map<string, CharacterInfo>,
    sceneMap: Map<string, SceneInfo>,
  ): string {
    // ⓪ 主体标记冒号归一（2026-11-13）：LLM 常把【角色:】【场景:】【道具:】写成全角「：」，
    //    而下面的注入正则只认半角 ⇒ 全角标记拿不到 character-id / scene-id，
    //    前端也就渲染不出标签（分镜提示词里只剩文字）。这里先归一，全链路统一半角。
    let result = normalizeSubjectMarkerColons(text);

    // ① 对白区域保护：{对白} 是台词原文（送配音/字幕），任何标记都不得注入其中。
    //    必须最先做——否则下面的令牌还原与裸名替换都会把标签打进台词。
    const { text: dialogueProtected, segments: dialogueSegments } =
      protectDialogueSegments(result);
    result = dialogueProtected;

    // ② 角色令牌 → 老格式（单一解析链：还原后与历史数据形态完全一致，老数据行为不变）
    if (result.includes('@角色')) {
      // 角色清单按 id 去重（characterMap 同时存了 name/name.trim 两个键）
      const tokenCharacters = Array.from(
        new Map(
          Array.from(characterMap.values())
            .filter((c) => c && c.id && c.name)
            .map((c) => [c.id, { id: c.id, name: c.name }]),
        ).values(),
      );
      const converted = convertCharacterTokens(result, tokenCharacters);
      if (converted.unresolved.length > 0) {
        console.warn(
          `[AIModelService] 角色令牌未匹配到清单角色，已降级为纯文本: ${converted.unresolved.join(' | ')}`,
        );
      }
      result = converted.text;
    }

    // 标记内替换（双保险）：把 【场景:原名】/【角色:原名】 中的原名包裹为带 ID 的图片标签，
    // 让未被前端 convertPromptToHtml 重算的字段（videoPrompt/首尾帧/referencePrompt）
    // 也能按 ID 关联头像/场景图。形象照标记由前端 portraitMap 处理，此处不动。
    const enrichBracketMarker = (bracket: string): string => {
      let enriched = bracket.replace(
        /【场景:([^】]*)】/g,
        (m, name: string) => {
          const scene = sceneMap.get(name) || sceneMap.get(name.trim());
          if (!scene) return m;
          const idAttr = scene.id ? ` scene-id="${scene.id}"` : '';
          return `【场景:#<scene${idAttr}>${name}</scene>】`;
        },
      );
      enriched = enriched.replace(/【角色:([^】（]+)/g, (m, name: string) => {
        const trimmed = name.trim();
        const char = characterMap.get(name) || characterMap.get(trimmed);
        if (!char) return m;
        const idAttr = char.id ? ` character-id="${char.id}"` : '';
        return `【角色:@<role${idAttr}>${trimmed}</role>`;
      });
      return enriched;
    };

    // 保护中文方括号标记（场景/角色/形象照），避免其中的角色名/场景名被误替换
    const protectedBrackets: { placeholder: string; content: string }[] = [];
    let bracketProtectCounter = 0;
    result = result.replace(/【[^】]*】/g, (match) => {
      const placeholder = `__BRACKET_${bracketProtectCounter++}__`;
      protectedBrackets.push({
        placeholder,
        content: enrichBracketMarker(match),
      });
      return placeholder;
    });

    const protectedPlaceholders: { placeholder: string; content: string }[] =
      [];
    let placeholderIndex = 0;

    // 按名称长度降序排序，避免短名称匹配到长名称的一部分
    const sortedCharacters = Array.from(characterMap.values()).sort(
      (a, b) => b.name.length - a.name.length,
    );
    const sortedScenes = Array.from(sceneMap.values()).sort(
      (a, b) => b.name.length - a.name.length,
    );

    // 替换角色名
    for (const char of sortedCharacters) {
      if (!char.name) continue;

      const idAttr = char.id ? ` character-id="${char.id}"` : '';
      const roleMarker = `@<role${idAttr}>${char.name}</role>`;

      const escapedName = char.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(
        `(?<!<role>)${escapedName}(?![^<]*<\\/role>)`,
        'g',
      );
      result = result.replace(regex, () => {
        const placeholder = ` ROLE_${placeholderIndex++} `;
        protectedPlaceholders.push({ placeholder, content: roleMarker });
        return placeholder;
      });
    }

    // 替换场景名
    for (const scene of sortedScenes) {
      if (!scene.name) continue;

      const idAttr = scene.id ? ` scene-id="${scene.id}"` : '';
      const sceneMarker = `#<scene${idAttr}>${scene.name}</scene>`;

      const escapedName = scene.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // 排除已在 #<scene> 或 @<role> 标记中的场景名
      const regex = new RegExp(
        `(?<!<scene)(?<!<role>)${escapedName}(?![^<]*<\\/scene>)(?![^<]*<\\/role>)`,
        'g',
      );
      result = result.replace(regex, () => {
        const placeholder = ` SCENE_${placeholderIndex++} `;
        protectedPlaceholders.push({ placeholder, content: sceneMarker });
        return placeholder;
      });
    }

    // 场景名别名回退匹配：LLM 常使用简写（如"写字楼旁咖啡厅"简写为"咖啡厅"），
    // 精确匹配失败后，尝试匹配场景名的后缀子串
    const sceneAliases: { scene: (typeof sortedScenes)[0]; alias: string }[] =
      [];
    for (const scene of sortedScenes) {
      if (!scene.name) continue;
      // 含"·"分隔符的场景名：取主体部分作为别名（兼容 LLM 漏写时段后缀，如"·夜"/"·正午"），
      // 避免提示词里场景名被截断显示
      const dotIdx = scene.name.indexOf('·');
      if (dotIdx >= 2) {
        const mainPart = scene.name.slice(0, dotIdx).trim();
        if (mainPart) sceneAliases.push({ scene, alias: mainPart });
      }
      if (scene.name.length >= 5) {
        const alias3 = scene.name.slice(-3);
        // 跳过含"·"的别名，避免"·夜"/"殿·夜"误匹配破坏含"·"的场景名
        if (alias3 && !alias3.includes('·'))
          sceneAliases.push({ scene, alias: alias3 });
      }
      if (scene.name.length >= 4) {
        const alias2 = scene.name.slice(-2);
        if (alias2 && !alias2.includes('·'))
          sceneAliases.push({ scene, alias: alias2 });
      }
    }
    // 按别名长度降序，避免短别名先匹配；同长度按原始名称长度降序
    sceneAliases.sort(
      (a, b) =>
        b.alias.length - a.alias.length ||
        b.scene.name.length - a.scene.name.length,
    );

    if (sceneAliases.length > 0) {
      // 保护已有的完整标签，避免别名在其内部误匹配导致嵌套/损坏；
      // 同时保护 【...】 占位符（__BRACKET_N__）与对白占位符（__DLG_N__），
      // 避免别名子串在标记恢复后错位
      // （历史提交 8495a8e/2ca3f26/bb89e42 反复出现的标签错位/残留字符根因）
      const aliasProtectedTags = new Map<string, string>();
      let aliasProtectCounter = 0;
      let aliasProtectedText = result.replace(
        /[@#]<(?:scene|role)(?:\s+[^>]*)?>[\s\S]*?<\/(?:scene|role)>|__BRACKET_\d+__|__※\d+※__/g,
        (match) => {
          const key = `__ALIAS_PROTECT_${aliasProtectCounter++}__`;
          aliasProtectedTags.set(key, match);
          return key;
        },
      );

      for (const { scene, alias } of sceneAliases) {
        const idAttr = scene.id ? ` scene-id="${scene.id}"` : '';
        const sceneMarker = `#<scene${idAttr}>${scene.name}</scene>`;

        const escapedAlias = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = new RegExp(escapedAlias, 'g');
        aliasProtectedText = aliasProtectedText.replace(regex, () => {
          const placeholder = `SCENE_${placeholderIndex++}`;
          protectedPlaceholders.push({ placeholder, content: sceneMarker });
          return placeholder;
        });
      }

      // 恢复被保护的标签
      for (const [key, value] of aliasProtectedTags) {
        aliasProtectedText = aliasProtectedText.replace(key, value);
      }
      result = aliasProtectedText;
    }

    // 恢复被保护的中文方括号标记
    for (const { placeholder, content } of protectedBrackets) {
      result = result.replace(placeholder, () => content);
    }

    // 恢复占位符为实际标记（使用函数形式避免 $ 字符被当作替换模式）
    for (const { placeholder, content } of protectedPlaceholders) {
      result = result.replace(placeholder, () => content);
    }

    // ③ 还原对白区域（最后一步：台词原文必须逐字回到原位）
    //    顺带剥掉台词里被 LLM 误写的标记（契约要求台词纯文本）
    result = stripMarkersInDialogue(restoreDialogueSegments(result, dialogueSegments));

    return result;
  }

  private parseScriptAnalysisResponse(responseText: string): any {
    try {
      // 尝试提取 JSON（可能包含代码块标记）
      const jsonMatch = responseText.match(/\{[\s\S]*\}/);
      const jsonString = jsonMatch ? jsonMatch[0] : responseText;

      return JSON.parse(jsonString);
    } catch (error) {
      console.error('[AIModelService] 解析 JSON 失败:', error);
      console.error('原始响应长度:', responseText.length);
      console.error(
        '原始响应末尾100字符:',
        responseText.substring(Math.max(0, responseText.length - 100)),
      );

      // 尝试修复不完整的 JSON
      const repairedJson = tryRepairIncompleteJson(responseText);
      if (repairedJson) {
        try {
          console.log('[AIModelService] 尝试使用修复后的 JSON 解析');
          return JSON.parse(repairedJson);
        } catch (repairError) {
          console.error(
            '[AIModelService] 修复后的 JSON 仍然解析失败:',
            repairError,
          );
        }
      }

      throw new Error(
        `AI 返回的数据格式不正确: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private enrichCharacters(
    characters: any[],
    portraits: any[],
    timestamp: number,
  ): any[] {
    const enriched = characters.map((char, index) => {
      const charPortraits = (portraits || []).filter(
        (p: any) => p.characterName === char.name,
      );
      return {
        id: `char-${timestamp}-${index + 1}`,
        name: char.name || `角色${index + 1}`,
        // 非人类角色（魔兽/怪物/外星人等无性别概念）：LLM 按新模板可返回「不适用」，
        // 保留原值；旧数据/旧模型漏标时为空串（前端按空串走中性兜底，与改动前一致）
        gender: char.gender || '',
        age: char.age || '',
        description: char.description || '暂无描述',
        // 角色类型标记：人类角色缺省；非人类贯穿角色由剧本分解模板标记为 'creature'
        characterType: char.characterType === 'creature' ? 'creature' : 'human',
        imagePrompt:
          char.imagePrompt || `${char.name} 角色形象，高质量角色设计`,
        avatarPrompt: char.avatarPrompt || `${char.name} 面部特写，高质量肖像`,
        voicePrompt: char.voicePrompt || '',
        avatarUrls: [], // 留空，后续由图像服务生成
        fullBodyUrls: [], // 4张全身照URL，每张包含4视角
        fullBodyImages: [
          {
            imageUrl: '',
            isGenerating: false,
            prompt: '',
            name: '人物多视图',
            isPortrait: false,
          },
          ...charPortraits.map((p: any) => ({
            imageUrl: '',
            isGenerating: false,
            prompt: p.prompt || '',
            name: p.name || '',
            isPortrait: true,
          })),
        ],
        model: char.model || 'SDXL',
      };
    });

    // 形象照名全局去重：不同角色的同名形象照会导致前端 @<portrait> 标签解析到错误角色
    // （生产事故：各角色形象照都叫「山林行路照」，全部解析成沙僧的 character-id）。
    // LLM 不遵守命名规则时在分解出口兜底改名：重名追加「（角色名）」后缀
    const usedPortraitNames = new Set<string>();
    for (const char of enriched) {
      for (const img of char.fullBodyImages || []) {
        if (!img?.isPortrait || !img.name) continue;
        let name = img.name;
        if (usedPortraitNames.has(name)) {
          name = `${img.name}（${char.name}）`;
          let n = 2;
          while (usedPortraitNames.has(name)) {
            name = `${img.name}（${char.name}）${n++}`;
          }
          console.warn(
            `[AIModelService] 形象照名重复，已将「${img.name}」重命名为「${name}」（角色：${char.name}）`,
          );
        }
        usedPortraitNames.add(name);
        img.name = name;
      }
    }
    return enriched;
  }

  private generateCharacterFullBody(): string[] {
    // 返回空数组，全身照由用户点击一键生成后填充
    return [];
  }

  private enrichScenes(scenes: any[], timestamp: number): any[] {
    return scenes.map((scene, index) => ({
      id: `scene-${timestamp}-${index + 1}`,
      name: scene.name || `场景${index + 1}`,
      description: scene.description || '暂无描述',
      location: scene.location || '未知地点',
      timeOfDay: scene.timeOfDay || '未知',
      season: scene.season || '未知',
      weather: scene.weather || '晴朗',
      imagePrompt: scene.imagePrompt || `${scene.name} 场景，高质量摄影`,
      imageUrls: [], // 留空，后续由图像服务生成
      model: scene.model || 'SDXL',
    }));
  }

  /**
   * 补全道具字段：剧本分解新增的 props 通道，
   * 旧模板/模型漏出时降级为空数组（向后兼容）
   */
  private enrichProps(props: any[], timestamp: number): any[] {
    return props.map((prop, index) => ({
      id: `prop-${timestamp}-${index + 1}`,
      name: prop.name || `道具${index + 1}`,
      description: prop.description || '暂无描述',
      imagePrompt: prop.imagePrompt || `${prop.name} 道具特写，高质量产品摄影`,
      imageUrls: [], // 留空，后续由图像服务生成
      model: prop.model || 'SDXL',
    }));
  }

  private enrichEra(era: any, timestamp: number): any {
    return {
      id: `era-${timestamp}`,
      name: era.name || '未知时代',
      description: era.description || '暂无描述',
      year: era.year || '未知年代',
      location: era.location || '未知地点',
      socialBackground: era.socialBackground || '暂无社会背景描述',
      culturalFeatures: era.culturalFeatures || '暂无文化特征描述',
      visualStyle: era.visualStyle || '写实风格',
      globalPrompt:
        era.globalPrompt ||
        `${era.name} 故事背景，聚焦于${era.description || '未知主题'}，视觉风格为${era.visualStyle || '写实风格'}`,
      // 场景专用全局风格前缀：只含视觉基调（色调/光影/质感），
      // 禁止混入人物/剧情元素；模型未输出时为空字符串，场景链路此前缀直接省略
      sceneStylePrompt: era.sceneStylePrompt || '',
      model: era.model || 'DALL-E-3',
    };
  }

  private enrichRelationshipNetwork(
    network: any,
    timestamp: number,
    characters: any[],
  ): any {
    const relationships = (network.relationships || []).map(
      (rel: any, index: number) => {
        // 查找对应的角色 ID
        const fromChar = characters.find(
          (c) => c.name === rel.fromCharacterName,
        );
        const toChar = characters.find((c) => c.name === rel.toCharacterName);

        return {
          id: `rel-${timestamp}-${index + 1}`,
          fromCharacterId: fromChar?.id || `char-${timestamp}-1`,
          fromCharacterName: rel.fromCharacterName,
          toCharacterId: toChar?.id || `char-${timestamp}-2`,
          toCharacterName: rel.toCharacterName,
          relationship: rel.relationship || '未知关系',
          description: rel.description || '暂无描述',
          intensity: rel.intensity || 12,
        };
      },
    );

    return {
      id: `network-${timestamp}`,
      name: network.name || '人物关系网',
      description: network.description || '剧本角色之间的关系脉络',
      relationships,
    };
  }

  /**
   * 保存剧本分解响应日志
   */
  private saveScriptAnalysisLog(response: any, timestamp: number): void {
    try {
      // 确保 logs 目录存在
      const logsDir = path.join(__dirname, '../../logs');
      if (!fs.existsSync(logsDir)) {
        fs.mkdirSync(logsDir, { recursive: true });
      }

      // 使用传入的时间戳生成时间精确到秒的文件名
      const date = new Date(timestamp);
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, '0');
      const day = String(date.getDate()).padStart(2, '0');
      const hours = String(date.getHours()).padStart(2, '0');
      const minutes = String(date.getMinutes()).padStart(2, '0');
      const seconds = String(date.getSeconds()).padStart(2, '0');

      const filename = `剧本分解_${year}${month}${day}_${hours}${minutes}${seconds}.log`;
      const logPath = path.join(logsDir, filename);

      // 构建日志内容
      const logContent = {
        timestamp: date.toISOString(),
        timestampLocal: date.toLocaleString('zh-CN'),
        response: response,
        responseText: response.text,
        responseLength: response.text ? response.text.length : 0,
        metadata: {
          service: 'AIModelService',
          method: 'parseScript',
          logType: 'script_analysis',
        },
      };

      // 写入文件
      fs.writeFileSync(logPath, JSON.stringify(logContent, null, 2), 'utf8');
      console.log(`[AIModelService] 剧本分解日志已保存: ${logPath}`);
    } catch (error) {
      console.error(`[AIModelService] 保存剧本分解日志失败:`, error);
      // 不抛出异常，避免影响主流程
    }
  }
}
