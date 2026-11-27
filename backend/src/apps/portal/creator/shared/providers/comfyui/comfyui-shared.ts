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
import {
  currentMemberId,
  getMemberEnvValue,
  isSaasMode,
} from '@/shared/member-env/member-env.context';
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
 *
 * SaaS 模式感知:有会员上下文时返回该会员自备的地址(严格自备,未填报错引导);
 * 无上下文(定时健康检查/非 SaaS)回退 process.env。
 *
 * 支持两种形态:
 *   1. 纯基址,如 http://127.0.0.1:8188
 *   2. 携带鉴权 query 的基址,如 http://host:51500?api_key=xxx
 *      (算家云等托管网关要求 api_key;拼接请求路径由 comfyui-api.joinComfyUrl
 *      统一处理,保证路径插在 query 之前)
 */
export function getComfyBaseUrl(): string {
  const raw = getMemberEnvValue('COMFYUI_BASE_URL').trim();
  if (!raw) {
    const memberScoped = isSaasMode() && currentMemberId() !== null;
    throw new ModelException(
      memberScoped
        ? '尚未配置 ComfyUI 服务器地址,请在右上角「设定」中填写(COMFYUI_BASE_URL)'
        : '请先在 backend/.env 中配置 ComfyUI 服务器地址(COMFYUI_BASE_URL)',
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

/**
 * 4K 交付档(RelayVSR 视频超分)
 *
 * 档位语义统一为「**最终交付分辨率**」,不是「生成画布分辨率」:
 *   - 480p/720p/1080p 档 = 生成画布即交付尺寸(直出)
 *   - 4k 档 = 生成画布按 **1080p 档**取(H3 训练长边上限 1920),
 *     再由 RelayVSR 2x 放大到 3840×2176(UHD 4K 宽度)。
 *
 * 为什么不让模型直接生成 4K:H3 训练分辨率上限长边 1920,超出会外推出训练分布
 * (实测远景人脸糊);RelayVSR 是像素域超分模型,实测锐度约为普通放大的 3.7~4.2 倍、
 * 高频能量恢复到原片 70~89%、音频逐比特保留,是 4K 交付的正解。
 */
export const RESOLUTION_UPSCALE_4K = '4k';

/**
 * 图片链路的 4K 交付长边（4K DCI 宽 4096）
 *
 * 与视频链路的 3840（UHD 宽）不同：图片是静帧、显存压力远小于视频流，
 * 按 4096 长边交付（1:1 → 4096×4096）。
 */
export const IMAGE_4K_TARGET_LONG_SIDE = 4096;

/**
 * 图片 4K 交付的像素量上限
 *
 * 基准是 16:9 的 4096×2304（9.44MP）。上限取 2 倍基准（18.9MP），
 * 这样**所有常规画幅都能拿到长边 4096**：
 *   16:9 → 4096×2304（9.4MP）/ 4:3 → 4096×3072（12.6MP）/
 *   3:4 → 3072×4096 / 1:1 → 4096×4096（16.8MP）
 * 上限只用于兜住「超宽/超高」等极端画幅（它们的像素量会随长边线性暴涨），
 * 超出的画幅等比缩小。
 *
 * 为什么能放宽到 2 倍（视频链路只给 1.25 倍）：视频是**多帧流式**超分，
 * 显存随帧数与面积同时上涨；图片是单帧，面积是唯一变量。
 */
export const IMAGE_4K_MAX_PIXELS = 4096 * 2304 * 2;

/**
 * 图片 4K 交付的目标尺寸（超分后用 Lanczos 归一到这里）
 *
 * 与视频链路的 resolveUpscaleTargetWidth 同思路：**归一而不是靠倍率**——
 * 倍率法（宽×2）只在生成画布恰好是目标的一半时才落到 4K，归一法对所有画幅都成立。
 *
 * @param width  生成画布宽（超分**前**）
 * @param height 生成画布高
 */
export function resolveImageUpscaleTarget(
  width: number,
  height: number,
): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) {
    return { width: IMAGE_4K_TARGET_LONG_SIDE, height: IMAGE_4K_TARGET_LONG_SIDE };
  }
  // ⚠️ snap 只做 32 对齐，**不含缩放**：缩放由调用处显式乘一次。
  //   （早期版本把 scale 写进 snap，二次缩放时又乘了一遍 ⇒ 竖屏算出 7936px 的巨图）
  const snap32 = (n: number) => Math.max(32, Math.round(n / 32) * 32);
  const long = Math.max(width, height);
  const scale = IMAGE_4K_TARGET_LONG_SIDE / long;
  let targetW = snap32(width * scale);
  let targetH = snap32(height * scale);
  if (targetW * targetH > IMAGE_4K_MAX_PIXELS) {
    const k = Math.sqrt(IMAGE_4K_MAX_PIXELS / (targetW * targetH));
    targetW = snap32(targetW * k);
    targetH = snap32(targetH * k);
  }
  return { width: targetW, height: targetH };
}

/**
 * 按目标长边放大画幅基准表（4K 档的「超分前生成画布」用）
 *
 * ASPECT_SIZE 表是 540p 基准（960×544 等），超分前画布要更大才有意义：
 * 960×544 经 x2 超分只有 1920×1088，再归一到 4096 等于普通放大（没有细节增益）。
 * 故 4K 档把基准表按比例放大到目标长边（如 2048），x2 后正好落到 4K。
 */
export function scaleAspectToLongSide(
  size: { width: number; height: number },
  longSide: number,
): { width: number; height: number } {
  const long = Math.max(size.width, size.height);
  if (!(long > 0) || !(longSide > 0)) return size;
  // snap 只做 32 对齐，缩放显式乘一次（与 resolveImageUpscaleTarget 同口径）
  const snap32 = (n: number) => Math.max(32, Math.round(n / 32) * 32);
  const scale = longSide / long;
  return { width: snap32(size.width * scale), height: snap32(size.height * scale) };
}

/** 4k 档的生成基线档(超分前的画布档位) */
export const RESOLUTION_UPSCALE_4K_BASE = '1080p';

/**
 * 档位字符串 → 可比较的数值层级
 *
 * '4k' 记 2160(4K 的高度基准),其余按数字前缀取。
 * 为什么要专门处理:'4k'.startsWith 数字解析 → parseInt('4k')=NaN,
 * 档位回退排序里 NaN 会被当 0 → 「4k 档比 480p 还低」→ 回退选错档。
 */
export function resolutionLevel(resolution: string): number {
  if (resolution === RESOLUTION_UPSCALE_4K) return 2160;
  return parseInt(resolution, 10) || 0;
}

/**
 * 生成基线档:超分档回落到其生成基线(4k → 1080p),其余原样
 *
 * 画布计算一律走基线档(超分**前**的尺寸);交付档位由调用方另行保留。
 */
export function resolveGenerationBaseResolution(resolution: string): string {
  return resolution === RESOLUTION_UPSCALE_4K
    ? RESOLUTION_UPSCALE_4K_BASE
    : resolution;
}

/** 4K 交付的目标宽度:横屏 3840(UHD 标准宽)、竖屏 2176(=3840×9/16) */
export const RESOLUTION_4K_TARGET_WIDTH_LANDSCAPE = 3840;
export const RESOLUTION_4K_TARGET_WIDTH_PORTRAIT = 2176;

/**
 * 4K 档的像素量上限
 *
 * 基准是 16:9 的 3840×2176(8.36MP)。**非 16:9 画幅按宽度归一会让像素量暴涨**
 * (1:1 → 3840×3840 = 14.7MP,是基准的 1.76 倍)→ RelayVSR 流式节点的显存
 * 装不下会 OOM(实测 1344×768 就要 20.6GB,耗时随面积涨得很快)。
 * 故设 1.25 倍上限,超出的画幅等比缩小(4:3 → 3740 宽、1:1 → 3232 宽)。
 */
export const RESOLUTION_4K_MAX_PIXELS = 3840 * 2176 * 1.25;

/** 偶数化(向下取偶;h264 要求宽高为偶数) */
const evenDown = (n: number): number => Math.max(2, Math.floor(n / 2) * 2);

/**
 * 4K 交付档的 RelayVSR 目标宽度(upscale_width)
 *
 * 为什么要归一而不是靠倍率:倍率法(宽×2)只在 16:9 / 9:16 恰好落在 4K 宽,
 * 4:3 会得到 2912 宽、1:1 得到 2176 宽 —— 名为 4k 档却不是 4K 宽度。
 * 归一法(Lanczos 归一到指定宽度,高度按原比例取偶数)对所有画幅都成立。
 *
 * @param width 生成画布宽(超分**前**,比例与交付一致)
 * @param height 生成画布高
 */
export function resolveUpscaleTargetWidth(width: number, height: number): number {
  if (!(width > 0) || !(height > 0)) {
    return RESOLUTION_4K_TARGET_WIDTH_LANDSCAPE;
  }
  const targetW =
    width >= height
      ? RESOLUTION_4K_TARGET_WIDTH_LANDSCAPE
      : RESOLUTION_4K_TARGET_WIDTH_PORTRAIT;
  const targetH = evenDown((targetW * height) / width);
  if (targetW * targetH <= RESOLUTION_4K_MAX_PIXELS) return targetW;
  // 像素量超限 → 等比缩小(宽度即返回值,高度由节点按原比例算)
  const k = Math.sqrt(RESOLUTION_4K_MAX_PIXELS / (targetW * targetH));
  return evenDown(targetW * k);
}

/**
 * RTX VSR 节点的尺寸步进(其 INT 参数 width/height 的 step=8)
 *
 * ComfyUI 会校验 INT 是否落在 step 的整数倍上 → 非 8 倍数直接被拒
 * (node_errors: "not a multiple of 8")。
 */
export const RESOLUTION_4K_RTX_STEP = 8;

/** 对齐到 8 的倍数(向上就近,最小 64 —— 节点参数 min=64) */
const snapTo8 = (n: number): number =>
  Math.max(64, Math.round(n / RESOLUTION_4K_RTX_STEP) * RESOLUTION_4K_RTX_STEP);

/**
 * RTX VSR(方案 C)路线的 4K 交付目标尺寸
 *
 * RTX VSR 节点的 resize_type 有两个子模式:
 *   - "scale by multiplier": 倍率 FLOAT(1~4, step 0.01)→ 只能近似命中 4K 宽度
 *   - "target dimensions":   **绝对宽高 INT(64~8192, step 8)** → 精确命中 ✅
 * 本平台用后者:直接给 4K 目标宽高,不受倍率精度限制;代价是宽高必须 8 对齐。
 *
 * 宽度口径与 RelayVSR 路线一致(横 3840 / 竖 2176 + 像素量上限),
 * 高度按原比例算后再 8 对齐。
 */
export function resolveRtxTargetSize(
  width: number,
  height: number,
): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) {
    return {
      width: RESOLUTION_4K_TARGET_WIDTH_LANDSCAPE,
      height: RESOLUTION_4K_TARGET_WIDTH_LANDSCAPE,
    };
  }
  const targetW = snapTo8(resolveUpscaleTargetWidth(width, height));
  const targetH = snapTo8((targetW * height) / width);
  return { width: targetW, height: targetH };
}

