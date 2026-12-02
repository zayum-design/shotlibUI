/**
 * ComfyUI 视频模型适配器(MiniMax H3 文生视频 / 首尾帧视频 / 参考生视频)
 *
 * 移植自 shotlib 开源实现(src/ai/providers/comfyui/comfyui-video.adapter.ts),
 * CLIENT_SIDE 轮询模式,与 volcengine/aliyun/minimaxi 视频适配器对齐:
 * - submit():上传参考图(如需) → 注入工作流 → POST /prompt → data.taskId = prompt_id
 * - query(prompt_id):GET /history → 映射 TaskStatus,完成的产物转 /view 地址
 * 刷新恢复:上层持久化 {providerId:'comfyui', modelId, taskId:prompt_id} 后直接 poll。
 *
 * MiniMax H3 提示词二次优化(Context-IR)已后端本地化(见 minimaxh3-ir.service.ts):
 * submit() 提交前调用,结果存 minimaxh3_prompt_cache 专用表(一行一片段,提示词修改即失效),
 * 不再向工作流注入 MiniMaxH3ContextIR 自定义节点,优化不占 ComfyUI 队列/GPU。
 * MiniMax Key 从环境变量 MINIMAX_API_KEY 读取,未配置时直接使用原始提示词(正常降级)。
 */
import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import {
  currentMemberId,
  getMemberEnvValue,
  isSaasMode,
} from '@/shared/member-env/member-env.context';
import { BaseAdapter } from '@/shared/ai/domain/adapters/base.adapter';
import { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';
import { UnifiedModelResponse } from '@/shared/ai/domain/types/unified-response.type';
import { AdapterConfig } from '@/shared/ai/domain/types/model-adapter.type';
import {
  HealthStatus,
  ModelCapability,
  PollingMode,
  TaskStatus,
} from '@/shared/ai/domain/types/task-status.enum';
import { ModelException } from '@/shared/ai/domain/exceptions/model.exception';
import { maskSecretsInText } from '@/shared/core/utils/secret-mask.util';
import { ComfyUIErrorParser } from './comfyui-error.parser';
import {
  injectWorkflow,
  randomSeed,
  secondsToH3Length,
  secondsToPikaFlexLength,
  WorkflowInjectParams,
} from './comfyui-workflow';
import {
  collectOutputUrls,
  extractHistoryError,
  Fetcher,
  getPromptHistory,
  hasClassNode,
  isPromptInQueue,
  joinComfyUrl,
  submitPrompt,
  uploadImage,
} from './comfyui-api';
import {
  describeSageBackend,
  isSageAccelVariant,
  probeSageBackend,
  SageBackend,
} from './comfyui-sage';
import {
  findVariant,
  getComfyBaseUrl,
  numberParam,
  readVariantCanvasShortEdge,
  RESOLUTION_UPSCALE_4K,
  resolveGenerationBaseResolution,
  resolveHdSize,
  resolveRtxTargetSize,
  resolveSize,
  resolutionLevel,
  resolveUpscaleTargetWidth,
  resolveVariantWorkflow,
} from './comfyui-shared';
import { MinimaxH3IrService } from './minimaxh3-ir.service';
import {
  audioExtensionFromUrl,
  H3_MAX_REF_AUDIOS,
  normalizeAudioReferenceTags,
} from './h3-audio-refs';

/**
 * 提交链路分阶段超时预算(2026-11-03 双任务修复):
 * 旧实现只有公共层一道 300s 总超时——IR/取料/传图任一阶段抖动都会顶爆总预算,
 * 超时被判失败后 Bull 重试重新提交,而底层链路无法取消、迟到成功变孤儿 ComfyUI 任务。
 * 现在在厂商层把预算按阶段拆开(单阶段超预算快速失败,总预算由公共层 600s 兜底):
 * - IR:云端/本地文本大模型调用,峰值 95s,超 180s 视为挂死(孤儿调用纯文本无副作用);
 * - 取料+上传(参考图/参考视频,串行):OSS 取料单张 60s+上传单张 120s 已有个体超时,
 *   再叠阶段总预算 300s,防串行累积顶爆公共层总预算。
 * 预算耗尽抛瞬态错误 → 公共层按提交失败计次重试,绝不带着半份提交挂在半路。
 */
const STAGE_IR_BUDGET_MS = 180_000;
const STAGE_FETCH_UPLOAD_BUDGET_MS = 300_000;

/**
 * 变体声明的帧数换算模式(model.json 的 length_mode 字段)
 *
 * Pika H3 Flex 的官方帧数公式是「向上取整到 17k+5 网格」,与 H3 标准版的
 * 「就近取整 + 夹训练区间」不同(6 秒:标准版 141 帧 vs Pika 158 帧)。
 * 该模式只影响声明了它的变体,其余变体逐字节不变。
 */
const PIKA_FLEX_LENGTH_MODE = 'pika_flex';

/**
 * H3 参考图槽位分配(2026-11-06,厂商层专用)
 *
 * H3 节点 ref_images 硬上限 9(服务器 /object_info 实测 max:9)。
 * 衍生尾帧(片段承接的命门)与基础图(角色脸/服装/场景/道具)抢同一批槽位,
 * 基础图占满 9 张时尾帧被整张挤掉 → 「首帧严格参考 <Picture N>」引导语从未注入
 * → 衍生片段画面承接完全失效(2026-11-06 日志实证)。
 *
 * 规则:基础图占前 (9 - 衍生帧数) 槽,尾部让位给衍生帧;
 * 被让位基础图的原始序号区间 [keptBase+1, baseTotal] 需从提示词里移除标记,
 * 否则其 <Picture N> 会与衍生帧占用的新序号相撞(角色/场景引用错位)。
 *
 * 抽成纯函数便于回归锁定(见 comfyui-video.derivative-slots.spec.ts)。
 */
export function allocateRefSlots(
  baseCount: number,
  derivCount: number,
  maxSlots = 9,
): { keptBase: number; effectiveDeriv: number } {
  const reserveForDeriv = Math.min(derivCount, maxSlots);
  const baseAllowed = Math.max(0, maxSlots - reserveForDeriv);
  return {
    keptBase: Math.min(baseCount, baseAllowed),
    effectiveDeriv: reserveForDeriv,
  };
}

/**
 * H3 采样加速参数(2026-11-04 耗时核查后新增,2026-11-06 按画质实测反馈调优,厂商层专用)
 *
 * 背景:720p/15s/9 参考图的 H3 参考生视频,ComfyUI 端实测 40.1 分钟,
 * 其中采样占 92%(76.6 s/it),后端提交/轮询/上传链路零损耗——
 * 瓶颈 100% 在 ComfyUI 采样端,只能从注意力实现下手。
 * 下列两个节点都是 ComfyUI core 内置(comfy_extras),**不装插件、不改服务器启动参数、
 * 改模板即可回退**,比装 SageAttention(需装包+改启动脚本+重启)轻得多:
 *
 * 1) BlockSparseAttention(selection="sol-attn"):training-free 稀疏注意力,任意 H3 权重可用。
 *    节点内置 sink_conditioning 档位且明确标注 "MiniMax-H3 only"——
 *    打包的 text/audio/**reference** 行做精确 attend(约 3% 成本),
 *    参考图(角色一致性)不被稀疏化伤到。
 *    ⚠️ API 格式坑:selection 是「带子输入的动态 COMBO」,子输入必须用**点分键**
 *    (`selection.tau`),与 ref_images.ref_image_N 同一套 autogrow 机制。
 *    漏传会在 ComfyUI 校验期报 `required_input_missing: selection.tau`。
 *
 * 2) ModelAttentionBackend(attention="comfy kitchen attention"):ComfyUI 官方 INT8 attention
 *    (comfy-kitchen 0.2.40 随 0.43 附带),与 SageAttention 同类但零安装。
 *    ⚠️ 已知风险:H3 上有「后段帧 morphing / 文字崩坏」的社区报告;
 *    且 int8_convrot 权重 + CK attention 有 ComfyUI issue #15529 的报错面——
 *    本项目权重正是 minimax_h3_ref2va_pruned_int8_convrot,首次 A/B 必须盯这两项。
 *    出现任一异常,把 attentionBackend 改回 'pytorch attention' 重启即完成 P1 回退。
 *
 * ── 2026-11-06 画质调优(用户实测反馈「远景人脸模糊」) ──────────────────────────
 * 症状:加速版出片远景人脸发糊(近景正常)。机理:sol-attn 按 score 分布挑 key blocks
 * 做精确 attention,远景人脸在 latent 里只占极少数 token、score 低 → 最容易被挑掉,
 * 于是「身份」还在(sink_conditioning 保证 reference 行精确 attend),
 * 但「画面里那张脸的细节」被稀疏掉了。三个参数可直接对症:
 *   - sparseEnd 1.0 → 0.8:原来稀疏一直持续到采样结束,**最后的精化步骤(远景人脸
 *     细节正是在最后几步定形)也在稀疏**;封顶 0.8 让末 20% 回到 dense。
 *     (与 11-04 实测的 EasyCache 结论同源:H3 对「跳过末段步数」敏感,需封顶 end_percent)
 *   - sparseTau 1.3 → 1.0:1.0 保留约 16% key blocks 精确计算(1.3 约 10%、2.0 只剩 2.7%)。
 *   - sparseExtraTokens 256 → 512:每 query block 额外精确 attend 的 token 数,
 *     给小区域(远景脸)更足的精确上下文。
 * 三项都是「更保守」方向,代价是提速幅度略降(仍远快于标准版)。
 *
 * 全部支持 env 覆盖(改 .env + 重启后端即可 A/B,不必 rebuild):
 *   COMFYUI_H3_ACCEL_TAU / _START / _END / _EXTRA_TOKENS / _ATTENTION
 * 不设 env 时用下方默认值。
 */
const H3_ACCEL_DEFAULTS = {
  /** sol-attn 稀疏阈值:1.0 保留约 16% key blocks 精确计算,越大越稀疏(2.0 约 2.7%) */
  sparseTau: 1.0,
  /** 稀疏生效的采样进度窗口(窗口之前保持 dense) */
  sparseStart: 0.2,
  /** 稀疏结束点:超过该进度回到 dense(末段精化不稀疏 → 远景人脸细节保住) */
  sparseEnd: 0.8,
  /** 低于该 token 数保持 dense(短片段本来就不受益) */
  sparseMinTokens: 12288,
  /**
   * 每个 query block 额外精确 attend 的 token 数
   *
   * ⚠️ 服务端硬上限 **256**(服务器 object_info 实测 min:0/max:256/step:64;
   * 提交 512 会被 ComfyUI 以 `sparse: extra_tokens` 拒绝——节点ID:字段名 形式)。
   * 取 max 值 256(tooltip 原文 "256 recommended",0=最快但质量降)。
   */
  sparseExtraTokens: 256,
  /** H3 专用:packed text/audio/reference 行精确 attend */
  sinkConditioning: 'exact_kv_and_rows',
  /** ComfyUI 官方 INT8 attention;改 'pytorch attention' 即回退 P1 */
  attentionBackend: 'comfy kitchen attention',
} as const;

/** env 覆盖:数值非法/未设时回落默认值 */
const h3AccelNum = (envKey: string, fallback: number): number => {
  const raw = (process.env[envKey] || '').trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
};

const H3_ACCEL_PARAMS = {
  sparseTau: h3AccelNum('COMFYUI_H3_ACCEL_TAU', H3_ACCEL_DEFAULTS.sparseTau),
  sparseStart: h3AccelNum('COMFYUI_H3_ACCEL_START', H3_ACCEL_DEFAULTS.sparseStart),
  sparseEnd: h3AccelNum('COMFYUI_H3_ACCEL_END', H3_ACCEL_DEFAULTS.sparseEnd),
  sparseMinTokens: h3AccelNum(
    'COMFYUI_H3_ACCEL_MIN_TOKENS',
    H3_ACCEL_DEFAULTS.sparseMinTokens,
  ),
  sparseExtraTokens: h3AccelNum(
    'COMFYUI_H3_ACCEL_EXTRA_TOKENS',
    H3_ACCEL_DEFAULTS.sparseExtraTokens,
  ),
  sinkConditioning: H3_ACCEL_DEFAULTS.sinkConditioning,
  attentionBackend:
    (process.env.COMFYUI_H3_ACCEL_ATTENTION || '').trim() ||
    H3_ACCEL_DEFAULTS.attentionBackend,
};

/**
 * 高清版采样步数 env 覆盖(免 rebuild 做 20/40/50 A/B)
 *
 * COMFYUI_H3_HD_STEPS:未设/非法 → 回落 model.json 变体声明的 steps(40)。
 * 只在高清版分支生效,不影响其它变体。
 */
const h3HdStepsOverride = (): number | null => {
  const raw = (process.env.COMFYUI_H3_HD_STEPS || '').trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
};

/** Promise race 预算:超时拒绝,原始 promise 的迟到 settle 由调用方兜底消费 */
function raceWithBudget<T>(
  promise: Promise<T>,
  budgetMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(label));
      // race 已拒绝,迟到的原始拒绝需被消费,防 unhandledRejection
      promise.catch(() => {});
    }, budgetMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

