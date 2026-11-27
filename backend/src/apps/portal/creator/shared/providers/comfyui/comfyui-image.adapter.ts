/**
 * ComfyUI 图片模型适配器(Qwen-Image-2.1 文生图 / 图生图编辑)
 *
 * 移植自 shotlib 开源实现(src/ai/providers/comfyui/comfyui-image.adapter.ts)。
 * 与云厂商"同步返回 URL"不同,ComfyUI 一切皆为工作流任务:
 * process() 内部完成 提交 → 轮询 history → 收集 /view 地址 的全流程,
 * 对上层仍表现为同步图片生成(单张 1~2 分钟,轮询上限默认 60 分钟)。
 * 返回的 /view 地址由上层 image-processing 资产代理转存 OSS。
 */
import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { getMemberEnvValue } from '@/shared/member-env/member-env.context';
import { BaseAdapter } from '@/shared/ai/domain/adapters/base.adapter';
import { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';
import { UnifiedModelResponse } from '@/shared/ai/domain/types/unified-response.type';
import { AdapterConfig } from '@/shared/ai/domain/types/model-adapter.type';
import {
  HealthStatus,
  ModelCapability,
  TaskStatus,
} from '@/shared/ai/domain/types/task-status.enum';
import { ModelException } from '@/shared/ai/domain/exceptions/model.exception';
import { ComfyUIErrorParser } from './comfyui-error.parser';
import {
  injectWorkflow,
  randomSeed,
  WorkflowInjectParams,
  ComfyWorkflowTemplate,
} from './comfyui-workflow';
import {
  collectOutputFiles,
  collectOutputUrls,
  Fetcher,
  freeComfyModels,
  getPromptHistory,
  hasClassNode,
  isPromptInQueue,
  joinComfyUrl,
  submitPrompt,
  toOutputRelativePath,
  uploadImage,
  validateWorkflowModelFiles,
} from './comfyui-api';
import {
  deriveAspectRatio,
  findVariant,
  getComfyBaseUrl,
  numberParam,
  resolveImageUpscaleTarget,
  resolveSize,
  resolveVariantWorkflow,
  scaleAspectToLongSide,
  scaleCanvasToMegapixels,
  RESOLUTION_UPSCALE_4K,
} from './comfyui-shared';
import {
  imageResolutionLongSide,
  normalizeImageResolutionTier,
} from '@/shared/processing/image/image-resolution';

/** 轮询:间隔默认 10s(可用环境变量 COMFYUI_IMAGE_POLL_INTERVAL_MS 调整)。
 * 单张图生成 1~2 分钟,3s 一询对托管网关过于频繁(无效请求多、易被限流);
 * 10s 节奏完成检测仅多等几秒,可忽略。上限默认 60 分钟——自建 GPU 有排队/大图场景,
 * 15 分钟实测不够(任务实际完成了但轮询先放弃,产物留在服务器 history);
 * 可用环境变量 COMFYUI_IMAGE_POLL_TIMEOUT_MIN 按机器算力调整 */
const POLL_INTERVAL_MS = (() => {
  const ms = parseInt(process.env.COMFYUI_IMAGE_POLL_INTERVAL_MS || '', 10);
  return Number.isFinite(ms) && ms >= 1000 ? ms : 10000;
})();
const POLL_MAX_ATTEMPTS = (() => {
  const min = parseInt(process.env.COMFYUI_IMAGE_POLL_TIMEOUT_MIN || '', 10);
  return Number.isFinite(min) && min > 0
    ? Math.ceil((min * 60 * 1000) / POLL_INTERVAL_MS)
    : 1200; // 默认 60 分钟
})();
/** 轮询期间容忍的连续网络错误次数(超过才放弃;服务器任务仍在执行,放弃后结果留 history) */
const MAX_CONSECUTIVE_POLL_ERRORS = 5;
/**
 * 图片长边上限:自建 4090 GGUF Q8 跑 2048×2048 一张要 5~8 分钟;
 * Qwen-Image 推荐 1024~1344,画质足够(头像/场景图/视频首帧的展示与下游消耗都 ≤960p),
 * 1344² 像素量约为 2048² 的 43%,耗时约快 2.3 倍
 */
const IMAGE_MAX_SIDE = 1344;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * MiniMax-H3-Image 的参考图寻址约定:提示词里必须用 `<Picture N>` 点名参考图。
 *
 * 官方规则(docs.comfy.org/tutorials/image/minimax/minimax-h3-image):
 *   「The image editing template sends the source image to the model as <Picture 1>.
 *     Additional images are labelled in order, <Picture 2>, <Picture 3> ... and
 *     **the prompt addresses each one by its label**.」
 * 官方 API 模板(workflow_templates/templates/api_minimax_h3_image_image_edit.json)
 *   的提示词原文就是「Replace the vintage yellow taxi in <Picture 1> with ...」。
 *
 * 为什么节点接上了参考图还是等于没接上:
 *   - 节点连线(images.image_0 ← LoadImage)只保证「参考图进了条件节点」;
 *   - 但上游 comfy_extras/nodes_minimax_h3.py::MiniMaxH3ImageConditioning 把提示词
 *     **原样**编码(不像 p-h3-image 那样自动补 "Edit <Picture 1>. " 前缀),
 *     提示词里没有 `<Picture N>` → 模型寻址不到这张图,参考图不生效。
 *   - 本项目又不接官方提示词扩写器(见 updates/2026-11-11-…-MiniMax-H3-Image…md §3.1),
 *     扩写器原本负责把提示词改写成「点名 <Picture N> 的参考感知描述」→ 这一步没人做,
 *     标签必须由厂商层自己补上。
 *
 * 业务层(公共层)给的是中文序号「图1」(referenceNoteStyle=indexed,ComfyUI 厂商级声明),
 * 公共层不能知道 `<Picture N>` 这种厂商约定 → 在厂商层按工作流自识别改写,
 * 公共层(controller/dto/service/前端 API 层)零改动。
 */
const PICTURE_TAG_RE = /<Picture \d+>/;

/** 中文序号 → `<Picture N>`:「图1」「图片2」「图 3」「[图片1]」(与视频链路 [图片N] 同口径) */
const CHINESE_REFERENCE_INDEX_RE =
  /\[图片?(\d+)\]|图片\s*(\d+)|图\s*(\d+)/g;

/**
 * 该工作流是否按 `<Picture N>` 寻址参考图。
 *
 * 判据(厂商层自识别,不依赖业务层):
 *   条件节点是 MiniMaxH3ImageConditioning(ComfyUI 厂商内的模型级差异收敛在本目录)
 *   且该节点上挂了 `images.image_N` 槽位(有槽位 = 该工作流真的收参考图;
 *   H3 文生图工作流用的是同一个条件节点但没有 images.* 槽位 → 不改写)。
 */
export function usesPictureTagAddressing(
  template: ComfyWorkflowTemplate,
): boolean {
  return Object.values(template).some(
    (node) =>
      node?.class_type === 'MiniMaxH3ImageConditioning' &&
      Object.keys(node.inputs || {}).some((k) => /^images\.image_\d+$/.test(k)),
  );
}

/**
 * 把提示词里的中文序号改写成模型认识的 `<Picture N>` 标签。
 *
 * pictureCount:本次实际挂载到工作流的参考图数量(图片链路只上传 1 张 → 槽位 images.image_0)。
 * 序号超出该数量的(如「图2」而只挂了 1 张)保持原文不动——改写成 `<Picture 2>` 会造出
 * 模型根本找不到的悬空标签,比留中文序号更糟。
 */
export function rewriteChineseReferenceTags(
  prompt: string,
  pictureCount = 1,
): string {
  return prompt.replace(
    CHINESE_REFERENCE_INDEX_RE,
    (match: string, bracket?: string, picture?: string, plain?: string) => {
      const n = Number(bracket ?? picture ?? plain);
      if (!Number.isFinite(n) || n < 1 || n > pictureCount) return match;
      return `<Picture ${n}>`;
    },
  );
}

/**
 * 参考图寻址改写(只对按 `<Picture N>` 寻址的工作流生效)。
 *
 * - 提示词里的中文序号「图1」→ `<Picture 1>`:让模型把参考图和提示词里的指代对上;
 * - 提示词完全没提参考图(头像/年龄变体头像链路)→ 补上游默认编辑指令
 *   「Edit <Picture 1>. 」(上游 comfy_extras/nodes_minimax_h3.py 的 PH3_IMAGE_EDIT 同款写法),
 *   否则参考图连被提及都没有,更谈不上生效。
 *
 * 非目标路径(Qwen-Image-Edit 等用自然语言「图1」的工作流)逐字节不变。
 */
export function rewritePictureAddressing(
  prompt: string,
  template: ComfyWorkflowTemplate,
  pictureCount = 1,
): string {
  if (!usesPictureTagAddressing(template)) return prompt;
  const rewritten = rewriteChineseReferenceTags(prompt, pictureCount);
  if (PICTURE_TAG_RE.test(rewritten)) return rewritten;
  return `Edit <Picture 1>. ${rewritten}`;
}

/** 参考图挂载槽位上限（H3 视频链路实测 9 槽，图片链路同族保守取 9） */
export const MAX_IMAGE_REF_SLOTS = 9;

/** Qwen-Image-Edit 多图节点（Plus）可接的参考图张数（image1/image2/image3） */
export const QWEN_PLUS_MAX_SLOTS = 3;

/**
 * 图片工作流的「参考图挂载计划」
 *
 * 参考图挂哪张节点、哪个输入键，取决于工作流里承接参考图的节点类型：
 *   ① MiniMaxH3ImageConditioning（COMFY_AUTOGROW_V3）→ 点分键 `images.image_0..N-1`（0 基）
 *   ② TextEncodeQwenImageEditPlus                      → `image1..image3`
 *   ③ TextEncodeQwenImageEdit（单图节点）              → `image`
 */
export interface ImageRefSlotPlan {
  /** 承接参考图的目标节点 id */
  nodeId: string;
  /** 可挂载张数上限 */
  max: number;
  /** 第 i 张（0-based）挂到目标节点的哪个输入键 */
  slotKey: (index: number) => string;
}

/**
 * 解析图片工作流的参考图挂载计划（厂商层自识别，不依赖业务层）
 *
 * 修复前只挂载第 1 张（`images.image_0`）——首帧/尾帧一次带多张参考图
 * （场景图 + 每个角色的形象照/多视图）时，第 2 张起**全部被丢弃**，
 * 提示词里的「[图片2]」「[图片3]」序号指向不存在的图 ⇒
 * 画面里只有场景参考、没有角色参考（用户实测：首帧只参考了场景，其他角色全丢）。
 */
export function resolveImageRefSlotPlan(
  template: ComfyWorkflowTemplate,
): ImageRefSlotPlan | null {
  // ① MiniMax-H3-Image：images.image_N（autogrow 点分键）
  //    必须**模板里真的有 images.image_N 槽位**才算可挂参考图——
  //    H3 文生图工作流用的是同一个条件节点但没有 images.* 槽位（判据同 usesPictureTagAddressing）。
  const h3 = Object.entries(template).find(
    ([, node]) =>
      node?.class_type === 'MiniMaxH3ImageConditioning' &&
      Object.keys(node.inputs || {}).some((k) => /^images\.image_\d+$/.test(k)),
  );
  if (h3) {
    const [nodeId] = h3;
    return {
      nodeId,
      max: MAX_IMAGE_REF_SLOTS,
      // autogrow 槽位是 **0 基**（`images.image_0` 起）——与视频链路
      // `ref_images.ref_image_0` 同一口径（上游节点的槽位名就是 image_0/image_1…）。
      // 用 1 基（image_1 起）服务端能跑（按顺序收集），但 ComfyUI 界面按**槽位名**渲染：
      // image_0 槽空着、后面的图整体错位一格 ⇒ 界面里「图片节点没连上」。
      // 提示词侧仍是 1 基（<Picture 1> = 第 1 张图），与视频链路一致。
      slotKey: (i) => `images.image_${i}`,
    };
  }
  // ② Qwen-Image-Edit 多图节点：image1..image3
  const plus = Object.entries(template).find(
    ([, node]) => node?.class_type === 'TextEncodeQwenImageEditPlus',
  );
  if (plus) {
    const [nodeId] = plus;
    return {
      nodeId,
      max: QWEN_PLUS_MAX_SLOTS,
      slotKey: (i) => `image${i + 1}`,
    };
  }
  // ③ Qwen-Image-Edit 单图节点：image（服务器无多图节点时的兜底）
  const single = Object.entries(template).find(
    ([, node]) =>
      node?.class_type === 'TextEncodeQwenImageEdit' &&
      node?.inputs?.image !== undefined,
  );
  if (single) {
    const [nodeId] = single;
    return { nodeId, max: 1, slotKey: () => 'image' };
  }
  return null;
}

/** 参考图序号标记（`[图片N]` / `[图N]` / `<Picture N>`） */
const REF_MARKER_RE = /<Picture (\d+)>|\[图片?(\d+)\]/g;

/** 取一段文本里出现的参考图序号 */
function referenceMarkerNumbers(text: string): number[] {
  const nums: number[] = [];
  REF_MARKER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = REF_MARKER_RE.exec(text)) !== null) {
    nums.push(Number(m[1] ?? m[2]));
  }
  return nums;
}

