import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import {
  getPromptTypeEntry,
  SCRIPT_MODE_OVERLAYS,
  EPISODE_MODE_OVERLAYS,
  CREATIVE_TYPE_OVERLAYS,
} from '../../prompt-type.registry';

/**
 * 提示词加载服务
 * 负责从文件系统加载提示词模板并渲染变量
 *
 * promptType 统一在 `../../prompt-type.registry.ts` 登记：
 * - 已登记类型：加载模板后按 sharedVars 声明内联注入共享模板（如导演核心协议、镜头语言合同）
 * - 未登记类型：按旧路径推断逻辑解析并输出警告（向后兼容）
 */
@Injectable()
export class PromptLoaderService {
  // 缓存提示词模板
  private promptCache: Map<string, string> = new Map();

  // 缓存剧本类型预设（genres.json）：进程生命周期内不变，与 StylePresetService 同策略
  private cachedGenres: any[] | null = null;

  /**
   * 从模型目录读取提示词模板
   * @param _modelId 模型ID（保留用于未来按模型定制）
   * @param promptType 提示词类型 (drama/script-generation, music/lyrics-generation 等)
   * @returns 提示词模板内容（已内联共享模板）
   */
  loadPromptTemplate(_modelId: string, promptType: string): string {
    const cacheKey = `${promptType}`;

    // 检查缓存
    if (this.promptCache.has(cacheKey)) {
      return this.promptCache.get(cacheKey)!;
    }

    const entry = getPromptTypeEntry(promptType);
    if (!entry) {
      console.warn(
        `[PromptLoaderService] promptType「${promptType}」未在 prompt-type.registry.ts 登记，按旧路径推断解析`,
      );
    }

    // 解析路径，支持子文件夹，如 drama/script-generation
    const parts = promptType.split('/');
    const fileName = `${parts.pop()!.replace(/-/g, '_').toUpperCase()}.md`;
    const subDir = parts.join('/');

    // 尝试新的子目录路径 (drama/workflow, drama/instant)
    // 兼容 dev/prod:dev 走 src/assets,prod 走 dist/assets (deploy.sh 排除了 /src/)
    const subDirPaths = ['workflow', 'instant', 'shared'].flatMap((sub) => [
      path.join(process.cwd(), 'src/assets/prompts', subDir, sub, fileName),
      path.join(process.cwd(), 'dist/assets/prompts', subDir, sub, fileName),
    ]);
    // 尝试原来的路径
    const originalPaths = [
      path.join(process.cwd(), 'src/assets/prompts', subDir, fileName),
      path.join(process.cwd(), 'dist/assets/prompts', subDir, fileName),
    ];

    const pathsToTry = [...subDirPaths, ...originalPaths];

    for (const promptPath of pathsToTry) {
      try {
        if (fs.existsSync(promptPath)) {
          let template = fs.readFileSync(promptPath, 'utf-8');
          // 按注册表声明内联注入共享模板（导演核心协议 / 镜头语言合同等）
          template = this.inlineSharedVars(template, entry?.sharedVars);
          this.promptCache.set(cacheKey, template);
          console.log(`[PromptLoaderService] 已加载提示词模板: ${promptPath}`);
          return template;
        }
      } catch (error) {
        console.error(
          `[PromptLoaderService] 读取提示词模板失败: ${promptPath}`,
          error,
        );
      }
    }

    console.warn(
      `[PromptLoaderService] 提示词模板不存在，尝试路径: ${pathsToTry.join(', ')}，使用默认提示词`,
    );
    // 回退到默认提示词
    return this.getDefaultPromptTemplate(promptType);
  }