/**
 * 变体可按「交付档位」声明不同的工作流模板
 *
 * 例:同一个变体,720p/1080p 档走普通生成工作流,4k 档走「生成 + RelayVSR 超分」
 * 串联工作流。工作流文件保持「一份完整、独立的厂商官方 JSON」,不在运行时拼装。
 */
export function pickVariantWorkflowKey(
  variant: Record<string, any> | undefined,
  resolution?: string,
): string | undefined {
  const byResolution = (variant as Record<string, any> | undefined)
    ?.workflow_by_resolution as Record<string, string> | undefined;
  if (resolution && byResolution && typeof byResolution === 'object') {
    const key = byResolution[resolution];
    if (typeof key === 'string' && key) return key;
  }
  return variant?.workflow as string | undefined;
}

/**
 * 按变体 id 找变体配置(找不到时自愈:重读 model.json)
 *
 * 自愈场景:model.json 刚改过、进程未重启 → 启动时读入的 variants 里没有新变体。
 * 与 resolveVariantWorkflow 共用同一套查找逻辑,保证「先算档位再选模板」
 * 与「按 id 取变体」拿到的是同一个对象。
 */
export function findVariant(
  variants: Array<Record<string, any>> | undefined,
  modelId: string,
  type?: 'image' | 'video' | 'music',
): Record<string, any> | undefined {
  let variant = (variants || []).find((v) => v.id === modelId);
  if (!variant && type) {
    const reloaded = reloadVariantsFromModelJson(type);
    variant = reloaded.find((v) => v.id === modelId);
  }
  return variant;
}