/** 重编号一段文本里的标记；缺图的标记删除（悬空引用比没有更糟） */
function renumberMarkersInText(
  text: string,
  okMap: Map<number, number>,
): string {
  REF_MARKER_RE.lastIndex = 0;
  return text.replace(
    REF_MARKER_RE,
    (full: string, picNum?: string, imgNum?: string) => {
      const n = Number(picNum ?? imgNum);
      const hit = okMap.get(n);
      if (hit === undefined) return '';
      if (picNum !== undefined) return `<Picture ${hit}>`;
      return full.startsWith('[图片') ? `[图片${hit}]` : `[图${hit}]`;
    },
  );
}

/**
 * 参考图序号重编号（取料失败 / 槽位上限导致部分图没挂上时用）
 *
 * 业务层提示词里的参考图序号是「参考图数组位置」（`[图片N]` / `[图N]` / `<Picture N>`）。
 * 某张没挂上时该序号不再对应任何图 ⇒ 标记必须删除（悬空引用比没有更糟），
 * 其后的序号整体前移，保持「序号 ↔ 实际挂载顺序」一一对应。
 *
 * 前置提示词（主体锁定行）额外处理：形如
 *   `- 林薇（女）：28岁；专属面部五官长相全程锁定完美复刻 [图2]，绝对不能改动；穿衣穿搭造型严格遵守 [图1]。`
 * 的行按「分句」处理 —— 引用缺图的**分句整句删掉**（否则会留下
 * 「严格遵守 ，绝对不能改动」这种半截约束，比没有约束更糟）；删完只剩标题则整行丢弃。
 *
 * @param okMap 原始序号(1-based) → 新序号(1-based)；不在表里的序号视为没挂上
 */
