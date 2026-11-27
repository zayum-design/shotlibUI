import { Injectable } from '@nestjs/common';
import { loadPresetJson } from '../../common/preset-json-loader';

/**
 * 风格预设解析服务（step1 选择 → 文本类提示词 styleGuide 契约）
 *
 * 从 agent-types.json 解析电影风格/子风格/画风的名称与 promptHint，
 * 统一输出「电影风格/子风格/画风」三段契约文本，供剧本生成/片段分解等
 * 系统提示词经 {{#if styleGuide}} 占位符注入。
 *
 * 同步缓存读取（进程生命周期内 agent-types.json 不变，与 scripts.controller
 * 的 getAgentTypesFromCache 同一数据源/同一回退策略）。
 */
@Injectable()
export class StylePresetService {
  private cachedAgentTypes: any[] | null = null;

  /**
   * 从内存缓存获取 agent-types（首次加载后缓存，dist 优先、src 回退）
   */
  private getAgentTypesFromCache(): any[] {
    if (this.cachedAgentTypes) return this.cachedAgentTypes;
    // 健壮读取（dist 优先 / src 回退 / 复制窗口重试）：
    // nest watch 复制 assets 时会把 dist 里的 json 先清空再写入，窗口内读到 0 字节
    // → JSON.parse 抛错 → 旧实现落到「2 项残缺数组」⇒ step1 风格选择器几乎全空
    // 且因进程内缓存不重启就一直坏着（2026-11-23 用户实测）。
    const loaded = loadPresetJson<any[]>(
      'assets/presets/drama/workflow/agent-types.json',
    );
    if (Array.isArray(loaded) && loaded.length) {
      this.cachedAgentTypes = loaded;
      return this.cachedAgentTypes;
    }
    console.error(
      '[StylePresetService] 读取电影风格文件失败（已用兜底数据），请检查 dist/assets/presets/drama/workflow/agent-types.json',
    );
    this.cachedAgentTypes = [];
    return this.cachedAgentTypes;
  }

  /**
   * 解析三项风格选择为统一契约文本（styleGuide）。
   * 任一项缺失即跳过该项；三项全缺返回空串（模板 {{#if}} 块自动移除，存量行为不变）。
   *
   * @param agentType 电影风格 id（step1 选择）
   * @param subStyle  子风格 id（step1 选择，可为空）
   * @param artStyle  画风 id（step1 选择，可为空）
   */
  resolveStyleGuide(
    agentType?: string,
    subStyle?: string,
    artStyle?: string,
  ): string {
    if (!agentType) return '';

    const agentTypes = this.getAgentTypesFromCache();
    const current = agentTypes.find((t: any) => t.id === agentType);
    if (!current) {
      console.warn(
        `[StylePresetService] 未找到电影风格 id=${agentType}，styleGuide 返回空`,
      );
      return '';
    }

    const lines: string[] = [];
    lines.push(`电影风格：${current.name}（${current.promptHint}）`);

    if (subStyle && Array.isArray(current.subStyles)) {
      const sub = current.subStyles.find((s: any) => s.id === subStyle);
      if (sub) {
        lines.push(`子风格：${sub.name}（${sub.promptHint}）`);
      } else {
        console.warn(
          `[StylePresetService] 电影风格 ${agentType} 下未找到子风格 id=${subStyle}`,
        );
      }
    }

    if (artStyle && Array.isArray(current.artStyles)) {
      const art = current.artStyles.find((a: any) => a.id === artStyle);
      if (art) {
        lines.push(`画风：${art.name}（${art.promptHint}）`);
      } else {
        console.warn(
          `[StylePresetService] 电影风格 ${agentType} 下未找到画风 id=${artStyle}`,
        );
      }
    }

    const styleGuide = lines.join('\n');
    console.log(
      `[StylePresetService] styleGuide 解析完成: agentType=${agentType} subStyle=${subStyle || '(无)'} artStyle=${artStyle || '(无)'} → ${styleGuide.length}字`,
    );
    return styleGuide;
  }

  /**
   * 画风素材子分类定义（头像/形象照多视图/场景/道具）——各分类的独立系统提示词。
   *
   * 数据源：assets/presets/drama/workflow/art-style-categories.json
   * 与 agent-types.json 同目录、同 dist 优先 / src 回退口径。
   */
  private cachedArtStyleCategories: any[] | null = null;

