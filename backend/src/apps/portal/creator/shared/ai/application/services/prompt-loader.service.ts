import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import {
  getPromptTypeEntry,
  SCRIPT_MODE_OVERLAYS,
  EPISODE_MODE_OVERLAYS,
  CREATIVE_TYPE_OVERLAYS,
  CREATION_MODE_DIRECTIVE_ROOTS,
  CREATION_MODE_PROMPT_ROOTS,
  isModeRewriteKind,
  resolvePresetPath,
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
  /**
   * 缓存条目：内容 + **依赖文件指纹**。
   *
   * 为什么要指纹（2026-11-12）：原实现只按 key 缓存内容、**不看文件是否变化**，
   * 于是「改了模板 → 磁盘是新的、进程还在吐旧的」，必须 rebuild + 重启才生效
   * （本轮已因此反复踩坑：共享合同改完不生效、主模板改完不生效）。
   * 指纹 = 依赖文件（主模板 + 被内联的各共享模板）的 mtime 组合；
   * 文件一变 → 指纹变 → 缓存失效 → 下一次调用直接重读，**不需要重启进程**。
   */
  private promptCache: Map<string, { content: string; fingerprint: string }> = new Map();

  /**
   * 计算一组依赖文件的指纹（mtime 组合）。
   * 文件不存在 → 该项记为 '-'（后续文件出现时指纹会变 → 缓存自然失效）。
   */
  private fingerprintOf(paths: string[]): string {
    return paths
      .map((p) => {
        try {
          return `${p}@${fs.statSync(p).mtimeMs}`;
        } catch {
          return `${p}@-`;
        }
      })
      .join('|');
  }

  /**
   * 从模型目录读取提示词模板
   * @param _modelId 模型ID（保留用于未来按模型定制）
   * @param promptType 提示词类型 (drama/script-generation, music/lyrics-generation 等)
   * @returns 提示词模板内容（已内联共享模板）
   */
  loadPromptTemplate(_modelId: string, promptType: string): string {
    const cacheKey = `${promptType}`;

    const entry = getPromptTypeEntry(promptType);

    // 缓存命中判定：指纹一致才算命中（依赖文件变了 → 失效 → 重读）
    const cached = this.promptCache.get(cacheKey);
    if (cached) {
      const fingerprint = this.fingerprintOf(this.templateDependencyPaths(promptType, entry));
      if (cached.fingerprint === fingerprint) {
        return cached.content;
      }
      console.log(
        `[PromptLoaderService] 提示词模板依赖文件已变更，重新加载: ${cacheKey}`,
      );
    }
    if (!entry) {
      console.warn(
        `[PromptLoaderService] promptType「${promptType}」未在 prompt-type.registry.ts 登记，按旧路径推断解析`,
      );
    }

    // 解析路径，支持子文件夹，如 drama/script-generation
    const parts = promptType.split('/');
    const fileName = `${parts.pop()!.replace(/-/g, '_').toUpperCase()}.md`;
    const subDir = parts.join('/');

    // 候选路径（src 优先、dist 回退；兼容 dev/prod：dev 走 src/assets，prod 走 dist/assets，deploy.sh 排除了 /src/）
    const pathsToTry = this.promptTemplateCandidates(subDir, fileName);

    for (const promptPath of pathsToTry) {
      try {
        if (fs.existsSync(promptPath)) {
          let template = fs.readFileSync(promptPath, 'utf-8');
          // 按注册表声明内联注入共享模板（导演核心协议 / 镜头语言合同等）
          template = this.inlineSharedVars(template, entry?.sharedVars);
          this.promptCache.set(cacheKey, {
            content: template,
            fingerprint: this.fingerprintOf(
              this.templateDependencyPaths(promptType, entry, promptPath),
            ),
          });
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
   * 共享模板的候选路径（dist 优先、src 回退）。
   * 抽成 protected 以便测试指向临时目录（避免测试写仓库里的模板文件）。
   */
  protected sharedTemplateCandidates(relativePath: string): string[] {
    return [
      path.join(process.cwd(), 'dist/assets/prompts', `${relativePath}.md`),
      path.join(process.cwd(), 'src/assets/prompts', `${relativePath}.md`),
    ];
  }

  /**
   * 主模板的候选路径（src 优先、dist 回退）。
   * 抽成 protected 以便测试指向临时目录。
   */
  protected promptTemplateCandidates(subDir: string, fileName: string): string[] {
    return [
      ...['workflow', 'instant', 'shared'].flatMap((sub) => [
        path.join(process.cwd(), 'src/assets/prompts', subDir, sub, fileName),
        path.join(process.cwd(), 'dist/assets/prompts', subDir, sub, fileName),
      ]),
      path.join(process.cwd(), 'src/assets/prompts', subDir, fileName),
      path.join(process.cwd(), 'dist/assets/prompts', subDir, fileName),
    ];
  }

  /**
   * 解析共享模板的实际文件路径（dist 优先、src 回退）；不存在返回 null。
   */
  private resolveSharedTemplatePath(relativePath: string): string | null {
    for (const p of this.sharedTemplateCandidates(relativePath)) {
      if (fs.existsSync(p)) return p;
    }
    return null;
  }

  /**
   * 某个 promptType 的**全部依赖文件路径**（主模板 + 被内联的各共享模板）—— 指纹用。
   * 主模板路径未解析出来时按候选列表算（文件出现后指纹会变 → 缓存自动失效）。
   */
  private templateDependencyPaths(
    promptType: string,
    entry: ReturnType<typeof getPromptTypeEntry>,
    resolvedMainPath?: string,
  ): string[] {
    const parts = promptType.split('/');
    const fileName = `${parts.pop()!.replace(/-/g, '_').toUpperCase()}.md`;
    const subDir = parts.join('/');
    const mainCandidates = resolvedMainPath
      ? [resolvedMainPath]
      : this.promptTemplateCandidates(subDir, fileName);
    const sharedPaths = Object.values(entry?.sharedVars || {}).map((rel) =>
      this.resolveSharedTemplatePath(rel),
    );
    return [...mainCandidates, ...sharedPaths.filter((p): p is string => !!p)];
  }

  /**
   * 加载 assets/prompts 下指定相对路径的共享模板（不含 .md），dist 优先、src 回退。
   * 文件缺失时返回空字符串（优雅降级，不阻断主流程）。
   */
  private loadSharedTemplate(relativePath: string): string {
    const cacheKey = `shared:${relativePath}`;
    const resolved = this.resolveSharedTemplatePath(relativePath);
    const fingerprint = this.fingerprintOf(resolved ? [resolved] : []);
    const cached = this.promptCache.get(cacheKey);
    if (cached && cached.fingerprint === fingerprint) {
      return cached.content;
    }
    if (!resolved) {
      console.warn(`[PromptLoaderService] 共享模板缺失: ${relativePath}.md`);
      this.promptCache.set(cacheKey, { content: '', fingerprint });
      return '';
    }
    const content = fs.readFileSync(resolved, 'utf-8');
    this.promptCache.set(cacheKey, { content, fingerprint });
    return content;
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
  loadAspectRatioGuide(ratio?: string, creationMode?: string): string {
    if (!ratio) return '';
    const normalized = this.normalizeAspectRatio(ratio);
    if (!normalized) return '';
    const relRoot = creationMode
      ? (CREATION_MODE_PROMPT_ROOTS as Record<string, string | undefined>)[creationMode]
      : undefined;
    const content = this.loadSharedTemplate(
      `${relRoot || 'drama'}/shared/ASPECT_RATIO_GUIDE`,
    );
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
      const regex = new RegExp(`{{\\s*${varName}\\s*}}`, 'g');
      // ⚠️ 注册表声明了共享变量，但模板里**没有对应占位符** ⇒ 该共享合同本次根本没注入
      //   （replace 是 no-op，且不报错 ⇒ 静默失效）。
      //   真实发生过：episode-prompt-review 声明了 directingCore，模板只有 {{shotLanguage}}
      //   ⇒ 审阅模型被指向一份**根本没注入**的《导演核心协议》（模板正文却引用它的「对白容量口径」）。
      //   ⇒ 这里打 warn，让「声明了却没注入」可见。
      if (!regex.test(result)) {
        console.warn(
          `[PromptLoaderService] 共享变量 ${varName}（${sharedPath}）在模板中没有对应占位符 {{${varName}}} ⇒ 该共享合同本次未注入`,
        );
        continue;
      }
      const content = this.loadSharedTemplate(sharedPath);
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
   * 加载剧本创作模式叠加层。
   * 2026-11-29 三模式隔离：story/mood 已迁入 cinema/ atmosphere/ 独立提示词集，
   * 不再有叠加层——未登记模式返回空串（模板 {{#if modeGuide}} 块整体移除）；
   * 缺省仍回退 drama（付费短剧存量行为不变）。
   */
  loadScriptModeOverlay(mode?: string): string {
    const key = (mode || 'drama') as keyof typeof SCRIPT_MODE_OVERLAYS;
    const own = SCRIPT_MODE_OVERLAYS[key];
    if (own === null) {
      // 显式登记为「无叠加层」（story/mood：已是独立提示词集）
      console.log(
        `[PromptRouter] mode=${mode} 使用独立提示词集，无剧本侧叠加层，modeGuide 为空`,
      );
      return '';
    }
    // drama，或未登记的非法模式值——保持改造前「未知回退 drama」的存量行为
    return this.loadSharedTemplate(own ?? SCRIPT_MODE_OVERLAYS.drama);
  }

  /**
   * 加载片段分解（剧本→episodes/shots）的创作模式叠加层。
   * 2026-11-29 三模式隔离后 story/mood 无叠加层（显式登记为 null）；未登记的非法模式值仍回退 drama（存量行为不变）。
   */
  loadEpisodeModeOverlay(mode?: string): string {
    const key = (mode || 'drama') as keyof typeof EPISODE_MODE_OVERLAYS;
    const own = EPISODE_MODE_OVERLAYS[key];
    if (own === null) {
      console.log(
        `[PromptRouter] mode=${mode} 使用独立提示词集，无片段侧叠加层，episodeModeGuide 为空`,
      );
      return '';
    }
    return this.loadSharedTemplate(own ?? EPISODE_MODE_OVERLAYS.drama);
  }

  /**
   * 读取外置的模式化指令文件（cinema/directives/、atmosphere/directives/）：
   * - THINKING_GUIDES.md：按二级标题分节的深度思考自检（getModeThinkingGuide 抽节）
   * - EPISODE_DURATION_RULE.md：片段时长规则后缀（getModeDurationRule 渲染）
   * - REWRITE_RULES.md：按字段类型分节的「AI 改写」契约（getModeRewriteRule 抽节）
   * 未登记模式（含缺省/未知）返回 null——调用方走原有硬编码文本，付费短剧路径逐字不变。
   */
  loadModeDirectiveFile(creationMode: string | undefined, fileName: string): string | null {
    const root = creationMode
      ? (CREATION_MODE_DIRECTIVE_ROOTS as Record<string, string | undefined>)[creationMode]
      : undefined;
    if (!root) return null;
    const rel = `${root}/directives/${fileName.replace(/\.md$/, '')}`;
    const content = this.loadSharedTemplate(rel);
    return content || null;
  }

  /** 从按二级标题分节的指令文件里抽出某一节的正文（去掉标题行本身）；文件或节缺失返回 null */
  private extractGuideSection(file: string | null, heading: string): string | null {
    if (!file) return null;
    const re = new RegExp(`^## ${heading}\\s*$`, 'm');
    const m = re.exec(file);
    if (!m) return null;
    const lineEnd = file.indexOf('\n', m.index);
    const rest = lineEnd >= 0 ? file.slice(lineEnd + 1) : '';
    const next = rest.search(/^## \S+\s*$/m);
    const body = (next >= 0 ? rest.slice(0, next) : rest).trim();
    return body || null;
  }

  /**
   * 按链路抽取深度思考自检节（外置版）：
   * 返回该二级标题下的正文（去掉标题行本身）；文件或节缺失返回 null（调用方回退硬编码）。
   * 返回值以一个换行开头——与硬编码版本（join('\n') 以空串起头）形状一致，
   * 调用方用 `${前文}\n${指令}` 拼接后两者都得到「前文 / 空行 / 指令」。
   */
  getModeThinkingGuide(creationMode: string | undefined, section: string): string | null {
    const file = this.loadModeDirectiveFile(creationMode, 'THINKING_GUIDES.md');
    const body = this.extractGuideSection(file, section);
    return body ? `\n${body}` : null;
  }

  /**
   * 取某字段类型的「AI 改写」契约（外置版，按二级标题 = kind 分节）。
   * 只有随模式分化的字段类型才查外置（见 REWRITE_MODE_KINDS）；其余字段类型返回 null，
   * 调用方用硬编码的资产契约（三模式相同）。story/mood 有外置文件但缺该节时同样返回 null。
   */
  getModeRewriteRule(creationMode: string | undefined, kind: string): string | null {
    if (!isModeRewriteKind(kind)) return null;
    const file = this.loadModeDirectiveFile(creationMode, 'REWRITE_RULES.md');
    return this.extractGuideSection(file, kind);
  }

  /**
   * 渲染模式化片段时长规则（外置版）：
   * 替换 {{maxTotal}} / {{maxShot}} 占位；文件缺失返回 null（调用方回退硬编码）。
   * 返回值以两个换行开头、结尾不留换行——与硬编码版本的形状一致：
   * 它是整条提示词的**结尾后缀**，主模板渲染完后紧接其后，
   * 前导空行不能依赖模板文件末尾恰好有换行（否则「【本次生成的片段时长规则…】」会粘在道具清单的最后一行上）。
   */
  getModeDurationRule(creationMode: string | undefined, maxTotal: number): string | null {
    const file = this.loadModeDirectiveFile(creationMode, 'EPISODE_DURATION_RULE.md');
    if (!file) return null;
    const rendered = file
      .replace(/\{\{\s*maxTotal\s*\}\}/g, String(maxTotal))
      .replace(/\{\{\s*maxShot\s*\}\}/g, maxTotal >= 30 ? '10' : '8');
    return `\n\n${rendered.trim()}`;
  }

  /**
   * 加载剧本类型（题材）专属指引。
   * 2026-11-29 三模式隔离：story/mood → presets/{cinema|atmosphere}/workflow/genres.json，
   * 其余（含缺省/未知）仍读 presets/drama/workflow/genres.json（存量行为不变）。
   * 与 loadEpisodeModeOverlay 同款用法：返回值注入模板 `{{genreGuide}}`；缺省/未命中返回空串。
   *
   * ⚠ 路径优先级：**dist 优先、src 回退**（与 StylePresetService / scripts.controller
   * 的 getGenresFromCache 同一策略）→ 改 genres.json 后必须 rebuild 才生效。
   */
  loadGenreGuide(genreId?: string, creationMode?: string): string {
    if (!genreId) return '';
    const genres = this.getGenresFromCache(creationMode);
    const hit = genres.find((g: any) => g?.id === genreId);
    if (!hit) {
      console.warn(
        `[PromptLoaderService] 未找到剧本类型 id=${genreId}（mode=${creationMode || 'drama'}），genreGuide 返回空（题材块整块移除）`,
      );
      return '';
    }
    const guide = String(hit.promptGuide || '');
    if (!guide) {
      console.warn(
        `[PromptLoaderService] 剧本类型 id=${genreId} 的 promptGuide 为空（mode=${creationMode || 'drama'}），genreGuide 返回空`,
      );
      return '';
    }
    // 护栏：注入文本里若含 {{ }}，会参与后续 renderTemplate 的条件块配对，
    // 导致大段模板被静默吞掉 → 这里把花括号中和掉（题材文本本不该含模板语法）
    const safe = guide.replace(/\{\{/g, '｛｛').replace(/\}\}/g, '｝｝');
    console.log(
      `[PromptLoaderService] genreGuide 解析完成: genre=${genreId} mode=${creationMode || 'drama'} → ${safe.length}字`,
    );
    return safe;
  }

  /**
   * 从内存缓存获取剧本类型 genres（按模式选择预设文件；首次加载后缓存，dist 优先、src 回退）。
   * 缓存键含模式根，三套预设互不污染。
   */
  private getGenresFromCache(creationMode?: string): any[] {
    const rel = resolvePresetPath('workflow/genres.json', creationMode);
    const [root, ...rest] = rel.split('/');
    const distPath = path.join(process.cwd(), 'dist', 'assets', 'presets', root, ...rest);
    const srcPath = path.join(process.cwd(), 'src', 'assets', 'presets', root, ...rest);
    const cacheKey = `genres:${rel}`;
    const assetsPath = fs.existsSync(distPath) ? distPath : srcPath;
    const fingerprint = this.fingerprintOf([assetsPath]);
    const cached = this.promptCache.get(cacheKey);
    if (cached && cached.fingerprint === fingerprint) {
      return JSON.parse(cached.content);
    }
    let list: any[] = [];
    let loadFailed = false;
    try {
      const fileContent = fs.readFileSync(assetsPath, 'utf-8');
      const parsed = JSON.parse(fileContent);
      list = Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      loadFailed = true;
      console.error(
        `[PromptLoaderService] 读取剧本类型文件失败（${rel}）:`,
        error,
      );
      list = [];
    }
    if (loadFailed && root !== 'drama') {
      // 电影 / 氛围题材库读失败**不缓存**：nest watch 复制 assets 的窗口内可能读到 0 字节，
      // 缓存空数组会让该模式的题材指引在进程生命周期内一直为空（直到重启）。下一次请求重试。
      // 付费短剧库保持改造前的行为（失败也缓存），不因本次隔离而改变。
      return [];
    }
    // 存原始 JSON 文本（复用 promptCache 的 content/fingerprint 形态）
    this.promptCache.set(cacheKey, {
      content: JSON.stringify(list),
      fingerprint,
    });
    return list;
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