export function renumberReferenceMarkers(
  prompt: string,
  okMap: Map<number, number>,
): string {
  const lines = prompt.split('\n');
  const out: string[] = [];
  for (const line of lines) {
    // 前置提示词主体锁定行：`- 名字：分句；分句；…`
    const isSubjectLine = /^\s*[-•]\s*[^：:]*[：:]/.test(line);
    if (!isSubjectLine) {
      out.push(renumberMarkersInText(line, okMap));
      continue;
    }
    // 前置提示词主体锁定行：`- 名字（性别）：年龄；分句；分句…`
    //   抬头（名字/年龄）恒保留；引用缺图的**分句整句删掉**（否则会留下
    //   「严格遵守 ，绝对不能改动」这种半截约束，比没有约束更糟）；
    //   分句全被删光则整行丢弃（只剩抬头没有约束语义）。
    const titleMatch = line.match(/^(\s*[-•]\s*[^：:]*[：:])([\s\S]*)$/);
    if (!titleMatch) {
      out.push(renumberMarkersInText(line, okMap));
      continue;
    }
    const [, title, restText] = titleMatch;
    const segments = line.split('；');
    const clauses = [restText.split('；')[0], ...segments.slice(1)];
    const keptClauses = clauses.filter((seg) =>
      referenceMarkerNumbers(seg).every((n) => okMap.has(n)),
    );
    if (keptClauses.length === clauses.length) {
      out.push(renumberMarkersInText(line, okMap));
      continue;
    }
    if (keptClauses.length === 0) continue;
    out.push(
      renumberMarkersInText(title + keptClauses.join('；'), okMap),
    );
  }
  return out.join('\n');
}

  /**
 * 单图节点 → 多图节点(Plus)升级（仅在服务器具备该节点时）
 *
 * TextEncodeQwenImageEdit 只接一张图（`image`）；TextEncodeQwenImageEditPlus 接三张
 * （`image1`/`image2`/`image3`），输出同为 CONDITIONING ⇒ 可原地替换。
 * 多图节点随 ComfyUI 的 Qwen-Image-Edit 一同发布（comfy_extras/nodes_qwen_image.py），
 * 老服务器没有 → 探测后回退单图节点（行为与升级前一致，不会因缺节点提交失败）。
 *
 * 只升级**承接参考图**的那个节点（inputs 里有 image），负向条件节点不动。
 *
 * @returns 是否升级成功
 */
export async function upgradeSingleRefTemplate(
  template: ComfyWorkflowTemplate,
  fetcher: Fetcher,
  baseUrl: string,
  log: (msg: string) => void = () => {},
): Promise<boolean> {
  const single = Object.entries(template).find(
    ([, node]) =>
      node?.class_type === 'TextEncodeQwenImageEdit' &&
      node?.inputs?.image !== undefined,
  );
  if (!single) return false;
  if (!(await hasClassNode(fetcher, baseUrl, 'TextEncodeQwenImageEditPlus'))) {
    log(
      '[图片参考图] 服务器无 TextEncodeQwenImageEditPlus 节点，回退单图参考（仅第 1 张进工作流）',
    );
    return false;
  }
  const [nodeId, node] = single;
  node.class_type = 'TextEncodeQwenImageEditPlus';
  node.inputs.image1 = node.inputs.image;
  delete node.inputs.image;
  log(
    `[图片参考图] 节点 ${nodeId} 升级为 TextEncodeQwenImageEditPlus（最多 ${QWEN_PLUS_MAX_SLOTS} 张参考图）`,
  );
  return true;
}

/**
 * 把已上传的参考图挂进工作流
 *
 * 第 1 张走模板自带的 LoadImage 节点（占位符 __IMAGE_1__ 已在 injectWorkflow 时替换），
 * 第 2 张起新建 LoadImage 节点挂到目标节点的对应槽位：
 *   H3   → conditioning.inputs['images.image_N'] = [load_ref_N, 0]（autogrow 点分键）
 *   Qwen → encode.inputs['imageN']              = [load_ref_N, 0]
 */
export function mountReferenceImages(
  workflow: ComfyWorkflowTemplate,
  slotPlan: ImageRefSlotPlan,
  fetchedRefs: { name: string }[],
): void {
  if (fetchedRefs.length <= 1) return;
  // 槽位上限自保护：单图节点（老服务器无 Plus）只有 1 个槽位，
  // 越界挂载会把模板自带的 image 连线覆盖掉（第一张图被顶掉）。
  const limit = Math.min(fetchedRefs.length, slotPlan.max);
  if (limit <= 1) return;
  const target = workflow[slotPlan.nodeId];
  if (!target) return;
  for (let i = 1; i < limit; i++) {
    const nodeId = `load_ref_${i + 1}`;
    workflow[nodeId] = {
      class_type: 'LoadImage',
      inputs: { image: fetchedRefs[i].name },
    };
    target.inputs[slotPlan.slotKey(i)] = [nodeId, 0];
  }
}

