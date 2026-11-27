import { Injectable, Logger } from '@nestjs/common';
import { ModelSDKService } from '@/shared/ai/application/model-sdk.service';
import { ModelMetadataService } from '@/shared/ai/application/model-metadata.service';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { PromptLoaderService } from '@/shared/ai/application/services/prompt-loader.service';
import {
  extractJsonString,
  tryRepairIncompleteJson,
} from '@/shared/core/utils/json-repair.utils';
import {
  MUSIC_PROMPT_TYPES,
  type MusicPromptType,
} from './music-prompt.catalog';
import {
  containsWesternTerms,
  isAncientChinaContext,
  sanitizeAncientPrompt,
  sanitizeConcertHallLanguage,
} from './music-style-guard';

/** 提示词生成所需的创作信息（全部为展示名，缺项用空串占位） */
export interface MusicPromptContext {
  /** 创作模式（付费短剧 / 故事短片 / 氛围情绪短片） */
  creationMode?: string;
  /** 剧本类型名称 */
  genre?: string;
  /** 电影风格名称 */
  agentType?: string;
  /** 子风格名称 */
  subStyle?: string;
  /** 画风名称 */
  artStyle?: string;
  /** 故事梗概 */
  summary?: string;
  /** 历史时代名称（如「民国上海」） */
  eraName?: string;
  /** 年代范围（如「1937-1945」） */
  eraYear?: string;
  /** 国别与地域（地理背景） */
  eraLocation?: string;
  /** 文化特征（国别/地域文化） */
  eraCulture?: string;
  /** 社会背景 */
  eraSocial?: string;
  /** 已确认的音乐基调（用户编辑过；存在时模型必须遵循） */
  styleAxis?: string;
  /** 本集剧情节拍清单（片段标题 + 简介） */
  plotBeats?: string;
  /** 本集剧本正文摘录 */
  scriptExcerpt?: string;
  /**
   * 目标音乐模型 id（如 ace-step-1.5-xl-sft / minimax-music3-t2m）
   * 决定用哪套提示词模板：ACE-Step 走「一句话流 tags」，MiniMax 走「结构化 caption」。
   */
  targetModel?: string;
  /**
   * 用户改写后的「生成请求文本」
   *
   * 前端顶部文本框展示的就是发给文本模型的 system prompt；用户改完再提交，
   * 直接用这份覆盖模板渲染结果（模板里 {{...}} 变量已渲染完毕，无需再渲染）。
   */
  customPrompt?: string;
}

/** 生成结果项（前端一个类型对应两个输入框：基调提示词 + 音乐提示词） */
export interface MusicPromptItem {
  id: string;
  name: string;
  usage: string;
  /** 基调提示词：该类型在本剧中的基调定位（配器/调性/速度/音色/空间），可编辑 */
  basis?: string;
  /** 音乐提示词：在基调之上的具体化，可编辑 */
  prompt: string;
}

/** 生成结果：音乐基调 + 逐类提示词 */
export interface MusicPromptResult {
  /** 本剧统一的音乐基调（时代/国别/题材/风格对齐后的总纲） */
  styleAxis: string;
  /** 本剧音乐参数建议（bpm/keyscale/language）——与 tags 同源,避免调性打架导致刺耳 */
  music: MusicDirection;
  /** 逐类音乐提示词（顺序与类型目录一致） */
  prompts: MusicPromptItem[];
  /**
   * 本次**实际发给文本模型的请求文本**（system prompt）
   *
   * 前端顶部文本框据此展示；用户改写后回传 customPrompt 即可改写下一次生成。
   */
  requestText?: string;
}

/** 本剧音乐参数建议（调性/速度/语言） */
export interface MusicDirection {
  /** 速度 BPM(40-140) */
  bpm?: number;
  /** 调性(如 'C minor') */
  keyscale?: string;
  /** 歌词语言('en' / 'zh'…) */
  language?: string;
}

/**
 * 短剧音乐提示词生成服务
 *
 * 职责：把「当前创作信息（创作模式/剧本类型/电影风格/子风格/画风/故事梗概）」
 * 交给文本模型，按配乐类型目录逐类产出 AI 音乐模型可直接使用的提示词。
 *
 * 契约：
 * - 返回数组长度恒等于类型目录长度、顺序恒等于目录顺序（前端按数组渲染输入框）
 * - LLM 漏项时用目录里的兜底提示词补齐，不让「某类没提示词」传导到前端
 */