@Injectable()
export class ComfyUIVideoAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'comfyui-video',
    modelName: 'ComfyUI 视频(MiniMax H3)',
    modelType: 'video',
    capabilities: [ModelCapability.VIDEO_GENERATION, ModelCapability.ASYNC_TASK],
    isAsync: true,
    pollingMode: PollingMode.CLIENT_SIDE,
    enabled: true,
  };

  /**
   * @param minimaxH3Ir MinimaxH3IrService(可选):H3 Context-IR 本地化处理。
   * 由 adapter-init 手工实例化时传入;未传入(单测/降级)时跳过本地优化,直接用原始提示词。
   */
  constructor(private readonly minimaxH3Ir?: MinimaxH3IrService) {
    super();
  }

  protected createErrorParser(): ComfyUIErrorParser {
    return new ComfyUIErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    const configPath = path.resolve(__dirname, 'model.json');
    if (fs.existsSync(configPath)) {
      const modelConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      this.config.variants =
        modelConfig.variants?.filter(
          (v: any) => v.enabled !== false && v.type === 'video',
        ) || [];
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl =
        firstVariant?.apiDocUrl || modelConfig.apiDocUrl || this.config.apiDocUrl;
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    // SaaS 模式感知:定时检查无会员上下文读 env 口径;请求/任务内读会员自备地址
    if (!getMemberEnvValue('COMFYUI_BASE_URL').trim()) return HealthStatus.UNHEALTHY;
    try {
      const resp = await this.fetcher()(
        joinComfyUrl(getComfyBaseUrl(), '/system_stats'),
        {
          method: 'GET',
          timeout: 5000,
        },
      );
      if (resp.ok) {
        // 顺带探测 sage attention 后端(只读 /object_info,不占 ComfyUI 队列),
        // 让「当前跑在哪个 attention 后端」在健康检查日志里可见。
        // 探针未部署/异常一律降级为 unknown,不影响健康判定。
        try {
          const sage = await probeSageBackend(this.fetcher(), getComfyBaseUrl());
          this.logger.log(`[sage加速] 健康检查: ${describeSageBackend(sage)}`);
        } catch {
          /* 探测失败不影响健康判定 */
        }
      }
      return resp.ok ? HealthStatus.HEALTHY : HealthStatus.UNHEALTHY;
    } catch {
      return HealthStatus.UNHEALTHY;
    }
  }

  /** 同步处理不适用(视频为异步任务,走 submit()/query()) */
  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    throw new ModelException(
      'ComfyUI 视频适配器请使用 submit()/query() 调用',
      'USE_SUBMIT_QUERY',
      400,
      false,
      { modelId: request.modelId },
    );
  }

  transformRequest(request: UnifiedModelRequest): unknown {
    // 与 submit() 同一画布事实源(高清版走原生画布,4k 超分档走 1080p 生成基线,其余走标准阶梯)
    // 用 findVariant(带自愈):model.json 新增变体后进程未重启时也能取到,
    // 否则变体缺失 → 不做档位回退 → 画布退化成 ASPECT_SIZE 兜底尺寸。
    const variant = findVariant(
      this.config.variants,
      request.modelId,
      'video',
    );
    const { width, height } = this.resolveVariantCanvas(
      variant,
      request,
    );
    const durationSec = numberParam(request, 'duration', 5);
    return {
      prompt: request.input.text,
      width,
      height,
      length: this.resolveVariantLength(variant, durationSec),
      duration: durationSec,
    };
  }

  transformResponse(): UnifiedModelResponse {
    throw new ModelException(
      'ComfyUI 视频适配器请使用 submit()/query() 调用',
      'USE_SUBMIT_QUERY',
      400,
      false,
    );
  }

  /**
   * 变体画布解析(单一事实源)
   *
   * 收三件事:
   * 1) 档位回退——变体 `supports.resolutions` 约束:请求档位在允许列表内则原样采用,
   *    不在列表内(如前端遗留的 1080p)才回退到列表中最接近的档位;
   * 2) 高清版画布——变体声明 `canvas.short_edge_by_resolution` 时走 H3 原生短边
   *    (逐维不小于标准版画布,见 resolveHdSize),未声明的变体一律走标准阶梯;
   * 3) 超分档生成基线——4k 档是「先按 1080p 档出低清、再由 RelayVSR 2x 放大到
   *    3840×2176」的交付档,画布按**生成基线档**取(超分前的尺寸)。
   *
   * submit() 与 transformRequest() 共用本方法:同一变体在两处必须算出同一画布,
   * 否则同一请求在提交与预览两侧尺寸不一致(transformRequest 目前无调用方,
   * 但它是 IModelAdapter 的公开方法,留着分叉实现等于埋雷)。
   */
  private resolveVariantCanvas(
    variant: Record<string, any> | undefined,
    request: UnifiedModelRequest,
  ): {
    width: number;
    height: number;
    hdShortEdge: number | null;
    effectiveResolution: string;
  } {
    const allowedResolutions = variant?.supports?.resolutions;
    let sizeRequest = request;
    if (Array.isArray(allowedResolutions) && allowedResolutions.length > 0) {
      const allowed = allowedResolutions.map(String);
      const p = (request.parameters || {}) as Record<string, unknown>;
      const requested = typeof p.resolution === 'string' ? p.resolution : '';
      if (requested && !allowed.includes(requested)) {
        // 回退到不高于请求档位的最大值;都比请求高则取最低档
        // 档位层级用 resolutionLevel(4k 记 2160),不能用 parseInt:
        // parseInt('4k')=NaN→0,会让 4k 档被排到 480p 之下,回退选错档
        const levelOf = (r: string) => resolutionLevel(r);
        const fallback =
          [...allowed].sort((a, b) => levelOf(a) - levelOf(b)).filter(
            (r) => levelOf(r) <= levelOf(requested),
          ).pop() || allowed[0];
        this.logger.log(
          `变体 ${variant?.id} 不支持分辨率 ${requested},回退到 ${fallback}`,
        );
        sizeRequest = { ...request, parameters: { ...p, resolution: fallback } };
      }
    }
    const effectiveResolution =
      String((sizeRequest.parameters || {}).resolution || '') || '';
    // 请求没带分辨率 → 画布落在**变体 supports.resolutions 声明的第一档**(用户默认看到的档位),
    // 而不是 canvas map 的第一个键——两者键序可以不同(Pika:声明首档 480p,map 首键 720p),
    // 取错就是「用户选 480p、实际出 720p」(2026-11-11 实测:resolution=(未传) → 768×1344)。
    const declaredResolutions = Array.isArray(allowedResolutions)
      ? (allowedResolutions as unknown[]).map(String)
      : [];
    const fallbackResolution = declaredResolutions[0];
    // 4k 超分档:画布按生成基线档(1080p)取——超分之前的低清尺寸。
    // 交付档位仍是 4k(用于选工作流/命名/前端展示),两者刻意分开。
    const baseResolution = resolveGenerationBaseResolution(effectiveResolution);
    const canvasRequest: UnifiedModelRequest =
      baseResolution === effectiveResolution
        ? sizeRequest
        : {
            ...sizeRequest,
            parameters: {
              ...(sizeRequest.parameters || {}),
              resolution: baseResolution,
            },
          };
    const hdShortEdge = readVariantCanvasShortEdge(
      variant,
      baseResolution,
      fallbackResolution,
    );
    const { width, height } =
      hdShortEdge !== null
        ? resolveHdSize(canvasRequest, hdShortEdge)
        : resolveSize(canvasRequest);
    return { width, height, hdShortEdge, effectiveResolution };
  }

  /**
   * 变体帧数换算(单一事实源)
   *
   * H3 家族帧网格同为 17k+5,但**取整方向不同**,不能混用:
   *   - 标准版(secondsToH3Length):就近取整 + 夹在 [124, 362](训练区间)
   *   - Pika H3 Flex(secondsToPikaFlexLength):向上取整(官方公式),不做下限夹取
   * 变体在 model.json 里用 length_mode 声明用哪套;未声明 → 走标准版
   * (既有 11 个变体逐字节不变,非目标路径零影响)。
   */
  private resolveVariantLength(
    variant: Record<string, any> | undefined,
    durationSec: number,
  ): number {
    const mode = (variant as Record<string, unknown> | undefined)?.length_mode;
    return mode === PIKA_FLEX_LENGTH_MODE
      ? secondsToPikaFlexLength(durationSec)
      : secondsToH3Length(durationSec);
  }

  /** 注入工作流并提交,返回 prompt_id 作为 taskId */
  async submit(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startedAt = Date.now();
    const logger = new Logger('ComfyUIVideoAdapter');
    const baseUrl = getComfyBaseUrl();
    const fetcher = this.fetcher();
    // 先取变体元数据(不含工作流模板)算出生效档位:交付档位决定用哪份工作流
    // (同一变体可按 workflow_by_resolution 声明「普通档走直出工作流 /
    //  4k 档走「生成 + RelayVSR 超分」串联工作流」)。
    // 档位必须**先**算出来(它依赖 supports.resolutions 的档位回退),故分两步。
    const variantMeta = findVariant(this.config.variants, request.modelId, 'video');
    const metaCanvas = this.resolveVariantCanvas(variantMeta, request);
    const { variant, template } = resolveVariantWorkflow(
      this.config.variants,
      request.modelId,
      // ⚠️ type 必须一起传:findVariant 的 model.json 自愈(新增变体后未重启后端也能用)
      // **依赖 type 才会重读 model.json**。漏掉 type → 自愈失效 → 新变体
      // 报「未配置工作流模板(workflow=未设置)」400(2026-11-23 复审发现)
      { type: 'video', resolution: metaCanvas.effectiveResolution },
    );
    let prompt = (request.input.text || '').trim();
    if (!prompt) {
      throw new ModelException('缺少提示词', 'NO_PROMPT', 400, false);
    }
    // 参考视频(衍生片段接续/附件视频):H3 节点约定用 <Video N> 标签引用参考视频
    // (N 按 ref_videos 连接顺序编号),前端统一产出 [视频N] 写法,提交前转换对齐;
    // 参考图同理用 <Picture N>(N 与 ref_images 连接顺序对应),未显式引用时参考媒体
    // 仍注入采样条件,转换仅为让文本端描述与媒体对应
    const referenceVideoUrls = (request.input.referenceVideoUrls || []).filter(
      (u) => !!u,
    );
    const referenceAudioUrls = (request.input.referenceAudioUrls || []).filter(
      (u) => !!u,
    );
    if (template['r2v']) {
      prompt = prompt
        .replace(/\[视频(\d+)\]/g, '<Video $1>')
        // [图N] 与 [图片N] 都是生产形态(道具引用多为后者;2026-10-30 实测黑石赌场片段
        // [图片2] 未转换导致道具图锚点全丢),两种都转
        .replace(/\[图片?(\d+)\]/g, '<Picture $1>');
      // H3 官方 ref_audios 用 <Audio N> 寻址(N 按连接顺序,1 起);前端统一产出
      // [音频N](角色音色/分镜音频附件),不转换则音频挂上了但模型无法点名 → 参考无效。
      // 只在真的挂了音频时转换:无音频却把标记转成 <Audio N> 会造出悬空引用
      // (未走 IR 时没人清理它),属于非目标路径回归。取料失败的删标/重编号在注入后处理。
      if (referenceAudioUrls.length > 0) {
        prompt = normalizeAudioReferenceTags(prompt);
      }
    } else if (referenceVideoUrls.length > 0) {
      prompt = prompt.replace(/\[视频(\d+)\]/g, '<Video $1>');
    }
    // 画布解析(档位回退 + 高清版原生画布 + 超分档生成基线):统一走 resolveVariantCanvas,
    // 与 transformRequest() 同一事实源,避免同一变体两处算出不同尺寸。
    // 复用上面已算好的结果(variant 与 variantMeta 同一对象时),避免重复计算与重复日志。
    const supports = variant.supports as Record<string, any> | undefined;
    const { width, height, hdShortEdge, effectiveResolution } =
      variant === variantMeta
        ? metaCanvas
        : this.resolveVariantCanvas(variant, request);
    const durationSec = numberParam(request, 'duration', 5);
    {
      const p = (request.parameters || {}) as Record<string, unknown>;
      const isUpscale4k = effectiveResolution === RESOLUTION_UPSCALE_4K;
      logger.log(
        `[提交诊断] ComfyUI submit 入口 variant=${request.modelId} ratio=${p.ratio || '(未传,将按 16:9)'} resolution=${p.resolution || '(未传)'} 生效档=${effectiveResolution || '(默认)'} 尺寸=${width}x${height} 画布=${hdShortEdge !== null ? `原生(短边${hdShortEdge})` : '标准阶梯'} 短边=${Math.min(width, height)} refImages=${(request.input.referenceImageUrls || []).length} refVideos=${referenceVideoUrls.length} refAudios=${referenceAudioUrls.length} promptLen=${prompt.length}` +
          (isUpscale4k
            ? ` | 4K超分档:生成基线=${resolveGenerationBaseResolution(effectiveResolution)}(${width}x${height}) → RelayVSR x2 + Lanczos归一到 ${resolveUpscaleTargetWidth(width, height)} 宽交付`
            : ''),
      );
    }

    // sage 加速版变体:探测服务器当前 attention 后端并打标。
    //
    // 重要:sage 是 ComfyUI 的**进程级**开关(--use-sage-attention),H3 的注意力
    // 在整块 DiT 内部 → 平台侧**无法按请求切换**。本变体的工作流与标准版
    // 逐字节相同,加速完全来自服务器进程是否带 --use-sage-attention。
    // 故此处只做**日志标注**,不改变任何生成行为:未启用时出片与标准版一致
    // (不报错、不降级、不静默承诺加速)。
    let sageBackend: SageBackend = 'unknown';
    if (isSageAccelVariant(variant)) {
      const sage = await probeSageBackend(fetcher, baseUrl);
      sageBackend = sage.backend;
      logger.log(
        `[sage加速] variant=${request.modelId} ${describeSageBackend(sage)} | 详情: ${sage.detail}`,
      );
    }

    // MiniMax H3 提示词优化:后端本地化完成(minimaxh3-ir.service)——提交前查
    // minimaxh3_prompt_cache 专用表(一行一片段),命中直接复用,未命中按 IR_BACKEND
    // (env MINIMAXH3_IR_BACKEND)路由:official=调 MiniMax 云端 Context-IR 并入表;
    // skill=本地文本大模型按官方开源 h3-prompt-writing skill 改写并入表;
    // 提示词修改(ir_processed=false 或快照不一致)自动重新优化。不再向工作流注入
    // MiniMaxH3ContextIR 自定义节点,优化不占 ComfyUI 队列/GPU。失败为硬失败,不回退原文。
    // 2026-10-21 起 IR 写死强制(ComfyUI H3 必经 IR):不再读 MINIMAXH3_IR_ENABLED env 开关,
    // 启用判定收敛到 service.isH3IrModel(official: MINIMAX_API_KEY;skill: MINIMAXH3_IR_SKILL_MODEL)。
    if (supports?.context_ir) {
      const irReady = this.minimaxH3Ir
        ? this.minimaxH3Ir.isH3IrModel(request.modelId)
        : false;
      const irDecision = `[IR判定] model=${request.modelId} 策略=写死强制(IR不再读env开关) service=${this.minimaxH3Ir ? '已接入' : '未接入'} 启用条件=${irReady ? '满足' : '不满足(official需MINIMAX_API_KEY,skill需MINIMAXH3_IR_SKILL_MODEL为已注册text模型)'} → ${irReady ? '本地IR处理' : '跳过优化用原始提示词'}`;
      // note():后端日志 + 镜像缓冲(前端 console 实时可见)双写
      if (this.minimaxH3Ir) this.minimaxH3Ir.note(irDecision);
      else logger.log(irDecision);
      if (this.minimaxH3Ir && irReady) {
        const p = (request.parameters || {}) as Record<string, unknown>;
        const episodeId =
          typeof p.episodeId === 'string' && p.episodeId ? p.episodeId : undefined;
        if (!episodeId) {
          this.minimaxH3Ir.note('[IR判定] parameters.episodeId 缺失,本次优化结果不会写入专用表');
        }
        const irStartedAt = Date.now();
        // 阶段超时预算:IR 调用挂死时快速失败(瞬态),不等它吃光公共层 600s 总预算;
        // 孤儿 IR 调用纯文本推理、不占 GPU,迟到的完成只会写缓存,无副作用
        prompt = await raceWithBudget(
          this.minimaxH3Ir.resolveForSubmit({
            episodeId,
            modelId: request.modelId,
            videoPrompt: prompt,
            duration: durationSec,
            ratio:
              (typeof p.ratio === 'string' && p.ratio) ||
              (typeof p.aspectRatio === 'string' && p.aspectRatio) ||
              undefined,
            firstFrameUrl: request.input.firstFrameUrl,
            lastFrameUrl: request.input.lastFrameUrl,
            referenceImageUrls: request.input.referenceImageUrls,
            referenceAudioUrls,
            imageUrl: request.input.imageUrl,
          }),
          STAGE_IR_BUDGET_MS,
          `IR 优化阶段超时(>${STAGE_IR_BUDGET_MS / 1000}s,按瞬态失败重试)`,
        );
        this.minimaxH3Ir.note(
          `[IR接入] 优化完成 用时=${Date.now() - irStartedAt}ms 优化后promptLen=${prompt.length} 预览=${prompt.replace(/\s+/g, ' ').slice(0, 100)}`,
        );
      } else if (this.minimaxH3Ir && isSaasMode() && currentMemberId() !== null) {
        // SaaS 严格自备(2026-11-26):会员 IR 配置缺失(未选后端/缺凭证/缺地址)时
        // 硬报错引导填写,不再静默跳过 IR 用原始提示词——静默降级会让会员误以为
        // 生成了优化视频。管理员部署侧缺配置(无会员上下文)仍走原有静默跳过(零回归)。
        const hint = this.minimaxH3Ir.getMissingConfigHint();
        if (hint) {
          throw new ModelException(hint, 'MEMBER_IR_NOT_CONFIGURED', 400, false);
        }
      }
    }

    // 衍生尾帧后置拼接(fixes-20261024-1, H3 Context-IR 新契约):IR 只见过片段基础态
    // (尾帧经 derivativeFirstFrames 字段传输,不进 IR 输入,IR 缓存签名稳定、预热有效),
    // 此处把运行时尾帧追加为参考数组最后一张并在 IR 优化后的提示词中注入
    // 「首帧严格参考 <Picture N>」引导语;<Picture N> 编号=追加后数组位置,
    // 下方取料/槽位注入/失效重编号逻辑对全数组统一生效。字段缺省(旧前端/其他厂商)=整块跳过。
    const derivFramesRaw = (
      request.input.derivativeFirstFrames || []
    ).filter((f) => f?.imageUrl);
    // 衍生帧 picNum → 追加后数组 origIdx 映射,取料失败时按原编号精确移除其引导语
    const derivFrameOrigIdxByPicNum = new Map<number, number>();
    if (template['r2v'] && derivFramesRaw.length > 0) {
      const baseUrls = (request.input.referenceImageUrls || []).filter((u) => !!u);
      // 9 槽统一名单(H3 节点 ref_images 硬上限=9,object_info 实测 max:9):
      // 基础图优先,放不下的衍生帧跳过(旧契约是尾帧置顶挤掉基础图,新契约更合理);
      // effective 同时驱动引导语注入与数组追加,保证「注几张就传几张」无半截状态。
      //
      // 2026-11-06 修正(首帧参考失效根因):基础图占满 9 槽时,衍生尾帧被整张挤掉
      // (日志实证「1 张超 9 槽上限跳过(base=9)」→ frames=0),于是
      // 「首帧严格参考 <Picture N>」引导语从未注入 → 衍生片段的画面承接完全失效。
      // 尾帧是「片段承接」的命门(后一片段首帧要接上一片尾帧),优先级高于第 9 张基础图;
      // 故基础图超限时**从尾部让位**给衍生帧(尾部是最不重要的场景图/附件图),
      // 让出的基础图对应的 <Picture N> 标记同步移除,避免悬空引用(见下方重编号逻辑)。
      const MAX_REF_SLOTS = 9;
      const { keptBase, effectiveDeriv } = allocateRefSlots(
        baseUrls.length,
        derivFramesRaw.length,
        MAX_REF_SLOTS,
      );
      const keptBaseUrls = baseUrls.slice(0, keptBase);
      if (keptBaseUrls.length < baseUrls.length) {
        logger.warn(
          `[ComfyUI] 衍生尾帧后置拼接: 基础图 ${baseUrls.length} 张超 ${MAX_REF_SLOTS} 槽上限,` +
            `尾部让位 ${baseUrls.length - keptBaseUrls.length} 张给衍生尾帧(承接优先)`,
        );
        // IR 产物里的 <Picture N> 是按「让位前」的原始基础图序号写的;
        // 被让位的那几张已不在最终参考数组里,若不清理,它的 <Picture N> 会
        // 与衍生帧占用的新序号相撞(两者都指向同一号 → 角色/场景引用错位)。
        // 故按原始序号移除这些标记(尾部连续几张,不影响保留图的前缀编号)。
        for (let n = keptBaseUrls.length + 1; n <= baseUrls.length; n++) {
          prompt = prompt.replace(new RegExp(`<Picture ${n}>`, 'g'), '');
        }
      }
      const effective = derivFramesRaw.slice(0, effectiveDeriv);
      if (effective.length < derivFramesRaw.length) {
        logger.warn(
          `[ComfyUI] 衍生尾帧后置拼接: ${derivFramesRaw.length - effective.length} 张超 ${MAX_REF_SLOTS} 槽上限跳过`,
        );
      }
      const missedGuidances: string[] = [];
      effective.forEach((f, i) => {
        const picNum = keptBaseUrls.length + i + 1;
        derivFrameOrigIdxByPicNum.set(picNum, keptBaseUrls.length + i);
        const guidance = `首帧严格参考 <Picture ${picNum}>，`;
        const shotNo = f.shotIndex + 1;
        const zhAnchor = new RegExp(`【分镜${shotNo}\\s*\\|`, 'i');
        // direct IR 产物用英文 [Shot N] 结构(2026-10-31 实测:中文锚点永远 miss,
        // 前缀回注把引导语堆到 subject_definitions 之前,模型不与 Shot 关联,首帧失效)。
        // 英文锚点命中时注入到该分镜描述内部,保持首帧引导与镜头的绑定关系。
        const shotAnchor = new RegExp(`\\[Shot ${shotNo}\\]`, 'i');
        if (zhAnchor.test(prompt)) {
          prompt = prompt.replace(zhAnchor, `${guidance}【分镜${shotNo} |`);
          logger.log(
            `[ComfyUI] 衍生尾帧后置拼接 shot=${f.shotIndex} → <Picture ${picNum}> 中文锚点命中`,
          );
        } else if (shotAnchor.test(prompt)) {
          prompt = prompt.replace(shotAnchor, `[Shot ${shotNo}] ${guidance}`);
          logger.log(
            `[ComfyUI] 衍生尾帧后置拼接 shot=${f.shotIndex} → <Picture ${picNum}> [Shot]锚点命中(注入分镜内)`,
          );
        } else {
          // 两种锚点都不在(异常产物)——累积后单次前缀回注兜底
          missedGuidances.push(guidance);
          logger.log(
            `[ComfyUI] 衍生尾帧后置拼接 shot=${f.shotIndex} → <Picture ${picNum}> 锚点miss,待前缀回注`,
          );
        }
      });
      if (missedGuidances.length > 0) {
        prompt = missedGuidances.join('') + prompt;
      }
      request.input.referenceImageUrls = [
        ...keptBaseUrls,
        ...effective.map((f) => f.imageUrl),
      ];
      logger.log(
        `[ComfyUI] 衍生尾帧后置拼接完成 frames=${effective.length} base=${keptBaseUrls.length}/${baseUrls.length} 总参考图=${request.input.referenceImageUrls.length}`,
      );
    }

    // 参考生视频(r2v):先取料参考图(单张失败不拖垮整单,见下方重编号),
    // 节点注入在 workflow 生成之后执行
    const needRefImages = !!template['r2v'];
    const fetchedRefImages: { name: string; origIdx: number }[] = [];
    // 取料+上传阶段预算起点(含下方参考视频循环,同一阶段口径):
    // 单张个体超时(取料 60s/上传 120s)之外再叠阶段总预算,防串行累积顶爆
    // 公共层 600s 总预算后被误判重试(2026-11-03 双任务修复)
    const fetchUploadStartedAt = Date.now();
    const assertFetchUploadBudget = (stepLabel: string) => {
      const elapsed = Date.now() - fetchUploadStartedAt;
      if (elapsed > STAGE_FETCH_UPLOAD_BUDGET_MS) {
        throw new Error(
          `取料上传阶段超时(${stepLabel},已累计 ${Math.round(elapsed / 1000)}s>${STAGE_FETCH_UPLOAD_BUDGET_MS / 1000}s,按瞬态失败重试)`,
        );
      }
    };
    if (needRefImages) {
      const refUrls = (request.input.referenceImageUrls || []).filter((u) => !!u);
      const stamp = Date.now();
      // 单张参考图地址失效(历史资产指向已下线的 ComfyUI 隧道/OSS 地址)不应拖垮整个提交:
      // 失败的跳过并同步移除提示词里对应的 <Picture N> 标记,成功的按原顺序重编号,
      // 保证 <Picture N> 与 ref_image_N 槽位一一对应;最多取满 9 个槽位为止
      for (let i = 0; i < refUrls.length && fetchedRefImages.length < 9; i++) {
        assertFetchUploadBudget(`参考图 ${i + 1}/${refUrls.length}`);
        try {
          const blob = await fetchImageBlob(refUrls[i]);
          const name = await uploadImage(
            fetcher,
            baseUrl,
            blob,
            `shotlib_ref_${stamp}_${i}.png`,
          );
          fetchedRefImages.push({ name, origIdx: i });
        } catch (e) {
          logger.warn(
            `[ComfyUI] 参考图 ${i + 1}/${refUrls.length} 取料失败,跳过本张: ${(e as Error).message}`,
          );
        }
      }
      if (fetchedRefImages.length < refUrls.length) {
        // 衍生帧取料失败:先按追加后原编号移除其「首帧严格参考 <Picture N>」引导语(防悬空引用),
        // 再走既有 <Picture N> 统一重编号(基础引用与剩余衍生引用一并降位)
        const failedOrigIdx = new Set(
          refUrls.map((_, i) => i).filter((i) => !fetchedRefImages.some((f) => f.origIdx === i)),
        );
        for (const [picNum, origIdx] of derivFrameOrigIdxByPicNum) {
          if (failedOrigIdx.has(origIdx)) {
            prompt = prompt.replace(
              new RegExp(`首帧严格参考\\s*<Picture ${picNum}>\\s*[,，]?`),
              '',
            );
            logger.warn(
              `[ComfyUI] 衍生尾帧取料失败,已移除 <Picture ${picNum}> 引导语(原数组位${origIdx + 1})`,
            );
          }
        }
        const okMap = new Map(
          fetchedRefImages.map((f, newIdx) => [f.origIdx, newIdx]),
        );
        prompt = prompt.replace(/<Picture (\d+)>/g, (_m, nStr) => {
          const hit = okMap.get(parseInt(nStr, 10) - 1);
          return hit === undefined ? '' : `<Picture ${hit + 1}>`;
        });
      }
    }

    // 极速测试变体(如 h3-r2v-turbo-fast):变体配置可显式声明固定采样步数(steps:1),
    // 覆盖请求参数与默认值,配合 240p 超低分辨率实现秒级出片,仅用于流程联调
    // 采样步数:变体显式声明优先(极速测试 1 步 / 高清版 40 步);
    // 高清版额外支持 env 覆盖 COMFYUI_H3_HD_STEPS(免 rebuild 做 20/40/50 A/B),
    // 覆盖优先级高于 model.json 声明值;非法/未设 → 回落声明值。
    //
    // env 覆盖只在**模板真的消费 __STEPS__ 占位符**时生效:固定步数模板
    // (h3-r2v-optimized / h3-r2v-turbo / Pika Flex 的 ManualSigmas)步数写死在图里,
    // 注入的 steps 无处可去(不影响结果),此时若仍按 env 取值只会在日志里误导排障。
    const templateUsesSteps = Object.values(template).some((n) =>
      Object.values(n?.inputs || {}).some((v) => v === '__STEPS__'),
    );
    const declaredSteps = Number((variant as Record<string, unknown>).steps);
    const hdEnvSteps =
      hdShortEdge !== null && templateUsesSteps ? h3HdStepsOverride() : null;
    const variantSteps = hdEnvSteps ?? declaredSteps;
    // 超分路线判定(按模板里有没有超分节点,与既有 template['r2v'] 判定同款做法):
    //   - 社区包 RelayVSR 路线:relayvsr_upscale(VIDEO 直连,自己落盘)
    //   - RTX VSR 路线(4k 保真版):rtx_vsr(IMAGE 批,需拆帧→超分→重新封装)
    // 两条路线的 4K 交付参数不同(归一宽度 vs 绝对宽高),故按路线分别注入。
    const isRtxRoute = !!template['rtx_vsr'];
    const rtxTarget = resolveRtxTargetSize(width, height);

    const params: WorkflowInjectParams = {
      prompt,
      width,
      height,
      // 业务传的是秒,模板要帧;帧网格 17k+5,取整方向按变体声明(length_mode)
      length: this.resolveVariantLength(variant, durationSec),
      seed: numberParam(request, 'seed', randomSeed()),
      steps:
        Number.isFinite(variantSteps) && variantSteps > 0
          ? variantSteps
          : numberParam(request, 'steps', 20),
      // 4K 超分档:RelayVSR 归一到 4K 交付宽度(横 3840 / 竖 2176)。
      // 用归一而非靠 x2 倍率:倍率法只在 16:9/9:16 恰好落在 4K 宽,
      // 4:3 会得 2912 宽、1:1 得 2176 宽 —— 名为 4k 档却不是 4K 宽度。
      upscaleWidth:
        effectiveResolution === RESOLUTION_UPSCALE_4K && !isRtxRoute
          ? resolveUpscaleTargetWidth(width, height)
          : undefined,
      // RTX VSR 路线(4k 保真版):该节点用「绝对尺寸」子模式直接给 4K 宽高,
      // 精确命中交付尺寸(其 INT 参数 step=8,故宽高已由 resolveRtxTargetSize 对齐)。
      rtxWidth: isRtxRoute && effectiveResolution === RESOLUTION_UPSCALE_4K ? rtxTarget.width : undefined,
      rtxHeight: isRtxRoute && effectiveResolution === RESOLUTION_UPSCALE_4K ? rtxTarget.height : undefined,
    };
    if (hdShortEdge !== null) {
      logger.log(
        `[ComfyUI] 原生画布已启用 variant=${request.modelId} resolution=${effectiveResolution} ` +
          `短边=${hdShortEdge} 尺寸=${width}x${height} ` +
          (templateUsesSteps
            ? `步数=${params.steps}` +
              `${hdEnvSteps !== null ? '(env COMFYUI_H3_HD_STEPS 覆盖)' : '(model.json 声明)'}`
            : '步数=模板固定(不消费 __STEPS__)'),
      );
    }

    // 首尾帧:上传两张参考图并注入 LoadImage
    const needFirst = !!template['load_first'];
    if (needFirst) {
      const firstUrl = request.input.firstFrameUrl || request.input.imageUrl;
      const lastUrl = request.input.lastFrameUrl;
      if (!firstUrl || !lastUrl) {
        throw new ModelException(
          '首尾帧视频需要同时提供 firstFrameUrl 与 lastFrameUrl',
          'NO_FIRST_LAST_FRAME',
          400,
          false,
        );
      }
      const stamp = Date.now();
      assertFetchUploadBudget('首尾帧');
      const [firstName, lastName] = await Promise.all([
        uploadImage(fetcher, baseUrl, await fetchImageBlob(firstUrl), `shotlib_first_${stamp}.png`),
        uploadImage(fetcher, baseUrl, await fetchImageBlob(lastUrl), `shotlib_last_${stamp}.png`),
      ]);
      params.images = { IMAGE_FIRST: firstName, IMAGE_LAST: lastName };
    }

    const workflow = injectWorkflow(template, params);

    // 4K 超分档的 chunk_len 可按变体调整(显存不足时的主要退路):
    // 变体声明 upscale_chunk_len → 覆盖工作流里的默认值(默认 30)。
    // 必须保持 **15 的倍数**(模型参考帧间隔 RELAY_KEYFRAME_INTERVAL=15),
    // 非倍数会产生时间接缝。降到 15 可让分块显存减半。
    const declaredChunkLen = Number(
      (variant as Record<string, unknown>).upscale_chunk_len,
    );
    if (
      Number.isFinite(declaredChunkLen) &&
      declaredChunkLen > 0 &&
      workflow['relayvsr_upscale']
    ) {
      const upNode = workflow['relayvsr_upscale'] as {
        inputs: Record<string, unknown>;
      };
      upNode.inputs['chunk_len'] = declaredChunkLen;
      logger.log(
        `[ComfyUI] 4K 超分 chunk_len 由变体声明覆盖为 ${declaredChunkLen}(显存不足可降到 15)`,
      );
    }

    // RTX VSR 路线:服务器必须装有官方包 ComfyUI_Nvidia_VFX_Nodes。
    // 缺失时给可操作的提示(而不是让 ComfyUI 报 missing_node_type)。
    if (isRtxRoute) {
      const hasRtx = await hasClassNode(fetcher, baseUrl, 'RTXVideoSuperResolution');
      if (!hasRtx) {
        throw new ModelException(
          'ComfyUI 服务器缺少 RTXVideoSuperResolution 节点(4K 保真版需要官方包 ' +
            'Comfy-Org/ComfyUI_Nvidia_VFX_Nodes,依赖 nvidia-vfx),请改用「优化高清版」' +
            '(社区包 RelayVSR 路线)或联系运维安装',
          'COMFYUI_MISSING_NODE',
          400,
          false,
        );
      }
    }

    // H3 采样加速节点参数覆盖:仅 accel 变体模板含 sparse/backend 两节点;
    // 标准版模板不含 → 本分支零改动,非目标路径零影响。
    if (workflow['sparse'] || workflow['backend']) {
      // 服务器版本兜底:这两个节点是 ComfyUI 0.43 才内置的,老版本直接提交会得到
      // 难懂的 missing_node_type,这里提前探测并给出可操作的提示
      const hasSparse = await hasClassNode(fetcher, baseUrl, 'BlockSparseAttention');
      const hasBackend = await hasClassNode(fetcher, baseUrl, 'ModelAttentionBackend');
      if (!hasSparse || !hasBackend) {
        throw new ModelException(
          `当前 ComfyUI 服务器缺少加速节点(BlockSparseAttention=${hasSparse ? '有' : '无'}, ` +
            `ModelAttentionBackend=${hasBackend ? '有' : '无'}),加速版需 ComfyUI ≥ 0.43,请改用标准版 minimax-h3-r2v`,
          'COMFYUI_NO_ACCEL_NODE',
          400,
          false,
        );
      }
      const sparse = workflow['sparse'];
      if (sparse) {
        // selection 是带子输入的动态 COMBO,子输入必须用点分键(selection.tau),
        // 与 ref_images.ref_image_N 同一套 autogrow 机制
        sparse.inputs['selection'] = 'sol-attn';
        sparse.inputs['selection.tau'] = H3_ACCEL_PARAMS.sparseTau;
        sparse.inputs['start_percent'] = H3_ACCEL_PARAMS.sparseStart;
        sparse.inputs['end_percent'] = H3_ACCEL_PARAMS.sparseEnd;
        sparse.inputs['min_tokens'] = H3_ACCEL_PARAMS.sparseMinTokens;
        sparse.inputs['extra_tokens'] = H3_ACCEL_PARAMS.sparseExtraTokens;
        sparse.inputs['sink_conditioning'] = H3_ACCEL_PARAMS.sinkConditioning;
      }
      const backend = workflow['backend'];
      if (backend) {
        backend.inputs['attention'] = H3_ACCEL_PARAMS.attentionBackend;
      }
      logger.log(
        `[ComfyUI] H3 加速节点已启用 variant=${request.modelId} ` +
          `sparse=sol-attn(tau=${H3_ACCEL_PARAMS.sparseTau}, window=${H3_ACCEL_PARAMS.sparseStart}~${H3_ACCEL_PARAMS.sparseEnd}, ` +
          `minTokens=${H3_ACCEL_PARAMS.sparseMinTokens}, extraTokens=${H3_ACCEL_PARAMS.sparseExtraTokens}, ` +
          `sink=${H3_ACCEL_PARAMS.sinkConditioning}) attention=${H3_ACCEL_PARAMS.attentionBackend}`,
      );
    }

    // 参考生视频(r2v):把取料成功的参考图注入 ref_images autogrow 槽位。
    // COMFY_AUTOGROW_V3 在 API 格式中必须用点分键(每个槽位一个 key):
    //   ref_images.ref_image_0 = [load_ref_1, 0]
    //   而非数组 ref_images = [[load_ref_1, 0]](数组会被当字面值,连线丢失)。
    // MiniMaxH3ReferenceToVideo 最多 9 张 ref_image;未提供参考图时退化为文生视频。
    // 取料阶段在上方 params 构建前已完成(失败的参考图已连同 <Picture N> 标记一起移除)
    if (needRefImages && fetchedRefImages.length > 0) {
      const r2vNode = workflow['r2v'] as
        | { inputs: Record<string, unknown> }
        | undefined;
      if (r2vNode) {
        for (let i = 0; i < fetchedRefImages.length; i++) {
          const nodeId = `load_ref_${i + 1}`;
          workflow[nodeId] = {
            class_type: 'LoadImage',
            inputs: { image: fetchedRefImages[i].name },
          };
          // 点分键:ref_images.ref_image_0/ref_image_1/... 对应 <Picture 1>/<Picture 2>/...
          r2vNode.inputs[`ref_images.ref_image_${i}`] = [nodeId, 0];
        }
      }

      // 参考视频(衍生片段接续时即上一片段视频):上传后注入 ref_videos autogrow 槽位。
      // ref_video 槽位是 io.Image 帧输入("Reference video frames at 24 fps, 2-15s"),
      // 而核心 LoadVideo 输出 VIDEO——API 格式链路校验拒绝 VIDEO→IMAGE 直连
      // (实测 return_type_mismatch),必须经核心 GetVideoComponents 拆帧(VIDEO→images)。
      // 视频文件走与图片相同的 /upload/image 端点(前端视频上传同此端点),扩展名保持
      // .mp4 以通过 LoadVideo 的 video 类型过滤。最多 3 个,点分键 ref_videos.ref_video_N
      // 按连接顺序对应提示词 <Video N+1>(上方已把 [视频N] 转为 <Video N>)。
      if (r2vNode && referenceVideoUrls.length > 0) {
        if (!(await hasClassNode(fetcher, baseUrl, 'GetVideoComponents'))) {
          throw new ModelException(
            'ComfyUI 服务器缺少核心节点 GetVideoComponents（参考视频拆帧依赖，需 ComfyUI ≥ 0.3x）',
            'COMFYUI_MISSING_NODE',
            400,
            false,
          );
        }
        // 占位错串排查:打印实际注入的参考视频 URL——衍生片段若被注入非上一片段的视频,
        // 对比本行与「上一片段写回的视频URL」即可定位错串发生在前端选料还是后端注入
        logger.log(
          `[ComfyUI] r2v 参考视频注入 promptLen=${prompt.length} refVideos=${referenceVideoUrls
            .map((u, i) => `[${i}]${maskSecretsInText(u)}`)
            .join(' | ')}`,
        );
        const stamp = Date.now();
        for (let i = 0; i < Math.min(referenceVideoUrls.length, 3); i++) {
          assertFetchUploadBudget(`参考视频 ${i + 1}/${referenceVideoUrls.length}`);
          const name = await uploadImage(
            fetcher,
            baseUrl,
            await fetchVideoBlob(referenceVideoUrls[i]),
            `shotlib_refvideo_${stamp}_${i}.mp4`,
          );
          const loadId = `load_refvideo_${i + 1}`;
          workflow[loadId] = { class_type: 'LoadVideo', inputs: { file: name } };
          const compId = `refvideo_components_${i + 1}`;
          workflow[compId] = {
            class_type: 'GetVideoComponents',
            inputs: { video: [loadId, 0] },
          };
          // GetVideoComponents 输出 [images, audio, fps, ...]：
          // 槽 0 拆帧接 ref_videos，槽 1 音频轨接 ref_video_audios——
          // 衍生片段的参考视频带声音/口型参照，只接帧会丢音频延续性
          r2vNode.inputs[`ref_videos.ref_video_${i}`] = [compId, 0];
          r2vNode.inputs[`ref_video_audios.ref_video_audio_${i}`] = [compId, 1];
        }
      }
    }

    // 独立参考音频(ref_audios):官方 MiniMaxH3ReferenceToVideo 有 ref_audio_0..2
    // 三个独立 AUDIO 槽(与 ref_video_audios「参考视频自带音轨」不同),用于音色/音乐/
    // 音效参考。API 格式同样用点分键 ref_audios.ref_audio_N,LoadAudio 核心节点输出 AUDIO。
    // 与参考图不同:这里不要求「至少一张参考图挂载成功」,音频独立注入;
    // 单条取料失败不拖垮整单,失败的 <Audio N> 从提示词删除,存活项按新槽位重编号。
    if (needRefImages && referenceAudioUrls.length > 0) {
      const r2vNode = workflow['r2v'] as
        | { inputs: Record<string, unknown> }
        | undefined;
      if (r2vNode) {
        if (!(await hasClassNode(fetcher, baseUrl, 'LoadAudio'))) {
          throw new ModelException(
            'ComfyUI 服务器缺少核心节点 LoadAudio(参考音频注入依赖,需 ComfyUI ≥ 0.31)',
            'COMFYUI_MISSING_NODE',
            400,
            false,
          );
        }
        const audioNode = r2vNode;
        const stamp = Date.now();
        const selected = referenceAudioUrls.slice(0, H3_MAX_REF_AUDIOS);
        const keptIndices: number[] = [];
        if (selected.length < referenceAudioUrls.length) {
          logger.warn(
            `[ComfyUI] 参考音频 ${referenceAudioUrls.length} 条超过 H3 上限 ${H3_MAX_REF_AUDIOS},尾部 ${referenceAudioUrls.length - selected.length} 条跳过`,
          );
        }
        for (let i = 0; i < selected.length; i++) {
          assertFetchUploadBudget(`参考音频 ${i + 1}/${selected.length}`);
          try {
            const blob = await fetchAudioBlob(selected[i]);
            const name = await uploadImage(
              fetcher,
              baseUrl,
              blob,
              `shotlib_refaudio_${stamp}_${i}${audioExtensionFromUrl(selected[i])}`,
            );
            // 槽位按「取料成功的顺序」密集分配:失败项留下的空洞会让 <Audio N>
            // 与实际连接顺序错位(H3 按连接顺序编号,不按数组下标编号)。
            const slot = keptIndices.length;
            const loadId = `load_refaudio_${slot + 1}`;
            workflow[loadId] = {
              class_type: 'LoadAudio',
              inputs: { audio: name },
            };
            audioNode.inputs[`ref_audios.ref_audio_${slot}`] = [loadId, 0];
            keptIndices.push(i);
          } catch (e) {
            logger.warn(
              `[ComfyUI] 参考音频 ${i + 1}/${selected.length} 取料失败,跳过本条: ${(e as Error).message}`,
            );
          }
        }
        // 始终重编号并回写(即使全部成功):①IR 未启用时原始 [音频N] 已转成标签,
        // 超出 3 条的尾部引用会被这里剔除;②injectWorkflow 已跑过,提示词已写进节点
        // inputs,不回写就会留下指向不存在槽位的悬空 <Audio N>。
        prompt = normalizeAudioReferenceTags(prompt, keptIndices);
        audioNode.inputs.prompt = prompt;
        if (keptIndices.length !== selected.length) {
          logger.warn(
            `[ComfyUI] 参考音频取料失败 ${selected.length - keptIndices.length} 条,已删除对应 <Audio N> 并重编号`,
          );
        }
        logger.log(
          `[ComfyUI] H3 独立参考音频注入完成 kept=${keptIndices.length}/${referenceAudioUrls.length} ` +
            `refAudios=${maskSecretsInText(keptIndices.map((i) => selected[i]).join(' | ') || '(无)')}`,
        );
      }
    }

    const { prompt_id, number } = await submitPrompt(fetcher, baseUrl, workflow);
    logger.log(`[提交诊断] ComfyUI submit 成功 prompt_id=${prompt_id} queueNumber=${number}`);

    return this.buildSuccessResponse(
      {
        taskId: prompt_id,
        status: TaskStatus.RUNNING,
        // 队列序号供上层展示"排队中 #N"
        extra: {
          queueNumber: number,
          length: params.length,
          // sage 变体:随任务回传当前 attention 后端(非 sage 变体为 unknown),
          // 便于排障时确认「这条到底跑在哪个后端上」
          sageBackend,
        },
      },
      { modelId: request.modelId, processingTime: Date.now() - startedAt },
    );
  }

  /** 查询任务(history 无记录 = 仍在队列,返回 PENDING) */
  async query(taskId: string, modelId?: string): Promise<UnifiedModelResponse> {
    const startedAt = Date.now();
    const logger = new Logger('ComfyUIVideoAdapter');
    const baseUrl = getComfyBaseUrl();
    const fetcher = this.fetcher();

    // history 查询遇到 ComfyUI 网关瞬态错误(502/503/连接重置等)时,任务实际仍在
    // ComfyUI 侧执行,按排队中返回让轮询方继续等待,而不是把整次查询判为失败
    let entry: Awaited<ReturnType<typeof getPromptHistory>>;
    try {
      entry = await getPromptHistory(fetcher, baseUrl, taskId);
    } catch (error: any) {
      logger.warn(
        `[ComfyUI] 查询历史失败(按执行中处理,任务可能仍在进行): ${error?.message}`,
      );
      return this.buildSuccessResponse(
        {
          taskId,
          status: TaskStatus.PENDING,
          extra: { transientError: error?.message },
        },
        { modelId: modelId || this.config.modelId, processingTime: Date.now() - startedAt },
      );
    }

    // 队列中:history 还没有记录
    if (!entry) {
      // history 无记录有两种可能:仍在队列(刚提交) / 已被取消或删除。
      // 仅在确认队列中也不存在时判为已取消,避免上层无限轮询一个已不存在的任务。
      // 队列查询失败(网关瞬态错误)时按仍在队列处理,优先保任务存活
      let inQueue = true;
      try {
        inQueue = await isPromptInQueue(fetcher, baseUrl, taskId);
      } catch (error: any) {
        logger.warn(
          `[ComfyUI] 查询队列失败(按仍在队列处理): ${error?.message}`,
        );
      }
      if (!inQueue) {
        return {
          success: false,
          data: { taskId, status: TaskStatus.FAILED, extra: { error: '任务已在 ComfyUI 侧被取消或删除' } },
          metadata: {
            modelId: modelId || this.config.modelId,
            processingTime: Date.now() - startedAt,
            timestamp: new Date().toISOString(),
          },
          error: {
            code: 'COMFYUI_TASK_CANCELLED',
            message: '[ComfyUI] 任务已取消或丢失',
            retryable: false,
          },
        };
      }
      return this.buildSuccessResponse(
        { taskId, status: TaskStatus.PENDING },
        { modelId: modelId || this.config.modelId, processingTime: Date.now() - startedAt },
      );
    }

    // 执行失败 / 被中断(status_str=error,含 execution_interrupted 等)
    if (entry.status?.status_str === 'error') {
      const message = extractHistoryError(entry);
      const oom = /out of memory/i.test(message);
      // 4K 档 OOM 的针对性指引:显存不够时,三条退路按代价从低到高:
      //   ①改用「4K保真(RTX VSR)」变体(不加载 RelayVSR 权重、无分块缓冲)
      //   ②等队列空后 POST /free 卸载缓存模型再重试
      //   ③降该变体的 upscale_chunk_len(30→15,分块显存减半;须保持 15 的倍数)
      let oomHint = oom ? '(建议:降低分辨率或时长后重试)' : '';
      if (oom) {
        const oomVariant = findVariant(
          this.config.variants,
          modelId || '',
          'video',
        );
        const supports4k = Array.isArray(oomVariant?.supports?.resolutions)
          ? (oomVariant!.supports!.resolutions as unknown[]).map(String)
          : [];
        if (supports4k.includes(RESOLUTION_UPSCALE_4K)) {
          oomHint =
            '(4K 档显存不足:①改用「优化高清版 4K保真(RTX VSR)」变体,显存占用更低;' +
            '②等队列空后 POST /free 卸载缓存模型再重试;' +
            '③降该变体的 upscale_chunk_len 30→15)';
        }
      }
      return {
        success: false,
        // errorDetail: ComfyUI history 的完整执行事件流 JSON，供前端「查看详情」弹窗
        // 全量展示——error 只放短状态摘要（fixes-20261021-06）
        data: {
          taskId,
          status: TaskStatus.FAILED,
          extra: {
            error: message,
            errorDetail: JSON.stringify(entry.status?.messages ?? entry.status, null, 2),
          },
        },
        metadata: {
          modelId: modelId || this.config.modelId,
          processingTime: Date.now() - startedAt,
          timestamp: new Date().toISOString(),
        },
        error: {
          code: oom ? 'COMFYUI_OOM' : 'COMFYUI_EXEC_ERROR',
          message: `[ComfyUI] 任务执行失败: ${message}${oomHint}`,
          // retryable 必须 false:error 是任务的「终态」而非「查询瞬态失败」——
          // PollingManager 对 retryable=true 的语义是「查询失败但不终止,继续轮询」,
          // 会把已被中断/失败的任务无限续轮询到 30 分钟超时,期间 Bull job 一直
          // active 占并发槽,同片段新提交被防重 429 死锁(build 版真实 ComfyUI
          // 实测:中断后 history 残留 error 记录,每 10s 一拍空转;test-vendor
          // 因 DELETE history 会清干净走 CANCELLED 路径,故 dev 不复现。
          // 「是否重新提交」的重试决策属于 Bull/上层,不属于轮询层。2026-10-20)
          retryable: false,
        },
      };
    }

    // 完成
    if (entry.status?.completed) {
      // 只收集 output 类产物:衍生任务 LoadVideo 会把输入参考视频(type=input)记进
      // outputs,不过滤会被转存成「第二个视频」回流前端,占位出现 2 个视频(实测根因)
      const urls = collectOutputUrls(baseUrl, entry, ['output']);
      // 排查日志:打印本任务收集到的产物文件名,确认参考视频不再混入
      logger.log(
        `[ComfyUI] 任务完成产物收集 taskId=${taskId} files=${urls
          .map((u) => new URL(u).searchParams.get('filename') || u)
          .join(' | ') || '(无)'}`,
      );
      return this.buildSuccessResponse(
        {
          taskId,
          status: TaskStatus.COMPLETED,
          urls,
          extra: { outputs: entry.outputs },
        },
        { modelId: modelId || this.config.modelId, processingTime: Date.now() - startedAt },
      );
    }

    // 其余按运行中处理
    return this.buildSuccessResponse(
      { taskId, status: TaskStatus.RUNNING },
      { modelId: modelId || this.config.modelId, processingTime: Date.now() - startedAt },
    );
  }

  /** fetchWithTimeout 的 fetcher 形态(注入 comfyui-api) */
  private fetcher(): Fetcher {
    return (url, options) =>
      this.fetchWithTimeout(url, { ...options }) as Promise<Response>;
  }

  /**
   * 取消任务(前端「停止生成」/批量队列停止):
   * 1. POST /interrupt 带 {"prompt_id": taskId} —— **精准中断指定任务**。
   *    ComfyUI 0.45.2 支持按 prompt_id 中断;**不带就是全局中断**,会把队列里
   *    其它正在跑的任务一起打断(服务器放行了多个来源网段,存在并发客户端)。
   *    精准中断不被接受时(老版本)才回退全局中断,保持旧行为不引入新退化。
   * 2. POST /history 带 {"delete":[taskId]} 删除任务记录 —— 查询侧据此判定
   *    「已取消或删除」,并释放串行队列槽位。
   *
   * ⚠️ 2026-11-23 实测修正:原先第 2 步用的是 `DELETE /history/{taskId}`,
   *    而 ComfyUI 0.45.2 **没有这个端点**(实测 HTTP 405 Method Not Allowed)
   *    → 删除这一步从未真正生效,历史记录一直残留(取消后仍能查到记录,
   *    走的是「执行失败(interrupted)」分支而非「已取消」分支)。
   *    正确做法是 `POST /history` + {"delete":[id]}(实测 HTTP 200)。
   *    依据:comfyui-test/20261123-ComfyUI-API-使用说明.md 第 2 节端点表。
   *
   * 任何一步失败都不抛出(取消是尽力而为,远端任务可能已经跑完)。
   */
  async cancel(taskId: string): Promise<boolean> {
    const baseUrl = getComfyBaseUrl();
    const fetcher = this.fetcher();
    // ① 精准中断
    let preciseInterruptOk = false;
    try {
      const resp = await fetcher(joinComfyUrl(baseUrl, '/interrupt'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt_id: taskId }),
        timeout: 10000,
      });
      preciseInterruptOk = resp.ok;
      if (!resp.ok) {
        this.logger.warn(
          `[ComfyUI] /interrupt(prompt_id=${taskId}) 返回 HTTP ${resp.status},回退全局中断`,
        );
      }
    } catch (error: any) {
      this.logger.warn(
        `[ComfyUI] /interrupt(prompt_id) 失败(${error?.message}),回退全局中断`,
      );
    }
    if (!preciseInterruptOk) {
      try {
        await fetcher(joinComfyUrl(baseUrl, '/interrupt'), {
          method: 'POST',
          timeout: 10000,
        });
      } catch (error: any) {
        this.logger.warn(`[ComfyUI] 全局 /interrupt 失败(忽略): ${error?.message}`);
      }
    }
    // ② 删除任务记录(POST /history;DELETE /history/{id} 在 0.45.2 上是 405)
    try {
      const resp = await fetcher(joinComfyUrl(baseUrl, '/history'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ delete: [taskId] }),
        timeout: 10000,
      });
      if (!resp.ok) {
        this.logger.warn(`[ComfyUI] 删除 history ${taskId} 返回 HTTP ${resp.status}`);
      }
    } catch (error: any) {
      this.logger.warn(`[ComfyUI] 删除 history ${taskId} 失败: ${error?.message}`);
    }
    return true;
  }
}