@Injectable()
export class ComfyUIImageAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'comfyui-image',
    modelName: 'ComfyUI 图片(Qwen-Image-2.1)',
    modelType: 'image',
    capabilities: [ModelCapability.IMAGE_GENERATION, ModelCapability.IMAGE_EDIT],
    isAsync: false,
    enabled: true,
  };

  protected createErrorParser(): ComfyUIErrorParser {
    return new ComfyUIErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    const configPath = path.resolve(__dirname, 'model.json');
    if (fs.existsSync(configPath)) {
      const modelConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      this.config.variants =
        modelConfig.variants?.filter(
          (v: any) => v.enabled !== false && v.type === 'image',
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
      return resp.ok ? HealthStatus.HEALTHY : HealthStatus.UNHEALTHY;
    } catch {
      return HealthStatus.UNHEALTHY;
    }
  }

  /** 请求转换(仅供日志/调试;实际调用走 process()) */
  transformRequest(request: UnifiedModelRequest): unknown {
    // 与 process() 同口径（共用 resolve4kMode）
    const { isUpscale4k } = this.resolve4kMode(request);
    const { variant, template } = resolveVariantWorkflow(
      this.config.variants,
      request.modelId,
      { type: 'image' },
    );
    const { width, height } = this.resolveCanvas(variant, request, {
      isUpscale4k,
    });
    const text = (request.input.text || '').trim();
    const refCount = (request.input.imageUrls || []).filter(Boolean).length;
    return {
      workflow: variant.workflow,
      // 与 process() 同一口径:参考图寻址改写后的提示词才是真正提交的内容
      // (pictureCount = 实际挂载张数,与 process() 的槽位上限一致)
      prompt:
        refCount > 0
          ? rewritePictureAddressing(text, template, refCount)
          : text,
      width,
      height,
    };
  }


/**
   * 变体画布解析(单一事实源)
   *
   * transformRequest() 与 process() 共用:预览/调试看到的尺寸必须与真正提交的
   * 尺寸一致(视频链路踩过「显示 480p、实际出 720p」的坑——显示与提交两套口径)。
   *
   * 两条规则:
   * 1) 长边上限(max_side / 默认 1344):给 Qwen-Image 这类小画布模型提速用;
   * 2) 目标面积(target_megapixels):给 MiniMax-H3-Image 这类**按面积调优**的模型用
   *    (官方 ~4MP 起,低于 4MP 效果差),按业务画幅等比放大到该面积。
   *    声明了目标面积的变体不吃长边上限——两者语义不同,后者由面积单独决定。
   *
   * 3) 4K 档(isUpscale4k):档位 = **最终交付分辨率**,生成画布仍是低清
   *    (H3/Qwen 直接出 4096 会外推出训练分布,远景人脸糊——与视频链路同因同策,
   *    走「低清生成 + 超分」)。此时:
   *      - 忽略业务层下发的 width/height(那是**交付**尺寸,不是生成画布);
   *      - 生成画布取 canvas_by_resolution['4k'] 声明的超分基线;
   *        未声明则回落变体自身的 target_megapixels / max_side。
   */

  /**
   * 构造「按档位画布」用的请求副本：清空显式宽高，但**保留比例**
   *
   * ⚠️ 为什么必须保留比例（2026-11-23 修「单独生成头像变 16:9」）：
   *   档位分支会清空 width/height 改走画幅基准表（ASPECT_SIZE），
   *   而基准表靠比例键取值；请求若没带 aspectRatio（头像链路就是如此），
   *   resolveSize 会回落到默认 '16:9' ⇒ 1:1 的头像出成横图。
   *   ⇒ 清空前先记住比例：优先用请求自带的 aspectRatio，否则从显式宽高反推。
   */
  private buildCanvasRequest(request: UnifiedModelRequest): UnifiedModelRequest {
    const p = (request.parameters || {}) as Record<string, unknown>;
    const keptRatio =
      (typeof p.aspectRatio === 'string' && p.aspectRatio) ||
      deriveAspectRatio(p.width as number | undefined, p.height as number | undefined);
    return {
      ...request,
      parameters: {
        ...p,
        width: undefined,
        height: undefined,
        ...(keptRatio ? { aspectRatio: keptRatio } : {}),
      },
    };
  }

  private resolveCanvas(
    variant: Record<string, any> | undefined,
    request: UnifiedModelRequest,
    opts?: { isUpscale4k?: boolean },
  ): { width: number; height: number } {
    const variantMaxSide = Number(variant?.max_side);
    const maxSide =
      Number.isFinite(variantMaxSide) && variantMaxSide >= 256
        ? Math.floor(variantMaxSide)
        : IMAGE_MAX_SIDE;
    const targetMegapixels = Number(variant?.target_megapixels);
    const hasTargetArea =
      Number.isFinite(targetMegapixels) && targetMegapixels > 0;

    // 非 4K 档（1k/2k）：与 4K 档同理按档位取画布声明（**不超分**，只是交付长边）
    //   - 变体声明 canvas_by_resolution[档位] 时按声明取（H3 的 2k = 4MP 官方调优区）
    //   - 未声明时用档位长边反推画布（等比放大画幅基准表）
    // ⚠️ 2026-11-23 复审修复：旧实现只认 '2k'，且把 resolution 丢给
    //   comfyui-shared 的 resolveSize（parseInt('1k')→1、parseInt('2k')→2 ⇒
    //   RESOLUTION_BASE 无对应项 ⇒ 落回 540p 基准 960×544）⇒ model.json 声明的
    //   1k/2k 档是装饰，同一档位在不同厂商交付尺寸不一致。
    //   现在统一用 imageResolutionLongSide(tier)（公共层，与 aliyun/apiyi 同口径）。
    const tier = normalizeImageResolutionTier(
      (request.parameters as Record<string, unknown> | undefined)?.resolution,
    );
    const tierLongSide = imageResolutionLongSide(tier);
    if (!opts?.isUpscale4k && tier && tier !== '4k' && tierLongSide) {
      const canvasByRes = (
        (variant?.canvas_by_resolution as Record<string, any> | undefined) || {}
      )[tier] as { megapixels?: number; max_side?: number } | undefined;
      const baseRequest = this.buildCanvasRequest(request);
      const mp = Number(canvasByRes?.megapixels);
      const ms = Number(canvasByRes?.max_side);
      if (Number.isFinite(mp) && mp > 0) {
        return scaleCanvasToMegapixels(resolveSize(baseRequest), mp);
      }
      if (Number.isFinite(ms) && ms >= 256) {
        return scaleAspectToLongSide(resolveSize(baseRequest), Math.floor(ms));
      }
      // 未声明该档画布：
      //   变体有目标面积（H3 官方 ~4MP 起，低于 4MP 效果差）⇒ 保持模型质量下限，
      //   不为了凑档位把画布缩到模型没学过的区域（这类变体也不声明 1k 档）；
      //   否则按档位长边反推。
      if (hasTargetArea) {
        return scaleCanvasToMegapixels(
          resolveSize(baseRequest),
          targetMegapixels,
        );
      }
      return scaleAspectToLongSide(resolveSize(baseRequest), tierLongSide);
    }

    if (opts?.isUpscale4k) {
      // 去掉业务层的显式宽高:4K 档下 width/height 是交付尺寸(4096 级),
      // 直接拿去当生成画布会把模型推到训练分布之外(实测远景人脸糊)。
      const baseRequest = this.buildCanvasRequest(request);
      const canvasByRes = (
        (variant?.canvas_by_resolution as Record<string, any> | undefined) || {}
      )[RESOLUTION_UPSCALE_4K] as
        | { megapixels?: number; max_side?: number }
        | undefined;
      const baseMegapixels = Number(canvasByRes?.megapixels);
      const baseLongSide = Number(canvasByRes?.max_side);
      if (Number.isFinite(baseMegapixels) && baseMegapixels > 0) {
        return scaleCanvasToMegapixels(
          resolveSize(baseRequest),
          baseMegapixels,
        );
      }
      if (Number.isFinite(baseLongSide) && baseLongSide >= 256) {
        return scaleAspectToLongSide(
          resolveSize(baseRequest),
          Math.floor(baseLongSide),
        );
      }
      // 变体未声明 4K 超分基线 → 回落自身规则（面积优先，其次长边）
      if (hasTargetArea) {
        return scaleCanvasToMegapixels(
          resolveSize(baseRequest),
          targetMegapixels,
        );
      }
      return scaleAspectToLongSide(resolveSize(baseRequest), maxSide);
    }

    // 4K 档但变体**没声明** 4K 工作流 ⇒ 真降级（没有超分段，只有生成段）：
    //   按档位长边出画布，并受变体 max_side 约束
    //   （m4max 声明 max_side=1024 / max_resolution 1024x1024 ⇒ 出长边 1024；
    //    旧实现落到 960×544，够不到自己声明的上限）
    if (!opts?.isUpscale4k && tier === '4k' && tierLongSide) {
      const baseRequest: UnifiedModelRequest = {
        ...request,
        parameters: {
          ...((request.parameters || {}) as Record<string, unknown>),
          width: undefined,
          height: undefined,
        },
      };
      if (hasTargetArea) {
        return scaleCanvasToMegapixels(
          resolveSize(baseRequest),
          targetMegapixels,
        );
      }
      return scaleAspectToLongSide(
        resolveSize(baseRequest),
        Math.min(tierLongSide, maxSide),
      );
    }

    const baseSize = hasTargetArea
      ? resolveSize(request)
      : resolveSize(request, maxSide);
    return hasTargetArea
      ? scaleCanvasToMegapixels(baseSize, targetMegapixels)
      : baseSize;
  }

  transformResponse(): UnifiedModelResponse {
    throw new ModelException(
      'ComfyUI 图片适配器请使用 process() 调用',
      'USE_PROCESS',
      400,
      false,
    );
  }

  /**
   * 4K 档判据（process() 与 transformRequest() 共用一份）
   *
   * 两个条件缺一不可：
   *   ① 请求档位是 4k；
   *   ② 变体**声明了** workflow_by_resolution['4k']（= 声明支持 4K 超分）。
   * 只看①会让未声明 4K 的变体（如 M4Max 优化版）走 4K 画布分支——
   * 那条分支忽略业务层像素、按画幅表放大到长边 ⇒ 比默认档还大，成了「假 4K」。
   */
  private resolve4kMode(request: UnifiedModelRequest): {
    isUpscale4k: boolean;
    variant?: Record<string, any>;
  } {
    const tier = normalizeImageResolutionTier(
      (request.parameters as Record<string, unknown> | undefined)?.resolution,
    );
    const variant = findVariant(
      this.config.variants,
      request.modelId,
      'image',
    );
    const declared4kWorkflow = !!(
      variant?.workflow_by_resolution as Record<string, string> | undefined
    )?.[RESOLUTION_UPSCALE_4K];
    return {
      isUpscale4k: tier === RESOLUTION_UPSCALE_4K && declared4kWorkflow,
      variant,
    };
  }

  /**
   * ComfyUI 队列是否忙（GET /queue）
   *
   * 判定口径：queue_running 或 queue_pending 非空 ⇒ 有任务在跑/排队。
   * ⚠️ 查询失败/异常 ⇒ **按忙处理**（保守：不确定时不要卸别人的模型）。
   */
  private async isComfyQueueBusy(
    fetcher: Fetcher,
    baseUrl: string,
  ): Promise<boolean> {
    try {
      const resp = await fetcher(joinComfyUrl(baseUrl, '/queue'), {
        method: 'GET',
        timeout: 10000,
      });
      if (!resp.ok) {
        this.logger.warn(
          `[图片4K] 查询 ComfyUI 队列失败 HTTP ${resp.status} ⇒ 按队列忙处理（跳过 /free）`,
        );
        return true;
      }
      const data = (await resp.json()) as {
        queue_running?: unknown[];
        queue_pending?: unknown[];
      };
      const running = Array.isArray(data.queue_running)
        ? data.queue_running.length
        : 0;
      const pending = Array.isArray(data.queue_pending)
        ? data.queue_pending.length
        : 0;
      return running + pending > 0;
    } catch (e) {
      this.logger.warn(
        `[图片4K] 查询 ComfyUI 队列异常：${(e as Error).message} ` +
          `⇒ 按队列忙处理（跳过 /free）`,
      );
      return true;
    }
  }

  /**
   * 4K 档**第二段**：把第一段的低清产物超分到 4K（独立提交）
   *
   * 为什么独立提交（2026-11-23，对齐 comfyui-test/relayvsr 官方对接文档
   * 「和 shotlib 生成流程对接」一节）：
   *   平台侧只能连到生成实例（超分实例仅监听本机），而 H3 生成权重（12.5GB）
   *   与 RelayVSR 超分权重（9.4GB bf16）不能同驻显存 ⇒
   *   「推荐把超分做成生成之后的独立一步…两步之间插一次 /free 就干净了」。
   *
   * 失败不抛：回退交付第一段的低清图（降级），不让用户拿不到图。
   */
  private async runUpscaleStage(opts: {
    fetcher: Fetcher;
    baseUrl: string;
    request: UnifiedModelRequest;
    entry: any;
    target: { width: number; height: number } | null;
  }): Promise<string[]> {
    const { fetcher, baseUrl, request, entry, target } = opts;
    if (!target) return [];

    // ① 取第一段产物在 output 目录里的相对路径（LoadImageOutput 要的是它）
    const files = collectOutputFiles(entry, ['output']);
    if (files.length === 0) {
      this.logger.warn('[图片4K] 第一段未产出 output 文件，跳过超分');
      return [];
    }
    const sourcePath = toOutputRelativePath(files[0]);

    // ② 卸载生成模型、回收显存（两段错峰的关键一步）
    //   ⚠️ /free 会把**所有**已加载模型从显存抽走 ⇒ 共享 ComfyUI 上别人正在跑的任务
    //   会被直接打断（仓内 comfyui-test/20261123-ComfyUI-API-使用说明.md §8：
    //   「⚠️ 队列忙时不要调 /free —— 会把正在跑的任务的模型抽走,任务直接失败」）。
    //   ⇒ 先查队列：有任务在跑就**跳过 /free**（靠显存余量硬扛，失败回退交付原图）。
    //   队列查询失败时**保守跳过**（不确定时不要卸别人的模型）。
    const queueBusy = await this.isComfyQueueBusy(fetcher, baseUrl);
    let freed = false;
    if (queueBusy) {
      this.logger.warn(
        '[图片4K] 队列忙（有其它任务在跑）⇒ 跳过 /free（避免抽走别人正在用的模型）',
      );
    } else {
      freed = await freeComfyModels(fetcher, baseUrl);
    }
    this.logger.log(
      `[图片4K] 第二段超分：源=${sourcePath} ` +
        `目标=${target.width}x${target.height} /free=${
          queueBusy ? 'skipped(队列忙)' : freed ? 'ok' : 'failed'
        }`,
    );

    // ③ 取超分工作流（变体的 workflow_by_resolution['4k']）
    let upscaleTemplate: ComfyWorkflowTemplate;
    try {
      ({ template: upscaleTemplate } = resolveVariantWorkflow(
        this.config.variants,
        request.modelId,
        { type: 'image', resolution: RESOLUTION_UPSCALE_4K },
      ));
    } catch (e) {
      this.logger.warn(
        `[图片4K] 超分工作流不可用，回退交付原图：${(e as Error).message}`,
      );
      return [];
    }

    // ④ 注入参数并提交
    const workflow = injectWorkflow(upscaleTemplate, {
      prompt: '',
      width: target.width,
      height: target.height,
      seed: numberParam(request, 'seed', randomSeed()),
      upscaleWidth: target.width,
      upscaleHeight: target.height,
      images: { OUTPUT_IMAGE_1: sourcePath },
    });

    let promptId: string;
    try {
      ({ prompt_id: promptId } = await submitPrompt(
        fetcher,
        baseUrl,
        workflow,
      ));
    } catch (e) {
      this.logger.warn(
        `[图片4K] 超分段提交失败，回退交付原图：${(e as Error).message}`,
      );
      return [];
    }

    // ⑤ 轮询到终态（与生成段同构的轮询语义；独立实现以免改动既有生成段行为）
    const deadline = Date.now() + POLL_MAX_ATTEMPTS * POLL_INTERVAL_MS;
    let consecutiveErrors = 0;
    while (Date.now() < deadline) {
      await sleep(POLL_INTERVAL_MS);
      let upEntry: any;
      try {
        upEntry = await getPromptHistory(fetcher, baseUrl, promptId);
        consecutiveErrors = 0;
      } catch (pollError) {
        consecutiveErrors++;
        if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
          this.logger.warn(
            `[图片4K] 超分段轮询连续失败，回退交付原图：${(pollError as Error).message}`,
          );
          return [];
        }
        continue;
      }
      if (!upEntry) continue;
      if (upEntry.status?.completed) {
        const urls = collectOutputUrls(baseUrl, upEntry);
        if (urls.length === 0) {
          this.logger.warn('[图片4K] 超分段完成但无产物，回退交付原图');
          return [];
        }
        return urls;
      }
      if (upEntry.status?.status_str === 'error') {
        this.logger.warn(
          `[图片4K] 超分段执行失败，回退交付原图：${JSON.stringify(
            upEntry.status?.messages ?? upEntry.status ?? {},
          ).slice(0, 300)}`,
        );
        return [];
      }
    }
    this.logger.warn('[图片4K] 超分段超时，回退交付原图');
    return [];
  }

  /** 统一图片生成入口(对齐 modelSDK.process) */
  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startedAt = Date.now();
    const baseUrl = getComfyBaseUrl();
    const fetcher = this.fetcher();
    // 交付档位（业务语义）：'4k' 走「低清生成 + 超分」工作流。
    // 4K 档判据（抽成方法，process() 与 transformRequest() 共用一份口径——
    // 两处各写一遍正是「显示与提交两套口径」的温床）：
    //   必须「档位是 4k」**且**「变体声明了 4k 工作流」。
    //   只看档位的话，未声明 4K 的变体（如 M4Max 优化版）会走 4K 画布分支——
    //   那条分支忽略业务层像素、反而按画幅表放大到长边 ⇒ 比默认档还大，成了「假 4K」。
    const { isUpscale4k } = this.resolve4kMode(request);
    // 生成段一律用变体的**默认**工作流（4K 档也不例外）：
    //   4K 的第二段（超分）是**另一次独立提交**，不是把两段串进同一个 prompt。
    const { variant, template } = resolveVariantWorkflow(
      this.config.variants,
      request.modelId,
      { type: 'image' },
    );
    const promptRaw = (request.input.text || '').trim();
    if (!promptRaw) {
      throw new ModelException('缺少提示词', 'NO_PROMPT', 400, false);
    }
    // 参考图清单(业务层给的是「参考图数组」,顺序与提示词里的 [图片N] 序号一一对应)
    const refUrls: string[] = [];
    for (const u of request.input.imageUrls || []) {
      if (u && !refUrls.includes(u)) refUrls.push(u);
    }
    if (
      request.input.imageUrl &&
      !refUrls.includes(request.input.imageUrl)
    ) {
      refUrls.push(request.input.imageUrl);
    }

    // 工作流模板副本：可能就地升级为「多参考图节点」。
    // 模板来自 loadWorkflowTemplate 的**缓存** ⇒ 直接改会污染后续请求,必须先克隆。
    const effectiveTemplate: ComfyWorkflowTemplate = structuredClone(template);
    if (refUrls.length > 1) {
      await upgradeSingleRefTemplate(
        effectiveTemplate,
        fetcher,
        baseUrl,
        (msg) => this.logger.log(msg),
      );
    }
    const slotPlan = resolveImageRefSlotPlan(effectiveTemplate);
    if (!slotPlan) {
      // 纯文生图工作流（无参考图输入节点）：参考图不会进工作流，模型按文生图出图。
      // 明确告警——避免「以为传了参考图、实际没传」的误判。
      if (refUrls.length > 0) {
        this.logger.warn(
          `[图片提交诊断] variant=${request.modelId} 收到 ${refUrls.length} 张参考图但该工作流无参考图输入节点` +
            '（纯文生图工作流），参考图不会被模型使用',
        );
      }
    } else if (refUrls.length === 0) {
      throw new ModelException(
        '图生图模式需要提供参考图(referenceImage)',
        'NO_REFERENCE_IMAGE',
        400,
        false,
      );
    }

    // 取料 + 上传参考图（逐张；单张失败不拖垮整单，失败的跳过并同步处理提示词里的序号）
    const fetchedRefs: { name: string; origIdx: number }[] = [];
    const stamp = Date.now();
    for (let i = 0; i < refUrls.length; i++) {
      if (slotPlan && fetchedRefs.length >= slotPlan.max) {
        this.logger.warn(
          `[图片参考图] variant=${request.modelId} 参考图 ${refUrls.length} 张超槽位上限 ${slotPlan.max}，` +
            `第 ${i + 1} 张起不再挂载（提示词里对应的序号会被移除）`,
        );
        break;
      }
      try {
        const blob = await fetchImageBlob(refUrls[i]);
        const name = await uploadImage(
          fetcher,
          baseUrl,
          blob,
          `shotlib_ref_${stamp}_${i}.png`,
        );
        fetchedRefs.push({ name, origIdx: i });
      } catch (e) {
        this.logger.warn(
          `[图片参考图] variant=${request.modelId} 第 ${i + 1}/${refUrls.length} 张取料失败，跳过本张: ${(e as Error).message}`,
        );
      }
    }

    // 提示词寻址（顺序要紧）：
    // ① 有图没挂上（取料失败 / 超槽位）→ 先按实际挂载清单重编号（删除悬空序号）
    // ② MiniMax-H3-Image 按 <Picture N> 寻址 → 中文序号「图1」改写成标签。
    //    pictureCount 必须是**实际挂载张数**：传 1 时 [图片2]/[图片3] 不会被改写
    //    ⇒ 模型寻址不到那些参考图（这正是「只有第一张参考图生效」的另一半原因）。
    let prompt = promptRaw;
    if (fetchedRefs.length < refUrls.length) {
      const okMap = new Map<number, number>();
      fetchedRefs.forEach((f, newIdx) => okMap.set(f.origIdx + 1, newIdx + 1));
      prompt = renumberReferenceMarkers(prompt, okMap);
    }
    if (fetchedRefs.length > 0) {
      prompt = rewritePictureAddressing(
        prompt,
        effectiveTemplate,
        fetchedRefs.length,
      );
    }
    if (prompt !== promptRaw) {
      this.logger.log(
        `[图片参考寻址] variant=${request.modelId} 提示词已改写 ` +
          `原长=${promptRaw.length} 新长=${prompt.length} ` +
          `含标签=${PICTURE_TAG_RE.test(prompt)} 参考图=${fetchedRefs.length}/${refUrls.length}`,
      );
    }
    // 画布解析(与 transformRequest 同一事实源,见 resolveCanvas 注释)
    const { width, height } = this.resolveCanvas(variant, request, {
      isUpscale4k,
    });
    const targetMegapixels = Number(
      (variant as Record<string, unknown>).target_megapixels,
    );
    // 4K 档：超分后归一到的交付尺寸（生成画布是低清，交付尺寸才是 4K）
    const upscaleTarget = isUpscale4k
      ? resolveImageUpscaleTarget(width, height)
      : null;
    // 提交诊断:画布尺寸是这类模型最容易「选了 A 出 B」的地方(画幅→面积→对齐),
    // 打出来便于对账(视频链路有同口径的 [提交诊断])
    this.logger.log(
      `[图片提交诊断] variant=${request.modelId} operation=${request.operation} ` +
        `尺寸=${width}x${height} 面积=${((width * height) / 1024 / 1024).toFixed(2)}MP ` +
        `目标MP=${Number.isFinite(targetMegapixels) && targetMegapixels > 0 ? targetMegapixels : '(未声明)'} ` +
        `档位=${isUpscale4k ? '4k(低清生成+超分)' : '默认'} ` +
        `交付尺寸=${upscaleTarget ? `${upscaleTarget.width}x${upscaleTarget.height}` : '(直出)'} ` +
        `参考图=${fetchedRefs.length}/${refUrls.length} 槽位=${slotPlan ? slotPlan.max : '(无)'} promptLen=${prompt.length}`,
    );

    // 采样步数:变体显式声明优先(与视频 adapter 同模式:M4Max 优化版声明 20 步
    // 保证提速承诺,业务侧传入的 steps 不覆盖);未声明回落请求参数,再回落默认 30
    const declaredSteps = Number((variant as Record<string, unknown>).steps);
    const effectiveSteps =
      Number.isFinite(declaredSteps) && declaredSteps > 0
        ? declaredSteps
        : numberParam(request, 'steps', 30);

    const params: WorkflowInjectParams = {
      prompt,
      width,
      height,
      seed: numberParam(request, 'seed', randomSeed()),
      steps: effectiveSteps,
      // 按 operation 区分默认去噪(参考图生图 vs 真编辑):
      // - generate+参考图(多视图/形象照/年龄变体头像):Qwen-Image-Edit 工作流,
      //   参考图必须只通过 image token 做条件——denoise=1.0 让 latent 从纯噪声起步;
      //   若用编辑强度(0.85),VAEEncode 底图会保留参考图构图,实测头像参考直接
      //   输出头像、三视图永远出不来(业务语义是 Seedream 式 reference_images 参考
      //   生图,不是"修改这张图")
      // - edit(画布/图片编辑):0.85 保持底图结构做真实编辑
      // 业务侧仍可用 parameters.denoise 显式覆盖
      denoise: numberParam(
        request,
        'denoise',
        request.operation === 'edit' ? 0.85 : 1.0,
      ),
    };

    // 4K 档：注入超分归一目标（工作流里是 ImageScale 的 width/height 占位符）
    if (upscaleTarget) {
      params.upscaleWidth = upscaleTarget.width;
      params.upscaleHeight = upscaleTarget.height;
    }

    // 图生图:第 1 张参考图走模板自带的 LoadImage 节点(占位符 __IMAGE_1__)
    if (fetchedRefs.length > 0) {
      params.images = { IMAGE_1: fetchedRefs[0].name };
    }

    const workflow = injectWorkflow(effectiveTemplate, params);

    // 第 2 张起的参考图:新建 LoadImage 节点,挂到目标节点的对应槽位。
    //   H3   → conditioning.inputs['images.image_N'] = [load_ref_N, 0](autogrow 点分键)
    //   Qwen → encode.inputs['imageN']             = [load_ref_N, 0]
    // 修复前只挂第 1 张 ⇒ 首帧/尾帧的角色参考图(第 2、3 张…)全部丢失。
    if (slotPlan && fetchedRefs.length > 1) {
      mountReferenceImages(workflow, slotPlan, fetchedRefs);
      this.logger.log(
        `[图片参考图] variant=${request.modelId} 已挂载 ${fetchedRefs.length} 张参考图` +
          `（节点 ${slotPlan.nodeId}，槽位 ${slotPlan.slotKey(0)}..${slotPlan.slotKey(fetchedRefs.length - 1)}）`,
      );
    }

    // 参考图生图(denoise>=1.0):latent 尺寸必须按目标画幅走 EmptyLatentImage——
    // 否则 latent 来自 VAEEncode(参考图),输出尺寸恒等于参考图尺寸(头像 1:1),
    // 三视图/形象照要求的 16:9 宽高注不进去,实测输出 1:1;
    // 真编辑(denoise<1.0):保持 VAEEncode,输出尺寸=底图尺寸(编辑语义)
    if ((params.denoise ?? 1) >= 1.0) {
      const emptyLatentId = Object.entries(workflow).find(
        ([, node]) => node.class_type === 'EmptyLatentImage',
      )?.[0];
      const sampler = Object.values(workflow).find(
        (node) => node.class_type === 'KSampler',
      );
      if (emptyLatentId && sampler) {
        (sampler.inputs as Record<string, unknown>).latent_image = [
          emptyLatentId,
          0,
        ];
      }
    }

    // 提交前预检:服务器缺少工作流引用的模型文件时,ComfyUI /prompt 直接 400 拒绝,
    // 任务不进队列(ComfyUI web 页面看不到任何任务)。提前给出清晰中文错误,
    // 避免静默走兜底模型产出错误画幅的图片(2026-10-22 排障:64918 实例缺 qwen-image 2.1 文件)
    const missingFiles = await validateWorkflowModelFiles(
      fetcher,
      baseUrl,
      workflow,
    );
    if (missingFiles.length > 0) {
      const host = baseUrl.split('?')[0];
      throw new ModelException(
        `ComfyUI 服务器(${host})缺少模型文件: ${missingFiles.join('、')}。` +
          '任务未提交；请在服务器安装该文件，或将 COMFYUI_BASE_URL 指向已安装的实例',
        'COMFYUI_MISSING_MODEL_FILE',
        400,
        false,
      );
    }

    const { prompt_id } = await submitPrompt(fetcher, baseUrl, workflow);

    // 轮询 history 直到完成(提交即入队,记录可能延迟出现)
    // 单次轮询的偶发网络错误不应杀死整个生成任务,
    // 连续失败超过阈值才放弃;此时服务器侧仍会跑完,产物留在 history。
    let consecutiveErrors = 0;
    for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
      await sleep(POLL_INTERVAL_MS);
      let entry;
      try {
        entry = await getPromptHistory(fetcher, baseUrl, prompt_id);
        consecutiveErrors = 0;
      } catch (pollError) {
        consecutiveErrors++;
        if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) throw pollError;
        continue;
      }
      if (!entry) {
        // history 无记录:仍在队列(刚提交) / 已被取消删除。
        // 队列中也找不到时判为已取消,避免空转到超时。
        const inQueue = await isPromptInQueue(fetcher, baseUrl, prompt_id);
        if (!inQueue) {
          throw new ModelException(
            '任务已在 ComfyUI 侧被取消或删除',
            'COMFYUI_TASK_CANCELLED',
            400,
            false,
          );
        }
        continue;
      }
      if (entry.status?.completed) {
        const urls = collectOutputUrls(baseUrl, entry);
        if (urls.length === 0) {
          throw new ModelException(
            'ComfyUI 任务完成但未产出图片(检查工作流 Save 节点)',
            'NO_OUTPUT',
            500,
            true,
          );
        }
        // ★ 4K 档第二段：超分（独立提交，不与生成同跑）
        //   为什么分段（2026-11-23 对齐 relayvsr 官方对接文档）：
        //   平台侧只能打到生成实例（超分实例仅监听本机），H3 生成权重与
        //   RelayVSR 超分权重不能同驻显存 ⇒ 两步之间先 /free 卸载再超分。
        if (isUpscale4k) {
          const upscaled = await this.runUpscaleStage({
            fetcher,
            baseUrl,
            request,
            entry,
            target: upscaleTarget,
          });
          if (upscaled && upscaled.length > 0) {
            return this.buildSuccessResponse(
              { urls: upscaled, status: TaskStatus.COMPLETED },
              {
                modelId: request.modelId,
                processingTime: Date.now() - startedAt,
              },
            );
          }
          // 超分失败 ⇒ 回退交付原低清图（降级，不让用户拿不到图）
          this.logger.warn(
            `[图片4K] variant=${request.modelId} 超分段未产出，` +
              `回退交付原图（${urls.length} 张，低清档）`,
          );
        }
        return this.buildSuccessResponse(
          { urls, status: TaskStatus.COMPLETED },
          { modelId: request.modelId, processingTime: Date.now() - startedAt },
        );
      }
      if (entry.status?.status_str === 'error') {
        // retryable=false:与视频 adapter 同理(2026-10-20 build 版排障)——
        // error 是任务终态,轮询层 retryable=true 会被 PollingManager 当
        // 「查询瞬态失败」无限续轮询,占并发槽+防重 429 死锁
        const err = new ModelException(
          `ComfyUI 执行失败: ${JSON.stringify(entry.status.messages ?? entry.status).slice(0, 500)}`,
          'COMFYUI_EXEC_ERROR',
          500,
          false,
        );
        return this.buildErrorResponse(err, {
          modelId: request.modelId,
          processingTime: Date.now() - startedAt,
        });
      }
    }

    // 超时前最后一查:轮询期间服务器可能刚好跑完(尤其自建 GPU 排队场景,
    // 任务实际完成但最后一次轮询没赶上),能取到产物就按成功返回,不再误报超时
    try {
      const finalEntry = await getPromptHistory(fetcher, baseUrl, prompt_id);
      if (finalEntry?.status?.completed) {
        const urls = collectOutputUrls(baseUrl, finalEntry);
        if (urls.length > 0) {
          return this.buildSuccessResponse(
            { urls, status: TaskStatus.COMPLETED },
            { modelId: request.modelId, processingTime: Date.now() - startedAt },
          );
        }
      }
    } catch {
      // 最后一查网络失败不阻塞,按原超时路径报错
    }

    throw new ModelException(
      `ComfyUI 图片任务超时(${(POLL_MAX_ATTEMPTS * POLL_INTERVAL_MS) / 60000} 分钟): ${prompt_id}`,
      'COMFYUI_TIMEOUT',
      504,
      true,
    );
  }

  /** fetchWithTimeout 的 fetcher 形态(注入 comfyui-api) */
  private fetcher(): Fetcher {
    return (url, options) =>
      this.fetchWithTimeout(url, { ...options }) as Promise<Response>;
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
    throw new Error(`获取参考图失败: ${(e as Error).message}`);
  }
}