@Injectable()
export class MusicPromptService {
  private readonly logger = new Logger(MusicPromptService.name);

  constructor(
    private readonly modelSDK: ModelSDKService,
    private readonly modelMetadataService: ModelMetadataService,
    private readonly modelConfigService: ModelConfigService,
    private readonly promptLoader: PromptLoaderService,
  ) {}

  /** 类型目录（前端渲染输入框用） */
  getTypes(): MusicPromptType[] {
    return MUSIC_PROMPT_TYPES;
  }

  /**
   * 解析要用的文本模型 ID
   * - 前端指定的模型必须是**已启用的文本变体**，否则回退到默认文本模型
   *   （避免前端存了失效模型 id → 整条链路报「模型不存在」）
   */
  resolveTextModelId(modelId?: string): string {
    const enabledTextIds = new Set(
      this.modelConfigService
        .getEnabledVariants()
        .filter((v: any) => v.type === 'text')
        .map((v: any) => v.id),
    );
    if (modelId && enabledTextIds.has(modelId)) return modelId;
    const fallback =
      this.modelMetadataService.getDefaultModelId('text') ||
      (enabledTextIds.size > 0 ? Array.from(enabledTextIds)[0] : '');
    if (modelId && modelId !== fallback) {
      this.logger.warn(
        `[MusicPromptService] 指定的文本模型 ${modelId} 不可用，回退到 ${fallback || '（无可用文本模型）'}`,
      );
    }
    return fallback;
  }

  /** 目录渲染成提示词里的类型清单 */
  private renderTypeList(): string {
    return MUSIC_PROMPT_TYPES.map(
      (t, i) =>
        `${i + 1}. id=${t.id}｜${t.name}｜使用场景：${t.usage}｜写法要求：${t.guidance}`,
    ).join('\n');
  }

  /**
   * 构建音乐提示词生成的 system prompt
   * 同步接口与深度思考流式接口共用同一份模板渲染（保证两条链产出口径一致）
   */
  /**
   * 目标音乐模型族
   * - 'minimax'：MiniMax Music 3 —— caption 是结构化元信息（5 维度标签）
   * - 其它（默认）：ACE-Step 系 —— tags 是逗号分隔的一句话流
   */
  private isMinimaxTarget(targetModel?: string): boolean {
    // ★按变体自己声明的提示词格式分流(公共层零厂商知识):
    //   supports.prompt_format = 'caption' → 结构化元信息模板;
    //   缺省 → 一句话流 tags 模板。
    // 2026-11-23 复审:原实现按 `/minimax/i.test(targetModel)` 硬编码厂商名。
    if (!targetModel) return false;
    const supports = this.modelConfigService.getVariantSupports(targetModel) || {};
    return supports.prompt_format === 'caption';
  }

  /**
   * 用户提示词章节的标题
   *
   * 模板里「本剧创作设定」整段属于**用户/项目数据**（创作模式/剧本类型/时代/梗概…），
   * 其余章节是**系统指令**（角色设定/硬规则/输出格式）——前端输入框只暴露用户段，
   * 系统段不显示、也不可改（改规则会直接掉音质/掉格式）。
   */
  private static readonly USER_SECTION_TITLE = '## 本剧创作设定';

  /**
   * 把渲染后的请求文本拆成【系统段】+【用户段】
   *
   * 系统段里用 `__USER_PROMPT__` 占位用户段的位置 —— 生成时回填，
   * **章节顺序完全不变**（不能把用户段拼到末尾，会改变模板语义）。
   */
  splitUserPrompt(rendered: string): { systemPart: string; userPart: string } {
    const lines = rendered.split('\n');
    const start = lines.findIndex(
      (l) => l.trim() === MusicPromptService.USER_SECTION_TITLE,
    );
    if (start < 0) {
      // 模板没有该章节（异常兜底）：整段都当用户段，系统段为空
      return { systemPart: rendered, userPart: rendered };
    }
    let end = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
    if (end < 0) end = lines.length;
    // 去掉章节尾部的 `---` 分隔线与空行（它们属于系统段，不进用户段）
    let realEnd = end;
    while (realEnd - 1 > start && lines[realEnd - 1].trim() === '') {
      realEnd -= 1;
    }
    while (realEnd - 1 > start && lines[realEnd - 1].trim() === '---') {
      realEnd -= 1;
      while (realEnd - 1 > start && lines[realEnd - 1].trim() === '') {
        realEnd -= 1;
      }
    }
    const userPart = lines.slice(start + 1, realEnd).join('\n').trim();
    const systemPart = [
      ...lines.slice(0, start + 1),
      '__USER_PROMPT__',
      ...lines.slice(realEnd),
    ].join('\n');
    return { systemPart, userPart };
  }