/** 按变体 id 取变体配置与对应工作流模板 */
export function resolveVariantWorkflow(
  variants: Array<Record<string, any>> | undefined,
  modelId: string,
  options?: {
    type?: 'image' | 'video' | 'music';
    /** 交付档位:变体可用 workflow_by_resolution 按档位切换工作流(如 4k 超分工作流) */
    resolution?: string;
  },
): {
  variant: Record<string, any>;
  template: ComfyWorkflowTemplate;
} {
  const variant = findVariant(variants, modelId, options?.type);
  const workflowKey = pickVariantWorkflowKey(variant, options?.resolution);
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
/**
 * 宽高 → 业务语义比例（如 4096x4096 → '1:1'、2048x1152 → '16:9'）
 *
 * 为什么需要（2026-11-23 修「单独生成头像变 16:9」）：
 *   图片链路的档位画布分支会**清空 width/height** 改走画幅基准表（ASPECT_SIZE），
 *   而基准表靠比例键取值；请求若**没带 aspectRatio**（头像链路就是如此），
 *   resolveSize 会回落到默认的 '16:9' ⇒ 明明要 1:1 的头像出成了横图。
 *   ⇒ 清空前先把比例**记住**（从显式宽高反推），比例才不会在档位分支里丢失。
 */
export function deriveAspectRatio(
  width?: number,
  height?: number,
): string | undefined {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return undefined;
  }
  const target = w / h;
  const candidates = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];
  let best = candidates[0];
  let minDiff = Math.abs(target - 16 / 9);
  for (const c of candidates) {
    const [cw, ch] = c.split(':').map(Number);
    const diff = Math.abs(target - cw / ch);
    if (diff < minDiff) {
      minDiff = diff;
      best = c;
    }
  }
  return best;
}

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

/**
 * 随机种子读取：**允许 0**
 *
 * numberParam 的口径是 `v > 0`(时长/尺寸等参数 0 无意义),但 seed 的 0 是**合法种子**
 * (ComfyUI 的 RandomNoise.noise_seed 允许 0)。沿用 numberParam 会把用户显式填的
 * seed=0 静默换成随机种子 → 「换 seed 重试」在 seed=0 时不生效(2026-11-23 复审)。
 */
export function seedParam(
  request: UnifiedModelRequest,
  fallback: number,
): number {
  const v = Number((request.parameters || {})['seed']);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}
