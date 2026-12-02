import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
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


  /* ==================== 画风素材 md 资产（2026-11-27 架构改造） ====================
   * 画风提示词按「画风 × 素材」独立成 md（assets/prompts/drama/art-styles/<id>/<asset>.md），
   * 剧本分解时注入给大模型，由大模型写入返回的图片提示词字段；图片生成的系统提示词
   * 不再携带任何画风（只剩构图规则骨架）。
   * md 格式：## 正向 / ## 负向 两节。
   */

  static readonly STYLE_ASSET_KEYS = [
    'avatar',
    'views',
    'portrait',
    'scene',
    'prop',
    'video',
  ] as const;

  /** 每个渲染态的锚词表（与 gen-art-style-prompts.js lint 同源）——兜底判「LLM 是否已写入画风」 */
  private static readonly KIND_ANCHORS: Record<string, string[]> = {
    photo: ['写实', '实拍'],
    anime2d: ['赛璐璐', '2D动漫', '作画'],
    anime3d: ['3D', 'CG'],
    anime3d_cel: ['三渲二', 'cel-shading'],
    painting: ['绘画', '手绘', '水彩', '油画', '水墨'],
  };

  /** 渲染态五态判定（词表与 characters.service.detectRenderKind 同源；P3 退役后者后由本处单一维护） */
  private detectRenderKind(text: string): string {
    const CEL = ['三渲二', 'cel-shading', 'cel-shaded', 'cel shading'];
    const D3 = ['3d动漫', '3d动画', '3d动', '皮克斯', 'pixar', '梦工厂', 'dreamworks', '迪士尼3d', '照明娱乐', 'illumination', '原神', '星穹铁道', '二次元3d', '国漫3d', '三渲二', '卡通渲染', 'cel-shading', 'cel shading', '3dcg', '3d cg'];
    const D2 = ['动漫', '动画', '漫画', 'anime', '新海诚', '吉卜力', '宫崎骏', '京阿尼', '京都动画', '扳机社', 'TRIGGER', 'MAPPA', '飞碟社', 'Ufotable', '赛璐', 'Q版', '卡通', '二次元', '2D动', 'webtoon', '韩漫', '骨头社', 'bones', 'madhouse', 'shaft', '今敏', '汤浅政明', '汤浅', '大友克洋', '阿基拉', 'akira', '庵野秀明', '福音战士'];
    const PA = ['水彩', '油画', '水墨', '浮世绘', '插画', '绘本', '印象派', '蜡笔', '马赛克', '拜占庭', '文艺复兴', '达芬奇', '米开朗基罗', '达利', '马格利特', '丙烯', '版画', '手绘'];
    const t = (text || '').toLowerCase();
    if (CEL.some((s) => t.includes(s.toLowerCase()))) return 'anime3d_cel';
    if (D3.some((s) => t.includes(s.toLowerCase()))) return 'anime3d';
    if (D2.some((s) => t.includes(s.toLowerCase()))) return 'anime2d';
    if (PA.some((s) => t.includes(s.toLowerCase()))) return 'painting';
    return 'photo';
  }

  /** 按画风 id 读 md 目录（dist 优先 / src 回退），解析正向/负向两节；进程级缓存 */
  private mdCache = new Map<string, Record<string, { positive: string; negative: string }>>();

  resolveArtStylePrompts(
    artStyle: string,
  ): Record<string, { positive: string; negative: string }> {
    if (!artStyle) return {};
    const cached = this.mdCache.get(artStyle);
    if (cached) return cached;
    const result: Record<string, { positive: string; negative: string }> = {};
    for (const asset of StylePresetService.STYLE_ASSET_KEYS) {
      const rel = path.join(
        'assets/prompts/drama/art-styles',
        artStyle,
        `${asset}.md`,
      );
      const srcPath = path.join(process.cwd(), 'src', rel);
      const distPath = path.join(process.cwd(), 'dist', rel);
      const filePath = fs.existsSync(srcPath)
        ? srcPath
        : fs.existsSync(distPath)
          ? distPath
          : null;
      if (!filePath) continue;
      const content = fs.readFileSync(filePath, 'utf-8');
      const posMatch = content.match(/##\s*正向\s*\n([\s\S]*?)(?=\n##\s*负向|$)/);
      const negMatch = content.match(/##\s*负向\s*\n([\s\S]*?)$/);
      result[asset] = {
        positive: (posMatch?.[1] || '').trim(),
        negative: (negMatch?.[1] || '').trim(),
      };
    }
    // 读到 0 份 md（目录缺失/复制窗口）时不缓存空对象——否则进程生命周期内该画风永久为空；
    // 下次调用重读（资产落位后自愈）
    if (Object.keys(result).length) this.mdCache.set(artStyle, result);
    return result;
  }

  /**
   * 分解注入用：取 5 个图片素材的正向画风要求（video 不进剧本分解，只在生成视频时提交）。
   * 缺某素材 md 时该键为空串（模板 {{#if}} 块自动移除）。
   */
  /** 文本是否已含该画风的渲染态锚词（供融合/改写结果的确定性校验） */
  hasStyleAnchor(text: string, artStyle?: string): boolean {
    const prompts = this.resolveArtStylePrompts(artStyle || '');
    const kind = this.detectRenderKind(
      Object.values(prompts).map((p) => p.positive).join(' '),
    );
    const anchors = StylePresetService.KIND_ANCHORS[kind] || [];
    return anchors.some((a) => (text || '').includes(a));
  }

  resolveStyleAssetTexts(artStyle?: string): Record<string, string> {
    const prompts = this.resolveArtStylePrompts(artStyle || '');
    const out: Record<string, string> = {};
    for (const key of ['avatar', 'views', 'portrait', 'scene', 'prop']) {
      out[key] = prompts[key]?.positive || '';
    }
    return out;
  }

  /**
   * 分解返回的确定性兜底（不依赖大模型自觉）：
   * - 逐字段校验画风是否已写入（含 md 正向原文 ⇒ 通过；命中渲染态锚词 ⇒ 视为已融合；
   *   两者皆否 ⇒ 追加 md 正向原文，幂等）
   * - 顶层附带 styleNegatives（六素材负向词，来自 md 负向节；供图片/视频生成拼 negativePrompt）
   */
  applyStyleAssetFallback<T extends Record<string, any>>(
    result: T,
    artStyle?: string,
  ): T {
    const prompts = this.resolveArtStylePrompts(artStyle || '');
    const kind = this.detectRenderKind(
      Object.values(prompts)
        .map((p) => p.positive)
        .join(' '),
    );
    const anchors = StylePresetService.KIND_ANCHORS[kind] || [];
    const ensure = (field: unknown, positive: string): string => {
      const text = typeof field === 'string' ? field.trim() : '';
      if (!text || !positive) return text;
      if (text.includes(positive)) return text;
      if (anchors.some((a) => text.includes(a))) return text;
      console.log(
        `[StylePresetService] 画风兜底追加（${artStyle}）：字段缺画风要求，追加 ${positive.length}字`,
      );
      return `${text}，${positive}`;
    };
    for (const c of result.characters || []) {
      c.avatarPrompt = ensure(c.avatarPrompt, prompts.avatar?.positive || '');
      c.imagePrompt = ensure(c.imagePrompt, prompts.views?.positive || '');
      // 形象照挂在角色下（enrichCharacters 把 portraits 合并进 characters[].portraits[]）
      for (const p of c.portraits || []) {
        p.prompt = ensure(p.prompt, prompts.portrait?.positive || '');
      }
    }
    // 兼容：若上游 someday 暴露顶层 portraits，同样兜底
    for (const p of result.portraits || []) {
      p.prompt = ensure(p.prompt, prompts.portrait?.positive || '');
    }
    for (const s of result.scenes || []) {
      s.imagePrompt = ensure(s.imagePrompt, prompts.scene?.positive || '');
    }
    for (const p of result.props || []) {
      p.imagePrompt = ensure(p.imagePrompt, prompts.prop?.positive || '');
    }
    (result as any).styleNegatives = Object.fromEntries(
      StylePresetService.STYLE_ASSET_KEYS.map((k) => [
        k,
        prompts[k]?.negative || '',
      ]),
    );
    return result;
  }
}