  /**
   * 渲染请求文本（完整）
   *
   * 注意：这里返回的是**完整** system prompt（系统段 + 用户段），
   * 前端输入框展示的是其中的用户段（见 `splitUserPrompt`）。
   */
  buildSystemPrompt(
    modelId: string,
    context: MusicPromptContext,
  ): string {
    const rendered = this.renderPromptText(modelId, context);
    // 用户改写优先：用户段被编辑后，回填进系统段的占位符（章节顺序不变）
    const { systemPart, userPart } = this.splitUserPrompt(rendered);
    const custom = (context.customPrompt || '').trim();
    // ⚠️ 必须用**函数形态**替换（2026-11-23 复审修复）：
    //   字符串形态的第二个参数会解释 `$` 特殊模式——
    //   `$&` = 匹配文本本身、`$'` = 匹配位置之后的整段、`` $` `` = 匹配位置之前的整段。
    //   用户写 `cost $& per track` 会被回填成 `cost __USER_PROMPT__ per track`；
    //   写 `it's $' special` 会把后半段系统指令塞进用户段，且无任何报错。
    return systemPart.replace('__USER_PROMPT__', () => custom || userPart);
  }

  /** 渲染请求文本（未拆分、未回填用户改写） */
  private renderPromptText(
    modelId: string,
    context: MusicPromptContext,
  ): string {
    const template = this.promptLoader.loadPromptTemplate(
      modelId,
      this.isMinimaxTarget(context.targetModel)
        ? 'music/minimax-music-prompts'
        : 'music/drama-music-prompts',
    );
    return this.promptLoader.renderTemplate(template, {
      creationMode: context.creationMode || '未选择',
      genre: context.genre || '未选择',
      agentType: context.agentType || '未选择',
      subStyle: context.subStyle || '未选择',
      artStyle: context.artStyle || '未选择',
      summary: context.summary || '（暂无故事梗概）',
      eraName: context.eraName || '（未设置，请从故事梗概推断）',
      eraYear: context.eraYear || '（未设置）',
      eraLocation: context.eraLocation || '（未设置，请从故事梗概推断）',
      eraCulture: context.eraCulture || '（未设置）',
      eraSocial: context.eraSocial || '（未设置）',
      styleAxis: context.styleAxis || '',
      plotBeats: context.plotBeats || '（本集暂无片段清单，请依据故事梗概推断剧情走向）',
      scriptExcerpt:
        context.scriptExcerpt || '（本集暂无剧本正文，请依据故事梗概推断）',
      types: this.renderTypeList(),
    });
  }

  /**
   * 只取**用户提示词段**（前端输入框展示/编辑的内容）
   *
   * 系统段（角色设定/硬规则/输出格式）不返回、不暴露给用户；
   * 用户改写过的 customPrompt 原样返回（前端输入框要显示自己改的内容）。
   */
  buildUserPromptPart(modelId: string, context: MusicPromptContext): string {
    const rendered = this.renderPromptText(modelId, context);
    const { userPart } = this.splitUserPrompt(rendered);
    const custom = (context.customPrompt || '').trim();
    return custom || userPart;
  }

  /**
   * 解析模型产出的音乐提示词 → 音乐基调 + 按目录顺序返回的逐类提示词
   * 缺项用兜底提示词补齐；兼容两种输出形态：
   * - 新形态：{ styleAxis, items: [...] }
   * - 旧形态：[ { id, prompt } ]
   */
  parsePrompts(raw: string): MusicPromptResult {
    return this.parsePromptsWithContext(raw, undefined);
  }