  /**
   * 加载 assets/prompts 下指定相对路径的共享模板（不含 .md），dist 优先、src 回退。
   * 文件缺失时返回空字符串（优雅降级，不阻断主流程）。
   */
  private loadSharedTemplate(relativePath: string): string {
    const cacheKey = `shared:${relativePath}`;
    if (this.promptCache.has(cacheKey)) {
      return this.promptCache.get(cacheKey)!;
    }
    const candidates = [
      path.join(process.cwd(), 'dist/assets/prompts', `${relativePath}.md`),
      path.join(process.cwd(), 'src/assets/prompts', `${relativePath}.md`),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        const content = fs.readFileSync(p, 'utf-8');
        this.promptCache.set(cacheKey, content);
        return content;
      }
    }
    console.warn(`[PromptLoaderService] 共享模板缺失: ${relativePath}.md`);
    this.promptCache.set(cacheKey, '');
    return '';
  }

  /**
   * 将注册表声明的共享模板内联到主模板中（替换 {{变量名}} 占位符）。
   * 公开方法：TextProcessingService 的独立加载路径也复用此能力，
   * 保证两条加载链路的共享注入行为一致。
   */
  inlineSharedVarsFor(promptType: string, template: string): string {
    return this.inlineSharedVars(
      template,
      getPromptTypeEntry(promptType)?.sharedVars,
    );
  }

  /**
   * 加载画幅镜头合同（按画幅抽节）。
   *
   * 合同文件：assets/prompts/drama/shared/ASPECT_RATIO_GUIDE.md，
   * 内含 `## 画幅：9:16` / `16:9` / `1:1` / `21:9` / `通用` 五节；
   * 本方法**只抽出与本片画幅对应的那一节**注入提示词——
   * 一次只给一节 → token 最省、LLM 不会把别的画幅规则串进来。
   *
   * @param ratio 画幅（如 9:16 / 16:9 / 1:1 / 21:9）；缺省 → 返回 ''（**不注入**，
   *                提示词行为退化为改动前，绝不注入错误画幅的规则）；
   *                给了但未收录 → 抽「通用」节（保守写法）
   */
  loadAspectRatioGuide(ratio?: string): string {
    if (!ratio) return '';
    const normalized = this.normalizeAspectRatio(ratio);
    if (!normalized) return '';
    const content = this.loadSharedTemplate('drama/shared/ASPECT_RATIO_GUIDE');
    if (!content) return '';

    // 按 `## 画幅：<ratio>` 分节；取命中节（到下一节标题为止）
    const sections = content.split(/^##\s*画幅[:：]/m);
    // sections[0] 是**通用前言**（优先级语义 / 通用底线 / 别照抄范文的警告）——
    // 它对每个画幅都适用，必须与画幅节一起注入（漏掉前言 = LLM 看不到语义，只看到规则清单，
    // 2026-11-06 实测因此效果打折）
    const preamble = sections[0].trim();
    const pick = (match: (title: string) => boolean): string => {
      for (let i = 1; i < sections.length; i++) {
        const raw = sections[i];
        const titleMatch = raw.match(/^([^\n]*)\n/);
        const title = titleMatch ? titleMatch[1].trim() : '';
        if (!match(title)) continue;
        const body = raw.slice(titleMatch ? titleMatch[0].length : 0).trim();
        if (!body) return '';
        return `${preamble}\n\n---\n\n**本片画幅：${title}**\n\n${body}\n`;
      }
      return '';
    };

    const hit = pick((title) => this.normalizeAspectRatio(title) === normalized);
    if (hit) return hit;
    // 未收录的画幅 → 通用节（保守写法）
    return pick((title) => title === '通用');
  }

  /**
   * 画幅归一化：去空白、统一全角冒号、`9x16`/`9X16` → `9:16`。
   * 归一化后仍不是合法画幅（如 `4:3`）时返回原值（由调用方按未收录处理）。
   */
  private normalizeAspectRatio(ratio: string): string {
    return (ratio || '')
      .trim()
      .replace(/\s+/g, '')
      .replace(/[：]/g, ':')
      .replace(/^(\d+)[xX](\d+)$/, '$1:$2');
  }

  /**
   * 将注册表声明的共享模板内联到主模板中（替换 {{变量名}} 占位符）
   */
  private inlineSharedVars(
    template: string,
    sharedVars?: Record<string, string>,
  ): string {
    if (!sharedVars) return template;
    let result = template;
    for (const [varName, sharedPath] of Object.entries(sharedVars)) {
      const content = this.loadSharedTemplate(sharedPath);
      const regex = new RegExp(`{{\\s*${varName}\\s*}}`, 'g');
      result = result.replace(regex, content);
    }
    return result;
  }

  /**
   * 加载短剧创作工艺库文件（assets/prompts/drama/workflow/drama/{name}.md）。
   * 用于按剧本类型向 script-generation 注入题材钩子/开场/节奏等工艺指南。
   */
  loadCraftGuide(name: string): string {
    return this.loadSharedTemplate(`drama/workflow/drama/${name}`);
  }

  /**
   * 加载剧本创作模式叠加层（modes/{drama|story|mood}）。
   * 未知模式回退到 drama（付费短剧），保证存量行为不变。
   */
  loadScriptModeOverlay(mode?: string): string {
    const key = (mode || 'drama') as keyof typeof SCRIPT_MODE_OVERLAYS;
    const rel = SCRIPT_MODE_OVERLAYS[key] ?? SCRIPT_MODE_OVERLAYS.drama;
    return this.loadSharedTemplate(rel);
  }

  /**
   * 加载片段分解（剧本→episodes/shots）的创作模式叠加层
   * （drama/workflow/modes/episode/EPISODE_{DRAMA|STORY|MOOD}）。
   * 未知类型/缺省回退到 drama（付费短剧），供 episode-generation 注入 {{episodeModeGuide}}。
   */
  loadEpisodeModeOverlay(mode?: string): string {
    const key = (mode || 'drama') as keyof typeof EPISODE_MODE_OVERLAYS;
    const rel = EPISODE_MODE_OVERLAYS[key] ?? EPISODE_MODE_OVERLAYS.drama;
    return this.loadSharedTemplate(rel);
  }

  /**
   * 加载剧本类型（题材）专属指引（genres.json 中该题材的 promptGuide）。
   *
   * 与 loadEpisodeModeOverlay 同款用法：调用方只传 id，解析在本方法内完成，
   * 返回值注入模板 `{{genreGuide}}`；缺省/未命中返回空串 → 模板 `{{#if}}` 块整体移除
   * （存量项目行为逐字不变）。
   *
   * ⚠ 路径优先级：**dist 优先、src 回退**（与 StylePresetService / scripts.controller
   * 的 getGenresFromCache 同一策略）→ 改 genres.json 后必须 rebuild 才生效，
   * 与「主模板 src 优先、重启即生效」的规则相反，改 presets 时务必记住。
   */
  loadGenreGuide(genreId?: string): string {
    if (!genreId) return '';
    const genres = this.getGenresFromCache();
    const hit = genres.find((g: any) => g?.id === genreId);
    if (!hit) {
      console.warn(
        `[PromptLoaderService] 未找到剧本类型 id=${genreId}，genreGuide 返回空（题材块整块移除）`,
      );
      return '';
    }
    const guide = String(hit.promptGuide || '');
    if (!guide) {
      console.warn(
        `[PromptLoaderService] 剧本类型 id=${genreId} 的 promptGuide 为空，genreGuide 返回空`,
      );
      return '';
    }
    // 护栏：注入文本里若含 {{ }}，会参与后续 renderTemplate 的条件块配对，
    // 导致大段模板被静默吞掉 → 这里把花括号中和掉（题材文本本不该含模板语法）
    const safe = guide.replace(/\{\{/g, '｛｛').replace(/\}\}/g, '｝｝');
    console.log(
      `[PromptLoaderService] genreGuide 解析完成: genre=${genreId} → ${safe.length}字`,
    );
    return safe;
  }

  /**
   * 从内存缓存获取剧本类型 genres（首次加载后缓存，dist 优先、src 回退）
   */
  private getGenresFromCache(): any[] {
    if (this.cachedGenres) return this.cachedGenres;
    const distPath = path.join(
      process.cwd(),
      'dist',
      'assets',
      'presets',
      'drama',
      'workflow',
      'genres.json',
    );
    const srcPath = path.join(
      process.cwd(),
      'src',
      'assets',
      'presets',
      'drama',
      'workflow',
      'genres.json',
    );
    const assetsPath = fs.existsSync(distPath) ? distPath : srcPath;
    try {
      const fileContent = fs.readFileSync(assetsPath, 'utf-8');
      const parsed = JSON.parse(fileContent);
      this.cachedGenres = Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      console.error(
        '[PromptLoaderService] 读取剧本类型文件失败:',
        error,
      );
      this.cachedGenres = [];
    }
    return this.cachedGenres!;
  }

  /**
   * 加载短视频类型叠加层（creative/workflow/types/{KOUBO|...}）。
   * 未知类型回退到 koubo（口播），供创意模块 idea-generation 注入 {{typeGuide}}。
   */
  loadCreativeTypeOverlay(type?: string): string {
    const key = (type || 'koubo') as keyof typeof CREATIVE_TYPE_OVERLAYS;
    const rel = CREATIVE_TYPE_OVERLAYS[key] ?? CREATIVE_TYPE_OVERLAYS.koubo;
    return this.loadSharedTemplate(rel);
  }

  /**
   * 获取默认提示词模板（当MD文件不存在时作为回退）
   */
  private getDefaultPromptTemplate(promptType: string): string {
    // 兼容带子目录前缀的 key (drama/script-parsing → script-parsing)
    const key = promptType.includes('/')
      ? promptType.split('/').pop()!
      : promptType;

    if (key === 'script-generation') {
      return `你是一个专业的剧本作家，请根据以下要求创作一个剧本。
主题：{{topic}}

{{#if agentType}}
智能体类型：{{agentType}}
{{/if}}

{{#if skills}}
所需技能：{{skills}}
{{/if}}

剧本要求：
1. 请创作一个完整的剧本，包含3-5幕
2. 每幕需要包含：场景、时间、角色、对话和动作描述
3. 剧本要有起承转合，情节要有冲突和发展
4. 对话要自然生动，符合角色性格
5. 请使用中文创作，剧本格式清晰易读

请直接输出剧本内容，不需要额外的解释。`;
    }

    if (key === 'script-parsing') {
      return `你是一个专业的剧本分析师，请分析给定的剧本，提取以下结构化信息：

请以 JSON 格式返回分析结果，包含以下字段：

1. characters (角色数组): 每个角色应包含:
   - name: 角色姓名
   - description: 角色描述（年龄、性格、职业等）
   - imagePrompt: 生成角色图片的提示词
   - avatarPrompt: 生成角色头像的提示词
   - model: 建议的图像生成模型（如 SDXL, FLUX, DALL-E-3, Midjourney 等）

2. scenes (场景数组): 每个场景应包含:
   - name: 场景名称
   - description: 场景描述
   - location: 地点
   - timeOfDay: 时间（清晨、上午、下午、夜晚等）
   - season: 季节
   - weather: 天气
   - imagePrompt: 生成场景图片的提示词
   - model: 建议的图像生成模型

3. era (故事背景对象):
   - name: 时代名称
   - description: 故事背景描述
   - year: 年代
   - location: 地理位置
   - socialBackground: 社会背景
   - culturalFeatures: 文化特征
   - visualStyle: 视觉风格
   - globalPrompt: 生成故事全局的提示词
   - model: 建议的图像生成模型

4. relationshipNetwork (人物关系网对象):
   - name: 关系网名称
   - description: 关系网描述
   - relationships (关系数组): 每个关系应包含:
     - fromCharacterName: 起始角色姓名
     - toCharacterName: 目标角色姓名
     - relationship: 关系类型（朋友、敌人、家人、同事等）
     - description: 关系描述
     - intensity: 关系强度（1-10）

请确保 JSON 格式正确，只返回 JSON 对象，不要有其他文本。`;
    }

    if (key === 'episode-generation') {
      return `你是一个专业的短剧分镜编剧。请根据给定剧本、角色和场景信息，将完整故事拆分为多个视频片段（episode），每个片段包含若干分镜（shot）。

要求：
1. 每个 episode 内所有 shot 的 duration 之和 ≤ 15 秒，单 shot ≥ 3 秒
2. 每个 shot 只承载一个主体动作与一个主要运镜，写清结束帧画面状态
3. 剧本中的对白必须用 {对白} 格式嵌入 shot 的 prompt 中，禁止省略或新增
4. 角色名/场景名必须与提供的清单逐字一致
5. 情绪描写必须翻译为可见的动作/表情细节，禁止抽象情绪词与套话句式

{{#if previousEndingState}}
上一集结尾状态：{{previousEndingState}}
本集第一个 episode 的首帧必须从该状态自然接续。
{{/if}}

以纯 JSON 返回：{ "episodes": [ { "title": "", "description": "", "shots": [ { "duration": 5, "cameraMovements": ["static"], "shotType": "medium", "cameraAngle": "eye_level", "lighting": "natural", "mood": "bright", "prompt": "", "referencePrompt": "" } ], "firstFramePrompt": "", "lastFramePrompt": "", "firstLastFrameVideoPrompt": "" } ] }

剧本：
{{script}}

角色清单：
{{characters}}

场景清单：
{{scenes}}`;
    }

    if (key === 'scene-shots-generation') {
      return `你是一位专业的短剧导演和分镜师。请根据提供的场景信息和角色信息，为这个场景设计分镜列表。

要求：
1. 分镜总时长不超过15秒，每个分镜3-8秒，共2-5个
2. 每个分镜只承载一个主体动作与一个主要运镜，写清结束帧画面状态
3. 每个分镜包含 duration / cameraMovements / shotType / cameraAngle / lighting / mood / prompt / dialogue 字段；有对白的分镜必须以 {对白} 格式嵌入 prompt
4. 角色姓名后标注年龄（如「张三（25岁）」），场景名必须完整不得简写
5. 额外生成 firstFramePrompt / lastFramePrompt（纯静态定格画面）与 firstLastFrameVideoPrompt（用视觉特征指代人物，禁止角色姓名）
6. 情绪描写翻译为可见细节，禁止抽象情绪词与套话句式

以纯 JSON 返回：{ "shots": [...], "firstFramePrompt": "", "lastFramePrompt": "", "firstLastFrameVideoPrompt": "" }`;
    }

    return '';
  }

  /**
   * 渲染提示词模板，替换变量
   */
  renderTemplate(template: string, variables: Record<string, any>): string {
    let result = template;

    // 处理简单变量替换 {{variable}}
    for (const [key, value] of Object.entries(variables)) {
      const regex = new RegExp(`{{\\s*${key}\\s*}}`, 'g');
      result = result.replace(regex, String(value ?? ''));
    }

    // 处理条件块 {{#if variable}}...{{/if}}
    const ifBlockRegex = /{{#if\s+(\w+)}}([\s\S]*?){{\/if}}/g;
    result = result.replace(ifBlockRegex, (match, varName, content) => {
      const varValue = variables[varName];
      if (varValue && (Array.isArray(varValue) ? varValue.length > 0 : true)) {
        return content;
      }
      return '';
    });

    return result;
  }
}
