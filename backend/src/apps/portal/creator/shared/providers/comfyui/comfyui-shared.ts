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

/** 工作流模板缓存(workflow key → {模板, 文件 mtime 指纹}) */
const templateCache = new Map<
  string,
  { template: ComfyWorkflowTemplate; fingerprint: string }
>();

/**
 * 按 workflow key 装载工作流模板(workflows/<key>.json,经 nest-cli assets 拷入 dist)
 *
 * 缓存按**文件 mtime 指纹**失效:改模板文件后无需重启进程即可生效
 * (模板改动通常伴随参数契约变化,重启生效太慢)。
 */
export function loadWorkflowTemplate(
  workflowKey: string,
): ComfyWorkflowTemplate {
  const file = path.resolve(__dirname, 'workflows', `${workflowKey}.json`);
  if (!fs.existsSync(file)) {
    throw new ModelException(
      `ComfyUI 工作流模板不存在: ${file}`,
      'COMFYUI_NO_WORKFLOW_FILE',
      500,
      false,
    );
  }
  let fingerprint = '-';
  try {
    fingerprint = String(fs.statSync(file).mtimeMs);
  } catch {
    /* ignore */
  }
  const cached = templateCache.get(workflowKey);
  if (cached && cached.fingerprint === fingerprint) return cached.template;
  const template = JSON.parse(
    fs.readFileSync(file, 'utf-8'),
  ) as ComfyWorkflowTemplate;
  templateCache.set(workflowKey, { template, fingerprint });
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

/**
 * 重新读取 model.json 里的变体列表(自愈用:model.json 改了但进程未重启)
 */
export function reloadVariantsFromModelJson(
  type: 'image' | 'video' | 'music',
): Array<Record<string, any>> {
  const configPath = path.resolve(__dirname, 'model.json');
  try {
    if (!fs.existsSync(configPath)) return [];
    const modelConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    return (
      modelConfig.variants?.filter(
        (v: any) => v.enabled !== false && v.type === type,
      ) || []
    );
  } catch {
    return [];
  }
}

/** 按变体 id 取变体配置与对应工作流模板 */
export function resolveVariantWorkflow(
  variants: Array<Record<string, any>> | undefined,
  modelId: string,
  options?: { type?: 'image' | 'video' | 'music' },
): {
  variant: Record<string, any>;
  template: ComfyWorkflowTemplate;
} {
  let variant = (variants || []).find((v) => v.id === modelId);
  // 自愈:目标变体不在进程启动时读入的列表里(model.json 刚改过、进程未重启)
  // → 重读一次 model.json 再试,免去"改配置必须重启进程"的运维负担
  if (!variant && options?.type) {
    const reloaded = reloadVariantsFromModelJson(options.type);
    variant = reloaded.find((v) => v.id === modelId);
  }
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
 * H3 原生画布(短边 768)——MiniMax 官方训练分辨率
 *
 * 官方规格:输出「短边默认 768px」,16:9 → 1344×768(ComfyUI 官方模板 / DiffSynth 默认
 * width=1344,height=768 一致)。短边固定、长边随画幅走,故越宽的画幅像素越多:
 *   21:9 → 1792×768 / 16:9 → 1344×768 / 9:16 → 768×1344
 *   1:1  → 768×768   / 4:3  → 1024×768  / 3:4  → 768×1024
 *
 * 为什么需要它(2026-11-06 实测):上面的 ASPECT_SIZE 阶梯是「540 基准 × level/540」,
 * 21:9 基准 960×416 的短边(416)比其它画幅(544)低 24%,于是 21:9@720p 只剩短边 544
 * (=原生的 71%)。人脸这类小面积高频细节在 VAE latent 里没有足够信息承载 → 远景脸必糊。
 * 服务器实测(同 prompt 同模型同 20 步,仅画布不同):
 *   720p 21:9 = 1280×544(短边 544)→ 远景角色 ~55px 高、脸全糊,近景脸 119px 也蜡化;
 *   1080p 21:9 = 1920×832(短边 832)→ 远景角色 ~330px 高、脸清晰,近景脸 153px 有睫毛/发丝。
 */
const NATIVE_ASPECT_SIZE: Record<string, { width: number; height: number }> = {
  '16:9': { width: 1344, height: 768 },
  '21:9': { width: 1792, height: 768 },
  '9:16': { width: 768, height: 1344 },
  '1:1': { width: 768, height: 768 },
  '4:3': { width: 1024, height: 768 },
  '3:4': { width: 768, height: 1024 },
};

/** H3 原生短边(官方训练分辨率) */
const H3_NATIVE_SHORT_EDGE = 768;

/** H3 训练长边上限(长边超此值即外推出训练分布) */
const H3_MAX_SIDE = 1920;

/** 32 对齐(向下取最近倍数,最小 32) */
const snap32 = (n: number): number => Math.max(32, Math.round(n / 32) * 32);

/**
 * 读取画幅:优先 aspectRatio(图片链路字段名),其次 ratio(视频链路字段名),兜底 16:9
 *
 * 抽成独立 helper 是为了 resolveSize(标准版阶梯)与 resolveHdSize(原生画布)
 * 两处口径不漂移——两者的画幅来源必须完全一致,否则同一请求在两个分支出不同画幅。
 */
export function resolveAspectRatio(request: UnifiedModelRequest): string {
  const p = (request.parameters || {}) as Record<string, unknown>;
  return (
    (typeof p.aspectRatio === 'string' && p.aspectRatio) ||
    (typeof p.ratio === 'string' && p.ratio) ||
    '16:9'
  );
}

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

  const aspect = resolveAspectRatio(request);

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

/**
 * H3 原生画布(按画幅 + 目标短边推导)
 *
 * 以 NATIVE_ASPECT_SIZE(短边 768)为基准按比例缩放到目标短边,32 对齐,
 * 长边超 H3 上限 1920 时按长边钳制后反推短边。
 */
function nativeCanvas(ratio: string, shortEdge: number): { width: number; height: number } {
  const base = NATIVE_ASPECT_SIZE[ratio] || NATIVE_ASPECT_SIZE['16:9'];
  const scale = shortEdge / H3_NATIVE_SHORT_EDGE;
  let width = snap32(base.width * scale);
  let height = snap32(base.height * scale);
  const long = Math.max(width, height);
  if (long > H3_MAX_SIDE) {
    const k = H3_MAX_SIDE / long;
    width = snap32(width * k);
    height = snap32(height * k);
  }
  return { width, height };
}

/**
 * 读取变体声明的高清版画布短边
 *
 * 变体在 model.json 里声明:
 *   "canvas": { "short_edge_by_resolution": { "720p": 768, "1080p": 1088 } }
 * 值 = 该档位的目标短边(768 = H3 原生短边,1088 = H3 训练长边上限档)。
 *
 * 为什么需要(服务器实测,2026-11-06):H3 原生画布是短边 768(16:9 → 1344×768,
 * 官方训练分辨率)。现有 540 基准阶梯把 21:9 的短边压到 544(原生的 71%),
 * 远景人脸在 VAE latent 里没有足够高频信息 → 必糊。同一 prompt 同模型同 20 步,
 * 仅画布不同:720p(1280×544)远景角色 ~55px 高、脸全糊;1080p(1920×832)
 * 远景角色 ~330px 高、脸清晰、近景脸有睫毛/发丝/皮肤纹理。
 *
 * 只有声明了 canvas 字段的变体返回非 null;标准版/加速版/优化版/turbo/极速测试
 * 均无该字段 → 非目标路径执行次数 0,标准版画布逐像素不变。
 *
 * 未传分辨率 → 取 fallbackResolution 档(缺省取 canvas 声明的第一个键),
 * 保证高清版永远走原生画布,不因缺参数悄悄退回标准阶梯(那正是本次要修的糊脸路径)。
 *
 * fallbackResolution(2026-11-11 新增):调用方传入「变体 supports.resolutions 声明的
 * 第一档」。**请求没带分辨率时,画布必须落在用户默认看到的档位上**,而不是
 * canvas map 的第一个键——两者的顺序可以不同(Pika 声明
 * supports.resolutions=[480p,720p,1080p] 但 canvas map 键序为 [720p,1080p,480p]),
 * 取错就会出现「用户选 480p、实际出 720p」(2026-11-11 实测:
 * 提交诊断 `resolution=(未传)` → 尺寸 768×1344)。
 * 高清版变体两者一致(声明首档=720p=canvas 首键)→ 行为不变。
 */
export function readVariantCanvasShortEdge(
  variant: Record<string, unknown> | undefined,
  resolution: string,
  fallbackResolution?: string,
): number | null {
  const canvas = (
    variant as { canvas?: { short_edge_by_resolution?: Record<string, unknown> } } | undefined
  )?.canvas;
  const map = canvas?.short_edge_by_resolution;
  if (!map || typeof map !== 'object') return null;
  const keys = Object.keys(map);
  if (keys.length === 0) return null;
  const key =
    resolution && map[resolution] !== undefined
      ? resolution
      : fallbackResolution && map[fallbackResolution] !== undefined
        ? fallbackResolution
        : keys[0];
  const v = Number(map[key]);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * 高清版画布:逐维取「H3 原生画布」与「标准版画布」两者的大者
 *
 * 规则(2026-11-06 定):
 *   - 短边不低于 H3 原生短边 → 21:9@720p 从 1280×544(短边 544=原生 71%)提到
 *     1792×768(短边 768=原生),这是远景人脸从糊变清晰的关键;
 *   - 同时逐维不小于标准版画布 → 1:1 / 4:3 / 3:4 这类标准版已超过原生的画幅
 *     不会被缩小(高清版只增不减,零回归)。
 *
 * 显式宽高优先(与 resolveSize 同口径):调用方给了 width/height 就照用。
 */
export function resolveHdSize(
  request: UnifiedModelRequest,
  shortEdge: number = H3_NATIVE_SHORT_EDGE,
): { width: number; height: number } {
  const p = (request.parameters || {}) as Record<string, unknown>;
  const w = Number(p.width);
  const h = Number(p.height);
  if (Number.isFinite(w) && Number.isFinite(h) && w >= 64 && h >= 64) {
    return { width: Math.round(w), height: Math.round(h) };
  }
  const std = resolveSize(request);
  const nat = nativeCanvas(resolveAspectRatio(request), shortEdge);
  return {
    width: Math.max(std.width, nat.width),
    height: Math.max(std.height, nat.height),
  };
}

/**
 * 画布等比放大到目标像素面积(1 MP = 1024×1024 像素)
 *
 * 背景(2026-11-11 接入 MiniMax-H3-Image):该模型按 ~4MP 面积调优
 * (官方:低于 4MP 效果差,可用区间 4~20MP),而图片链路的默认画布
 * (ASPECT_SIZE)只有 ~0.5MP(16:9 → 960×544)——直接送进去会出糊图。
 * 故变体可声明 target_megapixels:按业务画幅等比放大到该面积,
 * 边长对齐 32 的倍数(模型要求所有边是 32 的倍数)。
 *
 * 只放大不缩小语义由调用方保证(调用方先按画幅取基础尺寸再放大)。
 */
export function scaleCanvasToMegapixels(
  size: { width: number; height: number },
  megapixels: number,
): { width: number; height: number } {
  if (!Number.isFinite(megapixels) || megapixels <= 0) return size;
  const current = size.width * size.height;
  if (!(current > 0)) return size;
  const targetPx = megapixels * 1024 * 1024;
  const scale = Math.sqrt(targetPx / current);
  const snap = (n: number) => Math.max(32, Math.round((n * scale) / 32) * 32);
  return { width: snap(size.width), height: snap(size.height) };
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
