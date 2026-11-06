/**
 * 分镜生成 API
 */
import type { Shot } from '@/shared/types/index';
import { buildUrl, apiRequest } from '@/shared/config/api';

export interface GenerateSceneShotsRequest {
  sceneDescription: string;
  sceneName: string;
  characters: Array<{
    id: string;
    name: string;
    description?: string;
    avatarUrl?: string;
  }>;
  model?: string;
}

export interface GenerateSceneShotsResponse {
  success: boolean;
  data: {
    shots: Shot[];
    firstFramePrompt?: string;
    lastFramePrompt?: string;
    firstLastFrameVideoPrompt?: string;
  };
  message?: string;
}

/**
 * 归一化 AI 返回的分镜数据
 */
function normalizeShots(parsed: any): GenerateSceneShotsResponse['data'] {
  return {
    shots: (parsed.shots || []).map((shot: any, idx: number) => ({
      id: shot.id || `shot_${idx + 1}`,
      duration: Math.min(Math.max(1, shot.duration || 3), 15),
      cameraMovements: Array.isArray(shot.cameraMovements) ? shot.cameraMovements : [],
      shotType: shot.shotType || 'medium',
      cameraAngle: shot.cameraAngle || 'eye_level',
      lighting: shot.lighting || 'natural',
      mood: shot.mood || 'bright',
      prompt: shot.prompt || '',
    })),
    firstFramePrompt: parsed.firstFramePrompt || '',
    lastFramePrompt: parsed.lastFramePrompt || '',
    firstLastFrameVideoPrompt: parsed.firstLastFrameVideoPrompt || '',
  };
}

/**
 * 修复 LLM 输出中常见的 JSON 语法错误：对象/数组元素之间缺失逗号
 * 例如 `}{`、`"value" "nextKey":` 等。逐字符扫描，跳过字符串内部内容。
 */
function fixMissingCommas(json: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let inLiteral = false; // 数字 / true / false / null
  let pendingValueEnd = false; // 刚结束一个完整值，尚未遇到 , : } ]

  for (const ch of json) {
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        inString = false;
        pendingValueEnd = true;
      }
      continue;
    }
    if (inLiteral) {
      if (/[\d.eE+\-a-zA-Z]/.test(ch)) {
        out += ch;
        continue;
      }
      inLiteral = false;
      pendingValueEnd = true;
    }
    if (/\s/.test(ch)) {
      out += ch;
      continue;
    }
    if (ch === ',' || ch === ':') {
      pendingValueEnd = false;
      out += ch;
      continue;
    }
    if (ch === '}' || ch === ']') {
      pendingValueEnd = true;
      out += ch;
      continue;
    }
    // ch 是一个新值的开始（{ [ " 或字面量）
    if (pendingValueEnd) {
      out += ',';
      pendingValueEnd = false;
    }
    if (ch === '"') inString = true;
    else if (ch !== '{' && ch !== '[') inLiteral = true;
    out += ch;
  }
  return out;
}

/**
 * 补全未闭合的字符串与括号，并去除尾部多余的逗号/冒号
 */
function balanceBrackets(s: string): string {
  const closers: string[] = [];
  let inString = false;
  let escaped = false;
  for (const ch of s) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') closers.push('}');
    else if (ch === '[') closers.push(']');
    else if (ch === '}' || ch === ']') closers.pop();
  }
  let out = s;
  if (inString) out += '"';
  out = out.replace(/[\s,:]+$/, '');
  while (closers.length) out += closers.pop();
  return out;
}

/**
 * 截断恢复：JSON 被 maxTokens 截断时，逐步回退到最后一个完整节点并闭合括号
 */
function closeTruncatedJson(json: string): string | null {
  let s = json;
  for (let attempt = 0; attempt < 30; attempt++) {
    const candidate = balanceBrackets(s);
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      // 回退到上一个完整闭合节点再试
    }
    const cut = Math.max(s.lastIndexOf('}'), s.lastIndexOf(']'));
    if (cut <= 0) return null;
    s = s.slice(0, cut + 1);
  }
  return null;
}

/**
 * 删除 JSON 中多余的尾部逗号（",}" / ",]"）——仅在字符串外处理,避免误伤字符串值内文本
 */
function removeTrailingCommas(s: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      // 向后看:跳过空白后若是 } 或 ],丢弃这个逗号
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === '}' || s[j] === ']') continue; // 不输出逗号
    }
    out += ch;
  }
  return out;
}

/**
 * 从 AI 返回的文本中解析分镜数据
 */
