/**
 * OpenH3 direct 模式(2026-10-29,自研 sidecar 替代 h3ir 写作管线)
 *
 * 背景:h3ir 的 compose(自由写作)+ fix(模型自改)管线在生产复杂度下被
 * Qwen2.5-VL-32B 的 markdown 习惯与「修正轮退化」反复击穿(round-07~14 实测:
 * 修正轮丢台词/抄规则例句/追加解释段,5 轮仅 1 轮 ready,且被拒稿与草稿均不可用)。
 * direct 模式砍掉中间层:我方用 h3-skill 提示词(skill 后端生产验证过的同一套,
 * 见 h3-skill/prompt-builder.ts)直接组装 OpenAI 多模态消息,经服务器上的
 * ir-sidecar(薄代理,见 sidecar/ir-sidecar.py)转发给 32B vLLM——
 * **写作提示词完全自控,无修正轮,VL 真读图**。
 *
 * 与 h3ir briefs 路径的差异:
 * - 参考图不传 sha 上传,直接给 URL(服务器在阿里云内网拉 OSS,快且免上传);
 * - 台词不再剥离进 dialogue 数组——与 skill 后端一致,原始提示词(含 {…} 标记)
 *   原样进用户消息,extractOpenH3Dialogue 仅用于输出校验(逐字 <d> 检查);
 * - 校验:validateH3SkillOutput(与 skill 同级)+ 台词逐字 + 幻觉媒体/图片越界检查;
 *   不合格抛错进既有重试循环(每次重新采样)。
 */

import {
  buildH3SkillSystemPrompt,
  validateH3SkillOutput,
  type H3SkillMode,
} from '../h3-skill/prompt-builder';
import type { OpenH3DialogueLine } from './openh3-client';

/** direct 写作请求(对应 sidecar POST /v1/ir-write) */
export interface OpenH3DirectRequest {
  messages: unknown[];
  maxTokens?: number;
  temperature?: number;
  seed?: number;
}

/** direct 写作响应 */
export interface OpenH3DirectResponse {
  text: string;
  model?: string;
  wallS?: number;
  finishReason?: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 组装 direct 模式的多模态消息(system + user 多模态 content 数组)。
 * 参考图按「<Picture N> 文字说明(role+绑定 note) + 图片本体」交错排列在前,
 * 原始提示词文本在后——VL 先建立图与标签的对应,再读写作任务。
 */
export function buildOpenH3DirectMessages(opts: {
  mode: H3SkillMode;
  duration: number;
  ratio: string;
  prompt: string;
  imageUrls: string[];
  imageRoles: string[];
  notes: Array<string | undefined>;
}): { system: string; user: unknown[] } {
  const refList = opts.imageUrls
    .map((_, i) => {
      const role = opts.imageRoles[i] || 'reference_image';
      const roleDesc =
        role === 'first_frame'
          ? '首帧(0.00秒锚点)'
          : role === 'last_frame'
            ? '尾帧(时长结束锚点)'
            : '参考图';
      const note = opts.notes[i] ? `;绑定说明:${opts.notes[i]}` : '';
      return `<Picture ${i + 1}> role=${role}(${roleDesc})${note}`;
    })
    .join('\n');
  const system = buildH3SkillSystemPrompt(
    opts.mode,
    opts.duration,
    opts.ratio,
    refList,
  );
  const parts: unknown[] = [];
  if (opts.imageUrls.length) {
    parts.push({
      type: 'text',
      text: `【参考图】共 ${opts.imageUrls.length} 张,标签与内容一一对应:`,
    });
    opts.imageUrls.forEach((url, i) => {
      const note = opts.notes[i] ? `;绑定说明:${opts.notes[i]}` : '';
      parts.push({ type: 'text', text: `<Picture ${i + 1}>${note}` });
      parts.push({ type: 'image_url', image_url: { url } });
    });
  }
  parts.push({
    type: 'text',
    text:
      `请把下面这段 MiniMax H3 视频片段提示词改写为符合系统提示词规范与所选模式(${opts.mode})的最终提示词。` +
      `只输出改写结果全文,不要任何解释、前言、注释或 markdown 格式(段落标题就是纯文本单词加冒号)。` +
      `\n\n【原始提示词】\n${opts.prompt}`,
  });
  return { system, user: parts };
}

/** OpenAI messages 形态(system 单独一条 + user 多模态 content) */
export function toOpenAIMessages(system: string, user: unknown[]): unknown[] {
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/**
 * direct 输出校验(比 skill 路径严格:VL 写作的实测病理兜底)。
 * 返回 null=通过;否则为可重试的错误描述。
 * - validateH3SkillOutput 字段存在性(与 skill 同级);
 * - 锁定台词逐字出现在 <d> 中(容忍模型在台词外加的引号装饰);
 * - 无 <Video N> 幻觉引用;无越界 <Picture N>(大于附件数)。
 */
export function validateOpenH3DirectOutput(
  mode: H3SkillMode,
  text: string,
  dialogue: OpenH3DialogueLine[],
  pictureCount: number,
): string | null {
  const invalid = validateH3SkillOutput(mode, text);
  if (invalid) return invalid;
  if (/<Video\s*\d/.test(text)) return '输出含 <Video N> 幻觉引用(未附视频)';
  for (const d of dialogue) {
    const re = new RegExp(
      `<d>\\s*\\[[^\\]]*\\]\\s*["'「『]?${escapeRegExp(d.text)}["'」』]?\\s*</d>`,
    );
    if (!re.test(text)) return `锁定台词未逐字出现在 <d> 中: ${d.text.slice(0, 20)}`;
  }
  const refs = [...text.matchAll(/<Picture (\d+)>/g)].map((m) => Number(m[1]));
  const out = refs.find((n) => n < 1 || n > pictureCount);
  if (out !== undefined) return `输出引用越界 <Picture ${out}>(附件共 ${pictureCount} 张)`;
  return null;
}

/** 提交 direct 写作(POST {base}/v1/ir-write;sidecar 薄代理转发 vLLM,超时给足 10 分钟) */
export async function postOpenH3DirectWrite(
  baseUrl: string,
  request: OpenH3DirectRequest,
  timeoutMs: number,
): Promise<OpenH3DirectResponse> {
  const resp = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/ir-write`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: request.messages,
      ...(request.maxTokens ? { max_tokens: request.maxTokens } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.seed !== undefined ? { seed: request.seed } : {}),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`direct 写作 HTTP ${resp.status}: ${text.slice(0, 300)}`);
  }
  let data: any;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`direct 写作响应非 JSON: ${text.slice(0, 300)}`);
  }
  const out = (data?.text || '').toString().trim();
  if (!out) {
    throw new Error(`direct 写作响应为空: ${text.slice(0, 300)}`);
  }
  return {
    text: out,
    model: data?.model,
    wallS: typeof data?.wall_s === 'number' ? data.wall_s : undefined,
    finishReason: data?.finish_reason,
  };
}
