import * as fs from 'fs';
import * as path from 'path';

/**
 * h3-prompt-writing skill 系统提示词装配(厂商层,随 minimaxh3-ir.service 使用)
 *
 * 模板与官方指南原文同目录存放(h3-skill/),构建时经 nest-cli assets 拷贝到 dist,
 * 运行时按 __dirname 定位,与 comfyui-shared 的 loadWorkflowTemplate 同一模式。
 * 系统提示词按模式缓存(T2V/FL2V 用 base 指南;REF2V 额外附六段改写格式指南)。
 */

const SKILL_DIR = __dirname;

/** skill 改写模式:由 IR 输入的参考媒体角色推导(见 minimaxh3-ir.service) */
export type H3SkillMode = 'T2V' | 'FL2V' | 'REF2V';

/**
 * 角色音色保留护栏(本项目补充规则,非官方原文)。
 *
 * 官方 REF2V 指南把 `<Subject N>` 定义为「可复用的可见内容」,音色只在其余位置有槽位
 * (① `<Audio N>` 音频参考 —— 仅片段挂了独立参考音频时可用;② detailed_description 里说话人首次出现)。
 * 实测(skill 后端 292 条真实改写):音色在 subject_definitions 里只有 170 条保留(58%),
 * 其余被降级挪进说话镜头;该片段没有台词的角色,音色在最终提示词里彻底消失。
 * 该护栏把音色钉回「身份定义」层,仅作用于 **skill 改写路径**(direct 路径有自己的语义护栏)。
 */
export const VOICE_TIMBRE_OVERLAY_FILE = 'overlay-voice-timbre.md';

const templateCache = new Map<string, string>();

function loadFile(file: string): string {
  const cached = templateCache.get(file);
  if (cached !== undefined) return cached;
  const full = path.resolve(SKILL_DIR, file);
  if (!fs.existsSync(full)) {
    throw new Error(`h3-skill 文件缺失: ${full}`);
  }
  const text = fs.readFileSync(full, 'utf-8');
  templateCache.set(file, text);
  return text;
}

/**
 * 装配指定模式的系统提示词(每次调用现算:duration/ratio/参考清单随片段变化,
 * 只缓存文件读取,字符串替换开销可忽略)。
 * @param mode     T2V/FL2V/REF2V
 * @param duration 目标时长(秒,已夹取 4~15)
 * @param ratio    画幅(adaptive 时为空串)
 * @param referenceList 参考媒体清单文本(标签/角色/用途说明;无参考图时为空串)
 * @param extraOverlayFile 可选的调用模式专属护栏;仅 direct 传入,skill 保持原提示词
 * @param extraOverlayFiles 追加护栏(按数组顺序拼在 extraOverlayFile 之后);
 *        skill 路径用它在末尾追加《角色音色保留护栏》(近因效应)
 */
export function buildH3SkillSystemPrompt(
  mode: H3SkillMode,
  duration: number,
  ratio: string,
  referenceList: string,
  extraOverlayFile?: string,
  extraOverlayFiles?: string[],
): string {
  const tpl = loadFile('skill-system-prompt.md');
  const baseGuide = loadFile('references-base-en.txt');
  // REF2V 才需要六段改写格式指南;T2V/FL2V 置空避免无谓占用上下文
  const refGuide = mode === 'REF2V' ? loadFile('references-ref-en.txt') : '(本模式不适用)';
  // 画外音护栏(本项目补充规则,不改动官方 skill 原文):追加在系统提示词末尾,
  // 利用近因效应让护栏优先级高于官方指南示例
  const voiceoverGuard = loadFile('overlay-voiceover-guard.md');
  // 占位符填充:模板与追加护栏共用(护栏里也允许写 {{MODE}} 等参数)
  const fill = (text: string) =>
    text
      .replaceAll('{{MODE}}', mode)
      .replaceAll('{{DURATION}}', String(duration))
      .replaceAll('{{RATIO}}', ratio || 'adaptive')
      .replaceAll('{{REFERENCE_LIST}}', referenceList || '(无参考媒体)');
  const overlays = [
    ...(extraOverlayFile ? [extraOverlayFile] : []),
    ...(extraOverlayFiles || []),
  ];
  const prompt =
    fill(tpl)
      .replaceAll('{{BASE_GUIDE}}', baseGuide)
      .replaceAll('{{REF_GUIDE}}', refGuide) +
    '\n\n---\n\n' +
    voiceoverGuard +
    overlays.map((file) => '\n\n---\n\n' + fill(loadFile(file))).join('');
  return prompt;
}

/**
 * 校验改写输出是否符合所选模式的必备字段(宽松校验:只查字段名存在性)。
 * 校验失败视为可重试错误(模型抖动),由 IR 重试循环统一处理。
 *
 * 2026-11-21 修正:REF2V 的必填字段此前漏了音频两段
 * (`overall_soundscape` / `non_diegetic_music`),而 T2V/FL2V 却查了 ——
 * 口径不对称,导致 REF2V(生产主力模式,r2v 参考生视频)的音频段**缺失也不会被拦**。
 * 官方 REF2V 指南明确要求六段(含音频两段),此处补齐。
 */
/**
 * skill 改写输出里的视频引用归一(本项目口径:skill 改写路径不提供视频参考)。
 *
 * 模型若把输入里的 `[视频N]` 幻觉改写成官方 `<Video N>`,归一回 `[视频N]` ——
 * 既避开质量门「输出含 <Video N> 幻觉引用(未附视频)」的确定性失败重试
 * (2 次×最长 5 分钟,即用户感知的「IR优化时间特别长」),又保留视频编号供
 * 下游 ComfyUI 适配器在提交时转成 `<Video N>` 注入 ref_videos。
 */
export function normalizeSkillVideoTags(text: string): string {
  return (text || '').replace(/<Video\s*(\d+)>/g, '[视频$1]');
}

export function validateH3SkillOutput(mode: H3SkillMode, text: string): string | null {
  const t = (text || '').trim();
  if (!t) return '改写结果为空';
  const must =
    mode === 'REF2V'
      ? [
          'subject_definitions',
          'summary',
          'retention_analysis',
          'detailed_description',
          'overall_soundscape',
          'non_diegetic_music',
        ]
      : ['integrated_multimodal_description', 'overall_soundscape', 'non_diegetic_music'];
  const missing = must.filter((f) => !t.includes(`${f}:`));
  if (missing.length) {
    return `改写结果缺少必备字段: ${missing.join(', ')}`;
  }
  if (mode === 'FL2V' && !/^How the reference pictures align with the target video/m.test(t)) {
    return 'FL2V 改写结果缺少首行对齐指令行';
  }
  return null;
}
