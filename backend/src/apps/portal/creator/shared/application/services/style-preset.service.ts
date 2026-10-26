import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';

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
    const distPath = path.join(
      process.cwd(),
      'dist',
      'assets',
      'presets',
      'drama',
      'workflow',
      'agent-types.json',
    );
    const srcPath = path.join(
      process.cwd(),
      'src',
      'assets',
      'presets',
      'drama',
      'workflow',
      'agent-types.json',
    );
    const assetsPath = fs.existsSync(distPath) ? distPath : srcPath;
    try {
      const fileContent = fs.readFileSync(assetsPath, 'utf-8');
      this.cachedAgentTypes = JSON.parse(fileContent);
    } catch (error) {
      console.error('[StylePresetService] 读取电影风格文件失败:', error);
      this.cachedAgentTypes = [];
    }
    return this.cachedAgentTypes!;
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
}
