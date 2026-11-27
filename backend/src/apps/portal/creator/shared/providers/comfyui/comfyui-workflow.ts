/**
 * ComfyUI API 格式工作流:类型定义与占位符注入引擎
 *
 * 移植自 shotlib 开源实现(src/ai/providers/comfyui/comfyui-workflow-loader.ts)。
 * 模板来源:在 ComfyUI 网页里调好工作流 → Export (API Format) → 放入 workflows/ 目录。
 * 需要由调用方注入的参数用 __TOKEN__ 占位(见 WorkflowInjectParams),
 * 注入后校验不允许残留未替换的占位符,防止把工作流里的字面量当参数提交。
 */
import { ModelParameterException } from '@/shared/ai/domain/exceptions/model.exception';

/** 一个 ComfyUI 节点(API 格式) */
export interface ComfyWorkflowNode {
  class_type: string;
  inputs: Record<string, unknown>;
  [key: string]: unknown;
}

/** API 格式工作流:node_id → 节点定义 */
export type ComfyWorkflowTemplate = Record<string, ComfyWorkflowNode>;

/** 可注入参数(均为可选,按模板里实际出现的占位符取用) */
export interface WorkflowInjectParams {
  /** 正向提示词 */
  prompt?: string;
  width?: number;
  height?: number;
  /** 随机种子(缺省由适配器生成) */
  seed?: number;
  /** 采样步数 */
  steps?: number;
  /** H3 视频帧数(17k+5 网格,由秒数换算) */
  length?: number;
  /** 图生图去噪强度 */
  denoise?: number;
  /**
   * RelayVSR 超分的目标宽度(像素)
   *
   * 0 = 不指定(宽×倍率);非 0 = Lanczos 归一到该宽度(高度按原比例取偶数)。
   * 4K 交付档用非 0 值:横屏归一到 3840 宽、竖屏归一到 2176 宽,
   * 这样 4:3/1:1 等画幅也能真正交付 4K 宽度(靠倍率只对 16:9/9:16 成立)。
   */
  upscaleWidth?: number;
  /**
   * RTX VSR 4K 交付目标宽/高(像素)
   *
   * 走 RTX VSR 节点的 "target dimensions" 子模式(绝对尺寸,INT step=8),
   * 精确命中 4K 交付尺寸,不受倍率精度限制。
   */
  rtxWidth?: number;
  rtxHeight?: number;
  /** 超分后归一化的目标高度（图片链路 ImageScale 需要宽高两个参数） */
  upscaleHeight?: number;
  /**
   * 已上传到 ComfyUI /upload/image 的文件名,按键名对应模板占位符:
   * { IMAGE_1: 'xxx.png' } 替换 __IMAGE_1__
   */
  images?: Record<string, string>;
  /** 音乐工作流:风格/乐器/情绪描述(ACE-Step 的 tags) */
  tags?: string;
  /** 音乐工作流:歌词(纯器乐留空) */
  lyrics?: string;
  /** 音乐工作流:时长(秒)——同时驱动 latent seconds 与编码器 duration,必须一致 */
  duration?: number;
  /** 音乐工作流:速度 BPM */
  bpm?: number;
  /** 音乐工作流:输出文件名前缀 */
  filenamePrefix?: string;
  /** 音乐工作流:输出音频格式(dynamic combo 主值用普通字符串,如 'flac' / 'mp3') */
  format?: string;
  /** 音乐工作流:dynamic combo 子参数(如 mp3 的 'format.quality' = '320k') */
  formatQuality?: string;
  /** 音乐工作流:调性(如 'C minor');不传则用模板默认 */
  keyscale?: string;
  /** 音乐工作流:歌词语言(如 'zh' / 'en');不传则用模板默认 */
  language?: string;
  /** 音乐工作流:采样温度(音频码生成阶段) */
  temperature?: number;
  /** 音乐工作流:最小概率截断(>0 可抑制尖锐的毛刺采样) */
  minP?: number;
  /** 音乐工作流:音频码生成阶段 CFG */
  cfgScale?: number;
  /** 音乐工作流:主采样 CFG */
  samplerCfg?: number;
  /** MiniMax Music 3:结构化音乐描述(caption) */
  caption?: string;
}