  /**
   * 解析模型产出的音乐提示词（带创作语境：用于古代中国题材的西方乐器兜底清洗）
   */
  parsePromptsWithContext(
    raw: string,
    context?: MusicPromptContext,
  ): MusicPromptResult {
    const parsed = this.parseModelOutput(raw);
    const map = parsed.prompts;
    const bases = parsed.bases;
    const music = parsed.music;
    const isMinimax = this.isMinimaxTarget(context?.targetModel);
    let prompts = MUSIC_PROMPT_TYPES.map((t) => ({
      id: t.id,
      name: t.name,
      usage: t.usage,
      basis: (bases.get(t.id) || '').trim(),
      // ★兜底按模型族分派（2026-11-23 修复）：
      //   MiniMax Music 3 的 caption 必须是结构化五维元信息，
      //   拿 ACE-Step 的一句话流 tags 兜底 → 提交时被五维校验拦死 → **整批配乐失败**。
      prompt:
        (map.get(t.id) || '').trim() ||
        (isMinimax ? t.fallbackMiniMax : t.fallback),
    }));
    let styleAxis = parsed.styleAxis;

    if (map.size < prompts.length) {
      this.logger.warn(
        `[MusicPromptService] 模型输出覆盖 ${map.size}/${prompts.length} 类，缺失项已用兜底提示词补齐`,
      );
    }

    // 1) 全题材：去掉音乐会语汇，统一为影视配乐定位
    const hallHits = new Set<string>();
    prompts = prompts.map((p) => {
      const r = sanitizeConcertHallLanguage(p.prompt);
      r.replaced.forEach((h) => hallHits.add(h));
      r.removed.forEach((h) => hallHits.add(h));
      return { ...p, prompt: r.cleaned };
    });
    if (styleAxis) {
      const axis = sanitizeConcertHallLanguage(styleAxis);
      axis.replaced.forEach((h) => hallHits.add(h));
      axis.removed.forEach((h) => hallHits.add(h));
      styleAxis = axis.cleaned;
    }
    if (hallHits.size > 0) {
      this.logger.warn(
        `[MusicPromptService] 音乐会语汇已换为影视配乐语汇: ${Array.from(hallHits).join(', ')}`,
      );
    }

    // 2) 中国古代题材：兜底剔除西方乐器（模型不听话时的最后一道闸）
    if (!isMinimax && this.isAncientChina(context)) {
      const hits = new Set<string>();
      prompts = prompts.map((p) => {
        const type = MUSIC_PROMPT_TYPES.find((t) => t.id === p.id);
        const { cleaned, removed, replaced } = sanitizeAncientPrompt(p.prompt);
        removed.forEach((h) => hits.add(h));
        replaced.forEach((h) => hits.add(h));
        // 清洗后仍有未知西方乐器词残留 → 整条换成中国古代兜底提示词（保证语句通顺）
        const finalPrompt = containsWesternTerms(cleaned)
          ? type?.fallbackAncient || cleaned
          : cleaned;
        return { ...p, prompt: finalPrompt };
      });
      if (styleAxis) {
        const axis = sanitizeAncientPrompt(styleAxis);
        axis.removed.forEach((h) => hits.add(h));
        axis.replaced.forEach((h) => hits.add(h));
        styleAxis = axis.cleaned;
      }
      if (hits.size > 0) {
        this.logger.warn(
          `[MusicPromptService] 中国古代题材：已处理西方乐器/风格词 ${Array.from(hits).join(', ')}`,
        );
      }
    }

    if (isMinimax) {
      // MiniMax Music 3：caption 必须是一整条结构化元信息
      // （Global Metadata/Mood/Instruments/Vocals/Production），
      // 前端会直接投喂 caption，不再做 basis+prompt 拼接。
      prompts = prompts.map((p) => {
        const basis = p.basis || '';
        const caption = p.prompt || '';
        if (!basis) return p;
        if (!caption) return { ...p, prompt: basis.trim() };
        // caption 里已含 Global Metadata 段（模型自己写全了）→ 不重复拼接
        if (/global metadata/i.test(caption)) return { ...p, prompt: caption.trim() };
        return { ...p, prompt: `${basis} ${caption}`.trim() };
      });
    }

    return { styleAxis, music, prompts };
  }

  /** 创作语境是否属于中国古代题材（故事背景优先，梗概兜底） */
  private isAncientChina(context?: MusicPromptContext): boolean {
    if (!context) return false;
    return isAncientChinaContext({
      // 故事背景（era）——剧本分解产出，判定优先级最高
      era: {
        name: context.eraName,
        year: context.eraYear,
        location: context.eraLocation,
        culture: context.eraCulture,
        social: context.eraSocial,
      },
      // 兜底：剧本类型/风格/梗概
      fallback: {
        genre: context.genre,
        agentType: context.agentType,
        subStyle: context.subStyle,
        artStyle: context.artStyle,
        creationMode: context.creationMode,
        summary: context.summary,
      },
    });
  }