export function parseShotsFromText(text: string): GenerateSceneShotsResponse['data'] {
  // 前置检查：如果返回内容为空，给出明确错误
  if (!text || text.trim().length === 0) {
    throw new Error('AI 返回内容为空，请检查模型配置或稍后重试');
  }

  // 剥离推理模型内嵌的 <think>...</think> 思考块(部分模型/中转会内嵌输出)
  const noThink = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const cleanedText = noThink.replace(/```(?:json)?/gi, '').trim();
  const start = cleanedText.indexOf('{');
  const jsonString = start >= 0 ? cleanedText.slice(start) : cleanedText;

  // 依次尝试：原文 → 补缺失逗号 → 删多余逗号 → 截断恢复
  // (实测 deepseek 禁思考等场景会在对象最后字段后输出 ",}" 形式的多余逗号,
  //  JSON.parse 直接失败且不在原有修复链覆盖范围内)
  const commaFixed = fixMissingCommas(jsonString);
  const trailingFixed = removeTrailingCommas(commaFixed);
  const candidates = [jsonString, commaFixed, trailingFixed];
  const recovered = closeTruncatedJson(commaFixed);
  if (recovered) candidates.push(recovered);

  for (const candidate of candidates) {
    try {
      const data = normalizeShots(JSON.parse(candidate));
      if (candidate !== jsonString) {
        console.warn('[parseShotsFromText] JSON 经修复后解析成功');
      }
      return data;
    } catch {
      // 尝试下一个候选
    }
  }

  console.error('解析场景分镜 JSON 失败:', '\n原始文本:', cleanedText.substring(0, 500));
  throw new Error('AI 返回的数据格式不正确');
}

/**
 * POST /api/creator/text-processing/process
 * 根据场景和角色信息自动生成短剧场景的分镜列表
 */
export async function generateSceneShotsApi(
  sceneName: string,
  sceneDescription: string,
  characters: Array<{ id: string; name: string; description?: string; avatarUrl?: string }>,
  model: string = 'deepseek',
  preview?: boolean,
  async?: boolean,
  maxDuration?: number,
  /** 项目画幅（9:16 / 16:9 / 1:1 / 21:9）：后端按画幅注入画幅镜头合同。
   *  缺省 → 不注入（行为同改动前）。后端会把它从发给模型的参数里剔除，只用于模板渲染。 */
  aspectRatio?: string,
): Promise<GenerateSceneShotsResponse> {
  const url = buildUrl('/api/creator/text-processing/process');

  const characterInfo = characters.map((c) => `- ${c.name}${c.description ? `：${c.description}` : ''}`).join('\n');
  // 时长上限：15 或 30（30 仅长片段模型如 seedance2.5 支持）
  const maxTotal = maxDuration === 30 ? 30 : 15;
  const durationRule = maxTotal >= 30
    ? `

【本次片段时长规则（优先级高于提示词模板中任何默认时长约束）】
- 所有分镜 duration 之和严禁超过 30 秒；单个分镜 3-10 秒；分镜总数 3-6 个；
- 分镜节奏按「0-6s 建立 / 6-12s 引入 / 12-18s 发展 / 18-24s 高潮 / 24-30s 落点留钩」推进；
- 对白时长硬匹配规则（10.2）不得成为突破 30 秒总上限的理由，冲突时精简对白字数。`
    : '';
  const input = `场景名称：${sceneName}
场景描述：${sceneDescription}

角色信息：
${characterInfo || '无特定角色'}

请为上述场景设计分镜列表，总时长不超过${maxTotal}秒。${durationRule}`;

  const response = await apiRequest<any>(url, {
    method: 'POST',
    body: {
      modelId: model,
      type: 'generation',
      input,
      promptType: 'drama/scene-shots-generation',
      parameters: {
        temperature: 0.8,
        // 画幅（2026-11-06 画幅镜头合同）：本链路（通用 text-processing）的模板变量来源
        // 就是 parameters；后端渲染提示词后会把它从发给模型的参数里剔除
        ...(aspectRatio ? { aspectRatio } : {}),
        // 推理型模型（如 deepseek-v4-pro）的推理过程也占用 max_tokens 额度，
        // 8000 会被推理耗尽导致 JSON 正文截断，留出余量
        maxTokens: 16000,
        // 注意:不要传 thinking:{type:'disabled'}——实测禁思考后 deepseek-v4-pro 的
        // 输出质量明显劣化(JSON 尾带多余逗号、对白变薄、形象照标注缺失),
        // 带默认思考时输出完整合规。分镜生成为异步任务,思考耗时(约 1-3 分钟)可承受
      },
      preview,
      async,
    },
    // 分镜生成（文本模型）耗时可超过默认 180s（推理型模型思考链约 1-3 分钟），放宽到 10 分钟
    timeout: 10 * 60 * 1000,
  });

  // 预览模式：如果后端返回了 preview 数据，直接透传原始响应
  if (response?.data?.preview || response?.preview) {
    return response;
  }

  // 兼容两种响应格式：直接格式 { text, modelId, ... } 或嵌套格式 { code, message, data: { text, modelId, ... } }
  const actualData = response?.data || response;

  // async 模式下直接返回原始响应（包含 jobId）
  if (async && actualData?.jobId) {
    return {
      success: true,
      data: actualData as any,
    };
  }

  // 解析返回的 JSON
  const text = actualData?.text || '';
  const parsedData = parseShotsFromText(text);

  return {
    success: true,
    data: parsedData,
  };
}
