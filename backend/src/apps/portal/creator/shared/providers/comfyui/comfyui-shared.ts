/**
 * ComfyUI 适配器共享逻辑:服务器地址解析(env)、尺寸映射、工作流模板装载
 *
 * 移植自 shotlib 开源实现(src/ai/providers/comfyui/comfyui-shared.ts),
 * 服务器地址从「前端设置页」改为后端环境变量 COMFYUI_BASE_URL。
 */
import * as fs from 'fs';
import * as path from 'path';
import { ModelException } from '@/shared/ai/domain/exceptions/model.exception';
import { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';
import type { ComfyWorkflowTemplate } from './comfyui-workflow';

/** 工作流模板缓存(workflow key → 模板) */
const templateCache = new Map<string, ComfyWorkflowTemplate>();

/** 按 workflow key 装载工作流模板(workflows/<key>.json,经 nest-cli assets 拷入 dist) */
export function loadWorkflowTemplate(
  workflowKey: string,
): ComfyWorkflowTemplate {
  const cached = templateCache.get(workflowKey);
  if (cached) return cached;
  const file = path.resolve(__dirname, 'workflows', `${workflowKey}.json`);
  if (!fs.existsSync(file)) {
    throw new ModelException(
      `ComfyUI 工作流模板不存在: ${file}`,
      'COMFYUI_NO_WORKFLOW_FILE',
      500,
      false,
    );
  }
  const template = JSON.parse(
    fs.readFileSync(file, 'utf-8'),
  ) as ComfyWorkflowTemplate;
  templateCache.set(workflowKey, template);
  return template;
}

/**
 * ComfyUI 服务器地址(开源版唯一配置源:环境变量 COMFYUI_BASE_URL)。
 * 支持两种形态:
 *   1. 纯基址,如 http://127.0.0.1:8188
 *   2. 携带鉴权 query 的基址,如 http://host:51500?api_key=xxx
 *      (算家云等托管网关要求 api_key;拼接请求路径由 comfyui-api.joinComfyUrl
 *      统一处理,保证路径插在 query 之前)
 */
export function getComfyBaseUrl(): string {
  const raw = (process.env.COMFYUI_BASE_URL || '').trim();
  if (!raw) {
    throw new ModelException(
      '请先在 backend/.env 中配置 ComfyUI 服务器地址(COMFYUI_BASE_URL)',
      'COMFYUI_NO_BASE_URL',
      400,
      false,
    );
  }
  if (!/^https?:\/\//i.test(raw)) {
    throw new ModelException(
      'COMFYUI_BASE_URL 须以 http:// 或 https:// 开头',
      'COMFYUI_BAD_BASE_URL',
      400,
      false,
    );
  }
  return raw.replace(/\/+$/, '');
}

/** 按变体 id 取变体配置与对应工作流模板 */
export function resolveVariantWorkflow(
  variants: Array<Record<string, any>> | undefined,
  modelId: string,
): {
  variant: Record<string, any>;
  template: ComfyWorkflowTemplate;
} {
  const variant = (variants || []).find((v) => v.id === modelId);
  const workflowKey = variant?.workflow as string | undefined;
  if (!variant || !workflowKey) {
    throw new ModelException(
      `ComfyUI 变体 ${modelId} 未配置工作流模板(workflow=${workflowKey || '未设置'})`,
      'COMFYUI_NO_WORKFLOW',
      400,
      false,
    );
  }
  return { variant, template: loadWorkflowTemplate(workflowKey) };
}

/**
 * 画幅 → 基准分辨率(540p 档;均为 32 的倍数,与服务器 H3/Qwen 对齐)
 *
 * 21:9(2026-11-06 补):此前表里缺该项,resolveSize 兜底走 16:9 基准,
 * 导致前端选 21:9 的项目实际渲染成 16:9(日志实证 ratio=21:9 → 尺寸=1248x704)。
 * 21:9 取「与 16:9 同宽、按 21:9 压低高度」:
 *   - 1080p 下宽仍是 1920(不超 H3 显存/训练分辨率上限),像素量 1.6MP < 2.0MP;
 *   - 同档像素比 16:9 少约 21%(696k vs 879k @720p)→ 不会比 16:9 更慢;
 *   - 比例偏差 0.8%(1280/544=2.353 vs 21:9=2.333),与本表既有画幅同量级
 *     (4:3 缩放后 1.322 vs 1.333 偏差 0.8%;9:16 偏差 2.2%)。
 *
 * 4:3 / 3:4 基准同步下调(2026-11-06):原 992x736 在 1080p 档按 scale=1080/540 翻倍
 * 得 1984x1472,长边 1984 **超出 H3 训练分辨率上限 1920**(与 21:9 缺项同源的溢出)。
 * 改为 896x672 → 1080p 得 1792x1344(比例偏差 0.00%、长边 1792 合规),
 * 720p 得 1184x896(偏差 0.89%)。3:4 为 4:3 的转置。
 */
const ASPECT_SIZE: Record<string, { width: number; height: number }> = {
  '16:9': { width: 960, height: 544 },
  '9:16': { width: 544, height: 960 },
  '1:1': { width: 832, height: 832 },
  '4:3': { width: 896, height: 672 },
  '3:4': { width: 672, height: 896 },
  '21:9': { width: 960, height: 416 },
};

/** 标清度(如 720p)→ 16:9 基准宽/高,再按画幅翻转或缩放(240p 为极速测试档,32 对齐 416x224) */
const RESOLUTION_BASE: Record<number, { width: number; height: number }> = {
  240: { width: 416, height: 224 },
  480: { width: 832, height: 480 },
  540: { width: 960, height: 544 },
  720: { width: 1248, height: 704 },
  1080: { width: 1920, height: 1088 },
};

/**
 * 业务参数 → 像素尺寸:显式宽高优先,其次 resolution("720p") + ratio,再次画幅,兜底 960×544
 * (兼容图片链路的 aspectRatio 与视频链路的 ratio 两种字段名)
 *
 * maxSide:长边上限(自建 GPU 算力有限,图片链路默认 1344,约 2.3× 快于 2048;
 * 视频链路不传,由 H3 训练分辨率与显存约束自然封顶)
 */
export function resolveSize(
  request: UnifiedModelRequest,
  maxSide?: number,
): {
  width: number;
  height: number;
} {
  const p = (request.parameters || {}) as Record<string, unknown>;
  const clampSide = (size: { width: number; height: number }) => {
    if (!maxSide) return size;
    const long = Math.max(size.width, size.height);
    if (long <= maxSide) return size;
    const scale = maxSide / long;
    const snap = (n: number) => Math.max(32, Math.round((n * scale) / 32) * 32);
    return { width: snap(size.width), height: snap(size.height) };
  };
  const w = Number(p.width);
  const h = Number(p.height);
  if (Number.isFinite(w) && Number.isFinite(h) && w >= 64 && h >= 64) {
    return clampSide({ width: Math.round(w), height: Math.round(h) });
  }

  const aspect =
    (typeof p.aspectRatio === 'string' && p.aspectRatio) ||
    (typeof p.ratio === 'string' && p.ratio) ||
    '16:9';

  if (typeof p.resolution === 'string') {
    const level = parseInt(p.resolution, 10);
    const base = RESOLUTION_BASE[level];
    if (base) {
      // 竖屏/方屏在 16:9 基准上翻转或按画幅表取
      if (aspect === '16:9') return clampSide({ ...base });
      const aspectSize = ASPECT_SIZE[aspect];
      if (aspectSize) {
        // 按标清度与默认档位的比例缩放画幅表值,保持 32 对齐
        const scale = level / 540;
        const snap = (n: number) => Math.max(32, Math.round((n * scale) / 32) * 32);
        return clampSide({ width: snap(aspectSize.width), height: snap(aspectSize.height) });
      }
      return clampSide({ ...base });
    }
  }

  return clampSide(ASPECT_SIZE[aspect] || ASPECT_SIZE['16:9']);
}

/** 读取数值参数(parameters.x 或 input 兜底) */
export function numberParam(
  request: UnifiedModelRequest,
  key: string,
  fallback: number,
): number {
  const v = Number((request.parameters || {})[key]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}