/** 远程 URL → Blob(参考图上传前的取料步骤;后端直连 OSS 公网地址) */
async function fetchImageBlob(url: string): Promise<Blob> {
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(60000) });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return new Blob([await resp.arrayBuffer()]);
  } catch (e) {
    // 排查日志:打出完整 URL——参考图取料失败几乎都是 URL 不可达
    // (OSS 域名网络抖动 / mock 重启产物丢失 / 内网地址后端无法解析)
    console.error(`[ComfyUI] 获取参考图失败 url=${maskSecretsInText(url)}: ${(e as Error).message}`);
    throw new Error(`获取参考图失败: ${(e as Error).message}`);
  }
}

/** 远程视频 URL → Blob(参考视频上传前的取料步骤;分段视频体积较大,放宽超时) */
async function fetchVideoBlob(url: string): Promise<Blob> {
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(300000) });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return new Blob([await resp.arrayBuffer()]);
  } catch (e) {
    // 排查日志:打出完整 URL——衍生片段的参考视频取料失败几乎都是 URL 已死
    // (mock 重启产物丢失 / OSS 对象被清 / 代理降级回原 URL)
    console.error(`[ComfyUI] 获取参考视频失败 url=${maskSecretsInText(url)}: ${(e as Error).message}`);
    throw new Error(`获取参考视频失败: ${(e as Error).message}`);
  }
}

/**
 * 远程音频 URL → Blob(独立参考音频上传前的取料步骤)。
 * TTS 预览/用户上传音频通常远小于视频,但公网/签名地址抖动仍可能拖住,给 120s。
 */
async function fetchAudioBlob(url: string): Promise<Blob> {
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(120000) });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return new Blob([await resp.arrayBuffer()]);
  } catch (e) {
    console.error(`[ComfyUI] 获取参考音频失败 url=${maskSecretsInText(url)}: ${(e as Error).message}`);
    throw new Error(`获取参考音频失败: ${(e as Error).message}`);
  }
}