  /**
   * 生成全部类型的音乐提示词
   * @param modelId 文本模型 ID（缺省用默认文本模型）
   * @param context 当前创作信息
   */
  async generatePrompts(
    modelId: string | undefined,
    context: MusicPromptContext,
  ): Promise<MusicPromptResult> {
    const resolvedModelId = this.resolveTextModelId(modelId);
    if (!resolvedModelId) {
      throw new Error('当前没有可用的文本模型，无法生成音乐提示词');
    }

    const systemPrompt = this.buildSystemPrompt(resolvedModelId, context);

    this.logger.log(
      `[MusicPromptService] 开始生成音乐提示词: model=${resolvedModelId}, 类型数=${MUSIC_PROMPT_TYPES.length}, 时代=${context.eraName || '未设置'}, 地域=${context.eraLocation || '未设置'}`,
    );

    const response = await this.modelSDK.process({
      modelId: resolvedModelId,
      taskType: 'text',
      operation: 'generate',
      input: {
        text: `请为这部短剧生成 ${MUSIC_PROMPT_TYPES.length} 类配乐的音乐提示词。`,
      },
      systemPrompt,
      parameters: { temperature: 0.7, maxTokens: 16000 },
      options: { timeout: 600000 },
    });

    if (!response.success) {
      throw new Error(response.error?.message || '生成音乐提示词失败');
    }

    const result = this.parsePromptsWithContext(
      response.data.content || '',
      context,
    );
    // 回传本次实际发给模型的**用户提示词段**（前端顶部输入框展示/同步这一段）
    result.requestText = this.buildUserPromptPart(resolvedModelId, {
      ...context,
      customPrompt: context.customPrompt,
    });
    this.logger.log(
      `[MusicPromptService] 完成: ${result.prompts.length} 类音乐提示词, 基调=${result.styleAxis.slice(0, 40)}…`,
    );
    return result;
  }

  /**
   * 解析模型返回的 JSON → (音乐基调, 类型 id → 提示词)
   * 容错：代码块包裹 / 尾随逗号 / 截断修复（复用公共 JSON 修复工具）
   */
  private parseModelOutput(raw: string): {
    styleAxis: string;
    music: MusicDirection;
    prompts: Map<string, string>;
    bases: Map<string, string>;
  } {
    const map = new Map<string, string>();
    const basisMap = new Map<string, string>();
    let styleAxis = '';
    let music: MusicDirection = {};
    if (!raw || !raw.trim()) return { styleAxis, music, prompts: map, bases: basisMap };

    const candidates: string[] = [];
    const extracted = extractJsonString(raw);
    if (extracted) candidates.push(extracted);
    const repaired = tryRepairIncompleteJson(raw);
    if (repaired && !candidates.includes(repaired)) candidates.push(repaired);

    for (const candidate of candidates) {
      let parsed: any;
      try {
        parsed = JSON.parse(candidate);
      } catch {
        continue;
      }
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.items)
          ? parsed.items
          : Array.isArray(parsed?.prompts)
            ? parsed.prompts
            : [];
      // 音乐基调（新形态字段；旧形态无此字段时留空）
      if (!styleAxis && typeof parsed?.styleAxis === 'string') {
        styleAxis = parsed.styleAxis.trim();
      }
      // 音乐参数建议（新形态字段）：bpm/keyscale/language
      if (parsed?.music && typeof parsed.music === 'object') {
        const bpm = Number(parsed.music.bpm);
        music = {
          bpm:
            Number.isFinite(bpm) && bpm >= 40 && bpm <= 140
              ? Math.round(bpm)
              : undefined,
          keyscale:
            typeof parsed.music.keyscale === 'string' &&
            parsed.music.keyscale.trim()
              ? parsed.music.keyscale.trim()
              : undefined,
          language:
            typeof parsed.music.language === 'string' &&
            parsed.music.language.trim()
              ? parsed.music.language.trim()
              : undefined,
        };
      }
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        // MiniMax Music 3 用 caption 字段；ACE-Step 用 prompt
        const rawText =
          typeof item.prompt === 'string'
            ? item.prompt
            : typeof item.caption === 'string'
              ? item.caption
              : typeof item.text === 'string'
                ? item.text
                : '';
        const prompt = rawText.trim();
        const basis = typeof item.basis === 'string' ? item.basis.trim() : '';
        if (!id || !prompt) continue;
        if (!map.has(id)) {
          map.set(id, prompt);
          if (basis) basisMap.set(id, basis);
        }
      }
      if (map.size > 0) break;
    }
    return { styleAxis, music, prompts: map, bases: basisMap };
  }
}