/** 占位符 token → 注入值 */
type TokenValue = string | number;

const TOKEN_PATTERN = /^__([A-Z0-9_]+)__$/;
const RESIDUAL_PATTERN = /__([A-Z0-9_]+)__/g;

/**
 * H3 时长(秒)→ 帧数。模型帧网格为 17k+5(124≈5.2s 为训练标准长度),
 * 取最近网格点并夹在训练范围 [124, 362](约 5~15 秒)内。
 */
export function secondsToH3Length(seconds: number): number {
  const frames = Math.round(seconds * 24);
  const k = Math.round((frames - 5) / 17);
  const snapped = 17 * k + 5;
  return Math.min(362, Math.max(124, snapped));
}

/**
 * Pika H3 Flex 时长(秒)→ 帧数(官方公式,2026-11-11)
 *
 * 官方模板的帧数换算是 ComfyMathExpression:
 *   max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17
 * 等价于「**向上**取到最近的 17k+5 网格点」(Python 取模为非负余数)。
 *
 * 与 secondsToH3Length 的区别(两者不能混用):
 *   - H3 标准版:**就近**取整 + 夹在 [124, 362](训练区间)内 → 6 秒给 141 帧(5.88s)
 *   - Pika Flex:**向上**取整,不做下限夹取 → 6 秒给 158 帧(6.58s)
 * 适配器按变体声明的 length_mode 选用哪一套(见 model.json 的 length_mode 字段)。
 *
 * 帧数恒为 17k+5:5 秒 → 124 帧(官方默认,约 5.17s);15 秒 → 362 帧(训练上限)。
 */
export function secondsToPikaFlexLength(seconds: number): number {
  const frames = Math.max(5, Math.round(seconds * 24));
  const k = Math.ceil((frames - 5) / 17);
  return 17 * k + 5;
}

/** 生成随机种子(ComfyUI 种子范围 0 ~ 2^63) */
export function randomSeed(): number {
  return Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
}

