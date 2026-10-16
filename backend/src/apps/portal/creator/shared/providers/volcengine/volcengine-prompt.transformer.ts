import {
  IPromptTransformer,
  PromptTransformContext,
} from '@/shared/ai/domain/prompt-transformer/prompt-transformer.interface';

/**
 * 火山引擎提示词转换器
 *
 * 将所有统一占位符（如 [ref:face:1]、[图1]）一次性转换为目标厂商格式
 * 避免前端生成中文描述、后端再次替换的多次转接问题
 */
export class VolcenginePromptTransformer implements IPromptTransformer {
  /**
   * 视频提示词后缀（火山引擎 / Seedance 全系列通用，含 2.0 与 2.5）
   * 措辞对齐《Seedance 2.0/2.5 提示词指南》：
   * - 字幕文字约束为所有走本转换器的链路兜底（非 drama 工作流前端可能未拼统一后缀）
   * - 面部严格参考对应参考图、禁止换脸（2.0 指南人脸参考准确性）
   * - 主体唯一/双胞胎约束（2.0 指南双胞胎问题模板）
   * - 人物正常人眼不发光（2.5 指南情绪过度响应-瞳孔发光）
   * - 动作低缓连贯（2.0 指南动作描述要求）
   */
  private readonly VIDEO_SUFFIX =
    '禁止出现任何字幕或文字；角色面部五官与长相严格参考对应参考图，全程保持一致，禁止换脸；每个角色是独一无二的个体，禁止同款分身与双胞胎效果；人物为正常人眼、不发光；动作低缓连贯自然，确保真人电影级写实质感。';

  /**
   * 统一占位符替换规则（所有火山引擎模型）
   * 将前端生成的 [ref:face:N]、[ref:costume:N] 等占位符转换为目标格式
   */
  private readonly VIDEO_REPLACEMENTS: Array<{ from: string; to: string }> = [
    { from: '[ref:face:{i}]', to: '[图{i}]' },
    { from: '[ref:costume:{i}]', to: '[图{i}]' },
    { from: '[ref:audio:{i}]', to: '[音频{i}]' },
    { from: '[ref:scene:{i}]', to: '[图{i}]' },
    { from: '[ref:shot:{i}]', to: '[图{i}]' },
  ];

  transform(prompt: string, context?: PromptTransformContext): string {
    let result = prompt;

    if (context?.taskType === 'video') {
      // 应用替换规则
      result = this.applyReplacements(result, this.VIDEO_REPLACEMENTS);
      // 添加后缀
      result = result + this.VIDEO_SUFFIX;
    }

    return result;
  }

  /**
   * 应用替换规则（支持 {i} 数字占位符）
   */
  private applyReplacements(
    prompt: string,
    replacements: Array<{ from: string; to: string }>,
  ): string {
    // 按 from 长度降序排序，优先匹配更长的规则（避免短规则误匹配）
    const sorted = [...replacements].sort(
      (a, b) => (b.from?.length || 0) - (a.from?.length || 0),
    );

    let result = prompt;
    for (const r of sorted) {
      if (!r.from || r.to === undefined) continue;

      if (r.from.includes('{i}')) {
        const prefix = r.from.split('{i}')[0];
        const suffix = r.from.split('{i}')[1] || '';
        const toPrefix = r.to.split('{i}')[0];
        const toSuffix = r.to.split('{i}')[1] || '';
        const regex = new RegExp(
          this.escapeRegex(prefix) + '(\\d+)' + this.escapeRegex(suffix),
          'g',
        );
        result = result.replace(regex, `${toPrefix}$1${toSuffix}`);
      } else {
        result = result.split(r.from).join(r.to);
      }
    }
    return result;
  }

  private escapeRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
}