  private getArtStyleCategoriesFromCache(): any[] {
    if (this.cachedArtStyleCategories) return this.cachedArtStyleCategories;
    const loaded = loadPresetJson<any[]>(
      'assets/presets/drama/workflow/art-style-categories.json',
    );
    if (Array.isArray(loaded) && loaded.length) {
      this.cachedArtStyleCategories = loaded;
      return this.cachedArtStyleCategories;
    }
    console.error(
      '[StylePresetService] 读取画风子分类文件失败，请检查 dist/assets/presets/drama/workflow/art-style-categories.json',
    );
    this.cachedArtStyleCategories = [];
    return this.cachedArtStyleCategories;
  }

  /**
   * 画风素材子分类定义（对外只读，agent-types 端点一并下发）。
   */
  getArtStyleCategories(): any[] {
    return this.getArtStyleCategoriesFromCache();
  }

  /**
   * 派生「画风 × 素材子分类」的系统提示词（4 组互不干扰的独立提示词）。
   *
   * 为什么要按素材子分类拆：
   * 画风只有一段通用风格词，丢给头像/形象照多视图/场景/道具四条链路时，
   * 四类图各丢一块——头像缺画风相关的头饰耳饰帽冠、形象照缺年代服饰鞋履手上饰物、
   * 场景缺年代建筑室内装饰家具、道具缺年代产物。本方法按子分类各派一段，
   * 每段的着重点不同、互不干扰。
   *
   * ⚠️ 为什么不把族级段/画风专属段拼进 styleHint：
   * styleHint 是 characters.service.ts 的 detectRenderKind（渲染方式判定）与前端
   * withVisualStyleSuffix（视频锚定句选择）的输入，段里一旦含渲染方式判定词，
   * 整族画风的模板选择会集体翻转（历史风族若一刀切写"油画"会把"民国旧影"从
   * photo 翻成 painting）。故：styleHint 保持"单画风通用风格词"语义不变，
   * 族级段/专属段/子分类系统提示词全部走本方法的 styleSystemPrompt 槽位。
   *
   * @param agentType 一级分类 id（提供族级 artStyleCategoryHints）
   * @param artStyle  画风 id（提供画风级 categoryHints）
   * @returns { [子分类id]: 系统提示词 }；缺输入时返回空对象
   */
  resolveArtStyleSystemPrompts(
    agentType?: string,
    artStyle?: string,
  ): Record<string, string> {
    const categories = this.getArtStyleCategoriesFromCache();
    if (!categories.length) {
      console.warn('[StylePresetService] 画风子分类为空，styleSystemPrompts 返回空');
      return {};
    }

    const agentTypes = this.getAgentTypesFromCache();
    const current = agentTypes.find((t: any) => t.id === agentType);
    const art = current
      ? (current.artStyles || []).find((a: any) => a.id === artStyle)
      : undefined;

    const familyHints = (current?.artStyleCategoryHints || {}) as Record<
      string,
      string
    >;
    const ownHints = (art?.categoryHints || {}) as Record<string, string>;

    const result: Record<string, string> = {};
    for (const cat of categories) {
      const catId: string = cat.id;
      // 递进顺序：子分类着重点（通用）→ 族级基调 → 画风专属（最具体，权重最高）
      // 尾部句读/逗号先剥掉：三段用「，」连接，保留句号会出现「…表现力。，历史年代…」的标点重复
      const parts = [
        cat.systemPrompt || '',
        familyHints[catId] || '',
        ownHints[catId] || '',
      ]
        .map((p) => p.trim().replace(/[。.，,、;；\s]+$/, ''))
        .filter(Boolean);
      if (!parts.length) continue;
      result[catId] = parts.join('，');
    }

    console.log(
      `[StylePresetService] 画风子分类系统提示词派生完成: agentType=${agentType || '(无)'} artStyle=${artStyle || '(无)'} → ${Object.keys(result).length} 组 ` +
        Object.entries(result)
          .map(([k, v]) => `${k}=${v.length}字`)
          .join(' '),
    );
    return result;
  }
}