/** 把模板里所有 __TOKEN__ 占位符替换为实际值(字符串原位替换,数字保持数字类型) */
export function injectWorkflow(
  template: ComfyWorkflowTemplate,
  params: WorkflowInjectParams,
): ComfyWorkflowTemplate {
  // 数值类 token 做字符串→数字转换;提示词/图片名保持字符串
  const numericTokens = new Set([
    'WIDTH', 'HEIGHT', 'SEED', 'STEPS', 'LENGTH', 'DENOISE',
    // RelayVSR 超分目标宽度(INT;塞字符串会让 ComfyUI 的 INT 校验失败)
    'UPSCALE_WIDTH',
    // RTX VSR 4K 目标宽高(INT, step=8)
    'RTX_WIDTH', 'RTX_HEIGHT',
    // 图片链路超分归一目标高度(INT)
    'UPSCALE_HEIGHT',
    // 音乐工作流:时长/BPM/采样参数是数值(字符串塞进 FLOAT/INT 会让 ComfyUI 校验失败)
    'DURATION', 'BPM', 'TEMPERATURE', 'MIN_P', 'CFG_SCALE', 'SAMPLER_CFG',
  ]);
  const tokenValues: Record<string, TokenValue> = {};

  if (params.prompt !== undefined) tokenValues.PROMPT = params.prompt;
  if (params.width !== undefined) tokenValues.WIDTH = params.width;
  if (params.height !== undefined) tokenValues.HEIGHT = params.height;
  if (params.seed !== undefined) tokenValues.SEED = params.seed;
  if (params.steps !== undefined) tokenValues.STEPS = params.steps;
  if (params.caption !== undefined) tokenValues.CAPTION = params.caption;
  if (params.length !== undefined) tokenValues.LENGTH = params.length;
  if (params.denoise !== undefined) tokenValues.DENOISE = params.denoise;
  if (params.upscaleWidth !== undefined) tokenValues.UPSCALE_WIDTH = params.upscaleWidth;
  if (params.rtxWidth !== undefined) tokenValues.RTX_WIDTH = params.rtxWidth;
  if (params.rtxHeight !== undefined) tokenValues.RTX_HEIGHT = params.rtxHeight;
  if (params.upscaleHeight !== undefined) tokenValues.UPSCALE_HEIGHT = params.upscaleHeight;
  for (const [key, filename] of Object.entries(params.images || {})) {
    tokenValues[key] = filename;
  }
  if (params.tags !== undefined) tokenValues.TAGS = params.tags;
  if (params.lyrics !== undefined) tokenValues.LYRICS = params.lyrics;
  if (params.duration !== undefined) tokenValues.DURATION = params.duration;
  if (params.bpm !== undefined) tokenValues.BPM = params.bpm;
  if (params.filenamePrefix !== undefined) tokenValues.PREFIX = params.filenamePrefix;
  if (params.format !== undefined) tokenValues.FORMAT = params.format;
  if (params.formatQuality !== undefined) tokenValues.FORMAT_QUALITY = params.formatQuality;
  if (params.keyscale !== undefined) tokenValues.KEYSCALE = params.keyscale;
  if (params.language !== undefined) tokenValues.LANGUAGE = params.language;
  if (params.temperature !== undefined) tokenValues.TEMPERATURE = params.temperature;
  if (params.minP !== undefined) tokenValues.MIN_P = params.minP;
  if (params.cfgScale !== undefined) tokenValues.CFG_SCALE = params.cfgScale;
  if (params.samplerCfg !== undefined) tokenValues.SAMPLER_CFG = params.samplerCfg;
  if (params.steps !== undefined) tokenValues.STEPS = params.steps;

  const workflow = structuredClone(template);

  /**
   * 可选占位符:`__OPT_XXX__`。
   * 与普通占位符不同——未提供参数时**删除该 input 键**而不是报缺失。
   * 用于 dynamic combo 的子参数(如 mp3 才需要 `format.quality`,flac 不需要)。
   */
  const OPTIONAL_TOKEN_PATTERN = /^__OPT_([A-Z0-9_]+)__$/;

  const replaceIn = (value: unknown): unknown => {
    if (typeof value !== 'string') return value;
    const m = value.match(TOKEN_PATTERN);
    if (!m) return value;
    const replacement = tokenValues[m[1]];
    if (replacement === undefined) return value; // 未提供的占位符留给最终校验报错
    if (numericTokens.has(m[1])) {
      const n = Number(replacement);
      return Number.isFinite(n) ? n : replacement;
    }
    return replacement;
  };

  for (const node of Object.values(workflow)) {
    for (const [key, value] of Object.entries(node.inputs)) {
      // 可选占位符:未提供 → 删除该输入键
      if (typeof value === 'string') {
        const opt = value.match(OPTIONAL_TOKEN_PATTERN);
        if (opt) {
          const optKey = opt[1];
          if (tokenValues[optKey] === undefined) {
            delete node.inputs[key];
            continue;
          }
          node.inputs[key] = tokenValues[optKey];
          continue;
        }
      }
      node.inputs[key] = replaceIn(value);
    }
  }

  // 校验:不允许残留任何未替换的占位符
  const missing = new Set<string>();
  for (const [nodeId, node] of Object.entries(workflow)) {
    for (const [key, value] of Object.entries(node.inputs)) {
      if (typeof value !== 'string') continue;
      RESIDUAL_PATTERN.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = RESIDUAL_PATTERN.exec(value)) !== null) {
        // 可选占位符未提供已被删除,这里只报真正缺失的必填占位符
        if (m[1].startsWith('OPT_')) continue;
        missing.add(`${m[1]}(节点 ${nodeId}.${key})`);
      }
    }
  }
  if (missing.size > 0) {
    throw new ModelParameterException(
      `ComfyUI 工作流缺少参数: ${[...missing].join(', ')}`,
      { missing: [...missing] },
    );
  }

  return workflow;
}
