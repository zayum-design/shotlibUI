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
  type H3SkillMode,
} from '../h3-skill/prompt-builder';
import {
  extractOpenH3CharacterPictureRoles,
  type GroundedSpeech,
  type OpenH3DialogueLine,
} from './openh3-client';

/** direct 写作请求(对应 sidecar POST /v1/ir-write) */
export interface OpenH3DirectRequest {
  messages: unknown[];
  maxTokens?: number;
  temperature?: number;
  seed?: number;
  /** Nest 提取的权威台词/声音元数据,供 sidecar 逐句加音频约束;旧请求可缺省 */
  dialogue?: OpenH3DialogueLine[];
}

/** direct 写作响应 */
export interface OpenH3DirectResponse {
  text: string;
  model?: string;
  wallS?: number;
  finishReason?: string;
}

/**
 * 生成「角色 → 参考图」硬绑定块(2026-11-04,direct 参考图错位根治项)。
 *
 * 病理:官方 guide 的范式是「一图一 Subject」,而真实生产里一个角色有「面部图 + 服装图」
 * 两张参考图;模型在 subject_definitions 里只能给一个 Subject 一张图 → 它挑了服装图,
 * 面部图整个丢失 → H3 只锁住装束照,出片人物不锁脸。
 *
 * 本块把源提示词里的权威分工原样交给模型,并明确要求「同一角色的全部参考图写在同一条
 * Subject 定义里」,让绑定从「模型自觉」变成「写死的输入约束」。
 * 源提示词解析不出角色时返回空串(零影响)。
 */
export function buildOpenH3CharacterBindingBlock(
  prompt: string,
  pictureCount: number,
): string {
  const roles = extractOpenH3CharacterPictureRoles(prompt, pictureCount);
  if (!roles.length) return '';
  const lines = roles.map((role) => {
    const parts: string[] = [];
    if (role.faces.length) {
      parts.push(`面部/五官=${role.faces.map((n) => `<Picture ${n}>`).join('、')}`);
    }
    if (role.outfits.length) {
      parts.push(
        `服装/造型/发型=${role.outfits.map((n) => `<Picture ${n}>`).join('、')}`,
      );
    }
    if (role.others.length) {
      parts.push(`其他参考=${role.others.map((n) => `<Picture ${n}>`).join('、')}`);
    }
    return `${role.name}: ${parts.join(';')}`;
  });
  return (
    '【角色参考图绑定(源提示词权威,编号必须原样沿用,不得按图片顺序推断)】\n' +
    lines.join('\n') +
    '\n(同一角色的全部参考图必须写在同一条 <Subject N> 定义里,' +
    '不得只保留其中一张,也不得拆成两个 Subject;每个 <Subject N> 只对应一个角色。)'
  );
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
  // 角色→参考图硬绑定块:system(规则位)与 user(近因位)各放一份
  const bindingBlock = buildOpenH3CharacterBindingBlock(
    opts.prompt,
    opts.imageUrls.length,
  );
  const system = buildH3SkillSystemPrompt(
    opts.mode,
    opts.duration,
    opts.ratio,
    bindingBlock ? `${refList}\n\n${bindingBlock}` : refList,
    'overlay-direct-semantics.md',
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
  if (bindingBlock) {
    parts.push({ type: 'text', text: bindingBlock });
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

export {
  inspectH3OutputQuality,
  type OpenH3DirectDialogueMetrics,
  type OpenH3DirectInspection,
} from '../h3-output-quality';
import {
  inspectH3OutputQuality,
  type OpenH3DirectInspection,
} from '../h3-output-quality';

/** direct 兼容包装;skill 与 direct 共用 h3-output-quality 质量门 */
export function inspectOpenH3DirectOutput(
  mode: H3SkillMode,
  text: string,
  dialogue: OpenH3DialogueLine[],
  pictureCount: number,
  sourcePrompt?: string,
  groundedSpeech?: GroundedSpeech,
): OpenH3DirectInspection {
  return inspectH3OutputQuality({
    mode,
    text,
    dialogue,
    pictureCount,
    sourcePrompt,
    groundedSpeech,
  });
}

/** 保持原调用接口;需要指标时改用 inspectOpenH3DirectOutput */
export function validateOpenH3DirectOutput(
  mode: H3SkillMode,
  text: string,
  dialogue: OpenH3DialogueLine[],
  pictureCount: number,
  sourcePrompt?: string,
): string | null {
  return inspectOpenH3DirectOutput(mode, text, dialogue, pictureCount, sourcePrompt).invalid;
}

/**
 * 上游是否「以 4xx 拒绝了请求」(载荷/参数类问题)
 *
 * sidecar 把 vLLM 的状态码统一包成 502,原始状态码只留在 message 里
 * (`vLLM HTTP 400: {...}`),因此这里按 sidecar 的固定报文格式精确匹配 4xx:
 * 只有这种情况才值得换一种载荷形态重试(例如服务器端 vLLM 不接受 data URL)。
 * 网络异常(无响应)与 5xx(服务端故障)都不匹配——换载荷重试没有意义。
 */
export function isOpenH3UpstreamPayloadRejected(message: string): boolean {
  return /vLLM HTTP 4\d\d/.test(message || '');
}

/**
 * 提交 direct 写作(POST {base}/v1/ir-write;sidecar 薄代理转发 vLLM,超时给足 10 分钟)
 *
 * `authToken`(2026-11-24):部分托管/网关版 IR 服务要求鉴权,这里以
 * `Authorization: Bearer <token>` 透传;留空则不带(自建 sidecar 无鉴权)。
 *
 * 注意:`baseUrl` 只填到端口(如 `http://1.2.3.4:8080`),`/v1/ir-write` 由本函数自己拼接。
 * 不要把 `/v1/ir-write` 或 `?token=xxx` 写进 `baseUrl`——否则会被拼成
 * `?token=xxx/v1/ir-write`(token 尾部被塞入路径),服务端判无效直接 401。
 */
export async function postOpenH3DirectWrite(
  baseUrl: string,
  request: OpenH3DirectRequest,
  timeoutMs: number,
  authToken?: string,
): Promise<OpenH3DirectResponse> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = (authToken || '').trim();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const resp = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/ir-write`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      messages: request.messages,
      ...(request.maxTokens ? { max_tokens: request.maxTokens } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.seed !== undefined ? { seed: request.seed } : {}),
      ...(request.dialogue ? { dialogue: request.dialogue } : {}),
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
